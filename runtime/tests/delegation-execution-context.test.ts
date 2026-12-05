/**
Delegation execution context: the Router admits a delegated task under the
gateway-signed context it carries, persists the provenance with the task
record before any worker turn runs, and refuses forged, expired, foreign,
replayed or unpersistable admissions. These tests drive the real orchestration
socket and the real coordinator journal.
*/
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CreateTaskResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { goalBindingDigests } from "../src/mcp/chatgpt-goals.ts";
import { readExternalWorkspaceState } from "../src/mcp/external-workspace-state.ts";
import { createGatewayAdmission, ensureLocalAdmission, readGatewayGoalCoordinatorCheckpoint } from "../src/mcp/gateway-admission.ts";
import { WORKSPACE_CONTROL_TOOLS } from "../src/mcp/workspace-control.ts";
import { EXECUTION_CONTEXT_META_KEY, issueDelegationContext, type XacpxTaskProvenance } from "../src/shared/execution-context.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { openXacpxCoordinatorJournal, readXacpxCoordinatorCheckpoint, xacpxCoordinatorJournalDirectory } from "../src/xacpx/coordinator-journal.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { createScriptedAcpManager, rpcOk, sendIpc } from "./support/xacpx-ipc.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SECRET = "a".repeat(64);
// Worker turns are launched with a gateway session grant.
ensureLocalAdmission(process.env.CODEX_HOME!);
const GOAL_A = randomUUID();
const GOAL_B = randomUUID();

interface Fixture {
    readonly root: string;
    readonly workspace: string;
    readonly journal: string;
    readonly socketPath: string;
    readonly coordinator: string;
    /**
  Provenance each worker turn observed in the persisted journal at the
  moment it started, keyed by the task prompt.
  */
    readonly observedAtTurnStart: Map<string, XacpxTaskProvenance | undefined>;
    readonly prompts: string[];
}

function fixture(): Fixture {
    const root = realpathSync(createShortTemporaryDirectory("adxc-", DAEMON_SOCKET_RESERVED_BYTES));
    const workspace = path.join(root, "workspace");
    mkdirSync(path.join(workspace, "nested"), { recursive: true });
    return {
        root,
        workspace,
        journal: path.join(root, "journal"),
        socketPath: path.join(root, "ipc.sock"),
        coordinator: "chatgpt:orchestrator:workspace:fixture-session",
        observedAtTurnStart: new Map(),
        prompts: []
    };
}

function start(f: Fixture) {
    return startXacpxOrchestrationIpcServer({
        socketPath: f.socketPath,
        repositoryRoot: REPO_ROOT,
        coordinatorJournalDirectory: f.journal,
        executionContextSecret: () => SECRET,
        manager: createScriptedAcpManager(async (prompt) => {
            f.prompts.push(prompt);
            // The worker's first action: what the durable journal says about
            // its task, before the delegation reply has been read by anyone.
            const checkpoint = readXacpxCoordinatorCheckpoint(f.journal, f.coordinator, f.workspace);
            assert.ok(checkpoint && checkpoint !== "unavailable");
            const task = checkpoint.tasks.find((candidate) => prompt.includes(candidate.task));
            assert.ok(task, "the task record is persisted before its worker turn starts");
            f.observedAtTurnStart.set(task.task, task.provenance);
            return "DONE";
        })
    });
}

function context(f: Fixture, goal: string | null, overrides: { coordinatorSession?: string; workspace?: string; now?: number } = {}) {
    return issueDelegationContext(
        SECRET,
        {
            operationId: randomUUID(),
            coordinatorSession: overrides.coordinatorSession ?? f.coordinator,
            workspace: overrides.workspace ?? f.workspace,
            conversation: createHash("sha256").update("conversation").digest("hex"),
            goal: goal ? { id: goal, revision: 3 } : null
        },
        overrides.now
    );
}

function delegate(f: Fixture, task: string, extra: Record<string, unknown> = {}) {
    return sendIpc(f.socketPath, "delegate.request", {
        sourceHandle: f.coordinator,
        targetAgent: "explorer",
        cwd: f.workspace,
        task,
        ...extra
    });
}

async function admitted(f: Fixture, task: string, extra: Record<string, unknown> = {}) {
    const reply = await delegate(f, task, extra);
    assert.equal(reply.ok, true, reply.error?.message);
    const { taskId } = reply.result as { taskId: string };
    const watched = await rpcOk<{ task: { status: string; resultText: string } }>(f.socketPath, "task.watch", {
        coordinatorSession: f.coordinator,
        taskId,
        mode: "until_attention_or_terminal",
        timeoutMs: 5000
    });
    assert.equal(watched.task.status, "completed", watched.task.resultText);
    return taskId;
}

async function provenanceOf(f: Fixture, taskId: string) {
    return (await rpcOk<{ provenance?: XacpxTaskProvenance }>(f.socketPath, "task.get", { coordinatorSession: f.coordinator, taskId })).provenance;
}

async function persistedTaskIds(f: Fixture) {
    const checkpoint = readXacpxCoordinatorCheckpoint(f.journal, f.coordinator, f.workspace);
    assert.ok(checkpoint && checkpoint !== "unavailable");
    return checkpoint.tasks.map((task) => task.taskId);
}

test("delegation admission persists signed goal provenance before dispatch and keeps it across restart", async () => {
    const f = fixture();
    let ipc = await start(f);
    try {
        await rpcOk(f.socketPath, "coordinator.register_external", { coordinatorSession: f.coordinator, workspace: f.workspace });

        const tokenA = context(f, GOAL_A);
        const underA = await admitted(f, "UNDER_GOAL_A", { executionContext: tokenA });
        const noGoal = await admitted(f, "NO_ACTIVE_GOAL", { executionContext: context(f, null) });
        const unattested = await admitted(f, "WITHOUT_CONTEXT");
        // One batch operation: its children share the operation and are told
        // apart by their index.
        const batchToken = context(f, GOAL_B);
        const batch = [
            await admitted(f, "BATCH_CHILD_0", { executionContext: batchToken, operationIndex: 0 }),
            await admitted(f, "BATCH_CHILD_1", { executionContext: batchToken, operationIndex: 1, cwd: path.join(f.workspace, "nested") })
        ];

        assert.partialDeepStrictEqual(await provenanceOf(f, underA), { operationIndex: 0, goal: { id: GOAL_A, revision: 3 } });
        assert.equal((await provenanceOf(f, noGoal))?.goal, null);
        assert.equal(await provenanceOf(f, unattested), undefined);
        const [child0, child1] = await Promise.all(batch.map((taskId) => provenanceOf(f, taskId)));
        assert.equal(child0?.operationId, child1?.operationId);
        assert.deepEqual([child0?.operationIndex, child1?.operationIndex], [0, 1]);
        assert.deepEqual([child0?.goal?.id, child1?.goal?.id], [GOAL_B, GOAL_B]);

        // Each worker saw its own task's provenance in the durable journal at
        // turn start: the delegation reply never had to arrive first.
        assert.equal(f.observedAtTurnStart.get("UNDER_GOAL_A")?.goal?.id, GOAL_A);
        assert.equal(f.observedAtTurnStart.get("BATCH_CHILD_1")?.goal?.id, GOAL_B);
        assert.equal(f.observedAtTurnStart.get("WITHOUT_CONTEXT"), undefined);

        // Two incarnations admitted at the same instant on the same reused
        // persistent worker keep their own goal: reuse never carries it over.
        const [sameInstantA, sameInstantB] = [context(f, GOAL_A), context(f, GOAL_B)];
        const reusedA = await admitted(f, "REUSED_A", { executionContext: sameInstantA });
        const reusedB = await admitted(f, "REUSED_B", { executionContext: sameInstantB });
        const reused = await Promise.all(
            [reusedA, reusedB].map((taskId) =>
                rpcOk<{ workerSession: string; provenance?: XacpxTaskProvenance }>(f.socketPath, "task.get", {
                    coordinatorSession: f.coordinator,
                    taskId
                })
            )
        );
        assert.equal(reused[0]?.workerSession, reused[1]?.workerSession, "the persistent worker is reused");
        assert.deepEqual(
            reused.map((task) => task.provenance?.goal?.id),
            [GOAL_A, GOAL_B]
        );

        // A replayed or duplicated operation cannot start another task.
        const replay = await delegate(f, "REPLAYED", { executionContext: tokenA });
        assert.equal(replay.ok, false);
        assert.match(replay.error?.message ?? "", /already admitted a task/u);

        await ipc.close();
        ipc = await start(f);
        await rpcOk(f.socketPath, "coordinator.register_external", { coordinatorSession: f.coordinator, workspace: f.workspace });
        assert.equal((await provenanceOf(f, underA))?.goal?.id, GOAL_A);
        assert.equal((await provenanceOf(f, noGoal))?.goal, null);
        assert.equal(await provenanceOf(f, unattested), undefined);
        const replayAfterRestart = await delegate(f, "REPLAYED_AFTER_RESTART", { executionContext: tokenA });
        assert.equal(replayAfterRestart.ok, false);
        assert.match(replayAfterRestart.error?.message ?? "", /already admitted a task/u);
        assert.equal(
            f.prompts.some((prompt) => prompt.includes("REPLAYED")),
            false
        );
    } finally {
        await ipc.close();
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("forged, expired, foreign or malformed execution contexts are refused before any task exists", async () => {
    const f = fixture();
    const ipc = await start(f);
    try {
        await rpcOk(f.socketPath, "coordinator.register_external", { coordinatorSession: f.coordinator, workspace: f.workspace });
        const outside = path.join(f.root, "outside");
        mkdirSync(outside);
        const forged = issueDelegationContext("b".repeat(64), {
            operationId: randomUUID(),
            coordinatorSession: f.coordinator,
            workspace: f.workspace,
            conversation: null,
            goal: { id: GOAL_A, revision: 0 }
        });
        const [version, body, mac] = context(f, GOAL_A).split(".", 3);
        const claims = JSON.parse(Buffer.from(body ?? "", "base64url").toString("utf8"));
        const retargeted = [version, Buffer.from(JSON.stringify({ ...claims, goal: { id: GOAL_B, revision: 0 } })).toString("base64url"), mac].join(
            "."
        );
        const refusals: [string, Record<string, unknown>][] = [
            ["forged", { executionContext: forged }],
            ["retargeted", { executionContext: retargeted }],
            ["expired", { executionContext: context(f, GOAL_A, { now: Date.now() - 24 * 60 * 60 * 1000 }) }],
            ["malformed", { executionContext: { goal: GOAL_A } }],
            ["other-coordinator", { executionContext: context(f, GOAL_A, { coordinatorSession: "chatgpt:orchestrator:workspace:other" }) }],
            ["other-workspace", { executionContext: context(f, GOAL_A, { workspace: outside }) }],
            ["negative-index", { executionContext: context(f, GOAL_A), operationIndex: -1 }],
            ["oversized-index", { executionContext: context(f, GOAL_A), operationIndex: 64 }],
            ["string-index", { executionContext: context(f, GOAL_A), operationIndex: "0" }]
        ];
        for (const [label, extra] of refusals) {
            const reply = await delegate(f, `REFUSED_${label}`, extra);
            assert.equal(reply.ok, false, label);
            assert.match(reply.error?.message ?? "", /execution context/u, label);
        }
        assert.equal(f.prompts.length, 0, "no refused delegation reached a worker");
        assert.deepEqual(await rpcOk(f.socketPath, "task.list", { coordinatorSession: f.coordinator }), []);
    } finally {
        await ipc.close();
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("a delegation whose provenance cannot be persisted never dispatches", { skip: process.getuid?.() === 0 }, async () => {
    const f = fixture();
    const ipc = await start(f);
    const journalDirectory = path.join(f.journal, createHash("sha256").update(f.coordinator).digest("hex"));
    try {
        await rpcOk(f.socketPath, "coordinator.register_external", { coordinatorSession: f.coordinator, workspace: f.workspace });
        const before = await persistedTaskIds(f);
        chmodSync(journalDirectory, 0o500);
        const reply = await delegate(f, "UNPERSISTED", { executionContext: context(f, GOAL_A) });
        chmodSync(journalDirectory, 0o700);
        assert.equal(reply.ok, false);
        assert.equal(f.prompts.length, 0);
        assert.deepEqual(await persistedTaskIds(f), before);
        const listed = await sendIpc(f.socketPath, "task.list", { coordinatorSession: f.coordinator });
        assert.deepEqual(listed.ok ? listed.result : [], []);
    } finally {
        chmodSync(journalDirectory, 0o700);
        await ipc.close();
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("legacy task records without provenance stay unattributed after recovery", async () => {
    const f = fixture();
    const journal = openXacpxCoordinatorJournal(f.journal, f.coordinator, f.workspace);
    const now = new Date().toISOString();
    try {
        journal.save({
            version: 1,
            coordinatorSession: f.coordinator,
            workspaceRoot: f.workspace,
            createdAt: now,
            mayHaveExecuted: false,
            groups: [],
            peers: [],
            tasks: [
                {
                    taskId: "legacy-task",
                    sourceHandle: f.coordinator,
                    sourceKind: "coordinator",
                    coordinatorSession: f.coordinator,
                    workerSession: "child-explorer-legacy",
                    workspace: "workspace",
                    cwd: f.workspace,
                    targetAgent: "explorer",
                    role: "explorer",
                    task: "legacy",
                    status: "completed",
                    summary: "done",
                    resultText: "done",
                    createdAt: now,
                    updatedAt: now,
                    eventSeq: 1,
                    events: []
                }
            ]
        });
    } finally {
        journal.close();
    }
    const ipc = await start(f);
    try {
        await rpcOk(f.socketPath, "coordinator.register_external", { coordinatorSession: f.coordinator, workspace: f.workspace });
        assert.equal(await provenanceOf(f, "legacy-task"), undefined);
    } finally {
        await ipc.close();
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("the gateway signs every admitted delegation and the real XACPX frontend carries it to Router admission", { timeout: 60_000 }, async () => {
    const home = realpathSync(createShortTemporaryDirectory("adxg-", DAEMON_SOCKET_RESERVED_BYTES));
    const codexHome = path.join(home, ".codex");
    const project = path.join(home, "AutoDev");
    mkdirSync(path.join(project, ".git"), { recursive: true });
    ensureLocalAdmission(codexHome);
    const socketPath = path.join(home, "ipc.sock");
    const journalRoot = xacpxCoordinatorJournalDirectory(codexHome);
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        repositoryRoot: REPO_ROOT,
        coordinatorJournalDirectory: journalRoot,
        // The Router verifies with the installation's own admission secret.
        env: { ...process.env, HOME: home, CODEX_HOME: codexHome },
        manager: createScriptedAcpManager(async () => "DONE")
    });
    const admission = createGatewayAdmission({
        repositoryRoot: project,
        home,
        codexHome,
        node: process.execPath,
        catalogueWorkspace: project,
        runtimeSource: path.resolve(import.meta.dirname, "../src"),
        backend: (server) => ({ command: process.execPath, args: [path.join(REPO_ROOT, "runtime/src/mcp/launcher.ts"), server] })
    });
    const pool = await startChatgptBackendPool(
        {
            version: 1,
            servers: {
                "orchestrator.workspace": {
                    kind: "workspace-control",
                    server: "workspace",
                    role: "orchestrator",
                    tools: [...WORKSPACE_CONTROL_TOOLS]
                },
                "orchestrator.xacpx": {
                    kind: "external-admitted",
                    server: "xacpx",
                    role: "orchestrator",
                    tools: ["delegate_request", "delegate_batch", "task_watch", "task_list", "task_get"]
                }
            }
        },
        {
            gatewayEnv: {
                HOME: home,
                CODEX_HOME: codexHome,
                PATH: process.env.PATH ?? "/usr/bin:/bin",
                AUTODEV_REPO_ROOT: REPO_ROOT,
                XACPX_ORCHESTRATION_SOCKET: socketPath
            },
            admission
        }
    );
    const connect = async (name: string) => {
        const client = new Client({ name: `execution-context-${name}`, version: "1.0.0" });
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.${name}`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            })
        );
        return client;
    };
    const workspace = await connect("workspace");
    const xacpx = await connect("xacpx");
    const meta = { "openai/session": "execution-context-conversation" };
    try {
        const call = async (name: string, arguments_: Record<string, unknown>) => {
            const result = await workspace.callTool({ name, arguments: arguments_, _meta: meta });
            assert.notEqual(result.isError, true, JSON.stringify(result));
            return result.structuredContent as Record<string, any>;
        };
        const goal = async () => (await call("get_goal", {})) as { revision: number; goal: { id: string } | null };
        await call("set_workspace", { workspace: project });
        const binding = readExternalWorkspaceState(codexHome).bindings[0];
        assert.ok(binding);
        const coordinator = { coordinatorSession: "" };
        const tasks = () => {
            const checkpoint = readGatewayGoalCoordinatorCheckpoint(journalRoot, binding);
            assert.ok(checkpoint && checkpoint !== "unavailable");
            coordinator.coordinatorSession = checkpoint.coordinatorSession;
            return new Map(checkpoint.tasks.map((task) => [task.taskId, task.provenance]));
        };
        const settle = async (taskId: string) => {
            const watched = await xacpx.callTool({ name: "task_watch", arguments: { taskId, timeoutMs: 5000 }, _meta: meta });
            assert.notEqual(watched.isError, true, JSON.stringify(watched));
        };
        const delegateThroughGateway = async (task: string, extraMeta: Record<string, unknown> = {}) => {
            const result = await xacpx.callTool({
                name: "delegate_request",
                arguments: { targetAgent: "explorer", task, workingDirectory: project },
                _meta: { ...meta, ...extraMeta }
            });
            assert.notEqual(result.isError, true, JSON.stringify(result));
            const { taskId } = result.structuredContent as { taskId: string };
            await settle(taskId);
            return taskId;
        };

        // No goal: confirmed absence, and a caller-supplied context is
        // replaced by the gateway's own, never forwarded.
        const beforeGoal = await delegateThroughGateway("BEFORE_GOAL", { [EXECUTION_CONTEXT_META_KEY]: "ctx1.forged.forged" });
        const conversation = goalBindingDigests(binding).conversation;
        assert.partialDeepStrictEqual(tasks().get(beforeGoal), { goal: null, conversation, operationIndex: 0 });

        await call("set_goal", {
            title: "Attribute delegated work",
            rawCommand: "/goal Attribute delegated work",
            expectedRevision: 0,
            idempotencyKey: "execution-context-set",
            acceptanceCriteria: ["Delegations carry provenance"],
            requiredChecks: ["test"]
        });
        const first = await goal();
        assert.ok(first.goal);
        const underFirst = await delegateThroughGateway("UNDER_FIRST_GOAL");
        const batch = await xacpx.callTool({
            name: "delegate_batch",
            arguments: {
                tasks: [
                    { targetAgent: "explorer", task: "BATCH_ONE", workingDirectory: project, parallel: true },
                    { targetAgent: "explorer", task: "BATCH_TWO", workingDirectory: project, parallel: true }
                ]
            },
            _meta: meta
        });
        assert.notEqual(batch.isError, true, JSON.stringify(batch));
        const batchIds = (batch.structuredContent as { tasks: { taskId: string }[] }).tasks.map((entry) => entry.taskId);
        await Promise.all(batchIds.map(settle));
        // A native MCP Tasks creation is admitted through the same context.
        const native = await xacpx.request(
            {
                method: "tools/call",
                params: {
                    name: "delegate_request",
                    arguments: { targetAgent: "explorer", task: "NATIVE_TASK", workingDirectory: project },
                    task: { ttl: 60_000 },
                    _meta: meta
                }
            },
            CreateTaskResultSchema
        );
        await settle(native.task.taskId);

        const afterFirst = tasks();
        const firstIncarnation = { id: first.goal.id, revision: first.revision };
        for (const taskId of [underFirst, ...batchIds, native.task.taskId]) {
            assert.deepEqual(afterFirst.get(taskId)?.goal, firstIncarnation, taskId);
        }
        const [one, two] = batchIds.map((taskId) => afterFirst.get(taskId));
        assert.equal(one?.operationId, two?.operationId);
        assert.deepEqual([one?.operationIndex, two?.operationIndex], [0, 1]);
        assert.notEqual(afterFirst.get(underFirst)?.operationId, afterFirst.get(native.task.taskId)?.operationId);

        // Replacing the goal never moves work admitted under the old one.
        await call("clear_goal", { expectedRevision: first.revision, idempotencyKey: "execution-context-clear", rawCommand: "/goal clear" });
        await call("set_goal", {
            title: "Replacement goal",
            rawCommand: "/goal Replacement goal",
            expectedRevision: (await goal()).revision,
            idempotencyKey: "execution-context-replace",
            acceptanceCriteria: ["Replacement"],
            requiredChecks: ["test"]
        });
        const second = await goal();
        assert.ok(second.goal && second.goal.id !== first.goal.id);
        const underSecond = await delegateThroughGateway("UNDER_SECOND_GOAL");
        const final = tasks();
        assert.equal(final.get(underSecond)?.goal?.id, second.goal.id);
        assert.deepEqual(final.get(underFirst)?.goal, firstIncarnation);
        assert.equal(final.get(beforeGoal)?.goal, null);
        assert.match(coordinator.coordinatorSession, /^chatgpt:orchestrator:AutoDev:/u);
    } finally {
        await workspace.close();
        await xacpx.close();
        await pool.close();
        await ipc.close();
        rmSync(home, { recursive: true, force: true });
    }
});
