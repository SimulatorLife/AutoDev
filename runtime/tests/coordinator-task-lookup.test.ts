import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { chatgptGoalConversationDigest, CONTROL_API_OPERATIONS_PATH, delegatedTaskLookupSchema } from "@simulatorlife/autodev-core";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { lookupRetainedScopedTaskEvidence, type ScopedCoordinatorTaskLookup } from "../src/router/xacpx-journal.ts";
import type { XacpxTaskProvenance } from "../src/shared/execution-context.ts";
import {
    lookupCoordinatorTask,
    lookupScopedCoordinatorTaskEvidence,
    openXacpxCoordinatorJournal,
    searchCoordinatorTasks,
    type XacpxCoordinatorCheckpoint,
    xacpxCoordinatorJournalDirectory
} from "../src/xacpx/coordinator-journal.ts";
import type { XacpxAgentMessageRecord, XacpxPeerRequestRecord, XacpxTaskRecord } from "../src/xacpx/orchestration-contracts.ts";
import { installControlApiCredential, makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";

const collator = new Intl.Collator("en");
const TOKEN = "s".repeat(64);
const TASK = "task-fc1d24ba-803";
const LOOKUP = `${CONTROL_API_OPERATIONS_PATH}/get-delegated-task-lookup`;

interface Fixture {
    readonly codexHome: string;
    readonly workspace: string;
    readonly root: string;
    cleanup(): void;
}

function fixture(): Fixture {
    const temporaryDirectory = path.join(tmpdir(), "autodev-task-lookup-");
    const codexHome = realpathSync(mkdtempSync(temporaryDirectory));
    const workspace = path.join(codexHome, "ws");
    mkdirSync(workspace);
    return {
        codexHome,
        workspace,
        root: xacpxCoordinatorJournalDirectory(codexHome),
        cleanup: () => rmSync(codexHome, { recursive: true, force: true })
    };
}

function saveJournal(
    f: Fixture,
    session: string,
    taskIds: readonly string[],
    {
        outcome,
        provenanceByTask = {}
    }: {
        readonly outcome?: { readonly status: "failed"; readonly failureKind: "startup" };
        readonly provenanceByTask?: Readonly<Record<string, XacpxTaskProvenance>>;
    } = {}
): void {
    const journal = openXacpxCoordinatorJournal(f.root, session, f.workspace);
    try {
        journal.save({
            version: 1,
            coordinatorSession: session,
            workspaceRoot: f.workspace,
            createdAt: "2026-12-01T00:00:00.000Z",
            mayHaveExecuted: false,
            recoveryTickets: [],
            tasks: taskIds.map((taskId) => ({
                taskId,
                sourceHandle: session,
                sourceKind: "coordinator" as const,
                coordinatorSession: session,
                workerSession: "worker-private",
                workspace: f.workspace,
                cwd: f.workspace,
                targetAgent: "codex",
                role: "worker",
                task: "PRIVATE PROMPT",
                ...(outcome ?? { status: "running" as const }),
                summary: "PRIVATE SUMMARY",
                resultText: "PRIVATE OUTPUT",
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T01:00:00.000Z",
                ...(provenanceByTask[taskId] && { provenance: provenanceByTask[taskId] }),
                eventSeq: 1,
                events: []
            })),
            groups: [],
            peers: []
        });
    } finally {
        journal.close();
    }
}

async function route(codexHome: string, query: string, method = "GET"): Promise<ReturnType<typeof responseRecorder>> {
    const restoreCredential = installControlApiCredential({ token: TOKEN, operators: "lookup-test" });
    try {
        const incoming = makeRequest(method, `${LOOKUP}?${query}`);
        Object.assign(incoming.headers, { host: "127.0.0.1", authorization: `Bearer ${TOKEN}`, "x-autodev-actor": "lookup-test" });
        const response = responseRecorder();
        await didHandleControlApiRequest(incoming, response, LOOKUP, { codexHome });
        return response;
    } finally {
        restoreCredential();
    }
}

test("task lookup resolves a unique retained task, exposing its lineage and lifecycle but not its content", async () => {
    const f = fixture();
    try {
        saveJournal(f, "coord-a", [TASK, "task-other"]);
        saveJournal(f, "coord-b", ["task-unrelated"]);
        const result = lookupCoordinatorTask(f.root, TASK);
        assert.deepEqual(delegatedTaskLookupSchema.parse(result), {
            status: "resolved",
            task: {
                taskId: TASK,
                agent: "codex",
                role: "worker",
                status: "running",
                coordinatorSession: "coord-a",
                workerSession: "worker-private",
                workspace: "ws",
                groupId: null,
                goalId: null,
                admittedAt: null,
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T01:00:00.000Z",
                endedAt: null,
                durationMs: null,
                // Both retained tasks of this coordinator ran in the same
                // worker session, so the session's evidence is not this task's
                // evidence on its own.
                sharedWorker: true,
                failureKind: null,
                events: []
            }
        });
        const response = await route(f.codexHome, `taskId=${TASK}`);
        assert.equal(response.statusCode, 200);
        // The delegation's own content never leaves the journal; its lineage
        // does, because a task is only readable against the session that
        // asked for it.
        assert.doesNotMatch(response.body, /PRIVATE/u);
        assert.doesNotMatch(response.body, new RegExp(f.workspace, "u"));
        assert.match(response.body, /coord-a/u);
        const optIn = await route(f.codexHome, `taskId=${TASK}&includeDiagnostics=true`);
        assert.equal(optIn.statusCode, 200);
        assert.deepEqual(responseBody(optIn)?.data, {
            ...result,
            diagnostics: { coverage: "unavailable", metrics: null },
            hookDenials: { coverage: "unavailable", byPolicy: null }
        });
        assert.deepEqual(responseBody(await route(f.codexHome, "taskId=task-missing&includeDiagnostics=true"))?.data, { status: "unresolved" });
        assert.deepEqual(lookupCoordinatorTask(f.root, "task-missing"), { status: "unresolved" });
    } finally {
        f.cleanup();
    }
});

const SCOPE_CONVERSATION_A = chatgptGoalConversationDigest("a".repeat(24));
const SCOPE_CONVERSATION_B = chatgptGoalConversationDigest("b".repeat(24));
const SCOPE_ADMITTED_AT = "2026-12-01T00:00:00.000Z";
const EARLIER_ADMITTED_AT = "2026-11-30T23:59:59.999Z";

function scopeProvenance(conversation: string | null, operationIndex: number, admittedAt = SCOPE_ADMITTED_AT): XacpxTaskProvenance {
    return { operationId: "12345678-1234-4123-8123-123456789abc", operationIndex, admittedAt, conversation, goal: null };
}

function scopedLookup(f: Fixture, coordinatorSession: string, conversationDigest: string): ScopedCoordinatorTaskLookup {
    return { coordinatorSession, workspace: f.workspace, conversationDigest, admittedAt: SCOPE_ADMITTED_AT };
}

function checkpointPath(root: string, coordinatorSession: string): string {
    return path.join(root, createHash("sha256").update(coordinatorSession).digest("hex"), "checkpoint.json");
}

test("scoped task lookup reads only the exact active owner and never exposes unattested, older or foreign task metadata", () => {
    const f = fixture();
    try {
        const scopeA = scopedLookup(f, "coord-a", SCOPE_CONVERSATION_A);
        const scopeB = scopedLookup(f, "coord-b", SCOPE_CONVERSATION_B);
        saveJournal(f, scopeA.coordinatorSession, [TASK, "task-older", "task-foreign", "task-legacy", "task-local"], {
            provenanceByTask: {
                [TASK]: scopeProvenance(SCOPE_CONVERSATION_A, 0),
                "task-older": scopeProvenance(SCOPE_CONVERSATION_A, 1, EARLIER_ADMITTED_AT),
                "task-foreign": scopeProvenance(SCOPE_CONVERSATION_B, 2),
                "task-local": scopeProvenance(null, 3)
            }
        });
        saveJournal(f, scopeB.coordinatorSession, [TASK, "task-b-only"], {
            outcome: { status: "failed", failureKind: "startup" },
            provenanceByTask: {
                [TASK]: scopeProvenance(SCOPE_CONVERSATION_B, 0),
                "task-b-only": scopeProvenance(SCOPE_CONVERSATION_B, 1)
            }
        });
        const own = delegatedTaskLookupSchema.parse(lookupRetainedScopedTaskEvidence(f.root, scopeA, TASK));
        assert.partialDeepStrictEqual(own, {
            status: "resolved",
            task: {
                taskId: TASK,
                coordinatorSession: scopeA.coordinatorSession,
                workerSession: "worker-private",
                admittedAt: SCOPE_ADMITTED_AT,
                status: "running",
                workspace: "ws",
                sharedWorker: true
            }
        });
        assert.doesNotMatch(JSON.stringify(own), /PRIVATE|task-older|task-foreign|task-legacy|task-local|task-b-only/u);
        assert.equal(JSON.stringify(own).includes(f.workspace), false);
        assert.partialDeepStrictEqual(lookupRetainedScopedTaskEvidence(f.root, scopeB, TASK), {
            status: "resolved",
            task: { coordinatorSession: scopeB.coordinatorSession, taskId: TASK, status: "failed", failureKind: "startup" }
        });
        for (const denied of ["task-older", "task-foreign", "task-legacy", "task-local", "task-b-only", "task-unknown"]) {
            assert.deepEqual(lookupRetainedScopedTaskEvidence(f.root, scopeA, denied), { status: "unresolved" });
        }
        assert.deepEqual(lookupRetainedScopedTaskEvidence(f.root, { ...scopeA, conversationDigest: SCOPE_CONVERSATION_B }, TASK), {
            status: "unresolved"
        });
        assert.deepEqual(lookupRetainedScopedTaskEvidence(f.root, { ...scopeA, admittedAt: "2026-12-01T00:00:00.001Z" }, TASK), {
            status: "unresolved"
        });
        // Corrupt a genuinely unrelated checkpoint. The scoped reader must
        // still return the exact same result, not scan the global journal root.
        writeFileSync(checkpointPath(f.root, scopeB.coordinatorSession), "{unrelated private invalid bytes", { mode: 0o600 });
        assert.deepEqual(lookupRetainedScopedTaskEvidence(f.root, scopeA, TASK), own);
        assert.throws(() => lookupRetainedScopedTaskEvidence(f.root, scopeB, TASK), /^Error: Scoped task evidence is unavailable\.$/u);
    } finally {
        f.cleanup();
    }
});

test("current task metadata reports worker reuse by earlier retained work without revealing that task", () => {
    const f = fixture();
    try {
        const scope = scopedLookup(f, "coord-reuse", SCOPE_CONVERSATION_A);
        saveJournal(f, scope.coordinatorSession, [TASK, "task-older"], {
            provenanceByTask: {
                [TASK]: scopeProvenance(SCOPE_CONVERSATION_A, 0),
                "task-older": scopeProvenance(SCOPE_CONVERSATION_A, 1, EARLIER_ADMITTED_AT)
            }
        });
        const result = lookupRetainedScopedTaskEvidence(f.root, scope, TASK);
        assert.partialDeepStrictEqual(result, { status: "resolved", task: { taskId: TASK, sharedWorker: true } });
        assert.doesNotMatch(JSON.stringify(result), /task-older/u);
        assert.deepEqual(lookupRetainedScopedTaskEvidence(f.root, scope, "task-older"), { status: "unresolved" });
    } finally {
        f.cleanup();
    }
});

test("scoped task lookup fails closed for an invalid or wrong physical owner checkpoint", () => {
    const f = fixture();
    try {
        const scope = scopedLookup(f, "coord-a", SCOPE_CONVERSATION_A);
        const otherWorkspace = path.join(f.codexHome, "another", "ws");
        mkdirSync(otherWorkspace, { recursive: true });
        assert.deepEqual(lookupRetainedScopedTaskEvidence(f.root, scope, TASK), { status: "unresolved" });
        saveJournal(f, scope.coordinatorSession, [TASK], { provenanceByTask: { [TASK]: scopeProvenance(SCOPE_CONVERSATION_A, 0) } });
        assert.throws(
            () => lookupRetainedScopedTaskEvidence(f.root, { ...scope, workspace: otherWorkspace }, TASK),
            /Scoped task evidence is unavailable/u
        );
        assert.throws(() => lookupRetainedScopedTaskEvidence(f.root, { ...scope, admittedAt: "invalid" }, TASK), /invalid binding/u);
        assert.throws(() => lookupRetainedScopedTaskEvidence(f.root, { ...scope, conversationDigest: "invalid" }, TASK), /invalid binding/u);
        writeFileSync(checkpointPath(f.root, scope.coordinatorSession), "{private invalid bytes", { mode: 0o600 });
        assert.throws(() => lookupRetainedScopedTaskEvidence(f.root, scope, TASK), /^Error: Scoped task evidence is unavailable\.$/u);
    } finally {
        f.cleanup();
    }
});

const INTERVAL_START = "2026-12-01T00:10:00.000Z";
const INTERVAL_END = "2026-12-01T00:20:00.000Z";
const WORKER = "child-explorer-00000001";
const OTHER_WORKER = "child-explorer-00000002";

function completedIntervalTask(f: Fixture, scope: ScopedCoordinatorTaskLookup, overrides: Partial<XacpxTaskRecord> = {}): XacpxTaskRecord {
    return {
        taskId: TASK,
        coordinatorSession: scope.coordinatorSession,
        sourceHandle: scope.coordinatorSession,
        sourceKind: "coordinator",
        workerSession: WORKER,
        workspace: f.workspace,
        cwd: f.workspace,
        role: "worker",
        targetAgent: "codex",
        task: "PRIVATE PROMPT",
        summary: "PRIVATE SUMMARY",
        resultText: "PRIVATE OUTPUT",
        status: "completed",
        provenance: scopeProvenance(scope.conversationDigest, 0),
        ephemeralWorkerSession: true,
        createdAt: INTERVAL_START,
        updatedAt: INTERVAL_END,
        eventSeq: 2,
        events: [
            { seq: 1, type: "created", status: "running", at: INTERVAL_START, summary: "PRIVATE DETAIL" },
            { seq: 2, type: "status_changed", status: "completed", at: INTERVAL_END, summary: "PRIVATE DETAIL" }
        ],
        ...overrides
    };
}

function saveIntervalCheckpoint(
    f: Fixture,
    scope: ScopedCoordinatorTaskLookup,
    tasks: XacpxTaskRecord[],
    overrides: Partial<XacpxCoordinatorCheckpoint> = {},
    omitHistory?: "messages" | "recoveryTickets"
): void {
    const journal = openXacpxCoordinatorJournal(f.root, scope.coordinatorSession, f.workspace);
    try {
        const checkpoint: XacpxCoordinatorCheckpoint = {
            version: 1,
            coordinatorSession: scope.coordinatorSession,
            workspaceRoot: f.workspace,
            createdAt: SCOPE_ADMITTED_AT,
            mayHaveExecuted: false,
            recoveryTickets: [],
            tasks,
            groups: [],
            peers: [],
            messages: [],
            ...overrides
        };
        if (omitHistory !== undefined) delete checkpoint[omitHistory];
        journal.save(checkpoint);
    } finally {
        journal.close();
    }
}

function peerRecord(scope: ScopedCoordinatorTaskLookup, target: string, transportSession?: string): XacpxPeerRequestRecord {
    return {
        requestId: "peer-fixture",
        originator: { alias: scope.coordinatorSession },
        target: { alias: target, workspace: "ws" },
        coordinator: scope.coordinatorSession,
        task: "PRIVATE PEER PROMPT",
        status: "completed",
        createdAt: INTERVAL_START,
        updatedAt: INTERVAL_END,
        startedAt: INTERVAL_START,
        completedAt: INTERVAL_END,
        ...(transportSession !== undefined && { targetTransportSession: transportSession })
    };
}

function messageRecord(scope: ScopedCoordinatorTaskLookup, targetSession: string): XacpxAgentMessageRecord {
    return {
        messageId: "message-fixture",
        coordinatorSession: scope.coordinatorSession,
        sourceHandle: scope.coordinatorSession,
        targetSession,
        targetRole: "worker",
        targetWorkspace: "ws",
        contentHash: "digest",
        contentLength: 4,
        requestedMode: "queue",
        mode: "queue",
        completion: "none",
        status: "completed",
        createdAt: INTERVAL_START,
        updatedAt: INTERVAL_END,
        deliveredAt: INTERVAL_START,
        completedAt: INTERVAL_END,
        resultText: "PRIVATE MESSAGE RESULT"
    };
}

test("the scoped journal receipt exposes only exact internal identity and a candidate fresh-task interval", () => {
    const f = fixture();
    try {
        const scopeA = scopedLookup(f, "coord-a", SCOPE_CONVERSATION_A);
        const scopeB = scopedLookup(f, "coord-b", SCOPE_CONVERSATION_B);
        const nested = path.join(f.workspace, "nested");
        mkdirSync(nested);
        saveIntervalCheckpoint(f, scopeA, [completedIntervalTask(f, scopeA, { cwd: nested })]);
        saveIntervalCheckpoint(f, scopeB, [completedIntervalTask(f, scopeB, { taskId: "task-other", workerSession: OTHER_WORKER })]);
        const publicBefore = lookupRetainedScopedTaskEvidence(f.root, scopeA, TASK);
        const plain = lookupScopedCoordinatorTaskEvidence(f.root, scopeA, TASK);
        assert.deepEqual(plain, { lifecycle: publicBefore, diagnostic: null, nativeOrigin: null });
        const sameSnapshot = lookupScopedCoordinatorTaskEvidence(f.root, scopeA, TASK, true);
        assert.deepEqual(sameSnapshot.lifecycle, publicBefore);
        assert.equal(sameSnapshot.nativeOrigin, null);
        const receipt = sameSnapshot.diagnostic;
        assert.deepEqual(receipt, {
            taskId: TASK,
            coordinatorSession: scopeA.coordinatorSession,
            workerSession: WORKER,
            workspace: f.workspace,
            cwd: nested,
            admittedAt: SCOPE_ADMITTED_AT,
            createdAt: INTERVAL_START,
            terminalAt: INTERVAL_END,
            interval: { status: "candidate", startExclusive: INTERVAL_START, endExclusive: INTERVAL_END }
        });
        assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE/u);
        assert.deepEqual(lookupRetainedScopedTaskEvidence(f.root, scopeA, TASK), delegatedTaskLookupSchema.parse(publicBefore));
        assert.equal(JSON.stringify(publicBefore).includes(f.workspace), false);
        assert.doesNotMatch(JSON.stringify(publicBefore), /"cwd"|"interval"|PRIVATE/u);
        assert.equal(lookupScopedCoordinatorTaskEvidence(f.root, scopeA, "task-other", true).diagnostic, null);
        assert.equal(lookupScopedCoordinatorTaskEvidence(f.root, scopeB, TASK, true).diagnostic, null);
        assert.equal(
            lookupScopedCoordinatorTaskEvidence(f.root, { ...scopeA, conversationDigest: SCOPE_CONVERSATION_B }, TASK, true).diagnostic,
            null
        );
        assert.equal(lookupScopedCoordinatorTaskEvidence(f.root, { ...scopeA, admittedAt: INTERVAL_START }, TASK, true).diagnostic, null);
        writeFileSync(checkpointPath(f.root, scopeB.coordinatorSession), "{unrelated private invalid bytes", { mode: 0o600 });
        assert.deepEqual(lookupScopedCoordinatorTaskEvidence(f.root, scopeA, TASK, true).diagnostic, receipt);
        rmSync(nested, { recursive: true });
        assert.partialDeepStrictEqual(lookupScopedCoordinatorTaskEvidence(f.root, scopeA, TASK, true).diagnostic, {
            cwd: null,
            interval: { status: "unavailable", reason: "workspace_unavailable" }
        });
    } finally {
        f.cleanup();
    }
});

test("the scoped interval receipt does not infer exclusivity from a persistent or reused worker", () => {
    const f = fixture();
    try {
        const scope = scopedLookup(f, "coord-reuse", SCOPE_CONVERSATION_A);
        const task = completedIntervalTask(f, scope);
        saveIntervalCheckpoint(f, scope, [{ ...task, ephemeralWorkerSession: false }]);
        const unavailable = { status: "unavailable", reason: "worker_not_exclusive" };
        assert.deepEqual(lookupScopedCoordinatorTaskEvidence(f.root, scope, TASK, true).diagnostic?.interval, unavailable);
        const earlier = completedIntervalTask(f, scope, {
            taskId: "task-older",
            provenance: scopeProvenance(scope.conversationDigest, 1, EARLIER_ADMITTED_AT),
            createdAt: EARLIER_ADMITTED_AT,
            updatedAt: SCOPE_ADMITTED_AT
        });
        saveIntervalCheckpoint(f, scope, [task, earlier]);
        assert.deepEqual(lookupScopedCoordinatorTaskEvidence(f.root, scope, TASK, true).diagnostic?.interval, unavailable);
        assert.equal(lookupScopedCoordinatorTaskEvidence(f.root, scope, earlier.taskId, true).diagnostic, null);
        const overlap = completedIntervalTask(f, scope, { taskId: "task-overlap", provenance: scopeProvenance(scope.conversationDigest, 2) });
        saveIntervalCheckpoint(f, scope, [task, overlap]);
        assert.deepEqual(lookupScopedCoordinatorTaskEvidence(f.root, scope, TASK, true).diagnostic?.interval, unavailable);
    } finally {
        f.cleanup();
    }
});

test("the scoped interval receipt rejects missing or dirty history and ambiguous worker turns", () => {
    const f = fixture();
    try {
        const scope = scopedLookup(f, "coord-interval", SCOPE_CONVERSATION_A);
        const task = completedIntervalTask(f, scope);
        for (const field of ["messages", "recoveryTickets"] as const) {
            // Simulate the older persisted format: these fields may be absent.
            saveIntervalCheckpoint(f, scope, [task], {}, field);
            assert.deepEqual(lookupScopedCoordinatorTaskEvidence(f.root, scope, TASK, true).diagnostic?.interval, {
                status: "unavailable",
                reason: "history_unavailable"
            });
        }
        saveIntervalCheckpoint(f, scope, [task], { mayHaveExecuted: true });
        assert.deepEqual(lookupScopedCoordinatorTaskEvidence(f.root, scope, TASK, true).diagnostic?.interval, {
            status: "unavailable",
            reason: "coordinator_unsettled"
        });
        const competing = { status: "unavailable", reason: "competing_work" };
        for (const overrides of [
            { peers: [peerRecord(scope, WORKER, WORKER)] },
            { peers: [peerRecord(scope, "unresolved-alias")] },
            { peers: [peerRecord(scope, "unknown-worker", "unknown-worker")] },
            { messages: [messageRecord(scope, WORKER)] },
            { messages: [messageRecord(scope, "unknown-worker")] }
        ]) {
            saveIntervalCheckpoint(f, scope, [task], overrides);
            assert.deepEqual(lookupScopedCoordinatorTaskEvidence(f.root, scope, TASK, true).diagnostic?.interval, competing);
        }
        // An actually retained, different worker owns these peer/message turns.
        const other = completedIntervalTask(f, scope, { taskId: "task-other", workerSession: OTHER_WORKER });
        saveIntervalCheckpoint(f, scope, [task, other], {
            peers: [peerRecord(scope, "other-alias", OTHER_WORKER)],
            messages: [messageRecord(scope, OTHER_WORKER)]
        });
        assert.deepEqual(lookupScopedCoordinatorTaskEvidence(f.root, scope, TASK, true).diagnostic?.interval, {
            status: "candidate",
            startExclusive: INTERVAL_START,
            endExclusive: INTERVAL_END
        });
    } finally {
        f.cleanup();
    }
});

test("the scoped interval receipt requires an explicit successful monotonic lifecycle, never an updatedAt fallback", () => {
    const f = fixture();
    try {
        const scope = scopedLookup(f, "coord-interval", SCOPE_CONVERSATION_A);
        const task = completedIntervalTask(f, scope);
        const created = task.events[0]!;
        const terminal = task.events[1]!;
        const invalid: Partial<XacpxTaskRecord>[] = [
            { events: [created] },
            { updatedAt: INTERVAL_START },
            { createdAt: INTERVAL_END, events: [{ ...created, at: INTERVAL_END }, terminal] },
            { events: [created, { ...terminal, at: INTERVAL_START }] },
            { events: [created, { ...terminal, at: "not a timestamp" }] },
            { events: [created, { ...terminal, seq: 3 }], eventSeq: 3 },
            { events: [created, { ...created, seq: 2 }, { ...terminal, seq: 3 }], eventSeq: 3 }
        ];
        for (const overrides of [{ createdAt: "not a timestamp" }, { updatedAt: "not a timestamp" }]) {
            saveIntervalCheckpoint(f, scope, [{ ...task, ...overrides }]);
            for (const includeDiagnostics of [false, true]) {
                assert.deepEqual(lookupScopedCoordinatorTaskEvidence(f.root, scope, TASK, includeDiagnostics), {
                    lifecycle: { status: "unresolved" },
                    diagnostic: null,
                    nativeOrigin: null
                });
            }
            assert.throws(() => lookupCoordinatorTask(f.root, TASK), /invalid timestamps/u);
        }
        for (const overrides of invalid) {
            saveIntervalCheckpoint(f, scope, [{ ...task, ...overrides }]);
            assert.deepEqual(lookupScopedCoordinatorTaskEvidence(f.root, scope, TASK, true).diagnostic?.interval, {
                status: "unavailable",
                reason: "invalid_lifecycle"
            });
        }
        saveIntervalCheckpoint(f, scope, [{ ...task, status: "failed", failureKind: "generation_lost" }]);
        assert.deepEqual(lookupScopedCoordinatorTaskEvidence(f.root, scope, TASK, true).diagnostic?.interval, {
            status: "unavailable",
            reason: "task_not_completed"
        });
        saveIntervalCheckpoint(f, scope, [{ ...task, status: "running" }]);
        assert.deepEqual(lookupScopedCoordinatorTaskEvidence(f.root, scope, TASK, true).diagnostic?.interval, {
            status: "unavailable",
            reason: "task_not_completed"
        });
    } finally {
        f.cleanup();
    }
});

test("task lookup reports the lifecycle of a task that reached a terminal state", () => {
    const f = fixture();
    try {
        const journal = openXacpxCoordinatorJournal(f.root, "coord-a", f.workspace);
        try {
            journal.save({
                version: 1,
                coordinatorSession: "coord-a",
                workspaceRoot: f.workspace,
                createdAt: "2026-12-01T00:00:00.000Z",
                mayHaveExecuted: false,
                recoveryTickets: [],
                tasks: [
                    {
                        taskId: TASK,
                        sourceHandle: "coord-a",
                        sourceKind: "coordinator" as const,
                        coordinatorSession: "coord-a",
                        workerSession: "worker-private",
                        workspace: f.workspace,
                        cwd: f.workspace,
                        targetAgent: "codex",
                        role: "worker",
                        task: "PRIVATE PROMPT",
                        status: "completed" as const,
                        summary: "PRIVATE SUMMARY",
                        resultText: "PRIVATE OUTPUT",
                        createdAt: "2026-12-01T00:00:00.000Z",
                        updatedAt: "2026-12-01T00:05:00.000Z",
                        eventSeq: 2,
                        events: [
                            { seq: 1, at: "2026-12-01T00:00:00.000Z", type: "created" as const, status: "running" as const },
                            { seq: 2, at: "2026-12-01T00:05:00.000Z", type: "status_changed" as const, status: "completed" as const }
                        ]
                    }
                ],
                groups: [],
                peers: []
            });
        } finally {
            journal.close();
        }
        const result = lookupCoordinatorTask(f.root, TASK);
        assert.equal(result.status, "resolved");
        if (result.status !== "resolved") return;
        assert.equal(result.task.endedAt, "2026-12-01T00:05:00.000Z");
        assert.equal(result.task.durationMs, 300_000);
        assert.equal(result.task.events.length, 2);
        assert.equal(result.task.events[1]?.status, "completed");
        // The event's own text is model output and never leaves the journal.
        assert.equal(Object.hasOwn(result.task.events[0] ?? {}, "summary"), false);
    } finally {
        f.cleanup();
    }
});

test("task lookup is unresolved without journals and conflicts across coordinators", () => {
    const f = fixture();
    try {
        assert.deepEqual(lookupCoordinatorTask(f.root, TASK), { status: "unresolved" });
        saveJournal(f, "coord-a", [TASK]);
        saveJournal(f, "coord-b", [TASK]);
        assert.deepEqual(lookupCoordinatorTask(f.root, TASK), { status: "conflict" });
    } finally {
        f.cleanup();
    }
});

test("retained task lookup and search survive an unrelated deleted workspace without granting execution access", async () => {
    const f = fixture();
    try {
        saveJournal(f, "coord-old", ["task-historical"], { outcome: { status: "failed", failureKind: "startup" } });
        rmSync(f.workspace, { recursive: true });
        const current = { ...f, workspace: path.join(f.codexHome, "current") };
        mkdirSync(current.workspace);
        saveJournal(current, "coord-current", [TASK]);
        assert.throws(() => openXacpxCoordinatorJournal(f.root, "coord-old", f.workspace));
        const lookup = lookupCoordinatorTask(f.root, TASK);
        assert.equal(lookup.status, "resolved");
        assert.equal(lookup.status === "resolved" && lookup.task.workspace, "current");
        assert.equal(lookupCoordinatorTask(f.root, "task-historical").status, "resolved");
        assert.equal(lookupCoordinatorTask(f.root, "task-absent").status, "unresolved");
        // Reusing the old path for another directory cannot rewrite recorded ownership.
        symlinkSync(current.workspace, f.workspace, "dir");
        assert.throws(() => openXacpxCoordinatorJournal(f.root, "coord-old", f.workspace), /workspace or identity mismatch/u);
        assert.equal(lookupCoordinatorTask(f.root, "task-historical").status, "resolved");
        assert.deepEqual(
            searchCoordinatorTasks(f.root, TASK, 10).map(({ taskId }) => taskId),
            [TASK]
        );
        const response = await route(f.codexHome, `taskId=${TASK}`);
        assert.equal(response.statusCode, 200);
        assert.doesNotMatch(response.body, /PRIVATE/u);
        saveJournal(current, "coord-duplicate", ["task-historical"]);
        assert.deepEqual(lookupCoordinatorTask(f.root, "task-historical"), { status: "conflict" });
    } finally {
        f.cleanup();
    }
});

test("historical task records still refuse lexical workspace escapes", () => {
    const f = fixture();
    try {
        saveJournal(f, "coord-old", [TASK]);
        const directory = createHash("sha256").update("coord-old").digest("hex");
        const filename = path.join(f.root, directory, "checkpoint.json");
        const record = JSON.parse(readFileSync(filename, "utf8"));
        record.tasks[0].cwd = path.join(f.codexHome, "outside");
        writeFileSync(filename, JSON.stringify(record), { mode: 0o600 });
        rmSync(f.workspace, { recursive: true });
        assert.throws(() => lookupCoordinatorTask(f.root, TASK), /invalid task ownership/u);
    } finally {
        f.cleanup();
    }
});

test("task lookup refuses to answer from an incomplete or unsafe journal scan", async () => {
    const f = fixture();
    try {
        saveJournal(f, "coord-a", ["task-other"]);
        saveJournal(f, "coord-b", ["task-more"]);
        const [victim] = readdirSync(f.root).sort(collator.compare);
        const checkpoint = path.join(f.root, victim!, "checkpoint.json");
        writeFileSync(checkpoint, "{not json", { mode: 0o600 });
        assert.throws(() => lookupCoordinatorTask(f.root, TASK));
        assert.equal((await route(f.codexHome, `taskId=${TASK}`)).statusCode, 503);
        writeFileSync(checkpoint, "{}", { mode: 0o600 });
        chmodSync(checkpoint, 0o644);
        assert.throws(() => lookupCoordinatorTask(f.root, TASK));
        assert.equal((await route(f.codexHome, `taskId=${TASK}`)).statusCode, 503);
    } finally {
        f.cleanup();
    }
});

test("task lookup route validates the identifier shape and method", async () => {
    const f = fixture();
    try {
        for (const query of ["", "taskId=", "taskId=../x", "taskId=TASK-1", `taskId=${TASK}&taskId=${TASK}`, `taskId=${TASK}&extra=1`]) {
            assert.equal((await route(f.codexHome, query)).statusCode, 400, query);
        }
        assert.equal((await route(f.codexHome, `taskId=${TASK}`, "POST")).statusCode, 405);
        assert.deepEqual(responseBody(await route(f.codexHome, `taskId=${TASK}`))?.data, { status: "unresolved" });
    } finally {
        f.cleanup();
    }
});

test("task lookup reports why a retained task failed as its fixed failure kind, never its provider text", async () => {
    const f = fixture();
    try {
        saveJournal(f, "coord-a", [TASK], { outcome: { status: "failed", failureKind: "startup" } });
        const result = lookupCoordinatorTask(f.root, TASK);
        assert.equal(result.status, "resolved");
        const task = delegatedTaskLookupSchema.parse(result);
        assert.equal(task.status === "resolved" && task.task.failureKind, "startup");
        const response = await route(f.codexHome, `taskId=${TASK}`);
        assert.equal(response.statusCode, 200);
        assert.match(response.body, /"failureKind":"startup"/u);
        assert.doesNotMatch(response.body, /PRIVATE/u);
    } finally {
        f.cleanup();
    }
});
