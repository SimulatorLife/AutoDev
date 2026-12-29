import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { chatgptGoalConversationDigest, CONTROL_API_OPERATIONS_PATH, delegatedTaskLookupSchema } from "@simulatorlife/autodev-core";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { lookupRetainedScopedTaskEvidence, type ScopedCoordinatorTaskLookup } from "../src/router/xacpx-journal.ts";
import type { XacpxTaskProvenance } from "../src/shared/execution-context.ts";
import { lookupCoordinatorTask, openXacpxCoordinatorJournal, xacpxCoordinatorJournalDirectory } from "../src/xacpx/coordinator-journal.ts";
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
