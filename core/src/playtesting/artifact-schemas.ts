/**
The canonical Playtesting artifact schemas.

Every artifact the Playtesting Control API publishes is stated here as a Zod
schema: the fields it must carry, the vocabulary its values come from, and
the shape of the artifacts it is built from. Runtime writes these artifacts,
Data stores them and the Control API publishes them, so one schema states
each shape instead of one owner per layer.

A schema keeps the fields it does not know: an artifact is published with
every field it was written with.
*/

import { z } from "zod";

import {
    type HumanPlaytestStudy,
    type PlaytestBatch,
    type PlaytestHumanPreferencePlan,
    PLAYTESTS_BATCH_CANCELLATION_REASONS,
    PLAYTESTS_BATCH_STATES,
    PLAYTESTS_HUMAN_INSTRUMENTS
} from "./artifacts.ts";
import { playtestAssignmentManifestSchema, playtestVisualBatchAssignmentSchema } from "./batch-run.ts";
import {
    PLAYTEST_BENCHMARK_MEASURE_ROLES,
    PLAYTEST_COMPARISON_DECISIONS,
    PLAYTEST_COMPARISON_DISPOSITIONS,
    PLAYTEST_COMPARISON_MEASURE_IDS,
    PLAYTEST_COMPARISON_MODES,
    PLAYTEST_GUARDRAIL_VERDICTS,
    PLAYTEST_MEASURE_DIRECTIONS,
    PLAYTEST_PRIMARY_VERDICTS,
    type PlaytestBenchmark,
    type PlaytestBenchmarkCell,
    type PlaytestBenchmarkConditions,
    type PlaytestBenchmarkMeasure,
    type PlaytestBenchmarkModelRoute,
    type PlaytestBenchmarkPrecision,
    type PlaytestComparison,
    type PlaytestComparisonArm,
    type PlaytestComparisonDispositionRecord,
    type PlaytestComparisonMeasureResult,
    type PlaytestExperiment,
    PLAYTESTS_BENCHMARK_SCHEMA,
    PLAYTESTS_COMPARISON_SCHEMA,
    PLAYTESTS_EXPERIMENT_SCHEMA
} from "./comparison.ts";
import { playtestReproductionSymptomSchema } from "./episode-observations.ts";
import { playtestEvidenceLocatorSchema } from "./evidence-locator.ts";
import { playtestFindingIdentitySchema } from "./finding-identity.ts";
import { PLAYTEST_PERSONAS } from "./launch-request.ts";
import { playtestPlayerIdentitySchema } from "./player-debrief.ts";
import {
    type PlaytestAssignmentOutcome,
    type PlaytestCompletionCounts,
    type PlaytestFinding,
    type PlaytestProvenance,
    type PlaytestRecordedLimits,
    PLAYTESTS_BATCH_SCHEMA,
    PLAYTESTS_FINDING_EVIDENCE_STATUSES,
    PLAYTESTS_FINDING_INVESTIGATION_STATUSES,
    PLAYTESTS_HUMAN_STUDY_SCHEMA,
    PLAYTESTS_SEVERITIES,
    PLAYTESTS_VERIFICATION_STAGES,
    type PlaytestVersionedReference
} from "./types.ts";

const nonEmptyStringSchema = z.string().refine((value) => value.trim().length > 0);
const nonNegativeIntSchema = z.number().int().nonnegative();
const finiteNumberSchema = z.number();
const sha256Schema = z.string().regex(/^[a-f\d]{64}$/iu);
const timestampSchema = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const readonlyArray = <Schema extends z.ZodType>(schema: Schema) => z.array(schema).readonly();

/**
The terminal states an assignment can end in, without one that never ran.
*/
const PLAYTESTS_ASSIGNMENT_TERMINAL_STATES = ["completed", "crashed", "infrastructure-failed", "cancelled", "budget-truncated"] as const;

/**
A versioned build or artifact reference: the id, the version of it, and the
content hash that proves the version did not drift.
*/
export const playtestVersionedReferenceSchema: z.ZodType<PlaytestVersionedReference> = z.looseObject({
    id: nonEmptyStringSchema,
    version: z.union([nonEmptyStringSchema, z.number()]),
    contentHash: nonEmptyStringSchema.exactOptional()
});

/**
The aggregate counts one batch or episode reports.
*/
export const playtestCompletionCountsSchema: z.ZodType<PlaytestCompletionCounts> = z.looseObject({
    assigned: nonNegativeIntSchema,
    started: nonNegativeIntSchema,
    completed: nonNegativeIntSchema,
    crashed: nonNegativeIntSchema,
    infrastructureFailed: nonNegativeIntSchema,
    cancelled: nonNegativeIntSchema,
    budgetTruncated: nonNegativeIntSchema,
    reviewed: nonNegativeIntSchema,
    eligible: nonNegativeIntSchema
});

/**
The limits a launch recorded. The three limits no Runtime path meters are
null when the launch predates the grant that introduced them.
*/
export const playtestRecordedLimitsSchema: z.ZodType<PlaytestRecordedLimits> = z.looseObject({
    episodeCount: nonNegativeIntSchema,
    wallTimeMs: nonNegativeIntSchema,
    inputsPerEpisode: nonNegativeIntSchema,
    toolCallsPerEpisode: nonNegativeIntSchema.nullable(),
    modelCostUsdCentsPerEpisode: nonNegativeIntSchema.nullable(),
    artifactBytesPerEpisode: nonNegativeIntSchema,
    launchAttemptsPerEpisode: nonNegativeIntSchema.nullable()
});

/**
The outcome an assignment kept when no episode row can carry it.
*/
export const playtestAssignmentOutcomeSchema: z.ZodType<PlaytestAssignmentOutcome> = z.looseObject({
    assignmentId: nonEmptyStringSchema,
    episodeId: nonEmptyStringSchema.nullable(),
    state: z.enum(PLAYTESTS_ASSIGNMENT_TERMINAL_STATES),
    started: z.boolean(),
    eligible: z.boolean()
});

/**
A bounded provenance reference; it carries enough to replay or audit.
*/
export const playtestProvenanceSchema: z.ZodType<PlaytestProvenance> = z.looseObject({
    workspaceId: nonEmptyStringSchema,
    buildSha: nonEmptyStringSchema.exactOptional(),
    measurementVersion: nonEmptyStringSchema,
    instrumentVersion: nonEmptyStringSchema.exactOptional(),
    generatedAt: timestampSchema
});

/**
The workspace-scoped rendered-UI batch with its frozen assignment manifest.
*/
/**
The frozen assignment inventory a batch publishes: the manifest it was
assigned from and the visual assignments that manifest holds.
*/
const playtestBatchAssignmentInventorySchema = playtestAssignmentManifestSchema.extend({
    assignments: readonlyArray(playtestVisualBatchAssignmentSchema)
});

export const playtestBatchSchema: z.ZodType<PlaytestBatch> = z.looseObject({
    schema: z.literal(PLAYTESTS_BATCH_SCHEMA),
    executionMode: z.literal("autonomous-visual"),
    batchId: nonEmptyStringSchema,
    revision: nonNegativeIntSchema,
    workspaceId: nonEmptyStringSchema,
    measurementVersion: nonEmptyStringSchema,
    buildSha: nonEmptyStringSchema.nullable(),
    assignmentInventory: z.looseObject({
        status: z.literal("frozen-visual"),
        manifest: playtestBatchAssignmentInventorySchema
    }),
    unobservedAssignments: readonlyArray(playtestAssignmentOutcomeSchema),
    status: z.enum(PLAYTESTS_BATCH_STATES),
    cancellationReason: z.enum(PLAYTESTS_BATCH_CANCELLATION_REASONS).nullable(),
    failureReason: z.literal("nonterminal-batch-recovered").nullable(),
    counts: playtestCompletionCountsSchema,
    budget: z.looseObject({
        assignedEpisodes: nonNegativeIntSchema,
        maxStepsPerEpisode: nonNegativeIntSchema,
        wallTimeMs: nonNegativeIntSchema,
        critiqueBudget: nonNegativeIntSchema,
        actualCritiques: nonNegativeIntSchema
    }),
    startedAt: timestampSchema.nullable(),
    completedAt: timestampSchema.nullable(),
    createdAt: timestampSchema,
    provenance: z.looseObject({
        workspaceId: nonEmptyStringSchema,
        buildSha: nonEmptyStringSchema.nullable(),
        measurementVersion: nonEmptyStringSchema,
        instrumentVersion: nonEmptyStringSchema.exactOptional(),
        generatedAt: timestampSchema
    }),
    evaluationIds: readonlyArray(nonEmptyStringSchema),
    spanIds: readonlyArray(nonEmptyStringSchema)
});

/**
A finding is a testable, evidence-linked defect claim.
*/
export const playtestFindingSchema: z.ZodType<PlaytestFinding> = z.looseObject({
    identity: playtestFindingIdentitySchema,
    fingerprint: sha256Schema,
    findingId: nonEmptyStringSchema,
    version: nonNegativeIntSchema,
    title: nonEmptyStringSchema,
    description: z.string(),
    symptom: playtestReproductionSymptomSchema,
    severity: z.enum(PLAYTESTS_SEVERITIES),
    investigationStatus: z.enum(PLAYTESTS_FINDING_INVESTIGATION_STATUSES),
    verificationStage: z.enum(PLAYTESTS_VERIFICATION_STAGES),
    evidenceStatus: z.enum(PLAYTESTS_FINDING_EVIDENCE_STATUSES),
    affectedEpisodes: nonNegativeIntSchema.nullable(),
    totalEligibleEpisodes: nonNegativeIntSchema.nullable(),
    affectedOpportunities: nonNegativeIntSchema.nullable(),
    totalEligibleOpportunities: nonNegativeIntSchema.nullable(),
    affectedCohorts: readonlyArray(z.string()),
    evidenceRefs: readonlyArray(playtestEvidenceLocatorSchema),
    issueRefs: readonlyArray(z.string()),
    lastVerifiedBuild: z.string().nullable(),
    nextReviewAt: timestampSchema.nullable()
});

/**
The frozen, game/build-specific plan for a separate A/B preference question.
*/
const humanPreferencePlanSchema: z.ZodType<PlaytestHumanPreferencePlan> = z.looseObject({
    analysisPlanRef: nonEmptyStringSchema,
    questionVersion: nonEmptyStringSchema,
    questionHash: nonEmptyStringSchema,
    buildA: playtestVersionedReferenceSchema,
    buildB: playtestVersionedReferenceSchema,
    maximumExclusionRate: finiteNumberSchema,
    practicalMargin: finiteNumberSchema,
    minimumIndependentParticipants: nonNegativeIntSchema,
    interval: z.looseObject({
        method: nonEmptyStringSchema,
        libraryVersion: nonEmptyStringSchema,
        confidenceLevel: finiteNumberSchema,
        resamples: nonNegativeIntSchema.nullable(),
        seed: z.string().nullable()
    })
});

/**
Approved human study metadata; participant identity stays in its consent owner.
*/
export const humanPlaytestStudySchema: z.ZodType<HumanPlaytestStudy> = z.looseObject({
    schema: z.literal(PLAYTESTS_HUMAN_STUDY_SCHEMA),
    studyId: nonEmptyStringSchema,
    version: nonNegativeIntSchema,
    workspaceId: nonEmptyStringSchema,
    allowedBuilds: readonlyArray(playtestVersionedReferenceSchema),
    preferencePlan: humanPreferencePlanSchema.exactOptional(),
    pxiItemConstructMappingHash: nonEmptyStringSchema.nullable(),
    instrument: z.enum(PLAYTESTS_HUMAN_INSTRUMENTS),
    instrumentVersion: nonEmptyStringSchema,
    instrumentHash: nonEmptyStringSchema,
    consentVersion: nonEmptyStringSchema,
    consentScope: nonEmptyStringSchema,
    approved: z.boolean(),
    approvedBy: nonEmptyStringSchema.nullable(),
    responseWindowMs: nonNegativeIntSchema,
    minimumExposureMs: nonNegativeIntSchema,
    orderDesign: z.enum(["A/B", "AB/BA", "single-build"]),
    independentUnit: z.enum(["participant", "participant-pair"]),
    missingItemPolicy: z.enum(["null-construct", "item-wise"]),
    invitedCount: nonNegativeIntSchema,
    eligibleCount: nonNegativeIntSchema,
    respondedCount: nonNegativeIntSchema,
    withdrawnCount: nonNegativeIntSchema,
    createdAt: timestampSchema
});

/**
The benchmark version a comparison is read against.
*/
const benchmarkReferenceSchema = z.looseObject({
    benchmarkId: nonEmptyStringSchema,
    version: nonNegativeIntSchema,
    contentHash: sha256Schema
});

/**
One cohort of a benchmark cell: the episodes it holds on each build.
*/
const benchmarkCellSchema: z.ZodType<PlaytestBenchmarkCell> = z.looseObject({
    persona: z.enum(PLAYTEST_PERSONAS).nullable(),
    areasOfFocus: z.string().nullable(),
    episodes: nonNegativeIntSchema
});

/**
One measure a benchmark freezes, with the margin that makes it meaningful.
*/
const benchmarkMeasureSchema: z.ZodType<PlaytestBenchmarkMeasure> = z.looseObject({
    measureId: z.enum(PLAYTEST_COMPARISON_MEASURE_IDS),
    role: z.enum(PLAYTEST_BENCHMARK_MEASURE_ROLES),
    direction: z.enum(PLAYTEST_MEASURE_DIRECTIONS),
    margin: finiteNumberSchema
});

/**
The model route episodes report, as routing reported it.
*/
const benchmarkModelRouteSchema: z.ZodType<PlaytestBenchmarkModelRoute> = z.looseObject({
    modelId: z.string().nullable(),
    modelRevision: z.string().nullable()
});

/**
The conditions a benchmark freezes: how it was launched and under which limits.
*/
const benchmarkConditionsSchema: z.ZodType<PlaytestBenchmarkConditions> = z.looseObject({
    launchKind: z.enum(["commit", "working-tree"]),
    player: playtestPlayerIdentitySchema.nullable(),
    model: benchmarkModelRouteSchema,
    limits: playtestRecordedLimitsSchema,
    measurementVersion: nonEmptyStringSchema
});

/**
The sampling a benchmark's interval is computed from.
*/
const benchmarkPrecisionSchema: z.ZodType<PlaytestBenchmarkPrecision> = z.looseObject({
    confidenceLevel: finiteNumberSchema,
    resamples: nonNegativeIntSchema,
    seed: nonNegativeIntSchema
});

/**
A frozen benchmark: the conditions, cells and measures one comparison reads.
*/
export const playtestBenchmarkSchema: z.ZodType<PlaytestBenchmark> = z.looseObject({
    schema: z.literal(PLAYTESTS_BENCHMARK_SCHEMA),
    benchmarkId: nonEmptyStringSchema,
    version: nonNegativeIntSchema,
    workspaceId: nonEmptyStringSchema,
    referenceBuild: nonEmptyStringSchema,
    referenceBatchIds: readonlyArray(nonEmptyStringSchema),
    conditions: benchmarkConditionsSchema,
    cells: readonlyArray(benchmarkCellSchema),
    measures: readonlyArray(benchmarkMeasureSchema),
    batchWindowMs: nonNegativeIntSchema,
    missingnessBound: finiteNumberSchema,
    precision: benchmarkPrecisionSchema,
    createdAt: nonEmptyStringSchema,
    createdBy: nonEmptyStringSchema,
    contentHash: sha256Schema
});

/**
The candidate build the workspace registered against a benchmark.
*/
export const playtestExperimentSchema: z.ZodType<PlaytestExperiment> = z.looseObject({
    schema: z.literal(PLAYTESTS_EXPERIMENT_SCHEMA),
    experimentId: nonEmptyStringSchema,
    workspaceId: nonEmptyStringSchema,
    benchmark: benchmarkReferenceSchema,
    candidateBuild: nonEmptyStringSchema,
    hypothesis: nonEmptyStringSchema,
    registeredAt: nonEmptyStringSchema,
    registeredBy: nonEmptyStringSchema
});

/**
One build a comparison reads: the build, the batches and the episodes.
*/
const comparisonArmSchema: z.ZodType<PlaytestComparisonArm> = z.looseObject({
    build: nonEmptyStringSchema,
    batchIds: readonlyArray(nonEmptyStringSchema),
    episodeIds: readonlyArray(nonEmptyStringSchema)
});

/**
A cell's raw and fixed-weight rates, reported side by side.
*/
const cohortRatesSchema = z.looseObject({
    raw: finiteNumberSchema.nullable(),
    fixedWeight: finiteNumberSchema.nullable(),
    observedEpisodes: nonNegativeIntSchema,
    unknownCells: nonNegativeIntSchema
});

/**
The numeric interval a comparison reports for one measure.
*/
const comparisonIntervalSchema = z.looseObject({
    lower: finiteNumberSchema,
    upper: finiteNumberSchema,
    method: nonEmptyStringSchema,
    libraryVersion: nonEmptyStringSchema,
    confidenceLevel: finiteNumberSchema,
    resamples: nonNegativeIntSchema.nullable(),
    seed: z.string().nullable()
});

/**
One measure, compared between the reference and the candidate build.
*/
const comparisonMeasureSchema: z.ZodType<PlaytestComparisonMeasureResult> = z.looseObject({
    measureId: z.enum(PLAYTEST_COMPARISON_MEASURE_IDS),
    role: z.enum(PLAYTEST_BENCHMARK_MEASURE_ROLES),
    direction: z.enum(PLAYTEST_MEASURE_DIRECTIONS),
    margin: finiteNumberSchema,
    reference: cohortRatesSchema,
    candidate: cohortRatesSchema,
    pairs: nonNegativeIntSchema,
    expectedPairs: nonNegativeIntSchema,
    interval: comparisonIntervalSchema.nullable(),
    verdict: z.union([z.enum(PLAYTEST_PRIMARY_VERDICTS), z.enum(PLAYTEST_GUARDRAIL_VERDICTS)])
});

/**
The coverage a comparison reached over the pairs it expected.
*/
const comparisonCoverageSchema = z.looseObject({
    pairs: nonNegativeIntSchema,
    expectedPairs: nonNegativeIntSchema,
    adequate: z.boolean()
});

/**
The owner's immutable disposition of a comparison.
*/
const comparisonDispositionSchema: z.ZodType<PlaytestComparisonDispositionRecord> = z.looseObject({
    disposition: z.enum(PLAYTEST_COMPARISON_DISPOSITIONS),
    reason: nonEmptyStringSchema,
    decidedAt: nonEmptyStringSchema,
    decidedBy: nonEmptyStringSchema
});

/**
The build comparison at its latest revision.
*/
export const playtestComparisonSchema: z.ZodType<PlaytestComparison> = z.looseObject({
    schema: z.literal(PLAYTESTS_COMPARISON_SCHEMA),
    comparisonId: nonEmptyStringSchema,
    revision: nonNegativeIntSchema,
    workspaceId: nonEmptyStringSchema,
    experimentId: nonEmptyStringSchema,
    benchmark: benchmarkReferenceSchema,
    reference: comparisonArmSchema,
    candidate: comparisonArmSchema,
    mode: z.enum(PLAYTEST_COMPARISON_MODES),
    reasons: readonlyArray(nonEmptyStringSchema),
    coverage: comparisonCoverageSchema,
    measures: readonlyArray(comparisonMeasureSchema),
    decision: z.enum(PLAYTEST_COMPARISON_DECISIONS),
    decisionReason: nonEmptyStringSchema,
    computedAt: nonEmptyStringSchema,
    computedBy: nonEmptyStringSchema,
    disposition: comparisonDispositionSchema.nullable()
});
