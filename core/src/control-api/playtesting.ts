/**
The Playtesting Control API contracts, stated as Zod schemas.

Core owns the schema and exported types for every Playtesting Control API
response and typed request so Runtime producers and Console readers validate
against one contract without re-spelled local type guards.
*/
import { z } from "zod";

import {
    type HumanPlaytestStudy,
    type PlaytestBatch,
    type PlaytestDiscoverySessionReview,
    type PlaytestEpisode,
    PLAYTESTS_BATCH_CANCELLATION_REASONS
} from "../playtesting/artifacts.ts";
import { canonicalPlaytestJson } from "../playtesting/canonical-json.ts";
import {
    type PlaytestBenchmark,
    type PlaytestComparison,
    type PlaytestExperiment,
    PLAYTESTS_BENCHMARK_SCHEMA,
    PLAYTESTS_COMPARISON_SCHEMA,
    PLAYTESTS_EXPERIMENT_SCHEMA
} from "../playtesting/comparison.ts";
import { assertPlaytestDiscoverySessionReview } from "../playtesting/discovery-evidence-packet.ts";
import { playtestEpisodeSchema } from "../playtesting/episode-schema.ts";
import { playtestEvidenceLocatorSchema, playtestReviewEvidenceReferenceSchema } from "../playtesting/evidence-locator.ts";
import { playtestJsonValueSchema } from "../playtesting/json-value.ts";
import { PLAYTEST_PERSONAS, type PlaytestLaunchSourceKind } from "../playtesting/launch-request.ts";
import { playtestGrantReferenceSchema, playtestRecordedLaunchSourceSchema } from "../playtesting/launch-request-schema.ts";
import {
    PLAYTEST_MEASURE_DENOMINATOR_UNITS,
    PLAYTEST_MEASURE_FAMILIES,
    PLAYTEST_MEASURE_NUMERATOR_UNITS,
    PLAYTEST_OBSERVATIONAL_MEASURES_VERSION
} from "../playtesting/observational-measures.ts";
import {
    type PlaytestFinding,
    PLAYTESTS_BATCH_SCHEMA,
    PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
    PLAYTESTS_EPISODE_SCHEMA,
    type PlaytestSessionReference
} from "../playtesting/types.ts";
import { isRecord } from "../shared/object-guards.ts";
import { workspacePlaytestingGrantSchema } from "../workspaces/playtesting-grant.ts";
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
    CONTROL_API_PLAYTESTING_RUN_STATES,
    CONTROL_API_PLAYTESTING_RUN_STATUS_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_RUNS_SCHEMA_ID,
    PLAYTEST_CAPABILITY_REVISION_PATTERN,
    PLAYTEST_ENTITY_ID_PATTERN,
    PLAYTEST_REQUEST_ID_PATTERN,
    PLAYTEST_RUN_ID_PATTERN,
    PLAYTEST_SHA_PATTERN,
    PLAYTEST_WORKSPACE_ID_PATTERN,
    REVIEW_CLAIM_STATUS_VALUES,
    REVIEW_EVIDENCE_STATUS_VALUES
} from "./playtesting-constants.ts";

const PLAYTEST_ASSIGNMENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const PLAYTEST_EPISODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;

const nonEmptyStringSchema = z.string().refine((value) => value.trim().length > 0);
const nonNegativeIntSchema = z.number().int().nonnegative();
const nullableNonNegativeIntSchema = nonNegativeIntSchema.nullable();
const finiteNumberSchema = z.number().refine(Number.isFinite);
const nullableFiniteNumberSchema = finiteNumberSchema.nullable();
const workspaceIdSchema = z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN);
const shaHexSchema = z.string().regex(PLAYTEST_SHA_PATTERN);
const isoTimestampSchema = nonEmptyStringSchema.refine((value) => Number.isFinite(Date.parse(value)));
const nonEmptyStringListSchema = z.array(nonEmptyStringSchema).readonly();

export const controlApiPlaytestingRunStateSchema = z.enum(CONTROL_API_PLAYTESTING_RUN_STATES);

export const controlApiPlaytestingCancellationReasonSchema = z.enum(PLAYTESTS_BATCH_CANCELLATION_REASONS);
export type ControlApiPlaytestingCancellationReason = z.infer<typeof controlApiPlaytestingCancellationReasonSchema>;

const runRecordErrorSchema = z
    .object({
        code: nonEmptyStringSchema,
        category: nonEmptyStringSchema,
        retryable: z.boolean(),
        message: nonEmptyStringSchema
    })
    .readonly();

export const controlApiPlaytestingRunRecordSchema = z
    .object({
        batchId: nonEmptyStringSchema,
        status: controlApiPlaytestingRunStateSchema,
        cancellationReason: controlApiPlaytestingCancellationReasonSchema.nullable(),
        result: playtestJsonValueSchema.nullable(),
        error: runRecordErrorSchema.nullable()
    })
    .readonly();

export type ControlApiPlaytestingRunRecord = z.infer<typeof controlApiPlaytestingRunRecordSchema>;

export const controlApiPlaytestingCapabilityStatusSchema = z.enum(["ready", "check-required", "unavailable"]);

export type ControlApiPlaytestingCapabilityStatus = z.infer<typeof controlApiPlaytestingCapabilityStatusSchema>;

export const controlApiPlaytestingCapabilityReasonSchema = z
    .object({
        code: nonEmptyStringSchema,
        label: nonEmptyStringSchema,
        message: nonEmptyStringSchema,
        severity: z.enum(["check-required", "unavailable"])
    })
    .readonly();

export type ControlApiPlaytestingCapabilityReason = z.infer<typeof controlApiPlaytestingCapabilityReasonSchema>;

const capabilityReasonListSchema = z.array(controlApiPlaytestingCapabilityReasonSchema).readonly();

function expectedCapabilityStatus(reasons: readonly ControlApiPlaytestingCapabilityReason[]): ControlApiPlaytestingCapabilityStatus {
    if (reasons.some((reason) => reason.severity === "unavailable")) {
        return "unavailable";
    }
    return reasons.length > 0 ? "check-required" : "ready";
}

export const controlApiPlaytestingLaunchReadinessSchema = z
    .object({
        status: controlApiPlaytestingCapabilityStatusSchema,
        reasons: capabilityReasonListSchema
    })
    .readonly()
    .refine((entry) => entry.status === expectedCapabilityStatus(entry.reasons), "Launch readiness status must match its reason severities.");

export type ControlApiPlaytestingLaunchReadiness = z.infer<typeof controlApiPlaytestingLaunchReadinessSchema>;

export const controlApiPlaytestingReadinessResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_READINESS_SCHEMA),
        workspaceId: workspaceIdSchema,
        status: z.enum(["initializing", "ready"])
    })
    .readonly();

export type ControlApiPlaytestingReadinessResponse = z.infer<typeof controlApiPlaytestingReadinessResponseSchema>;

/**
Minimal capability contract verified during Console startup preflight so
incompatible Playtesting routes fail startup immediately without coupling
preflight to unrelated advisory fields.
*/
export const controlApiPlaytestingCapabilitiesPreflightSchema = z
    .looseObject({
        schema: z.literal(CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID),
        workspaceId: z.string(),
        grantStore: z.enum(["available", "unavailable"]),
        readiness: z.looseObject({ status: controlApiPlaytestingCapabilityStatusSchema }).readonly(),
        launchSources: z.looseObject({}).readonly()
    })
    .readonly();

/**
Whether each launch source can be used now, apart from the reasons that hold
for every launch.
*/
const launchSourceReadinessSchema = z
    .object({
        commit: controlApiPlaytestingLaunchReadinessSchema,
        "working-tree": controlApiPlaytestingLaunchReadinessSchema,
        url: controlApiPlaytestingLaunchReadinessSchema
    } satisfies Record<PlaytestLaunchSourceKind, z.ZodType>)
    .readonly();

export const controlApiPlaytestingCapabilitiesResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        capabilityRevision: z.string().regex(PLAYTEST_CAPABILITY_REVISION_PATTERN),
        workspaceCatalog: z.enum(["valid", "invalid", "unavailable"]),
        workspaceEnabled: z.boolean(),
        operatorActionsAvailable: z.boolean(),
        grantStore: z.enum(["available", "unavailable"]),
        /**
    The workspace's Playtesting grant while it is in force.
    */
        grant: workspacePlaytestingGrantSchema.nullable(),
        readiness: controlApiPlaytestingLaunchReadinessSchema,
        launchSources: launchSourceReadinessSchema,
        runPreflight: z.literal("required-at-start")
    })
    .readonly()
    .refine(
        ({ grant, grantStore, workspaceId }) =>
            grant === null || (grantStore === "available" && grant.workspaceId === workspaceId && grant.revokedAt === null),
        "A published Playtesting grant must be in force and scoped to the response workspace."
    );

export type ControlApiPlaytestingCapabilitiesResponse = z.infer<typeof controlApiPlaytestingCapabilitiesResponseSchema>;

export const controlApiPlaytestingCapabilitiesOperationOutputSchema = controlApiPlaytestingCapabilitiesResponseSchema
    .unwrap()
    .omit({ schema: true })
    .loose();

export type ControlApiPlaytestingCapabilitiesOperationOutput = z.infer<typeof controlApiPlaytestingCapabilitiesOperationOutputSchema>;

export const controlApiPlaytestingSessionReferenceSchema = z
    .object({
        assignmentId: z.string().regex(PLAYTEST_ASSIGNMENT_ID_PATTERN),
        episodeId: z.string().regex(PLAYTEST_EPISODE_ID_PATTERN)
    })
    .readonly();

const sessionReferenceListSchema = z.array(controlApiPlaytestingSessionReferenceSchema).readonly();
const assignmentIdListSchema = z.array(z.string().regex(PLAYTEST_ASSIGNMENT_ID_PATTERN)).readonly();

function hasUniqueSessionReferences(
    sessions: readonly PlaytestSessionReference[],
    expectedCount: number,
    assignmentIds?: readonly string[]
): boolean {
    if (sessions.length !== expectedCount) return false;
    const expectedAssignments = assignmentIds === undefined ? null : new Set(assignmentIds);
    if (assignmentIds !== undefined && expectedAssignments?.size !== assignmentIds.length) {
        return false;
    }
    const seenAssignments = new Set<string>();
    const seenEpisodes = new Set<string>();
    for (const entry of sessions) {
        if (
            seenAssignments.has(entry.assignmentId) ||
            seenEpisodes.has(entry.episodeId) ||
            (expectedAssignments !== null && !expectedAssignments.has(entry.assignmentId))
        ) {
            return false;
        }
        seenAssignments.add(entry.assignmentId);
        seenEpisodes.add(entry.episodeId);
    }
    return expectedAssignments === null || seenAssignments.size === expectedAssignments.size;
}

const activeRunEntrySchema = z
    .object({
        batchId: z.string().regex(PLAYTEST_RUN_ID_PATTERN),
        assignmentCount: z.number().int().positive(),
        createdAt: nonEmptyStringSchema,
        sessions: sessionReferenceListSchema,
        status: controlApiPlaytestingRunRecordSchema
    })
    .readonly()
    .refine(
        (run) => hasUniqueSessionReferences(run.sessions, run.assignmentCount) && run.status.batchId === run.batchId,
        "Active run sessions and status batchId must match its declared assignment count and batchId."
    );

export const controlApiPlaytestingActiveRunsResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_RUNS_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        runs: z.array(activeRunEntrySchema).readonly()
    })
    .readonly();

export type ControlApiPlaytestingActiveRunsResponse = z.infer<typeof controlApiPlaytestingActiveRunsResponseSchema>;

export const controlApiPlaytestingActiveRunsOperationOutputSchema = controlApiPlaytestingActiveRunsResponseSchema
    .unwrap()
    .pick({ runs: true })
    .loose();

export type ControlApiPlaytestingActiveRunsOperationOutput = z.infer<typeof controlApiPlaytestingActiveRunsOperationOutputSchema>;

export const controlApiPlaytestingRunStartedResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_RUN_STARTED_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        batchId: z.string().regex(PLAYTEST_RUN_ID_PATTERN),
        assignmentCount: z.number().int().positive(),
        assignmentIds: assignmentIdListSchema,
        sessions: sessionReferenceListSchema,
        createdAt: isoTimestampSchema,
        status: controlApiPlaytestingRunStateSchema
    })
    .readonly()
    .refine(
        (data) =>
            data.assignmentIds.length === data.assignmentCount && hasUniqueSessionReferences(data.sessions, data.assignmentCount, data.assignmentIds),
        "Started run assignmentIds and session references must match its assignment count."
    );

export type ControlApiPlaytestingRunStartedResponse = z.infer<typeof controlApiPlaytestingRunStartedResponseSchema>;

export const controlApiPlaytestingRunStartedOperationOutputSchema = controlApiPlaytestingRunStartedResponseSchema
    .unwrap()
    .omit({ schema: true, workspaceId: true })
    .loose();

export type ControlApiPlaytestingRunStartedOperationOutput = z.infer<typeof controlApiPlaytestingRunStartedOperationOutputSchema>;

export const controlApiPlaytestingRunRequestLookupResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_RUN_REQUEST_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        requestId: z.string().regex(PLAYTEST_REQUEST_ID_PATTERN),
        state: z.enum(["not-found", "expired", "pending", "accepted"]),
        batchId: z.string().regex(PLAYTEST_RUN_ID_PATTERN).nullable(),
        assignmentCount: z.number().int().positive().nullable(),
        assignmentIds: assignmentIdListSchema,
        sessions: sessionReferenceListSchema,
        createdAt: isoTimestampSchema.nullable(),
        status: controlApiPlaytestingRunStateSchema.nullable()
    })
    .readonly()
    .refine((data) => {
        if (data.state === "not-found" || data.state === "expired") {
            return (
                data.batchId === null &&
                data.assignmentCount === null &&
                data.assignmentIds.length === 0 &&
                hasUniqueSessionReferences(data.sessions, 0) &&
                data.createdAt === null &&
                data.status === null
            );
        }
        if (data.batchId === null || data.assignmentCount === null || data.createdAt === null) {
            return false;
        }
        if (data.state === "pending") {
            return data.assignmentIds.length === 0 && hasUniqueSessionReferences(data.sessions, 0) && data.status === null;
        }
        return (
            data.assignmentIds.length === data.assignmentCount &&
            hasUniqueSessionReferences(data.sessions, data.assignmentCount, data.assignmentIds) &&
            data.status !== null
        );
    }, "Run request lookup fields must agree with the request state.");

export type ControlApiPlaytestingRunRequestLookupResponse = z.infer<typeof controlApiPlaytestingRunRequestLookupResponseSchema>;

export const controlApiPlaytestingRunRequestLookupOperationOutputSchema = controlApiPlaytestingRunRequestLookupResponseSchema
    .unwrap()
    .omit({ schema: true, workspaceId: true })
    .loose();

export type ControlApiPlaytestingRunRequestLookupOperationOutput = z.infer<typeof controlApiPlaytestingRunRequestLookupOperationOutputSchema>;

export const controlApiPlaytestingRunStatusResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_RUN_STATUS_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        run: controlApiPlaytestingRunRecordSchema
    })
    .readonly();

export type ControlApiPlaytestingRunStatusResponse = z.infer<typeof controlApiPlaytestingRunStatusResponseSchema>;

const analysisPacketReferenceSchema = z
    .object({
        episodeId: nonEmptyStringSchema,
        batchId: nonEmptyStringSchema,
        packetId: nonEmptyStringSchema
    })
    .readonly();

const analysisReceiptSchema = z
    .object({
        episodeId: nonEmptyStringSchema,
        batchId: nonEmptyStringSchema.nullable(),
        reason: nonEmptyStringSchema,
        detail: nonEmptyStringSchema
    })
    .readonly();

const analysisBudgetEntrySchema = z
    .object({
        batchId: nonEmptyStringSchema,
        reviewCap: nonNegativeIntSchema,
        actualCritiques: nonNegativeIntSchema,
        reserved: nonNegativeIntSchema,
        requested: nonNegativeIntSchema,
        remaining: nonNegativeIntSchema
    })
    .readonly();

const analystReviewSummarySchema = z
    .object({
        episodeId: nonEmptyStringSchema,
        reviewId: nonEmptyStringSchema,
        status: z.enum(REVIEW_EVIDENCE_STATUS_VALUES)
    })
    .readonly();

export const controlApiPlaytestingAnalystRunSchema = z
    .object({
        analysisId: nonEmptyStringSchema,
        workspaceId: nonEmptyStringSchema,
        analysisKind: z.literal("discovery"),
        status: z.enum(["running", "completed", "partial", "failed"]),
        createdAt: nonEmptyStringSchema,
        finishedAt: nonEmptyStringSchema.nullable(),
        requestedEpisodeIds: nonEmptyStringListSchema,
        packets: z.array(analysisPacketReferenceSchema).readonly(),
        receipts: z.array(analysisReceiptSchema).readonly(),
        budget: z.array(analysisBudgetEntrySchema).readonly(),
        reviews: z.array(analystReviewSummarySchema).readonly(),
        error: z.string().nullable()
    })
    .readonly()
    .refine((run) => {
        const accountedEpisodeIds = [...run.packets.map((packet) => packet.episodeId), ...run.receipts.map((receipt) => receipt.episodeId)];
        return (
            run.packets.length + run.receipts.length === run.requestedEpisodeIds.length &&
            new Set(accountedEpisodeIds).size === run.requestedEpisodeIds.length &&
            accountedEpisodeIds.every((episodeId) => run.requestedEpisodeIds.includes(episodeId))
        );
    }, "Analyst run packets and receipts must account for every requested episode once.");

export type ControlApiPlaytestingAnalystRun = z.infer<typeof controlApiPlaytestingAnalystRunSchema>;

export const controlApiPlaytestingAnalysisDispatchResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID),
        operation: z.literal("dispatch"),
        workspaceId: workspaceIdSchema,
        requested: nonNegativeIntSchema,
        packets: z.array(analysisPacketReferenceSchema).readonly(),
        receipts: z.array(analysisReceiptSchema).readonly(),
        budget: z.array(analysisBudgetEntrySchema).readonly(),
        analysis: controlApiPlaytestingAnalystRunSchema.nullable()
    })
    .readonly()
    .refine((data) => {
        const accounted = [...data.packets.map((packet) => packet.episodeId), ...data.receipts.map((receipt) => receipt.episodeId)];
        if (
            accounted.length !== data.requested ||
            new Set(accounted).size !== data.requested ||
            (data.packets.length > 0 && data.analysis === null)
        ) {
            return false;
        }
        if (data.analysis === null) return true;
        return (
            data.analysis.workspaceId === data.workspaceId &&
            data.analysis.requestedEpisodeIds.length === data.requested &&
            data.analysis.requestedEpisodeIds.every((id) => accounted.includes(id))
        );
    }, "Analysis dispatch must account for every requested session and bind its analysis record to the workspace.");

export type ControlApiPlaytestingAnalysisDispatchResponse = z.infer<typeof controlApiPlaytestingAnalysisDispatchResponseSchema>;

export const controlApiPlaytestingAnalysesResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        runs: z.array(controlApiPlaytestingAnalystRunSchema).readonly()
    })
    .readonly()
    .refine((data) => data.runs.every((run) => run.workspaceId === data.workspaceId), "Every analyst run must belong to the requested workspace.");

export type ControlApiPlaytestingAnalysesResponse = z.infer<typeof controlApiPlaytestingAnalysesResponseSchema>;

export const controlApiPlaytestingReviewClaimSchema = z
    .object({
        hypothesisId: z.string(),
        text: z.string(),
        status: z.enum(REVIEW_CLAIM_STATUS_VALUES)
    })
    .readonly();

export type ControlApiPlaytestingReviewClaim = z.infer<typeof controlApiPlaytestingReviewClaimSchema>;

/**
How many of a review's observations and interpretations cite one of the
episodes it covers.
*/
const controlApiPlaytestingReviewEpisodeCountsSchema = z
    .object({
        episodeId: nonEmptyStringSchema,
        observationCount: nonNegativeIntSchema,
        interpretationCount: nonNegativeIntSchema
    })
    .readonly();

export const controlApiPlaytestingReviewSchema = z
    .object({
        reviewId: nonEmptyStringSchema,
        episodeIds: z.array(nonEmptyStringSchema).min(1).readonly(),
        workspaceId: workspaceIdSchema,
        kind: z.literal("discovery"),
        status: nonEmptyStringSchema,
        createdAt: nonEmptyStringSchema,
        observationCount: nonNegativeIntSchema,
        interpretationCount: nonNegativeIntSchema,
        /**
    The counts for each episode the review covers, in the order of
    `episodeIds`: what a session's own row shows.
    */
        episodeCounts: z.array(controlApiPlaytestingReviewEpisodeCountsSchema).readonly(),
        headline: z.string(),
        summary: z.string(),
        hypotheses: z.array(controlApiPlaytestingReviewClaimSchema).readonly(),
        evidenceRefs: z.array(playtestEvidenceLocatorSchema).readonly()
    })
    .readonly()
    .refine(
        (review) =>
            review.episodeCounts.length === review.episodeIds.length &&
            review.episodeCounts.every((counts, index) => counts.episodeId === review.episodeIds[index]),
        "A review's per-episode counts name exactly its episodes, in order."
    );

export type ControlApiPlaytestingReview = z.infer<typeof controlApiPlaytestingReviewSchema>;

export const controlApiPlaytestingReviewsResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_REVIEWS_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        total: nonNegativeIntSchema,
        rows: z.array(controlApiPlaytestingReviewSchema).readonly(),
        nextCursor: nonEmptyStringSchema.nullable()
    })
    .readonly()
    .refine((data) => data.rows.every((row) => row.workspaceId === data.workspaceId), "Every review row must belong to the requested workspace.");

export type ControlApiPlaytestingReviewsResponse = z.infer<typeof controlApiPlaytestingReviewsResponseSchema>;

/**
How many verified findings cite each of the sessions a read named, in the
order it named them.

A finding cites a session when its latest revision's evidence names that
session's episode: the source episode that showed the symptom and every
reproduction episode that showed it again. A finding that cites several of the
named sessions counts once for each.
*/
export const controlApiPlaytestingEpisodeFindingCountsResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        counts: z
            .array(
                z
                    .object({
                        episodeId: nonEmptyStringSchema,
                        findingCount: nonNegativeIntSchema
                    })
                    .readonly()
            )
            .readonly()
    })
    .readonly()
    .refine((data) => new Set(data.counts.map((entry) => entry.episodeId)).size === data.counts.length, "Each session is counted once.");

export type ControlApiPlaytestingEpisodeFindingCountsResponse = z.infer<typeof controlApiPlaytestingEpisodeFindingCountsResponseSchema>;
export type ControlApiPlaytestingEpisodeFindingCount = ControlApiPlaytestingEpisodeFindingCountsResponse["counts"][number];

export const controlApiPlaytestingRunCancellationRequestSchema = z
    .strictObject({
        expectedStatus: z.literal("running")
    })
    .readonly();

export type ControlApiPlaytestingRunCancellationRequest = z.infer<typeof controlApiPlaytestingRunCancellationRequestSchema>;

export const controlApiPlaytestingRunCancellationResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_RUN_CANCELLATION_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        batchId: nonEmptyStringSchema,
        cancellationRequested: z.boolean()
    })
    .readonly();

export type ControlApiPlaytestingRunCancellationResponse = z.infer<typeof controlApiPlaytestingRunCancellationResponseSchema>;

const HUMAN_RESTRICTED_FIELDS = new Set(["participantId", "pseudonymousParticipantId", "responseId", "responses", "freeText", "text"]);

function hasNoRestrictedHumanFields(value: unknown): boolean {
    if (Array.isArray(value)) return value.every(hasNoRestrictedHumanFields);
    if (!isRecord(value)) return true;
    return Object.entries(value).every(([key, entry]) => !HUMAN_RESTRICTED_FIELDS.has(key) && hasNoRestrictedHumanFields(entry));
}

const humanSuppressionStateSchema = z.enum(["suppressed", "partially-suppressed", "unsuppressed"]);

const humanPreferenceCountsSchema = z
    .strictObject({
        eligibleParticipants: nonNegativeIntSchema,
        preferA: nonNegativeIntSchema,
        preferB: nonNegativeIntSchema,
        ties: nonNegativeIntSchema,
        unableToJudge: nonNegativeIntSchema,
        missing: nonNegativeIntSchema
    })
    .readonly()
    .refine((counts) => counts.eligibleParticipants === counts.preferA + counts.preferB + counts.ties + counts.unableToJudge + counts.missing);

const humanPreferenceIntervalSchema = z
    .object({
        lower: finiteNumberSchema.refine((value) => value >= 0),
        upper: finiteNumberSchema.refine((value) => value <= 1),
        method: nonEmptyStringSchema,
        libraryVersion: nonEmptyStringSchema,
        confidenceLevel: finiteNumberSchema.refine((value) => value > 0 && value < 1),
        resamples: nullableNonNegativeIntSchema,
        seed: nonEmptyStringSchema.nullable()
    })
    .readonly()
    .refine((interval) => interval.lower <= interval.upper);

const humanPreferenceSummarySchema = z
    .strictObject({
        analysisPlanRef: nonEmptyStringSchema,
        suppressionState: z.enum(["suppressed", "unsuppressed"]),
        incompleteExposurePairs: nullableNonNegativeIntSchema,
        counts: humanPreferenceCountsSchema.nullable(),
        interval: humanPreferenceIntervalSchema.nullable(),
        decision: z.enum(["supports-b-preference", "supports-a-preference", "no-material-preference", "inconclusive"]),
        reasons: nonEmptyStringListSchema
    })
    .readonly()
    .refine(
        (preference) =>
            (preference.counts !== null || (preference.interval === null && preference.decision === "inconclusive")) &&
            (preference.interval !== null || preference.decision === "inconclusive")
    );

const nullableCategoryCountsSchema = z.record(z.string(), nullableNonNegativeIntSchema).readonly();

const humanValidationItemSchema = z
    .object({
        itemId: nonEmptyStringSchema,
        suppressionState: humanSuppressionStateSchema,
        mean: nullableFiniteNumberSchema,
        respondentCount: nullableNonNegativeIntSchema,
        missingCount: nullableNonNegativeIntSchema,
        categoryCounts: nullableCategoryCountsSchema.nullable(),
        unit: nonEmptyStringSchema
    })
    .readonly();

const humanValidationConstructSchema = z
    .object({
        constructId: nonEmptyStringSchema,
        suppressionState: humanSuppressionStateSchema,
        mean: nullableFiniteNumberSchema,
        respondentCount: nullableNonNegativeIntSchema,
        missingCount: nullableNonNegativeIntSchema,
        unit: nonEmptyStringSchema
    })
    .readonly();

const humanValidationPairedDifferenceSchema = z
    .object({
        itemId: nonEmptyStringSchema,
        suppressionState: z.enum(["suppressed", "unsuppressed"]),
        pairedParticipants: nullableNonNegativeIntSchema,
        meanDifference: nullableFiniteNumberSchema
    })
    .readonly();

const humanValidationSummarySchema = z
    .object({
        revision: nonNegativeIntSchema,
        instrument: nonEmptyStringSchema,
        measurementVersion: nonEmptyStringSchema,
        suppressionState: humanSuppressionStateSchema,
        retainedParticipants: nullableNonNegativeIntSchema,
        items: z.array(humanValidationItemSchema).readonly(),
        constructs: z.array(humanValidationConstructSchema).readonly(),
        pairedDifferences: z.array(humanValidationPairedDifferenceSchema).readonly()
    })
    .readonly();

const humanValidationEnvelopeSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_HUMAN_VALIDATION_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        studyId: z.string().regex(PLAYTEST_ENTITY_ID_PATTERN),
        buildSha: shaHexSchema,
        preference: humanPreferenceSummarySchema.nullable(),
        summary: humanValidationSummarySchema.nullable()
    })
    .readonly();

export const controlApiPlaytestingHumanValidationResponseSchema = z
    .unknown()
    .refine(hasNoRestrictedHumanFields, {
        message: "Restricted participant or free-text fields must not cross this boundary."
    })
    .pipe(humanValidationEnvelopeSchema);

export type ControlApiPlaytestingHumanValidationResponse = z.infer<typeof controlApiPlaytestingHumanValidationResponseSchema>;

export const controlApiPlaytestingHumanImportResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_HUMAN_IMPORT_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        studyId: nonEmptyStringSchema,
        revision: nonNegativeIntSchema,
        acceptedCount: nonNegativeIntSchema,
        unchangedCount: nonNegativeIntSchema,
        rejectedCount: nonNegativeIntSchema,
        rejectedByReason: z.record(z.string(), nonNegativeIntSchema).readonly(),
        quarantinedCount: nonNegativeIntSchema,
        retainedParticipants: nullableNonNegativeIntSchema
    })
    .readonly();

export type ControlApiPlaytestingHumanImportResponse = z.infer<typeof controlApiPlaytestingHumanImportResponseSchema>;

export const controlApiPlaytestingHumanConsentResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_HUMAN_CONSENT_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        studyId: nonEmptyStringSchema,
        recorded: z.literal(true)
    })
    .readonly();

export type ControlApiPlaytestingHumanConsentResponse = z.infer<typeof controlApiPlaytestingHumanConsentResponseSchema>;

export const controlApiPlaytestingHumanWithdrawalResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_HUMAN_WITHDRAWAL_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        studyId: nonEmptyStringSchema,
        revision: nonNegativeIntSchema,
        retainedParticipants: nullableNonNegativeIntSchema
    })
    .readonly();

export type ControlApiPlaytestingHumanWithdrawalResponse = z.infer<typeof controlApiPlaytestingHumanWithdrawalResponseSchema>;

const humanQuarantineEntrySchema = z
    .object({
        responseIds: nonEmptyStringListSchema,
        instrument: nonEmptyStringSchema,
        reason: z.literal("duplicate-participant-episode-instrument")
    })
    .readonly();

const preferenceQuarantineEntrySchema = z
    .object({
        responseIds: nonEmptyStringListSchema,
        buildAId: nonEmptyStringSchema,
        buildBId: nonEmptyStringSchema,
        reason: z.literal("duplicate-participant-pair-preference")
    })
    .readonly();

export const controlApiPlaytestingHumanQuarantinesResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_HUMAN_QUARANTINES_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        studyId: nonEmptyStringSchema,
        quarantines: z.array(humanQuarantineEntrySchema).readonly(),
        preferenceQuarantines: z.array(preferenceQuarantineEntrySchema).readonly()
    })
    .readonly();

export type ControlApiPlaytestingHumanQuarantinesResponse = z.infer<typeof controlApiPlaytestingHumanQuarantinesResponseSchema>;

export const controlApiPlaytestingHumanStudyRegistrationResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_HUMAN_STUDY_REGISTRATION_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        studyId: nonEmptyStringSchema,
        approved: z.literal(true),
        idempotent: z.boolean()
    })
    .readonly();

export type ControlApiPlaytestingHumanStudyRegistrationResponse = z.infer<typeof controlApiPlaytestingHumanStudyRegistrationResponseSchema>;

/**
Resource names exposed by the authenticated Playtesting API.
*/
export const CONTROL_API_PLAYTESTING_RESOURCES = [
    "batches",
    "episodes",
    "findings",
    "human-studies",
    "benchmarks",
    "experiments",
    "comparisons"
] as const;

export const controlApiPlaytestingResourceSchema = z.enum(CONTROL_API_PLAYTESTING_RESOURCES);

export type ControlApiPlaytestingResource = z.infer<typeof controlApiPlaytestingResourceSchema>;

type ControlApiPlaytestingEntityMap = {
    readonly batches: PlaytestBatch;
    readonly episodes: PlaytestEpisode;
    readonly findings: PlaytestFinding;
    readonly "human-studies": HumanPlaytestStudy;
    readonly benchmarks: PlaytestBenchmark;
    readonly experiments: PlaytestExperiment;
    readonly comparisons: PlaytestComparison;
};

const RESOURCE_SCHEMAS: Readonly<Record<ControlApiPlaytestingResource, string>> = {
    batches: PLAYTESTS_BATCH_SCHEMA,
    episodes: PLAYTESTS_EPISODE_SCHEMA,
    findings: "",
    "human-studies": "autodev-playtest-human-study-v1",
    benchmarks: PLAYTESTS_BENCHMARK_SCHEMA,
    experiments: PLAYTESTS_EXPERIMENT_SCHEMA,
    comparisons: PLAYTESTS_COMPARISON_SCHEMA
};

function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function isCount(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hasRecordSchema(value: unknown, resource: ControlApiPlaytestingResource): value is Record<string, unknown> {
    if (!isRecord(value)) return false;
    const expectedSchema = RESOURCE_SCHEMAS[resource];
    return expectedSchema === "" || value.schema === expectedSchema;
}

function isValidBatchRecord(value: Record<string, unknown>, workspaceId: string): boolean {
    const batch = value as unknown as PlaytestBatch;
    return batch.workspaceId === workspaceId && isNonEmptyString(batch.batchId) && isCount(batch.revision) && isCount(batch.counts?.assigned);
}

function isValidEpisodeRecord(value: Record<string, unknown>, workspaceId: string): boolean {
    const episode = playtestEpisodeSchema.safeParse(value);
    return episode.success && episode.data.identity.workspaceId === workspaceId;
}

function isValidPlaytestRecord<R extends ControlApiPlaytestingResource>(
    value: unknown,
    resource: R,
    workspaceId: string
): value is ControlApiPlaytestingEntityMap[R] {
    if (!hasRecordSchema(value, resource)) return false;
    switch (resource) {
        case "batches": {
            return isValidBatchRecord(value, workspaceId);
        }
        case "episodes": {
            return isValidEpisodeRecord(value, workspaceId);
        }
        case "findings": {
            const finding = value as unknown as PlaytestFinding;
            return (
                isNonEmptyString(finding.findingId) &&
                isNonEmptyString(finding.title) &&
                isCount(finding.version) &&
                (finding.affectedEpisodes === null || isCount(finding.affectedEpisodes)) &&
                (finding.totalEligibleEpisodes === null || isCount(finding.totalEligibleEpisodes)) &&
                (finding.affectedOpportunities === null || isCount(finding.affectedOpportunities)) &&
                (finding.totalEligibleOpportunities === null || isCount(finding.totalEligibleOpportunities)) &&
                Array.isArray(finding.evidenceRefs)
            );
        }
        case "human-studies": {
            const study = value as unknown as HumanPlaytestStudy;
            return (
                study.workspaceId === workspaceId &&
                isNonEmptyString(study.studyId) &&
                isCount(study.version) &&
                isNonEmptyString(study.instrumentVersion) &&
                !("participantId" in value) &&
                !("responses" in value)
            );
        }
        case "benchmarks": {
            const benchmark = value as unknown as PlaytestBenchmark;
            return benchmark.workspaceId === workspaceId && isNonEmptyString(benchmark.benchmarkId) && isCount(benchmark.version);
        }
        case "experiments": {
            const experiment = value as unknown as PlaytestExperiment;
            return experiment.workspaceId === workspaceId && isNonEmptyString(experiment.experimentId) && isNonEmptyString(experiment.candidateBuild);
        }
        case "comparisons": {
            const comparison = value as unknown as PlaytestComparison;
            return comparison.workspaceId === workspaceId && isNonEmptyString(comparison.comparisonId) && isCount(comparison.revision);
        }
        default: {
            return false;
        }
    }
}

export function controlApiPlaytestingPageResponseSchema<R extends ControlApiPlaytestingResource>(resource: R) {
    const rowSchema = z.custom<ControlApiPlaytestingEntityMap[R]>();
    const pageSchema = z
        .object({
            rows: z.array(rowSchema).readonly(),
            total: nonNegativeIntSchema,
            nextCursor: nonEmptyStringSchema.nullable()
        })
        .readonly();
    return z
        .object({
            schema: z.literal(CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID),
            workspaceId: workspaceIdSchema,
            resource: z.literal(resource),
            readOnly: z.literal(true),
            page: pageSchema
        })
        .readonly()
        .refine(
            (data) => data.page.rows.every((row) => isValidPlaytestRecord(row, resource, data.workspaceId)),
            "Every page row must satisfy the Playtesting resource contract for the declared workspace."
        );
}

/**
The Playtesting page response contract, read out of the schema that validates it.

The schema owns the shape, so a Runtime or Console consumer reads the type
from the same contract the Control API publishes and cannot drift from it.
*/
export type ControlApiPlaytestingPageResponse<R extends ControlApiPlaytestingResource = ControlApiPlaytestingResource> = z.infer<
    ReturnType<typeof controlApiPlaytestingPageResponseSchema<R>>
>;

const discoverySessionReviewArtifactSchema = z
    .strictObject({
        artifactId: nonEmptyStringSchema,
        sha256: shaHexSchema,
        bytes: nonNegativeIntSchema,
        mediaType: z.literal("application/vnd.autodev.playtest-discovery-evidence-packet+json")
    })
    .readonly();

const discoverySessionReviewHypothesisSchema = z
    .looseObject({
        hypothesisId: nonEmptyStringSchema,
        status: z.enum(["hypothesis", "not-observed"]),
        text: z.string(),
        evidenceRefs: z.array(playtestReviewEvidenceReferenceSchema).readonly()
    })
    .readonly();

const discoverySessionReviewExperimentSchema = z
    .looseObject({
        hypothesis: z.string(),
        falsifier: z.string(),
        controls: z.array(z.string()).readonly(),
        budget: z.string(),
        evidenceRefs: z.array(playtestReviewEvidenceReferenceSchema).readonly()
    })
    .readonly();

/**
The deterministic observational measures Core computed over a review's
episodes.
*/
const playtestObservationalMeasureSchema = z
    .strictObject({
        measureId: nonEmptyStringSchema,
        family: z.enum(PLAYTEST_MEASURE_FAMILIES),
        label: z.string(),
        numeratorUnit: z.enum(PLAYTEST_MEASURE_NUMERATOR_UNITS),
        denominatorUnit: z.enum(PLAYTEST_MEASURE_DENOMINATOR_UNITS),
        numerator: z.number().nonnegative().nullable(),
        denominator: z.number().nonnegative().nullable(),
        missingEpisodes: nonNegativeIntSchema,
        status: z.enum(["observed", "unobserved"]),
        unobservedReason: z.string().nullable()
    })
    .readonly();

export const controlApiPlaytestingObservationalMeasuresSchema = z
    .strictObject({
        version: z.literal(PLAYTEST_OBSERVATIONAL_MEASURES_VERSION),
        episodes: nonNegativeIntSchema,
        measures: z.array(playtestObservationalMeasureSchema).readonly()
    })
    .readonly();

const discoverySessionReviewSchema: z.ZodType<PlaytestDiscoverySessionReview> = z
    .strictObject({
        schema: z.literal(PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA),
        analysisKind: z.literal("discovery"),
        reviewId: nonEmptyStringSchema,
        version: z.number().int().positive(),
        workspaceId: nonEmptyStringSchema,
        episodes: z
            .array(z.strictObject({ batchId: nonEmptyStringSchema, episodeId: nonEmptyStringSchema }).readonly())
            .min(1)
            .readonly(),
        supersedes: z.string().nullable(),
        evidencePacket: z
            .strictObject({
                packetId: nonEmptyStringSchema,
                artifact: discoverySessionReviewArtifactSchema
            })
            .readonly(),
        authorRole: z.literal("playtest-analyst"),
        authorId: nonEmptyStringSchema,
        measurementVersion: nonEmptyStringSchema,
        chronologicalSummary: z.string(),
        observations: z.array(discoverySessionReviewHypothesisSchema).readonly(),
        interpretations: z.array(discoverySessionReviewHypothesisSchema).readonly(),
        alternativeExplanations: z.array(discoverySessionReviewHypothesisSchema).readonly(),
        crossSessionContext: z.array(discoverySessionReviewHypothesisSchema).readonly(),
        experiments: z.array(discoverySessionReviewExperimentSchema).readonly(),
        measures: controlApiPlaytestingObservationalMeasuresSchema.nullable(),
        evidenceRefs: z.array(playtestEvidenceLocatorSchema).readonly(),
        createdAt: z.string(),
        status: z.enum(REVIEW_CLAIM_STATUS_VALUES)
    })
    .readonly()
    .superRefine((value, context) => {
        try {
            assertPlaytestDiscoverySessionReview(value);
        } catch (error) {
            context.addIssue({
                code: "custom",
                message: error instanceof Error ? error.message : "Discovery session review is malformed."
            });
        }
    });

/**
What was launched and for which player, from the frozen assignment manifest.
*/
export const controlApiPlaytestingEpisodeLaunchSchema = z
    .strictObject({
        source: playtestRecordedLaunchSourceSchema,
        grant: playtestGrantReferenceSchema.nullable(),
        persona: z.enum(PLAYTEST_PERSONAS).nullable(),
        areasOfFocus: z
            .string()
            .refine((value) => value.length > 0 && value.length <= 2000)
            .nullable()
    })
    .readonly();

export type ControlApiPlaytestingEpisodeLaunch = z.infer<typeof controlApiPlaytestingEpisodeLaunchSchema>;

const nullableLatestDiscoveryReviewSchema = discoverySessionReviewSchema.nullable();

export const controlApiPlaytestingEpisodeDetailResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_PLAYTESTING_DETAIL_SCHEMA_ID),
        workspaceId: workspaceIdSchema,
        resource: z.literal("episode"),
        readOnly: z.literal(true),
        record: playtestEpisodeSchema,
        latestDiscoveryReview: nullableLatestDiscoveryReviewSchema,
        launch: controlApiPlaytestingEpisodeLaunchSchema
    })
    .readonly()
    .refine((data) => {
        if (!isValidPlaytestRecord(data.record, "episodes", data.workspaceId)) {
            return false;
        }
        const episode = data.record;
        if (
            data.latestDiscoveryReview !== null &&
            (data.latestDiscoveryReview.workspaceId !== data.workspaceId ||
                data.latestDiscoveryReview.episodes.every((reviewed) => reviewed.episodeId !== episode.episodeId))
        ) {
            return false;
        }
        const { source, grant, persona } = data.launch;
        return (
            canonicalPlaytestJson({ source, grant, persona }) ===
            canonicalPlaytestJson({ source: episode.launchSource, grant: episode.grant, persona: episode.persona })
        );
    }, "Episode detail must satisfy episode, review and launch invariants.");

export type ControlApiPlaytestingEpisodeDetailResponse = z.infer<typeof controlApiPlaytestingEpisodeDetailResponseSchema>;

const WHITESPACE_PATTERN = /\s/u;

function isCanonicalBase64(value: string): boolean {
    if (value.length % 4 !== 0 || WHITESPACE_PATTERN.test(value)) return false;
    try {
        return btoa(atob(value)) === value;
    } catch {
        return false;
    }
}

export const controlApiPlaytestingWindowReadOutputSchema = z.object({
    artifactId: z.string().min(1),
    sourceSha256: z.string().regex(/^[a-f\d]{64}$/iu),
    contentSha256: z.string().regex(/^[a-f\d]{64}$/iu),
    bytes: nonNegativeIntSchema,
    fromStep: nonNegativeIntSchema,
    toStep: nonNegativeIntSchema,
    lineCount: nonNegativeIntSchema,
    bytesBase64: z.string().refine(isCanonicalBase64)
});

export type PlaytestingReadWindowOutput = z.infer<typeof controlApiPlaytestingWindowReadOutputSchema>;
