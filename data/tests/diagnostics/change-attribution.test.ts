import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CHANGE_ATTRIBUTION_EVENT_SCHEMA, CHANGE_ATTRIBUTION_REPORT_SCHEMA, type ChangeAttributionLedgerRecord } from "@simulatorlife/autodev-core";
import { queryChangeAttribution } from "@simulatorlife/autodev-data/diagnostics";

const REPO_DIGEST = "0123456789abcdef0123456789abcdef";
const WORKTREE_ID = "fedcba9876543210fedcba9876543210";
const COMMIT_SHA = "1111111111111111111111111111111111111111";

function writeLedger(records: readonly ChangeAttributionLedgerRecord[]): { readonly codexHome: string; readonly cleanup: () => void } {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-change-attribution-"));
    const runDirectory = path.join(codexHome, "run");
    mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(runDirectory, "change-attribution.jsonl"), `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, {
        mode: 0o600
    });
    return {
        codexHome,
        cleanup: () => rmSync(codexHome, { recursive: true, force: true })
    };
}

function fileRecord(overrides: Partial<Extract<ChangeAttributionLedgerRecord, { kind: "file_mutation" }>>): ChangeAttributionLedgerRecord {
    return {
        schema: CHANGE_ATTRIBUTION_EVENT_SCHEMA,
        eventId: "evt-default-0001",
        timestamp: "2026-12-08T10:00:00.000Z",
        workspaceKey: "AutoDev",
        worktreeId: WORKTREE_ID,
        repositoryRootDigest: REPO_DIGEST,
        sessionId: "session-root",
        taskId: null,
        parentSessionId: null,
        goalId: null,
        role: "worker",
        provider: "claude",
        model: "claude-sonnet",
        requestId: "req-1",
        clientSurface: "cli",
        kind: "file_mutation",
        source: "mcp_filesystem",
        tool: "edit_file",
        operation: "modified",
        path: "src/app.ts",
        previousPath: null,
        linesAdded: 10,
        linesRemoved: 2,
        lineStatus: "measured",
        ...overrides
    };
}

test("the attribution reader rejects multiply linked ledgers on every platform", () => {
    const { codexHome, cleanup } = writeLedger([fileRecord({})]);
    try {
        assert.equal(queryChangeAttribution({ codexHome }).inclusive.distinctFilesTouched, 1);
        linkSync(path.join(codexHome, "run", "change-attribution.jsonl"), path.join(codexHome, "another-link.jsonl"));
        assert.equal(queryChangeAttribution({ codexHome }).coverage.status, "unavailable");
    } finally {
        cleanup();
    }
});

test("a ledger the writer rotated is read whole", () => {
    const { codexHome, cleanup } = writeLedger([fileRecord({ eventId: "evt-current", timestamp: "2026-12-08T11:00:00.000Z" })]);
    try {
        const oldest = JSON.stringify(fileRecord({ eventId: "evt-oldest" }));
        const rotated = `${oldest}\n${"\n".repeat(8 * 1024 * 1024)}`;
        writeFileSync(path.join(codexHome, "run", "change-attribution.1.jsonl"), rotated, { mode: 0o600 });
        const { coverage, inclusive } = queryChangeAttribution({ codexHome });
        assert.equal(coverage.truncated, false);
        assert.equal(coverage.retainedSince, "2026-12-08T10:00:00.000Z");
        assert.equal(inclusive.mutationEvents, 2);
    } finally {
        cleanup();
    }
});

test("the attribution reader rejects a group-readable POSIX ledger", { skip: process.platform === "win32" }, () => {
    const { codexHome, cleanup } = writeLedger([fileRecord({})]);
    try {
        chmodSync(path.join(codexHome, "run", "change-attribution.jsonl"), 0o640);
        assert.equal(queryChangeAttribution({ codexHome }).coverage.status, "unavailable");
    } finally {
        cleanup();
    }
});

test("queryChangeAttribution deduplicates direct vs delegated renames and paginates deterministically", () => {
    const { codexHome, cleanup } = writeLedger([
        fileRecord({
            eventId: "evt-direct-create",
            timestamp: "2026-12-08T10:00:00.000Z",
            sessionId: "session-root",
            operation: "created",
            path: "src/old.ts",
            linesAdded: 20,
            linesRemoved: 0
        }),
        fileRecord({
            eventId: "evt-child-rename",
            timestamp: "2026-12-08T10:01:00.000Z",
            sessionId: "session-child",
            parentSessionId: "session-root",
            taskId: "task-child-1",
            operation: "renamed",
            path: "src/new.ts",
            previousPath: "src/old.ts",
            linesAdded: 0,
            linesRemoved: 0
        }),
        {
            schema: CHANGE_ATTRIBUTION_EVENT_SCHEMA,
            eventId: "evt-child-commit",
            timestamp: "2026-12-08T10:02:00.000Z",
            workspaceKey: "AutoDev",
            worktreeId: WORKTREE_ID,
            repositoryRootDigest: REPO_DIGEST,
            sessionId: "session-child",
            taskId: "task-child-1",
            parentSessionId: "session-root",
            goalId: null,
            role: "worker",
            provider: "claude",
            model: "claude-sonnet",
            requestId: "req-2",
            clientSurface: "cli",
            kind: "git_commit",
            source: "mcp_commands",
            tool: "git_commit",
            commitSha: COMMIT_SHA,
            parentSha: null,
            isAmend: false,
            filesChanged: 1,
            filesAdded: 0,
            filesModified: 0,
            filesDeleted: 0,
            filesRenamed: 1,
            linesAdded: 20,
            linesRemoved: 0,
            partial: false,
            files: [
                {
                    path: "src/new.ts",
                    previousPath: "src/old.ts",
                    status: "renamed",
                    linesAdded: 20,
                    linesRemoved: 0,
                    lineStatus: "measured"
                }
            ],
            commitActorRole: "worker",
            commitActorProvider: "claude",
            attribution: "commit_identity"
        }
    ]);
    try {
        const page1 = queryChangeAttribution({
            codexHome,
            sessionId: "session-root",
            delegatedSessionIds: ["session-child"],
            limit: 2,
            offset: 0
        });
        assert.equal(page1.schema, CHANGE_ATTRIBUTION_REPORT_SCHEMA);
        assert.equal(page1.coverage.status, "partial");
        assert.ok(page1.coverage.gaps.length > 0);
        // Direct touched old.ts, delegated renamed old.ts -> new.ts and committed it; inclusive deduplicates to 1 distinct file.
        assert.equal(page1.direct.distinctFilesTouched, 1);
        assert.equal(page1.delegated.distinctFilesTouched, 1);
        assert.equal(page1.inclusive.distinctFilesTouched, 1);
        assert.equal(page1.inclusive.commits, 1);
        assert.equal(page1.inclusive.committedFilesChanged, 1);
        assert.equal(page1.inclusive.uncommittedFilesTouched, 0);
        assert.equal(page1.eventsPage.total, 3);
        assert.equal(page1.eventsPage.items.length, 2);
        assert.equal(page1.eventsPage.hasMore, true);
        assert.equal(page1.eventsPage.items[0]?.eventId, "evt-child-commit");
        assert.equal(page1.eventsPage.items[0]?.scopeRelation, "delegated");

        const page2 = queryChangeAttribution({
            codexHome,
            sessionId: "session-root",
            delegatedSessionIds: ["session-child"],
            limit: 2,
            offset: 2
        });
        assert.equal(page2.eventsPage.items.length, 1);
        assert.equal(page2.eventsPage.hasMore, false);
        assert.equal(page2.eventsPage.items[0]?.eventId, "evt-direct-create");
        assert.equal(page2.eventsPage.items[0]?.scopeRelation, "direct");
    } finally {
        cleanup();
    }
});

test("queryChangeAttribution taskWindow excludes records belonging to other tasks on a shared worker session", () => {
    const { codexHome, cleanup } = writeLedger([
        fileRecord({
            eventId: "evt-other-task",
            timestamp: "2026-12-08T10:02:00.000Z",
            sessionId: "worker-shared",
            taskId: "task-other-2",
            path: "src/other.ts"
        }),
        fileRecord({
            eventId: "evt-untagged-in-window",
            timestamp: "2026-12-08T10:03:00.000Z",
            sessionId: "worker-shared",
            taskId: null,
            path: "src/untagged.ts"
        }),
        fileRecord({
            eventId: "evt-own-task",
            timestamp: "2026-12-08T10:01:00.000Z",
            sessionId: "worker-shared",
            taskId: "task-target-1",
            path: "src/target.ts"
        })
    ]);
    try {
        const report = queryChangeAttribution({
            codexHome,
            taskWindow: {
                taskId: "task-target-1",
                workerSession: "worker-shared",
                startedAt: "2026-12-08T10:00:00.000Z",
                endedAt: "2026-12-08T10:05:00.000Z"
            }
        });
        const eventIds = report.eventsPage.items.map((item) => item.eventId);
        assert.deepEqual(eventIds, ["evt-untagged-in-window", "evt-own-task"]);
        assert.equal(report.direct.firstMutationAt, "2026-12-08T10:01:00.000Z", "written last, and still the task's first change");
        assert.equal(report.coverage.retainedSince, "2026-12-08T10:01:00.000Z");
        assert.equal(report.inclusive.distinctFilesTouched, 2);
    } finally {
        cleanup();
    }
});

test("queryChangeAttribution supports multi-value workspace/role filters and goalId filtering", () => {
    const { codexHome, cleanup } = writeLedger([
        fileRecord({ eventId: "evt-ws-a", workspaceKey: "Alpha", role: "worker", goalId: "goal-1", path: "a.ts" }),
        fileRecord({ eventId: "evt-ws-b", workspaceKey: "Beta", role: "validator", goalId: "goal-1", path: "b.ts" }),
        fileRecord({ eventId: "evt-ws-c", workspaceKey: "Gamma", role: "worker", goalId: "goal-2", path: "c.ts" })
    ]);
    try {
        const multi = queryChangeAttribution({
            codexHome,
            workspace: ["Alpha", "Beta"],
            role: ["worker", "validator"]
        });
        assert.equal(multi.eventsPage.total, 2);
        assert.equal(multi.inclusive.distinctFilesTouched, 2);

        const byGoal = queryChangeAttribution({
            codexHome,
            goalId: "goal-2"
        });
        assert.equal(byGoal.eventsPage.total, 1);
        assert.equal(byGoal.eventsPage.items[0]?.eventId, "evt-ws-c");
    } finally {
        cleanup();
    }
});
