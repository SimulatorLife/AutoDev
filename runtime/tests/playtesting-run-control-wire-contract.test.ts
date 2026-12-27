import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_API_PLAYTESTING_ANALYSIS_RECEIPT_REASONS,
    CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
    type ControlApiPlaytestingActiveRunEntry,
    controlApiPlaytestingActiveRunsOperationOutputSchema,
    controlApiPlaytestingAnalysisDispatchResponseSchema,
    type ControlApiPlaytestingAnalysisReceipt,
    type ControlApiPlaytestingRunCancellationOperationOutput,
    controlApiPlaytestingRunCancellationOperationOutputSchema,
    type ControlApiPlaytestingRunRecord,
    controlApiPlaytestingRunRecordSchema,
    type ControlApiPlaytestingRunRequestLookupOperationOutput,
    controlApiPlaytestingRunRequestLookupOperationOutputSchema,
    type ControlApiPlaytestingRunStartedOperationOutput,
    controlApiPlaytestingRunStartedOperationOutputSchema
} from "@simulatorlife/autodev-core";

import {
    playtestActiveRunsOutputSchema,
    playtestRunCancellationOutputSchema,
    playtestRunRequestLookupOutputSchema,
    playtestRunStartedOutputSchema,
    playtestRunStatusOutputSchema
} from "../src/playtesting/operation-output-schemas.ts";
import {
    type PlaytestActiveRunSummary,
    type PlaytestAnalystDispatchReceipt,
    type PlaytestRunCancellationResult,
    type PlaytestRunRequestLookup,
    type PlaytestRunStartReceipt,
    type PlaytestRunStatus
} from "../src/playtesting/run-control.ts";

/**
Whether the two shapes accept each other, so a Runtime DTO that drifts from
the Core owner it derives from fails the typecheck instead of the wire.
*/
type AreMutuallyAssignable<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false;

const startReceiptParity: AreMutuallyAssignable<PlaytestRunStartReceipt, ControlApiPlaytestingRunStartedOperationOutput> = true;
const requestLookupParity: AreMutuallyAssignable<PlaytestRunRequestLookup, ControlApiPlaytestingRunRequestLookupOperationOutput> = true;
const cancellationParity: AreMutuallyAssignable<PlaytestRunCancellationResult, ControlApiPlaytestingRunCancellationOperationOutput> = true;

// The Runtime keeps its run result open and names a refusal reason, so these
// two are deliberately wider or narrower than the Core owner they derive from.
const runStatusParity: AreMutuallyAssignable<PlaytestRunStatus, ControlApiPlaytestingRunRecord> = false;
const activeRunParity: AreMutuallyAssignable<PlaytestActiveRunSummary, ControlApiPlaytestingActiveRunEntry> = false;
const dispatchReceiptParity: AreMutuallyAssignable<PlaytestAnalystDispatchReceipt, ControlApiPlaytestingAnalysisReceipt> = false;

test("the Runtime run-control DTOs derive from the Core wire contract", () => {
    assert.equal(startReceiptParity, true);
    assert.equal(requestLookupParity, true);
    assert.equal(cancellationParity, true);
    assert.equal(runStatusParity, false);
    assert.equal(activeRunParity, false);
    assert.equal(dispatchReceiptParity, false);
});

test("the Runtime run-control output schemas are the Core wire schemas", () => {
    assert.equal(playtestRunStartedOutputSchema, controlApiPlaytestingRunStartedOperationOutputSchema);
    assert.equal(playtestActiveRunsOutputSchema, controlApiPlaytestingActiveRunsOperationOutputSchema);
    assert.equal(playtestRunRequestLookupOutputSchema, controlApiPlaytestingRunRequestLookupOperationOutputSchema);
    assert.equal(playtestRunCancellationOutputSchema, controlApiPlaytestingRunCancellationOperationOutputSchema);
    assert.equal(playtestRunStatusOutputSchema, controlApiPlaytestingRunRecordSchema);
});

test("a Runtime analyst dispatch receipt is a receipt the Core dispatch schema publishes", () => {
    const receipt: PlaytestAnalystDispatchReceipt = {
        episodeId: "episode-1",
        batchId: "batch-1",
        reason: "packet-unavailable",
        detail: "The session has no prepared packet."
    };
    const dispatch = {
        schema: CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
        operation: "dispatch" as const,
        workspaceId: "fixture/game",
        requested: 1,
        packets: [],
        receipts: [receipt],
        budget: [],
        analysis: null
    };
    assert.equal(controlApiPlaytestingAnalysisDispatchResponseSchema.safeParse(dispatch).success, true);
    for (const reason of CONTROL_API_PLAYTESTING_ANALYSIS_RECEIPT_REASONS) {
        const named = { ...dispatch, receipts: [{ ...receipt, reason }] };
        assert.equal(controlApiPlaytestingAnalysisDispatchResponseSchema.safeParse(named).success, true, reason);
    }
});
