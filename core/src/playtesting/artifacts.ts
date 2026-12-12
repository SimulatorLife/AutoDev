import { isRecord } from "../shared/object-guards.ts";
import { SHA256_PATTERN } from "../shared/sha256.ts";
import type { PlaytestExecutionProvenance } from "./execution-provenance.ts";
import type { PlaytestPlayerDebriefV1 } from "./player-debrief.ts";
import type { PlaytestEvidenceLocator } from "./protocol.ts";
import type { GameRngCheckpoint, PlaytestArtifactReference, PlaytestCheckpointDigest, PlaytestJsonValue } from "./protocol-types.ts";
import {
    type PlaytestAdapterAssignmentManifest,
    type PlaytestAssignmentBranch,
    type PlaytestAssignmentOutcome,
    type PlaytestBatchReviewSelection,
    type PlaytestComparison,
    type PlaytestCompletionCounts,
    type PlaytestCoverageModality,
    type PlaytestDimensionAnchor,
    type PlaytestDimensionRubric,
    type PlaytestEpisodeState,
    type PlaytestEpisodeTerminationReason,
    type PlaytestExperimentState,
    type PlaytestFinding,
    type PlaytestMiniPxiItem,
    type PlaytestMissingReason,
    type PlaytestNumericResult,
    type PlaytestProvenance,
    type PlaytestReviewClaim,
    type PlaytestReviewCompleteness,
    type PlaytestReviewPacketReceipt,
    type PlaytestReviewReceipt,
    type PLAYTESTS_BATCH_SCHEMA,
    type PLAYTESTS_COVERAGE_MANIFEST_SCHEMA,
    type PLAYTESTS_CROSS_SESSION_SYNTHESIS_SCHEMA,
    type PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
    type PLAYTESTS_EPISODE_SCHEMA,
    type PLAYTESTS_EVIDENCE_PACKET_SCHEMA,
    type PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V1,
    type PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V2,
    type PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V3,
    type PLAYTESTS_EXPERIMENT_SCHEMA,
    PLAYTESTS_GAME_MODES,
    type PLAYTESTS_HUMAN_STUDY_SCHEMA,
    type PLAYTESTS_SESSION_REVIEW_SCHEMA,
    type PlaytestVersionedReference,
    type PlaytestVisualAssignmentManifest
} from "./types.ts";

export const PLAYTESTS_GAME_OUTCOMES = ["win", "loss", "dnf", "other", "unknown"] as const;
export type PlaytestGameOutcomeKind = (typeof PLAYTESTS_GAME_OUTCOMES)[number];
export const PLAYTESTS_REPLAY_STATUSES = ["verified", "trace-replayable", "non-reproducible", "unavailable", "invalid"] as const;
export type PlaytestReplayStatus = (typeof PLAYTESTS_REPLAY_STATUSES)[number];

export interface PlaytestObservationField {
    /**
  Dot-separated JSON keys and numeric array indices; wildcards are unsupported.
  */
    readonly fieldPath: string;
    readonly unit: string | null;
    readonly displayRounding: string | null;
    readonly revelationTiming: string;
    readonly playerRuleRef: string | null;
}

export interface PlaytestObservationContract {
    readonly schemaVersion: 1;
    /**
  SHA-256 canonical JSON digest of the adapter binding's observation schema.
  */
    readonly schemaHash: string;
    readonly mode: "headless" | "browser" | "native-visual";
    readonly cohort: string;
    readonly visibilityMode: "structured" | "visual-only";
    readonly fields: readonly PlaytestObservationField[];
    readonly uiEquivalence: "verified" | "unverified";
    readonly conformanceFixtureHash: string | null;
}

/**
Exact execution identity needed to replay or explicitly identify nondeterminism.
*/
export interface PlaytestEpisodeIdentity {
    readonly workspaceId: string;
    /**
  Null for URL-only visual targets whose repository cannot be attested.
  */
    readonly repository: string | null;
    /**
  Null when the rendered build cannot be independently mapped to a revision.
  */
    readonly buildSha: string | null;
    readonly gameBuild: string | null;
    /**
  Null when a visual exploration does not have an engine scenario ID.
  */
    readonly scenarioId: string | null;
    /**
  SHA-256 of the canonical JSON of the build's `autodev.jsonc`
  `playtest.config` section; comments and other sections do not change it.
  */
    readonly configHash: string | null;
    /**
  Null when the visual browser session has no reproducible game RNG seed.
  */
    readonly seed: string | null;
    /**
  Hash of the adapter's initial RNG state; null means unobserved.
  */
    readonly rngInitialStateHash: string | null;
    readonly rngAlgorithm: string | null;
    readonly rngVersion: string | null;
    readonly policyId: string;
    readonly policyVersion: string;
    readonly modelId: string | null;
    readonly modelRevision: string | null;
    readonly observationSchemaHash: string | null;
    readonly actionSchemaHash: string | null;
    readonly eventSchemaHash: string | null;
    /**
  Null for visual sessions that did not negotiate the engine JSON-RPC protocol.
  */
    readonly protocolVersion: 1 | null;
    readonly runtimeVersion: string;
    readonly environmentHash: string;
}

/**
Why Runtime stopped and, when recorded, the zero-based trace step.
*/
export interface PlaytestEpisodeTermination {
    readonly reason: PlaytestEpisodeTerminationReason;
    /**
  Loop-guard stops point at their unexecuted decision; other stops may be null.
  */
    readonly step: number | null;
}

/**
One step-indexed decision record; full trace bytes live in bounded artifacts.
*/
export interface PlaytestEpisodeStep {
    readonly step: number;
    readonly revisionBefore: number;
    readonly revisionAfter: number | null;
    readonly observationHash: string;
    readonly observationVisibility: "structured" | "visual-only" | "unverified";
    readonly observationRef: PlaytestEvidenceLocator;
    readonly legalActionIds: readonly string[];
    readonly selectedActionId: string | null;
    readonly preActionPrediction: PlaytestJsonValue | null;
    readonly authoritativeOutcome: PlaytestJsonValue | null;
    readonly eventRefs: readonly PlaytestEvidenceLocator[];
    readonly frameRef: PlaytestEvidenceLocator | null;
    /**
  Full-state/RNG point captured before this action; null when unsupported.
  */
    readonly checkpoint: PlaytestCheckpointDigest | null;
    readonly simulationWallMs: number | null;
    readonly logicalTicks: number | null;
    readonly policyInferenceMs: number | null;
    readonly nativeIntervals: readonly {
        readonly state: "active-interaction" | "required-animation" | "deliberation" | "idle" | "unknown";
        readonly startMs: number;
        readonly endMs: number;
        readonly precedenceVersion: string;
    }[];
}

/**
Durable proof chain for one same-stream counterfactual episode.
*/
export interface PlaytestBranchLineage extends PlaytestAssignmentBranch {
    readonly replayTransitionHash: string;
    readonly snapshotArtifact: PlaytestArtifactReference | null;
    readonly snapshotIntegrityHash: string;
    readonly forkStateHash: string;
    readonly forkRngCheckpoint: GameRngCheckpoint;
    readonly continuationPolicyId: string;
    readonly continuationPolicyVersion: string;
}

/**
Indexed episode summary. Full traces/media remain external bounded artifacts.
*/
export interface PlaytestEpisode {
    readonly schema: typeof PLAYTESTS_EPISODE_SCHEMA;
    readonly episodeId: string;
    readonly revision: number;
    readonly batchId: string;
    /**
  Batch-local frozen assignment this episode executed. Null only for
  history recorded before assignment manifests existed.
  */
    readonly assignmentId: string | null;
    readonly branchLineage: PlaytestBranchLineage | null;
    /**
  Frozen execution mode and source/build facts; no mode is inferred at display time.
  */
    readonly executionProvenance: PlaytestExecutionProvenance;
    /**
  Explicit player-authored report state, or absent for migrated history.
  */
    readonly playerDebrief: PlaytestPlayerDebriefV1;
    readonly identity: PlaytestEpisodeIdentity;
    /**
  Null for URL-only visual sessions with no asserted engine scenario family.
  */
    readonly scenarioFamily: string | null;
    /**
  Null when no validated player cohort was assigned to this episode.
  */
    readonly policyCohort: string | null;
    readonly strategy: string;
    readonly status: PlaytestEpisodeState;
    readonly termination: PlaytestEpisodeTermination;
    readonly outcome: PlaytestGameOutcomeKind;
    readonly outcomeMetrics: Readonly<Record<string, number | null>>;
    readonly completionCounts: PlaytestCompletionCounts;
    readonly replayStatus: PlaytestReplayStatus;
    readonly trace: PlaytestEvidenceLocator | null;
    readonly frames: readonly PlaytestEvidenceLocator[];
    /**
  Bounded animated highlight GIFs synthesized from recorded step frames.
  */
    readonly highlightClips?: readonly PlaytestHighlightClip[];
    readonly stepCount: number;
    readonly metrics: readonly PlaytestNumericResult[];
    readonly findingIds: readonly string[];
    readonly assignedAt: string;
    readonly startedAt: string | null;
    readonly completedAt: string | null;
    readonly simulationWallMs: number | null;
    readonly logicalTicks: number | null;
    readonly policyInferenceMs: number | null;
    readonly nativeDurationMs: number | null;
    readonly completeness: "complete" | "partial" | "unknown";
    readonly missingReasons: readonly PlaytestMissingReason[];
}

/**
Adapter-only episode facts required by confirmatory metrics and replay.
*/
export type PlaytestAdapterEpisode = PlaytestEpisode & {
    readonly executionProvenance: PlaytestEpisode["executionProvenance"] & {
        readonly mode: "adapter-accelerated";
    };
    readonly scenarioFamily: string;
    readonly policyCohort: string;
};

/**
Visual-only episode facts required by the discovery evidence contract.
*/
export type PlaytestVisualEpisode = PlaytestEpisode & {
    readonly executionProvenance: PlaytestEpisode["executionProvenance"] & {
        readonly mode: "autonomous-visual";
    };
};

/**
Assignment result returned by the live run owner. `state` is Runtime's
execution/episode disposition; `gameOutcome` is the game's separately
classified result. A missing episode has no game outcome, while a persisted
episode may explicitly report `unknown`. This projection is not stored in
the batch artifact: persisted episodes own game outcomes.
*/
export interface PlaytestRunAssignmentOutcome extends PlaytestAssignmentOutcome {
    readonly gameOutcome: PlaytestGameOutcomeKind | null;
}

export const PLAYTESTS_BATCH_STATES = ["queued", "running", "completed", "failed", "cancelled", "truncated"] as const;
export type PlaytestBatchState = (typeof PLAYTESTS_BATCH_STATES)[number];
export const PLAYTESTS_BATCH_CANCELLATION_REASONS = ["cancelled", "approval-revoked", "workspace-disabled"] as const;
export type PlaytestBatchCancellationReason = (typeof PLAYTESTS_BATCH_CANCELLATION_REASONS)[number];
export type PlaytestBatchFailureReason = "nonterminal-batch-recovered";

export type PlaytestCoverageCellStatus = "unsupported" | "unsupported-modality" | "not-assigned" | "partial" | "covered" | "insufficient";

/**
One frozen mechanic × phase × scenario × cohort × policy × modality cell.
*/
export interface PlaytestCoverageManifestCell {
    readonly coverageMetricId: string;
    readonly metricVersion: number;
    readonly mechanicKey: string;
    readonly phaseId: string | null;
    readonly scenarioFamily: string;
    readonly cohort: string;
    readonly policy: string;
    readonly modality: PlaytestCoverageModality;
    readonly analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
    readonly requiredOpportunities: number;
    readonly requiredIndependentUnits: number;
    readonly unsupportedReason: string | null;
    readonly assignedEpisodes: number;
    readonly observedEpisodes: number;
    readonly missingAssignments: number;
    readonly unresolvedCohortAssignments: number;
    readonly missingMetricResults: number;
    readonly observedOpportunities: number;
    readonly eligibleOpportunities: number;
    readonly missingOpportunities: number;
    /**
  Null when identities cannot be proven additive across episode rows.
  */
    readonly observedIndependentUnits: number | null;
    readonly missingReasons: readonly PlaytestMissingReason[];
    readonly status: PlaytestCoverageCellStatus;
}

/**
Content-addressed coverage plan and observed batch counts.
*/
export interface PlaytestCoverageManifest {
    readonly schema: typeof PLAYTESTS_COVERAGE_MANIFEST_SCHEMA;
    readonly workspaceId: string;
    readonly batchId: string;
    readonly buildSha: string;
    readonly rubricHash: string;
    readonly assignmentManifestHash: string;
    readonly mode: "headless" | "browser" | "native-visual";
    readonly generatedAt: string;
    readonly assignedEpisodes: number;
    readonly observedEpisodes: number;
    readonly cells: readonly PlaytestCoverageManifestCell[];
    readonly contentHash: string;
}

/**
Shared indexed/lifecycle fields for one execution-mode batch.
*/
interface PlaytestBatchBase {
    readonly schema: typeof PLAYTESTS_BATCH_SCHEMA;
    readonly batchId: string;
    readonly revision: number;
    readonly workspaceId: string;
    readonly measurementVersion: string;
    readonly policyIds: readonly string[];
    readonly cohortIds: readonly string[];
    readonly scenarioIds: readonly string[];
    /**
  Null only when assignment inventory is unavailable/legacy; frozen batches use [] when none are terminally unobserved.
  */
    readonly unobservedAssignments: readonly PlaytestAssignmentOutcome[] | null;
    readonly reviewPackets: readonly PlaytestReviewPacketReceipt[];
    readonly reviewReceipts: readonly PlaytestReviewReceipt[];
    readonly status: PlaytestBatchState;
    readonly cancellationReason: PlaytestBatchCancellationReason | null;
    readonly failureReason: PlaytestBatchFailureReason | null;
    readonly counts: PlaytestCompletionCounts;
    readonly budget: {
        readonly assignedEpisodes: number;
        readonly maxStepsPerEpisode: number;
        readonly wallTimeMs: number;
        readonly critiqueBudget: number;
        readonly actualCritiques: number;
    };
    readonly startedAt: string | null;
    readonly completedAt: string | null;
    readonly createdAt: string;
    readonly provenance: Omit<PlaytestProvenance, "buildSha"> & {
        readonly buildSha: string | null;
    };
    readonly evaluationIds: readonly string[];
    readonly spanIds: readonly string[];
}

/**
Workspace-scoped adapter batch; engine/build identity is mandatory.
*/
export interface PlaytestAdapterBatch extends PlaytestBatchBase {
    readonly executionMode: "adapter-accelerated";
    readonly repository: string;
    readonly buildSha: string;
    readonly gameBuild: string | null;
    /**
  SHA-256 of the canonical JSON of the build's `autodev.jsonc`
  `playtest.config` section; comments and other sections do not change it.
  */
    readonly configHash: string;
    /**
  SHA-256 of the canonical JSON of the build's `playtest.rubric` section.
  */
    readonly rubricHash: string;
    readonly actionSchemaHash: string | null;
    readonly observationSchemaHash: string | null;
    readonly eventSchemaHash: string | null;
    readonly protocolVersion: 1;
    readonly assignmentInventory: PlaytestAdapterBatchAssignmentInventory;
    /**
  Null only for legacy records or incomplete historical runs.
  */
    readonly coverageManifest: PlaytestCoverageManifest | null;
    readonly reviewSelection: PlaytestBatchReviewSelection;
    readonly provenance: Omit<PlaytestProvenance, "buildSha"> & {
        readonly buildSha: string;
    };
}

/**
Workspace-scoped rendered-UI batch; unavailable engine facts stay null.
*/
export interface PlaytestVisualBatch extends PlaytestBatchBase {
    readonly executionMode: "autonomous-visual";
    readonly repository: null;
    readonly buildSha: null;
    readonly gameBuild: null;
    readonly configHash: null;
    readonly rubricHash: null;
    readonly actionSchemaHash: null;
    readonly observationSchemaHash: null;
    readonly eventSchemaHash: null;
    readonly protocolVersion: null;
    readonly assignmentInventory: {
        readonly status: "frozen-visual";
        readonly manifest: PlaytestVisualAssignmentManifest;
    };
    readonly coverageManifest: null;
    readonly reviewSelection: {
        readonly status: "unavailable";
        readonly reason: "visual-discovery-session-level";
    };
    readonly reviewPackets: readonly [];
    readonly reviewReceipts: readonly [];
    readonly provenance: Omit<PlaytestProvenance, "buildSha"> & {
        readonly buildSha: null;
    };
}

export type PlaytestAdapterBatchAssignmentInventory =
    | {
          readonly status: "frozen";
          readonly manifest: PlaytestAdapterAssignmentManifest;
      }
    | {
          readonly status: "unavailable";
          readonly reason: "recorded-before-assignment-manifests";
      };

/**
Exactly one measured execution mode per batch; no mixed source facts.
*/
export type PlaytestBatch = PlaytestAdapterBatch | PlaytestVisualBatch;

/**
Immutable benchmark contract for a comparable build cohort.
*/
export interface PlaytestBenchmark {
    readonly benchmarkId: string;
    readonly version: number;
    readonly workspaceId: string;
    readonly referenceBuildSha: string;
    readonly scenarioInventory: readonly {
        readonly scenarioId: string;
        readonly family: string;
        readonly weight: number;
    }[];
    readonly seedInventory: readonly {
        readonly seed: string;
        readonly purpose: "discovery" | "confirmation" | "regression";
    }[];
    readonly policyVersions: Readonly<Record<string, string>>;
    readonly competenceReportRefs: readonly PlaytestEvidenceLocator[];
    readonly memoryResetRules: string;
    readonly engineEnvironmentHash: string;
    readonly actionSchemaHash: string;
    readonly observationSchemaHash: string;
    readonly eventSchemaHash: string;
    readonly metricRegistryHash: string;
    readonly rubricHash: string;
    readonly captureMode: "headless" | "browser" | "native-visual";
    readonly measurementVersion: string;
    readonly primaryMetricIds: readonly string[];
    readonly guardrailMetricIds: readonly string[];
    readonly practicalMargins: Readonly<Record<string, number>>;
    readonly independentUnit: "episode" | "learner" | "participant" | "cluster";
    readonly precisionPlanRef: string;
    readonly missingnessBound: number;
    readonly refreshPolicy: string;
    readonly createdAt: string;
    readonly createdBy: string;
    /**
  Frozen benchmark cohort weight vector. Drives the §10/§11 mix-shift
  gate so per-cohort observations are standardized against a single
  canonical distribution instead of the build's sample mix.
  Cohort keys are unique non-empty IDs; weights are finite positive
  numbers summing to 1.0 within the canonical hash tolerance.
  */
    readonly cohortWeights: Readonly<Record<string, number>>;
    readonly contentHash: string;
}

/**
Canonical frozen experiment manifest; no moving branch is an approved treatment.
*/
export interface PlaytestExperiment {
    readonly schema: typeof PLAYTESTS_EXPERIMENT_SCHEMA;
    readonly experimentId: string;
    readonly version: number;
    readonly workspaceId: string;
    readonly findingIds: readonly string[];
    readonly hypothesis: string;
    readonly falsifier: string;
    readonly alternativeExplanations: readonly string[];
    readonly benchmarkId: string;
    readonly baseline: PlaytestVersionedReference;
    readonly treatment: PlaytestVersionedReference;
    readonly approvalId: string | null;
    readonly exposureUnit: "episode" | "learner" | "participant" | "cluster";
    readonly allocationSeed: string;
    readonly allocationMethod: string;
    readonly cohort: string;
    readonly memoryInitialization: string;
    readonly pairMap: Readonly<Record<string, string>>;
    readonly assignmentMap: Readonly<Record<string, string>>;
    readonly discoveryInventory: readonly string[];
    readonly confirmationInventory: readonly string[];
    readonly primaryMetricId: string;
    readonly guardrailMetricIds: readonly string[];
    readonly analysisPlan: string;
    readonly missingnessPlan: string;
    readonly multiplicityPlan: string;
    readonly budget: {
        readonly maxAssignments: number;
        readonly maxCritiques: number;
        readonly maxWallTimeMs: number;
    };
    readonly stoppingRule: string;
    readonly state: PlaytestExperimentState;
    readonly attemptIds: readonly string[];
    readonly comparisonId: string | null;
    readonly ownerDecision: string | null;
    readonly rollbackRefs: readonly string[];
    readonly createdAt: string;
    readonly contentHash: string;
}

export interface PlaytestEvidenceTraceEvent {
    readonly eventId: string;
    readonly type: string;
    readonly phaseId: string | null;
    readonly revision: number;
}

/**
Strictly player-visible, Runtime-projected trace step supplied to critique.
*/
export interface PlaytestEvidenceTraceStep {
    readonly step: number;
    readonly phaseId: string | null;
    readonly revisionBefore: number;
    readonly revisionAfter: number | null;
    readonly observationVisibility: "structured" | "visual-only";
    readonly visibleObservation: PlaytestJsonValue;
    readonly legalActionIds: readonly string[];
    readonly selectedActionId: string | null;
    readonly preActionPrediction: PlaytestJsonValue | null;
    readonly authoritativeOutcome: PlaytestJsonValue | null;
    readonly events: readonly PlaytestEvidenceTraceEvent[];
    readonly frameRefs: readonly PlaytestEvidenceLocator[];
}

export type PlaytestEvidenceSelectionReason = "event-bearing-step" | "terminal" | "ordinary-sample";

export interface PlaytestEvidenceWindow {
    readonly startStep: number;
    readonly endStep: number;
    readonly selectionReasons: readonly PlaytestEvidenceSelectionReason[];
    readonly steps: readonly PlaytestEvidenceTraceStep[];
}

export interface PlaytestOmittedEvidenceWindow {
    readonly startStep: number;
    readonly endStep: number;
    readonly reason: "ordinary-sampling" | "packet-budget";
}

export interface PlaytestEvidenceSuppliedArtifact {
    readonly kind: "trace" | "frame";
    readonly artifactId: string;
    readonly sha256: string;
}

export interface PlaytestEvidenceOmittedArtifact {
    readonly kind: "frame";
    readonly artifactId: string;
    readonly step: number;
    readonly reason: "missing" | "expired" | "invalid-reference" | "unsupported-media" | "step-not-selected";
}

/**
Target-owned metric semantics supplied with the exact session evidence.
*/
export interface PlaytestEvidenceMetricIntentV2 {
    readonly metricId: string;
    readonly version: number;
    readonly mechanicKey: string;
    readonly audience: string;
    readonly numerator: string;
    readonly denominator: string;
    readonly unit: string;
    readonly polarity: string;
    readonly targetBand: readonly [number | null, number | null];
    readonly exposurePredicate: string;
    readonly eventFields: readonly string[];
}

/**
Metric intent fields needed to pool only semantically additive rows.
*/
export interface PlaytestEvidenceMetricIntent extends PlaytestEvidenceMetricIntentV2 {
    readonly analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
    readonly aggregationWindow: "whole-episode" | "phase" | "session" | "response";
    readonly aggregation: "ratio-of-sums-within-scenario" | "native-item-mean-and-category-distribution" | "descriptive";
}

/**
Numeric-only source projection for one sibling episode in a packet.
*/
export interface PlaytestEvidenceCrossSessionMetric {
    readonly metricId: string;
    readonly metricVersion: number | string;
    readonly phaseId: string | null;
    readonly estimate: number | null;
    readonly opportunityCount: number | null;
    readonly coverage: number;
    readonly missing: number;
    readonly missingReasons: readonly PlaytestMissingReason[];
    readonly independentUnits: number;
    readonly unit: string;
}

/**
Player-visible and evaluator-backed summary for a cited sibling episode.
*/
export interface PlaytestEvidenceCrossSessionEpisode {
    readonly workspaceId: string;
    readonly batchId: string;
    readonly buildSha: string;
    readonly rubricHash: string;
    readonly episodeId: string;
    readonly episodeRevision: number;
    readonly assignmentId: string;
    readonly scenarioId: string;
    readonly scenarioFamily: string;
    readonly policyId: string;
    readonly policyVersion: string;
    readonly cohort: string;
    readonly outcome: PlaytestGameOutcomeKind;
    readonly outcomeMetrics: Readonly<Record<string, number | null>>;
    readonly metrics: readonly PlaytestEvidenceCrossSessionMetric[];
}

/**
Deterministic selected context; the inclusion probability is conditional on this recorded inventory.
*/
export type PlaytestEvidenceCrossSessionContext =
    | {
          readonly status: "included";
          readonly inventoryHash: string;
          readonly selectionSeed: string;
          readonly eligibleSessions: number;
          readonly inclusionProbability: number;
          readonly selectionMethod: "seeded-uniform-within-batch-v1";
          readonly sessions: readonly PlaytestEvidenceCrossSessionEpisode[];
      }
    | {
          readonly status: "unavailable";
          readonly reason: string;
          readonly inventoryHash: string;
          readonly eligibleSessions: 0;
      };

/**
Shared immutable fields across persisted packet versions.
*/
export interface PlaytestEvidencePacketFields {
    readonly packetId: string;
    readonly workspaceId: string;
    readonly batchId: string;
    readonly episodeId: string;
    readonly episodeRevision: number;
    readonly assignmentId: string;
    readonly buildSha: string;
    readonly gameBuild: string;
    readonly scenarioId: string;
    readonly scenarioFamily: string;
    readonly policyId: string;
    readonly policyVersion: string;
    readonly cohort: string;
    readonly outcome: PlaytestGameOutcomeKind;
    readonly outcomeMetrics: Readonly<Record<string, number | null>>;
    readonly observationMode: "headless" | "browser" | "native-visual";
    readonly sourceStepCount: number;
    readonly rubricHash: string;
    readonly rubricVersion: string;
    readonly audience: string;
    readonly metricIntent: readonly PlaytestEvidenceMetricIntentV2[];
    readonly dimensionRubrics: readonly PlaytestDimensionRubric[];
    readonly metrics: readonly PlaytestNumericResult[];
    readonly coverageCells: readonly PlaytestCoverageManifestCell[];
    readonly coverageManifestHash: string;
    readonly chronologicalSummary: string;
    readonly traceArtifactId: string;
    readonly selectedWindows: readonly PlaytestEvidenceWindow[];
    readonly omittedWindows: readonly PlaytestOmittedEvidenceWindow[];
    readonly omittedArtifacts: readonly PlaytestEvidenceOmittedArtifact[];
    readonly suppliedArtifacts: readonly PlaytestEvidenceSuppliedArtifact[];
    readonly visibleEvidenceOnly: true;
    readonly criticRole: "playtest-analyst";
    readonly modelId: string | null;
    readonly modelRevision: string | null;
    readonly promptHash: string | null;
    readonly measurementVersion: string;
    /**
  Conservative UTF-8 byte upper bound on model tokens for this packet.
  */
    readonly tokenBudget: number;
    readonly generatedAt: string;
}

/**
Persisted schema-v1 packets remain readable with cross-session context absent.
*/
export interface PlaytestEvidencePacketV1 extends PlaytestEvidencePacketFields {
    readonly schema: typeof PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V1;
}

/**
New bounded packet with a deterministic sample of sibling episode summaries.
*/
export interface PlaytestEvidencePacketV2 extends PlaytestEvidencePacketFields {
    readonly schema: typeof PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V2;
    readonly crossSessionContext: PlaytestEvidenceCrossSessionContext;
}

/**
New packets freeze aggregation semantics alongside each metric intent.
*/
export interface PlaytestEvidencePacketV3 extends PlaytestEvidencePacketFields {
    readonly schema: typeof PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V3;
    readonly metricIntent: readonly PlaytestEvidenceMetricIntent[];
    readonly crossSessionContext: PlaytestEvidenceCrossSessionContext;
}

/**
Current packets preserve the episode's exact execution/source provenance.
*/
export interface PlaytestEvidencePacketV4 extends PlaytestEvidencePacketFields {
    readonly schema: typeof PLAYTESTS_EVIDENCE_PACKET_SCHEMA;
    readonly metricIntent: readonly PlaytestEvidenceMetricIntent[];
    readonly crossSessionContext: PlaytestEvidenceCrossSessionContext;
    readonly executionProvenance: PlaytestExecutionProvenance;
}

/**
Readable packet history; new builders create only schema v4 packets.
*/
export type PlaytestEvidencePacket = PlaytestEvidencePacketV1 | PlaytestEvidencePacketV2 | PlaytestEvidencePacketV3 | PlaytestEvidencePacketV4;

/**
JSON media type used by Runtime's content-addressed packet artifact store.
*/
export const PLAYTESTS_EVIDENCE_PACKET_MEDIA_TYPE = "application/vnd.autodev.playtest-evidence-packet+json" as const;
/**
JSON media type for the separately typed, unscored discovery packet.
*/
export const PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE = "application/vnd.autodev.playtest-discovery-evidence-packet+json" as const;

/**
Versioned analyst review; facts, interpretations and human outcomes stay separate.
*/
export interface PlaytestSessionReview {
    readonly schema: typeof PLAYTESTS_SESSION_REVIEW_SCHEMA;
    readonly reviewId: string;
    readonly version: number;
    readonly episodeId: string;
    readonly supersedes: string | null;
    /**
  Null only for migrated reviews predating frozen analyst input packets.
  */
    readonly evidencePacket: PlaytestEvidencePacketReference | null;
    readonly authorRole: "playtest-analyst";
    readonly authorId: string;
    readonly rubricHash: string;
    readonly measurementVersion: string;
    readonly provenance: PlaytestProvenance;
    readonly chronologicalSummary: string;
    readonly authoritativeMetrics: readonly PlaytestNumericResult[];
    readonly observations: readonly PlaytestReviewClaim[];
    readonly interpretations: readonly PlaytestReviewClaim[];
    readonly anchors: readonly PlaytestDimensionAnchor[];
    readonly alternativeExplanations: readonly string[];
    readonly reportCompleteness: PlaytestReviewCompleteness;
    readonly experiments: readonly {
        readonly hypothesis: string;
        readonly falsifier: string;
        readonly metricId: string;
        readonly controls: readonly string[];
        readonly budget: string;
    }[];
    readonly status: "verified" | "corroborated" | "hypothesis" | "not observed";
    readonly findings: readonly PlaytestFinding[];
    readonly evidenceRefs: readonly PlaytestEvidenceLocator[];
    readonly createdAt: string;
    readonly notes: string;
}

/**
Workspace-owned stored packet reference embedded in the immutable review.
*/
export interface PlaytestEvidencePacketReference {
    readonly packetId: string;
    readonly artifact: PlaytestArtifactReference;
}

/**
Workspace-owned discovery packet artifact; never a confirmatory packet.
*/
export interface PlaytestDiscoveryEvidencePacketReference {
    readonly packetId: string;
    readonly artifact: PlaytestArtifactReference;
}

/**
Persisted hypothesis-only analyst output for one visual discovery episode.
*/
export interface PlaytestDiscoverySessionReview {
    readonly schema: typeof PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA;
    readonly analysisKind: "discovery";
    readonly reviewId: string;
    readonly version: number;
    readonly workspaceId: string;
    readonly batchId: string;
    readonly episodeId: string;
    readonly supersedes: string | null;
    readonly evidencePacket: PlaytestDiscoveryEvidencePacketReference;
    readonly authorRole: "playtest-analyst";
    readonly authorId: string;
    readonly measurementVersion: string;
    readonly chronologicalSummary: string;
    readonly observations: readonly {
        readonly hypothesisId: string;
        readonly status: "hypothesis" | "not-observed";
        readonly text: string;
        readonly evidenceRefs: readonly PlaytestEvidenceLocator[];
    }[];
    readonly interpretations: readonly {
        readonly hypothesisId: string;
        readonly status: "hypothesis" | "not-observed";
        readonly text: string;
        readonly evidenceRefs: readonly PlaytestEvidenceLocator[];
    }[];
    readonly alternativeExplanations: readonly {
        readonly hypothesisId: string;
        readonly status: "hypothesis" | "not-observed";
        readonly text: string;
        readonly evidenceRefs: readonly PlaytestEvidenceLocator[];
    }[];
    readonly experiments: readonly {
        readonly hypothesis: string;
        readonly falsifier: string;
        readonly controls: readonly string[];
        readonly budget: string;
        readonly evidenceRefs: readonly PlaytestEvidenceLocator[];
    }[];
    readonly evidenceRefs: readonly PlaytestEvidenceLocator[];
    readonly createdAt: string;
    readonly status: "hypothesis" | "not observed";
}

/**
Evidence citation tied to the exact session packet used in a batch synthesis.
*/
export interface PlaytestCrossSessionEvidenceReference {
    readonly episodeId: string;
    readonly packetId: string;
    readonly locator: PlaytestEvidenceLocator;
}

/**
One cross-session theme; this is always a hypothesis, never verification.
*/
export interface PlaytestCrossSessionClaim {
    readonly kind: "pattern" | "counterexample" | "confounder";
    readonly text: string;
    readonly evidenceRefs: readonly PlaytestCrossSessionEvidenceReference[];
}

/**
Falsifiable follow-up grounded in one or more contributing session packets.
*/
export interface PlaytestCrossSessionExperiment {
    readonly hypothesis: string;
    readonly falsifier: string;
    readonly metricId: string;
    readonly controls: readonly string[];
    readonly budget: string;
    readonly evidenceRefs: readonly PlaytestCrossSessionEvidenceReference[];
}

export interface PlaytestCrossSessionMetricPacketReference {
    readonly episodeId: string;
    readonly batchId: string;
    readonly packetId: string;
}

/**
A descriptive pooled ratio over one exact measurement stratum.
*/
export interface PlaytestCrossSessionMetricAggregate {
    readonly metricId: string;
    readonly metricVersion: number | string;
    readonly phaseId: string | null;
    readonly unit: string;
    readonly aggregation: "ratio-of-sums-within-scenario";
    readonly aggregationWindow: PlaytestEvidenceMetricIntent["aggregationWindow"];
    readonly analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
    readonly buildSha: string;
    readonly gameBuild: string;
    readonly rubricHash: string;
    readonly evaluatorHash: string;
    readonly measurementVersion: string;
    readonly scenarioId: string;
    readonly scenarioFamily: string;
    readonly policyId: string;
    readonly policyVersion: string;
    readonly cohort: string;
    readonly observationMode: "headless" | "browser" | "native-visual";
    /**
  Indices into the aggregation's canonical, episode-sorted sourcePackets list.
  */
    readonly sourcePacketIndices: readonly number[];
    readonly sessionCount: number;
    readonly numerator: number;
    readonly denominator: number;
    readonly opportunityCount: number | null;
    readonly missing: number;
    readonly missingReasons: readonly PlaytestMissingReason[];
    readonly estimate: number | null;
    readonly coverage: number | null;
    /**
  Learner/participant/cluster identity is intentionally not summed.
  */
    readonly independentUnits: number | null;
}

export interface PlaytestCrossSessionMetricAggregationFields {
    readonly workspaceId: string;
    readonly analysisId: string;
    readonly status: "available" | "partial" | "no-applicable-metrics" | "insufficient-packets" | "unavailable" | "not-recorded";
    readonly method: "ratio-of-sums-within-identical-stratum-v1";
    readonly sourcePackets: readonly PlaytestCrossSessionMetricPacketReference[];
    readonly rows: readonly PlaytestCrossSessionMetricAggregate[];
    readonly omittedMetrics: readonly {
        readonly metricId: string;
        readonly metricVersion: number | string;
        readonly reason: "unsupported-aggregation" | "missing-frozen-semantics" | "not-recorded";
    }[];
    readonly reason:
        | "fewer-than-two-packets"
        | "no-applicable-metric-rows"
        | "no-supported-aggregation"
        | "aggregation-result-exceeds-budget"
        | "historical-packet-predates-aggregation-semantics"
        | "historical-synthesis-predates-aggregation"
        | null;
}

/**
Runtime/Core computed from the exact frozen packets, never model-authored.
*/
export interface PlaytestCrossSessionMetricAggregation extends PlaytestCrossSessionMetricAggregationFields {
    readonly schema: "autodev-playtest-cross-session-metric-aggregation-v1";
}

/**
Immutable, separately-owned synthesis across selected session packets.
It cannot be confused with a single-session review or claim verification.
*/
export interface PlaytestCrossSessionSynthesis {
    readonly schema: typeof PLAYTESTS_CROSS_SESSION_SYNTHESIS_SCHEMA;
    readonly synthesisId: string;
    readonly version: 1;
    readonly analysisId: string;
    readonly workspaceId: string;
    readonly authorRole: "playtest-analyst";
    readonly authorId: string;
    readonly modelId: string | null;
    readonly modelRevision: string | null;
    readonly promptHash: string | null;
    readonly generatedAt: string;
    readonly status: "hypothesis";
    readonly summary: string;
    readonly contributors: readonly {
        readonly episodeId: string;
        readonly batchId: string;
        readonly packetId: string;
    }[];
    /**
  Every packet id allowed into the analysis, including packets not cited.
  */
    readonly packetEligibleEpisodeIds: readonly string[];
    readonly metricAggregation: PlaytestCrossSessionMetricAggregation;
    readonly claims: readonly PlaytestCrossSessionClaim[];
    readonly experiments: readonly PlaytestCrossSessionExperiment[];
}

/**
Instrument identities accepted by the consented human-study import path.
*/
export const PLAYTESTS_HUMAN_INSTRUMENTS = ["miniPXI", "PXI", "project-authored"] as const;
export type PlaytestHumanInstrument = (typeof PLAYTESTS_HUMAN_INSTRUMENTS)[number];

/**
Frozen, game/build-specific plan for a separate A/B preference question.
*/
export interface PlaytestHumanPreferencePlan {
    readonly analysisPlanRef: string;
    readonly questionVersion: string;
    readonly questionHash: string;
    readonly buildA: PlaytestVersionedReference;
    readonly buildB: PlaytestVersionedReference;
    readonly maximumExclusionRate: number;
    readonly practicalMargin: number;
    readonly minimumIndependentParticipants: number;
    readonly interval: {
        readonly method: string;
        readonly libraryVersion: string;
        readonly confidenceLevel: number;
        readonly resamples: number | null;
        readonly seed: string | null;
    };
}

/**
Approved human study metadata; participant identity stays in its consent owner.
*/
export interface HumanPlaytestStudy {
    readonly schema: typeof PLAYTESTS_HUMAN_STUDY_SCHEMA;
    readonly studyId: string;
    readonly version: number;
    readonly workspaceId: string;
    readonly benchmarkId: string;
    /**
  Exact immutable builds permitted for this study's exposures.
  */
    readonly allowedBuilds: readonly PlaytestVersionedReference[];
    /**
  Optional separate post-play preference plan; never an instrument item.
  */
    readonly preferencePlan?: PlaytestHumanPreferencePlan;
    /**
  Hash of the operator-approved item→construct map for full PXI, otherwise null.
  */
    readonly pxiItemConstructMappingHash: string | null;
    readonly instrument: PlaytestHumanInstrument;
    readonly instrumentVersion: string;
    readonly instrumentHash: string;
    readonly consentVersion: string;
    readonly consentScope: string;
    readonly approved: boolean;
    readonly approvedBy: string | null;
    readonly responseWindowMs: number;
    readonly minimumExposureMs: number;
    readonly orderDesign: "A/B" | "AB/BA" | "single-build";
    readonly independentUnit: "participant" | "participant-pair";
    readonly missingItemPolicy: "null-construct" | "item-wise";
    readonly invitedCount: number;
    readonly eligibleCount: number;
    readonly respondedCount: number;
    readonly withdrawnCount: number;
    readonly createdAt: string;
}

/**
Consent-scoped response item; raw free-text/direct identity are not stored here.
*/
export interface HumanExperienceResponse {
    readonly studyId: string;
    readonly responseId: string;
    readonly revision: number;
    readonly supersedes: string | null;
    readonly pseudonymousParticipantId: string;
    readonly consentVersion: string;
    readonly consentScope: string;
    readonly instrument: PlaytestHumanInstrument;
    readonly instrumentVersion: string;
    readonly instrumentHash: string;
    readonly build: PlaytestVersionedReference;
    readonly episodeId: string;
    readonly exposureStartedAt: string;
    readonly exposureEndedAt: string;
    readonly order: "A-first" | "B-first" | "single-build";
    readonly submittedAt: string;
    readonly itemId: PlaytestMiniPxiItem | string;
    readonly nativeValue: number | null;
    readonly missingReason?: PlaytestMissingReason;
    readonly withdrawn: boolean;
}

/**
Human-data-grounded policy validity; absent human samples remain unvalidated.
*/
export interface PlayerPolicyValidity {
    readonly workspaceId: string;
    readonly buildSha: string;
    readonly cohortId: string;
    readonly observationSchemaHash: string;
    readonly actionSchemaHash: string;
    readonly policyId: string;
    readonly policyVersion: string;
    readonly heldOutHumanStateIds: readonly string[];
    readonly competence: "passed" | "failed" | "insufficient" | "unvalidated-synthetic";
    readonly legalityRate: number | null;
    readonly repeatability: number | null;
    readonly actionAgreement: number | null;
    readonly distributionDivergence: number | null;
    readonly coverage: number;
    readonly failureModes: readonly string[];
    readonly interval: PlaytestComparison["metrics"][number]["interval"];
    readonly createdAt: string;
}

/**
Blinded repeat/second-judge validation for an exact measurement version.
*/
export interface PlaytestJudgeValidation {
    readonly validationId: string;
    readonly workspaceId: string;
    readonly measurementVersion: string;
    readonly referenceCorpusVersion: string;
    readonly repeatAgreement: number | null;
    readonly secondJudgeAgreement: number | null;
    readonly diagnosticPrecision: number | null;
    readonly diagnosticRecall: number | null;
    readonly humanPredictionError: number | null;
    readonly costPerReviewedEpisode: number | null;
    readonly thresholdsHash: string;
    readonly status: "passed" | "failed" | "insufficient" | "stale";
    readonly quarantinedClaimTypes: readonly string[];
    readonly createdAt: string;
}

export interface PlaytestCadenceConfig {
    readonly workspaceId: string;
    readonly enabled: boolean;
    readonly tiers: Readonly<
        Record<
            string,
            {
                readonly assignments: number;
                readonly critiques: number;
                readonly wallTimeMs: number;
            }
        >
    >;
    readonly retryableInfrastructureAttempts: 0 | 1 | 2;
    readonly retentionDays: number;
    readonly issueReporting: "disabled" | "review";
}

export interface PlaytestFixLineage {
    readonly findingId: string;
    readonly experimentId: string | null;
    readonly issueRef: string | null;
    readonly pullRequestRef: string | null;
    readonly candidateBuildSha: string | null;
    readonly retestBatchIds: readonly string[];
    readonly comparisonIds: readonly string[];
    readonly verificationStage:
        "not-yet-validated" | "fixed-on-reproduced-case" | "sustained-improvement" | "regressed-elsewhere" | "insufficient-evidence";
    readonly recurrenceCount: number;
    readonly lastVerifiedBuild: string | null;
    readonly nextReviewAt: string | null;
}

const OBSERVATION_CONTRACT_FIELDS = [
    "schemaVersion",
    "schemaHash",
    "mode",
    "cohort",
    "visibilityMode",
    "fields",
    "uiEquivalence",
    "conformanceFixtureHash"
] as const;
const OBSERVATION_FIELD_PROPERTIES = ["fieldPath", "unit", "displayRounding", "revelationTiming", "playerRuleRef"] as const;
const OBSERVATION_NULLABLE_PROPERTIES = ["unit", "displayRounding", "playerRuleRef"] as const;
const OBSERVATION_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const OBSERVATION_ARRAY_INDEX_PATTERN = /^(0|[1-9]\d{0,3})$/u;
const OBSERVATION_FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_OBSERVATION_PATH_SEGMENTS = 32;
const MAX_OBSERVATION_ARRAY_INDEX = 4095;
const MAX_OBSERVATION_FIELDS = 4096;

function assertOnlyKeys(value: Readonly<Record<string, unknown>>, allowed: readonly string[], field: string): void {
    const known = new Set(allowed);
    if (Object.keys(value).some((key) => !known.has(key))) {
        throw new TypeError(field + " has an unknown field.");
    }
}

function assertNonEmptyArtifactString(value: unknown, field: string): asserts value is string {
    if (typeof value !== "string" || value.trim().length === 0) {
        throw new TypeError(field + " must be a non-empty string.");
    }
}

function assertObservationField(value: unknown, seenPaths: Set<string>): void {
    if (!isRecord(value)) throw new TypeError("Observation allowlist entry must be an object.");
    assertOnlyKeys(value, OBSERVATION_FIELD_PROPERTIES, "Observation field");
    const fieldPath = value.fieldPath;
    assertNonEmptyArtifactString(fieldPath, "Observation fieldPath");
    const pathSegments = fieldPath.split(".");
    if (
        pathSegments.length > MAX_OBSERVATION_PATH_SEGMENTS ||
        pathSegments.some(
            (segment) =>
                !OBSERVATION_PATH_SEGMENT_PATTERN.test(segment) ||
                OBSERVATION_FORBIDDEN_PATH_SEGMENTS.has(segment) ||
                (OBSERVATION_ARRAY_INDEX_PATTERN.test(segment) && Number(segment) > MAX_OBSERVATION_ARRAY_INDEX)
        )
    ) {
        throw new TypeError("Observation fieldPath must use safe dot-separated keys or bounded array indices.");
    }
    assertNonEmptyArtifactString(value.revelationTiming, "Observation revelationTiming");
    for (const field of OBSERVATION_NULLABLE_PROPERTIES) {
        if (value[field] !== null && typeof value[field] !== "string") {
            throw new TypeError("Observation field metadata must be a string or null.");
        }
    }
    if ([...seenPaths].some((known) => known === fieldPath || known.startsWith(fieldPath + ".") || fieldPath.startsWith(known + "."))) {
        throw new TypeError("Observation fieldPath entries must be unique and non-overlapping.");
    }
    seenPaths.add(fieldPath);
}

export const PLAYTEST_HIGHLIGHT_MEDIA_TYPE = "image/gif" as const;
export const PLAYTEST_HIGHLIGHT_MAX_CLIPS_PER_EPISODE = 4;
export const PLAYTEST_HIGHLIGHT_MAX_FRAMES_PER_CLIP = 12;
export const PLAYTEST_HIGHLIGHT_MAX_BYTES = 8 * 1024 * 1024;

export const PLAYTEST_HIGHLIGHT_REASONS = ["anomaly-or-termination", "event-sequence", "progress-milestone", "session-summary"] as const;

export type PlaytestHighlightReason = (typeof PLAYTEST_HIGHLIGHT_REASONS)[number];

/**
Bounded animated GIF clip highlighting an important playtest sequence.
*/
export interface PlaytestHighlightClip {
    readonly id: string;
    readonly mediaType: typeof PLAYTEST_HIGHLIGHT_MEDIA_TYPE;
    readonly sha256: string;
    readonly bytes: number;
    readonly title: string;
    readonly reason: PlaytestHighlightReason;
    readonly startStep: number;
    readonly endStep: number;
    readonly frameCount: number;
    readonly durationMs: number;
    readonly frameIds: readonly string[];
}

const HIGHLIGHT_CLIP_KEYS = [
    "id",
    "mediaType",
    "sha256",
    "bytes",
    "title",
    "reason",
    "startStep",
    "endStep",
    "frameCount",
    "durationMs",
    "frameIds"
] as const;

const MAX_HIGHLIGHT_TITLE_LENGTH = 160;
const MAX_HIGHLIGHT_ID_LENGTH = 256;

/**
Core validation for episode highlight GIF clip descriptors.
*/
export function assertPlaytestHighlightClips(value: unknown): asserts value is readonly PlaytestHighlightClip[] {
    if (!Array.isArray(value)) {
        throw new TypeError("Playtest highlightClips must be an array.");
    }
    if (value.length > PLAYTEST_HIGHLIGHT_MAX_CLIPS_PER_EPISODE) {
        throw new TypeError("Playtest highlightClips exceeds maximum clips per episode.");
    }
    const seenIds = new Set<string>();
    for (const item of value) {
        assertPlaytestHighlightClip(item, seenIds);
    }
}

/**
One highlight clip's own identity: what it is called and what it holds.
*/
function assertPlaytestHighlightClip(item: unknown, seenIds: Set<string>): void {
    if (!isRecord(item)) {
        throw new TypeError("Playtest highlight clip entry must be an object.");
    }
    assertOnlyKeys(item, HIGHLIGHT_CLIP_KEYS, "Playtest highlight clip");
    assertNonEmptyArtifactString(item.id, "Playtest highlight clip id");
    if (item.id.length > MAX_HIGHLIGHT_ID_LENGTH) {
        throw new TypeError("Playtest highlight clip id exceeds maximum length.");
    }
    if (seenIds.has(item.id)) {
        throw new TypeError("Playtest highlight clip ids must be unique.");
    }
    seenIds.add(item.id);
    if (item.mediaType !== PLAYTEST_HIGHLIGHT_MEDIA_TYPE) {
        throw new TypeError("Playtest highlight clip mediaType must be image/gif.");
    }
    if (typeof item.sha256 !== "string" || !SHA256_PATTERN.test(item.sha256)) {
        throw new TypeError("Playtest highlight clip sha256 must be a SHA-256 hex digest.");
    }
    assertPlaytestHighlightClipTiming(item);
    assertPlaytestHighlightClipFrames(item);
}

/**
One highlight clip's own timing: how long it is and which frames it holds.
*/
function assertPlaytestHighlightClipTiming(item: Record<string, unknown>): void {
    if (!Number.isSafeInteger(item.bytes) || (item.bytes as number) < 6 || (item.bytes as number) > PLAYTEST_HIGHLIGHT_MAX_BYTES) {
        throw new TypeError("Playtest highlight clip bytes is out of bounds.");
    }
    assertNonEmptyArtifactString(item.title, "Playtest highlight clip title");
    if (item.title.length > MAX_HIGHLIGHT_TITLE_LENGTH) {
        throw new TypeError("Playtest highlight clip title exceeds maximum length.");
    }
    if (!(PLAYTEST_HIGHLIGHT_REASONS as readonly unknown[]).includes(item.reason)) {
        throw new TypeError("Playtest highlight clip reason is unsupported.");
    }
    if (!Number.isSafeInteger(item.startStep) || (item.startStep as number) < 0) {
        throw new TypeError("Playtest highlight clip startStep must be a non-negative integer.");
    }
    if (!Number.isSafeInteger(item.endStep) || (item.endStep as number) < (item.startStep as number)) {
        throw new TypeError("Playtest highlight clip endStep must be >= startStep.");
    }
    if (
        !Number.isSafeInteger(item.frameCount) ||
        (item.frameCount as number) < 1 ||
        (item.frameCount as number) > PLAYTEST_HIGHLIGHT_MAX_FRAMES_PER_CLIP
    ) {
        throw new TypeError("Playtest highlight clip frameCount is out of bounds.");
    }
    if (!Number.isSafeInteger(item.durationMs) || (item.durationMs as number) <= 0) {
        throw new TypeError("Playtest highlight clip durationMs must be a positive integer.");
    }
}

/**
The frames one highlight clip holds, and the count they must match.
*/
function assertPlaytestHighlightClipFrames(item: Record<string, unknown>): void {
    if (!Array.isArray(item.frameIds) || item.frameIds.length !== item.frameCount) {
        throw new TypeError("Playtest highlight clip frameIds must match frameCount.");
    }
    for (const frameId of item.frameIds) {
        assertNonEmptyArtifactString(frameId, "Playtest highlight clip frameId");
        if (frameId.length > MAX_HIGHLIGHT_ID_LENGTH) {
            throw new TypeError("Playtest highlight clip frameId exceeds maximum length.");
        }
    }
}

/**
Core validation for a game-owned, player-visible observation allowlist.
*/
export function assertPlaytestObservationContract(value: unknown): asserts value is PlaytestObservationContract {
    if (!isRecord(value)) throw new TypeError("Observation contract must be an object.");
    assertOnlyKeys(value, OBSERVATION_CONTRACT_FIELDS, "Observation contract");
    if (value.schemaVersion !== 1) throw new TypeError("Observation contract schemaVersion must be 1.");
    if (typeof value.schemaHash !== "string" || !SHA256_PATTERN.test(value.schemaHash)) {
        throw new TypeError("Observation contract schemaHash must be a SHA-256 hex digest.");
    }
    if (!(PLAYTESTS_GAME_MODES as readonly unknown[]).includes(value.mode)) {
        throw new TypeError("Observation contract mode is unsupported.");
    }
    assertNonEmptyArtifactString(value.cohort, "Observation contract cohort");
    if (value.visibilityMode !== "structured" && value.visibilityMode !== "visual-only") {
        throw new TypeError("Observation contract visibilityMode is invalid.");
    }
    if (!Array.isArray(value.fields) || value.fields.length === 0 || value.fields.length > MAX_OBSERVATION_FIELDS) {
        throw new TypeError("Observation contract fields must be a non-empty bounded allowlist.");
    }
    const seenPaths = new Set<string>();
    for (const field of value.fields) assertObservationField(field, seenPaths);
    if (value.uiEquivalence !== "verified" && value.uiEquivalence !== "unverified") {
        throw new TypeError("Observation contract uiEquivalence is invalid.");
    }
    const fixtureHash = value.conformanceFixtureHash;
    if (fixtureHash !== null && (typeof fixtureHash !== "string" || !SHA256_PATTERN.test(fixtureHash))) {
        throw new TypeError("Observation conformanceFixtureHash must be a SHA-256 digest or null.");
    }
    if (fixtureHash === null && value.uiEquivalence === "verified") {
        throw new TypeError("A verified observation requires a conformance fixture.");
    }
}
