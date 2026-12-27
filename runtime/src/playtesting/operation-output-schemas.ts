import {
    assertPlaytestDiscoveryEvidencePacket,
    assertPlaytestDiscoverySessionReview,
    controlApiPlaytestingActiveRunsOperationOutputSchema,
    controlApiPlaytestingObservationalMeasuresSchema,
    controlApiPlaytestingPageResponseSchema,
    controlApiPlaytestingRunCancellationOperationOutputSchema,
    controlApiPlaytestingRunRecordSchema,
    controlApiPlaytestingRunRequestLookupOperationOutputSchema,
    controlApiPlaytestingRunStartedOperationOutputSchema,
    PLAYTEST_OBSERVATIONAL_MEASURES_VERSION,
    PLAYTEST_PERSONAS,
    playtestArtifactReferenceSchema,
    playtestEvidenceLocatorSchema,
    playtestExecutionProvenanceSchema,
    playtestFindingSchema,
    playtestGrantReferenceSchema,
    type PlaytestIssueDraft,
    playtestJsonValueSchema as jsonValueSchema,
    playtestPlayerDebriefSchema,
    playtestPlayerIdentitySchema,
    playtestRecordedLaunchSourceSchema,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA,
    PLAYTESTS_DISCOVERY_OMISSION_REASONS,
    PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
    PLAYTESTS_EPISODE_STATES,
    PLAYTESTS_EPISODE_TERMINATION_REASONS,
    PLAYTESTS_GAME_OUTCOMES,
    PLAYTESTS_ISSUE_DRAFT_SCHEMA,
    PLAYTESTS_MISSING_REASONS,
    PLAYTESTS_SEVERITIES
} from "@simulatorlife/autodev-core";
import { z } from "incur";

import {
    type PlaytestActiveRunSummary,
    type PlaytestRunCancellationResult,
    type PlaytestRunRequestLookup,
    type PlaytestRunStartReceipt,
    type PlaytestRunStatus
} from "./run-control.ts";

const PLAYTEST_ANALYST_ROLE = "playtest-analyst" as const;

const nonEmptyStringSchema = z.string().min(1);
const nonNegativeIntegerSchema = z.number().int().nonnegative();
const finiteNumberSchema = z.number();
const readonlyArray = <Schema extends z.ZodType>(schema: Schema) => z.array(schema).readonly();

export const playtestIssueDraftOutputSchema: z.ZodType<PlaytestIssueDraft> = z.object({
    schema: z.literal(PLAYTESTS_ISSUE_DRAFT_SCHEMA),
    workspaceId: nonEmptyStringSchema,
    findingId: nonEmptyStringSchema,
    findingVersion: nonNegativeIntegerSchema,
    title: nonEmptyStringSchema,
    body: nonEmptyStringSchema
});

const evidenceTraceEventOutputSchema = z.object({
    eventId: nonEmptyStringSchema,
    type: nonEmptyStringSchema,
    phaseId: z.string().nullable(),
    revision: nonNegativeIntegerSchema
});

const omittedEvidenceWindowOutputSchema = z.object({
    startStep: nonNegativeIntegerSchema,
    endStep: nonNegativeIntegerSchema,
    reason: z.enum(["ordinary-sampling", "packet-budget"])
});

const omittedEvidenceArtifactOutputSchema = z.object({
    kind: z.literal("frame"),
    artifactId: nonEmptyStringSchema,
    step: nonNegativeIntegerSchema,
    reason: z.enum(["missing", "expired", "invalid-reference", "unsupported-media", "step-not-selected"])
});

const suppliedEvidenceArtifactOutputSchema = z.object({
    kind: z.enum(["trace", "frame"]),
    artifactId: nonEmptyStringSchema,
    sha256: z.string().regex(/^[a-f0-9]{64}$/iu)
});

const discoveryObservationNoteOutputSchema = z.object({
    noteId: nonEmptyStringSchema,
    step: nonNegativeIntegerSchema,
    label: nonEmptyStringSchema,
    detail: z.string()
});

const discoveryActionReceiptOutputSchema = z.object({
    receiptId: nonEmptyStringSchema,
    step: nonNegativeIntegerSchema,
    observationId: nonEmptyStringSchema,
    status: z.enum(["dispatched", "refused"]),
    refusalReason: z.string().nullable(),
    selectedActionId: z.string().nullable(),
    inputKind: z.enum(["semantic-control", "screenshot-coordinate", "safe-key", "no-input"]),
    controlId: z.string().nullable(),
    safeKey: z.string().nullable(),
    coordinates: z.object({ x: finiteNumberSchema, y: finiteNumberSchema }).nullable(),
    intention: z.string(),
    predictedVisibleEffect: z.string(),
    visibleConsequence: jsonValueSchema,
    receivedAt: nonEmptyStringSchema
});

const discoveryControlOutputSchema = z.object({
    controlId: nonEmptyStringSchema,
    role: nonEmptyStringSchema,
    name: z.string(),
    enabled: z.boolean()
});

const discoveryVisibleStateOutputSchema = z.object({
    capturedAt: nonEmptyStringSchema,
    viewport: z.object({ width: finiteNumberSchema, height: finiteNumberSchema, deviceScaleFactor: finiteNumberSchema }).nullable(),
    privacyState: z.enum(["clear", "redacted"]),
    phase: z.string().nullable(),
    progress: jsonValueSchema,
    warnings: readonlyArray(z.string()),
    controls: readonlyArray(discoveryControlOutputSchema),
    observedControlCount: nonNegativeIntegerSchema,
    omittedControlCount: nonNegativeIntegerSchema,
    truncatedNameCount: nonNegativeIntegerSchema
});

const discoveryStepEvidenceOutputSchema = z.object({
    step: nonNegativeIntegerSchema,
    phaseId: z.string().nullable(),
    observationVisibility: z.enum(["structured", "visual-only"]),
    visibleObservation: discoveryVisibleStateOutputSchema,
    selectedActionId: z.string().nullable(),
    legalActionIds: readonlyArray(z.string()),
    preActionPrediction: z.object({ intention: z.string(), predictedVisibleEffect: z.string() }).nullable(),
    authoritativeOutcome: jsonValueSchema,
    actionReceipt: discoveryActionReceiptOutputSchema.nullable(),
    observationNotes: readonlyArray(discoveryObservationNoteOutputSchema),
    frameIds: readonlyArray(z.string())
});

const discoveryWindowStepOutputSchema = z.object({
    step: nonNegativeIntegerSchema,
    phaseId: z.string().nullable(),
    events: readonlyArray(evidenceTraceEventOutputSchema),
    frameRefs: readonlyArray(playtestEvidenceLocatorSchema)
});

const discoveryEvidenceWindowOutputSchema = z.object({
    startStep: nonNegativeIntegerSchema,
    endStep: nonNegativeIntegerSchema,
    selectionReasons: readonlyArray(z.enum(["event-bearing-step", "terminal", "ordinary-sample"])),
    steps: readonlyArray(discoveryWindowStepOutputSchema)
});

const discoveryPacketFrameOutputSchema = z.object({
    frameId: nonEmptyStringSchema,
    step: nonNegativeIntegerSchema,
    frameIndex: nonNegativeIntegerSchema,
    sha256: z.string().regex(/^[a-f0-9]{64}$/iu),
    capturedAt: nonEmptyStringSchema,
    captureWidthPx: nonNegativeIntegerSchema,
    captureHeightPx: nonNegativeIntegerSchema,
    visibleStateRef: z.string().nullable(),
    reason: z.enum(["captured", "redacted", "expired"]),
    redactedSurfaces: readonlyArray(z.string())
});

const omittedDiscoveryPacketFrameOutputSchema = z.object({
    frameId: nonEmptyStringSchema,
    step: nonNegativeIntegerSchema,
    reason: z.enum(PLAYTESTS_DISCOVERY_OMISSION_REASONS)
});

const discoveryPacketEpisodeOutputSchema = z.object({
    batchId: nonEmptyStringSchema,
    episodeId: nonEmptyStringSchema,
    episodeRevision: nonNegativeIntegerSchema,
    assignmentId: nonEmptyStringSchema,
    areasOfFocus: z.string().nullable(),
    launch: z.object({
        source: playtestRecordedLaunchSourceSchema,
        grant: playtestGrantReferenceSchema.nullable(),
        persona: z.enum(PLAYTEST_PERSONAS).nullable()
    }),
    player: playtestPlayerIdentitySchema.nullable(),
    model: z.object({
        modelId: z.string().nullable(),
        modelRevision: z.string().nullable(),
        promptHash: z.string().nullable()
    }),
    observationMode: z.literal("browser"),
    executionProvenance: playtestExecutionProvenanceSchema,
    outcome: z.enum(PLAYTESTS_GAME_OUTCOMES),
    episodeStatus: z.enum(PLAYTESTS_EPISODE_STATES),
    termination: z.object({
        reason: z.enum(PLAYTESTS_EPISODE_TERMINATION_REASONS),
        step: nonNegativeIntegerSchema.nullable()
    }),
    completeness: z.enum(["complete", "partial", "unknown"]),
    missingReasons: readonlyArray(z.enum(PLAYTESTS_MISSING_REASONS)),
    sourceStepCount: nonNegativeIntegerSchema,
    chronologicalSummary: z.string(),
    traceArtifactId: nonEmptyStringSchema,
    stepEvidence: readonlyArray(discoveryStepEvidenceOutputSchema),
    frames: readonlyArray(discoveryPacketFrameOutputSchema),
    omittedFrames: readonlyArray(omittedDiscoveryPacketFrameOutputSchema),
    selectedWindows: readonlyArray(discoveryEvidenceWindowOutputSchema),
    omittedWindows: readonlyArray(omittedEvidenceWindowOutputSchema),
    omittedArtifacts: readonlyArray(omittedEvidenceArtifactOutputSchema),
    suppliedArtifacts: readonlyArray(suppliedEvidenceArtifactOutputSchema),
    playerSelfReport: playtestPlayerDebriefSchema
});

const discoveryPacketMeasureValueOutputSchema = z.object({
    measureId: nonEmptyStringSchema,
    numerator: z.number().nonnegative().nullable(),
    denominator: z.number().nonnegative().nullable(),
    missingEpisodes: nonNegativeIntegerSchema,
    status: z.enum(["observed", "unobserved"]),
    unobservedReason: z.string().nullable()
});

const discoveryPacketMeasuresOutputSchema = z.object({
    version: z.literal(PLAYTEST_OBSERVATIONAL_MEASURES_VERSION),
    episodes: nonNegativeIntegerSchema,
    values: readonlyArray(discoveryPacketMeasureValueOutputSchema)
});

const discoveryPacketOutputSchema = z
    .object({
        schema: z.literal(PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA),
        packetId: nonEmptyStringSchema,
        packetHash: z.string().regex(/^[a-f0-9]{64}$/iu),
        analysisKind: z.literal("discovery"),
        workspaceId: nonEmptyStringSchema,
        episodes: readonlyArray(discoveryPacketEpisodeOutputSchema),
        measures: discoveryPacketMeasuresOutputSchema,
        visibleEvidenceOnly: z.literal(true),
        measurementVersion: nonEmptyStringSchema,
        tokenBudget: nonNegativeIntegerSchema,
        generatedAt: nonEmptyStringSchema
    })
    .superRefine((packet, context) => {
        try {
            assertPlaytestDiscoveryEvidencePacket(packet);
        } catch {
            context.addIssue({ code: "custom", message: "The discovery packet must satisfy its versioned evidence contract." });
        }
    });

export const playtestRunStartedOutputSchema: z.ZodType<PlaytestRunStartReceipt> = controlApiPlaytestingRunStartedOperationOutputSchema;

export const playtestActiveRunsOutputSchema: z.ZodType<{ readonly runs: readonly PlaytestActiveRunSummary[] }> =
    controlApiPlaytestingActiveRunsOperationOutputSchema;

export const playtestRunRequestLookupOutputSchema: z.ZodType<PlaytestRunRequestLookup> = controlApiPlaytestingRunRequestLookupOperationOutputSchema;

export const playtestRunStatusOutputSchema: z.ZodType<PlaytestRunStatus> = controlApiPlaytestingRunRecordSchema;

export const playtestRunCancellationOutputSchema: z.ZodType<PlaytestRunCancellationResult> =
    controlApiPlaytestingRunCancellationOperationOutputSchema;

export const playtestEpisodePageOutputSchema = controlApiPlaytestingPageResponseSchema("episodes");

export const playtestEvidencePacketPreparationOutputSchema = z.object({
    packet: discoveryPacketOutputSchema,
    packetArtifact: playtestArtifactReferenceSchema
});

export const playtestDiscoverySessionReviewOutputSchema = z
    .object({
        schema: z.literal(PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA),
        analysisKind: z.literal("discovery"),
        reviewId: nonEmptyStringSchema,
        version: z.number().int().positive(),
        workspaceId: nonEmptyStringSchema,
        episodes: readonlyArray(z.object({ batchId: nonEmptyStringSchema, episodeId: nonEmptyStringSchema })),
        supersedes: z.string().nullable(),
        evidencePacket: z.object({ packetId: nonEmptyStringSchema, artifact: playtestArtifactReferenceSchema }),
        authorRole: z.literal(PLAYTEST_ANALYST_ROLE),
        authorId: nonEmptyStringSchema,
        measurementVersion: nonEmptyStringSchema,
        chronologicalSummary: z.string(),
        observations: readonlyArray(jsonValueSchema),
        interpretations: readonlyArray(jsonValueSchema),
        alternativeExplanations: readonlyArray(jsonValueSchema),
        crossSessionContext: readonlyArray(jsonValueSchema),
        experiments: readonlyArray(jsonValueSchema),
        measures: controlApiPlaytestingObservationalMeasuresSchema.nullable(),
        evidenceRefs: readonlyArray(playtestEvidenceLocatorSchema),
        createdAt: nonEmptyStringSchema,
        status: z.enum(["hypothesis", "not observed"])
    })
    .superRefine((review, context) => {
        try {
            assertPlaytestDiscoverySessionReview(review);
        } catch {
            context.addIssue({ code: "custom", message: "The discovery review must satisfy Core invariants." });
        }
    });

const triagedFindingOutputSchema = z.object({
    rank: z.number().int().positive(),
    finding: playtestFindingSchema,
    effectiveSeverity: z.enum(PLAYTESTS_SEVERITIES),
    priorityScoreKey: nonEmptyStringSchema,
    explanation: z.string(),
    override: z
        .object({
            findingId: nonEmptyStringSchema,
            author: nonEmptyStringSchema,
            reason: nonEmptyStringSchema,
            forcedSeverity: z.enum(PLAYTESTS_SEVERITIES)
        })
        .nullable()
});

export const playtestFindingTriageOutputSchema = z.object({
    ranked: readonlyArray(triagedFindingOutputSchema),
    examinedFindings: nonNegativeIntegerSchema,
    rankedFindings: nonNegativeIntegerSchema,
    nextCursor: z.string().nullable(),
    overridesNotInPage: readonlyArray(nonEmptyStringSchema),
    persisted: z.literal(false)
});

export {
    controlApiPlaytestingCapabilitiesOperationOutputSchema as playtestCapabilitiesOutputSchema,
    controlApiPlaytestingEpisodeDetailResponseSchema as playtestEpisodeReadOutputSchema
} from "@simulatorlife/autodev-core";
