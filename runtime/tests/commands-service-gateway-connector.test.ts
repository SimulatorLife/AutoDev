import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type CallToolResult, CallToolResultSchema, LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { isRecord, WORKSPACE_CONFIG_SCHEMA } from "@simulatorlife/autodev-core";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { connectCommandsServiceBackend, type ConnectPooledTransportHost, type PooledLiveBackend } from "../src/mcp/chatgpt-backend-pool-transport.ts";
import { hostedNativeRequestId } from "../src/mcp/command-task-store.ts";
import { resolveCommandsScope } from "../src/mcp/commands-main.ts";
import { issueCommandsServiceGrantToken, startRuntimeCommandsService } from "../src/mcp/commands-service.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { type DurableHostedCommandEntry, HostedCommandIndex } from "../src/mcp/hosted-command-index.ts";
import { CHATGPT_CONVERSATION_META_KEY, issueSessionGrant, newGrantSession, SESSION_GRANT_META_KEY } from "../src/mcp/session-grant.ts";
import { autodevRunDirectory } from "../src/shared/autodev-home.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";
import { createShortTemporaryDirectory } from "../src/shared/short-temporary-directory.ts";
import {
    createProcessFixtureScope,
    FIXTURE_GENERATION,
    FIXTURE_SECRET,
    fixtureLocalOrigin,
    fixtureOriginAuthority,
    fixtureOriginContext
} from "./support/commands-service-process-fixture.ts";
import { selectFixtureWorkspace } from "./support/external-workspace-store.ts";

interface JsonRecord {
    readonly [key: string]: unknown;
}

const RECORD_ORDER = new Intl.Collator();

function transportHost() {
    let backend: PooledLiveBackend | undefined;
    let nextId = 0;
    const pending = new Map<string, { resolve: (message: JsonRecord) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
    const host: Pick<ConnectPooledTransportHost, "assignTransportCallbacks" | "handleBackendMessage" | "handleBackendExit"> = {
        assignTransportCallbacks(transport, callbacks) {
            if (callbacks.onmessage) Reflect.set(transport, "onmessage", callbacks.onmessage);
            if (callbacks.onclose) Reflect.set(transport, "onclose", callbacks.onclose);
        },
        handleBackendMessage(_live, message) {
            if (!message || (typeof message.id !== "string" && typeof message.id !== "number")) return;
            const request = pending.get(String(message.id));
            if (!request) return;
            pending.delete(String(message.id));
            clearTimeout(request.timer);
            request.resolve(message);
        },
        handleBackendExit(_live, reason) {
            for (const [id, request] of pending) {
                pending.delete(id);
                clearTimeout(request.timer);
                request.reject(new Error(reason));
            }
        }
    };
    return {
        host,
        setBackend(value: PooledLiveBackend) {
            backend = value;
        },
        request(method: string, parameters: Record<string, unknown>): Promise<JsonRecord> {
            const currentBackend = backend;
            if (!currentBackend) throw new Error("Commands service backend is not connected.");
            const id = String(++nextId);
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    pending.delete(id);
                    reject(new Error(`MCP request timed out: ${method}`));
                }, 5000);
                timer.unref();
                pending.set(id, { resolve, reject, timer });
                currentBackend.send({ jsonrpc: "2.0", id, method, params: parameters });
            });
        },
        notify(method: string, parameters: Record<string, unknown>) {
            const currentBackend = backend;
            if (!currentBackend) throw new Error("Commands service backend is not connected.");
            currentBackend.send({ jsonrpc: "2.0", method, params: parameters });
        }
    };
}

test("gateway connector forwards MCP and authenticated hosted recovery to the Runtime service", { timeout: 15_000 }, async (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-commands-connector-"));
    const root = realpathSync(directory);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scope = createProcessFixtureScope(root);
    const socketDirectory = createShortTemporaryDirectory("adcc-", Buffer.byteLength("/commands.sock"));
    t.after(() => rmSync(socketDirectory, { recursive: true, force: true }));
    const socketPath = path.join(socketDirectory, "commands.sock");
    const codexHome = path.join(root, ".codex");
    const originContext = fixtureOriginContext(root, scope.workspace);
    const authority = fixtureOriginAuthority(root, scope.workspace);
    const service = await startRuntimeCommandsService({
        codexHome,
        originContext,
        socketPath,
        secret: FIXTURE_SECRET,
        resolveScope: () => scope,
        isGrantCurrent: (grant) => grant.generation === FIXTURE_GENERATION
    });
    t.after(async () => {
        await service.close();
        await service.scheduler.close();
    });

    const expiresAt = Date.now() + 60_000;
    const token = issueCommandsServiceGrantToken(
        FIXTURE_SECRET,
        {
            role: scope.role,
            workspace: scope.workspace,
            workspaceId: scope.workspaceId,
            commandProfile: scope.commandProfile,
            catalogueRevision: scope.digest,
            origin: fixtureLocalOrigin(scope, "0123456789abcdef0123456789abcdef", expiresAt),
            generation: FIXTURE_GENERATION,
            hostedRecovery: true,
            expiresAt
        },
        authority
    );

    const rejected = transportHost();
    await assert.rejects(connectCommandsServiceBackend(rejected.host, { socketPath, token: "invalid-service-token" }), /Commands service/);

    const harness = transportHost();
    const backend = await connectCommandsServiceBackend(harness.host, { socketPath, token });
    harness.setBackend(backend);

    const initialize = await harness.request("initialize", {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "commands-service-gateway-connector-test", version: "1.0.0" }
    });
    assert.equal("error" in initialize, false);
    harness.notify("notifications/initialized", {});

    const inventory = await harness.request("tools/list", {});
    assert.equal("error" in inventory, false);
    const result = inventory.result;
    assert.ok(result && typeof result === "object" && "tools" in result && Array.isArray(result.tools));
    assert.ok(result.tools.some((tool) => tool && typeof tool === "object" && "name" in tool && tool.name === "test"));

    const recovery = backend.hostedRecovery;
    assert.ok(recovery);
    const submissionId = "e2e3f05d-4d5d-42ad-8b59-3530a7dcd980";
    const requestId = hostedNativeRequestId(submissionId);
    await recovery.prepareHostedSubmission(submissionId, "test");
    await recovery.registerHostedSubmission(requestId, submissionId);

    const pendingReceipt = await recovery.recoverHostedTask(submissionId, "test");
    assert.equal(pendingReceipt?.admissionPending, true);
    assert.deepEqual(await recovery.recoverHostedTask(submissionId, "test"), pendingReceipt);

    await recovery.rejectHostedSubmission(submissionId);
    assert.equal((await recovery.recoverHostedTask(submissionId, "test"))?.notAdmitted, true);
    await backend.close();
});

test("gateway admission issues a session-scoped token accepted by the independent Commands service", { timeout: 15_000 }, async (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-admitted-commands-"));
    const root = realpathSync(directory);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const fixture = createProcessFixtureScope(root);
    const home = root;
    const codexHome = path.join(root, ".codex");
    const runtimeSource = path.resolve(import.meta.dirname, "../src");
    const socketDirectory = createShortTemporaryDirectory("adcc-", Buffer.byteLength("/commands.sock"));
    t.after(() => rmSync(socketDirectory, { recursive: true, force: true }));
    const socketPath = path.join(socketDirectory, "commands.sock");
    const baseEnvironment = { ...process.env, HOME: home, CODEX_HOME: codexHome, AUTODEV_REPO_ROOT: path.resolve(import.meta.dirname, "../../..") };
    ensureLocalAdmission(codexHome);
    const localAdmission = readLocalAdmission(codexHome);
    assert.ok(localAdmission);
    const session = newGrantSession();
    const now = Date.now();
    const expiresAt = now + 30_000;
    const sessionGrant = issueSessionGrant(localAdmission.secret, { role: fixture.role, workspace: fixture.workspace, session }, now, 30_000);
    const serviceEnvironment = (role: string, workspace: string) => ({
        ...baseEnvironment,
        AUTODEV_AGENT_ROLE: role,
        AUTODEV_MCP_WORKSPACE: workspace,
        AUTODEV_XACPX_WORKSPACE: workspace
    });
    const resolveScope = (role: string, workspace: string) =>
        resolveCommandsScope({
            moduleDirectory: path.join(runtimeSource, "mcp"),
            env: serviceEnvironment(role, workspace),
            args: ["--role", role, "--workspace", workspace],
            home
        });
    const service = await startRuntimeCommandsService({
        codexHome,
        originContext: { home, repositoryRoot: baseEnvironment.AUTODEV_REPO_ROOT, catalogueWorkspace: fixture.workspace },
        socketPath,
        secret: FIXTURE_SECRET,
        resolveScope: (grant) => resolveScope(grant.role, grant.workspace),
        isGrantCurrent: (grant) => grant.generation === FIXTURE_GENERATION
    });
    t.after(async () => {
        await service.close();
        await service.scheduler.close();
    });
    const admission = createGatewayAdmission({
        repositoryRoot: baseEnvironment.AUTODEV_REPO_ROOT,
        node: process.execPath,
        home,
        codexHome,
        catalogueWorkspace: fixture.workspace,
        runtimeSource,
        environment: baseEnvironment,
        commandsService: { socketPath, secret: FIXTURE_SECRET, generation: FIXTURE_GENERATION }
    });
    const commandsServiceConnection = admission.commandsServiceConnection;
    assert.ok(commandsServiceConnection);
    const options = commandsServiceConnection({
        role: fixture.role,
        workspace: fixture.workspace,
        session,
        origin: { kind: "local", grant: sessionGrant },
        expiresAt,
        hostedRecovery: true
    });
    const harness = transportHost();
    const backend = await connectCommandsServiceBackend(harness.host, options);
    harness.setBackend(backend);
    t.after(() => backend.close());

    const initialize = await harness.request("initialize", {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "commands-service-admission-test", version: "1.0.0" }
    });
    assert.equal("error" in initialize, false);
    harness.notify("notifications/initialized", {});
    const inventory = await harness.request("tools/list", {});
    assert.equal("error" in inventory, false);
    assert.ok(inventory.result && typeof inventory.result === "object" && "tools" in inventory.result && Array.isArray(inventory.result.tools));
});

test("gateway pool routes admitted Commands discovery and task execution through the independent service", { timeout: 20_000 }, async (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-pooled-commands-"));
    const root = realpathSync(directory);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scope = createProcessFixtureScope(root);
    const codexHome = path.join(root, ".codex");
    ensureLocalAdmission(codexHome);
    const localAdmission = readLocalAdmission(codexHome);
    assert.ok(localAdmission);
    const authority = fixtureOriginAuthority(root, scope.workspace);
    const socketDirectory = createShortTemporaryDirectory("adcp-", Buffer.byteLength("/commands.sock"));
    t.after(() => rmSync(socketDirectory, { recursive: true, force: true }));
    const socketPath = path.join(socketDirectory, "commands.sock");
    const service = await startRuntimeCommandsService({
        codexHome,
        originContext: fixtureOriginContext(root, scope.workspace),
        socketPath,
        secret: FIXTURE_SECRET,
        resolveScope: () => scope,
        isGrantCurrent: (grant) => grant.generation === FIXTURE_GENERATION
    });
    try {
        const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
        const pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "worker.commands": {
                        kind: "admitted",
                        role: scope.role,
                        server: "commands",
                        tools: ["test"]
                    }
                }
            },
            {
                gatewayEnv: { HOME: root, CODEX_HOME: codexHome, AUTODEV_REPO_ROOT: repositoryRoot },
                commandsScheduler: service.scheduler,
                admission: {
                    secret: localAdmission.secret,
                    catalogueWorkspace: scope.workspace,
                    workspaceKey: (workspace) => (workspace === scope.workspace ? "commands-fixture" : null),
                    provision: (server, _role, workspace) => ({
                        server,
                        command: process.execPath,
                        args: ["-e", "process.exit(1)"],
                        cwd: workspace
                    }),
                    commandsServiceConnection: (input) => ({
                        socketPath,
                        token: issueCommandsServiceGrantToken(
                            FIXTURE_SECRET,
                            {
                                role: input.role,
                                workspace: input.workspace,
                                workspaceId: scope.workspaceId,
                                commandProfile: scope.commandProfile,
                                catalogueRevision: scope.digest,
                                origin: input.origin,
                                generation: FIXTURE_GENERATION,
                                ...(input.hostedRecovery && { hostedRecovery: true as const }),
                                expiresAt: input.expiresAt
                            },
                            authority
                        )
                    })
                }
            }
        );
        try {
            const grant = issueSessionGrant(
                localAdmission.secret,
                { role: scope.role, workspace: scope.workspace, session: newGrantSession() },
                Date.now(),
                60_000
            );
            let requestId = 0;
            const request = async (sessionId: string | null, method: string, parameters: Record<string, unknown>) => {
                const response = await fetch(`http://127.0.0.1:${pool.port}/mcp/worker.commands`, {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${pool.token}`,
                        "content-type": "application/json",
                        ...(sessionId && { "mcp-session-id": sessionId })
                    },
                    body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params: parameters }),
                    signal: AbortSignal.timeout(5000)
                });
                assert.equal(response.status, 200);
                return {
                    sessionId: response.headers.get("mcp-session-id"),
                    body: (await response.json()) as JsonRecord
                };
            };

            const initialized = await request(null, "initialize", {
                protocolVersion: LATEST_PROTOCOL_VERSION,
                capabilities: {}
            });
            assert.ok(initialized.sessionId);
            assert.equal(
                (initialized.body.result as JsonRecord | undefined)?.protocolVersion,
                LATEST_PROTOCOL_VERSION,
                JSON.stringify(initialized.body)
            );

            const metadata = { [SESSION_GRANT_META_KEY]: grant };
            const inventory = await request(initialized.sessionId, "tools/list", { _meta: metadata });
            const listedTools = (inventory.body.result as { tools?: Array<{ name?: string }> } | undefined)?.tools;
            assert.ok(listedTools?.some((tool) => tool.name === "test"));

            writeFileSync(path.join(scope.workspace, "release"), "complete", { mode: 0o600 });
            const submitted = await request(initialized.sessionId, "tools/call", {
                name: "test",
                arguments: {},
                task: {},
                _meta: metadata
            });
            const task = (submitted.body.result as { task?: { taskId?: string } } | undefined)?.task;
            assert.ok(task?.taskId);
            let status: string | undefined;
            for (let attempt = 0; attempt < 100; attempt += 1) {
                const reply = await request(initialized.sessionId, "tasks/get", {
                    taskId: task.taskId,
                    _meta: metadata
                });
                status = (reply.body.result as { status?: string } | undefined)?.status;
                if (status === "completed") break;
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            assert.equal(status, "completed");
            const result = await request(initialized.sessionId, "tasks/result", {
                taskId: task.taskId,
                _meta: metadata
            });
            assert.match(JSON.stringify(result.body.result), /fixture completed/u);
            assert.equal(existsSync(path.join(scope.workspace, "started")), true);
        } finally {
            await pool.close();
        }
    } finally {
        await service.close();
        await service.scheduler.close();
    }
});

/**
One warm hosted workspace: an admitted orchestrator and worker role, a
workspace script manifest the caller may rewrite at any time, and the
independently supervised Commands service that owns the native task records.
*/
interface WarmScriptHarness {
    readonly workspace: string;
    readonly taskDirectory: string;
    readonly hostedIndexDirectory: string;
    readonly declareScripts: (scripts: Record<string, unknown>) => void;
    readonly meta: Record<string, unknown>;
    readonly orchestrator: Client;
    readonly worker: Client;
}

/**
The native task records one Commands scope holds. A submission refused before
native admission leaves no record here.
*/
function nativeTaskRecordIds(directory: string): string[] {
    let entries: string[];
    try {
        entries = readdirSync(directory);
    } catch {
        return [];
    }
    return entries.filter((entry) => /^[a-f0-9]{32}\.json$/u.test(entry)).sort(RECORD_ORDER.compare);
}

/**
The durable hosted admission bindings one gateway scope holds. A fresh key
refused before admission leaves no binding here.
*/
function hostedIndexEntries(directory: string): DurableHostedCommandEntry[] {
    if (!existsSync(directory)) return [];
    const indexFiles = readdirSync(directory).filter((file) => file.endsWith(".json"));
    return indexFiles.flatMap((file) => new HostedCommandIndex(path.join(directory, file)).read().values().toArray());
}

/**
Options one warm hosted workspace may declare.
*/
interface WarmScriptHarnessOptions {
    /**
    How long a call waits before it answers with a running receipt. Tests of a
    settled outcome raise it, so that a slow host cannot answer early.
    */
    readonly responseBudgetMs?: number;
    /**
    Scripts the Commands service no longer declares while the gateway still
    sees them declared. This reproduces the window in which a script is
    withdrawn between the gateway's fresh-admission check and the service's
    native declaration check.
    */
    readonly serviceWithdrawnScripts?: readonly string[];
}

/**
The settled result of an admitted command. A receipt may be returned while its
command still runs, so what the command wrote is read only after this.
*/
function settledCommandResult(harness: WarmScriptHarness, taskId: unknown): Promise<CallToolResult> {
    assert.equal(typeof taskId, "string");
    return harness.orchestrator.request({ method: "tasks/result", params: { taskId, _meta: harness.meta } }, CallToolResultSchema);
}

async function createWarmScriptHarness(t: TestContext, prefix: string, options: WarmScriptHarnessOptions = {}): Promise<WarmScriptHarness> {
    const directory = mkdtempSync(path.join(tmpdir(), prefix));
    const root = realpathSync(directory);
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const home = root;
    const codexHome = path.join(root, ".codex");
    const workspace = path.join(root, "workspace");
    const installedRoot = path.join(root, "installed");
    const runtimeSource = path.join(installedRoot, "src");
    const configDirectory = path.join(installedRoot, "config");
    const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
    for (const directoryPath of [codexHome, workspace, path.join(workspace, ".git"), runtimeSource, configDirectory]) {
        mkdirSync(directoryPath, { recursive: true, mode: 0o755 });
    }
    writeFileSync(path.join(workspace, "pnpm-workspace.yaml"), "packages:\n  - .\n", { mode: 0o644 });
    const manifestPath = path.join(workspace, "autodev.jsonc");
    const declareScripts = (scripts: Record<string, unknown>) =>
        writeFileSync(manifestPath, JSON.stringify({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts } }), { mode: 0o644 });
    declareScripts({});

    const node = realpathSync(process.execPath);
    const scriptRunnerScript = [
        'const fs = require("node:fs");',
        "const name = process.argv[1];",
        'fs.writeFileSync("script-ran", name);',
        'fs.appendFileSync("script-runs", name + String.fromCharCode(10));',
        // A held script stays running until the test releases it, so a
        // pending receipt can be observed while the command runs.
        'if (name.startsWith("hold")) {',
        "  const shared = new Int32Array(new SharedArrayBuffer(4));",
        '  while (!fs.existsSync("release-" + name)) Atomics.wait(shared, 0, 0, 25);',
        "}",
        'console.log("ran:" + name);'
    ].join(" ");
    writeFileSync(
        path.join(configDirectory, "commands.json"),
        JSON.stringify({
            version: 1,
            commands: {},
            profiles: {
                "pnpm-node": {
                    run_script: {
                        description: "Run a workspace script",
                        executable: "node",
                        args: ["-e", scriptRunnerScript, "{script}"],
                        parameters: {
                            script: {
                                type: "string",
                                description: "Script name",
                                minLength: 1,
                                maxLength: 128,
                                pattern: "^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$",
                                forbidLeadingDash: true
                            }
                        },
                        timeoutMs: 60_000,
                        executionClass: "workspace_mutation",
                        concurrency: "exclusive"
                    }
                }
            }
        }),
        { mode: 0o644 }
    );

    const environment = {
        ...process.env,
        HOME: home,
        CODEX_HOME: codexHome,
        // Each workspace owns its state: a shared home would mix the bindings
        // of every harness in this file.
        AUTODEV_HOME: path.join(root, ".autodev"),
        AUTODEV_REPO_ROOT: repositoryRoot,
        PATH: `${path.dirname(node)}:${process.env.PATH ?? ""}`
    };
    ensureLocalAdmission(codexHome);
    const sessionToken = `hosted-warm-scripts-` + createHash("sha256").update(root).digest("hex").slice(0, 16);
    const meta = { [CHATGPT_CONVERSATION_META_KEY]: sessionToken };
    const conversationKey = createHash("sha256").update(sessionToken).digest("hex").slice(0, 24);
    for (const role of ["orchestrator", "worker"]) {
        selectFixtureWorkspace({
            codexHome,
            conversationKey,
            role,
            workspace
        });
    }

    const socketDirectory = createShortTemporaryDirectory("adhws-", Buffer.byteLength("/commands.sock"));
    t.after(() => rmSync(socketDirectory, { recursive: true, force: true }));
    const socketPath = path.join(socketDirectory, "commands.sock");
    const withdrawnScripts = new Set(options.serviceWithdrawnScripts);
    const resolveScope = (role: string, targetWorkspace: string) => {
        const scope = resolveCommandsScope({
            moduleDirectory: path.join(runtimeSource, "mcp"),
            env: {
                ...environment,
                AUTODEV_AGENT_ROLE: role,
                AUTODEV_MCP_WORKSPACE: targetWorkspace,
                AUTODEV_XACPX_WORKSPACE: targetWorkspace
            },
            args: ["--role", role, "--workspace", targetWorkspace],
            home
        });
        if (withdrawnScripts.size === 0) return scope;
        return {
            ...scope,
            currentScripts: () => {
                const declared = new Map(scope.currentScripts());
                for (const name of withdrawnScripts) declared.delete(name);
                return declared;
            }
        };
    };
    const service = await startRuntimeCommandsService({
        codexHome,
        originContext: { home, repositoryRoot, catalogueWorkspace: workspace },
        socketPath,
        secret: FIXTURE_SECRET,
        resolveScope: (grant) => resolveScope(grant.role, grant.workspace),
        isGrantCurrent: (grant) => grant.generation === FIXTURE_GENERATION
    });
    t.after(async () => {
        await service.close();
        await service.scheduler.close();
    });

    const admission = createGatewayAdmission({
        repositoryRoot,
        node,
        home,
        codexHome,
        catalogueWorkspace: workspace,
        runtimeSource,
        backend: () => ({ command: node, args: ["-e", "process.exit(1)"] }),
        environment,
        commandsService: { socketPath, secret: FIXTURE_SECRET, generation: FIXTURE_GENERATION }
    });
    const pool = await startChatgptBackendPool(
        {
            version: 1,
            servers: {
                "orchestrator.commands": {
                    kind: "external-admitted",
                    role: "orchestrator",
                    server: "commands",
                    tools: ["run_script"]
                },
                "worker.commands": {
                    kind: "external-admitted",
                    role: "worker",
                    server: "commands",
                    tools: ["run_script"]
                }
            }
        },
        { gatewayEnv: environment, commandsScheduler: service.scheduler, admission, hostedResponseBudgetMs: options.responseBudgetMs ?? 2000 }
    );
    t.after(() => pool.close());

    const requestInit = { headers: { Authorization: `Bearer ` + pool.token } };
    const orchestrator = new Client({ name: "hosted-warm-orchestrator", version: "1.0.0" });
    const worker = new Client({ name: "hosted-warm-worker", version: "1.0.0" });
    const orchestratorTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:` + pool.port + "/mcp/orchestrator.commands"), {
        requestInit
    });
    const workerTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:` + pool.port + "/mcp/worker.commands"), { requestInit });
    await Promise.all([orchestrator.connect(orchestratorTransport), worker.connect(workerTransport)]);
    t.after(async () => {
        await Promise.allSettled([orchestrator.close(), worker.close()]);
    });

    return {
        workspace,
        taskDirectory: resolveScope("orchestrator", workspace).taskDirectory,
        hostedIndexDirectory: path.join(autodevRunDirectory(environment), "hosted-command-index"),
        declareScripts,
        meta,
        orchestrator,
        worker
    };
}

test(
    "gateway-admitted hosted Commands service keeps warm workspace scripts current across add, admission, withdrawal, and retrieval",
    { timeout: 25_000 },
    async (t) => {
        const harness = await createWarmScriptHarness(t, "autodev-hosted-warm-scripts-");

        // Empty manifest: run_script is discoverable for orchestrator, but undeclared script is refused.
        const initialTools = await harness.orchestrator.listTools({ _meta: harness.meta });
        assert.ok(initialTools.tools.some((tool) => tool.name === "run_script"));
        await assert.rejects(
            harness.orchestrator.callTool({
                name: "run_script",
                arguments: { script: "build", idempotencyKey: "hosted-warm-empty-0001" },
                _meta: harness.meta
            }),
            (error: unknown) => error instanceof Error && /declares no such script/u.test(error.message)
        );
        assert.equal(existsSync(path.join(harness.workspace, "script-ran")), false);

        // Warm add: declare build without reconnecting or refreshing tools/list.
        harness.declareScripts({ build: { description: "Build workspace", args: ["--fast"] } });
        const admittedCall = await harness.orchestrator.callTool({
            name: "run_script",
            arguments: { script: "build", idempotencyKey: "hosted-warm-build-0001" },
            _meta: harness.meta
        });
        assert.notEqual(admittedCall.isError, true, JSON.stringify(admittedCall));
        const receipt = admittedCall._meta?.["autodev/hosted-command"];
        assert.ok(isRecord(receipt), JSON.stringify(admittedCall));
        assert.equal(typeof receipt.taskId, "string");
        assert.partialDeepStrictEqual(admittedCall.structuredContent, { commandId: "run_script", executionId: receipt.taskId });
        const taskResult = await settledCommandResult(harness, receipt.taskId);
        assert.partialDeepStrictEqual(taskResult.structuredContent, { commandId: "run_script", status: "succeeded" });
        assert.equal(readFileSync(path.join(harness.workspace, "script-ran"), "utf8"), "build");

        // Workspace manifest cannot grant run_script to a non-privileged role.
        const workerTools = await harness.worker.listTools({ _meta: harness.meta });
        assert.equal(
            workerTools.tools.some((tool) => tool.name === "run_script"),
            false
        );
        rmSync(path.join(harness.workspace, "script-ran"), { force: true });
        const workerCall = await harness.worker.callTool({
            name: "run_script",
            arguments: { script: "build", idempotencyKey: "hosted-warm-worker-0001" },
            _meta: harness.meta
        });
        assert.equal(workerCall.isError, true, JSON.stringify(workerCall));
        assert.equal(existsSync(path.join(harness.workspace, "script-ran")), false);

        // Undeclared arguments are denied.
        await assert.rejects(
            harness.orchestrator.callTool({
                name: "run_script",
                arguments: { script: "build", args: ["--host"], idempotencyKey: "hosted-warm-injected-0001" },
                _meta: harness.meta
            }),
            (error: unknown) => error instanceof Error && /Invalid|additional|schema|argument/iu.test(error.message)
        );

        // Warm withdrawal: new submission is refused, while prior task receipt retrieval still succeeds.
        harness.declareScripts({});
        await assert.rejects(
            harness.orchestrator.callTool({
                name: "run_script",
                arguments: { script: "build", idempotencyKey: "hosted-warm-withdrawn-0002" },
                _meta: harness.meta
            }),
            (error: unknown) => error instanceof Error && /declares no such script/u.test(error.message)
        );

        const retrievedReceipt = await harness.orchestrator.callTool({
            name: "run_script",
            arguments: { script: "build", idempotencyKey: "hosted-warm-build-0001" },
            _meta: harness.meta
        });
        assert.notEqual(retrievedReceipt.isError, true, JSON.stringify(retrievedReceipt));
        assert.partialDeepStrictEqual(retrievedReceipt._meta?.["autodev/hosted-command"], {
            taskId: receipt.taskId,
            status: "settled"
        });
        const retrievedTaskResult = await settledCommandResult(harness, receipt.taskId);
        assert.partialDeepStrictEqual(retrievedTaskResult.structuredContent, { commandId: "run_script", status: "succeeded" });
    }
);

test("hosted admission refuses undeclared fresh script keys without consuming durable admission capacity", { timeout: 60_000 }, async (t) => {
    const harness = await createWarmScriptHarness(t, "autodev-hosted-undeclared-capacity-");
    harness.declareScripts({ build: { description: "Build workspace", args: ["--fast"] } });

    const bindingsBefore = hostedIndexEntries(harness.hostedIndexDirectory).length;
    // Distinct fresh keys naming a script the workspace never declares.
    // Each is refused before any durable reservation exists, so none of
    // them may consume native admission or durable identity capacity.
    const refusedKeys = 80;
    for (let index = 0; index < refusedKeys; index += 1) {
        await assert.rejects(
            harness.orchestrator.callTool({
                name: "run_script",
                arguments: { script: `missing-${index}`, idempotencyKey: `hosted-capacity-missing-${index}` },
                _meta: harness.meta
            }),
            (error: unknown) => error instanceof Error && /declares no such script/u.test(error.message)
        );
    }
    assert.deepEqual(nativeTaskRecordIds(harness.taskDirectory), []);
    assert.equal(hostedIndexEntries(harness.hostedIndexDirectory).length, bindingsBefore);
    assert.equal(existsSync(path.join(harness.workspace, "script-ran")), false);

    // A valid physical run is still admitted after the refused keys.
    const admitted = await harness.orchestrator.callTool({
        name: "run_script",
        arguments: { script: "build", idempotencyKey: "hosted-capacity-build-0001" },
        _meta: harness.meta
    });
    assert.notEqual(admitted.isError, true, JSON.stringify(admitted));
    const receipt = admitted._meta?.["autodev/hosted-command"];
    assert.ok(isRecord(receipt), JSON.stringify(admitted));
    assert.partialDeepStrictEqual(admitted.structuredContent, { commandId: "run_script", executionId: receipt.taskId });
    await settledCommandResult(harness, receipt.taskId);
    assert.equal(readFileSync(path.join(harness.workspace, "script-ran"), "utf8"), "build");

    // Withdrawal refuses a fresh key and still recovers the admitted receipt.
    harness.declareScripts({});
    await assert.rejects(
        harness.orchestrator.callTool({
            name: "run_script",
            arguments: { script: "build", idempotencyKey: "hosted-capacity-withdrawn-0002" },
            _meta: harness.meta
        }),
        (error: unknown) => error instanceof Error && /declares no such script/u.test(error.message)
    );
    const retrieved = await harness.orchestrator.callTool({
        name: "run_script",
        arguments: { script: "build", idempotencyKey: "hosted-capacity-build-0001" },
        _meta: harness.meta
    });
    assert.notEqual(retrieved.isError, true, JSON.stringify(retrieved));
    assert.partialDeepStrictEqual(retrieved._meta?.["autodev/hosted-command"], {
        taskId: receipt.taskId,
        status: "settled"
    });
});

/**
Every hosted submission that ends before native admission holds a durable
native record and a durable index binding. Once the index holds the outcome,
the native record is released, so a long run of them never exhausts the
scope's admission capacity.
*/
test("hosted submissions that end before native admission are released once the hosted index holds them", { timeout: 120_000 }, async (t) => {
    const harness = await createWarmScriptHarness(t, "autodev-hosted-not-admitted-", {
        responseBudgetMs: 60_000,
        serviceWithdrawnScripts: ["build"]
    });
    harness.declareScripts({
        build: { description: "Build workspace", args: ["--fast"] },
        keep: { description: "Keep workspace", args: [] }
    });

    const notAdmitted = 70;
    for (let index = 0; index < notAdmitted; index += 1) {
        await assert.rejects(
            harness.orchestrator.callTool({
                name: "run_script",
                arguments: { script: "build", idempotencyKey: `hosted-not-admitted-${index}` },
                _meta: harness.meta
            }),
            (error: unknown) => error instanceof Error
        );
    }

    // Every refused submission passed the gateway's fresh-admission check
    // and holds its own durable binding, settled with the proven
    // non-admission outcome.
    const entries = hostedIndexEntries(harness.hostedIndexDirectory);
    assert.equal(entries.length, notAdmitted);
    assert.ok(
        entries.every((entry) => entry.status === "settled" && entry.notAdmitted === true),
        JSON.stringify(entries.map((entry) => entry.status))
    );
    // The released native records never exhausted admission capacity.
    assert.ok(nativeTaskRecordIds(harness.taskDirectory).length <= 64);

    // A valid physical run is still admitted and still runs.
    const admitted = await harness.orchestrator.callTool({
        name: "run_script",
        arguments: { script: "keep", idempotencyKey: "hosted-not-admitted-keep-0001" },
        _meta: harness.meta
    });
    assert.notEqual(admitted.isError, true, JSON.stringify(admitted));
    const receipt = admitted._meta?.["autodev/hosted-command"];
    assert.ok(isRecord(receipt), JSON.stringify(admitted));
    await settledCommandResult(harness, receipt.taskId);
    assert.equal(readFileSync(path.join(harness.workspace, "script-ran"), "utf8"), "keep");
});

/**
Concurrent callers of one submission key observe one outcome and one native
submission, even while that submission ends before native admission.
*/
test("concurrent callers of one hosted submission key observe one outcome", { timeout: 60_000 }, async (t) => {
    const harness = await createWarmScriptHarness(t, "autodev-hosted-concurrent-", {
        responseBudgetMs: 60_000,
        serviceWithdrawnScripts: ["build"]
    });
    harness.declareScripts({ build: { description: "Build workspace", args: ["--fast"] } });

    const bindingsBefore = hostedIndexEntries(harness.hostedIndexDirectory).length;
    const recordsBefore = nativeTaskRecordIds(harness.taskDirectory).length;
    const call = () =>
        harness.orchestrator.callTool({
            name: "run_script",
            arguments: { script: "build", idempotencyKey: "hosted-concurrent-0001" },
            _meta: harness.meta
        });
    const outcomes = await Promise.allSettled([call(), call(), call()]);
    const messages = new Set<string>();
    const taskIds = new Set<string>();
    for (const outcome of outcomes) {
        if (outcome.status === "rejected") {
            messages.add(String(outcome.reason));
            continue;
        }
        const receipt = outcome.value._meta?.["autodev/hosted-command"];
        assert.ok(isRecord(receipt), JSON.stringify(outcome.value));
        assert.equal(receipt.status, "working", JSON.stringify(outcome.value));
        taskIds.add(String(receipt.taskId));
    }
    assert.equal(messages.size, 1, JSON.stringify([...messages]));

    // One submission, one durable binding, one native record.
    assert.equal(hostedIndexEntries(harness.hostedIndexDirectory).length, bindingsBefore + 1);
    assert.equal(nativeTaskRecordIds(harness.taskDirectory).length, recordsBefore + 1);

    // The one outcome is the settled receipt of that exact submission.
    const settled = await harness.orchestrator.callTool({
        name: "run_script",
        arguments: { script: "build", idempotencyKey: "hosted-concurrent-0001" },
        _meta: harness.meta
    });
    assert.notEqual(settled.isError, true, JSON.stringify(settled));
    const settledReceipt = settled._meta?.["autodev/hosted-command"];
    assert.ok(isRecord(settledReceipt), JSON.stringify(settled));
    assert.equal(settledReceipt.status, "settled", JSON.stringify(settled));
    if (taskIds.size > 0) assert.equal(taskIds.has(String(settledReceipt.taskId)), true);
});

/**
A settled submission keeps its terminal result in the hosted index after its
native record is released, so concurrent repeats of the exact key still get
the original outcome and never start a second run.
*/
test("a released native record lets same-key concurrent recovery return the exact terminal result", { timeout: 120_000 }, async (t) => {
    const harness = await createWarmScriptHarness(t, "autodev-hosted-released-receipt-", {
        serviceWithdrawnScripts: ["build"]
    });
    harness.declareScripts({
        build: { description: "Build workspace", args: ["--fast"] },
        keep: { description: "Keep workspace", args: [] }
    });

    const admitted = await harness.orchestrator.callTool({
        name: "run_script",
        arguments: { script: "keep", idempotencyKey: "hosted-released-keep-0001" },
        _meta: harness.meta
    });
    assert.notEqual(admitted.isError, true, JSON.stringify(admitted));
    const receipt = admitted._meta?.["autodev/hosted-command"];
    assert.ok(isRecord(receipt), JSON.stringify(admitted));
    const taskId = receipt.taskId;
    const originalResult = await settledCommandResult(harness, taskId);
    assert.partialDeepStrictEqual(originalResult.structuredContent, { commandId: "run_script", status: "succeeded" });
    assert.ok(isRecord(originalResult.structuredContent));
    const expectedStructuredContent = { ...originalResult.structuredContent, executionId: taskId };
    assert.equal(readFileSync(path.join(harness.workspace, "script-runs"), "utf8").trim().split("\n").length, 1);

    // Capacity pressure releases the settled native record.
    for (let index = 0; index < 70; index += 1) {
        await assert.rejects(
            harness.orchestrator.callTool({
                name: "run_script",
                arguments: { script: "build", idempotencyKey: `hosted-released-build-${index}` },
                _meta: harness.meta
            }),
            (error: unknown) => error instanceof Error
        );
    }
    assert.equal(nativeTaskRecordIds(harness.taskDirectory).includes(`${taskId}.json`), false);

    // The same key returns the exact retained result to concurrent callers, and starts nothing.
    const key = "hosted-released-keep-0001";
    const repeat = () =>
        harness.orchestrator.callTool({
            name: "run_script",
            arguments: { script: "keep", idempotencyKey: key },
            _meta: harness.meta
        });
    const repeated = await Promise.all([repeat(), repeat(), repeat()]);
    for (const result of repeated) {
        assert.notEqual(result.isError, true, JSON.stringify(result));
        assert.deepEqual(result.structuredContent, expectedStructuredContent);
        assert.deepEqual(result.content, originalResult.content);
        assert.partialDeepStrictEqual(result._meta?.["autodev/hosted-command"], { taskId, status: "settled", idempotencyKey: key });
    }
    assert.equal(readFileSync(path.join(harness.workspace, "script-runs"), "utf8").trim().split("\n").length, 1);
});

/**
A pending receipt reports the deadline the submission was admitted with. A
later change to the workspace's declared timeout, and the withdrawal of the
script itself, never move that deadline.
*/
test("a pending hosted receipt keeps the deadline its submission was admitted with", { timeout: 60_000 }, async (t) => {
    const harness = await createWarmScriptHarness(t, "autodev-hosted-deadline-");
    harness.declareScripts({ hold: { description: "Hold workspace", args: [], timeoutMs: 60_000 } });

    const callHold = () =>
        harness.orchestrator.callTool({
            name: "run_script",
            arguments: { script: "hold", idempotencyKey: "hosted-deadline-hold-0001" },
            _meta: harness.meta
        });
    const assertPending = (reply: Awaited<ReturnType<typeof callHold>>) => {
        assert.partialDeepStrictEqual(reply.structuredContent, { status: "running", deadlineMs: 60_000 });
        const receipt = reply._meta?.["autodev/hosted-command"];
        assert.ok(isRecord(receipt), JSON.stringify(reply));
        assert.equal(receipt.deadlineMs, 60_000);
        return receipt.taskId;
    };

    const taskId = assertPending(await callHold());

    // The workspace changes the declared timeout and then withdraws the
    // script while the command runs.
    harness.declareScripts({ hold: { description: "Hold workspace", args: [], timeoutMs: 5000 } });
    harness.declareScripts({});

    assert.equal(assertPending(await callHold()), taskId);

    // The command runs once and settles once.
    writeFileSync(path.join(harness.workspace, "release-hold"), "", { mode: 0o600 });
    const result = await settledCommandResult(harness, taskId);
    assert.partialDeepStrictEqual(result.structuredContent, { status: "succeeded" });
    assert.equal(readFileSync(path.join(harness.workspace, "script-runs"), "utf8").trim().split("\n").length, 1);
});
