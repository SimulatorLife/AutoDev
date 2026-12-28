import assert from "node:assert/strict";
import test from "node:test";

import type { z } from "zod";

import {
    controlApiPlaytestingActiveRunsResponseSchema,
    controlApiPlaytestingAnalysesOperationOutputSchema,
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
    controlApiPlaytestingRunCancellationOperationOutputSchema,
    controlApiPlaytestingRunCancellationResponseSchema,
    controlApiPlaytestingRunRequestLookupResponseSchema,
    controlApiPlaytestingRunStartedResponseSchema,
    controlApiPlaytestingRunStatusResponseSchema,
    controlApiPlaytestingWindowReadOutputSchema,
    type PlaytestingReadWindowOutput
} from "../src/control-api/playtesting.ts";
import {
    CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_ANALYSIS_RECEIPT_REASONS,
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
import { PLAYTESTS_BENCHMARK_SCHEMA, PLAYTESTS_COMPARISON_SCHEMA, PLAYTESTS_EXPERIMENT_SCHEMA } from "../src/playtesting/comparison.ts";
import { playtestEpisodeSchema } from "../src/playtesting/episode-schema.ts";
import { PLAYTESTS_FINDING_IDENTITY_SCHEMA } from "../src/playtesting/finding-identity.ts";
import { PLAYTEST_PLAYER_DEBRIEF_SCHEMA } from "../src/playtesting/player-debrief.ts";
import {
    PLAYTESTS_ANALYST_ROLE,
    PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
    PLAYTESTS_BATCH_SCHEMA,
    PLAYTESTS_EPISODE_SCHEMA,
    PLAYTESTS_HUMAN_STUDY_SCHEMA
} from "../src/playtesting/types.ts";
import { WORKSPACE_PLAYTESTING_GRANT_SCHEMA } from "../src/workspaces/playtesting-grant-contract.ts";

const PLAYER = { agentRole: "playtester", skillVersion: "a".repeat(64), toolSurfaceVersion: "b".repeat(64) } as const;

const PAGE_WORKSPACE = "owner/game";
const PAGE_PLAYER = { agentRole: "playtester", skillVersion: "1".repeat(64), toolSurfaceVersion: "2".repeat(64) } as const;
const PAGE_LIMITS = {
    episodeCount: 2,
    wallTimeMs: 60_000,
    inputsPerEpisode: 50,
    toolCallsPerEpisode: 100,
    modelCostUsdCentsPerEpisode: 100,
    artifactBytesPerEpisode: 1024,
    launchAttemptsPerEpisode: 1
};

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

/**
A batch artifact as the page publishes it: the whole artifact, with the fields
the batch contract guarantees.
*/
const PAGE_BATCH = {
    schema: PLAYTESTS_BATCH_SCHEMA,
    executionMode: "autonomous-visual",
    batchId: "batch-1",
    revision: 1,
    workspaceId: PAGE_WORKSPACE,
    measurementVersion: "playtesting-measurement-v2",
    buildSha: null,
    assignmentInventory: {
        status: "frozen-visual",
        manifest: {
            schema: PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
            mode: "autonomous-visual",
            batchId: "batch-1",
            workspaceId: PAGE_WORKSPACE,
            launchSource: { kind: "commit" },
            grant: null,
            persona: "first-time-player",
            player: PAGE_PLAYER,
            areasOfFocus: null,
            limits: PAGE_LIMITS,
            createdAt: "2026-10-16T12:00:00.000Z",
            assignments: [{ assignmentId: "assignment-1", ordinal: 0, maxSteps: 40 }],
            contentHash: "a".repeat(64)
        }
    },
    unobservedAssignments: [],
    status: "completed",
    cancellationReason: null,
    failureReason: null,
    counts: {
        assigned: 1,
        started: 1,
        completed: 1,
        crashed: 0,
        infrastructureFailed: 0,
        cancelled: 0,
        budgetTruncated: 0,
        reviewed: 0,
        eligible: 1
    },
    budget: { assignedEpisodes: 1, maxStepsPerEpisode: 40, wallTimeMs: 60_000, critiqueBudget: 4, actualCritiques: 1 },
    startedAt: "2026-10-16T12:00:01.000Z",
    completedAt: "2026-10-16T12:05:00.000Z",
    createdAt: "2026-10-16T12:00:00.000Z",
    provenance: {
        workspaceId: PAGE_WORKSPACE,
        buildSha: null,
        measurementVersion: "playtesting-measurement-v2",
        generatedAt: "2026-10-16T12:00:00.000Z"
    },
    evaluationIds: [],
    spanIds: []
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
    assert.equal(controlApiPlaytestingPageResponseSchema("batches").safeParse(page("batches", [PAGE_BATCH])).success, true);
    // A row that belongs to another workspace is refused as well.
    assert.equal(
        controlApiPlaytestingPageResponseSchema("batches").safeParse(page("batches", [{ ...PAGE_BATCH, workspaceId: "owner/other" }])).success,
        false
    );
});

/**
Every Playtesting page row is the resource's own artifact, validated by the
canonical Core schema of that artifact: the row keeps every field it was
written with, names the workspace it belongs to, and a human-study row never
carries participant data.
*/
test("Playtesting page rows are validated by the canonical schema of their resource", () => {
    const page = (resource: string, rows: readonly unknown[]) => ({
        schema: CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID,
        workspaceId: PAGE_WORKSPACE,
        resource,
        readOnly: true,
        page: { rows, total: rows.length, nextCursor: null }
    });
    const accepts = (resource: Parameters<typeof controlApiPlaytestingPageResponseSchema>[0], rows: readonly unknown[]) =>
        controlApiPlaytestingPageResponseSchema(resource).safeParse(page(resource, rows)).success;
    const published = <Row>(resource: Parameters<typeof controlApiPlaytestingPageResponseSchema>[0], row: Row): Row =>
        controlApiPlaytestingPageResponseSchema(resource).parse(page(resource, [row])).page.rows[0] as Row;

    const batchRow = PAGE_BATCH;
    assert.equal(accepts("batches", [batchRow]), true);
    for (const invalid of [
        { ...batchRow, schema: "autodev-playtest-batch-v1" },
        { ...batchRow, batchId: " " },
        { ...batchRow, revision: 1.5 },
        { ...batchRow, counts: { ...batchRow.counts, assigned: -1 } },
        { ...batchRow, assignmentInventory: { status: "frozen-visual" } },
        { ...batchRow, workspaceId: "owner/other" }
    ]) {
        assert.equal(accepts("batches", [invalid]), false, JSON.stringify(invalid));
    }
    // The published row keeps every field the artifact was written with.
    assert.deepEqual(published("batches", batchRow), batchRow);

    const findingRow = {
        identity: {
            identitySchema: PLAYTESTS_FINDING_IDENTITY_SCHEMA,
            workspaceId: PAGE_WORKSPACE,
            symptomClass: "page-error",
            signature: "page error at /barrier"
        },
        fingerprint: "b".repeat(64),
        findingId: "finding-" + "b".repeat(64),
        version: 1,
        title: "Collision defect",
        description: "The car is stuck on the barrier.",
        symptom: { kind: "page-error", text: "car is stuck on the barrier" },
        severity: "major",
        investigationStatus: "new",
        verificationStage: "not-yet-validated",
        evidenceStatus: "reproducible",
        affectedEpisodes: 1,
        totalEligibleEpisodes: 2,
        affectedOpportunities: 3,
        totalEligibleOpportunities: 4,
        affectedCohorts: ["first-time-player"],
        evidenceRefs: [{ kind: "episode", id: "ep-1" }],
        issueRefs: [],
        lastVerifiedBuild: null,
        nextReviewAt: null
    };
    assert.equal(accepts("findings", [findingRow]), true);
    for (const invalid of [
        { ...findingRow, identity: { ...findingRow.identity, workspaceId: "owner/other" } },
        { ...findingRow, identity: { ...findingRow.identity, symptomClass: "softlock" } },
        { ...findingRow, findingId: "" },
        { ...findingRow, version: -1 },
        { ...findingRow, fingerprint: "not-a-digest" },
        { ...findingRow, evidenceRefs: [{ kind: "not-a-kind", id: "ep-1" }] }
    ]) {
        assert.equal(accepts("findings", [invalid]), false, JSON.stringify(invalid));
    }
    assert.deepEqual(published("findings", findingRow), findingRow);

    const humanStudyRow = {
        schema: PLAYTESTS_HUMAN_STUDY_SCHEMA,
        studyId: "study-1",
        version: 1,
        workspaceId: PAGE_WORKSPACE,
        allowedBuilds: [{ id: "build-1", version: 1 }],
        pxiItemConstructMappingHash: null,
        instrument: "miniPXI",
        instrumentVersion: "1",
        instrumentHash: "c".repeat(64),
        consentVersion: "1",
        consentScope: PAGE_WORKSPACE,
        approved: true,
        approvedBy: "operator-1",
        responseWindowMs: 86_400_000,
        minimumExposureMs: 1000,
        orderDesign: "single-build",
        independentUnit: "participant",
        missingItemPolicy: "item-wise",
        invitedCount: 3,
        eligibleCount: 3,
        respondedCount: 2,
        withdrawnCount: 0,
        createdAt: "2026-10-16T12:00:00.000Z"
    };
    assert.equal(accepts("human-studies", [humanStudyRow]), true);
    for (const invalid of [
        { ...humanStudyRow, schema: "autodev-playtest-human-study-v2" },
        { ...humanStudyRow, studyId: "" },
        { ...humanStudyRow, version: 1.5 },
        { ...humanStudyRow, instrumentVersion: " " },
        { ...humanStudyRow, workspaceId: "owner/other" },
        { ...humanStudyRow, participantId: "participant-1" },
        { ...humanStudyRow, responses: [{ itemId: "AA", nativeValue: 1 }] },
        { ...humanStudyRow, preferencePlan: { freeText: "the player liked the car" } }
    ]) {
        assert.equal(accepts("human-studies", [invalid]), false, JSON.stringify(invalid));
    }
    assert.deepEqual(published("human-studies", humanStudyRow), humanStudyRow);

    const benchmarkRow = {
        schema: PLAYTESTS_BENCHMARK_SCHEMA,
        benchmarkId: "benchmark-1",
        version: 1,
        workspaceId: PAGE_WORKSPACE,
        referenceBuild: "a".repeat(40),
        referenceBatchIds: ["batch-1"],
        conditions: {
            launchKind: "commit",
            player: PAGE_PLAYER,
            model: { modelId: null, modelRevision: null },
            limits: PAGE_LIMITS,
            measurementVersion: "playtesting-measurement-v2"
        },
        cells: [{ persona: "first-time-player", areasOfFocus: null, episodes: 1 }],
        measures: [{ measureId: "stability.page-error", role: "primary", direction: "lower-is-better", margin: 0.1 }],
        batchWindowMs: 86_400_000,
        missingnessBound: 0.25,
        precision: { confidenceLevel: 0.95, resamples: 1000, seed: 42 },
        createdAt: "2026-10-16T12:00:00.000Z",
        createdBy: "operator-1",
        contentHash: "d".repeat(64)
    };
    const experimentRow = {
        schema: PLAYTESTS_EXPERIMENT_SCHEMA,
        experimentId: "experiment-1",
        workspaceId: PAGE_WORKSPACE,
        benchmark: { benchmarkId: "benchmark-1", version: 1, contentHash: "d".repeat(64) },
        candidateBuild: "b".repeat(40),
        hypothesis: "The candidate build fixes the collision.",
        registeredAt: "2026-10-16T12:00:00.000Z",
        registeredBy: "operator-1"
    };
    const comparisonRow = {
        schema: PLAYTESTS_COMPARISON_SCHEMA,
        comparisonId: "comparison-1",
        revision: 2,
        workspaceId: PAGE_WORKSPACE,
        experimentId: "experiment-1",
        benchmark: { benchmarkId: "benchmark-1", version: 1, contentHash: "d".repeat(64) },
        reference: { build: "a".repeat(40), batchIds: ["batch-1"], episodeIds: ["ep-1"] },
        candidate: { build: "b".repeat(40), batchIds: ["batch-2"], episodeIds: ["ep-2"] },
        mode: "matched-conditions",
        reasons: [],
        coverage: { pairs: 1, expectedPairs: 1, adequate: true },
        measures: [],
        decision: "hold-inconclusive",
        decisionReason: "Nothing changed that a player could see.",
        computedAt: "2026-10-16T12:00:00.000Z",
        computedBy: "operator-1",
        disposition: null
    };
    assert.equal(accepts("benchmarks", [benchmarkRow]), true);
    assert.equal(accepts("experiments", [experimentRow]), true);
    assert.equal(accepts("comparisons", [comparisonRow]), true);
    for (const invalid of [
        { ...benchmarkRow, schema: "autodev-playtest-benchmark-v2" },
        { ...benchmarkRow, benchmarkId: "" },
        { ...benchmarkRow, version: -1 },
        { ...benchmarkRow, cells: [{ persona: "not-a-persona", areasOfFocus: null, episodes: 1 }] },
        { ...benchmarkRow, workspaceId: "owner/other" }
    ]) {
        assert.equal(accepts("benchmarks", [invalid]), false, JSON.stringify(invalid));
    }
    for (const invalid of [
        { ...experimentRow, schema: "autodev-playtest-experiment-v2" },
        { ...experimentRow, experimentId: "" },
        { ...experimentRow, candidateBuild: "" },
        { ...experimentRow, workspaceId: "owner/other" }
    ]) {
        assert.equal(accepts("experiments", [invalid]), false, JSON.stringify(invalid));
    }
    for (const invalid of [
        { ...comparisonRow, schema: "autodev-playtest-comparison-v2" },
        { ...comparisonRow, comparisonId: "" },
        { ...comparisonRow, revision: 1.5 },
        { ...comparisonRow, mode: "not-a-mode" },
        { ...comparisonRow, workspaceId: "owner/other" }
    ]) {
        assert.equal(accepts("comparisons", [invalid]), false, JSON.stringify(invalid));
    }
    assert.deepEqual(published("benchmarks", benchmarkRow), benchmarkRow);
    assert.deepEqual(published("experiments", experimentRow), experimentRow);
    assert.deepEqual(published("comparisons", comparisonRow), comparisonRow);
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

test("the analyst dispatch refusal vocabulary has one owner and a named reason on the wire", () => {
    assert.deepEqual(
        new Set(CONTROL_API_PLAYTESTING_ANALYSIS_RECEIPT_REASONS),
        new Set([
            "critique-budget-exhausted",
            "measurement-version-differs",
            "packet-unavailable",
            "review-already-running",
            "review-already-submitted",
            "run-not-terminal"
        ])
    );

    const dispatch = (reason: string) => ({
        schema: CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
        operation: "dispatch" as const,
        workspaceId: PAGE_WORKSPACE,
        requested: 1,
        packets: [],
        receipts: [{ episodeId: "episode-1", batchId: "batch-1", reason, detail: "The session started no review." }],
        budget: [],
        analysis: null
    });

    assert.equal(controlApiPlaytestingAnalysisDispatchResponseSchema.safeParse(dispatch("packet-unavailable")).success, true);
    assert.equal(controlApiPlaytestingAnalysisDispatchResponseSchema.safeParse(dispatch("")).success, false);
    // The published reason stays a named string, so the Console guard keeps reading it as the operator reads it.
    assert.equal(controlApiPlaytestingAnalysisDispatchResponseSchema.safeParse(dispatch("unknown-session")).success, true);
});

test("the discovery review author role has one Core value owner", () => {
    assert.equal(PLAYTESTS_ANALYST_ROLE, "playtest-analyst");
});

test("the run-control operation outputs publish exactly the fields they promise", () => {
    assert.equal(
        controlApiPlaytestingRunCancellationOperationOutputSchema.safeParse({ batchId: "batch-1", cancellationRequested: true }).success,
        true
    );
    for (const refused of [{ batchId: "batch-1" }, { cancellationRequested: true }]) {
        assert.equal(controlApiPlaytestingRunCancellationOperationOutputSchema.safeParse(refused).success, false, JSON.stringify(refused));
    }
    assert.equal(controlApiPlaytestingAnalysesOperationOutputSchema.safeParse({ runs: [] }).success, true);
});
