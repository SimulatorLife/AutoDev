import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CHANGE_ATTRIBUTION_EVENT_SCHEMA, type ChangeAttributionLedgerRecord, type FileMutationAttributionRecord } from "@simulatorlife/autodev-core";

import { reconcileGoalMutationReceipts } from "../src/mcp/chatgpt-goal-progress.ts";
import { chatgptGoalSetInputSchema, createChatgptGoalStore } from "../src/mcp/chatgpt-goals.ts";
import { appendChangeAttributionRecord } from "../src/telemetry/change-attribution-ledger.ts";

test("durable goal mutation and commit receipts reconcile before the no-progress limit, once across restart", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-progress-receipts-"));
    const directory = path.join(root.path, "goals");
    const scope = {
        conversationKey: "1234567890abcdef12345678",
        role: "orchestrator",
        workspace: root.path,
        session: "session-progress"
    };
    const store = createChatgptGoalStore(directory);
    const { revision, goalId } = store.set(
        scope,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "set-goal-receipt-test",
            title: "Verify goal progress",
            description: "Reconcile actual receipts",
            budget: { maxContinuations: 10, maxWallTimeMinutes: 60, maxNoProgressContinuations: 2 }
        })
    );
    assert.ok(goalId);
    const goal = store.get(scope).goal!;
    const timestamp = goal.createdAt;
    const record: FileMutationAttributionRecord = {
        schema: CHANGE_ATTRIBUTION_EVENT_SCHEMA,
        eventId: "fm:delayed-child-write",
        timestamp,
        workspaceKey: "project",
        worktreeId: "a".repeat(16),
        repositoryRootDigest: "b".repeat(16),
        sessionId: "child-worker-progress",
        taskId: "task-progress",
        parentSessionId: null,
        goalId,
        goalProgressReceipt: true,
        role: "worker",
        provider: null,
        model: null,
        requestId: "request-1",
        clientSurface: "local",
        kind: "file_mutation",
        source: "mcp_filesystem",
        tool: "write_file",
        operation: "modified",
        path: "source.ts",
        previousPath: null,
        linesAdded: 1,
        linesRemoved: 0,
        lineStatus: "measured"
    };
    const append = (entry: ChangeAttributionLedgerRecord) => appendChangeAttributionRecord(entry, { codexHome: root.path });
    const dispatch = (current: ReturnType<typeof createChatgptGoalStore>) => {
        const result = current.beginContinuationDispatch(scope, {
            expectedRevision: revision,
            mode: "user_confirmed",
            transportState: "user_confirmed_only"
        });
        assert.ok(result.dispatched);
        const claim = current.settleContinuationDispatch(scope, { dispatchId: result.dispatchId, outcome: "claimed" });
        assert.ok(claim.settlementToken);
        current.settleContinuationDispatch(scope, {
            dispatchId: result.dispatchId,
            outcome: "acknowledged",
            settlementToken: claim.settlementToken
        });
    };
    dispatch(store);
    dispatch(store);
    assert.equal(store.get(scope).goal?.observedUsage.consecutiveNoProgress, 1);

    // A child settles after writing its durable receipt, but the goal-store
    // credit is interrupted. Do not infer credit from its terminal status.
    assert.equal(append(record), "written");
    assert.equal(append(record), "duplicate");
    assert.equal(append({ ...record, eventId: "fm:unrelated", goalId: "other-goal" }), "written");
    const { goalProgressReceipt: _marker, ...historical } = record;
    assert.equal(append({ ...historical, eventId: "fm:historical-unknown-credit" }), "written");
    assert.equal(append({ ...record, eventId: "fm:unverified", linesAdded: null, linesRemoved: null, lineStatus: "unavailable" }), "written");
    assert.equal(append({ ...record, eventId: "fm:before-goal", timestamp: "2000-01-01T00:00:00.000Z" }), "written");
    const { kind: _kind, source: _source, operation: _operation, path: _path, previousPath: _previous, lineStatus: _lineStatus, ...context } = record;
    assert.equal(
        append({
            ...context,
            eventId: "commit:delayed-child-commit",
            kind: "git_commit",
            source: "mcp_commands",
            tool: "git_commit",
            commitSha: "c".repeat(40),
            parentSha: "d".repeat(40),
            isAmend: false,
            filesChanged: 1,
            filesAdded: 0,
            filesModified: 1,
            filesDeleted: 0,
            filesRenamed: 0,
            partial: false,
            files: [{ path: "source.ts", previousPath: null, status: "modified", linesAdded: 1, linesRemoved: 0, lineStatus: "measured" }],
            commitActorRole: "worker",
            commitActorProvider: null,
            attribution: "commit_identity"
        }),
        "written"
    );
    assert.deepEqual(store.get(scope).goal?.workspaceProgressOperations, []);

    const restarted = createChatgptGoalStore(directory);
    reconcileGoalMutationReceipts(restarted, scope, goalId, root.path);
    assert.equal(restarted.get(scope).goal?.workspaceProgressOperations.length, 2);
    reconcileGoalMutationReceipts(createChatgptGoalStore(directory), scope, goalId, root.path);
    assert.equal(restarted.get(scope).goal?.workspaceProgressOperations.length, 2);
    dispatch(restarted);
    assert.equal(restarted.get(scope).goal?.observedUsage.consecutiveNoProgress, 0);
    assert.equal(restarted.get(scope).goal?.observedUsage.lastDispatchProgress, 2);
    dispatch(restarted);
    reconcileGoalMutationReceipts(restarted, scope, goalId, root.path);
    const exhausted = restarted.beginContinuationDispatch(scope, {
        expectedRevision: revision,
        mode: "user_confirmed",
        transportState: "user_confirmed_only"
    });
    assert.partialDeepStrictEqual(exhausted, { dispatched: false, stopped: true, stopReason: { code: "budget_no_progress_exhausted" } });
});
