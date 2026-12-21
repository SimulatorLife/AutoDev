import { createHash } from "node:crypto";

import {
    playtestAssignmentManifestHashInput,
    type PlaytestBatch,
    type PlaytestEpisode,
    PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
    PLAYTESTS_BATCH_SCHEMA,
    PLAYTESTS_EPISODE_SCHEMA,
    PLAYTESTS_MEASUREMENT_VERSION,
    PLAYTESTS_VISUAL_STUCK_POLICY,
    playtestVisualEpisodeRecordId
} from "@simulatorlife/autodev-core";

const RECORDED_AT = "2026-10-17T12:00:00.000Z";

const LAUNCH_SOURCE = { kind: "url", origin: "http://127.0.0.1:5173" } as const;
const GRANT = { grantId: "fixture-grant", revision: 1 } as const;

/**
One persisted visual batch with its frozen assignment manifest. The counts
describe a batch whose single session ran out of its step budget; a test about
another state overrides the fields it is about.
*/
export function visualBatchRecord(input: {
    readonly workspaceId: string;
    readonly batchId: string;
    readonly assignmentIds: readonly string[];
    readonly areasOfFocus?: string | null;
    readonly overrides?: Partial<PlaytestBatch>;
}): PlaytestBatch {
    const assigned = input.assignmentIds.length;
    const manifestDraft = {
        schema: PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
        mode: "autonomous-visual" as const,
        batchId: input.batchId,
        workspaceId: input.workspaceId,
        launchSource: LAUNCH_SOURCE,
        grant: GRANT,
        persona: "first-time-player" as const,
        policyId: "smart-direct" as const,
        policyVersion: "1",
        areasOfFocus: input.areasOfFocus ?? null,
        limits: {
            episodeCount: assigned,
            wallTimeMs: 60_000,
            inputsPerEpisode: 2,
            toolCallsPerEpisode: 100,
            modelCostUsdCentsPerEpisode: 100,
            artifactBytesPerEpisode: 1_048_576,
            launchAttemptsPerEpisode: 1
        },
        decisionBudget: { requestsPerEpisode: 2, tokensPerEpisode: 2000, screenshotsPerEpisode: 2 },
        createdAt: RECORDED_AT,
        assignments: input.assignmentIds.map((assignmentId, ordinal) => ({ assignmentId, ordinal, maxSteps: 2 }))
    };
    return {
        schema: PLAYTESTS_BATCH_SCHEMA,
        batchId: input.batchId,
        revision: 1,
        workspaceId: input.workspaceId,
        measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
        policyIds: ["smart-direct"],
        unobservedAssignments: [],
        status: "truncated",
        cancellationReason: null,
        failureReason: null,
        counts: {
            assigned,
            started: assigned,
            completed: 0,
            crashed: 0,
            infrastructureFailed: 0,
            cancelled: 0,
            budgetTruncated: assigned,
            reviewed: 0,
            eligible: 0
        },
        budget: {
            assignedEpisodes: assigned,
            maxStepsPerEpisode: 2,
            wallTimeMs: 60_000,
            critiqueBudget: 0,
            actualCritiques: 0
        },
        startedAt: RECORDED_AT,
        completedAt: RECORDED_AT,
        createdAt: RECORDED_AT,
        provenance: {
            workspaceId: input.workspaceId,
            buildSha: null,
            measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
            generatedAt: RECORDED_AT
        },
        evaluationIds: [],
        spanIds: [],
        executionMode: "autonomous-visual",
        buildSha: null,
        assignmentInventory: {
            status: "frozen-visual",
            manifest: {
                ...manifestDraft,
                contentHash: createHash("sha256").update(playtestAssignmentManifestHashInput(manifestDraft)).digest("hex")
            }
        },
        ...input.overrides
    };
}

/**
One persisted visual session that ran out of its step budget after one step.
*/
export function visualEpisodeRecord(input: {
    readonly workspaceId: string;
    readonly batchId: string;
    readonly assignmentId: string;
    readonly overrides?: Partial<PlaytestEpisode>;
}): PlaytestEpisode {
    return {
        schema: PLAYTESTS_EPISODE_SCHEMA,
        episodeId: playtestVisualEpisodeRecordId(input.batchId, input.assignmentId),
        revision: 1,
        batchId: input.batchId,
        assignmentId: input.assignmentId,
        executionProvenance: {
            mode: "autonomous-visual",
            source: {
                kind: "URL-only",
                repository: null,
                revision: null,
                revisionConfidence: "not-applicable",
                checkoutState: "not-applicable",
                artifactFingerprint: null
            },
            observationSource: "browser-ui",
            actionSource: "browser-input"
        },
        launchSource: LAUNCH_SOURCE,
        grant: GRANT,
        persona: "first-time-player",
        launchReceipt: null,
        stuckPolicy: PLAYTESTS_VISUAL_STUCK_POLICY,
        playerDebrief: {
            schema: "autodev-playtest-player-debrief-v1",
            status: "unavailable",
            reason: "player-report-not-authored"
        },
        identity: {
            workspaceId: input.workspaceId,
            repository: null,
            buildSha: null,
            gameBuild: null,
            policyId: "smart-direct",
            policyVersion: "1",
            modelId: "autodev/smart",
            modelRevision: null,
            observationSchemaHash: "a".repeat(64),
            actionSchemaHash: "b".repeat(64),
            eventSchemaHash: "c".repeat(64),
            runtimeVersion: "runtime-test",
            environmentHash: "d".repeat(64)
        },
        strategy: "smart-direct-visual",
        status: "budget-truncated",
        termination: { reason: "step-limit", step: 1 },
        outcome: "unknown",
        completionCounts: {
            assigned: 1,
            started: 1,
            completed: 0,
            crashed: 0,
            infrastructureFailed: 0,
            cancelled: 0,
            budgetTruncated: 1,
            reviewed: 0,
            eligible: 0
        },
        replayStatus: "unavailable",
        trace: null,
        frames: [],
        stepCount: 1,
        findingIds: [],
        assignedAt: RECORDED_AT,
        startedAt: RECORDED_AT,
        completedAt: RECORDED_AT,
        simulationWallMs: 1000,
        logicalTicks: null,
        policyInferenceMs: 1500,
        nativeDurationMs: null,
        completeness: "partial",
        missingReasons: ["budget-truncated"],
        ...input.overrides
    };
}
