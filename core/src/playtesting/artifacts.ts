import { isRecord } from "../shared/object-guards.ts";
import { SHA256_PATTERN } from "../shared/sha256.ts";
import type { PlaytestEpisodeToolCounts, PlaytestPageSignals, PlaytestReproduction } from "./episode-observations.ts";
import type { PlaytestArtifactReference, PlaytestEvidenceLocator, PlaytestReviewEvidenceReference } from "./evidence-locator.ts";
import type { PlaytestExecutionProvenance } from "./execution-provenance.ts";
import type { PlaytestJsonValue } from "./json-value.ts";
import type { PlaytestLaunchReceipt } from "./launch-receipt.ts";
import type { PlaytestGrantReference, PlaytestPersona, PlaytestRecordedLaunchSource } from "./launch-request.ts";
import type { PlaytestObservationalMeasures } from "./observational-measures.ts";
import type { PlaytestPlayerDebrief, PlaytestPlayerIdentity } from "./player-debrief.ts";
import {
    type PlaytestAssignmentManifest,
    type PlaytestAssignmentOutcome,
    type PlaytestCompletionCounts,
    type PlaytestEpisodeState,
    type PlaytestEpisodeTerminationReason,
    type PlaytestMiniPxiItem,
    type PlaytestMissingReason,
    type PlaytestProvenance,
    type PLAYTESTS_ANALYST_ROLE,
    type PLAYTESTS_BATCH_SCHEMA,
    type PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
    type PLAYTESTS_EPISODE_SCHEMA,
    type PLAYTESTS_HUMAN_STUDY_SCHEMA,
    type PlaytestVersionedReference
} from "./types.ts";

export const PLAYTESTS_GAME_OUTCOMES = ["win", "loss", "dnf", "other", "unknown"] as const;
export type PlaytestGameOutcomeKind = (typeof PLAYTESTS_GAME_OUTCOMES)[number];
export const PLAYTESTS_REPLAY_STATUSES = ["verified", "trace-replayable", "non-reproducible", "unavailable", "invalid"] as const;
export type PlaytestReplayStatus = (typeof PLAYTESTS_REPLAY_STATUSES)[number];

/**
Exact execution identity needed to replay or explicitly identify nondeterminism.
*/
export interface PlaytestEpisodeIdentity {
    readonly workspaceId: string;
    /**
  Null for a game launched from a URL, whose repository cannot be attested.
  */
    readonly repository: string | null;
    /**
  Null when the rendered build cannot be independently mapped to a revision.
  */
    readonly buildSha: string | null;
    readonly gameBuild: string | null;
    /**
  The agent that played, or null for an episode recorded before the player
  identity was.
  */
    readonly player: PlaytestPlayerIdentity | null;
    readonly modelId: string | null;
    readonly modelRevision: string | null;
    readonly observationSchemaHash: string;
    readonly actionSchemaHash: string;
    readonly eventSchemaHash: string;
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
Indexed episode summary. Full traces/media remain external bounded artifacts.
*/
export interface PlaytestEpisode {
    readonly schema: typeof PLAYTESTS_EPISODE_SCHEMA;
    readonly episodeId: string;
    readonly revision: number;
    readonly batchId: string;
    /**
  Batch-local frozen assignment this episode executed.
  */
    readonly assignmentId: string;
    /**
  Frozen execution mode and source/build facts; no mode is inferred at display time.
  */
    readonly executionProvenance: PlaytestExecutionProvenance;
    readonly launchSource: PlaytestRecordedLaunchSource;
    /**
  The workspace grant the episode ran under, or null when it predates grants.
  */
    readonly grant: PlaytestGrantReference | null;
    /**
  The player the episode was asked to play as, or null when it predates personas.
  */
    readonly persona: PlaytestPersona | null;
    /**
  How Runtime started the game. Null when Runtime started nothing: a URL
  source is already being served.
  */
    readonly launchReceipt: PlaytestLaunchReceipt | null;
    /**
  Explicit player-authored report state, or absent for migrated history.
  */
    readonly playerDebrief: PlaytestPlayerDebrief;
    readonly identity: PlaytestEpisodeIdentity;
    readonly status: PlaytestEpisodeState;
    readonly termination: PlaytestEpisodeTermination;
    readonly outcome: PlaytestGameOutcomeKind;
    readonly completionCounts: PlaytestCompletionCounts;
    readonly replayStatus: PlaytestReplayStatus;
    readonly trace: PlaytestEvidenceLocator | null;
    /**
  Every episode tool call in order, as Runtime recorded it; null for an
  episode recorded before the player had episode tools.
  */
    readonly toolTimeline: PlaytestArtifactReference | null;
    /**
  The bounded, redacted output of every process Runtime ran to start the
  game, keyed by the log id the launch receipt names.
  */
    readonly launchLogs: readonly { readonly logId: string; readonly artifact: PlaytestArtifactReference }[];
    /**
  The page's own errors, console errors and failed requests while the episode
  browser was open; null when no browser was opened or the episode predates
  them.
  */
    readonly pageSignals: PlaytestPageSignals | null;
    /**
  How the player's inputs were handled and which refusals ended its calls;
  null when the episode predates them or no tool session ran.
  */
    readonly toolCounts: PlaytestEpisodeToolCounts | null;
    /**
  What a reproduction episode replayed and showed; null for a playtest.
  */
    readonly reproduction: PlaytestReproduction | null;
    readonly frames: readonly PlaytestEvidenceLocator[];
    /**
  Bounded animated highlight GIFs synthesized from recorded step frames.
  */
    readonly highlightClips?: readonly PlaytestHighlightClip[];
    readonly stepCount: number;
    readonly findingIds: readonly string[];
    readonly assignedAt: string;
    readonly startedAt: string | null;
    readonly completedAt: string | null;
    readonly simulationWallMs: number | null;
    readonly logicalTicks: number | null;
    readonly nativeDurationMs: number | null;
    readonly completeness: "complete" | "partial" | "unknown";
    readonly missingReasons: readonly PlaytestMissingReason[];
}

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

/**
Workspace-scoped rendered-UI batch with its frozen assignment manifest.
*/
export interface PlaytestBatch {
    readonly schema: typeof PLAYTESTS_BATCH_SCHEMA;
    readonly executionMode: PlaytestExecutionProvenance["mode"];
    readonly batchId: string;
    readonly revision: number;
    readonly workspaceId: string;
    readonly measurementVersion: string;
    /**
  Null until a launch source can attest the exact build it served.
  */
    readonly buildSha: string | null;
    readonly assignmentInventory: {
        readonly status: "frozen-visual";
        readonly manifest: PlaytestAssignmentManifest;
    };
    /**
  Assignments that ended without a persisted episode; [] when none.
  */
    readonly unobservedAssignments: readonly PlaytestAssignmentOutcome[];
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
JSON media type for the separately typed, unscored discovery packet.
*/
export const PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE = "application/vnd.autodev.playtest-discovery-evidence-packet+json" as const;

/**
Workspace-owned discovery packet artifact embedded in the immutable review.
*/
export interface PlaytestDiscoveryEvidencePacketReference {
    readonly packetId: string;
    readonly artifact: PlaytestArtifactReference;
}

/**
Persisted hypothesis-only analyst output over the one or more visual
discovery episodes of its packet. Each claim's and experiment's citations
name the packet episode that holds the evidence they cite.
*/
export interface PlaytestDiscoverySessionReview {
    readonly schema: typeof PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA;
    readonly analysisKind: "discovery";
    readonly reviewId: string;
    readonly version: number;
    readonly workspaceId: string;
    /**
  The packet's episodes, in packet order.
  */
    readonly episodes: readonly { readonly batchId: string; readonly episodeId: string }[];
    readonly supersedes: string | null;
    readonly evidencePacket: PlaytestDiscoveryEvidencePacketReference;
    readonly authorRole: typeof PLAYTESTS_ANALYST_ROLE;
    readonly authorId: string;
    readonly measurementVersion: string;
    readonly chronologicalSummary: string;
    readonly observations: readonly {
        readonly hypothesisId: string;
        readonly status: "hypothesis" | "not-observed";
        readonly text: string;
        readonly evidenceRefs: readonly PlaytestReviewEvidenceReference[];
    }[];
    readonly interpretations: readonly {
        readonly hypothesisId: string;
        readonly status: "hypothesis" | "not-observed";
        readonly text: string;
        readonly evidenceRefs: readonly PlaytestReviewEvidenceReference[];
    }[];
    readonly alternativeExplanations: readonly {
        readonly hypothesisId: string;
        readonly status: "hypothesis" | "not-observed";
        readonly text: string;
        readonly evidenceRefs: readonly PlaytestReviewEvidenceReference[];
    }[];
    /**
  Claims about the packet's episodes together, each citing evidence from at
  least two of them.
  */
    readonly crossSessionContext: readonly {
        readonly hypothesisId: string;
        readonly status: "hypothesis" | "not-observed";
        readonly text: string;
        readonly evidenceRefs: readonly PlaytestReviewEvidenceReference[];
    }[];
    readonly experiments: readonly {
        readonly hypothesis: string;
        readonly falsifier: string;
        readonly controls: readonly string[];
        readonly budget: string;
        readonly evidenceRefs: readonly PlaytestReviewEvidenceReference[];
    }[];
    /**
  The packet's observational measures, computed by Core over its episodes;
  null for a review whose packet carried none.
  */
    readonly measures: PlaytestObservationalMeasures | null;
    /**
  Every locator the claims and experiments cite, once each, without the
  episode each citation belongs to.
  */
    readonly evidenceRefs: readonly PlaytestEvidenceLocator[];
    readonly createdAt: string;
    readonly status: "hypothesis" | "not observed";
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
}

export interface PlaytestFixLineage {
    readonly findingId: string;
    readonly issueRef: string | null;
    readonly pullRequestRef: string | null;
    readonly candidateBuildSha: string | null;
    readonly retestBatchIds: readonly string[];
    readonly verificationStage:
        "not-yet-validated" | "fixed-on-reproduced-case" | "sustained-improvement" | "regressed-elsewhere" | "insufficient-evidence";
    readonly recurrenceCount: number;
    readonly lastVerifiedBuild: string | null;
    readonly nextReviewAt: string | null;
}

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
