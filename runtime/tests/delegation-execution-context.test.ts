/**
Delegation execution context: the Router admits a delegated task or peer
request under the gateway-signed context it carries, persists the provenance
with its record before any worker turn runs, and refuses forged, expired, foreign,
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
import { WORKSPACE_GOAL_TOOL_NAMES } from "../src/operations/workspace-goals.ts";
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
            if (prompt === `[xacpx-peer-message id=direct-follow-up from=${f.coordinator}]\nDIRECT_FOLLOW_UP`) return "FOLLOW_UP_RESULT";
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
        // One batch operation: its children share the operation and are told
        // apart by their index.
        const batchToken = context(f, GOAL_B);
        const batch = [
            await admitted(f, "BATCH_CHILD_0", { executionContext: batchToken, operationIndex: 0 }),
            await admitted(f, "BATCH_CHILD_1", { executionContext: batchToken, operationIndex: 1, cwd: path.join(f.workspace, "nested") })
        ];

        assert.partialDeepStrictEqual(await provenanceOf(f, underA), { operationIndex: 0, goal: { id: GOAL_A, revision: 3 } });
        assert.equal((await provenanceOf(f, noGoal))?.goal, null);
        const [child0, child1] = await Promise.all(batch.map((taskId) => provenanceOf(f, taskId)));
        assert.equal(child0?.operationId, child1?.operationId);
        assert.deepEqual([child0?.operationIndex, child1?.operationIndex], [0, 1]);
        assert.deepEqual([child0?.goal?.id, child1?.goal?.id], [GOAL_B, GOAL_B]);

        // Each worker saw its own task's provenance in the durable journal at
        // turn start: the delegation reply never had to arrive first.
        assert.equal(f.observedAtTurnStart.get("UNDER_GOAL_A")?.goal?.id, GOAL_A);
        assert.equal(f.observedAtTurnStart.get("NO_ACTIVE_GOAL")?.goal, null);
        assert.equal(f.observedAtTurnStart.get("BATCH_CHILD_1")?.goal?.id, GOAL_B);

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
        assert.match(replay.error?.message ?? "", /already admitted a delegation/u);

        await ipc.close();
        ipc = await start(f);
        await rpcOk(f.socketPath, "coordinator.register_external", { coordinatorSession: f.coordinator, workspace: f.workspace });
        assert.equal((await provenanceOf(f, underA))?.goal?.id, GOAL_A);
        assert.equal((await provenanceOf(f, noGoal))?.goal, null);
        const replayAfterRestart = await delegate(f, "REPLAYED_AFTER_RESTART", { executionContext: tokenA });
        assert.equal(replayAfterRestart.ok, false);
        assert.match(replayAfterRestart.error?.message ?? "", /already admitted a delegation/u);
        assert.equal(
            f.prompts.some((prompt) => prompt.includes("REPLAYED")),
            false
        );
    } finally {
        await ipc.close();
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("direct follow-ups preserve settled delegation records on a reused worker across restart", async () => {
    const f = fixture();
    let ipc = await start(f);
    try {
        await rpcOk(f.socketPath, "coordinator.register_external", { coordinatorSession: f.coordinator, workspace: f.workspace });
        const first = await admitted(f, "HISTORICAL_A", { executionContext: context(f, GOAL_A) });
        const second = await admitted(f, "HISTORICAL_B", { executionContext: context(f, GOAL_B) });
        const readTask = (taskId: string) =>
            rpcOk<{ workerSession: string; resultText: string; provenance?: XacpxTaskProvenance }>(f.socketPath, "task.get", {
                coordinatorSession: f.coordinator,
                taskId
            });
        const before = await Promise.all([readTask(first), readTask(second)]);
        assert.equal(before[0]?.workerSession, before[1]?.workerSession);
        assert.deepEqual(
            before.map((task) => task.resultText),
            ["DONE", "DONE"]
        );
        assert.deepEqual(
            before.map((task) => task.provenance?.goal?.id),
            [GOAL_A, GOAL_B]
        );

        const followUp = await rpcOk<{ messageId: string; status: string }>(f.socketPath, "agent.send", {
            coordinatorSession: f.coordinator,
            to: before[1]!.workerSession,
            message: "DIRECT_FOLLOW_UP",
            messageId: "direct-follow-up",
            completion: "result"
        });
        assert.equal(followUp.status, "queued");
        const followUpResult = await rpcOk<{ status: string; resultText: string; error?: string }>(f.socketPath, "agent.message.get", {
            coordinatorSession: f.coordinator,
            messageId: followUp.messageId,
            timeoutMs: 5000
        });
        assert.equal(followUpResult.status, "completed", followUpResult.error);
        assert.equal(followUpResult.resultText, "FOLLOW_UP_RESULT");
        assert.deepEqual(await Promise.all([readTask(first), readTask(second)]), before);
        const checkpoint = readXacpxCoordinatorCheckpoint(f.journal, f.coordinator, f.workspace);
        assert.ok(checkpoint && checkpoint !== "unavailable");
        for (const [index, taskId] of [first, second].entries()) {
            assert.deepEqual(
                checkpoint.tasks.find((task) => task.taskId === taskId),
                before[index]
            );
        }

        await ipc.close();
        ipc = await start(f);
        await rpcOk(f.socketPath, "coordinator.register_external", { coordinatorSession: f.coordinator, workspace: f.workspace });
        assert.deepEqual(await Promise.all([readTask(first), readTask(second)]), before);
        assert.deepEqual(
            await rpcOk(f.socketPath, "agent.message.get", {
                coordinatorSession: f.coordinator,
                messageId: followUp.messageId
            }),
            followUpResult
        );
    } finally {
        await ipc.close();
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("peer delegation persists its own signed provenance at creation and refuses invalid or replayed contexts", async () => {
    const f = fixture();
    let ipc = await start(f);
    try {
        await rpcOk(f.socketPath, "coordinator.register_external", { coordinatorSession: f.coordinator, workspace: f.workspace });
        const tokenA = context(f, GOAL_A);
        const taskId = await admitted(f, "PEER_TARGET_WORKER", { executionContext: tokenA });
        const { workerSession } = await rpcOk<{ workerSession: string }>(f.socketPath, "task.get", { coordinatorSession: f.coordinator, taskId });
        const peerDelegate = (requestId: string, extra: Record<string, unknown> = {}) =>
            sendIpc(f.socketPath, "peer.delegate", {
                originatorAlias: f.coordinator,
                targetAlias: workerSession,
                task: `PEER_${requestId}`,
                requestId,
                coordinatorSession: f.coordinator,
                ...extra
            });
        const peerRecords = () => {
            const checkpoint = readXacpxCoordinatorCheckpoint(f.journal, f.coordinator, f.workspace);
            assert.ok(checkpoint && checkpoint !== "unavailable");
            return new Map(checkpoint.peers.map((peer) => [peer.requestId, peer.provenance]));
        };

        // The target worker was admitted under goal A; a peer request on it
        // under goal B is attributed only from its own context.
        const tokenB = context(f, GOAL_B);
        const created = await peerDelegate("under-b", { executionContext: tokenB });
        assert.equal(created.ok, true, created.error?.message);
        assert.partialDeepStrictEqual(peerRecords().get("under-b"), { operationIndex: 0, goal: { id: GOAL_B, revision: 3 } });
        const noGoalPeer = await peerDelegate("no-goal", { executionContext: context(f, null) });
        assert.equal(noGoalPeer.ok, true, noGoalPeer.error?.message);
        assert.equal(peerRecords().get("no-goal")?.goal, null);

        // An idempotent resend returns the existing record; its provenance
        // never changes, whatever context (or none) the resend carries.
        const resent = await peerDelegate("under-b", { executionContext: context(f, GOAL_A) });
        assert.equal(resent.ok, true, resent.error?.message);
        assert.equal((resent.result as { provenance?: XacpxTaskProvenance }).provenance?.goal?.id, GOAL_B);
        const resentWithoutContext = await peerDelegate("under-b");
        assert.equal(resentWithoutContext.ok, true, resentWithoutContext.error?.message);
        assert.equal((resentWithoutContext.result as { provenance?: XacpxTaskProvenance }).provenance?.goal?.id, GOAL_B);
        assert.equal(peerRecords().get("under-b")?.goal?.id, GOAL_B);

        // One operation admits one delegation, whichever kind admitted it.
        for (const [requestId, token] of [
            ["replayed-peer", tokenB],
            ["replayed-task-operation", tokenA]
        ] as const) {
            const replay = await peerDelegate(requestId, { executionContext: token });
            assert.equal(replay.ok, false, requestId);
            assert.match(replay.error?.message ?? "", /already admitted a delegation/u, requestId);
        }
        const taskReplay = await delegate(f, "TASK_FROM_PEER_OPERATION", { executionContext: tokenB });
        assert.equal(taskReplay.ok, false);
        assert.match(taskReplay.error?.message ?? "", /already admitted a delegation/u);

        const forged = issueDelegationContext("b".repeat(64), {
            operationId: randomUUID(),
            coordinatorSession: f.coordinator,
            workspace: f.workspace,
            conversation: null,
            goal: { id: GOAL_A, revision: 0 }
        });
        const refusals: [string, Record<string, unknown>][] = [
            ["missing", {}],
            ["forged", { executionContext: forged }],
            ["expired", { executionContext: context(f, GOAL_A, { now: Date.now() - 24 * 60 * 60 * 1000 }) }],
            ["other-coordinator", { executionContext: context(f, GOAL_A, { coordinatorSession: "chatgpt:orchestrator:workspace:other" }) }],
            ["other-workspace", { executionContext: context(f, GOAL_A, { workspace: path.join(f.root, "outside") }) }]
        ];
        for (const [label, extra] of refusals) {
            const refused = await peerDelegate(label, extra);
            assert.equal(refused.ok, false, label);
            assert.match(refused.error?.message ?? "", /execution context/u, label);
        }
        assert.deepEqual(new Set(peerRecords().keys()), new Set(["no-goal", "under-b"]));

        await ipc.close();
        ipc = await start(f);
        await rpcOk(f.socketPath, "coordinator.register_external", { coordinatorSession: f.coordinator, workspace: f.workspace });
        assert.equal(peerRecords().get("under-b")?.goal?.id, GOAL_B);
        // The restored peer record still owns its operation.
        const replayAfterRestart = await delegate(f, "TASK_FROM_PEER_OPERATION_AFTER_RESTART", { executionContext: tokenB });
        assert.equal(replayAfterRestart.ok, false);
        assert.match(replayAfterRestart.error?.message ?? "", /already admitted a delegation/u);
    } finally {
        await ipc.close();
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("missing, forged, expired, foreign or malformed execution contexts are refused before any task exists", async () => {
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
            ["missing", {}],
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
        assert.deepEqual(await persistedTaskIds(f), []);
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

test("legacy task and peer records without provenance stay unattributed after recovery", async () => {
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
            peers: [
                {
                    requestId: "legacy-peer",
                    originator: { alias: f.coordinator },
                    target: { alias: "child-explorer-legacy", workspace: "workspace" },
                    coordinator: f.coordinator,
                    task: "legacy peer",
                    status: "completed",
                    createdAt: now,
                    updatedAt: now,
                    result: "done"
                }
            ],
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
        const legacyPeer = await rpcOk<{ provenance?: XacpxTaskProvenance }>(f.socketPath, "peer.get", {
            coordinatorSession: f.coordinator,
            callerAlias: f.coordinator,
            requestId: "legacy-peer"
        });
        assert.equal(legacyPeer.provenance, undefined);
        // Idempotent resend of a restored legacy peer record still returns it
        // without requiring a new context or overwriting its provenance.
        const resentLegacyPeer = await rpcOk<{ requestId: string; provenance?: XacpxTaskProvenance }>(f.socketPath, "peer.delegate", {
            coordinatorSession: f.coordinator,
            originatorAlias: f.coordinator,
            targetAlias: "child-explorer-legacy",
            task: "legacy peer",
            requestId: "legacy-peer"
        });
        assert.equal(resentLegacyPeer.requestId, "legacy-peer");
        assert.equal(resentLegacyPeer.provenance, undefined);
    } finally {
        await ipc.close();
        rmSync(f.root, { recursive: true, force: true });
    }
});

test(
    "[host] the gateway signs every admitted delegation and the real XACPX frontend carries it to Router admission",
    { timeout: 60_000 },
    async (t) => {
        const home = realpathSync(createShortTemporaryDirectory("adxg-", DAEMON_SOCKET_RESERVED_BYTES));
        t.after(() => rmSync(home, { recursive: true, force: true }));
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
        t.after(() => ipc.close());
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
                    "orchestrator.workspace-goals": {
                        kind: "workspace-goals",
                        server: "workspace-goals",
                        role: "orchestrator",
                        tools: [...WORKSPACE_GOAL_TOOL_NAMES]
                    },
                    "orchestrator.xacpx": {
                        kind: "external-admitted",
                        server: "xacpx",
                        role: "orchestrator",
                        tools: ["delegate_request", "delegate_batch", "peer_delegate", "task_watch", "task_list", "task_get"]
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
        t.after(() => pool.close());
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
        const goals = await connect("workspace-goals");
        const xacpx = await connect("xacpx");
        const goalTools = new Set<string>(WORKSPACE_GOAL_TOOL_NAMES);
        const meta = { "openai/session": "execution-context-conversation" };
        try {
            const call = async (name: string, arguments_: Record<string, unknown>) => {
                const result = await (goalTools.has(name) ? goals : workspace).callTool({ name, arguments: arguments_, _meta: meta });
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
                allowUserConfirmedFallback: true,
                expectedRevision: 0,
                idempotencyKey: "execution-context-set",
                acceptanceCriteria: ["Delegations carry provenance"]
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
                allowUserConfirmedFallback: true,
                expectedRevision: (await goal()).revision,
                idempotencyKey: "execution-context-replace",
                acceptanceCriteria: ["Replacement"]
            });
            const second = await goal();
            assert.ok(second.goal && second.goal.id !== first.goal.id);
            const underSecond = await delegateThroughGateway("UNDER_SECOND_GOAL");
            const final = tasks();
            // A peer request is signed like any other admitted delegation, and is
            // attributed from its own context, not from its reused target worker.
            const peerCheckpoint = readGatewayGoalCoordinatorCheckpoint(journalRoot, binding);
            assert.ok(peerCheckpoint && peerCheckpoint !== "unavailable");
            const targetWorker = peerCheckpoint.tasks.find((task) => task.taskId === underFirst)?.workerSession;
            assert.ok(targetWorker);
            const peer = await xacpx.callTool({
                name: "peer_delegate",
                arguments: { targetAlias: targetWorker, task: "PEER_UNDER_SECOND_GOAL", requestId: "peer-under-second" },
                _meta: { ...meta, [EXECUTION_CONTEXT_META_KEY]: "ctx1.forged.forged" }
            });
            assert.notEqual(peer.isError, true, JSON.stringify(peer));
            const peerCheckpointAfter = readGatewayGoalCoordinatorCheckpoint(journalRoot, binding);
            assert.ok(peerCheckpointAfter && peerCheckpointAfter !== "unavailable");
            const peerRecord = peerCheckpointAfter.peers.find((record) => record.requestId === "peer-under-second");
            assert.partialDeepStrictEqual(peerRecord?.provenance, {
                goal: { id: second.goal.id, revision: second.revision },
                conversation,
                operationIndex: 0
            });
            assert.equal(final.get(underSecond)?.goal?.id, second.goal.id);
            assert.deepEqual(final.get(underFirst)?.goal, firstIncarnation);
            assert.equal(final.get(beforeGoal)?.goal, null);
            assert.match(coordinator.coordinatorSession, /^chatgpt:orchestrator:AutoDev:/u);
        } finally {
            await workspace.close();
            await goals.close();
            await xacpx.close();
            await pool.close();
            await ipc.close();
            rmSync(home, { recursive: true, force: true });
        }
    }
);
