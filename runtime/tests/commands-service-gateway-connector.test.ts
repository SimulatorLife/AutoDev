import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { isRecord, WORKSPACE_CONFIG_SCHEMA } from "@simulatorlife/autodev-core";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { connectCommandsServiceBackend, type ConnectPooledTransportHost, type PooledLiveBackend } from "../src/mcp/chatgpt-backend-pool-transport.ts";
import { hostedNativeRequestId } from "../src/mcp/command-task-store.ts";
import { resolveCommandsScope } from "../src/mcp/commands-main.ts";
import { issueCommandsServiceGrantToken, startRuntimeCommandsService } from "../src/mcp/commands-service.ts";
import { admitExternalWorkspace } from "../src/mcp/external-workspace-admission.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { CHATGPT_CONVERSATION_META_KEY, issueSessionGrant, newGrantSession, SESSION_GRANT_META_KEY } from "../src/mcp/session-grant.ts";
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

interface JsonRecord {
    readonly [key: string]: unknown;
}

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

test(
    "gateway-admitted hosted Commands service keeps warm workspace scripts current across add, admission, withdrawal, and retrieval",
    { timeout: 25_000 },
    async (t) => {
        const directory = mkdtempSync(path.join(tmpdir(), "autodev-hosted-warm-scripts-"));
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
            'fs.writeFileSync("script-ran", process.argv[1]);',
            'console.log("ran:" + process.argv[1]);'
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
            AUTODEV_REPO_ROOT: repositoryRoot,
            PATH: `${path.dirname(node)}:${process.env.PATH ?? ""}`
        };
        ensureLocalAdmission(codexHome);
        const sessionToken = "hosted-warm-scripts-session";
        const meta = { [CHATGPT_CONVERSATION_META_KEY]: sessionToken };
        const conversationKey = createHash("sha256").update(sessionToken).digest("hex").slice(0, 24);
        for (const role of ["orchestrator", "worker"]) {
            admitExternalWorkspace({
                codexHome,
                env: environment,
                conversationKey,
                role,
                workspace,
                admittedBy: "operator"
            });
        }

        const socketDirectory = createShortTemporaryDirectory("adhws-", Buffer.byteLength("/commands.sock"));
        t.after(() => rmSync(socketDirectory, { recursive: true, force: true }));
        const socketPath = path.join(socketDirectory, "commands.sock");
        const resolveScope = (role: string, targetWorkspace: string) =>
            resolveCommandsScope({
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
            { gatewayEnv: environment, commandsScheduler: service.scheduler, admission }
        );
        t.after(() => pool.close());

        const requestInit = { headers: { Authorization: `Bearer ${pool.token}` } };
        const orchestratorClient = new Client({ name: "hosted-warm-orchestrator", version: "1.0.0" });
        const workerClient = new Client({ name: "hosted-warm-worker", version: "1.0.0" });
        const orchestratorTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.commands`), {
            requestInit
        });
        const workerTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/worker.commands`), { requestInit });
        await Promise.all([orchestratorClient.connect(orchestratorTransport), workerClient.connect(workerTransport)]);
        t.after(async () => {
            await Promise.allSettled([orchestratorClient.close(), workerClient.close()]);
        });

        // Empty manifest: run_script is discoverable for orchestrator, but undeclared script is refused.
        const initialTools = await orchestratorClient.listTools({ _meta: meta });
        assert.ok(initialTools.tools.some((tool) => tool.name === "run_script"));
        await assert.rejects(
            orchestratorClient.callTool({
                name: "run_script",
                arguments: { script: "build", idempotencyKey: "hosted-warm-empty-0001" },
                _meta: meta
            }),
            (error: unknown) => error instanceof Error && /Invalid command arguments/u.test(error.message)
        );
        assert.equal(existsSync(path.join(workspace, "script-ran")), false);

        // Warm add: declare build without reconnecting or refreshing tools/list.
        declareScripts({ build: { description: "Build workspace", args: ["--fast"] } });
        const admittedCall = await orchestratorClient.callTool({
            name: "run_script",
            arguments: { script: "build", idempotencyKey: "hosted-warm-build-0001" },
            _meta: meta
        });
        assert.notEqual(admittedCall.isError, true, JSON.stringify(admittedCall));
        const receipt = admittedCall._meta?.["autodev/hosted-command"];
        assert.ok(isRecord(receipt), JSON.stringify(admittedCall));
        assert.equal(typeof receipt.taskId, "string");
        assert.partialDeepStrictEqual(admittedCall.structuredContent, { commandId: "run_script", executionId: receipt.taskId });
        const taskResult = await orchestratorClient.request(
            { method: "tasks/result", params: { taskId: receipt.taskId, _meta: meta } },
            CallToolResultSchema
        );
        assert.partialDeepStrictEqual(taskResult.structuredContent, { commandId: "run_script", status: "succeeded" });
        assert.equal(readFileSync(path.join(workspace, "script-ran"), "utf8"), "build");

        // Workspace manifest cannot grant run_script to a non-privileged role.
        const workerTools = await workerClient.listTools({ _meta: meta });
        assert.equal(
            workerTools.tools.some((tool) => tool.name === "run_script"),
            false
        );
        rmSync(path.join(workspace, "script-ran"), { force: true });
        const workerCall = await workerClient.callTool({
            name: "run_script",
            arguments: { script: "build", idempotencyKey: "hosted-warm-worker-0001" },
            _meta: meta
        });
        assert.equal(workerCall.isError, true, JSON.stringify(workerCall));
        assert.equal(existsSync(path.join(workspace, "script-ran")), false);

        // Undeclared arguments are denied.
        await assert.rejects(
            orchestratorClient.callTool({
                name: "run_script",
                arguments: { script: "build", args: ["--host"], idempotencyKey: "hosted-warm-injected-0001" },
                _meta: meta
            }),
            (error: unknown) => error instanceof Error && /Invalid|additional|schema|argument/iu.test(error.message)
        );

        // Warm withdrawal: new submission is refused, while prior task receipt retrieval still succeeds.
        declareScripts({});
        await assert.rejects(
            orchestratorClient.callTool({
                name: "run_script",
                arguments: { script: "build", idempotencyKey: "hosted-warm-withdrawn-0002" },
                _meta: meta
            }),
            (error: unknown) => error instanceof Error && /Invalid command arguments/u.test(error.message)
        );

        const retrievedReceipt = await orchestratorClient.callTool({
            name: "run_script",
            arguments: { script: "build", idempotencyKey: "hosted-warm-build-0001" },
            _meta: meta
        });
        assert.notEqual(retrievedReceipt.isError, true, JSON.stringify(retrievedReceipt));
        assert.partialDeepStrictEqual(retrievedReceipt._meta?.["autodev/hosted-command"], {
            taskId: receipt.taskId,
            status: "settled"
        });
        const retrievedTaskResult = await orchestratorClient.request(
            { method: "tasks/result", params: { taskId: receipt.taskId, _meta: meta } },
            CallToolResultSchema
        );
        assert.partialDeepStrictEqual(retrievedTaskResult.structuredContent, { commandId: "run_script", status: "succeeded" });
    }
);
