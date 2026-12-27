import assert from "node:assert/strict";
import test from "node:test";

import type { z } from "zod";

import {
    controlApiPlaytestingActiveRunsResponseSchema,
    controlApiPlaytestingAnalysesResponseSchema,
    controlApiPlaytestingAnalysisDispatchResponseSchema,
    controlApiPlaytestingCapabilitiesPreflightSchema,
    controlApiPlaytestingCapabilitiesResponseSchema,
    controlApiPlaytestingEpisodeDetailResponseSchema,
    controlApiPlaytestingEpisodeFindingCountsResponseSchema,
    controlApiPlaytestingHumanConsentResponseSchema,
    controlApiPlaytestingHumanImportResponseSchema,
    controlApiPlaytestingHumanQuarantinesResponseSchema,
    controlApiPlaytestingHumanStudyRegistrationResponseSchema,
    type ControlApiPlaytestingHumanValidationResponse,
    controlApiPlaytestingHumanValidationResponseSchema,
    controlApiPlaytestingHumanWithdrawalResponseSchema,
    type ControlApiPlaytestingPageResponse,
    controlApiPlaytestingPageResponseSchema,
    controlApiPlaytestingReadinessResponseSchema,
    controlApiPlaytestingReviewsResponseSchema,
    controlApiPlaytestingRunCancellationResponseSchema,
    controlApiPlaytestingRunRequestLookupResponseSchema,
    controlApiPlaytestingRunStartedResponseSchema,
    controlApiPlaytestingRunStatusResponseSchema,
    controlApiPlaytestingWindowReadOutputSchema,
    type PlaytestingReadWindowOutput
} from "../src/control-api/playtesting.ts";
import {
    CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_DETAIL_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_HUMAN_CONSENT_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_HUMAN_IMPORT_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_HUMAN_QUARANTINES_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_HUMAN_STUDY_REGISTRATION_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_HUMAN_VALIDATION_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_HUMAN_WITHDRAWAL_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_READINESS_SCHEMA,
    CONTROL_API_PLAYTESTING_REVIEWS_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_RUN_CANCELLATION_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_RUN_REQUEST_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_RUN_STARTED_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_RUN_STATUS_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_RUNS_SCHEMA_ID
} from "../src/control-api/playtesting-constants.ts";
import { playtestEpisodeSchema } from "../src/playtesting/episode-schema.ts";
import { PLAYTEST_PLAYER_DEBRIEF_SCHEMA } from "../src/playtesting/player-debrief.ts";
import { PLAYTESTS_BATCH_SCHEMA, PLAYTESTS_EPISODE_SCHEMA } from "../src/playtesting/types.ts";
import { WORKSPACE_PLAYTESTING_GRANT_SCHEMA } from "../src/workspaces/playtesting-grant-contract.ts";

const PLAYER = { agentRole: "playtester", skillVersion: "a".repeat(64), toolSurfaceVersion: "b".repeat(64) } as const;

test("playtesting preflight contracts validate readiness and visual mode capabilities", () => {
    assert.equal(
        controlApiPlaytestingReadinessResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_READINESS_SCHEMA,
            workspaceId: "owner/repo",
            status: "ready"
        }).success,
        true
    );
    assert.equal(
        controlApiPlaytestingReadinessResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_READINESS_SCHEMA,
            workspaceId: "owner/repo",
            status: "starting"
        }).success,
        false
    );
    assert.equal(
        controlApiPlaytestingCapabilitiesPreflightSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID,
            workspaceId: "owner/repo",
            grantStore: "available",
            readiness: { status: "check-required", reasons: [] },
            launchSources: {}
        }).success,
        true
    );
});

test("playtesting run control contracts validate launch, lookup, status, active runs, and cancellation", () => {
    assert.equal(
        controlApiPlaytestingRunStartedResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_RUN_STARTED_SCHEMA_ID,
            workspaceId: "owner/game",
            batchId: "batch-1",
            assignmentCount: 1,
            assignmentIds: ["a-1"],
            sessions: [{ assignmentId: "a-1", episodeId: "ep-1" }],
            createdAt: "2026-10-16T12:00:00.000Z",
            status: "running"
        }).success,
        true
    );
    assert.equal(
        controlApiPlaytestingRunStartedResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_RUN_STARTED_SCHEMA_ID,
            workspaceId: "owner/game",
            batchId: "batch-1",
            assignmentCount: 2,
            assignmentIds: ["a-1", "a-2"],
            sessions: [{ assignmentId: "a-1", episodeId: "ep-1" }],
            createdAt: "2026-10-16T12:00:00.000Z",
            status: "running"
        }).success,
        false
    );

    assert.equal(
        controlApiPlaytestingRunRequestLookupResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_RUN_REQUEST_SCHEMA_ID,
            workspaceId: "owner/game",
            requestId: "req-1",
            state: "not-found",
            batchId: null,
            assignmentCount: null,
            assignmentIds: [],
            sessions: [],
            createdAt: null,
            status: null
        }).success,
        true
    );
    assert.equal(
        controlApiPlaytestingRunRequestLookupResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_RUN_REQUEST_SCHEMA_ID,
            workspaceId: "owner/game",
            requestId: "req-1",
            state: "accepted",
            batchId: "batch-1",
            assignmentCount: 1,
            assignmentIds: ["a-1"],
            sessions: [{ assignmentId: "a-1", episodeId: "ep-1" }],
            createdAt: "2026-10-16T12:00:00.000Z",
            status: "completed"
        }).success,
        true
    );

    assert.equal(
        controlApiPlaytestingActiveRunsResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_RUNS_SCHEMA_ID,
            workspaceId: "owner/game",
            runs: [
                {
                    batchId: "batch-1",
                    assignmentCount: 1,
                    createdAt: "2026-10-16T12:00:00.000Z",
                    sessions: [{ assignmentId: "a-1", episodeId: "ep-1" }],
                    status: {
                        batchId: "batch-1",
                        status: "running",
                        cancellationReason: null,
                        result: null,
                        error: null
                    }
                }
            ]
        }).success,
        true
    );

    assert.equal(
        controlApiPlaytestingRunStatusResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_RUN_STATUS_SCHEMA_ID,
            workspaceId: "owner/game",
            run: {
                batchId: "batch-1",
                status: "running",
                cancellationReason: null,
                result: null,
                error: null
            }
        }).success,
        true
    );

    assert.equal(
        controlApiPlaytestingRunCancellationResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_RUN_CANCELLATION_SCHEMA_ID,
            workspaceId: "owner/game",
            batchId: "batch-1",
            cancellationRequested: true
        }).success,
        true
    );
});

test("playtesting capabilities, analysis, review, page, episode detail, and human-study contracts enforce invariants", () => {
    const unavailable = {
        status: "unavailable",
        reasons: [{ code: "driver-unavailable", label: "Driver unavailable", message: "No driver running.", severity: "unavailable" }]
    };
    const ready = { status: "ready", reasons: [] };
    const grant = {
        schema: WORKSPACE_PLAYTESTING_GRANT_SCHEMA,
        workspaceId: "owner/game",
        revision: 1,
        grantId: "grant-1",
        limits: {
            episodeCount: 1,
            wallTimeMs: 60_000,
            inputsPerEpisode: 10,
            toolCallsPerEpisode: 10,
            modelCostUsdCentsPerEpisode: 10,
            artifactBytesPerEpisode: 1024,
            launchAttemptsPerEpisode: 1
        },
        inputKinds: ["keyboard"],
        allowRegistryInstall: false,
        allowRunningUrl: true,
        evidenceRetentionDays: 14,
        issueReporting: "off",
        approvedAt: "2026-10-16T12:00:00.000Z",
        approvedBy: "operator-1",
        revokedAt: null,
        revokedBy: null,
        revocationReason: null
    };
    const capabilities = {
        schema: CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID,
        workspaceId: "owner/game",
        capabilityRevision: "a".repeat(64),
        workspaceCatalog: "valid",
        workspaceEnabled: true,
        operatorActionsAvailable: true,
        grantStore: "available",
        grant,
        readiness: ready,
        launchSources: { commit: unavailable, "working-tree": unavailable, url: ready },
        runPreflight: "required-at-start"
    };
    const isCapabilities = (value: unknown) => controlApiPlaytestingCapabilitiesResponseSchema.safeParse(value).success;
    assert.equal(isCapabilities(capabilities), true);
    assert.equal(isCapabilities({ ...capabilities, grantStore: "unavailable", grant: null }), true);
    for (const invalid of [
        { ...capabilities, grantStore: "unavailable" },
        { ...capabilities, grant: { ...grant, workspaceId: "owner/other" } },
        {
            ...capabilities,
            grant: { ...grant, revokedAt: "2026-10-16T13:00:00.000Z", revokedBy: "operator-1", revocationReason: "Withdrawn." }
        },
        { ...capabilities, launchSources: { url: ready } }
    ]) {
        assert.equal(isCapabilities(invalid), false, JSON.stringify(invalid));
    }

    assert.equal(
        controlApiPlaytestingAnalysisDispatchResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
            operation: "dispatch",
            workspaceId: "owner/game",
            requested: 1,
            packets: [{ episodeId: "ep-1", batchId: "b-1", packetId: "p-1" }],
            receipts: [],
            budget: [],
            analysis: {
                analysisId: "analysis-1",
                workspaceId: "owner/game",
                analysisKind: "discovery",
                status: "running",
                createdAt: "2026-10-16T12:00:00.000Z",
                finishedAt: null,
                requestedEpisodeIds: ["ep-1"],
                packets: [{ episodeId: "ep-1", batchId: "b-1", packetId: "p-1" }],
                receipts: [],
                budget: [],
                reviews: [],
                error: null
            }
        }).success,
        true
    );

    assert.equal(
        controlApiPlaytestingAnalysesResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
            workspaceId: "owner/game",
            runs: []
        }).success,
        true
    );

    assert.equal(
        controlApiPlaytestingReviewsResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_REVIEWS_SCHEMA_ID,
            workspaceId: "owner/game",
            total: 0,
            rows: [],
            nextCursor: null
        }).success,
        true
    );

    const reviewWithEvidence = (evidenceReferences: readonly unknown[]) =>
        controlApiPlaytestingReviewsResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_REVIEWS_SCHEMA_ID,
            workspaceId: "owner/game",
            total: 1,
            rows: [
                {
                    reviewId: "review-1",
                    episodeIds: ["episode-1"],
                    workspaceId: "owner/game",
                    kind: "discovery",
                    status: "complete",
                    createdAt: "2026-12-09T00:00:00.000Z",
                    observationCount: 0,
                    interpretationCount: 0,
                    episodeCounts: [{ episodeId: "episode-1", observationCount: 0, interpretationCount: 0 }],
                    headline: "",
                    summary: "",
                    hypotheses: [],
                    evidenceRefs: evidenceReferences
                }
            ],
            nextCursor: null
        }).success;
    assert.equal(reviewWithEvidence([{ kind: "episode", id: "episode-1", step: 2 }]), true);
    // Review evidence references are validated by the same locator schema the Core evidence validators use.
    assert.equal(reviewWithEvidence([{ kind: "not-a-kind", id: "episode-1" }]), false);
    assert.equal(reviewWithEvidence([{ kind: "episode", id: "" }]), false);
    assert.equal(reviewWithEvidence([{ kind: "event", id: "event-1", step: -1 }]), false);

    assert.equal(
        controlApiPlaytestingHumanValidationResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_HUMAN_VALIDATION_SCHEMA_ID,
            workspaceId: "owner/game",
            studyId: "study-1",
            buildSha: "a".repeat(40),
            preference: null,
            summary: {
                revision: 1,
                instrument: "miniPXI",
                measurementVersion: "v2",
                suppressionState: "suppressed",
                retainedParticipants: null,
                items: [
                    {
                        itemId: "ENJ",
                        suppressionState: "suppressed",
                        mean: null,
                        respondentCount: null,
                        missingCount: null,
                        categoryCounts: null,
                        unit: "native",
                        participantId: "must-reject"
                    }
                ],
                constructs: [],
                pairedDifferences: []
            }
        }).success,
        false
    );

    assert.equal(
        controlApiPlaytestingHumanImportResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_HUMAN_IMPORT_SCHEMA_ID,
            workspaceId: "owner/game",
            studyId: "study-1",
            revision: 1,
            acceptedCount: 1,
            unchangedCount: 0,
            rejectedCount: 0,
            rejectedByReason: {},
            quarantinedCount: 0,
            retainedParticipants: 1
        }).success,
        true
    );

    assert.equal(
        controlApiPlaytestingHumanConsentResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_HUMAN_CONSENT_SCHEMA_ID,
            workspaceId: "owner/game",
            studyId: "study-1",
            recorded: true
        }).success,
        true
    );

    assert.equal(
        controlApiPlaytestingHumanWithdrawalResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_HUMAN_WITHDRAWAL_SCHEMA_ID,
            workspaceId: "owner/game",
            studyId: "study-1",
            revision: 2,
            retainedParticipants: 0
        }).success,
        true
    );

    assert.equal(
        controlApiPlaytestingHumanQuarantinesResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_HUMAN_QUARANTINES_SCHEMA_ID,
            workspaceId: "owner/game",
            studyId: "study-1",
            quarantines: [],
            preferenceQuarantines: []
        }).success,
        true
    );

    assert.equal(
        controlApiPlaytestingHumanStudyRegistrationResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_HUMAN_STUDY_REGISTRATION_SCHEMA_ID,
            workspaceId: "owner/game",
            studyId: "study-1",
            approved: true,
            idempotent: false
        }).success,
        true
    );

    assert.equal(
        controlApiPlaytestingPageResponseSchema("findings").safeParse({
            schema: CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID,
            workspaceId: "owner/game",
            resource: "findings",
            readOnly: true,
            page: { rows: [], total: 0, nextCursor: null }
        }).success,
        true
    );

    const episodeRecord = {
        schema: PLAYTESTS_EPISODE_SCHEMA,
        episodeId: "ep-1",
        revision: 1,
        batchId: "batch-1",
        assignmentId: "assignment-1",
        executionProvenance: {
            mode: "autonomous-visual",
            source: {
                kind: "URL-only",
                repository: null,
                revision: null,
                revisionConfidence: "not-applicable",
                checkoutState: "not-applicable",
                artifactFingerprint: null,
                runtimeTarget: "browser-1"
            },
            observationSource: "browser-ui",
            actionSource: "browser-input",
            provenanceRevision: 2
        },
        launchSource: { kind: "url", origin: "http://localhost:5173" },
        grant: { grantId: "grant-1", revision: 1 },
        persona: "first-time-player",
        launchReceipt: null,
        playerDebrief: {
            schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
            status: "unavailable",
            reason: "player-report-not-authored"
        },
        identity: {
            workspaceId: "owner/game",
            repository: null,
            buildSha: null,
            gameBuild: null,
            player: PLAYER,
            modelId: null,
            modelRevision: null,
            observationSchemaHash: "c".repeat(64),
            actionSchemaHash: "d".repeat(64),
            eventSchemaHash: "e".repeat(64),
            runtimeVersion: "runtime-1",
            environmentHash: "f".repeat(64),
            runtimePlatform: "fixture"
        },
        status: "completed",
        termination: { reason: "unknown", step: null },
        outcome: "unknown",
        completionCounts: {
            assigned: 1,
            started: 1,
            completed: 1,
            crashed: 0,
            infrastructureFailed: 0,
            cancelled: 0,
            budgetTruncated: 0,
            reviewed: 0,
            eligible: 0
        },
        replayStatus: "unavailable",
        trace: null,
        toolTimeline: null,
        launchLogs: [],
        pageSignals: null,
        toolCounts: null,
        reproduction: null,
        frames: [],
        stepCount: 0,
        findingIds: [],
        assignedAt: "2025-01-01T00:00:00.000Z",
        startedAt: "2025-01-01T00:00:01.000Z",
        completedAt: "2025-01-01T00:00:02.000Z",
        simulationWallMs: null,
        logicalTicks: null,
        nativeDurationMs: null,
        completeness: "unknown",
        missingReasons: ["unobserved"]
    };
    const parsedEpisode = playtestEpisodeSchema.safeParse(episodeRecord);
    assert.equal(parsedEpisode.success, true, parsedEpisode.success ? undefined : JSON.stringify(parsedEpisode.error.issues));
    if (parsedEpisode.success) {
        assert.equal((parsedEpisode.data.executionProvenance as unknown as Record<string, unknown>).provenanceRevision, 2);
        assert.equal((parsedEpisode.data.executionProvenance.source as unknown as Record<string, unknown>).runtimeTarget, "browser-1");
        assert.equal((parsedEpisode.data.identity as unknown as Record<string, unknown>).runtimePlatform, "fixture");
    }
    assert.equal(
        playtestEpisodeSchema.safeParse({
            ...episodeRecord,
            executionProvenance: {
                ...episodeRecord.executionProvenance,
                observationSource: "recorded-trace"
            }
        }).success,
        false
    );

    const launch = {
        source: { kind: "url", origin: "http://localhost:5173" },
        grant: { grantId: "grant-1", revision: 1 },
        persona: "first-time-player",
        areasOfFocus: null
    };
    const isDetail = (value: unknown) =>
        controlApiPlaytestingEpisodeDetailResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_DETAIL_SCHEMA_ID,
            workspaceId: "owner/game",
            resource: "episode",
            readOnly: true,
            record: episodeRecord,
            latestDiscoveryReview: null,
            launch: value
        }).success;
    assert.equal(isDetail(launch), true);
    assert.equal(isDetail({ ...launch, persona: "exploratory-stress-tester" }), false);
    assert.equal(isDetail({ ...launch, grant: { grantId: "grant-1", revision: 2 } }), false);
    assert.equal(isDetail({ ...launch, source: { kind: "url", origin: "http://localhost:5174" } }), false);
});

type AreMutuallyAssignable<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false;

const HUMAN_VALIDATION_PARITY: AreMutuallyAssignable<
    ControlApiPlaytestingHumanValidationResponse,
    z.infer<typeof controlApiPlaytestingHumanValidationResponseSchema>
> = true;

const WINDOW_READ_PARITY: AreMutuallyAssignable<PlaytestingReadWindowOutput, z.infer<typeof controlApiPlaytestingWindowReadOutputSchema>> = true;

test("ControlApiPlaytestingHumanValidationResponse and PlaytestingReadWindowOutput match their canonical schemas", () => {
    assert.equal(HUMAN_VALIDATION_PARITY, true);
    assert.equal(WINDOW_READ_PARITY, true);

    const sha = "a".repeat(64);
    assert.equal(
        controlApiPlaytestingWindowReadOutputSchema.safeParse({
            artifactId: "trace-1",
            sourceSha256: sha,
            contentSha256: sha,
            bytes: 3,
            fromStep: 0,
            toStep: 1,
            lineCount: 1,
            bytesBase64: "e30K"
        }).success,
        true
    );
    assert.equal(
        controlApiPlaytestingWindowReadOutputSchema.safeParse({
            artifactId: "trace-1",
            sourceSha256: sha,
            contentSha256: sha,
            bytes: 2,
            fromStep: 0,
            toStep: 1,
            lineCount: 1,
            bytesBase64: "AB=="
        }).success,
        false
    );
});

const PAGE_RESPONSE_PARITY: AreMutuallyAssignable<
    ControlApiPlaytestingPageResponse,
    z.infer<ReturnType<typeof controlApiPlaytestingPageResponseSchema>>
> = true;

const PAGE_RESPONSE_RESOURCE_PARITY: AreMutuallyAssignable<
    ControlApiPlaytestingPageResponse<"batches">,
    z.infer<ReturnType<typeof controlApiPlaytestingPageResponseSchema<"batches">>>
> = true;

const batchRow = {
    schema: PLAYTESTS_BATCH_SCHEMA,
    workspaceId: "owner/game",
    batchId: "batch-1",
    revision: 1,
    counts: { assigned: 1 }
};

test("the Playtesting page response type is read out of its canonical schema", () => {
    assert.equal(PAGE_RESPONSE_PARITY, true);
    assert.equal(PAGE_RESPONSE_RESOURCE_PARITY, true);

    const page = (resource: string, rows: readonly unknown[]) => ({
        schema: CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID,
        workspaceId: "owner/game",
        resource,
        readOnly: true,
        page: { rows, total: rows.length, nextCursor: null }
    });

    // The schema owns the shape, so a page that declares another resource
    // than the one it is validated against is refused.
    assert.equal(controlApiPlaytestingPageResponseSchema("batches").safeParse(page("episodes", [])).success, false);
    assert.equal(controlApiPlaytestingPageResponseSchema("batches").safeParse(page("batches", [batchRow])).success, true);
    // A row that belongs to another workspace is refused as well.
    assert.equal(
        controlApiPlaytestingPageResponseSchema("batches").safeParse(page("batches", [{ ...batchRow, workspaceId: "owner/other" }])).success,
        false
    );
});

test("a per-session finding count names each session once, with a whole non-negative count", () => {
    const counts = {
        schema: CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_SCHEMA_ID,
        workspaceId: "fixture/game",
        counts: [
            { episodeId: "episode-1", findingCount: 1 },
            { episodeId: "episode-2", findingCount: 0 }
        ]
    };
    assert.deepEqual(controlApiPlaytestingEpisodeFindingCountsResponseSchema.parse(counts), counts);
    const refused = [
        { ...counts, counts: [...counts.counts, { episodeId: "episode-1", findingCount: 2 }] },
        { ...counts, counts: [{ episodeId: "episode-1", findingCount: -1 }] },
        { ...counts, counts: [{ episodeId: "episode-1", findingCount: 0.5 }] },
        { ...counts, counts: [{ episodeId: " ", findingCount: 0 }] },
        { ...counts, workspaceId: "fixture" },
        { ...counts, schema: "autodev-control-playtesting-reviews-v2" }
    ];
    for (const response of refused) assert.equal(controlApiPlaytestingEpisodeFindingCountsResponseSchema.safeParse(response).success, false);
});
