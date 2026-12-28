import assert from "node:assert/strict";
import { mkdtempDisposableSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { didRecordGoalValidatorSettlements } from "../src/mcp/chatgpt-backend-pool-attribution.ts";
import {
    chatgptGoalSetInputSchema,
    chatgptGoalUpdateToolInputSchema,
    createChatgptGoalStore,
    goalBindingDigests,
    summarizeGoalEvidence
} from "../src/mcp/chatgpt-goals.ts";
import { OpencliRoleTurnRejected } from "../src/providers/opencli-role.ts";
import { OpencliCommandError } from "../src/providers/opencli-turn.ts";
import { AcpConfigRejected, AcpSessionCleanupFailure, AcpStartupRejected, AcpTurnFailure } from "../src/xacpx/acp-errors.ts";
import { ExecutorStartFailure } from "../src/xacpx/executor-supervisor.ts";
import { parseValidatorVerdict, type XacpxTaskRecord, xacpxTaskRecordSchema } from "../src/xacpx/orchestration-contracts.ts";
import { delegatedFailureKind } from "../src/xacpx/task-failure-kind.ts";

/**
A task record shaped the way the orchestration IPC server produces one.
*/
function taskRecord(overrides: Record<string, unknown> = {}): XacpxTaskRecord {
    return xacpxTaskRecordSchema.parse({
        taskId: "validator-1",
        sourceHandle: "coordinator-1",
        sourceKind: "coordinator",
        coordinatorSession: "coordinator-1",
        workerSession: "child-validator-1",
        workspace: "/tmp/workspace",
        cwd: "/tmp/workspace",
        targetAgent: "validator",
        role: "validator",
        task: "verify the change",
        status: "failed",
        summary: "Delegated validator task failed",
        resultText: "",
        createdAt: "2026-12-01T12:00:00.000Z",
        updatedAt: "2026-12-01T12:00:05.000Z",
        eventSeq: 1,
        events: [
            {
                seq: 1,
                at: "2026-12-01T12:00:00.000Z",
                type: "created",
                status: "running",
                summary: "Delegated validator task started"
            }
        ],
        ...overrides
    });
}

test("parseValidatorVerdict parses only the exact final non-empty marker line", () => {
    assert.equal(parseValidatorVerdict("All checks passed.\nAUTODEV_VALIDATOR_VERDICT: passed"), "passed");
    assert.equal(parseValidatorVerdict("Found a regression.\r\nAUTODEV_VALIDATOR_VERDICT: failed\r\n\r\n"), "failed");
    assert.equal(parseValidatorVerdict("AUTODEV_VALIDATOR_VERDICT: inconclusive\n   \n"), "inconclusive");

    // Near-misses, trailing content, whitespace, case drift, and prose must never parse.
    for (const invalid of [
        "",
        "   \n\n",
        "All checks passed.",
        "AUTODEV_VALIDATOR_VERDICT: passed\nOne trailing note.",
        "AUTODEV_VALIDATOR_VERDICT: passed.",
        "AUTODEV_VALIDATOR_VERDICT: passed (all green)",
        "AUTODEV_VALIDATOR_VERDICT: PASSED",
        "autodev_validator_verdict: passed",
        "  AUTODEV_VALIDATOR_VERDICT: passed",
        "AUTODEV_VALIDATOR_VERDICT: passed  ",
        "AUTODEV_VALIDATOR_VERDICT:  passed",
        "AUTODEV_VALIDATOR_VERDICT: unknown",
        "AUTODEV_VALIDATOR_VERDICT: passed\n\n[Incomplete: session interrupted]"
    ]) {
        assert.equal(parseValidatorVerdict(invalid), null, `Expected null for ${JSON.stringify(invalid)}`);
    }
});

test("validator settlement outcomes are recorded through goal evidence", () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-validator-outcomes-"));
    const scope = {
        conversationKey: "1234567890abcdef12345678",
        role: "orchestrator",
        workspace: "/tmp/workspace",
        session: "session-outcomes"
    };
    const goals = createChatgptGoalStore(path.join(directory.path, "goals"));
    goals.set(
        scope,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "validator-settlement-outcomes",
            title: "Verify validator settlement outcomes"
        })
    );
    const goal = goals.get(scope).goal!;
    const startedAt = goal.createdAt;
    const provenance = {
        operationId: "00000000-0000-4000-8000-000000000001",
        operationIndex: 0,
        admittedAt: startedAt,
        conversation: "a".repeat(64),
        goal: { id: goal.id, revision: 1 }
    };
    const partialMarker = "Partial output\nAUTODEV_VALIDATOR_VERDICT: passed";
    const outcomes = [
        taskRecord({ taskId: "v-passed", status: "completed", verdict: "passed" }),
        taskRecord({ taskId: "v-failed", status: "completed", verdict: "failed" }),
        taskRecord({ taskId: "v-inconclusive", status: "completed", verdict: "inconclusive" }),
        taskRecord({ taskId: "v-missing", status: "completed", resultText: "Everything looks good and all tests passed." }),
        taskRecord({ taskId: "v-worker", role: "worker", status: "completed" }),
        taskRecord({ taskId: "v-running", status: "running" }),
        taskRecord({ taskId: "v-startup", failureKind: "startup", resultText: partialMarker }),
        taskRecord({ taskId: "v-cancelled", status: "cancelled", resultText: partialMarker }),
        taskRecord({ taskId: "v-failure-cancelled", failureKind: "cancelled", resultText: partialMarker }),
        taskRecord({ taskId: "v-cancel-requested", cancelRequestedAt: startedAt, resultText: partialMarker }),
        ...(["cleanup", "turn", "generation_lost"] as const).map((failureKind) =>
            taskRecord({ taskId: `v-${failureKind}`, failureKind, resultText: partialMarker })
        ),
        taskRecord({ taskId: "v-unclassified", resultText: partialMarker })
    ].map((task, index) => ({
        ...task,
        createdAt: startedAt,
        updatedAt: new Date(Date.parse(startedAt) + index + 1).toISOString(),
        provenance
    }));

    assert.equal(didRecordGoalValidatorSettlements(goals, scope, goal.id, outcomes), true);
    assert.deepEqual(
        goals.get(scope).goal?.observedChecks.map(({ name, outcome }) => [name, outcome]),
        [
            ["validator:v-passed", "passed"],
            ["validator:v-failed", "failed"],
            ["validator:v-inconclusive", "unknown"],
            ["validator:v-missing", "unknown"],
            ["validator:v-startup", "unavailable"],
            ["validator:v-cancelled", "interrupted"],
            ["validator:v-failure-cancelled", "interrupted"],
            ["validator:v-cancel-requested", "interrupted"],
            ["validator:v-cleanup", "unknown"],
            ["validator:v-turn", "unknown"],
            ["validator:v-generation_lost", "unknown"],
            ["validator:v-unclassified", "unknown"]
        ]
    );
});

test("completed validator verdicts stay unverified and do not replace gateway_command evidence", () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-validator-verdict-goal-"));
    const goals = createChatgptGoalStore(path.join(directory.path, "goals"));
    const scope = {
        conversationKey: "1234567890abcdef12345678",
        role: "orchestrator",
        workspace: "/tmp/workspace",
        session: "session-1"
    };
    goals.set(
        scope,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "validator-verdict-setup",
            title: "Verify validator verdict boundary",
            acceptanceCriteria: ["Tests pass"]
        })
    );
    const goal = goals.get(scope).goal!;
    const startedAt = new Date(Date.parse(goal.createdAt) + 1000).toISOString();
    const observedAt = new Date(Date.parse(goal.createdAt) + 2000).toISOString();
    const provenance = {
        operationId: "00000000-0000-4000-8000-000000000001",
        operationIndex: 0,
        admittedAt: startedAt,
        conversation: "a".repeat(64),
        goal: { id: goal.id, revision: 1 }
    };
    goals.recordObservedCheck(scope, {
        expectedGoalId: goal.id,
        source: "gateway_command",
        name: "test",
        outcome: "failed",
        startedAt,
        observedAt,
        detail: "The gateway observed the test command fail."
    });

    didRecordGoalValidatorSettlements(goals, scope, goal.id, [
        taskRecord({
            taskId: "v-passed",
            status: "completed",
            verdict: "passed",
            resultText: "Looks good.\nAUTODEV_VALIDATOR_VERDICT: passed",
            createdAt: startedAt,
            updatedAt: observedAt,
            provenance
        })
    ]);
    didRecordGoalValidatorSettlements(goals, scope, goal.id, [
        taskRecord({
            taskId: "v-missing",
            status: "completed",
            resultText: "Looks good without marker.",
            createdAt: startedAt,
            updatedAt: observedAt,
            provenance
        })
    ]);
    // Wrong workspace or non-validator must be ignored.
    didRecordGoalValidatorSettlements(goals, scope, goal.id, [
        taskRecord({
            taskId: "v-other-workspace",
            workspace: "/tmp/other",
            status: "completed",
            verdict: "passed",
            createdAt: startedAt,
            updatedAt: observedAt,
            provenance
        })
    ]);

    const updated = goals.get(scope).goal!;
    assert.deepEqual(
        updated.observedChecks.map(({ name, source, outcome }) => ({ name, source, outcome })),
        [
            { name: "test", source: "gateway_command", outcome: "failed" },
            { name: "validator:v-passed", source: "gateway_xacpx_validator", outcome: "passed" },
            { name: "validator:v-missing", source: "gateway_xacpx_validator", outcome: "unknown" }
        ]
    );

    // Even a passed validator check is unverified relative to workspace inputs
    // and cannot waive independent gateway_command checks for goal completion.
    const evidence = summarizeGoalEvidence(updated);
    assert.deepEqual(
        evidence.passed.map(({ name, freshness }) => [name, freshness]),
        [["validator:v-passed", "unverified"]]
    );
    const [passedValidator] = evidence.passed;
    assert.ok(passedValidator);
    assert.deepEqual(
        evidence.outstanding.filter(({ source }) => source === "gateway_command").map(({ name }) => name),
        ["test"]
    );
    const missingValidator = updated.observedChecks.find(({ name }) => name === "validator:v-missing");
    const failedCommand = updated.observedChecks.find(({ source, name }) => source === "gateway_command" && name === "test");
    assert.ok(missingValidator);
    assert.ok(failedCommand);
    const { rawCommand: _rawCommand, ...completionUpdate } = chatgptGoalUpdateToolInputSchema.parse({
        expectedRevision: 1,
        idempotencyKey: "validator-cannot-waive-command",
        status: "completion_requested",
        completionReport: {
            summary: "Attempting completion with validator verdict alone.",
            criteria: [
                {
                    criterion: "Tests pass",
                    status: "met",
                    evidence: "The validator reported a pass.",
                    observations: [passedValidator.id]
                }
            ],
            failures: [
                { observation: missingValidator.id, explanation: "The second validator did not return a structured verdict." },
                { observation: failedCommand.id, explanation: "The independent gateway test command failed." }
            ]
        }
    });
    goals.update(scope, completionUpdate, { hasActiveWork: false, inputRevisions: {} });
    const completed = goals.get(scope).goal!;
    assert.equal(completed.completion?.criteria[0]?.basis, "asserted");
    assert.deepEqual(
        completed.completion?.criteria[0]?.observations.map(({ freshness }) => freshness),
        ["unverified"]
    );
    assert.equal(completed.observedChecks.find(({ source, name }) => source === "gateway_command" && name === "test")?.outcome, "failed");
});

test("an ACP failure names the execution reason that ended the task", () => {
    assert.equal(delegatedFailureKind(new AcpStartupRejected("refused before the task")), "startup");
    assert.equal(delegatedFailureKind(new AcpConfigRejected("model not applied", "model_not_offered")), "startup");
    assert.equal(delegatedFailureKind(new ExecutorStartFailure("executor is not installed")), "startup");
    const cleanupFailure = new AcpSessionCleanupFailure(new Error("cleanup unverified"));
    assert.equal(delegatedFailureKind(cleanupFailure), "cleanup");
    assert.equal(delegatedFailureKind(new AcpTurnFailure("the turn did not finish")), "turn");
    // A failure the Runtime did not classify says nothing about the reason.
    assert.equal(delegatedFailureKind(new Error("unclassified")), null);
    assert.equal(delegatedFailureKind(undefined), null);
});

test("an OpenCLI failure names the execution reason that ended the task", () => {
    // The browser owner refused the turn before admitting it: no browser
    // turn was submitted, so the delegation never started.
    assert.equal(
        delegatedFailureKind(new OpencliRoleTurnRejected("OpenCLI Runtime service credential is missing.", "AUTH_REQUIRED", null)),
        "startup"
    );
    assert.equal(
        delegatedFailureKind(
            new OpencliCommandError("OpenCLI browser service refused the turn.", "COMMAND_EXEC", null, {
                settled: true,
                settlementReason: "rejected_before_start"
            })
        ),
        "startup"
    );
    // A cancellation before admission is a cancellation, not a refusal.
    assert.equal(delegatedFailureKind(new OpencliRoleTurnRejected("OpenCLI turn cancelled before admission.", "CANCELLED", null)), "cancelled");
    // The owner never confirmed the subprocess exited: the outcome is
    // uncertain rather than failed.
    assert.equal(
        delegatedFailureKind(new OpencliCommandError("OpenCLI browser service returned HTTP 502.", "COMMAND_EXEC", null, { settled: false })),
        "cleanup"
    );
    // A turn the owner admitted and that then failed is a turn failure.
    assert.equal(
        delegatedFailureKind(
            new OpencliCommandError("OpenCLI browser service could not execute the turn.", "COMMAND_EXEC", null, {
                settled: true,
                settlementReason: "provider_failed"
            })
        ),
        "turn"
    );
});

test("validator batch retains bounded outcomes and does not rewrite an unchanged snapshot", () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-validator-batch-"));
    const goals = createChatgptGoalStore(path.join(directory.path, "goals"));
    const scope = { conversationKey: "1234567890abcdef12345678", role: "orchestrator", workspace: "/tmp/workspace", session: "session-1" };
    goals.set(
        scope,
        chatgptGoalSetInputSchema.parse({ expectedRevision: 0, idempotencyKey: "validator-batch-retention", title: "Verify retained outcomes" })
    );
    const goal = goals.get(scope).goal!;
    const start = Date.parse(goal.createdAt);
    const tasks = Array.from({ length: 80 }, (_, index) =>
        taskRecord({
            taskId: `validator-batch-${index}`,
            status: index % 2 === 0 ? "cancelled" : "completed",
            ...(index % 2 === 0 ? { failureKind: "cancelled" } : { verdict: "passed" }),
            createdAt: goal.createdAt,
            updatedAt: new Date(start + index + 1).toISOString(),
            provenance: {
                operationId: "00000000-0000-4000-8000-000000000001",
                operationIndex: 0,
                admittedAt: goal.createdAt,
                conversation: "a".repeat(64),
                goal: { id: goal.id, revision: 1 }
            }
        })
    );
    // A direct result can be observed before the retained task list is polled.
    assert.equal(didRecordGoalValidatorSettlements(goals, scope, goal.id, [tasks[0]!]), true);
    const directId = goals.get(scope).goal?.observedChecks[0]?.id;
    assert.ok(directId);
    assert.equal(didRecordGoalValidatorSettlements(goals, scope, goal.id, tasks.toReversed()), true);
    const first = goals.get(scope);
    assert.equal(first.goal?.observedChecks.length, 64);
    assert.equal(first.goal?.observedChecks.filter(({ outcome }) => outcome === "interrupted").length, 40);
    assert.equal(first.goal?.observedChecks.find(({ name }) => name === "validator:validator-batch-0")?.id, directId);
    const goalFile = path.join(directory.path, "goals", `${goalBindingDigests(scope).conversation}.json`);
    const inode = statSync(goalFile).ino;
    assert.equal(didRecordGoalValidatorSettlements(goals, scope, goal.id, [...tasks, tasks[0]!]), false);
    assert.deepEqual(goals.get(scope), first);
    assert.equal(statSync(goalFile).ino, inode, "an unchanged retained snapshot must not replace the durable file");
    const foreign = { ...tasks[0]!, provenance: { ...tasks[0]!.provenance!, goal: { id: "00000000-0000-4000-8000-000000000002", revision: 1 } } };
    assert.equal(
        didRecordGoalValidatorSettlements(goals, scope, goal.id, [
            foreign,
            { ...tasks[2]!, taskId: "foreign-workspace", workspace: "/tmp/other" },
            { ...tasks[2]!, taskId: "malformed-date", updatedAt: "invalid" },
            { ...tasks[2]!, taskId: "before-start", updatedAt: new Date(start - 1).toISOString() },
            { ...tasks[2]!, taskId: "nonterminal", status: "running", failureKind: undefined },
            { ...tasks[2]!, taskId: "unavailable-allocation", allocationUnavailable: true }
        ]),
        false
    );
    assert.deepEqual(goals.get(scope), first);
    assert.equal(statSync(goalFile).ino, inode);
});
