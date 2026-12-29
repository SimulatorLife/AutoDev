import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { CONTROL_API_OPERATIONS_PATH, EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID } from "@simulatorlife/autodev-core";
import { identifyProject } from "@simulatorlife/autodev-data/workspaces";

import { getOperationHistory } from "../src/control-api/operation-audit.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { createChatgptSessionObserver } from "../src/mcp/chatgpt-session-observation.ts";
import { admitExternalWorkspace, revokeExternalWorkspace } from "../src/mcp/external-workspace-admission.ts";
import { ExternalWorkspaceAdmissionError, readExternalWorkspaceState, resolveExternalWorkspaceGrant } from "../src/mcp/external-workspace-state.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import {
    configureExternalMcpTelemetry,
    getFinishedSpans,
    resetTelemetryForTest,
    setTestExporter,
    shutdownTelemetryForTest
} from "../src/mcp/mcp-telemetry.ts";
import { issueSessionGrant } from "../src/mcp/session-grant.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { probeNativeTaskListing } from "../src/platform/mcp-gateway-task-listing.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";
import type { NativeSessionObservation } from "../src/shared/native-session-observation.ts";
import { errorCode, makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";
import { externalWorkspacesStorePath } from "./support/external-workspace-store.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SERVICE_TOKEN = "e".repeat(64);
const OPERATOR_ACTOR = "external-workspace-operator";
const VIEWER_ACTOR = "external-workspace-viewer";

function digestFor(rawConversationId: string): string {
    return createHash("sha256").update(rawConversationId.trim()).digest("hex").slice(0, 24);
}

/**
A tiny stdio MCP server that reports its own `process.cwd()`, role,
coordinator session, and supports native Tasks (`tools/call` with `task`,
`tasks/list`, `tasks/get`, `tasks/result`).
*/
const MOCK_MCP_SERVER_SCRIPT = String.raw`
const readline = require("node:readline");
const tasks = new Map();
let seq = 0;
const rl = readline.createInterface({ input: process.stdin });
function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
}
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({
      id: req.id,
      result: {
        protocolVersion: "2025-11-25",
        serverInfo: { name: "mock-workspace-mcp", version: "1.0.0" },
        capabilities: { tools: {}, tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } } }
      }
    });
    return;
  }
  if (req.method === "tools/list") {
    send({
      id: req.id,
      result: {
        tools: [
          {
            name: "inspect_workspace",
            description: "Return active workspace metadata",
            inputSchema: { type: "object", properties: { path: { type: "string" } } }
          }
        ]
      }
    });
    return;
  }
  if (req.method === "tools/call") {
    const info = {
      cwd: process.cwd(),
      role: process.env.AUTODEV_AGENT_ROLE || null,
      workspace: process.env.AUTODEV_MCP_WORKSPACE || null,
      coordinator: process.env.AUTODEV_XACPX_COORDINATOR_SESSION || null,
      requestedArgPath: req.params?.arguments?.path ?? null
    };
    if (req.params?.task) {
      const id = "task-" + (++seq) + "-" + process.pid;
      const now = new Date().toISOString();
      const task = {
        taskId: id,
        status: "completed",
        createdAt: now,
        lastUpdatedAt: now,
        ttl: 60000
      };
      tasks.set(id, { task, result: { content: [{ type: "text", text: JSON.stringify(info) }] } });
      send({ id: req.id, result: { task } });
      return;
    }
    send({
      id: req.id,
      result: { content: [{ type: "text", text: JSON.stringify(info) }] }
    });
    return;
  }
  if (req.method === "tasks/list") {
    send({ id: req.id, result: { tasks: Array.from(tasks.values(), (t) => t.task) } });
    return;
  }
  if (req.method === "tasks/get") {
    const entry = tasks.get(req.params?.taskId);
    if (!entry) {
      send({ id: req.id, error: { code: -32602, message: "Not found" } });
      return;
    }
    send({ id: req.id, result: entry.task });
    return;
  }
  if (req.method === "tasks/result") {
    const entry = tasks.get(req.params?.taskId);
    if (!entry) {
      send({ id: req.id, error: { code: -32602, message: "Not found" } });
      return;
    }
    send({ id: req.id, result: entry.result });
    return;
  }
});
`;

async function postPool(
    port: number,
    token: string,
    route: string,
    body: Record<string, unknown>,
    sessionId?: string
): Promise<{
    status: number;
    sessionId: string | null;
    json: Record<string, unknown>;
}> {
    const response = await fetch(`http://127.0.0.1:${String(port)}/mcp/${route}`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
            ...(sessionId && { "mcp-session-id": sessionId })
        },
        body: JSON.stringify(body)
    });
    return {
        status: response.status,
        sessionId: response.headers.get("mcp-session-id"),
        json: (await response.json()) as Record<string, unknown>
    };
}

test.before(async () => {
    await shutdownTelemetryForTest();
    setTestExporter(new InMemorySpanExporter());
    // The shared gateway is the producer of the tools/call observation; a
    // process that declares no producer exports nothing.
    configureExternalMcpTelemetry("pooled", "http://127.0.0.1:4318/v1/traces", {});
});

test.beforeEach(() => {
    resetTelemetryForTest();
});

test.after(async () => {
    await shutdownTelemetryForTest();
    setTestExporter(null);
});

test("external workspace admission rejects protected roots, tampered files, forged grants, and unapproved rebinds", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-ext-adm-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    const projectA = path.join(home, "project-a");
    const projectB = path.join(home, "project-b");
    for (const directory of [codexHome, projectA, projectB]) mkdirSync(directory);
    ensureLocalAdmission(codexHome);
    const environment = { HOME: home, CODEX_HOME: codexHome };
    const conversationKey = digestFor("chatgpt-conv-policy");

    // Protected roots (home, ancestors, codexHome, relative paths) are refused.
    for (const forbidden of [home, path.dirname(home), codexHome, "relative/path"]) {
        assert.throws(
            () =>
                admitExternalWorkspace({
                    codexHome,
                    env: environment,
                    conversationKey,
                    role: "orchestrator",
                    workspace: forbidden,
                    admittedBy: "operator"
                }),
            (error: unknown) => error instanceof ExternalWorkspaceAdmissionError && error.code === "workspace_refused"
        );
    }

    // Valid admission succeeds and signs a verifiable canonical grant.
    const first = admitExternalWorkspace({
        codexHome,
        env: environment,
        conversationKey,
        role: "orchestrator",
        workspace: projectA,
        admittedBy: "operator"
    });
    assert.equal(first.rebound, false);
    assert.equal(first.binding.workspace, projectA);
    const admission = readLocalAdmission(codexHome)!;
    const resolved = resolveExternalWorkspaceGrant(codexHome, admission.secret, {
        conversationKey,
        role: "orchestrator"
    });
    assert.ok(resolved);
    assert.equal(resolved.claims.workspace, projectA);
    assert.equal(resolved.claims.role, "orchestrator");

    // Rebind without explicit rebind:true is refused with already_bound.
    assert.throws(
        () =>
            admitExternalWorkspace({
                codexHome,
                env: environment,
                conversationKey,
                role: "orchestrator",
                workspace: projectB,
                admittedBy: "operator"
            }),
        (error: unknown) => error instanceof ExternalWorkspaceAdmissionError && error.code === "already_bound"
    );

    // Explicit rebind:true mints a brand-new bindingId and session.
    const second = admitExternalWorkspace({
        codexHome,
        env: environment,
        conversationKey,
        role: "orchestrator",
        workspace: projectB,
        admittedBy: "operator",
        rebind: true
    });
    assert.equal(second.rebound, true);
    assert.notEqual(second.binding.bindingId, first.binding.bindingId);
    assert.notEqual(second.binding.session, first.binding.session);

    // Tampered grant (signed with wrong secret) fails closed.
    const storePath = externalWorkspacesStorePath(codexHome);
    const store = JSON.parse(readFileSync(storePath, "utf8")) as {
        version: 1;
        bindings: Array<Record<string, unknown>>;
        pending: unknown[];
    };
    const originalGrant = store.bindings[0]!.grant;
    store.bindings[0]!.grant = issueSessionGrant("wrong-secret".repeat(6), {
        workspace: projectB,
        role: "orchestrator",
        session: second.binding.session
    });
    writeFileSync(storePath, JSON.stringify(store, null, 2) + "\n", {
        mode: 0o600
    });
    assert.equal(
        resolveExternalWorkspaceGrant(codexHome, admission.secret, {
            conversationKey,
            role: "orchestrator"
        }),
        null
    );

    // Restore valid grant, then verify insecure permissions fail closed.
    store.bindings[0]!.grant = originalGrant;
    writeFileSync(storePath, JSON.stringify(store, null, 2) + "\n", {
        mode: 0o600
    });
    chmodSync(storePath, 0o644);
    assert.throws(
        () => readExternalWorkspaceState(codexHome),
        (error: unknown) => error instanceof ExternalWorkspaceAdmissionError && error.code === "store_unreadable"
    );
    assert.equal(
        resolveExternalWorkspaceGrant(codexHome, admission.secret, {
            conversationKey,
            role: "orchestrator"
        }),
        null
    );
    chmodSync(storePath, 0o600);
});

test("external-admitted backend pool enforces concurrent workspace isolation, rebind, revocation, and restart persistence", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-ext-pool-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    const catalogueDirectory = path.join(home, "autodev-catalogue");
    const projectA = path.join(home, "AutoDev-repo");
    const projectB = path.join(home, "adhoc-other-project");
    for (const directory of [codexHome, catalogueDirectory, projectA, projectB]) {
        mkdirSync(directory);
    }
    const projectAId = identifyProject(projectA).projectId;
    const projectBId = identifyProject(projectB).projectId;
    ensureLocalAdmission(codexHome);
    const environment = { HOME: home, CODEX_HOME: codexHome };

    const observations: NativeSessionObservation[] = [];
    const startPool = () =>
        startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "orchestrator.filesystem": {
                        kind: "external-admitted",
                        role: "orchestrator",
                        server: "filesystem",
                        tools: ["inspect_workspace"]
                    },
                    "orchestrator.xacpx": {
                        kind: "external-admitted",
                        role: "orchestrator",
                        server: "xacpx",
                        tools: ["inspect_workspace"]
                    }
                }
            },
            {
                gatewayEnv: { HOME: home, CODEX_HOME: codexHome },
                chatgptSessions: createChatgptSessionObserver(async (obs) => {
                    observations.push(obs);
                }),
                admission: createGatewayAdmission({
                    repositoryRoot: catalogueDirectory,
                    node: process.execPath,
                    home,
                    codexHome,
                    catalogueWorkspace: catalogueDirectory,
                    runtimeSource: path.resolve(import.meta.dirname, "../src"),
                    backend: () => ({
                        command: process.execPath,
                        args: ["-e", MOCK_MCP_SERVER_SCRIPT]
                    })
                })
            }
        );

    const convARaw = "openai-session-alpha-1111";
    const convBRaw = "openai-session-beta-2222";
    const convADigest = digestFor(convARaw);
    const convBDigest = digestFor(convBRaw);

    let pool = await startPool();
    try {
        // 1. Unbound external conversation can discover tools (initialize + tools/list).
        const initFs = await postPool(pool.port, pool.token, "orchestrator.filesystem", {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
                protocolVersion: "2025-11-25",
                capabilities: {},
                clientInfo: { name: "chatgpt", version: "1.0" }
            }
        });
        assert.equal(initFs.status, 200);
        assert.ok(initFs.sessionId);
        const listFs = await postPool(
            pool.port,
            pool.token,
            "orchestrator.filesystem",
            { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
            initFs.sessionId
        );
        assert.equal((listFs.json.result as { tools: unknown[] }).tools.length, 1);

        // 2. Missing conversation identity is refused (never falls back to catalogueDirectory).
        const noConv = await postPool(
            pool.port,
            pool.token,
            "orchestrator.filesystem",
            {
                jsonrpc: "2.0",
                id: 3,
                method: "tools/call",
                params: { name: "inspect_workspace", arguments: { path: projectA } }
            },
            initFs.sessionId
        );
        assert.equal((noConv.json.error as { code: number }).code, -32_000);
        assert.match((noConv.json.error as { message: string }).message, /conversation identity/u);

        // 3. Unbound external conversation is refused even if agent supplies a path argument,
        // and records a pending admission request.
        const unboundCall = await postPool(
            pool.port,
            pool.token,
            "orchestrator.filesystem",
            {
                jsonrpc: "2.0",
                id: 4,
                method: "tools/call",
                params: {
                    name: "inspect_workspace",
                    arguments: { path: projectA },
                    _meta: { "openai/session": convARaw }
                }
            },
            initFs.sessionId
        );
        assert.equal((unboundCall.json.error as { code: number }).code, -32_000);
        assert.match((unboundCall.json.error as { message: string }).message, new RegExp(convADigest));
        const pendingState = readExternalWorkspaceState(codexHome);
        assert.equal(pendingState.bindings.length, 0);
        assert.equal(pendingState.pending.length, 1);
        assert.equal(pendingState.pending[0]!.conversationKey, convADigest);

        // Unbound tasks/list is also refused.
        const unboundTasks = await postPool(
            pool.port,
            pool.token,
            "orchestrator.filesystem",
            {
                jsonrpc: "2.0",
                id: 5,
                method: "tasks/list",
                params: { _meta: { "openai/session": convARaw } }
            },
            initFs.sessionId
        );
        assert.equal((unboundTasks.json.error as { code: number }).code, -32_000);

        // 4. Operator admits convA -> projectA and convB -> projectB concurrently.
        admitExternalWorkspace({
            codexHome,
            env: environment,
            conversationKey: convADigest,
            role: "orchestrator",
            workspace: projectA,
            admittedBy: "operator"
        });
        admitExternalWorkspace({
            codexHome,
            env: environment,
            conversationKey: convBDigest,
            role: "orchestrator",
            workspace: projectB,
            admittedBy: "operator"
        });

        const initXacpx = await postPool(pool.port, pool.token, "orchestrator.xacpx", {
            jsonrpc: "2.0",
            id: 10,
            method: "initialize",
            params: {
                protocolVersion: "2025-11-25",
                capabilities: {},
                clientInfo: { name: "chatgpt", version: "1.0" }
            }
        });
        assert.ok(initXacpx.sessionId);

        // Concurrent calls across both conversations on filesystem + xacpx.
        const [fsA, fsB, xacpxA, xacpxB] = await Promise.all([
            postPool(
                pool.port,
                pool.token,
                "orchestrator.filesystem",
                {
                    jsonrpc: "2.0",
                    id: 11,
                    method: "tools/call",
                    params: {
                        name: "inspect_workspace",
                        arguments: { path: projectB }, // agent-supplied cross-project path must NOT change scope!
                        _meta: { "openai/session": convARaw }
                    }
                },
                initFs.sessionId
            ),
            postPool(
                pool.port,
                pool.token,
                "orchestrator.filesystem",
                {
                    jsonrpc: "2.0",
                    id: 12,
                    method: "tools/call",
                    params: {
                        name: "inspect_workspace",
                        arguments: { path: projectA },
                        _meta: { "openai/session": convBRaw }
                    }
                },
                initFs.sessionId
            ),
            postPool(
                pool.port,
                pool.token,
                "orchestrator.xacpx",
                {
                    jsonrpc: "2.0",
                    id: 13,
                    method: "tools/call",
                    params: {
                        name: "inspect_workspace",
                        arguments: {},
                        _meta: { "openai/session": convARaw }
                    }
                },
                initXacpx.sessionId
            ),
            postPool(
                pool.port,
                pool.token,
                "orchestrator.xacpx",
                {
                    jsonrpc: "2.0",
                    id: 14,
                    method: "tools/call",
                    params: {
                        name: "inspect_workspace",
                        arguments: {},
                        _meta: { "openai/session": convBRaw }
                    }
                },
                initXacpx.sessionId
            )
        ]);

        const parsePayload = (response: { json: Record<string, unknown> }) =>
            JSON.parse((response.json.result as { content: Array<{ text: string }> }).content[0]!.text) as {
                cwd: string;
                role: string;
                workspace: string;
                coordinator: string | null;
            };

        const payloadFsA = parsePayload(fsA);
        const payloadFsB = parsePayload(fsB);
        const payloadXacpxA = parsePayload(xacpxA);
        const payloadXacpxB = parsePayload(xacpxB);

        assert.equal(payloadFsA.cwd, projectA);
        assert.equal(payloadFsA.workspace, projectA);
        assert.equal(payloadFsB.cwd, projectB);
        assert.equal(payloadFsB.workspace, projectB);

        // XACPX coordinators are isolated per conversation & carry chatgpt: namespace.
        assert.equal(payloadXacpxA.cwd, projectA);
        assert.equal(payloadXacpxB.cwd, projectB);
        assert.match(payloadXacpxA.coordinator ?? "", /^chatgpt:orchestrator:AutoDev-repo:/u);
        assert.match(payloadXacpxB.coordinator ?? "", /^chatgpt:orchestrator:adhoc-other-project:/u);
        assert.notEqual(payloadXacpxA.coordinator, payloadXacpxB.coordinator);

        // Verify OTel spans and native observations carry each physical project ID.
        const spans = getFinishedSpans();
        const workspacesObserved = new Set(spans.map((span) => span.attributes["autodev.workspace"]));
        const workspaceKeys = [...workspacesObserved].filter((workspace): workspace is string => typeof workspace === "string");
        assert.ok(workspacesObserved.has(projectAId), `workspace span keys: ${workspaceKeys.join(", ")}`);
        assert.ok(workspacesObserved.has(projectBId));
        assert.ok(!workspacesObserved.has("autodev-catalogue"));
        assert.ok(observations.some((obs) => obs.workspace === projectAId));
        assert.ok(observations.some((obs) => obs.workspace === projectBId));

        // 5. Task isolation across concurrent conversations & rebind isolation.
        const createdTaskA = await postPool(
            pool.port,
            pool.token,
            "orchestrator.filesystem",
            {
                jsonrpc: "2.0",
                id: 20,
                method: "tools/call",
                params: {
                    name: "inspect_workspace",
                    arguments: {},
                    task: { ttl: 60_000 },
                    _meta: { "openai/session": convARaw }
                }
            },
            initFs.sessionId
        );
        const taskIdA = (createdTaskA.json.result as { task: { taskId: string } }).task.taskId;
        assert.ok(taskIdA);

        // convB cannot see or read convA's task!
        const convBTaskList = await postPool(
            pool.port,
            pool.token,
            "orchestrator.filesystem",
            {
                jsonrpc: "2.0",
                id: 21,
                method: "tasks/list",
                params: { _meta: { "openai/session": convBRaw } }
            },
            initFs.sessionId
        );
        assert.deepEqual((convBTaskList.json.result as { tasks: unknown[] }).tasks, []);
        const convBTaskGet = await postPool(
            pool.port,
            pool.token,
            "orchestrator.filesystem",
            {
                jsonrpc: "2.0",
                id: 22,
                method: "tasks/get",
                params: { taskId: taskIdA, _meta: { "openai/session": convBRaw } }
            },
            initFs.sessionId
        );
        assert.ok(convBTaskGet.json.error);

        // 6. Rebind convA to projectB: new scope is used, old task from projectA is NOT moved!
        admitExternalWorkspace({
            codexHome,
            env: environment,
            conversationKey: convADigest,
            role: "orchestrator",
            workspace: projectB,
            admittedBy: "operator",
            rebind: true
        });
        const reboundCall = await postPool(
            pool.port,
            pool.token,
            "orchestrator.filesystem",
            {
                jsonrpc: "2.0",
                id: 23,
                method: "tools/call",
                params: {
                    name: "inspect_workspace",
                    arguments: {},
                    _meta: { "openai/session": convARaw }
                }
            },
            initFs.sessionId
        );
        assert.equal(parsePayload(reboundCall).cwd, projectB);

        const oldTaskAfterRebind = await postPool(
            pool.port,
            pool.token,
            "orchestrator.filesystem",
            {
                jsonrpc: "2.0",
                id: 24,
                method: "tasks/get",
                params: { taskId: taskIdA, _meta: { "openai/session": convARaw } }
            },
            initFs.sessionId
        );
        assert.ok(oldTaskAfterRebind.json.error);

        // 7. Revocation takes effect immediately without restarting the pool.
        const revoked = revokeExternalWorkspace({
            codexHome,
            conversationKey: convADigest,
            role: "orchestrator"
        });
        assert.equal(revoked.revoked, true);
        const afterRevoke = await postPool(
            pool.port,
            pool.token,
            "orchestrator.filesystem",
            {
                jsonrpc: "2.0",
                id: 25,
                method: "tools/call",
                params: {
                    name: "inspect_workspace",
                    arguments: {},
                    _meta: { "openai/session": convARaw }
                }
            },
            initFs.sessionId
        );
        assert.equal((afterRevoke.json.error as { code: number }).code, -32_000);
    } finally {
        await pool.close();
    }

    // 8. Restarting the backend pool preserves convB's persisted operator binding.
    pool = await startPool();
    try {
        // Unbound native task-listing probe against external-admitted route must
        // verify tasks.list advertisement AND exact unbound refusal, not admitted task listing.
        const taskProbe = await probeNativeTaskListing(new URL(`http://127.0.0.1:${String(pool.port)}/mcp/orchestrator.filesystem`), pool.token, {
            expectUnboundRefusal: true
        });
        assert.equal(taskProbe.status, "unbound-refusal");

        const initAfterRestart = await postPool(pool.port, pool.token, "orchestrator.filesystem", {
            jsonrpc: "2.0",
            id: 30,
            method: "initialize",
            params: {
                protocolVersion: "2025-11-25",
                capabilities: {},
                clientInfo: { name: "chatgpt", version: "1.0" }
            }
        });
        assert.ok(initAfterRestart.sessionId);
        const convBAfterRestart = await postPool(
            pool.port,
            pool.token,
            "orchestrator.filesystem",
            {
                jsonrpc: "2.0",
                id: 31,
                method: "tools/call",
                params: {
                    name: "inspect_workspace",
                    arguments: {},
                    _meta: { "openai/session": convBRaw }
                }
            },
            initAfterRestart.sessionId
        );
        const payload = JSON.parse((convBAfterRestart.json.result as { content: Array<{ text: string }> }).content[0]!.text) as { cwd: string };
        assert.equal(payload.cwd, projectB);
    } finally {
        await pool.close();
    }
});

test("external workspace admissions share canonical CLI, MCP, and authenticated HTTP operations", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-ext-api-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    const projectA = path.join(home, "project-a");
    const projectB = path.join(home, "project-b");
    for (const directory of [codexHome, projectA, projectB]) mkdirSync(directory);
    ensureLocalAdmission(codexHome);
    const convDigest = digestFor("control-api-conv");
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        CODEX_HOME: codexHome
    };
    const operations = createAutoDevelopmentCli({
        environment,
        operatorActor: OPERATOR_ACTOR
    });

    const directHttp = await operations.fetch(new Request("http://autodev.test/list-external-workspace-admissions"));
    assert.equal(directHttp.status, 200);
    const directHttpEnvelope = (await directHttp.json()) as {
        readonly data: Record<string, unknown>;
    };
    assert.equal(directHttpEnvelope.data.schema, EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID);
    assert.deepEqual(directHttpEnvelope.data.bindings, []);

    const cliOutput: string[] = [];
    let cliExitCode = 0;
    await operations.serve(["list-external-workspace-admissions", "--json"], {
        exit: (code) => {
            cliExitCode = code;
        },
        stdout: (chunk) => {
            cliOutput.push(chunk);
        }
    });
    assert.equal(cliExitCode, 0);
    const cliEnvelope = JSON.parse(cliOutput.join("")) as {
        readonly data?: Record<string, unknown>;
    };
    assert.deepEqual(cliEnvelope.data ?? cliEnvelope, directHttpEnvelope.data);

    const mcpRequest = async (id: number, method: string, parameters?: Record<string, unknown>) =>
        operations.fetch(
            new Request("http://autodev.test/mcp", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream"
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    method,
                    ...(parameters && { params: parameters })
                })
            })
        );
    const toolsResponse = await mcpRequest(1, "tools/list");
    const toolsEnvelope = (await toolsResponse.json()) as {
        readonly result?: {
            readonly tools?: readonly { readonly name?: string }[];
        };
    };
    const toolNames = toolsEnvelope.result?.tools?.map((tool) => tool.name) ?? [];
    assert.ok(toolNames.includes("admit-external-workspace"));
    assert.ok(toolNames.includes("revoke-external-workspace"));

    const mcpReadResponse = await mcpRequest(2, "tools/call", {
        name: "list-external-workspace-admissions",
        arguments: {}
    });
    const mcpReadEnvelope = (await mcpReadResponse.json()) as {
        readonly result?: {
            readonly content?: readonly {
                readonly type?: string;
                readonly text?: string;
            }[];
        };
    };
    const mcpText = mcpReadEnvelope.result?.content?.find((content) => content.type === "text")?.text;
    assert.ok(mcpText);
    assert.deepEqual(JSON.parse(mcpText), directHttpEnvelope.data);

    const previousEnvironment = new Map<string, string | undefined>();
    const controlApiEnvironment = {
        AUTODEV_CONTROL_API_TOKEN: SERVICE_TOKEN,
        AUTODEV_CONTROL_VIEWERS: VIEWER_ACTOR,
        AUTODEV_CONTROL_OPERATORS: OPERATOR_ACTOR,
        HOME: home
    };
    for (const [key, value] of Object.entries(controlApiEnvironment)) {
        previousEnvironment.set(key, process.env[key]);
        process.env[key] = value;
    }
    const callApi = async (operation: string, method: string, actor: string, body?: Record<string, unknown>) => {
        const route = `${CONTROL_API_OPERATIONS_PATH}/${operation}`;
        const request = makeRequest(method, route, body);
        Object.assign(request.headers, {
            authorization: `Bearer ${SERVICE_TOKEN}`,
            "x-autodev-actor": actor,
            ...(operation === "mcp" && {
                accept: "application/json, text/event-stream"
            })
        });
        const response = responseRecorder();
        await didHandleControlApiRequest(request, response, route, {
            repositoryRoot: REPOSITORY_ROOT,
            codexHome
        });
        return {
            status: response.statusCode,
            headers: response.headers,
            body: responseBody(response)
        };
    };

    try {
        const initial = await callApi("list-external-workspace-admissions", "GET", OPERATOR_ACTOR);
        assert.equal(initial.status, 200);
        const initialData = initial.body?.data as Record<string, unknown>;
        assert.deepEqual(initialData, directHttpEnvelope.data);
        assert.equal(initial.headers["cache-control"], "no-store");
        assert.match(String(initial.headers.vary), /Authorization/u);
        assert.deepEqual(getOperationHistory(), [], "read operations do not create audit records");

        const initialRevision = String(initialData.revision);
        const viewerAttempt = await callApi("admit-external-workspace", "POST", VIEWER_ACTOR, {
            expectedRevision: initialRevision,
            conversationKey: convDigest,
            role: "orchestrator",
            workspace: projectA
        });
        assert.equal(viewerAttempt.status, 403);

        const assertViewerAdmissionDenied = async () => {
            const viewerAudit = getOperationHistory("/control/mcp-gateway/external-workspaces")[0];
            assert.equal(viewerAudit?.action, "update_external_workspace_admissions");
            assert.equal(viewerAudit?.actor, VIEWER_ACTOR);
            assert.equal(viewerAudit?.actorRole, "viewer");
            assert.equal(viewerAudit?.outcome, "denied");
            assert.equal(viewerAudit?.reason, "operator_required");
            assert.equal(viewerAudit?.changes, null);

            const viewerTools = await callApi("mcp", "POST", VIEWER_ACTOR, {
                jsonrpc: "2.0",
                id: 3,
                method: "tools/list"
            });
            assert.equal(viewerTools.status, 200);
            const viewerToolNames =
                (viewerTools.body?.result as { readonly tools?: readonly { readonly name?: string }[] } | undefined)?.tools?.map(
                    (tool) => tool.name
                ) ?? [];
            assert.ok(viewerToolNames.includes("list-external-workspace-admissions"));
            assert.ok(!viewerToolNames.includes("admit-external-workspace"));
            assert.ok(!viewerToolNames.includes("revoke-external-workspace"));

            const viewerMcpMutation = await callApi("mcp", "POST", VIEWER_ACTOR, {
                jsonrpc: "2.0",
                id: 4,
                method: "tools/call",
                params: {
                    name: "admit-external-workspace",
                    arguments: {
                        expectedRevision: initialRevision,
                        conversationKey: convDigest,
                        role: "orchestrator",
                        workspace: projectA
                    }
                }
            });
            assert.equal(viewerMcpMutation.status, 403);
            const viewerMcpAudit = getOperationHistory("/control/mcp-gateway/external-workspaces").find(
                (entry) => entry.outcome === "denied" && entry.actor === VIEWER_ACTOR
            );
            assert.equal(viewerMcpAudit?.action, "update_external_workspace_admissions");
            assert.equal(viewerMcpAudit?.reason, "operator_required");
        };
        await assertViewerAdmissionDenied();

        const wrongMethod = await callApi("admit-external-workspace", "GET", OPERATOR_ACTOR);
        assert.equal(wrongMethod.status, 405);
        assert.equal(wrongMethod.headers.allow, "POST");

        const missingBody = await callApi("admit-external-workspace", "POST", OPERATOR_ACTOR);
        assert.equal(missingBody.status, 415);
        assert.equal(errorCode(missingBody.body), "autodev_control_api_content_type");

        const invalidBody = await callApi("admit-external-workspace", "POST", OPERATOR_ACTOR, {
            expectedRevision: initialRevision,
            conversationKey: convDigest,
            role: "orchestrator",
            workspace: projectA,
            action: "admit"
        });
        assert.equal(invalidBody.status, 400);

        const admitted = await callApi("admit-external-workspace", "POST", OPERATOR_ACTOR, {
            expectedRevision: initialRevision,
            conversationKey: convDigest,
            role: "orchestrator",
            workspace: projectA
        });
        assert.equal(admitted.status, 200);
        const admittedData = admitted.body?.data as Record<string, unknown>;
        const bindings = admittedData.bindings as Array<Record<string, unknown>>;
        assert.equal(bindings.length, 1);
        assert.equal(bindings[0]!.workspace, projectA);
        assert.equal(bindings[0]!.admittedBy, OPERATOR_ACTOR);
        assert.equal("grant" in bindings[0]!, false);

        const stale = await callApi("admit-external-workspace", "POST", OPERATOR_ACTOR, {
            expectedRevision: initialRevision,
            conversationKey: convDigest,
            role: "orchestrator",
            workspace: projectB,
            rebind: true
        });
        assert.equal(stale.status, 409);
        assert.equal(errorCode(stale.body), "autodev_external_workspace_revision_mismatch");

        const currentRevision = String(admittedData.revision);
        const homeRejected = await callApi("admit-external-workspace", "POST", OPERATOR_ACTOR, {
            expectedRevision: currentRevision,
            conversationKey: convDigest,
            role: "orchestrator",
            workspace: home,
            rebind: true
        });
        assert.equal(homeRejected.status, 400);
        assert.equal(errorCode(homeRejected.body), "autodev_external_workspace_workspace_refused");

        const oversized = await callApi("admit-external-workspace", "POST", OPERATOR_ACTOR, {
            expectedRevision: currentRevision,
            conversationKey: convDigest,
            role: "orchestrator",
            workspace: "x".repeat(32_768)
        });
        assert.equal(oversized.status, 413);
        assert.equal(errorCode(oversized.body), "autodev_control_api_payload_too_large");

        const revoked = await callApi("revoke-external-workspace", "POST", OPERATOR_ACTOR, {
            expectedRevision: currentRevision,
            conversationKey: convDigest,
            role: "orchestrator"
        });
        assert.equal(revoked.status, 200);
        assert.deepEqual((revoked.body?.data as Record<string, unknown>).bindings, []);

        const mutationAudits = getOperationHistory("/control/mcp-gateway/external-workspaces").filter(
            (entry) => entry.action === "update_external_workspace_admissions"
        );
        const operatorSuccess = mutationAudits.find((entry) => entry.actor === OPERATOR_ACTOR && entry.outcome === "ok");
        assert.equal(operatorSuccess?.actorRole, "operator");
        assert.equal(operatorSuccess?.changes, null);
        assert.ok(mutationAudits.some((entry) => entry.reason === "revision_mismatch"));
        assert.ok(mutationAudits.some((entry) => entry.reason === "workspace_refused"));
        assert.ok(mutationAudits.some((entry) => entry.reason === "autodev_control_api_payload_too_large"));

        const legacyRoute = "/control/mcp-gateway/external-workspaces";
        const legacyRequest = makeRequest("GET", legacyRoute);
        Object.assign(legacyRequest.headers, {
            authorization: `Bearer ${SERVICE_TOKEN}`,
            "x-autodev-actor": OPERATOR_ACTOR
        });
        const legacyResponse = responseRecorder();
        await didHandleControlApiRequest(legacyRequest, legacyResponse, legacyRoute, { repositoryRoot: REPOSITORY_ROOT, codexHome });
        assert.equal(legacyResponse.statusCode, 404);

        const parityConversationKey = digestFor("canonical-operation-parity");
        const readRevision = async (): Promise<string> => {
            const response = await operations.fetch(new Request("http://autodev.test/list-external-workspace-admissions"));
            assert.equal(response.status, 200);
            const envelope = (await response.json()) as {
                readonly data: { readonly revision: string };
            };
            return envelope.data.revision;
        };
        const runCliOperation = async (operation: string, input: Record<string, string | boolean>): Promise<Record<string, unknown>> => {
            const arguments_ = [operation];
            for (const [key, value] of Object.entries(input)) {
                const option = key.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);
                if (typeof value === "boolean") {
                    if (value) arguments_.push(`--${option}`);
                } else {
                    arguments_.push(`--${option}`, value);
                }
            }
            arguments_.push("--json");
            let exitCode = 0;
            const output: string[] = [];
            await operations.serve(arguments_, {
                exit: (code) => {
                    exitCode = code;
                },
                stdout: (chunk) => {
                    output.push(chunk);
                }
            });
            assert.equal(exitCode, 0, operation + " CLI execution succeeds");
            const envelope = JSON.parse(output.join("")) as {
                readonly data?: Record<string, unknown>;
            };
            return envelope.data ?? envelope;
        };
        const runMcpOperation = async (id: number, operation: string, input: Record<string, string | boolean>): Promise<Record<string, unknown>> => {
            const response = await operations.fetch(
                new Request("http://autodev.test/mcp", {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        accept: "application/json, text/event-stream"
                    },
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id,
                        method: "tools/call",
                        params: { name: operation, arguments: input }
                    })
                })
            );
            assert.equal(response.status, 200, operation + " MCP response is successful");
            const envelope = (await response.json()) as {
                readonly result?: {
                    readonly isError?: boolean;
                    readonly structuredContent?: Record<string, unknown>;
                    readonly content?: readonly {
                        readonly type?: string;
                        readonly text?: string;
                    }[];
                };
            };
            assert.ok(envelope.result);
            assert.notEqual(envelope.result.isError, true, operation + " MCP execution succeeds");
            if (envelope.result.structuredContent) return envelope.result.structuredContent;
            const text = envelope.result.content?.find((content) => content.type === "text")?.text;
            assert.ok(text, operation + " MCP execution returns structured output");
            return JSON.parse(text) as Record<string, unknown>;
        };
        const canonicalAdmissions = (value: Record<string, unknown>) => {
            const admittedBindings = value.bindings as readonly Record<string, unknown>[];
            assert.ok(Array.isArray(admittedBindings));
            return {
                schema: value.schema,
                bindings: admittedBindings.map((binding) => ({
                    conversationKey: binding.conversationKey,
                    role: binding.role,
                    workspace: binding.workspace,
                    workspaceLabel: binding.workspaceLabel,
                    admittedBy: binding.admittedBy
                })),
                pending: value.pending
            };
        };
        const invokeAuthenticatedHttp = async (operation: string, input: Record<string, string | boolean>): Promise<Record<string, unknown>> => {
            const response = await callApi(operation, "POST", OPERATOR_ACTOR, input);
            assert.equal(response.status, 200, operation + " authenticated HTTP execution succeeds");
            return response.body?.data as Record<string, unknown>;
        };

        const admissionResults: Record<string, unknown>[] = [];
        for (const [index, surface] of [
            (input: Record<string, string | boolean>) => runCliOperation("admit-external-workspace", input),
            (input: Record<string, string | boolean>) => runMcpOperation(10, "admit-external-workspace", input),
            (input: Record<string, string | boolean>) => invokeAuthenticatedHttp("admit-external-workspace", input)
        ].entries()) {
            const input = {
                expectedRevision: await readRevision(),
                conversationKey: parityConversationKey,
                role: "orchestrator",
                workspace: projectB,
                ...(index > 0 && { rebind: true })
            };
            const result = await surface(input);
            const surfaceBindings = result.bindings as readonly Record<string, unknown>[];
            assert.equal(surfaceBindings.length, 1);
            assert.equal(surfaceBindings[0]?.conversationKey, parityConversationKey);
            assert.equal(surfaceBindings[0]?.role, "orchestrator");
            assert.equal(surfaceBindings[0]?.workspace, projectB);
            assert.equal(surfaceBindings[0]?.admittedBy, OPERATOR_ACTOR);
            assert.equal("grant" in (surfaceBindings[0] ?? {}), false);
            admissionResults.push(result);
        }
        assert.deepEqual(canonicalAdmissions(admissionResults[1]!), canonicalAdmissions(admissionResults[0]!));
        assert.deepEqual(canonicalAdmissions(admissionResults[2]!), canonicalAdmissions(admissionResults[0]!));

        const revocationResults: Record<string, unknown>[] = [];
        for (const surface of [
            (input: Record<string, string | boolean>) => runCliOperation("revoke-external-workspace", input),
            (input: Record<string, string | boolean>) => runMcpOperation(11, "revoke-external-workspace", input),
            (input: Record<string, string | boolean>) => invokeAuthenticatedHttp("revoke-external-workspace", input)
        ]) {
            admitExternalWorkspace({
                codexHome,
                env: environment,
                conversationKey: parityConversationKey,
                role: "orchestrator",
                workspace: projectB,
                admittedBy: OPERATOR_ACTOR,
                rebind: true
            });
            const input = {
                expectedRevision: await readRevision(),
                conversationKey: parityConversationKey,
                role: "orchestrator"
            };
            revocationResults.push(await surface(input));
        }
        assert.deepEqual(canonicalAdmissions(revocationResults[1]!), canonicalAdmissions(revocationResults[0]!));
        assert.deepEqual(canonicalAdmissions(revocationResults[2]!), canonicalAdmissions(revocationResults[0]!));
        for (const result of revocationResults) {
            assert.deepEqual(result.bindings, []);
            assert.equal(result.schema, EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID);
        }
    } finally {
        for (const [key, value] of previousEnvironment) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});
