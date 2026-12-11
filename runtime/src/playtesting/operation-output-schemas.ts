import { z } from "incur";

import {
    assertPlaytestComparisonOwnerDecision,
    assertPlaytestCrossSessionSynthesis,
    assertPlaytestDiscoveryEvidencePacket,
    assertPlaytestDiscoverySessionReview,
    assertPlaytestEvidencePacket,
    assertPlaytestSessionReviewHasEvidence,
    CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID,
    controlApiPlaytestingActiveRunsResponseSchema,
    controlApiPlaytestingPageResponseSchema,
    controlApiPlaytestingRunCancellationResponseSchema,
    controlApiPlaytestingRunRequestLookupResponseSchema,
    controlApiPlaytestingRunStartedResponseSchema,
    controlApiPlaytestingRunStatusResponseSchema,
    PLAYTESTS_COMPARISON_SCHEMA,
    PLAYTESTS_COMPATIBILITY_MODES,
    PLAYTESTS_CROSS_SESSION_SYNTHESIS_SCHEMA,
    PLAYTESTS_COVERAGE_MODALITIES,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA_V2,
    PLAYTESTS_DISCOVERY_OMISSION_REASONS,
    PLAYTESTS_EVIDENCE_PACKET_SCHEMA,
    PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V1,
    PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V2,
    PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V3,
    PLAYTESTS_GAME_MODES,
    PLAYTESTS_DELTA_CLASSIFICATIONS,
    PLAYTESTS_LOCATOR_KINDS,
    PLAYTESTS_COHORT_STANDARDIZATION_SCHEMA,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA_V3,
    PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
    PLAYTESTS_EPISODE_STATES,
    PLAYTESTS_EPISODE_TERMINATION_REASONS,
    PLAYTESTS_FINDING_IDENTITY_SCHEMA,
    PLAYTESTS_FINDING_STATUSES,
    PLAYTESTS_GAME_OUTCOMES,
    PLAYTEST_HIGHLIGHT_MEDIA_TYPE,
    PLAYTEST_HIGHLIGHT_REASONS,
    PLAYTESTS_MISSING_REASONS,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA,
    PLAYTEST_EPISODE_EXECUTION_MODES,
    PLAYTEST_EXECUTION_ACTION_SOURCES,
    PLAYTEST_EXECUTION_CHECKOUT_STATES,
    PLAYTEST_EXECUTION_OBSERVATION_SOURCES,
    PLAYTEST_EXECUTION_REVISION_CONFIDENCE,
    PLAYTEST_EXECUTION_SOURCE_KINDS,
    PLAYTEST_REVIEW_SECTION_NOT_RECORDED,
    PLAYTESTS_SEVERITIES,
    PLAYTESTS_SESSION_REVIEW_SCHEMA,
    PLAYTESTS_VISUAL_POLICY_IDS,
    PLAYTESTS_VERIFICATION_STAGES,
    type PlaytestComparison,
    type PlaytestCrossSessionSynthesis,
    type PlaytestDiscoverySessionReview,
    type PlaytestEpisode,
    type PlaytestEvidencePacket,
    type PlaytestFinding,
    type PlaytestNumericResult,
    type PlaytestProvenance,
    type PlaytestSessionReview
} from "@simulatorlife/autodev-core";

import {
    type PlaytestActiveRunSummary,
    type PlaytestCrossSessionBudget,
    type PlaytestCrossSessionReceipt,
    type PlaytestRunCancellationResult,
    type PlaytestRunRequestLookup,
    type PlaytestRunStartReceipt,
    type PlaytestRunStatus
} from "./run-control.ts";

const nonEmptyStringSchema = z.string().min(1);
const nonNegativeIntegerSchema = z.number().int().nonnegative();
const finiteNumberSchema = z.number().finite();
const readonlyArray = <Schema extends z.ZodType>(schema: Schema) => z.array(schema).readonly();

type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
    z.union([z.null(), z.boolean(), finiteNumberSchema, z.string(), readonlyArray(jsonValueSchema), z.record(z.string(), jsonValueSchema)])
);

const evidenceLocatorOutputSchema = z.object({
    kind: z.enum(PLAYTESTS_LOCATOR_KINDS),
    id: nonEmptyStringSchema,
    step: nonNegativeIntegerSchema.exactOptional(),
    revision: nonNegativeIntegerSchema.exactOptional(),
    frameIndex: nonNegativeIntegerSchema.exactOptional(),
    phaseId: z.string().exactOptional()
});

const numericIntervalOutputSchema = z.object({
    lower: finiteNumberSchema,
    upper: finiteNumberSchema,
    method: nonEmptyStringSchema,
    libraryVersion: nonEmptyStringSchema,
    confidenceLevel: finiteNumberSchema,
    resamples: nonNegativeIntegerSchema.nullable(),
    seed: z.string().nullable()
});

const metricArmSummaryOutputSchema = z.object({
    arm: z.enum(["baseline", "candidate"]),
    assigned: nonNegativeIntegerSchema,
    eligible: nonNegativeIntegerSchema,
    missing: nonNegativeIntegerSchema,
    independentUnits: nonNegativeIntegerSchema,
    exposure: finiteNumberSchema,
    estimate: finiteNumberSchema.nullable(),
    rawDelta: finiteNumberSchema.nullable(),
    interval: numericIntervalOutputSchema.nullable()
});

const metricSemanticsOutputSchema = z.object({
    metricId: nonEmptyStringSchema,
    metricVersion: z.union([z.string(), finiteNumberSchema]),
    source: z.enum(["deterministic", "critic", "human"]),
    quantityHash: nonEmptyStringSchema,
    sourceHash: nonEmptyStringSchema,
    modality: nonEmptyStringSchema,
    independentUnit: nonEmptyStringSchema
});

const metricComparisonOutputSchema = z.object({
    metricId: nonEmptyStringSchema,
    metricVersion: z.union([z.string(), finiteNumberSchema]),
    compatibility: z.enum(PLAYTESTS_COMPATIBILITY_MODES),
    meaningfulMargin: finiteNumberSchema.nullable(),
    guardrailMargin: finiteNumberSchema.nullable(),
    orientedBenefitDelta: finiteNumberSchema.nullable(),
    classification: z.enum(PLAYTESTS_DELTA_CLASSIFICATIONS),
    baseline: metricArmSummaryOutputSchema,
    candidate: metricArmSummaryOutputSchema,
    interval: numericIntervalOutputSchema.nullable(),
    sourceSemantics: z
        .object({
            baseline: metricSemanticsOutputSchema,
            candidate: metricSemanticsOutputSchema
        })
        .nullable(),
    guardrailStatus: z.enum(["passed", "breached", "uncertain", "not-applicable"]),
    notes: z.string()
});

const provenanceOutputSchema: z.ZodType<PlaytestProvenance> = z.object({
    workspaceId: z.string(),
    buildSha: z.string().exactOptional(),
    evaluatorHash: z.string().exactOptional(),
    rubricHash: z.string().exactOptional(),
    measurementVersion: z.string(),
    instrumentVersion: z.string().exactOptional(),
    generatedAt: z.string()
});

const numericResultOutputSchema: z.ZodType<PlaytestNumericResult> = z.object({
    metricId: nonEmptyStringSchema,
    metricVersion: z.union([z.string(), finiteNumberSchema]),
    phaseId: z.string().nullable(),
    numerator: finiteNumberSchema,
    denominator: finiteNumberSchema,
    opportunityCount: nonNegativeIntegerSchema.nullable(),
    coverage: finiteNumberSchema,
    unit: nonEmptyStringSchema,
    estimate: finiteNumberSchema.nullable(),
    missing: nonNegativeIntegerSchema,
    missingReasons: readonlyArray(z.enum(PLAYTESTS_MISSING_REASONS)),
    independentUnits: nonNegativeIntegerSchema,
    provenance: provenanceOutputSchema,
    notes: z.string()
});

const artifactReferenceOutputSchema = z.object({
    artifactId: nonEmptyStringSchema,
    sha256: z.string().regex(/^[a-f\d]{64}$/iu),
    bytes: nonNegativeIntegerSchema,
    mediaType: nonEmptyStringSchema,
    revision: nonNegativeIntegerSchema.exactOptional()
});

const playerEvidenceReferenceOutputSchema = z.object({
    kind: z.literal("frame"),
    id: nonEmptyStringSchema,
    step: nonNegativeIntegerSchema,
    frameIndex: nonNegativeIntegerSchema
});

const playerDebriefSourceOutputSchema = z.object({
    authorRole: z.enum(["player", "supervising-director"]),
    policyId: z.literal("smart-direct"),
    policyVersion: nonEmptyStringSchema,
    modelId: nonEmptyStringSchema,
    modelVersion: z.string().nullable()
});

const playerCheckpointOutputSchema = z.object({
    schema: z.literal("autodev-playtest-player-checkpoint-v1"),
    intention: z.string(),
    predictedVisibleEffect: z.string(),
    evidence: playerEvidenceReferenceOutputSchema
});

const playerFocusInterpretationOutputSchema = z.object({
    schema: z.literal("autodev-playtest-focus-interpretation-v1"),
    requestedFocus: z.string().nullable(),
    objective: z.string().nullable(),
    inScope: readonlyArray(z.string()),
    forbiddenScope: readonlyArray(z.string()),
    stopCriteria: readonlyArray(z.string()),
    outcome: z.enum(["achieved", "partial", "blocked", "unattempted", "unknown"]),
    assessmentSource: z.literal("smart-direct-self-report"),
    evidence: readonlyArray(playerEvidenceReferenceOutputSchema)
});

const playtestPlayerDebriefOutputSchema = z.discriminatedUnion("status", [
    z.object({
        schema: z.literal("autodev-playtest-player-debrief-v1"),
        status: z.literal("absent"),
        reason: z.literal("legacy-no-report")
    }),
    z.object({
        schema: z.literal("autodev-playtest-player-debrief-v1"),
        status: z.literal("pending"),
        reason: z.literal("episode-in-progress")
    }),
    z.object({
        schema: z.literal("autodev-playtest-player-debrief-v1"),
        status: z.literal("not-applicable"),
        reason: z.literal("non-reflective-policy")
    }),
    z.object({
        schema: z.literal("autodev-playtest-player-debrief-v1"),
        status: z.literal("unavailable"),
        reason: z.enum(["player-report-not-authored", "model-response-invalid", "interrupted-before-checkpoint"])
    }),
    z.object({
        schema: z.literal("autodev-playtest-player-debrief-v1"),
        status: z.literal("partial"),
        reason: z.enum(["checkpoint-only", "episode-interrupted", "budget-truncated", "action-refused"]),
        source: playerDebriefSourceOutputSchema,
        checkpoint: playerCheckpointOutputSchema
    }),
    z.object({
        schema: z.literal("autodev-playtest-player-debrief-v1"),
        status: z.literal("complete"),
        source: playerDebriefSourceOutputSchema,
        focusInterpretation: playerFocusInterpretationOutputSchema,
        summary: z.string()
    })
]);

const branchRngCheckpointOutputSchema = z.object({
    algorithm: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    stateHash: z.string().nullable(),
    reproducible: z.boolean()
});

const playtestBranchLineageOutputSchema = z.object({
    parentEpisodeId: nonEmptyStringSchema,
    parentEpisodeRevision: nonNegativeIntegerSchema,
    parentBatchId: nonEmptyStringSchema,
    branchStep: nonNegativeIntegerSchema,
    parentTrace: artifactReferenceOutputSchema,
    parentCheckpoint: z.object({
        stateHash: nonEmptyStringSchema,
        rngCheckpoint: branchRngCheckpointOutputSchema
    }),
    alternativeActionId: nonEmptyStringSchema,
    rngPolicy: z.literal("same-stream"),
    rngPolicyVersion: nonEmptyStringSchema,
    replayTransitionHash: nonEmptyStringSchema,
    snapshotArtifact: artifactReferenceOutputSchema.nullable(),
    snapshotIntegrityHash: nonEmptyStringSchema,
    forkStateHash: nonEmptyStringSchema,
    forkRngCheckpoint: branchRngCheckpointOutputSchema,
    continuationPolicyId: nonEmptyStringSchema,
    continuationPolicyVersion: nonEmptyStringSchema
});

const sessionReferenceOutputSchema = z.object({
    assignmentId: nonEmptyStringSchema,
    episodeId: nonEmptyStringSchema
});

const findingFailureSignatureOutputSchema = z.object({
    events: readonlyArray(z.string()),
    action: z.string().nullable(),
    witness: nonEmptyStringSchema
});

const findingScopeOutputSchema = z.object({
    scenarioFamily: nonEmptyStringSchema,
    phase: z.string().nullable(),
    modality: z.enum(PLAYTESTS_COVERAGE_MODALITIES).nullable()
});

const findingIdentityOutputSchema = z.object({
    identitySchema: z.literal(PLAYTESTS_FINDING_IDENTITY_SCHEMA),
    workspaceId: nonEmptyStringSchema,
    mechanicKey: nonEmptyStringSchema,
    failureSignature: findingFailureSignatureOutputSchema,
    scope: findingScopeOutputSchema
});

const findingOutputSchema: z.ZodType<PlaytestFinding> = z.object({
    identity: findingIdentityOutputSchema,
    fingerprint: z.string().regex(/^[a-f\d]{64}$/iu),
    findingId: nonEmptyStringSchema,
    version: nonNegativeIntegerSchema,
    title: nonEmptyStringSchema,
    description: z.string(),
    severity: z.enum(PLAYTESTS_SEVERITIES),
    status: z.enum(PLAYTESTS_FINDING_STATUSES),
    verificationStage: z.enum(PLAYTESTS_VERIFICATION_STAGES),
    evidenceStatus: z.enum(["verified", "corroborated", "hypothesis", "not observed"]),
    affectedEpisodes: nonNegativeIntegerSchema.nullable(),
    totalEligibleEpisodes: nonNegativeIntegerSchema.nullable(),
    affectedOpportunities: nonNegativeIntegerSchema.nullable(),
    totalEligibleOpportunities: nonNegativeIntegerSchema.nullable(),
    affectedCohorts: readonlyArray(z.string()),
    evidenceRefs: readonlyArray(evidenceLocatorOutputSchema),
    experimentIds: readonlyArray(z.string()),
    issueRefs: readonlyArray(z.string()),
    lastVerifiedBuild: z.string().nullable(),
    nextReviewAt: z.string().nullable()
});

const reviewSectionNotRecordedOutputSchema = z.object({
    status: z.literal(PLAYTEST_REVIEW_SECTION_NOT_RECORDED),
    reason: z.string()
});

const sessionReviewClaimOutputSchema = z.object({
    text: z.string(),
    evidenceRefs: readonlyArray(evidenceLocatorOutputSchema)
});

const sessionReviewAnchorOutputSchema = z.object({
    dimensionId: nonEmptyStringSchema,
    version: nonNegativeIntegerSchema,
    unit: z.enum(["decision", "episode", "cohort"]),
    score: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.null()]),
    rationale: z.string(),
    counterexampleId: z.string().exactOptional(),
    evidenceChecklist: readonlyArray(z.string()),
    evidenceRefs: readonlyArray(evidenceLocatorOutputSchema),
    independentUnits: nonNegativeIntegerSchema.nullable(),
    eligibleOpportunities: nonNegativeIntegerSchema.nullable(),
    insufficientReason: z.enum(PLAYTESTS_MISSING_REASONS).exactOptional()
});

const sessionReviewExperimentOutputSchema = z.object({
    hypothesis: z.string(),
    falsifier: z.string(),
    metricId: nonEmptyStringSchema,
    controls: readonlyArray(z.string()),
    budget: z.string()
});

const crossSessionContextAvailableOutputSchema = z.object({
    status: z.literal("available"),
    evidenceRefs: readonlyArray(evidenceLocatorOutputSchema)
});
const crossSessionContextUnavailableOutputSchema = z.object({
    status: z.literal("unavailable"),
    reason: z.string()
});
const alternativesProvidedOutputSchema = z.object({ status: z.literal("provided") });
const alternativesNoneIdentifiedOutputSchema = z.object({ status: z.literal("none-identified"), reason: z.string() });
const experimentsProposedOutputSchema = z.object({ status: z.literal("proposed") });
const experimentsNoneRecommendedOutputSchema = z.object({ status: z.literal("none-recommended"), reason: z.string() });
const followUpProposedOutputSchema = z.object({ status: z.literal("proposed"), text: z.string() });
const followUpNoneOutputSchema = z.object({ status: z.literal("none"), reason: z.string() });

const sessionReviewCompletenessOutputSchema = z.object({
    crossSessionContext: z.union([
        crossSessionContextAvailableOutputSchema,
        crossSessionContextUnavailableOutputSchema,
        reviewSectionNotRecordedOutputSchema
    ]),
    alternatives: z.union([alternativesProvidedOutputSchema, alternativesNoneIdentifiedOutputSchema, reviewSectionNotRecordedOutputSchema]),
    experiments: z.union([experimentsProposedOutputSchema, experimentsNoneRecommendedOutputSchema, reviewSectionNotRecordedOutputSchema]),
    followUp: z.union([followUpProposedOutputSchema, followUpNoneOutputSchema, reviewSectionNotRecordedOutputSchema])
});

const sessionReviewOutputSchema: z.ZodType<PlaytestSessionReview> = z
    .object({
        schema: z.literal(PLAYTESTS_SESSION_REVIEW_SCHEMA),
        reviewId: nonEmptyStringSchema,
        version: nonNegativeIntegerSchema,
        episodeId: nonEmptyStringSchema,
        supersedes: z.string().nullable(),
        evidencePacket: z
            .object({
                packetId: nonEmptyStringSchema,
                artifact: artifactReferenceOutputSchema
            })
            .nullable(),
        authorRole: z.literal("playtest-analyst"),
        authorId: nonEmptyStringSchema,
        rubricHash: nonEmptyStringSchema,
        measurementVersion: nonEmptyStringSchema,
        provenance: provenanceOutputSchema,
        chronologicalSummary: z.string(),
        authoritativeMetrics: readonlyArray(numericResultOutputSchema),
        observations: readonlyArray(sessionReviewClaimOutputSchema),
        interpretations: readonlyArray(sessionReviewClaimOutputSchema),
        anchors: readonlyArray(sessionReviewAnchorOutputSchema),
        alternativeExplanations: readonlyArray(z.string()),
        reportCompleteness: sessionReviewCompletenessOutputSchema,
        experiments: readonlyArray(sessionReviewExperimentOutputSchema),
        status: z.enum(["verified", "corroborated", "hypothesis", "not observed"]),
        findings: readonlyArray(findingOutputSchema),
        evidenceRefs: readonlyArray(evidenceLocatorOutputSchema),
        createdAt: nonEmptyStringSchema,
        notes: z.string()
    })
    .superRefine((review, context) => {
        try {
            assertPlaytestSessionReviewHasEvidence(review);
        } catch {
            context.addIssue({ code: "custom", message: "The review must satisfy the stored evidence contract." });
        }
    });

const evidenceMetricIntentV2OutputSchema = z.object({
    metricId: nonEmptyStringSchema,
    version: nonNegativeIntegerSchema,
    mechanicKey: nonEmptyStringSchema,
    audience: nonEmptyStringSchema,
    numerator: z.string(),
    denominator: z.string(),
    unit: nonEmptyStringSchema,
    polarity: z.string(),
    targetBand: z.tuple([finiteNumberSchema.nullable(), finiteNumberSchema.nullable()]),
    exposurePredicate: z.string(),
    eventFields: readonlyArray(z.string())
});

const evidenceMetricIntentOutputSchema = evidenceMetricIntentV2OutputSchema.extend({
    analysisUnit: z.enum(["episode", "decision", "cohort", "learner-identity", "participant"]),
    aggregationWindow: z.enum(["whole-episode", "phase", "session", "response"]),
    aggregation: z.enum(["ratio-of-sums-within-scenario", "native-item-mean-and-category-distribution", "descriptive"])
});

const dimensionScoreBandOutputSchema = z.object({
    score: z.number().int().min(0).max(4),
    equals: finiteNumberSchema.optional(),
    greaterThan: finiteNumberSchema.optional(),
    atMost: finiteNumberSchema.optional(),
    atLeast: finiteNumberSchema.optional(),
    lessThan: finiteNumberSchema.optional()
});

const dimensionRubricOutputSchema = z.object({
    dimensionId: nonEmptyStringSchema,
    version: nonNegativeIntegerSchema,
    unit: z.enum(["decision", "episode", "cohort"]),
    indicator: nonEmptyStringSchema,
    modality: z.enum(PLAYTESTS_COVERAGE_MODALITIES),
    minExposure: nonNegativeIntegerSchema,
    minIndependentUnits: nonNegativeIntegerSchema,
    scoreBands: readonlyArray(dimensionScoreBandOutputSchema),
    counterexample: z.string(),
    evidenceChecklist: readonlyArray(z.string()),
    insufficient: z.literal("null"),
    humanOutcomeMapping: z.string().nullable()
});

const coverageCellOutputSchema = z.object({
    coverageMetricId: nonEmptyStringSchema,
    metricVersion: nonNegativeIntegerSchema,
    mechanicKey: nonEmptyStringSchema,
    phaseId: z.string().nullable(),
    scenarioFamily: nonEmptyStringSchema,
    cohort: nonEmptyStringSchema,
    policy: nonEmptyStringSchema,
    modality: z.enum(PLAYTESTS_COVERAGE_MODALITIES),
    analysisUnit: z.enum(["episode", "decision", "cohort", "learner-identity", "participant"]),
    requiredOpportunities: nonNegativeIntegerSchema,
    requiredIndependentUnits: nonNegativeIntegerSchema,
    unsupportedReason: z.string().nullable(),
    assignedEpisodes: nonNegativeIntegerSchema,
    observedEpisodes: nonNegativeIntegerSchema,
    missingAssignments: nonNegativeIntegerSchema,
    unresolvedCohortAssignments: nonNegativeIntegerSchema,
    missingMetricResults: nonNegativeIntegerSchema,
    observedOpportunities: nonNegativeIntegerSchema,
    eligibleOpportunities: nonNegativeIntegerSchema,
    missingOpportunities: nonNegativeIntegerSchema,
    observedIndependentUnits: nonNegativeIntegerSchema.nullable(),
    missingReasons: readonlyArray(z.enum(PLAYTESTS_MISSING_REASONS)),
    status: z.enum(["unsupported", "unsupported-modality", "not-assigned", "partial", "covered", "insufficient"])
});

const evidenceTraceEventOutputSchema = z.object({
    eventId: nonEmptyStringSchema,
    type: nonEmptyStringSchema,
    phaseId: z.string().nullable(),
    revision: nonNegativeIntegerSchema
});

const evidenceTraceStepOutputSchema = z.object({
    step: nonNegativeIntegerSchema,
    phaseId: z.string().nullable(),
    revisionBefore: nonNegativeIntegerSchema,
    revisionAfter: nonNegativeIntegerSchema.nullable(),
    observationVisibility: z.enum(["structured", "visual-only"]),
    visibleObservation: jsonValueSchema,
    legalActionIds: readonlyArray(z.string()),
    selectedActionId: z.string().nullable(),
    preActionPrediction: jsonValueSchema.nullable(),
    authoritativeOutcome: jsonValueSchema.nullable(),
    events: readonlyArray(evidenceTraceEventOutputSchema),
    frameRefs: readonlyArray(evidenceLocatorOutputSchema)
});

const evidenceWindowOutputSchema = z.object({
    startStep: nonNegativeIntegerSchema,
    endStep: nonNegativeIntegerSchema,
    selectionReasons: readonlyArray(z.enum(["event-bearing-step", "terminal", "ordinary-sample"])),
    steps: readonlyArray(evidenceTraceStepOutputSchema)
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

const crossSessionMetricOutputSchema = z.object({
    metricId: nonEmptyStringSchema,
    metricVersion: z.union([z.string(), finiteNumberSchema]),
    phaseId: z.string().nullable(),
    estimate: finiteNumberSchema.nullable(),
    opportunityCount: nonNegativeIntegerSchema.nullable(),
    coverage: finiteNumberSchema,
    missing: nonNegativeIntegerSchema,
    missingReasons: readonlyArray(z.enum(PLAYTESTS_MISSING_REASONS)),
    independentUnits: nonNegativeIntegerSchema,
    unit: nonEmptyStringSchema
});

const crossSessionEvidenceEpisodeOutputSchema = z.object({
    workspaceId: nonEmptyStringSchema,
    batchId: nonEmptyStringSchema,
    buildSha: nonEmptyStringSchema,
    rubricHash: nonEmptyStringSchema,
    episodeId: nonEmptyStringSchema,
    episodeRevision: nonNegativeIntegerSchema,
    assignmentId: nonEmptyStringSchema,
    scenarioId: nonEmptyStringSchema,
    scenarioFamily: nonEmptyStringSchema,
    policyId: nonEmptyStringSchema,
    policyVersion: nonEmptyStringSchema,
    cohort: nonEmptyStringSchema,
    outcome: z.enum(PLAYTESTS_GAME_OUTCOMES),
    outcomeMetrics: z.record(z.string(), finiteNumberSchema.nullable()),
    metrics: readonlyArray(crossSessionMetricOutputSchema)
});

const crossSessionContextOutputSchema = z.discriminatedUnion("status", [
    z.object({
        status: z.literal("included"),
        inventoryHash: nonEmptyStringSchema,
        selectionSeed: nonEmptyStringSchema,
        eligibleSessions: nonNegativeIntegerSchema,
        inclusionProbability: finiteNumberSchema,
        selectionMethod: z.literal("seeded-uniform-within-batch-v1"),
        sessions: readonlyArray(crossSessionEvidenceEpisodeOutputSchema)
    }),
    z.object({
        status: z.literal("unavailable"),
        reason: z.string(),
        inventoryHash: nonEmptyStringSchema,
        eligibleSessions: z.literal(0)
    })
]);

const executionProvenanceOutputSchema = z.object({
    mode: z.enum(PLAYTEST_EPISODE_EXECUTION_MODES),
    source: z.object({
        kind: z.enum(PLAYTEST_EXECUTION_SOURCE_KINDS),
        repository: z.string().nullable(),
        revision: z.string().nullable(),
        revisionConfidence: z.enum(PLAYTEST_EXECUTION_REVISION_CONFIDENCE),
        checkoutState: z.enum(PLAYTEST_EXECUTION_CHECKOUT_STATES),
        artifactFingerprint: z.string().nullable(),
        targetId: z.string().nullable(),
        targetOrigin: z.string().nullable()
    }),
    observationSource: z.enum(PLAYTEST_EXECUTION_OBSERVATION_SOURCES),
    actionSource: z.enum(PLAYTEST_EXECUTION_ACTION_SOURCES),
    derivedFrom: z
        .object({
            episodeId: nonEmptyStringSchema,
            stepId: nonNegativeIntegerSchema,
            stateDigest: z.string().nullable()
        })
        .nullable()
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

const discoveryReviewSelectionOutputSchema = z.object({
    status: z.literal("unavailable"),
    reason: z.literal("visual-discovery-session-level")
});

const discoverySessionContextOutputSchema = z.object({
    status: z.literal("visual-discovery-session-level"),
    reason: z.literal("visual-discovery-session-level"),
    batchId: nonEmptyStringSchema,
    reviewSelection: discoveryReviewSelectionOutputSchema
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

const discoveryPacketOutputSchema = z
    .object({
        schema: z.literal(PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA_V3),
        packetId: nonEmptyStringSchema,
        packetHash: z.string().regex(/^[a-f0-9]{64}$/iu),
        analysisKind: z.literal("discovery"),
        workspaceId: nonEmptyStringSchema,
        batchId: nonEmptyStringSchema,
        episodeId: nonEmptyStringSchema,
        episodeRevision: nonNegativeIntegerSchema,
        assignmentId: nonEmptyStringSchema,
        areasOfFocus: z.string().nullable(),
        target: z.object({
            targetId: nonEmptyStringSchema,
            targetApprovalId: nonEmptyStringSchema,
            targetRevision: nonNegativeIntegerSchema,
            targetOrigin: nonEmptyStringSchema
        }),
        policy: z.object({
            policyId: z.enum(PLAYTESTS_VISUAL_POLICY_IDS),
            policyVersion: nonEmptyStringSchema,
            cohortId: z.string().nullable()
        }),
        model: z.object({
            modelId: z.string().nullable(),
            modelRevision: z.string().nullable(),
            promptHash: z.string().nullable()
        }),
        observationMode: z.literal("browser"),
        executionProvenance: executionProvenanceOutputSchema,
        outcome: z.enum(PLAYTESTS_GAME_OUTCOMES),
        episodeStatus: z.enum(PLAYTESTS_EPISODE_STATES),
        termination: z.object({
            reason: z.enum(PLAYTESTS_EPISODE_TERMINATION_REASONS),
            step: nonNegativeIntegerSchema.nullable()
        }),
        completeness: z.enum(["complete", "partial", "unknown"]),
        missingReasons: readonlyArray(z.enum(PLAYTESTS_MISSING_REASONS)),
        sourceStepCount: nonNegativeIntegerSchema,
        sessionContext: discoverySessionContextOutputSchema,
        chronologicalSummary: z.string(),
        traceArtifactId: nonEmptyStringSchema,
        stepEvidence: readonlyArray(discoveryStepEvidenceOutputSchema),
        frames: readonlyArray(discoveryPacketFrameOutputSchema),
        omittedFrames: readonlyArray(omittedDiscoveryPacketFrameOutputSchema),
        selectedWindows: readonlyArray(discoveryEvidenceWindowOutputSchema),
        omittedWindows: readonlyArray(omittedEvidenceWindowOutputSchema),
        omittedArtifacts: readonlyArray(omittedEvidenceArtifactOutputSchema),
        suppliedArtifacts: readonlyArray(suppliedEvidenceArtifactOutputSchema),
        playerSelfReport: playtestPlayerDebriefOutputSchema,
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

const confirmatoryPacketFieldsOutputSchema = z.object({
    packetId: nonEmptyStringSchema,
    workspaceId: nonEmptyStringSchema,
    batchId: nonEmptyStringSchema,
    episodeId: nonEmptyStringSchema,
    episodeRevision: nonNegativeIntegerSchema,
    assignmentId: nonEmptyStringSchema,
    buildSha: nonEmptyStringSchema,
    gameBuild: z.string(),
    scenarioId: nonEmptyStringSchema,
    scenarioFamily: nonEmptyStringSchema,
    policyId: nonEmptyStringSchema,
    policyVersion: nonEmptyStringSchema,
    cohort: nonEmptyStringSchema,
    outcome: z.enum(PLAYTESTS_GAME_OUTCOMES),
    outcomeMetrics: z.record(z.string(), finiteNumberSchema.nullable()),
    observationMode: z.enum(PLAYTESTS_GAME_MODES),
    sourceStepCount: nonNegativeIntegerSchema,
    rubricHash: nonEmptyStringSchema,
    rubricVersion: nonEmptyStringSchema,
    audience: nonEmptyStringSchema,
    dimensionRubrics: readonlyArray(dimensionRubricOutputSchema),
    metrics: readonlyArray(numericResultOutputSchema),
    coverageCells: readonlyArray(coverageCellOutputSchema),
    coverageManifestHash: nonEmptyStringSchema,
    chronologicalSummary: z.string(),
    traceArtifactId: nonEmptyStringSchema,
    selectedWindows: readonlyArray(evidenceWindowOutputSchema),
    omittedWindows: readonlyArray(omittedEvidenceWindowOutputSchema),
    omittedArtifacts: readonlyArray(omittedEvidenceArtifactOutputSchema),
    suppliedArtifacts: readonlyArray(suppliedEvidenceArtifactOutputSchema),
    visibleEvidenceOnly: z.literal(true),
    criticRole: z.literal("playtest-analyst"),
    modelId: z.string().nullable(),
    modelRevision: z.string().nullable(),
    promptHash: z.string().nullable(),
    measurementVersion: nonEmptyStringSchema,
    tokenBudget: nonNegativeIntegerSchema,
    generatedAt: nonEmptyStringSchema
});

const confirmatoryPacketOutputSchema = z
    .union([
        confirmatoryPacketFieldsOutputSchema.extend({
            schema: z.literal(PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V1),
            metricIntent: readonlyArray(evidenceMetricIntentV2OutputSchema)
        }),
        confirmatoryPacketFieldsOutputSchema.extend({
            schema: z.literal(PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V2),
            metricIntent: readonlyArray(evidenceMetricIntentV2OutputSchema),
            crossSessionContext: crossSessionContextOutputSchema
        }),
        confirmatoryPacketFieldsOutputSchema.extend({
            schema: z.literal(PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V3),
            metricIntent: readonlyArray(evidenceMetricIntentOutputSchema),
            crossSessionContext: crossSessionContextOutputSchema
        }),
        confirmatoryPacketFieldsOutputSchema.extend({
            schema: z.literal(PLAYTESTS_EVIDENCE_PACKET_SCHEMA),
            metricIntent: readonlyArray(evidenceMetricIntentOutputSchema),
            crossSessionContext: crossSessionContextOutputSchema,
            executionProvenance: executionProvenanceOutputSchema
        })
    ])
    .superRefine((packet, context) => {
        try {
            assertPlaytestEvidencePacket(packet as unknown as PlaytestEvidencePacket);
        } catch {
            context.addIssue({ code: "custom", message: "The confirmatory packet must satisfy its versioned evidence contract." });
        }
    });

const playtestHighlightClipOutputSchema = z.object({
    id: nonEmptyStringSchema,
    mediaType: z.literal(PLAYTEST_HIGHLIGHT_MEDIA_TYPE),
    sha256: z.string().regex(/^[a-f\\d]{64}$/iu),
    bytes: nonNegativeIntegerSchema,
    title: nonEmptyStringSchema,
    reason: z.enum(PLAYTEST_HIGHLIGHT_REASONS),
    startStep: nonNegativeIntegerSchema,
    endStep: nonNegativeIntegerSchema,
    frameCount: nonNegativeIntegerSchema,
    durationMs: nonNegativeIntegerSchema,
    frameIds: readonlyArray(nonEmptyStringSchema)
});

const playtestEpisodeOutputSchema = z.object({
    schema: z.string().regex(/^autodev-playtest-episode-v\d+$/u),
    episodeId: nonEmptyStringSchema,
    revision: nonNegativeIntegerSchema,
    batchId: nonEmptyStringSchema,
    assignmentId: z.string().nullable(),
    branchLineage: playtestBranchLineageOutputSchema.nullable(),
    executionProvenance: z.object({ mode: nonEmptyStringSchema }),
    playerDebrief: playtestPlayerDebriefOutputSchema,
    identity: z.object({ workspaceId: nonEmptyStringSchema }),
    scenarioFamily: z.string().nullable(),
    policyCohort: z.string().nullable(),
    strategy: z.string(),
    status: z.enum(PLAYTESTS_EPISODE_STATES),
    termination: z.object({
        reason: z.enum(PLAYTESTS_EPISODE_TERMINATION_REASONS),
        step: nonNegativeIntegerSchema.nullable()
    }),
    outcome: z.enum(PLAYTESTS_GAME_OUTCOMES),
    outcomeMetrics: z.record(z.string(), finiteNumberSchema.nullable()),
    completionCounts: z.object({
        assigned: nonNegativeIntegerSchema,
        started: nonNegativeIntegerSchema,
        completed: nonNegativeIntegerSchema,
        crashed: nonNegativeIntegerSchema,
        infrastructureFailed: nonNegativeIntegerSchema,
        cancelled: nonNegativeIntegerSchema,
        budgetTruncated: nonNegativeIntegerSchema,
        reviewed: nonNegativeIntegerSchema,
        eligible: nonNegativeIntegerSchema
    }),
    replayStatus: z.enum(["verified", "trace-replayable", "non-reproducible", "unavailable", "invalid"]),
    trace: evidenceLocatorOutputSchema.nullable(),
    frames: readonlyArray(evidenceLocatorOutputSchema),
    highlightClips: readonlyArray(playtestHighlightClipOutputSchema).optional(),
    stepCount: nonNegativeIntegerSchema,
    metrics: readonlyArray(numericResultOutputSchema),
    findingIds: readonlyArray(nonEmptyStringSchema),
    assignedAt: nonEmptyStringSchema,
    startedAt: z.string().nullable(),
    completedAt: z.string().nullable(),
    simulationWallMs: nonNegativeIntegerSchema.nullable(),
    logicalTicks: nonNegativeIntegerSchema.nullable(),
    policyInferenceMs: nonNegativeIntegerSchema.nullable(),
    nativeDurationMs: nonNegativeIntegerSchema.nullable(),
    completeness: z.enum(["complete", "partial", "unknown"]),
    missingReasons: readonlyArray(z.enum(PLAYTESTS_MISSING_REASONS))
});

function corePageHasValidRows(resource: "episodes" | "findings", page: { readonly rows: readonly unknown[] }): boolean {
    if (page.rows.length === 0) return true;
    const first = page.rows[0];
    if (typeof first !== "object" || first === null || Array.isArray(first)) return false;
    const identity = (first as { identity?: unknown }).identity;
    if (typeof identity !== "object" || identity === null || Array.isArray(identity)) return false;
    const workspaceId = (identity as { workspaceId?: unknown }).workspaceId;
    if (typeof workspaceId !== "string") return false;
    return controlApiPlaytestingPageResponseSchema(resource).safeParse({
        schema: CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID,
        workspaceId,
        resource,
        readOnly: true,
        page
    }).success;
}

const playtestRunnableAssignmentOutputSchema = z.object({
    scenarioId: nonEmptyStringSchema,
    scenarioFamily: nonEmptyStringSchema,
    policyId: nonEmptyStringSchema,
    policyVersion: nonEmptyStringSchema,
    cohort: nonEmptyStringSchema,
    strategy: nonEmptyStringSchema,
    maxStepsPerEpisode: z.number().int().positive()
});

const playtestAdmissibleSeedOutputSchema = z.object({
    seed: nonEmptyStringSchema,
    purpose: z.enum(["discovery", "confirmation", "regression"])
});

export const playtestCapabilitiesOutputSchema = z.object({
    workspaceId: nonEmptyStringSchema,
    capabilityRevision: z.string().optional(),
    workspaceEnabled: z.boolean(),
    workspaceCatalog: z.enum(["valid", "invalid", "unavailable"]),
    approved: z.boolean(),
    approvalRevision: nonNegativeIntegerSchema.nullable(),
    buildSha: z.string().nullable(),
    gameBuild: z.string().nullable(),
    allowedScenarios: readonlyArray(z.string()),
    approvedPolicies: readonlyArray(z.string()),
    supportedPolicies: readonlyArray(z.string()),
    runnablePolicies: readonlyArray(z.string()),
    unsupportedApprovedPolicies: readonlyArray(z.string()),
    configurationStatus: z.enum(["validated", "invalid", "not-checked"]),
    maxBatchAssignments: nonNegativeIntegerSchema,
    runnableAssignments: readonlyArray(playtestRunnableAssignmentOutputSchema),
    admissibleSeeds: readonlyArray(playtestAdmissibleSeedOutputSchema).nullable(),
    policyProfiles: readonlyArray(
        z.object({
            policyId: nonEmptyStringSchema,
            version: nonEmptyStringSchema,
            cohort: nonEmptyStringSchema,
            strategy: nonEmptyStringSchema
        })
    ),
    limits: z
        .object({
            workerCount: nonNegativeIntegerSchema,
            episodeCount: nonNegativeIntegerSchema,
            maxStepsPerEpisode: nonNegativeIntegerSchema,
            wallTimeMs: nonNegativeIntegerSchema,
            cpuCores: nonNegativeIntegerSchema,
            memoryBytes: nonNegativeIntegerSchema,
            processCount: nonNegativeIntegerSchema,
            artifactBytes: nonNegativeIntegerSchema,
            critiqueCount: nonNegativeIntegerSchema
        })
        .nullable(),
    issueReporting: z.enum(["disabled", "review"]),
    humanStudyAllowed: z.boolean(),
    revokedAt: z.string().nullable(),
    runPreflight: z.literal("required-at-start"),
    configuredIssueReporting: z.enum(["disabled", "review"])
});

export const playtestRunStartedOutputSchema: z.ZodType<PlaytestRunStartReceipt> = controlApiPlaytestingRunStartedResponseSchema
    .unwrap()
    .omit({ schema: true, workspaceId: true })
    .loose();

export const playtestActiveRunsOutputSchema: z.ZodType<{ readonly runs: readonly PlaytestActiveRunSummary[] }> =
    controlApiPlaytestingActiveRunsResponseSchema.unwrap().pick({ runs: true }).loose();

export const playtestRunRequestLookupOutputSchema: z.ZodType<PlaytestRunRequestLookup> = controlApiPlaytestingRunRequestLookupResponseSchema
    .unwrap()
    .omit({ schema: true, workspaceId: true })
    .loose();

export const playtestRunStatusOutputSchema: z.ZodType<PlaytestRunStatus> = controlApiPlaytestingRunStatusResponseSchema.unwrap().shape.run;

export const playtestRunCancellationOutputSchema: z.ZodType<PlaytestRunCancellationResult> = controlApiPlaytestingRunCancellationResponseSchema
    .unwrap()
    .omit({ schema: true, workspaceId: true })
    .loose();

export const playtestEpisodePageOutputSchema = z
    .object({
        rows: readonlyArray(playtestEpisodeOutputSchema),
        total: nonNegativeIntegerSchema,
        nextCursor: z.string().nullable()
    })
    .superRefine((page, context) => {
        if (!corePageHasValidRows("episodes", page)) {
            context.addIssue({ code: "custom", message: "Episode page rows must satisfy the Core Playtesting contract." });
        }
    });

export const playtestEpisodeReadOutputSchema = z
    .object({
        episode: playtestEpisodeOutputSchema,
        review: sessionReviewOutputSchema.nullable()
    })
    .superRefine(({ episode }, context) => {
        if (!corePageHasValidRows("episodes", { rows: [episode] })) {
            context.addIssue({ code: "custom", message: "The episode must satisfy the Core Playtesting contract." });
        }
    });

export const playtestWindowReadOutputSchema = z.object({
    artifactId: nonEmptyStringSchema,
    sourceSha256: z.string().regex(/^[a-f\d]{64}$/iu),
    contentSha256: z.string().regex(/^[a-f\d]{64}$/iu),
    bytes: nonNegativeIntegerSchema,
    fromStep: nonNegativeIntegerSchema,
    toStep: nonNegativeIntegerSchema,
    lineCount: nonNegativeIntegerSchema,
    bytesBase64: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u)
});

const playtestPerEpisodeMetricRowOutputSchema = z.object({
    episodeId: nonEmptyStringSchema,
    metrics: readonlyArray(numericResultOutputSchema)
});

export const playtestMetricOutputSchema = z.union([
    z.object({
        episodeId: nonEmptyStringSchema,
        outcome: z.enum(PLAYTESTS_GAME_OUTCOMES),
        numericResults: readonlyArray(numericResultOutputSchema)
    }),
    z.object({
        kind: z.literal("per-episode-metrics"),
        batchId: nonEmptyStringSchema,
        rows: readonlyArray(playtestPerEpisodeMetricRowOutputSchema),
        total: nonNegativeIntegerSchema,
        nextCursor: z.string().nullable()
    })
]);

const playtestComparisonBuildReferenceOutputSchema = z.object({
    id: nonEmptyStringSchema,
    version: z.union([nonEmptyStringSchema, finiteNumberSchema])
});

const playtestComparisonPairingOutputSchema = z.object({
    mode: z.enum(["distribution-matched", "not-comparable", "observational", "paired-counterfactual", "paired-initial-condition"]),
    pairMap: z.record(z.string(), z.string()),
    allocationPlanHash: z.string().nullable(),
    rngAlgorithm: z.string().nullable(),
    rngStreamVersion: z.string().nullable(),
    couplingDiagnostics: readonlyArray(z.string()),
    exclusions: readonlyArray(z.string())
});

export const playtestComparisonOutputSchema = z
    .object({
        schema: z.literal(PLAYTESTS_COMPARISON_SCHEMA),
        comparisonId: nonEmptyStringSchema,
        version: nonNegativeIntegerSchema,
        benchmarkId: nonEmptyStringSchema,
        experimentId: z.string().nullable(),
        baseline: playtestComparisonBuildReferenceOutputSchema,
        candidate: playtestComparisonBuildReferenceOutputSchema,
        freezeStatus: z.enum(["frozen", "spent", "not-comparable"]),
        pairing: playtestComparisonPairingOutputSchema,
        sourceFindingIds: readonlyArray(nonEmptyStringSchema),
        episodeRefs: readonlyArray(evidenceLocatorOutputSchema),
        measurementVersion: nonEmptyStringSchema,
        metrics: readonlyArray(metricComparisonOutputSchema),
        decision: z.enum(["denied", "eligible-for-owner-promotion", "hold-inconclusive", "hold-not-comparable", "hold-regression", "owner-decided"]),
        ownerDecisionAt: z.string().nullable(),
        ownerDecisionReason: z.string().nullable(),
        ownerDecisionBy: z.string().nullable(),
        ownerDisposition: z.enum(["promote", "hold", "not-recorded"]).nullable(),
        humanPreference: z.object({
            answer: z.enum(["A", "B", "tie", "unable-to-judge", "not-collected"]),
            interval: numericIntervalOutputSchema.nullable()
        }),
        provenance: z.object({
            workspaceId: nonEmptyStringSchema,
            measurementVersion: nonEmptyStringSchema,
            generatedAt: nonEmptyStringSchema
        }),
        notes: z.string()
    })
    .superRefine((comparison, context) => {
        try {
            assertPlaytestComparisonOwnerDecision(comparison as unknown as PlaytestComparison);
        } catch {
            context.addIssue({ code: "custom", message: "The comparison owner decision must satisfy Core invariants." });
        }
    });

export const playtestEvidencePacketPreparationOutputSchema = z.object({
    analysisKind: z.enum(["confirmatory", "discovery"]),
    packet: z.union([confirmatoryPacketOutputSchema, discoveryPacketOutputSchema]),
    packetArtifact: artifactReferenceOutputSchema
});

const crossSessionPacketOutputSchema = z.object({
    episodeId: nonEmptyStringSchema,
    batchId: nonEmptyStringSchema,
    packet: z.union([confirmatoryPacketOutputSchema, discoveryPacketOutputSchema]),
    artifact: artifactReferenceOutputSchema
});

const crossSessionReceiptOutputSchema: z.ZodType<PlaytestCrossSessionReceipt> = z.object({
    episodeId: nonEmptyStringSchema,
    batchId: z.string().nullable(),
    reason: z.enum([
        "unknown-session",
        "excluded-ineligible-session",
        "batch-not-completed",
        "not-selected-for-review",
        "critique-budget-exhausted",
        "packet-unavailable",
        "not-authorized",
        "review-already-running",
        "review-already-submitted"
    ]),
    detail: z.string()
});

const crossSessionBudgetOutputSchema: z.ZodType<PlaytestCrossSessionBudget> = z.object({
    batchId: nonEmptyStringSchema,
    reviewCap: nonNegativeIntegerSchema,
    actualCritiques: nonNegativeIntegerSchema,
    reserved: nonNegativeIntegerSchema,
    requested: nonNegativeIntegerSchema,
    remaining: nonNegativeIntegerSchema
});

export const playtestCrossSessionReviewPreparationOutputSchema = z.object({
    schema: z.literal("autodev-playtest-cross-session-v1"),
    requested: z.number().int().positive(),
    packets: readonlyArray(crossSessionPacketOutputSchema),
    receipts: readonlyArray(crossSessionReceiptOutputSchema),
    budget: readonlyArray(crossSessionBudgetOutputSchema)
});

export const playtestDiscoverySessionReviewOutputSchema = z
    .object({
        schema: z.literal(PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA),
        analysisKind: z.literal("discovery"),
        reviewId: nonEmptyStringSchema,
        version: z.number().int().positive(),
        workspaceId: nonEmptyStringSchema,
        batchId: nonEmptyStringSchema,
        episodeId: nonEmptyStringSchema,
        supersedes: z.string().nullable(),
        evidencePacket: z.object({ packetId: nonEmptyStringSchema, artifact: artifactReferenceOutputSchema }),
        authorRole: z.literal("playtest-analyst"),
        authorId: nonEmptyStringSchema,
        measurementVersion: nonEmptyStringSchema,
        chronologicalSummary: z.string(),
        observations: readonlyArray(jsonValueSchema),
        interpretations: readonlyArray(jsonValueSchema),
        alternativeExplanations: readonlyArray(jsonValueSchema),
        experiments: readonlyArray(jsonValueSchema),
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

export const playtestSessionReviewOutputSchema = sessionReviewOutputSchema;

const crossSessionEvidenceReferenceOutputSchema = z.object({
    episodeId: nonEmptyStringSchema,
    packetId: nonEmptyStringSchema,
    locator: evidenceLocatorOutputSchema
});

const crossSessionMetricSourcePacketOutputSchema = z.object({
    episodeId: nonEmptyStringSchema,
    batchId: nonEmptyStringSchema,
    packetId: nonEmptyStringSchema
});

const crossSessionMetricRowOutputSchema = z.object({
    metricId: nonEmptyStringSchema,
    metricVersion: z.union([z.string(), finiteNumberSchema]),
    phaseId: z.string().nullable(),
    unit: nonEmptyStringSchema,
    aggregation: z.literal("ratio-of-sums-within-scenario"),
    aggregationWindow: z.enum(["whole-episode", "phase", "session", "response"]),
    analysisUnit: z.enum(["episode", "decision", "cohort", "learner-identity", "participant"]),
    buildSha: nonEmptyStringSchema,
    gameBuild: nonEmptyStringSchema,
    rubricHash: nonEmptyStringSchema,
    evaluatorHash: nonEmptyStringSchema,
    measurementVersion: nonEmptyStringSchema,
    scenarioId: nonEmptyStringSchema,
    scenarioFamily: nonEmptyStringSchema,
    policyId: nonEmptyStringSchema,
    policyVersion: nonEmptyStringSchema,
    cohort: nonEmptyStringSchema,
    observationMode: z.enum(PLAYTESTS_GAME_MODES),
    sourcePacketIndices: readonlyArray(nonNegativeIntegerSchema),
    sessionCount: nonNegativeIntegerSchema,
    numerator: finiteNumberSchema,
    denominator: finiteNumberSchema,
    opportunityCount: nonNegativeIntegerSchema.nullable(),
    missing: nonNegativeIntegerSchema,
    missingReasons: readonlyArray(z.enum(PLAYTESTS_MISSING_REASONS)),
    estimate: finiteNumberSchema.nullable(),
    coverage: finiteNumberSchema.nullable(),
    independentUnits: nonNegativeIntegerSchema.nullable()
});

const crossSessionOmittedMetricOutputSchema = z.object({
    metricId: nonEmptyStringSchema,
    metricVersion: z.union([z.string(), finiteNumberSchema]),
    reason: z.enum(["unsupported-aggregation", "missing-frozen-semantics", "not-recorded"])
});

const crossSessionMetricAggregationOutputSchema = z.object({
    schema: z.literal("autodev-playtest-cross-session-metric-aggregation-v1"),
    workspaceId: nonEmptyStringSchema,
    analysisId: nonEmptyStringSchema,
    status: z.enum(["available", "partial", "no-applicable-metrics", "insufficient-packets", "unavailable", "not-recorded"]),
    method: z.literal("ratio-of-sums-within-identical-stratum-v1"),
    sourcePackets: readonlyArray(crossSessionMetricSourcePacketOutputSchema),
    rows: readonlyArray(crossSessionMetricRowOutputSchema),
    omittedMetrics: readonlyArray(crossSessionOmittedMetricOutputSchema),
    reason: z
        .enum([
            "fewer-than-two-packets",
            "no-applicable-metric-rows",
            "no-supported-aggregation",
            "aggregation-result-exceeds-budget",
            "historical-packet-predates-aggregation-semantics",
            "historical-synthesis-predates-aggregation"
        ])
        .nullable()
});

const crossSessionContributorOutputSchema = z.object({
    episodeId: nonEmptyStringSchema,
    batchId: nonEmptyStringSchema,
    packetId: nonEmptyStringSchema
});

const crossSessionClaimOutputSchema = z.object({
    kind: z.enum(["pattern", "counterexample", "confounder"]),
    text: z.string(),
    evidenceRefs: readonlyArray(crossSessionEvidenceReferenceOutputSchema)
});

const crossSessionExperimentOutputSchema = z.object({
    hypothesis: z.string(),
    falsifier: z.string(),
    metricId: nonEmptyStringSchema,
    controls: readonlyArray(z.string()),
    budget: z.string(),
    evidenceRefs: readonlyArray(crossSessionEvidenceReferenceOutputSchema)
});

export const playtestCrossSessionSynthesisOutputSchema = z
    .object({
        schema: z.literal(PLAYTESTS_CROSS_SESSION_SYNTHESIS_SCHEMA),
        synthesisId: nonEmptyStringSchema,
        version: z.literal(1),
        analysisId: nonEmptyStringSchema,
        workspaceId: nonEmptyStringSchema,
        authorRole: z.literal("playtest-analyst"),
        authorId: nonEmptyStringSchema,
        modelId: z.string().nullable(),
        modelRevision: z.string().nullable(),
        promptHash: z.string().nullable(),
        generatedAt: nonEmptyStringSchema,
        status: z.literal("hypothesis"),
        summary: z.string(),
        contributors: readonlyArray(crossSessionContributorOutputSchema),
        packetEligibleEpisodeIds: readonlyArray(nonEmptyStringSchema),
        metricAggregation: crossSessionMetricAggregationOutputSchema,
        claims: readonlyArray(crossSessionClaimOutputSchema),
        experiments: readonlyArray(crossSessionExperimentOutputSchema)
    })
    .superRefine((synthesis, context) => {
        try {
            assertPlaytestCrossSessionSynthesis(synthesis);
        } catch {
            context.addIssue({ code: "custom", message: "The synthesis must satisfy Core invariants." });
        }
    });

export const playtestFindingPageOutputSchema = z
    .object({
        rows: readonlyArray(findingOutputSchema),
        total: nonNegativeIntegerSchema,
        nextCursor: z.string().nullable()
    })
    .superRefine((page, context) => {
        if (!corePageHasValidRows("findings", page)) {
            context.addIssue({ code: "custom", message: "Finding page rows must satisfy the Core Playtesting contract." });
        }
    });

const issueDraftOutputSchema = z.object({
    draftId: nonEmptyStringSchema,
    findingId: nonEmptyStringSchema,
    findingVersion: nonNegativeIntegerSchema,
    fingerprint: z.string().regex(/^[a-f\d]{64}$/iu),
    title: nonEmptyStringSchema,
    body: z.string(),
    severity: z.enum(PLAYTESTS_SEVERITIES),
    evidenceStatus: z.enum(["verified", "corroborated", "hypothesis", "not observed"]),
    verificationStage: z.enum(PLAYTESTS_VERIFICATION_STAGES),
    disposition: z.enum(["ready-for-operator-review", "hypothesis-not-a-confirmed-defect", "no-issue-proposed"]),
    evidenceRefs: readonlyArray(evidenceLocatorOutputSchema),
    requiresOperatorAction: z.literal(true)
});

export const playtestIssueDraftsOutputSchema = z.object({
    drafts: readonlyArray(issueDraftOutputSchema),
    refusal: z.string().nullable(),
    examinedFindings: nonNegativeIntegerSchema,
    nextCursor: z.string().nullable(),
    published: z.literal(false),
    requiresOperatorAction: z.literal(true)
});

const policyValidityOutputSchema = z.object({
    workspaceId: nonEmptyStringSchema,
    buildSha: nonEmptyStringSchema,
    cohortId: nonEmptyStringSchema,
    observationSchemaHash: nonEmptyStringSchema,
    actionSchemaHash: nonEmptyStringSchema,
    policyId: nonEmptyStringSchema,
    policyVersion: nonEmptyStringSchema,
    heldOutHumanStateIds: readonlyArray(z.string()),
    competence: z.enum(["passed", "failed", "insufficient", "unvalidated-synthetic"]),
    legalityRate: finiteNumberSchema.nullable(),
    repeatability: finiteNumberSchema.nullable(),
    actionAgreement: finiteNumberSchema.nullable(),
    distributionDivergence: finiteNumberSchema.nullable(),
    coverage: finiteNumberSchema,
    failureModes: readonlyArray(z.string()),
    interval: numericIntervalOutputSchema.nullable(),
    createdAt: nonEmptyStringSchema
});

const playtestPolicyValidityRecordOutputSchema = z.object({
    validity: policyValidityOutputSchema,
    validityId: nonEmptyStringSchema,
    locator: z.object({ kind: z.literal("policy-validity"), id: nonEmptyStringSchema }),
    humanProxyRefusal: z.string().nullable(),
    observedEpisodes: nonNegativeIntegerSchema,
    observedOpportunities: nonNegativeIntegerSchema,
    eligibleOpportunities: nonNegativeIntegerSchema
});

const playtestPolicyUnmeasurableOutputSchema = z.object({
    policyId: nonEmptyStringSchema,
    cohortId: nonEmptyStringSchema,
    policyVersion: z.string().nullable(),
    reason: z.enum(["no-eligible-opportunities", "no-observed-episodes", "policy-version-undeclared", "schema-hashes-unavailable"])
});

export const playtestPolicyValidityOutputSchema = z.object({
    batchId: nonEmptyStringSchema,
    batchStatus: nonEmptyStringSchema,
    buildSha: z.string().nullable(),
    coverageManifestHash: z.string().nullable(),
    policyVersionsBasis: z.string().nullable(),
    records: readonlyArray(playtestPolicyValidityRecordOutputSchema),
    unmeasurable: readonlyArray(playtestPolicyUnmeasurableOutputSchema),
    preregisteredHumanEvidence: z.literal(false)
});

const triagedFindingOutputSchema = z.object({
    rank: z.number().int().positive(),
    finding: findingOutputSchema,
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

const cohortStandardizationCohortOutputSchema = z.object({
    cohortKey: nonEmptyStringSchema,
    benchmarkWeight: finiteNumberSchema,
    numerator: nonNegativeIntegerSchema,
    denominator: nonNegativeIntegerSchema,
    missing: nonNegativeIntegerSchema,
    eligible: nonNegativeIntegerSchema,
    observedRate: finiteNumberSchema.nullable(),
    sampleProportion: finiteNumberSchema.nullable(),
    cohortCoverage: finiteNumberSchema.nullable()
});

const cohortStandardizationBuildOutputSchema = z.object({
    schema: z.literal(PLAYTESTS_COHORT_STANDARDIZATION_SCHEMA),
    benchmarkId: nonEmptyStringSchema,
    benchmarkVersion: nonNegativeIntegerSchema,
    buildId: nonEmptyStringSchema,
    rawObservedRate: finiteNumberSchema.nullable(),
    rawObservedState: nonEmptyStringSchema,
    standardizedRate: finiteNumberSchema.nullable(),
    standardizationState: nonEmptyStringSchema,
    sourceCoverage: finiteNumberSchema.nullable(),
    totalObserved: nonNegativeIntegerSchema,
    totalMissing: nonNegativeIntegerSchema,
    totalEligible: nonNegativeIntegerSchema,
    cohorts: readonlyArray(cohortStandardizationCohortOutputSchema)
});

const cohortStandardizationResultOutputSchema = z.object({
    schema: z.literal(PLAYTESTS_COHORT_STANDARDIZATION_SCHEMA),
    benchmarkId: nonEmptyStringSchema,
    benchmarkVersion: nonNegativeIntegerSchema,
    benchmarkContentHash: z.string().regex(/^[a-f\d]{64}$/iu),
    builds: readonlyArray(cohortStandardizationBuildOutputSchema)
});

const cohortObservationOutputSchema = z.object({
    numerator: nonNegativeIntegerSchema,
    denominator: nonNegativeIntegerSchema,
    missing: nonNegativeIntegerSchema
});

const cohortObservationsByBuildOutputSchema = z.record(z.string(), cohortObservationOutputSchema);

const cohortMixShiftRefusalOutputSchema = z.object({
    buildId: nonEmptyStringSchema,
    reason: z.enum(["cohort-set-mismatch", "insufficient-builds"]),
    unobservedCohorts: readonlyArray(z.string()),
    unweightedCohorts: readonlyArray(z.string())
});

export const playtestCohortMixShiftOutputSchema = z.object({
    referenceBatchId: nonEmptyStringSchema,
    candidateBatchId: nonEmptyStringSchema,
    referenceBuildSha: nonEmptyStringSchema,
    candidateBuildSha: nonEmptyStringSchema,
    metricId: nonEmptyStringSchema,
    benchmarkId: nonEmptyStringSchema,
    benchmarkContentHash: z.string().nullable(),
    standardized: z.boolean(),
    result: cohortStandardizationResultOutputSchema.nullable(),
    buildObservations: z.record(z.string(), cohortObservationsByBuildOutputSchema),
    contributingEpisodesByBuild: z.record(z.string(), nonNegativeIntegerSchema),
    skippedRowsByBuild: z.record(z.string(), nonNegativeIntegerSchema),
    refusals: readonlyArray(cohortMixShiftRefusalOutputSchema),
    examinedEpisodes: readonlyArray(nonNegativeIntegerSchema),
    scoredEpisodes: readonlyArray(nonNegativeIntegerSchema),
    nextCursor: readonlyArray(z.string().nullable())
});
