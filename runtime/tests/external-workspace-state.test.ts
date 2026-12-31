import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempDisposableSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmdirSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { identifyProject } from "@simulatorlife/autodev-data/workspaces";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { createChatgptSessionObserver } from "../src/mcp/chatgpt-session-observation.ts";
import { createExternalProjectPolicy } from "../src/mcp/external-project-policy.ts";
import {
    readExternalWorkspaceState,
    resolveCurrentExternalWorkspace,
    resolveExternalWorkspaceGrant,
    resolveSelectedExternalWorkspace,
    selectExternalWorkspace
} from "../src/mcp/external-workspace-state.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import {
    configureExternalMcpTelemetry,
    getFinishedSpans,
    resetTelemetryForTest,
    setTestExporter,
    shutdownTelemetryForTest
} from "../src/mcp/mcp-telemetry.ts";
import { issueSessionGrant, SESSION_GRANT_TTL_MS } from "../src/mcp/session-grant.ts";
import { probeNativeTaskListing } from "../src/platform/mcp-gateway-task-listing.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";
import type { NativeSessionObservation } from "../src/shared/native-session-observation.ts";
import { externalWorkspacesStorePath } from "./support/external-workspace-store.ts";

const ROLE = "orchestrator";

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

function selectionFixture(directory: string) {
    const home = realpathSync(directory);
    const codexHome = path.join(home, ".codex");
    const projectA = path.join(home, "project-a");
    const projectB = path.join(home, "project-b");
    for (const project of [projectA, projectB]) mkdirSync(path.join(project, ".git"), { recursive: true });
    ensureLocalAdmission(codexHome);
    const context = { codexHome, policy: createExternalProjectPolicy({ home, codexHome, repositoryRoot: projectA }) };
    const { secret } = readLocalAdmission(codexHome)!;
    const conversationKey = digestFor("selection");
    return { home, codexHome, projectA, projectB, context, secret, conversationKey, conversation: { conversationKey, role: ROLE } };
}

test("an eligible project is authorized on first selection, and nothing else is", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-selection-"));
    const { home, codexHome, projectA, projectB, context, secret, conversation } = selectionFixture(root.path);
    for (const forbidden of [home, path.dirname(home), codexHome, "relative/path"]) {
        assert.throws(() => selectExternalWorkspace(context, { ...conversation, nomination: forbidden }), /not eligible/u);
    }
    assert.deepEqual(readExternalWorkspaceState(codexHome), { version: 1, bindings: [], history: [] }, "a refused selection leaves no record");

    const first = selectExternalWorkspace(context, { ...conversation, nomination: projectA });
    assert.equal("grant" in first, false);
    assert.deepEqual(resolveCurrentExternalWorkspace(context, secret, conversation)?.binding, first);

    // A second conversation and a second role hold nothing of the first one's.
    assert.equal(resolveExternalWorkspaceGrant(codexHome, secret, { ...conversation, role: "worker" }), null);
    assert.equal(resolveExternalWorkspaceGrant(codexHome, secret, { ...conversation, conversationKey: digestFor("other") }), null);

    // The project stops being eligible: its unexpired grant stops working and does not renew.
    rmSync(path.join(projectB, ".git"), { recursive: true });
    assert.throws(
        () => selectExternalWorkspace(context, { ...conversation, nomination: projectB, change: true, canChange: () => true }),
        /not eligible/u
    );
    assert.equal(resolveSelectedExternalWorkspace(context, secret, conversation)?.session, first.session, "a refused change keeps the old scope");
});

test("a forged, foreign or exposed grant authorizes nothing", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-selection-"));
    const { codexHome, projectA, context, secret, conversation } = selectionFixture(root.path);
    const { session } = selectExternalWorkspace(context, { ...conversation, nomination: projectA });
    const file = externalWorkspacesStorePath(codexHome);
    const original = readFileSync(file, "utf8");
    const store = JSON.parse(original) as { bindings: Record<string, unknown>[] };
    const claims = { workspace: projectA, role: ROLE, session };
    for (const grant of [
        issueSessionGrant("wrong-secret".repeat(6), claims),
        issueSessionGrant(secret, { ...claims, session: "another-session" }),
        issueSessionGrant(secret, { ...claims, role: "worker" })
    ]) {
        writeFileSync(file, JSON.stringify({ ...store, bindings: [{ ...store.bindings[0], grant }] }), { mode: 0o600 });
        assert.equal(resolveExternalWorkspaceGrant(codexHome, secret, conversation), null);
        assert.throws(() => selectExternalWorkspace(context, { ...conversation, nomination: projectA }), /grant is invalid/u, "nor is it renewed");
    }
    writeFileSync(file, original, { mode: 0o600 });
    assert.ok(resolveExternalWorkspaceGrant(codexHome, secret, conversation));
    chmodSync(file, 0o644);
    assert.throws(() => readExternalWorkspaceState(codexHome), /private file verification/u);
    assert.equal(resolveExternalWorkspaceGrant(codexHome, secret, conversation), null);
});

test("a replaced workspace does not transfer its authorization", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-selection-"));
    const { home, codexHome, projectA, projectB, context, secret, conversation } = selectionFixture(root.path);
    selectExternalWorkspace(context, { ...conversation, nomination: projectB });
    assert.ok(resolveExternalWorkspaceGrant(codexHome, secret, conversation));
    renameSync(projectB, path.join(home, "moved"));
    symlinkSync(projectA, projectB, "dir");
    assert.equal(resolveExternalWorkspaceGrant(codexHome, secret, conversation), null);
});

test("an unsettled writer stops selection and execution, and a refused one releases the lock", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-selection-"));
    const { home, codexHome, projectA, projectB, context, secret, conversation } = selectionFixture(root.path);
    const lock = externalWorkspacesStorePath(codexHome) + ".lock";
    assert.throws(() => selectExternalWorkspace(context, { ...conversation, nomination: home }));
    assert.equal(existsSync(lock), false);

    selectExternalWorkspace(context, { ...conversation, nomination: projectA });
    const before = readExternalWorkspaceState(codexHome);
    mkdirSync(lock, { mode: 0o700 });
    assert.throws(
        () => selectExternalWorkspace(context, { ...conversation, nomination: projectB, change: true, canChange: () => true }),
        /writer lock is unsettled/u
    );
    assert.deepEqual(readExternalWorkspaceState(codexHome), before);
    assert.equal(resolveExternalWorkspaceGrant(codexHome, secret, conversation), null);
    rmdirSync(lock);
    assert.ok(resolveExternalWorkspaceGrant(codexHome, secret, conversation));
});

test("a full store makes room from the conversation idle the longest, never from one in use", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-selection-"));
    const { codexHome, projectA, context, secret } = selectionFixture(root.path);
    const start = Date.now();
    const select = (name: string, now: number) =>
        selectExternalWorkspace(context, { conversationKey: digestFor(name), role: ROLE, nomination: projectA, now });
    const oldest = select("conversation-0", start);
    for (let index = 1; index < 256; index++) select(`conversation-${String(index)}`, start + index);
    assert.throws(() => select("newcomer", start + 1000), /Too many conversations/u);
    assert.equal(readExternalWorkspaceState(codexHome).bindings.length, 256);

    const later = start + SESSION_GRANT_TTL_MS + 1000;
    const newcomer = select("newcomer", later);
    const { bindings, history } = readExternalWorkspaceState(codexHome);
    assert.equal(bindings.length, 256);
    assert.deepEqual(
        history.map((entry) => [entry.session, entry.endedAt]),
        [[oldest.session, oldest.expiresAt]]
    );
    const resolve = (name: string) => resolveSelectedExternalWorkspace(context, secret, { conversationKey: digestFor(name), role: ROLE, now: later });
    assert.equal(resolve("newcomer")?.session, newcomer.session);
    assert.equal(resolve("conversation-0"), null);
    assert.ok(resolve("conversation-1"), "an idle conversation that kept its place renews in place");
    assert.notEqual(select("conversation-0", later).session, oldest.session, "one that lost its place selects again under a new session");
});

test("conversations stay isolated through a workspace change and a gateway restart, and an unbound call leaves no record", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-ext-pool-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    const catalogueDirectory = path.join(home, "autodev-catalogue");
    const projectA = path.join(home, "AutoDev-repo");
    const projectB = path.join(home, "adhoc-other-project");
    mkdirSync(catalogueDirectory);
    for (const project of [projectA, projectB]) execFileSync("git", ["init", "--quiet", project]);
    const projectAId = identifyProject(projectA).projectId;
    const projectBId = identifyProject(projectB).projectId;
    ensureLocalAdmission(codexHome);
    const context = { codexHome, policy: createExternalProjectPolicy({ home, codexHome, repositoryRoot: catalogueDirectory }) };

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

        // 3. Unbound external conversation is refused even if agent supplies a path argument
        // the tool is not known to work in, and nothing waits for anyone's approval.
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
        assert.equal(existsSync(externalWorkspacesStorePath(codexHome)), false);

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

        // 4. Selecting an eligible project is all it takes for convA -> projectA and convB -> projectB.
        selectExternalWorkspace(context, { conversationKey: convADigest, role: ROLE, nomination: projectA });
        selectExternalWorkspace(context, { conversationKey: convBDigest, role: ROLE, nomination: projectB });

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

        // 5. Task isolation across concurrent conversations & workspace changes.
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

        // 6. Move convA to projectB: new scope is used, old task from projectA is NOT moved!
        selectExternalWorkspace(context, { conversationKey: convADigest, role: ROLE, nomination: projectB, change: true, canChange: () => true });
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
    } finally {
        await pool.close();
    }

    // 7. Restarting the backend pool preserves convB's selection.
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
