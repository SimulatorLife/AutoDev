/**
The task-scoped diagnostics report.

A delegated task runs in a worker session, and the Runtime reuses a worker
session for a later task of the same coordinator. The session's rollout is
therefore the session's whole history, and a task's report is the task's
window of it.

These tests are the contract for that window: the report answers for the
task, the work attributable to the task's descendants is included, and the
session's other work is not.
*/

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { buildSessionDiagnosticsReport } from "../../src/diagnostics/session-report.ts";
import { rolloutLine } from "./fixture.ts";

const WORKER = "child-explorer-00000001";
const PARENT = "local:orchestrator:00000000-0000-4000-8000-000000000002";
const TASK_ID = "task-fc1d24ba-803";
const SIBLING_TASK_ID = "task-aaaaaaaa-bbb";
const DESCENDANT_TASK_ID = "task-descend-001";

const EARLY_TOKEN = "2026-09-18T21:20:00.000Z";
const TASK_TOKEN = "2026-09-18T21:30:00.000Z";
const LATE_TOKEN = "2026-09-18T21:40:00.000Z";

interface Home {
    readonly home: string;
    readonly workspace: string;
    readonly routerLog: string;
    cleanup(): void;
}

function home(): Home {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-task-scope-"));
    const sessions = path.join(directory, "sessions", "2026", "09", "18");
    mkdirSync(sessions, { recursive: true });
    mkdirSync(path.join(directory, "run"), { recursive: true });
    const workspace = "/tmp/repo";
    writeFileSync(
        path.join(sessions, `rollout-2026-09-18T17-00-00-${WORKER}.jsonl`),
        [
            rolloutLine("2026-09-18T21:00:00.000Z", "session_meta", {
                id: WORKER,
                session_id: WORKER,
                thread_source: "subagent",
                agent_role: "worker",
                cwd: workspace,
                timestamp: "2026-09-18T21:00:00.000Z"
            }),
            rolloutLine("2026-09-18T21:00:00.100Z", "turn_context", { model: "autodev/worker" }),
            // An earlier task's turn and its usage, in the same worker session.
            rolloutLine("2026-09-18T21:19:59.000Z", "event_msg", { type: "task_started", turn_id: "t-early" }),
            rolloutLine(EARLY_TOKEN, "event_msg", {
                type: "token_count",
                info: {
                    total_token_usage: {
                        total_tokens: 1000,
                        input_tokens: 1000,
                        cached_input_tokens: 0,
                        output_tokens: 100,
                        reasoning_output_tokens: 0
                    }
                }
            }),
            rolloutLine("2026-09-18T21:20:01.000Z", "event_msg", { type: "task_complete", turn_id: "t-early" }),
            // The task's own turn and its usage.
            rolloutLine("2026-09-18T21:29:59.000Z", "event_msg", { type: "task_started", turn_id: "t-task" }),
            rolloutLine(TASK_TOKEN, "event_msg", {
                type: "token_count",
                info: {
                    total_token_usage: {
                        total_tokens: 2000,
                        input_tokens: 2000,
                        cached_input_tokens: 0,
                        output_tokens: 300,
                        reasoning_output_tokens: 0
                    }
                }
            }),
            rolloutLine("2026-09-18T21:30:01.000Z", "event_msg", { type: "task_complete", turn_id: "t-task" }),
            // A later task's turn and its usage, in the same worker session.
            rolloutLine("2026-09-18T21:39:59.000Z", "event_msg", { type: "task_started", turn_id: "t-late" }),
            rolloutLine(LATE_TOKEN, "event_msg", {
                type: "token_count",
                info: {
                    total_token_usage: {
                        total_tokens: 9000,
                        input_tokens: 9000,
                        cached_input_tokens: 0,
                        output_tokens: 900,
                        reasoning_output_tokens: 0
                    }
                }
            }),
            rolloutLine("2026-09-18T21:40:01.000Z", "event_msg", { type: "task_complete", turn_id: "t-late" })
        ].join("\n")
    );
    const routerLog = path.join(directory, "run", "codex-model-router.launchd.err.log");
    writeFileSync(routerLog, "");
    return {
        home: directory,
        workspace,
        routerLog,
        cleanup: () => rmSync(directory, { recursive: true, force: true })
    };
}

/**
One coordinator journal, as the Runtime writes it.
*/
function checkpoint(directory: string, coordinatorSession: string, tasks: readonly Record<string, unknown>[]): void {
    const name = createHash("sha256").update(coordinatorSession).digest("hex");
    const target = path.join(directory, "run", "xacpx-coordinators", name);
    mkdirSync(target, { recursive: true, mode: 0o700 });
    writeFileSync(
        path.join(target, "checkpoint.json"),
        JSON.stringify({
            version: 1,
            coordinatorSession,
            workspaceRoot: "/tmp/repo",
            createdAt: "2026-09-18T21:00:00.000Z",
            mayHaveExecuted: false,
            tasks,
            groups: [],
            peers: []
        }),
        { mode: 0o600 }
    );
}

function task(taskId: string, coordinatorSession: string, workerSession: string, createdAt: string): Record<string, unknown> {
    return {
        taskId,
        coordinatorSession,
        workerSession,
        workspace: "/tmp/repo",
        cwd: "/tmp/repo",
        targetAgent: "codex",
        role: "worker",
        task: "PRIVATE PROMPT",
        status: "completed",
        summary: "PRIVATE SUMMARY",
        resultText: "PRIVATE OUTPUT",
        createdAt,
        updatedAt: createdAt,
        eventSeq: 1,
        events: []
    };
}

const TASK_SCOPE = {
    taskId: TASK_ID,
    parentSessionId: PARENT,
    workerSession: WORKER,
    startedAt: "2026-09-18T21:29:00.000Z",
    endedAt: "2026-09-18T21:31:00.000Z",
    sharedWorker: true,
    failureKind: null
};

test("a task's report answers for the task's window of its worker session", async () => {
    const fixture = home();
    try {
        const result = await buildSessionDiagnosticsReport({
            id: WORKER,
            codexHome: fixture.home,
            routerLog: fixture.routerLog,
            offline: true,
            includeEfficiency: false,
            includeEvents: false,
            eventsLimit: 50,
            eventsOffset: 0,
            includeItems: true,
            itemsLimit: 50,
            itemsOffset: 0,
            taskScope: TASK_SCOPE
        });
        assert.equal(result.scope?.kind, "task");
        const thread = result.threads[0];
        assert.ok(thread, "the task's thread");
        // Only the task's turn: the earlier and later turns of the same
        // worker session belong to the session's other tasks.
        assert.deepEqual(
            thread.turns.map((turn) => turn.turnId),
            ["t-task"]
        );
        // The usage is the task's own: the cumulative usage at the window's
        // end minus the cumulative usage at its start.
        assert.equal(thread.efficiency?.tokens.observed, true);
        assert.equal(thread.efficiency?.tokens.samples, 1);
        assert.equal(thread.efficiency?.tokens.inputTokens, 1000);
        assert.equal(thread.efficiency?.tokens.outputTokens, 200);
        assert.equal(thread.efficiency?.tokens.totalTokens, 1000);
        // A session's own report is the session's whole history.
        const unscoped = await buildSessionDiagnosticsReport({
            id: WORKER,
            codexHome: fixture.home,
            routerLog: fixture.routerLog,
            offline: true,
            includeEfficiency: false,
            includeEvents: false,
            eventsLimit: 50,
            eventsOffset: 0,
            includeItems: false,
            itemsLimit: 50,
            itemsOffset: 0
        });
        assert.equal(unscoped.scope?.kind, "session");
        assert.equal(unscoped.threads[0]?.efficiency?.tokens.inputTokens, 9000);
        assert.equal(unscoped.threads[0]?.turns.length, 3);
    } finally {
        fixture.cleanup();
    }
});

test("a task window omits untimed rollout rows while a session report retains them", async () => {
    const fixture = home();
    try {
        const rollout = path.join(fixture.home, "sessions", "2026", "09", "18", `rollout-2026-09-18T17-00-00-${WORKER}.jsonl`);
        appendFileSync(
            rollout,
            "\n" +
                [
                    JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "t-untimed" } }),
                    JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t-untimed" } })
                ].join("\n") +
                "\n"
        );

        const taskReport = await buildSessionDiagnosticsReport({
            id: WORKER,
            codexHome: fixture.home,
            routerLog: fixture.routerLog,
            offline: true,
            includeEfficiency: false,
            includeEvents: false,
            eventsLimit: 50,
            eventsOffset: 0,
            includeItems: false,
            itemsLimit: 50,
            itemsOffset: 0,
            taskScope: TASK_SCOPE
        });
        assert.equal(taskReport.threads[0]?.turnEvidence?.totalStarts, 1);
        assert.equal(taskReport.threads[0]?.turnEvidence?.coverage, "partial");

        const sessionReport = await buildSessionDiagnosticsReport({
            id: WORKER,
            codexHome: fixture.home,
            routerLog: fixture.routerLog,
            offline: true,
            includeEfficiency: false,
            includeEvents: false,
            eventsLimit: 50,
            eventsOffset: 0,
            includeItems: false,
            itemsLimit: 50,
            itemsOffset: 0
        });
        assert.equal(sessionReport.threads[0]?.turnEvidence?.totalStarts, 4);
    } finally {
        fixture.cleanup();
    }
});

test("a task's report carries the task's descendants and not its siblings", async () => {
    const fixture = home();
    try {
        const journal = path.join(fixture.home, "run", "xacpx-coordinators");
        mkdirSync(journal, { recursive: true, mode: 0o700 });
        // The coordinator that delegated the task: it holds the task itself
        // and a sibling task that ran in another worker session.
        checkpoint(fixture.home, PARENT, [
            task(TASK_ID, PARENT, WORKER, "2026-09-18T21:29:00.000Z"),
            task(SIBLING_TASK_ID, PARENT, "child-reviewer-00000002", "2026-09-18T21:31:00.000Z")
        ]);
        // The worker session acted as a coordinator for its own child.
        checkpoint(fixture.home, WORKER, [task(DESCENDANT_TASK_ID, WORKER, "child-nested-000003", "2026-09-18T21:30:10.000Z")]);

        const result = await buildSessionDiagnosticsReport({
            id: WORKER,
            codexHome: fixture.home,
            routerLog: fixture.routerLog,
            offline: true,
            includeEfficiency: false,
            includeEvents: false,
            eventsLimit: 50,
            eventsOffset: 0,
            includeItems: false,
            itemsLimit: 50,
            itemsOffset: 0,
            taskScope: TASK_SCOPE
        });
        const delegated = (result.delegatedTasks ?? []).map((entry) => entry.taskId);
        assert.deepEqual(delegated, [DESCENDANT_TASK_ID]);
    } finally {
        fixture.cleanup();
    }
});

test("a task's report carries no fleet-wide runtime state", async () => {
    const fixture = home();
    try {
        const result = await buildSessionDiagnosticsReport({
            id: WORKER,
            codexHome: fixture.home,
            routerLog: fixture.routerLog,
            offline: true,
            includeEfficiency: true,
            includeEvents: false,
            eventsLimit: 50,
            eventsOffset: 0,
            includeItems: false,
            itemsLimit: 50,
            itemsOffset: 0,
            taskScope: TASK_SCOPE
        });
        assert.equal(result.live, null);
        assert.equal(result.efficiency, null);
        assert.deepEqual(result.logs, []);
    } finally {
        fixture.cleanup();
    }
});
