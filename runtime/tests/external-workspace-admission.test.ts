import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { EXTERNAL_WORKSPACE_ADMISSION_CONTROL_PATH, EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID } from "@simulatorlife/autodev-core";

import { dispatchGatewayCommand } from "../src/cli/gateway.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { createChatgptSessionObserver } from "../src/mcp/chatgpt-session-observation.ts";
import { admitExternalWorkspace, revokeExternalWorkspace } from "../src/mcp/external-workspace-admission.ts";
import {
    ExternalWorkspaceAdmissionError,
    externalWorkspacesFile,
    readExternalWorkspaceState,
    resolveExternalWorkspaceGrant
} from "../src/mcp/external-workspace-state.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import {
    configureExternalMcpTelemetry,
    getFinishedSpans,
    resetTelemetryForTest,
    setTestExporter,
    shutdownTelemetryForTest
} from "../src/mcp/mcp-telemetry.ts";
import { issueSessionGrant } from "../src/mcp/session-grant.ts";
import { probeNativeTaskListing } from "../src/platform/mcp-gateway-task-listing.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";
import type { NativeSessionObservation } from "../src/shared/native-session-observation.ts";
import { responseBody, responseRecorder } from "./support/control-api-harness.ts";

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
    const storePath = externalWorkspacesFile(codexHome);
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

        // Verify OTel span workspace attribution and session observation workspace labels.
        const spans = getFinishedSpans();
        const workspacesObserved = new Set(spans.map((span) => span.attributes["autodev.workspace"]));
        assert.ok(workspacesObserved.has("AutoDev-repo"));
        assert.ok(workspacesObserved.has("adhoc-other-project"));
        assert.ok(!workspacesObserved.has("autodev-catalogue"));
        assert.ok(observations.some((obs) => obs.workspace === "AutoDev-repo"));
        assert.ok(observations.some((obs) => obs.workspace === "adhoc-other-project"));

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
        // verify tasks.list advertisement AND unbound refusal (status: "ok").
        const taskProbe = await probeNativeTaskListing(new URL(`http://127.0.0.1:${String(pool.port)}/mcp/orchestrator.filesystem`), pool.token, {
            expectUnboundRefusal: true
        });
        assert.equal(taskProbe.status, "ok");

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

test("Control API external workspace admissions route enforces operator auth, revisions, and policy without leaking grants", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-ext-api-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    const projectA = path.join(home, "project-a");
    const projectB = path.join(home, "project-b");
    for (const directory of [codexHome, projectA, projectB]) mkdirSync(directory);
    ensureLocalAdmission(codexHome);
    const convDigest = digestFor("control-api-conv");

    const callApi = async (method: string, actor: string, body?: Record<string, unknown>) => {
        const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
        const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
        const previousHome = process.env.HOME;
        process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
        process.env.AUTODEV_CONTROL_OPERATORS = OPERATOR_ACTOR;
        process.env.HOME = home;
        try {
            const payload = body ? JSON.stringify(body) : "";
            const request = Object.assign(Readable.from(payload ? [payload] : []), {
                method,
                url: EXTERNAL_WORKSPACE_ADMISSION_CONTROL_PATH,
                headers: {
                    host: "127.0.0.1",
                    authorization: `Bearer ${SERVICE_TOKEN}`,
                    "x-autodev-actor": actor,
                    ...(payload && {
                        "content-type": "application/json",
                        "content-length": String(Buffer.byteLength(payload))
                    })
                }
            }) as unknown as IncomingMessage;
            const response = responseRecorder();
            await didHandleControlApiRequest(request, response, EXTERNAL_WORKSPACE_ADMISSION_CONTROL_PATH, {
                repositoryRoot: REPOSITORY_ROOT,
                codexHome
            });
            return { status: response.statusCode, body: responseBody(response) };
        } finally {
            if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
            else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
            if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
            else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
            if (previousHome === undefined) delete process.env.HOME;
            else process.env.HOME = previousHome;
        }
    };

    // GET succeeds and returns schema + revision.
    const initial = await callApi("GET", OPERATOR_ACTOR);
    assert.equal(initial.status, 200);
    assert.equal(initial.body?.schema, EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID);
    assert.deepEqual(initial.body?.bindings, []);
    const initialRev = String(initial.body?.revision);

    // Viewer cannot mutate (403).
    const viewerAttempt = await callApi("POST", VIEWER_ACTOR, {
        action: "admit",
        expectedRevision: initialRev,
        conversationKey: convDigest,
        role: "orchestrator",
        workspace: projectA
    });
    assert.equal(viewerAttempt.status, 403);

    // Operator admits projectA (200) and response never leaks signed grant token.
    const admitted = await callApi("POST", OPERATOR_ACTOR, {
        action: "admit",
        expectedRevision: initialRev,
        conversationKey: convDigest,
        role: "orchestrator",
        workspace: projectA
    });
    assert.equal(admitted.status, 200);
    const bindings = admitted.body?.bindings as Array<Record<string, unknown>>;
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0]!.workspace, projectA);
    assert.equal("grant" in bindings[0]!, false);

    // Stale revision is rejected (409).
    const stale = await callApi("POST", OPERATOR_ACTOR, {
        action: "admit",
        expectedRevision: initialRev,
        conversationKey: convDigest,
        role: "orchestrator",
        workspace: projectB,
        rebind: true
    });
    assert.equal(stale.status, 409);

    // Protected home directory is rejected (400).
    const nextRev = String(admitted.body?.revision);
    const homeRejected = await callApi("POST", OPERATOR_ACTOR, {
        action: "admit",
        expectedRevision: nextRev,
        conversationKey: convDigest,
        role: "orchestrator",
        workspace: home,
        rebind: true
    });
    assert.equal(homeRejected.status, 400);

    // Revoke succeeds (200) and empties bindings.
    const revoked = await callApi("POST", OPERATOR_ACTOR, {
        action: "revoke",
        expectedRevision: nextRev,
        conversationKey: convDigest,
        role: "orchestrator"
    });
    assert.equal(revoked.status, 200);
    assert.deepEqual(revoked.body?.bindings, []);
});

test("CLI gateway external subcommands dispatch list, admit, and revoke", async () => {
    const calls: string[] = [];
    const backend = {
        checkTasks: async () => [],
        checkTools: async () => [],
        checkXacpx: async () => [],
        externalList: () => {
            calls.push("list");
            return { revision: "a".repeat(64), bindings: [], pending: [] };
        },
        externalAdmit: (options: { conversationKey: string; role: string; workspace: string; rebind: boolean }) => {
            calls.push(`admit:${options.conversationKey}:${options.role}:${options.workspace}:${String(options.rebind)}`);
            return {
                revision: "b".repeat(64),
                rebound: options.rebind,
                binding: {
                    bindingId: "00000000-0000-4000-8000-000000000001",
                    conversationKey: options.conversationKey,
                    role: options.role,
                    workspace: options.workspace,
                    workspaceLabel: "proj",
                    session: "session_12345678",
                    admittedAt: "2026-12-01T00:00:00.000Z",
                    expiresAt: "2026-12-01T12:00:00.000Z",
                    admittedBy: "cli"
                }
            };
        },
        externalRevoke: (options: { conversationKey: string; role: string }) => {
            calls.push(`revoke:${options.conversationKey}:${options.role}`);
            return { revision: "c".repeat(64), revoked: true };
        }
    };
    const digest = digestFor("cli-conv");
    assert.equal(await dispatchGatewayCommand("external", ["list"], backend), 0);
    assert.equal(
        await dispatchGatewayCommand(
            "external",
            ["admit", "--conversation", digest, "--role", "orchestrator", "--workspace", "/tmp/proj", "--rebind"],
            backend
        ),
        0
    );
    assert.equal(await dispatchGatewayCommand("external", ["revoke", "--conversation", digest, "--role", "orchestrator"], backend), 0);
    assert.deepEqual(calls, ["list", `admit:${digest}:orchestrator:/tmp/proj:true`, `revoke:${digest}:orchestrator`]);
});
