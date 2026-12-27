import assert from "node:assert/strict";
import test from "node:test";

import type { z } from "zod";

import {
    controlApiPlaytestingActiveRunsOperationOutputSchema,
    controlApiPlaytestingAnalysesResponseSchema,
    controlApiPlaytestingAnalysisDispatchResponseSchema,
    controlApiPlaytestingCapabilitiesOperationOutputSchema,
    controlApiPlaytestingRunRecordSchema,
    controlApiPlaytestingRunRequestLookupOperationOutputSchema,
    controlApiPlaytestingRunStartedOperationOutputSchema
} from "../src/control-api/playtesting.ts";
import { CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID, CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID } from "../src/control-api/playtesting-constants.ts";
import {
    isControlApiPlaytestingActiveRunEntry,
    isControlApiPlaytestingAnalysesResponse,
    isControlApiPlaytestingAnalysisDispatchResponse,
    isControlApiPlaytestingRunRecord,
    isControlApiPlaytestingRunRequestLookup,
    isControlApiPlaytestingRunStarted
} from "../src/control-api/playtesting-guards.ts";
import { WORKSPACE_PLAYTESTING_GRANT_SCHEMA } from "../src/workspaces/playtesting-grant-contract.ts";

const SESSION = { assignmentId: "a-0001", episodeId: "episode-1" } as const;

const STARTED = {
    batchId: "batch-1",
    assignmentCount: 1,
    assignmentIds: ["a-0001"],
    sessions: [SESSION],
    createdAt: "2026-10-10T00:00:00.000Z",
    status: "running"
} as const;

const LOOKUP = {
    requestId: "request-1",
    state: "accepted",
    batchId: "batch-1",
    assignmentCount: 1,
    assignmentIds: ["a-0001"],
    sessions: [SESSION],
    createdAt: "2026-10-10T00:00:00.000Z",
    status: "running"
} as const;

const RUN_RECORD = {
    batchId: "batch-1",
    status: "completed",
    cancellationReason: null,
    result: { counts: { completed: 1 } },
    error: null
} as const;

const ACTIVE_RUN = {
    batchId: "batch-1",
    assignmentCount: 1,
    createdAt: "2026-10-10T00:00:00.000Z",
    sessions: [SESSION],
    status: RUN_RECORD
} as const;

const ANALYST_RUN = {
    analysisId: "analysis-1",
    workspaceId: "fixture/game",
    analysisKind: "discovery",
    status: "running",
    createdAt: "2026-10-10T00:00:00.000Z",
    finishedAt: null,
    requestedEpisodeIds: ["episode-1"],
    packets: [{ episodeId: "episode-1", batchId: "batch-1", packetId: "packet-1" }],
    receipts: [],
    budget: [],
    reviews: [],
    error: null
} as const;

const DISPATCH = {
    schema: CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
    operation: "dispatch",
    workspaceId: "fixture/game",
    requested: 1,
    packets: [],
    receipts: [{ episodeId: "episode-1", batchId: null, reason: "packet-unavailable", detail: "No packet is prepared." }],
    budget: [],
    analysis: null
} as const;

const ANALYSES = {
    schema: CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
    workspaceId: "fixture/game",
    runs: [ANALYST_RUN]
} as const;

/**
The schema and the browser-safe guard must read one payload the same way, so a
Console that cannot load a schema library still refuses exactly what the
contract refuses.
*/
function assertParity(payload: unknown, schema: z.ZodType, isGuarded: boolean, isExpected: boolean): void {
    assert.equal(schema.safeParse(payload).success, isExpected, `schema: ${JSON.stringify(payload)}`);
    assert.equal(isGuarded, isExpected, `guard: ${JSON.stringify(payload)}`);
}

test("the Core guards and the Core schemas read one run-control payload the same way", () => {
    const startedWithoutAssignments = { ...STARTED, assignmentIds: [] };
    const startedWithAnotherAssignment = { ...STARTED, sessions: [{ assignmentId: "a-0002", episodeId: "episode-2" }] };
    const lookupWithoutItsBatch = { ...LOOKUP, state: "not-found" };
    const recordWithAnUnknownReason = { ...RUN_RECORD, cancellationReason: "unknown-reason" };
    const recordWithANonJsonResult = { ...RUN_RECORD, result: { counts: { completed: undefined } } };
    const activeRunOfAnotherBatch = { runs: [{ ...ACTIVE_RUN, status: { ...RUN_RECORD, batchId: "other-batch" } }] };
    const dispatchOfAnotherCount = { ...DISPATCH, requested: 2 };
    const analysesOfAnotherWorkspace = { ...ANALYSES, runs: [{ ...ANALYST_RUN, workspaceId: "other/game" }] };

    assertParity(STARTED, controlApiPlaytestingRunStartedOperationOutputSchema, isControlApiPlaytestingRunStarted(STARTED), true);
    assertParity(
        startedWithoutAssignments,
        controlApiPlaytestingRunStartedOperationOutputSchema,
        isControlApiPlaytestingRunStarted(startedWithoutAssignments),
        false
    );
    assertParity(
        startedWithAnotherAssignment,
        controlApiPlaytestingRunStartedOperationOutputSchema,
        isControlApiPlaytestingRunStarted(startedWithAnotherAssignment),
        false
    );

    assertParity(LOOKUP, controlApiPlaytestingRunRequestLookupOperationOutputSchema, isControlApiPlaytestingRunRequestLookup(LOOKUP), true);
    assertParity(
        lookupWithoutItsBatch,
        controlApiPlaytestingRunRequestLookupOperationOutputSchema,
        isControlApiPlaytestingRunRequestLookup(lookupWithoutItsBatch),
        false
    );

    assertParity(RUN_RECORD, controlApiPlaytestingRunRecordSchema, isControlApiPlaytestingRunRecord(RUN_RECORD), true);
    assertParity(recordWithAnUnknownReason, controlApiPlaytestingRunRecordSchema, isControlApiPlaytestingRunRecord(recordWithAnUnknownReason), false);
    assertParity(recordWithANonJsonResult, controlApiPlaytestingRunRecordSchema, isControlApiPlaytestingRunRecord(recordWithANonJsonResult), false);

    assertParity(
        { runs: [ACTIVE_RUN] },
        controlApiPlaytestingActiveRunsOperationOutputSchema,
        isControlApiPlaytestingActiveRunEntry(ACTIVE_RUN),
        true
    );
    assertParity(
        activeRunOfAnotherBatch,
        controlApiPlaytestingActiveRunsOperationOutputSchema,
        isControlApiPlaytestingActiveRunEntry(activeRunOfAnotherBatch.runs[0]),
        false
    );

    assertParity(DISPATCH, controlApiPlaytestingAnalysisDispatchResponseSchema, isControlApiPlaytestingAnalysisDispatchResponse(DISPATCH), true);
    assertParity(
        dispatchOfAnotherCount,
        controlApiPlaytestingAnalysisDispatchResponseSchema,
        isControlApiPlaytestingAnalysisDispatchResponse(dispatchOfAnotherCount),
        false
    );

    assertParity(ANALYSES, controlApiPlaytestingAnalysesResponseSchema, isControlApiPlaytestingAnalysesResponse(ANALYSES), true);
    assertParity(
        analysesOfAnotherWorkspace,
        controlApiPlaytestingAnalysesResponseSchema,
        isControlApiPlaytestingAnalysesResponse(analysesOfAnotherWorkspace),
        false
    );
});

test("the operation outputs keep the cross-field contract the responses carry", () => {
    // The Runtime reads these operation outputs, so a payload the response
    // refuses must be refused here too.
    assert.equal(controlApiPlaytestingRunStartedOperationOutputSchema.safeParse(STARTED).success, true);
    assert.equal(controlApiPlaytestingRunStartedOperationOutputSchema.safeParse({ ...STARTED, assignmentIds: [] }).success, false);
    assert.equal(controlApiPlaytestingRunRequestLookupOperationOutputSchema.safeParse(LOOKUP).success, true);
    assert.equal(controlApiPlaytestingRunRequestLookupOperationOutputSchema.safeParse({ ...LOOKUP, state: "not-found" }).success, false);
    assert.equal(controlApiPlaytestingActiveRunsOperationOutputSchema.safeParse({ runs: [ACTIVE_RUN] }).success, true);
    assert.equal(
        controlApiPlaytestingActiveRunsOperationOutputSchema.safeParse({
            runs: [{ ...ACTIVE_RUN, status: { ...RUN_RECORD, batchId: "other-batch" } }]
        }).success,
        false
    );
});

test("a published grant is in force in the capabilities operation output", () => {
    const grant = {
        schema: WORKSPACE_PLAYTESTING_GRANT_SCHEMA,
        workspaceId: "fixture/game",
        revision: 1,
        grantId: "grant-1",
        limits: {
            episodeCount: 1,
            wallTimeMs: 60_000,
            inputsPerEpisode: 4,
            toolCallsPerEpisode: 100,
            modelCostUsdCentsPerEpisode: 100,
            artifactBytesPerEpisode: 64 * 1024 * 1024,
            launchAttemptsPerEpisode: 1
        },
        inputKinds: ["keyboard"],
        allowRegistryInstall: false,
        allowRunningUrl: true,
        evidenceRetentionDays: 14,
        issueReporting: "off",
        approvedAt: "2026-10-10T00:00:00.000Z",
        approvedBy: "operator-1",
        revokedAt: null,
        revokedBy: null,
        revocationReason: null
    };
    const capabilities = {
        workspaceId: "fixture/game",
        capabilityRevision: "a".repeat(64),
        workspaceCatalog: "valid",
        workspaceEnabled: true,
        operatorActionsAvailable: true,
        grantStore: "available",
        grant,
        readiness: { status: "ready", reasons: [] },
        launchSources: {
            commit: { status: "ready", reasons: [] },
            "working-tree": { status: "ready", reasons: [] },
            url: { status: "ready", reasons: [] }
        },
        runPreflight: "required-at-start"
    };
    assert.equal(controlApiPlaytestingCapabilitiesOperationOutputSchema.safeParse(capabilities).success, true);
    assert.equal(
        controlApiPlaytestingCapabilitiesOperationOutputSchema.safeParse({
            ...capabilities,
            grant: { ...grant, revokedAt: "2026-10-11T00:00:00.000Z", revokedBy: "operator-1", revocationReason: "revoked" }
        }).success,
        false
    );
});
