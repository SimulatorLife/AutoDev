import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { type GoalCommandObservation, recordGoalCommandResult } from "../src/mcp/chatgpt-backend-pool-attribution.ts";
import { chatgptGoalSetInputSchema, createChatgptGoalStore } from "../src/mcp/chatgpt-goals.ts";
import { readBoundCommandResult } from "../src/mcp/command-result-identity.ts";
import type { CommandResult } from "../src/mcp/commands-catalogue.ts";

const scope = { conversationKey: "1234567890abcdef12345678", workspace: "/projects/alpha", role: "orchestrator", session: "session-alpha" };
const executionId = "native-run-a";

function command(settledAt: string, execution: string | undefined): CommandResult {
    return {
        commandId: "test",
        status: "succeeded",
        exitCode: 0,
        durationMs: 10,
        stdout: "passed",
        stderr: "",
        outputTruncated: false,
        cleanupVerified: true,
        settledAt,
        inputFreshness: "unchanged",
        inputRevision: "a".repeat(64),
        inputCoverage: { version: 1, roots: ["."], excluded: [] },
        ...(execution !== undefined && { executionId: execution })
    };
}

test("a goal cannot credit a different execution's successful check, but a later matching result settles once", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-goal-result-identity-"));
    const store = createChatgptGoalStore(root.path);
    store.set(
        scope,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "goal-result-execution-identity-0001",
            title: "Exact native validation",
            description: "Only the admitted native execution can establish validation",
            progressSummary: "Started",
            progressPercent: 10,
            evidence: ["Plan recorded"]
        })
    );
    const goal = store.get(scope).goal!;
    const at = (offset: number) => new Date(Date.parse(goal.createdAt) + offset).toISOString();
    const observation: GoalCommandObservation = {
        scope,
        attempt: { expectedGoalId: goal.id, startedAt: at(1), executionId },
        isGoalWorkspaceRoot: true
    };
    const foreign = recordGoalCommandResult(store, "test", observation, command(at(2), "native-run-b"), false);
    assert.equal(
        store.get(scope).goal!.observedChecks.some((check) => check.outcome === "passed"),
        false
    );
    assert.equal(store.get(scope).goal!.validationProgressChecks.length, 0);
    assert.equal(foreign, null);
    for (const result of [command(at(3), executionId), command(at(3), executionId)]) {
        assert.equal(recordGoalCommandResult(store, "test", observation, result, false)?.executionId, executionId);
    }
    const settled = store.get(scope).goal!;
    assert.deepEqual(
        settled.observedChecks.map(({ executionId: id, outcome }) => [id, outcome]),
        [[executionId, "passed"]]
    );
    assert.equal(settled.validationProgressChecks.length, 1);
});

test("command identity accepts legacy omission and a synchronous result but rejects conflicting explicit metadata", () => {
    const legacy = command("2027-01-01T00:00:00.000Z", undefined);
    const bound = command(legacy.settledAt!, executionId);
    assert.deepEqual(readBoundCommandResult(legacy, "test", executionId), legacy);
    assert.deepEqual(readBoundCommandResult(bound, "test"), bound);
    assert.equal(readBoundCommandResult(bound, "lint", executionId), null);
    assert.equal(readBoundCommandResult(bound, "test", "other-native-execution"), null);
    assert.equal(readBoundCommandResult({ ...bound, executionId: 7 }, "test", executionId), null);
});
