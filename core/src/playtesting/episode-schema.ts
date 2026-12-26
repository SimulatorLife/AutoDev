/**
Structural Zod contracts for persisted PlaytestEpisode values and their
versioned nested evidence records.
*/
import { z } from "zod";

import {
    assertPlaytestHighlightClips,
    PLAYTEST_HIGHLIGHT_MEDIA_TYPE,
    PLAYTEST_HIGHLIGHT_REASONS,
    type PlaytestEpisode,
    type PlaytestHighlightClip,
    PLAYTESTS_GAME_OUTCOMES,
    PLAYTESTS_REPLAY_STATUSES
} from "./artifacts.ts";
import { type PlaytestArtifactReference, playtestEvidenceLocatorSchema } from "./evidence-locator.ts";
import {
    assertPlaytestEpisodeIdentity,
    assertPlaytestEpisodeModeFacts,
    assertPlaytestExecutionProvenance,
    PLAYTEST_EXECUTION_ACTION_SOURCES,
    PLAYTEST_EXECUTION_CHECKOUT_STATES,
    PLAYTEST_EXECUTION_OBSERVATION_SOURCES,
    PLAYTEST_EXECUTION_REVISION_CONFIDENCE,
    PLAYTEST_EXECUTION_SOURCE_KINDS,
    type PlaytestExecutionProvenance
} from "./execution-provenance.ts";
import { playtestLaunchReceiptSchema } from "./launch-receipt-schema.ts";
import { PLAYTEST_EXECUTION_MODES, PLAYTEST_PERSONAS } from "./launch-request.ts";
import { playtestGrantReferenceSchema, playtestRecordedLaunchSourceSchema } from "./launch-request-schema.ts";
import {
    PLAYTEST_PLAYER_CHECKPOINT_SCHEMA,
    PLAYTEST_PLAYER_DEBRIEF_ABSENT_REASONS,
    PLAYTEST_PLAYER_DEBRIEF_PARTIAL_REASONS,
    PLAYTEST_PLAYER_DEBRIEF_PENDING_REASONS,
    PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
    PLAYTEST_PLAYER_DEBRIEF_UNAVAILABLE_REASONS,
    PLAYTEST_PLAYER_FOCUS_INTERPRETATION_SCHEMA,
    PLAYTEST_PLAYER_FOCUS_OUTCOMES,
    type PlaytestPlayerDebriefV1
} from "./player-debrief.ts";
import { PLAYTESTS_EPISODE_SCHEMA, PLAYTESTS_EPISODE_STATES, PLAYTESTS_EPISODE_TERMINATION_REASONS, PLAYTESTS_MISSING_REASONS } from "./types.ts";

const nonEmptyStringSchema = z.string().refine((value) => value.trim().length > 0);
const nonNegativeIntegerSchema = z.number().int().nonnegative();

const playerEvidenceReferenceSchema = z
    .strictObject({
        kind: z.literal("frame"),
        id: nonEmptyStringSchema,
        step: nonNegativeIntegerSchema,
        frameIndex: nonNegativeIntegerSchema
    })
    .readonly();

const playerDebriefSourceSchema = z
    .strictObject({
        authorRole: z.enum(["player", "supervising-director"]),
        policyId: z.literal("smart-direct"),
        policyVersion: nonEmptyStringSchema,
        modelId: nonEmptyStringSchema,
        modelVersion: z.string().nullable()
    })
    .readonly();

const playerCheckpointSchema = z
    .strictObject({
        schema: z.literal(PLAYTEST_PLAYER_CHECKPOINT_SCHEMA),
        intention: z.string(),
        predictedVisibleEffect: z.string(),
        evidence: playerEvidenceReferenceSchema
    })
    .readonly();

const playerFocusInterpretationSchema = z
    .strictObject({
        schema: z.literal(PLAYTEST_PLAYER_FOCUS_INTERPRETATION_SCHEMA),
        requestedFocus: z.string().nullable(),
        objective: z.string().nullable(),
        inScope: z.array(z.string()).readonly(),
        forbiddenScope: z.array(z.string()).readonly(),
        stopCriteria: z.array(z.string()).readonly(),
        outcome: z.enum(PLAYTEST_PLAYER_FOCUS_OUTCOMES),
        assessmentSource: z.literal("smart-direct-self-report"),
        evidence: z.array(playerEvidenceReferenceSchema).readonly()
    })
    .readonly();

export const playtestPlayerDebriefSchema: z.ZodType<PlaytestPlayerDebriefV1> = z
    .discriminatedUnion("status", [
        z
            .strictObject({
                schema: z.literal(PLAYTEST_PLAYER_DEBRIEF_SCHEMA),
                status: z.literal("absent"),
                reason: z.enum(PLAYTEST_PLAYER_DEBRIEF_ABSENT_REASONS)
            })
            .readonly(),
        z
            .strictObject({
                schema: z.literal(PLAYTEST_PLAYER_DEBRIEF_SCHEMA),
                status: z.literal("pending"),
                reason: z.enum(PLAYTEST_PLAYER_DEBRIEF_PENDING_REASONS)
            })
            .readonly(),
        z
            .strictObject({
                schema: z.literal(PLAYTEST_PLAYER_DEBRIEF_SCHEMA),
                status: z.literal("not-applicable"),
                reason: z.literal("non-reflective-policy")
            })
            .readonly(),
        z
            .strictObject({
                schema: z.literal(PLAYTEST_PLAYER_DEBRIEF_SCHEMA),
                status: z.literal("unavailable"),
                reason: z.enum(PLAYTEST_PLAYER_DEBRIEF_UNAVAILABLE_REASONS)
            })
            .readonly(),
        z
            .strictObject({
                schema: z.literal(PLAYTEST_PLAYER_DEBRIEF_SCHEMA),
                status: z.literal("partial"),
                reason: z.enum(PLAYTEST_PLAYER_DEBRIEF_PARTIAL_REASONS),
                source: playerDebriefSourceSchema,
                checkpoint: playerCheckpointSchema
            })
            .readonly(),
        z
            .strictObject({
                schema: z.literal(PLAYTEST_PLAYER_DEBRIEF_SCHEMA),
                status: z.literal("complete"),
                source: playerDebriefSourceSchema,
                focusInterpretation: playerFocusInterpretationSchema,
                summary: z.string()
            })
            .readonly()
    ])
    .readonly();

export const playtestExecutionProvenanceSchema: z.ZodType<PlaytestExecutionProvenance> = z
    .looseObject({
        mode: z.enum(PLAYTEST_EXECUTION_MODES),
        source: z
            .looseObject({
                kind: z.enum(PLAYTEST_EXECUTION_SOURCE_KINDS),
                repository: z.string().nullable(),
                revision: z.string().nullable(),
                revisionConfidence: z.enum(PLAYTEST_EXECUTION_REVISION_CONFIDENCE),
                checkoutState: z.enum(PLAYTEST_EXECUTION_CHECKOUT_STATES),
                artifactFingerprint: z.string().nullable()
            })
            .readonly(),
        observationSource: z.enum(PLAYTEST_EXECUTION_OBSERVATION_SOURCES),
        actionSource: z.enum(PLAYTEST_EXECUTION_ACTION_SOURCES)
    })
    .readonly()
    .superRefine((provenance, context) => {
        try {
            assertPlaytestExecutionProvenance(provenance);
        } catch {
            context.addIssue({ code: "custom", message: "Execution provenance must satisfy the canonical Playtesting contract." });
        }
    });

export const playtestEpisodeIdentitySchema = z
    .looseObject({
        workspaceId: nonEmptyStringSchema,
        repository: z.string().nullable(),
        buildSha: z.string().nullable(),
        gameBuild: z.string().nullable(),
        policyId: nonEmptyStringSchema,
        policyVersion: nonEmptyStringSchema,
        modelId: z.string().nullable(),
        modelRevision: z.string().nullable(),
        observationSchemaHash: nonEmptyStringSchema,
        actionSchemaHash: nonEmptyStringSchema,
        eventSchemaHash: nonEmptyStringSchema,
        runtimeVersion: nonEmptyStringSchema,
        environmentHash: nonEmptyStringSchema
    })
    .readonly();

export const playtestArtifactReferenceSchema = z
    .object({
        artifactId: nonEmptyStringSchema,
        sha256: z.string().regex(/^[a-f\d]{64}$/iu),
        bytes: nonNegativeIntegerSchema,
        mediaType: nonEmptyStringSchema,
        revision: nonNegativeIntegerSchema.optional()
    })
    .readonly() as unknown as z.ZodType<PlaytestArtifactReference>;

const highlightClipSchema: z.ZodType<PlaytestHighlightClip> = z
    .object({
        id: nonEmptyStringSchema,
        mediaType: z.literal(PLAYTEST_HIGHLIGHT_MEDIA_TYPE),
        sha256: z.string().regex(/^[a-f\d]{64}$/iu),
        bytes: nonNegativeIntegerSchema,
        title: nonEmptyStringSchema,
        reason: z.enum(PLAYTEST_HIGHLIGHT_REASONS),
        startStep: nonNegativeIntegerSchema,
        endStep: nonNegativeIntegerSchema,
        frameCount: nonNegativeIntegerSchema,
        durationMs: nonNegativeIntegerSchema,
        frameIds: z.array(nonEmptyStringSchema).readonly()
    })
    .readonly();

const playtestEpisodeShapeSchema = z
    .object({
        schema: z.literal(PLAYTESTS_EPISODE_SCHEMA),
        episodeId: nonEmptyStringSchema,
        revision: nonNegativeIntegerSchema,
        batchId: nonEmptyStringSchema,
        assignmentId: nonEmptyStringSchema,
        executionProvenance: playtestExecutionProvenanceSchema,
        launchSource: playtestRecordedLaunchSourceSchema,
        grant: playtestGrantReferenceSchema.nullable(),
        persona: z.enum(PLAYTEST_PERSONAS).nullable(),
        launchReceipt: playtestLaunchReceiptSchema.nullable(),
        stuckPolicy: z
            .strictObject({
                version: nonEmptyStringSchema,
                maxUnchangedDecisions: z.number().int().positive(),
                maxUnchangedMs: z.number().int().positive()
            })
            .readonly()
            .nullable(),
        playerDebrief: playtestPlayerDebriefSchema,
        identity: playtestEpisodeIdentitySchema,
        strategy: z.string(),
        status: z.enum(PLAYTESTS_EPISODE_STATES),
        termination: z
            .object({
                reason: z.enum(PLAYTESTS_EPISODE_TERMINATION_REASONS),
                step: nonNegativeIntegerSchema.nullable()
            })
            .readonly(),
        outcome: z.enum(PLAYTESTS_GAME_OUTCOMES),
        completionCounts: z
            .object({
                assigned: nonNegativeIntegerSchema,
                started: nonNegativeIntegerSchema,
                completed: nonNegativeIntegerSchema,
                crashed: nonNegativeIntegerSchema,
                infrastructureFailed: nonNegativeIntegerSchema,
                cancelled: nonNegativeIntegerSchema,
                budgetTruncated: nonNegativeIntegerSchema,
                reviewed: nonNegativeIntegerSchema,
                eligible: nonNegativeIntegerSchema
            })
            .readonly(),
        replayStatus: z.enum(PLAYTESTS_REPLAY_STATUSES),
        trace: playtestEvidenceLocatorSchema.nullable(),
        frames: z.array(playtestEvidenceLocatorSchema).readonly(),
        highlightClips: z.array(highlightClipSchema).readonly().optional(),
        stepCount: nonNegativeIntegerSchema,
        findingIds: z.array(nonEmptyStringSchema).readonly(),
        assignedAt: nonEmptyStringSchema,
        startedAt: z.string().nullable(),
        completedAt: z.string().nullable(),
        simulationWallMs: nonNegativeIntegerSchema.nullable(),
        logicalTicks: nonNegativeIntegerSchema.nullable(),
        policyInferenceMs: nonNegativeIntegerSchema.nullable(),
        nativeDurationMs: nonNegativeIntegerSchema.nullable(),
        completeness: z.enum(["complete", "partial", "unknown"]),
        missingReasons: z.array(z.enum(PLAYTESTS_MISSING_REASONS)).readonly()
    })
    .readonly();

export const playtestEpisodeSchema = playtestEpisodeShapeSchema.superRefine((episode, context) => {
    try {
        assertPlaytestEpisodeIdentity(episode.identity, episode.executionProvenance);
        assertPlaytestEpisodeModeFacts(episode);
        if (episode.highlightClips !== undefined) {
            assertPlaytestHighlightClips(episode.highlightClips);
        }
    } catch {
        context.addIssue({ code: "custom", message: "Episode fields must satisfy the canonical Playtesting contract." });
    }
}) as unknown as z.ZodType<PlaytestEpisode>;
