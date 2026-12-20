import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CONTROL_API_OPERATIONS_PATH, delegatedTaskLookupSchema } from "@simulatorlife/autodev-core";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { lookupCoordinatorTask, openXacpxCoordinatorJournal, xacpxCoordinatorJournalDirectory } from "../src/xacpx/coordinator-journal.ts";
import { makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";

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
    outcome?: { readonly status: "failed"; readonly failureKind: "startup" }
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
    const previous = [process.env.AUTODEV_CONTROL_API_TOKEN, process.env.AUTODEV_CONTROL_OPERATORS];
    process.env.AUTODEV_CONTROL_API_TOKEN = TOKEN;
    process.env.AUTODEV_CONTROL_OPERATORS = "lookup-test";
    try {
        const incoming = makeRequest(method, `${LOOKUP}?${query}`);
        Object.assign(incoming.headers, { host: "127.0.0.1", authorization: `Bearer ${TOKEN}`, "x-autodev-actor": "lookup-test" });
        const response = responseRecorder();
        await didHandleControlApiRequest(incoming, response, LOOKUP, { codexHome });
        return response;
    } finally {
        for (const [index, name] of ["AUTODEV_CONTROL_API_TOKEN", "AUTODEV_CONTROL_OPERATORS"].entries()) {
            const value = previous[index];
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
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
        saveJournal(f, "coord-a", [TASK], { status: "failed", failureKind: "startup" });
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
