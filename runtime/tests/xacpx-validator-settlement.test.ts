import assert from "node:assert/strict";
import test from "node:test";

import { validatorSettlementOutcome } from "../src/mcp/chatgpt-backend-pool-attribution.ts";
import { OpencliRoleTurnRejected } from "../src/providers/opencli-role.ts";
import { OpencliCommandError } from "../src/providers/opencli-turn.ts";
import { AcpConfigRejected, AcpSessionCleanupFailure, AcpStartupRejected, AcpTurnFailure } from "../src/xacpx/acp-errors.ts";
import { ExecutorStartFailure } from "../src/xacpx/executor-supervisor.ts";
import { type XacpxTaskRecord, xacpxTaskRecordSchema } from "../src/xacpx/orchestration-contracts.ts";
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

test("a validator settlement records the execution outcome, never a verdict", () => {
    // A validator reports; it never fails its task to express a verdict. A
    // completed task carried the verdict, so there is nothing to record.
    assert.equal(validatorSettlementOutcome(taskRecord({ status: "completed" })), null);
    // A delegation that never started performed no validation at all.
    assert.equal(validatorSettlementOutcome(taskRecord({ failureKind: "startup" })), "unavailable");
    // A cancellation interrupted the delegation before it could report.
    assert.equal(validatorSettlementOutcome(taskRecord({ status: "cancelled" })), "interrupted");
    assert.equal(validatorSettlementOutcome(taskRecord({ failureKind: "cancelled" })), "interrupted");
    assert.equal(validatorSettlementOutcome(taskRecord({ cancelRequestedAt: "2026-12-01T12:00:02.000Z" })), "interrupted");
    // Every other failure left the outcome uncertain: the work started, or
    // its cleanup or ownership was lost, so the verdict is unknown.
    for (const failureKind of ["cleanup", "turn", "generation_lost"] as const) {
        assert.equal(validatorSettlementOutcome(taskRecord({ failureKind })), "unknown");
    }
    // A record that predates the failure kind cannot say more than that.
    assert.equal(validatorSettlementOutcome(taskRecord()), "unknown");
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
