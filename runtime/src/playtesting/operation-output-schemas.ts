import {
    assertPlaytestDiscoveryEvidencePacket,
    assertPlaytestDiscoverySessionReview,
    controlApiPlaytestingActiveRunsOperationOutputSchema,
    controlApiPlaytestingObservationalMeasuresSchema,
    controlApiPlaytestingPageResponseSchema,
    controlApiPlaytestingRunCancellationResponseSchema,
    controlApiPlaytestingRunRequestLookupOperationOutputSchema,
    controlApiPlaytestingRunStartedOperationOutputSchema,
    controlApiPlaytestingRunStatusResponseSchema,
    PLAYTEST_BENCHMARK_MEASURE_ROLES,
    PLAYTEST_COMPARISON_DECISIONS,
    PLAYTEST_COMPARISON_DISPOSITIONS,
    PLAYTEST_COMPARISON_MEASURE_IDS,
    PLAYTEST_COMPARISON_MODES,
    PLAYTEST_GUARDRAIL_VERDICTS,
    PLAYTEST_MEASURE_DIRECTIONS,
    PLAYTEST_OBSERVATIONAL_MEASURES_VERSION,
    PLAYTEST_PERSONAS,
    PLAYTEST_PRIMARY_VERDICTS,
    playtestArtifactReferenceSchema,
    type PlaytestBenchmark,
    type PlaytestComparison,
    playtestExecutionProvenanceSchema,
    type PlaytestExperiment,
    type PlaytestFinding,
    playtestGrantReferenceSchema,
    type PlaytestIssueDraft,
    playtestJsonValueSchema as jsonValueSchema,
    playtestPlayerDebriefSchema,
    playtestPlayerIdentitySchema,
    playtestRecordedLaunchSourceSchema,
    playtestReproductionSymptomSchema,
    PLAYTESTS_BENCHMARK_SCHEMA,
    PLAYTESTS_COMPARISON_SCHEMA,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA,
    PLAYTESTS_DISCOVERY_OMISSION_REASONS,
    PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
    PLAYTESTS_EPISODE_STATES,
    PLAYTESTS_EPISODE_TERMINATION_REASONS,
    PLAYTESTS_EXPERIMENT_SCHEMA,
    PLAYTESTS_FINDING_EVIDENCE_STATUSES,
    PLAYTESTS_FINDING_IDENTITY_SCHEMA,
    PLAYTESTS_FINDING_INVESTIGATION_STATUSES,
    PLAYTESTS_FINDING_SYMPTOM_CLASSES,
    PLAYTESTS_GAME_OUTCOMES,
    PLAYTESTS_ISSUE_DRAFT_SCHEMA,
    PLAYTESTS_LOCATOR_KINDS,
    PLAYTESTS_MISSING_REASONS,
    PLAYTESTS_SEVERITIES,
    PLAYTESTS_VERIFICATION_STAGES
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
const finiteNumberSchema = z.number().finite();
const readonlyArray = <Schema extends z.ZodType>(schema: Schema) => z.array(schema).readonly();

const evidenceLocatorOutputSchema = z.object({
    kind: z.enum(PLAYTESTS_LOCATOR_KINDS),
    id: nonEmptyStringSchema,
    step: nonNegativeIntegerSchema.exactOptional(),
    revision: nonNegativeIntegerSchema.exactOptional(),
    frameIndex: nonNegativeIntegerSchema.exactOptional(),
    phaseId: z.string().exactOptional()
});

const findingIdentityOutputSchema = z.object({
    identitySchema: z.literal(PLAYTESTS_FINDING_IDENTITY_SCHEMA),
    workspaceId: nonEmptyStringSchema,
    symptomClass: z.enum(PLAYTESTS_FINDING_SYMPTOM_CLASSES),
    signature: nonEmptyStringSchema
});

export const playtestFindingOutputSchema: z.ZodType<PlaytestFinding> = z.object({
    identity: findingIdentityOutputSchema,
    fingerprint: z.string().regex(/^[a-f\d]{64}$/iu),
    findingId: nonEmptyStringSchema,
    version: nonNegativeIntegerSchema,
    title: nonEmptyStringSchema,
    description: z.string(),
    symptom: playtestReproductionSymptomSchema,
    severity: z.enum(PLAYTESTS_SEVERITIES),
    investigationStatus: z.enum(PLAYTESTS_FINDING_INVESTIGATION_STATUSES),
    verificationStage: z.enum(PLAYTESTS_VERIFICATION_STAGES),
    evidenceStatus: z.enum(PLAYTESTS_FINDING_EVIDENCE_STATUSES),
    affectedEpisodes: nonNegativeIntegerSchema.nullable(),
    totalEligibleEpisodes: nonNegativeIntegerSchema.nullable(),
    affectedOpportunities: nonNegativeIntegerSchema.nullable(),
    totalEligibleOpportunities: nonNegativeIntegerSchema.nullable(),
    affectedCohorts: readonlyArray(z.string()),
    evidenceRefs: readonlyArray(evidenceLocatorOutputSchema),
    issueRefs: readonlyArray(z.string()),
    lastVerifiedBuild: z.string().nullable(),
    nextReviewAt: z.string().nullable()
});

export const playtestIssueDraftOutputSchema: z.ZodType<PlaytestIssueDraft> = z.object({
    schema: z.literal(PLAYTESTS_ISSUE_DRAFT_SCHEMA),
    workspaceId: nonEmptyStringSchema,
    findingId: nonEmptyStringSchema,
    findingVersion: nonNegativeIntegerSchema,
    title: nonEmptyStringSchema,
    body: nonEmptyStringSchema
});

const benchmarkReferenceOutputSchema = z.object({
    benchmarkId: nonEmptyStringSchema,
    version: nonNegativeIntegerSchema,
    contentHash: z.string().regex(/^[a-f\d]{64}$/u)
});
const benchmarkMeasureOutputShape = {
    measureId: z.enum(PLAYTEST_COMPARISON_MEASURE_IDS),
    role: z.enum(PLAYTEST_BENCHMARK_MEASURE_ROLES),
    direction: z.enum(PLAYTEST_MEASURE_DIRECTIONS),
    margin: finiteNumberSchema
};

const benchmarkLimitsOutputSchema = z.object({
    episodeCount: nonNegativeIntegerSchema,
    wallTimeMs: nonNegativeIntegerSchema,
    inputsPerEpisode: nonNegativeIntegerSchema,
    toolCallsPerEpisode: nonNegativeIntegerSchema.nullable(),
    modelCostUsdCentsPerEpisode: nonNegativeIntegerSchema.nullable(),
    artifactBytesPerEpisode: nonNegativeIntegerSchema,
    launchAttemptsPerEpisode: nonNegativeIntegerSchema.nullable()
});
const benchmarkModelOutputSchema = z.object({ modelId: z.string().nullable(), modelRevision: z.string().nullable() });
const benchmarkConditionsOutputSchema = z.object({
    launchKind: z.enum(["commit", "working-tree"]),
    player: playtestPlayerIdentitySchema.nullable(),
    model: benchmarkModelOutputSchema,
    limits: benchmarkLimitsOutputSchema,
    measurementVersion: nonEmptyStringSchema
});
const benchmarkPersonaOutputSchema = z.enum(PLAYTEST_PERSONAS).nullable();
const benchmarkCellOutputSchema = z.object({
    persona: benchmarkPersonaOutputSchema,
    areasOfFocus: z.string().nullable(),
    episodes: nonNegativeIntegerSchema
});
const benchmarkMeasureOutputSchema = z.object(benchmarkMeasureOutputShape);
const benchmarkPrecisionOutputSchema = z.object({
    confidenceLevel: finiteNumberSchema,
    resamples: nonNegativeIntegerSchema,
    seed: nonNegativeIntegerSchema
});
const sha256OutputSchema = z.string().regex(/^[a-f\d]{64}$/u);

export const playtestBenchmarkOutputSchema: z.ZodType<PlaytestBenchmark> = z.object({
    schema: z.literal(PLAYTESTS_BENCHMARK_SCHEMA),
    benchmarkId: nonEmptyStringSchema,
    version: nonNegativeIntegerSchema,
    workspaceId: nonEmptyStringSchema,
    referenceBuild: nonEmptyStringSchema,
    referenceBatchIds: readonlyArray(nonEmptyStringSchema),
    conditions: benchmarkConditionsOutputSchema,
    cells: readonlyArray(benchmarkCellOutputSchema),
    measures: readonlyArray(benchmarkMeasureOutputSchema),
    batchWindowMs: nonNegativeIntegerSchema,
    missingnessBound: finiteNumberSchema,
    precision: benchmarkPrecisionOutputSchema,
    createdAt: nonEmptyStringSchema,
    createdBy: nonEmptyStringSchema,
    contentHash: sha256OutputSchema
});

export const playtestExperimentOutputSchema: z.ZodType<PlaytestExperiment> = z.object({
    schema: z.literal(PLAYTESTS_EXPERIMENT_SCHEMA),
    experimentId: nonEmptyStringSchema,
    workspaceId: nonEmptyStringSchema,
    benchmark: benchmarkReferenceOutputSchema,
    candidateBuild: nonEmptyStringSchema,
    hypothesis: nonEmptyStringSchema,
    registeredAt: nonEmptyStringSchema,
    registeredBy: nonEmptyStringSchema
});

const cohortRatesOutputSchema = z.object({
    raw: finiteNumberSchema.nullable(),
    fixedWeight: finiteNumberSchema.nullable(),
    observedEpisodes: nonNegativeIntegerSchema,
    unknownCells: nonNegativeIntegerSchema
});
const comparisonArmOutputSchema = z.object({
    build: nonEmptyStringSchema,
    batchIds: readonlyArray(nonEmptyStringSchema),
    episodeIds: readonlyArray(nonEmptyStringSchema)
});

const comparisonIntervalOutputSchema = z.object({
    lower: finiteNumberSchema,
    upper: finiteNumberSchema,
    method: nonEmptyStringSchema,
    libraryVersion: nonEmptyStringSchema,
    confidenceLevel: finiteNumberSchema,
    resamples: nonNegativeIntegerSchema.nullable(),
    seed: z.string().nullable()
});
const comparisonVerdictOutputSchema = z.union([z.enum(PLAYTEST_PRIMARY_VERDICTS), z.enum(PLAYTEST_GUARDRAIL_VERDICTS)]);
const comparisonMeasureOutputSchema = z.object({
    ...benchmarkMeasureOutputShape,
    reference: cohortRatesOutputSchema,
    candidate: cohortRatesOutputSchema,
    pairs: nonNegativeIntegerSchema,
    expectedPairs: nonNegativeIntegerSchema,
    interval: comparisonIntervalOutputSchema.nullable(),
    verdict: comparisonVerdictOutputSchema
});
const comparisonCoverageOutputSchema = z.object({ pairs: nonNegativeIntegerSchema, expectedPairs: nonNegativeIntegerSchema, adequate: z.boolean() });
const comparisonDispositionOutputSchema = z.object({
    disposition: z.enum(PLAYTEST_COMPARISON_DISPOSITIONS),
    reason: nonEmptyStringSchema,
    decidedAt: nonEmptyStringSchema,
    decidedBy: nonEmptyStringSchema
});

export const playtestComparisonOutputSchema: z.ZodType<PlaytestComparison> = z.object({
    schema: z.literal(PLAYTESTS_COMPARISON_SCHEMA),
    comparisonId: nonEmptyStringSchema,
    revision: nonNegativeIntegerSchema,
    workspaceId: nonEmptyStringSchema,
    experimentId: nonEmptyStringSchema,
    benchmark: benchmarkReferenceOutputSchema,
    reference: comparisonArmOutputSchema,
    candidate: comparisonArmOutputSchema,
    mode: z.enum(PLAYTEST_COMPARISON_MODES),
    reasons: readonlyArray(nonEmptyStringSchema),
    coverage: comparisonCoverageOutputSchema,
    measures: readonlyArray(comparisonMeasureOutputSchema),
    decision: z.enum(PLAYTEST_COMPARISON_DECISIONS),
    decisionReason: nonEmptyStringSchema,
    computedAt: nonEmptyStringSchema,
    computedBy: nonEmptyStringSchema,
    disposition: comparisonDispositionOutputSchema.nullable()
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
    frameRefs: readonlyArray(evidenceLocatorOutputSchema)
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

export const playtestRunStatusOutputSchema: z.ZodType<PlaytestRunStatus> = controlApiPlaytestingRunStatusResponseSchema.unwrap().shape.run;

export const playtestRunCancellationOutputSchema: z.ZodType<PlaytestRunCancellationResult> = controlApiPlaytestingRunCancellationResponseSchema
    .unwrap()
    .omit({ schema: true, workspaceId: true })
    .loose();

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
        evidenceRefs: readonlyArray(evidenceLocatorOutputSchema),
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
    finding: playtestFindingOutputSchema,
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
