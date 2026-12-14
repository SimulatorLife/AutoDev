import assert from "node:assert/strict";
import test from "node:test";

import type { z } from "zod";

import {
    controlApiPlaytestingActiveRunsResponseSchema,
    controlApiPlaytestingAnalysesResponseSchema,
    controlApiPlaytestingAnalysisDispatchResponseSchema,
    controlApiPlaytestingCapabilitiesPreflightSchema,
    controlApiPlaytestingCapabilitiesResponseSchema,
    controlApiPlaytestingComparisonDecisionRequestSchema,
    controlApiPlaytestingComparisonDecisionResponseSchema,
    controlApiPlaytestingEpisodeDetailResponseSchema,
    controlApiPlaytestingHumanConsentResponseSchema,
    controlApiPlaytestingHumanImportResponseSchema,
    controlApiPlaytestingHumanQuarantinesResponseSchema,
    controlApiPlaytestingHumanStudyRegistrationResponseSchema,
    type ControlApiPlaytestingHumanValidationResponse,
    controlApiPlaytestingHumanValidationResponseSchema,
    controlApiPlaytestingHumanWithdrawalResponseSchema,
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
    CONTROL_API_PLAYTESTING_COMPARISON_DECISION_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_DETAIL_SCHEMA_ID,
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
import { PLAYTESTS_EPISODE_SCHEMA } from "../src/playtesting/types.ts";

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
            modeReadiness: {
                "adapter-accelerated": { status: "ready", reasons: [] },
                "autonomous-visual": {
                    status: "check-required",
                    reasons: [],
                    targetStore: "available",
                    targets: [{ target: {}, eligibility: "supported", reasons: [] }]
                },
                "scripted-regression": { status: "unavailable", reasons: [] }
            }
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
    assert.equal(
        controlApiPlaytestingCapabilitiesResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID,
            workspaceId: "owner/game",
            capabilityRevision: "a".repeat(64),
            workspaceCatalog: "valid",
            workspaceEnabled: true,
            operatorActionsAvailable: true,
            modeReadiness: {
                "adapter-accelerated": { status: "ready", reasons: [] },
                "autonomous-visual": {
                    status: "unavailable",
                    reasons: [
                        {
                            code: "driver-unavailable",
                            label: "Driver unavailable",
                            message: "No driver running.",
                            severity: "unavailable"
                        }
                    ],
                    targetStore: "unavailable",
                    targets: [],
                    policies: [{ policyId: "smart-direct", status: "ready", reasons: [] }]
                },
                "scripted-regression": { status: "ready", reasons: [] }
            },
            approved: false,
            approvalRevision: null,
            buildSha: null,
            gameBuild: null,
            allowedScenarios: [],
            approvedPolicies: [],
            supportedPolicies: ["random"],
            runnablePolicies: [],
            unsupportedApprovedPolicies: [],
            configurationStatus: "not-checked",
            maxBatchAssignments: 0,
            runnableAssignments: [],
            admissibleSeeds: null,
            policyProfiles: [],
            limits: null,
            issueReporting: "disabled",
            configuredIssueReporting: "disabled",
            humanStudyAllowed: false,
            revokedAt: null,
            runPreflight: "required-at-start"
        }).success,
        true
    );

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
                status: "running",
                createdAt: "2026-10-16T12:00:00.000Z",
                finishedAt: null,
                requestedEpisodeIds: ["ep-1"],
                packets: [{ episodeId: "ep-1", batchId: "b-1", packetId: "p-1" }],
                receipts: [],
                budget: [],
                reviews: [],
                synthesisId: null,
                error: null
            }
        }).success,
        true
    );

    assert.equal(
        controlApiPlaytestingAnalysesResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
            workspaceId: "owner/game",
            runs: [],
            syntheses: []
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
                    episodeId: "episode-1",
                    workspaceId: "owner/game",
                    kind: "discovery",
                    status: "complete",
                    createdAt: "2026-12-09T00:00:00.000Z",
                    observationCount: 0,
                    interpretationCount: 0,
                    findingCount: 0,
                    headline: "",
                    summary: "",
                    hypotheses: [],
                    findings: [],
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
        controlApiPlaytestingComparisonDecisionRequestSchema.safeParse({
            workspaceId: "owner/game",
            comparisonId: "comparison-1",
            expectedVersion: 1,
            disposition: "hold",
            reason: "Hold build."
        }).success,
        true
    );

    assert.equal(
        controlApiPlaytestingComparisonDecisionResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_COMPARISON_DECISION_SCHEMA_ID,
            workspaceId: "owner/game",
            comparison: {
                comparisonId: "comparison-1",
                version: 2,
                ownerDisposition: "hold",
                ownerDecisionReason: "Hold build.",
                ownerDecisionBy: "console-operator"
            }
        }).success,
        true
    );

    assert.equal(
        controlApiPlaytestingHumanValidationResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_HUMAN_VALIDATION_SCHEMA_ID,
            workspaceId: "owner/game",
            studyId: "study-1",
            buildSha: "a".repeat(40),
            preference: null,
            summary: {
                revision: 1,
                benchmarkId: null,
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
            benchmarkId: "bench-1",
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
        assignmentId: null,
        branchLineage: null,
        executionProvenance: {
            mode: "adapter-accelerated",
            source: {
                kind: "repo-checkout",
                repository: "owner/game",
                revision: "a".repeat(40),
                revisionConfidence: "verified",
                checkoutState: "clean",
                artifactFingerprint: null,
                targetId: null,
                targetOrigin: null,
                runtimeTarget: "adapter-1"
            },
            observationSource: "engine-adapter",
            actionSource: "engine-policy",
            derivedFrom: null,
            provenanceRevision: 2
        },
        playerDebrief: {
            schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
            status: "not-applicable",
            reason: "non-reflective-policy"
        },
        identity: {
            workspaceId: "owner/game",
            repository: "owner/game",
            buildSha: "a".repeat(40),
            gameBuild: "build-1",
            scenarioId: "tutorial",
            configHash: "b".repeat(64),
            seed: "seed-1",
            rngInitialStateHash: null,
            rngAlgorithm: null,
            rngVersion: null,
            policyId: "test-policy",
            policyVersion: "1",
            modelId: null,
            modelRevision: null,
            observationSchemaHash: "c".repeat(64),
            actionSchemaHash: "d".repeat(64),
            eventSchemaHash: "e".repeat(64),
            protocolVersion: 1,
            runtimeVersion: "runtime-1",
            environmentHash: "f".repeat(64),
            runtimePlatform: "fixture"
        },
        scenarioFamily: "tutorial",
        policyCohort: "novice",
        strategy: "test",
        status: "completed",
        termination: { reason: "unknown", step: null },
        outcome: "unknown",
        outcomeMetrics: {},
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
        frames: [],
        stepCount: 0,
        metrics: [],
        findingIds: [],
        assignedAt: "2025-01-01T00:00:00.000Z",
        startedAt: "2025-01-01T00:00:01.000Z",
        completedAt: "2025-01-01T00:00:02.000Z",
        simulationWallMs: null,
        logicalTicks: null,
        policyInferenceMs: null,
        nativeDurationMs: null,
        completeness: "unknown",
        missingReasons: ["unobserved"]
    };
    const parsedEpisode = playtestEpisodeSchema.safeParse(episodeRecord);
    assert.equal(parsedEpisode.success, true, parsedEpisode.success ? undefined : JSON.stringify(parsedEpisode.error.issues));
    if (parsedEpisode.success) {
        assert.equal((parsedEpisode.data.executionProvenance as unknown as Record<string, unknown>).provenanceRevision, 2);
        assert.equal((parsedEpisode.data.executionProvenance.source as unknown as Record<string, unknown>).runtimeTarget, "adapter-1");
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

    assert.equal(
        controlApiPlaytestingEpisodeDetailResponseSchema.safeParse({
            schema: CONTROL_API_PLAYTESTING_DETAIL_SCHEMA_ID,
            workspaceId: "owner/game",
            resource: "episode",
            readOnly: true,
            record: episodeRecord,
            latestReview: null,
            latestDiscoveryReview: null,
            visualAssignment: null
        }).success,
        true
    );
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
