/**
Versioned, game-independent TypeScript contracts for AutoDev playtesting.

The contracts here are the Core-owned portion of the playtesting target
state. They are deliberately infrastructure-free: no imports from runtime,
data, console, the network, or any framework. Every artifact carries
provenance, units, denominators, coverage, missingness reasons and a
`measurementVersion` so a downstream consumer (Runtime runner, Data
projector, Console renderer) cannot silently rewrite history or fabricate a
result that the upstream evidence never supported.

This module only declares types and small `is*` predicates; the schema and
evidence logic lives in its own files and is consumed through `./index.ts`.
*/

import type { WorkspacePlaytestingLimits } from "../workspaces/playtesting-grant-contract.ts";
import type { PlaytestReproductionSymptom } from "./episode-observations.ts";
import type { PlaytestEvidenceLocator } from "./evidence-locator.ts";
import type { PlaytestFindingIdentity } from "./finding-identity.ts";
import type { PlaytestGrantReference, PlaytestPersona, PlaytestRecordedLaunchSource } from "./launch-request.ts";
import type { PlaytestPlayerIdentity } from "./player-debrief.ts";

/**
Current Core schema version for the playtesting artifact family.
*/
export const PLAYTESTS_SCHEMA_VERSION = 1 as const;
/**
Version of the normative measurement rules applied to new artifacts.
*/
export const PLAYTESTS_MEASUREMENT_VERSION = "playtesting-measurement-v2" as const;

/**
Bounded, read-only analyst input artifact for autonomous-visual discovery
sessions. Carries only player-visible observations, actual input
receipts, pre-action predictions, missingness/quality and frame
locators -- never scores, metrics or engine-invariant claims.

It names what was launched, the workspace grant the launch ran under and the
persona the player was given. The player's own debrief is reference data, never
an evidence citation. Both the visible state of a step and the steps carried
are bounded, so a session of a real game fits the analyst's byte budget; the
packet records what it condensed and which steps it left out.
*/
export const PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA = "autodev-playtest-discovery-evidence-packet-v6" as const;

/**
Identifier for the v1 human-study import contract.
*/
export const PLAYTESTS_HUMAN_STUDY_SCHEMA = "autodev-playtest-human-study-v1" as const;

/**
Content-hashed launch inventory frozen into every batch.
*/
export const PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA = "autodev-playtest-visual-assignment-manifest-v3" as const;
/**
v7 batches and v11 episodes record the playtester agent that played, its
episode tool timeline and the launch logs; the Data migration promotes
earlier visual rows onto them.
*/
export const PLAYTESTS_BATCH_SCHEMA = "autodev-playtest-batch-v7" as const;
export const PLAYTESTS_EPISODE_SCHEMA = "autodev-playtest-episode-v13" as const;

/**
Runtime-owned reason an episode stopped, separate from its execution state.
*/
export const PLAYTESTS_EPISODE_TERMINATION_REASONS = [
    "game-terminal",
    "step-limit",
    "usage-budget",
    "loop-guard",
    "cancelled",
    "approval-revoked",
    "action-refused",
    "no-progress",
    "runtime-failure",
    "unknown"
] as const;
export type PlaytestEpisodeTerminationReason = (typeof PLAYTESTS_EPISODE_TERMINATION_REASONS)[number];
/**
The role recorded as author of a persisted discovery session review.
*/
export const PLAYTESTS_ANALYST_ROLE = "playtest-analyst" as const;

/**
Unscored, packet-grounded analyst output for autonomous visual discovery.
*/
export const PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA = "autodev-playtest-discovery-session-review-v2" as const;

/**
Allowed evidence locator kinds; closed vocabulary.
*/
export const PLAYTESTS_LOCATOR_KINDS = ["episode", "event", "frame", "replay-segment", "review", "finding"] as const;

export type PlaytestLocatorKind = (typeof PLAYTESTS_LOCATOR_KINDS)[number];

/**
Allowed missing-reason vocabulary; preserved verbatim on artifacts.
*/
export const PLAYTESTS_MISSING_REASONS = [
    "no-consent",
    "withdrawn",
    "missing-ENJ",
    "unsupported-modality",
    "unobserved",
    "infrastructure-failed",
    "budget-truncated",
    "cancelled",
    "revoked"
] as const;

export type PlaytestMissingReason = (typeof PLAYTESTS_MISSING_REASONS)[number];

/**
Execution states for a single assigned episode; review/eligibility are counters, not outcomes.
*/
export const PLAYTESTS_EPISODE_STATES = [
    "assigned",
    "started",
    "completed",
    "crashed",
    "infrastructure-failed",
    "cancelled",
    "budget-truncated"
] as const;

export type PlaytestEpisodeState = (typeof PLAYTESTS_EPISODE_STATES)[number];

/**
Terminal disposition for an assignment without a persisted game episode.
*/
export type PlaytestAssignmentTerminalState = Exclude<PlaytestEpisodeState, "assigned" | "started">;

/**
Assignment outcome retained when no episode row can carry the disposition.
*/
export interface PlaytestAssignmentOutcome {
    readonly assignmentId: string;
    readonly episodeId: string | null;
    readonly state: PlaytestAssignmentTerminalState;
    readonly started: boolean;
    readonly eligible: boolean;
}

/**
Verification stages a finding may progress through.
*/
export const PLAYTESTS_VERIFICATION_STAGES = [
    "not-yet-validated",
    "fixed-on-reproduced-case",
    "sustained-improvement",
    "regressed-elsewhere",
    "insufficient-evidence"
] as const;

export type PlaytestVerificationStage = (typeof PLAYTESTS_VERIFICATION_STAGES)[number];

/**
Severity classes a finding may belong to.
*/
export const PLAYTESTS_SEVERITIES = ["catastrophic", "major", "minor", "informational"] as const;

export type PlaytestSeverity = (typeof PLAYTESTS_SEVERITIES)[number];

/**
How well a finding's evidence supports it (measurement §9). `reproducible`
means a separate reproduction episode showed the same symptom.
*/
export const PLAYTESTS_FINDING_EVIDENCE_STATUSES = ["hypothesis", "corroborated", "reproducible", "refuted", "insufficient"] as const;
export type PlaytestFindingEvidenceStatus = (typeof PLAYTESTS_FINDING_EVIDENCE_STATUSES)[number];

/**
Where the operator's investigation of a finding stands, separate from its
evidence status and from any GitHub issue state.
*/
export const PLAYTESTS_FINDING_INVESTIGATION_STATUSES = ["new", "triaged", "testing", "closed"] as const;
export type PlaytestFindingInvestigationStatus = (typeof PLAYTESTS_FINDING_INVESTIGATION_STATUSES)[number];

/**
Schema-allowed change-detection answer sources.
*/
export type PlaytestPreferenceAnswer = "A" | "B" | "tie" | "unable-to-judge";

/**
Native Likert item range for miniPXI ENJ: -3 to +3 inclusive.
*/
export const PLAYTESTS_MINIPXI_ENJ_MIN = -3;
export const PLAYTESTS_MINIPXI_ENJ_MAX = 3;

/**
The 11 official miniPXI item codes; ENJ remains a distinct construct.
*/
export const PLAYTESTS_MINIPXI_ITEMS = ["AA", "CH", "EC", "GR", "PF", "AUT", "CUR", "IMM", "MAS", "MEA", "ENJ"] as const;

export type PlaytestMiniPxiItem = (typeof PLAYTESTS_MINIPXI_ITEMS)[number];

/**
Native -3..+3 Likert response categories; no display recoding is implied.
*/
export const PLAYTESTS_MINIPXI_CATEGORIES = [-3, -2, -1, 0, 1, 2, 3] as const;

export type PlaytestMiniPxiCategory = (typeof PLAYTESTS_MINIPXI_CATEGORIES)[number];

/**
A versioned identifier pair. The Core layer never silently rewrites the
version: any change creates a fresh identifier and an explicit
"not-comparable" verdict in `PlaytestComparison`.
*/
export interface PlaytestVersionedReference {
    readonly id: string;
    readonly version: number | string;
    /**
  Optional content hash; recorded so a comparison can detect drift.
  */
    readonly contentHash?: string;
}

/**
Compare immutable game-build references across JSON/string boundaries.
*/
export function isSamePlaytestBuild(
    left: PlaytestVersionedReference | null | undefined,
    right: PlaytestVersionedReference | null | undefined
): boolean {
    if (!left || !right) return false;
    return left.id === right.id && String(left.version) === String(right.version) && (left.contentHash ?? null) === (right.contentHash ?? null);
}

/**
A bounded provenance reference; carries enough to replay or audit.
*/
export interface PlaytestProvenance {
    readonly workspaceId: string;
    readonly buildSha?: string;
    readonly measurementVersion: string;
    readonly instrumentVersion?: string;
    readonly generatedAt: string;
}

/**
Frozen assignment-to-episode identity used by live Watch links.
*/
export interface PlaytestSessionReference {
    readonly assignmentId: string;
    readonly episodeId: string;
}

/**
Visual assignments carry no fabricated engine or repository facts.
*/
export interface PlaytestVisualBatchAssignment {
    readonly assignmentId: string;
    /**
  Zero-based position in the immutable visual session batch.
  */
    readonly ordinal: number;
    readonly maxSteps: number;
}

/**
Limits as a launch recorded them. A budget is null when the launch predates
the grant that introduced it: nothing capped it, and no value is invented.
*/
export type PlaytestRecordedLimits = Omit<
    WorkspacePlaytestingLimits,
    "toolCallsPerEpisode" | "modelCostUsdCentsPerEpisode" | "launchAttemptsPerEpisode"
> & {
    readonly toolCallsPerEpisode: number | null;
    readonly modelCostUsdCentsPerEpisode: number | null;
    readonly launchAttemptsPerEpisode: number | null;
};

/**
Canonical launch inventory for autonomous visual sessions. A URL source is
recorded by origin only; the entry path and engine state are deliberately not
copied into it.
*/
export interface PlaytestAssignmentManifest {
    readonly schema: typeof PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA;
    readonly mode: "autonomous-visual";
    readonly batchId: string;
    readonly workspaceId: string;
    readonly launchSource: PlaytestRecordedLaunchSource;
    /**
  Null when the launch predates the workspace Playtesting grant.
  */
    readonly grant: PlaytestGrantReference | null;
    /**
  Null when the launch predates personas.
  */
    readonly persona: PlaytestPersona | null;
    /**
  The agent every assignment is played by, or null when the launch predates
  the recorded player identity.
  */
    readonly player: PlaytestPlayerIdentity | null;
    readonly areasOfFocus: string | null;
    readonly limits: PlaytestRecordedLimits;
    readonly createdAt: string;
    readonly assignments: readonly PlaytestVisualBatchAssignment[];
    readonly contentHash: string;
}

export type PlaytestAssignmentManifestDraft = Omit<PlaytestAssignmentManifest, "contentHash">;

/**
Aggregate assignment counts for one batch or episode.
*/
export interface PlaytestCompletionCounts {
    readonly assigned: number;
    readonly started: number;
    readonly completed: number;
    readonly crashed: number;
    readonly infrastructureFailed: number;
    readonly cancelled: number;
    readonly budgetTruncated: number;
    readonly reviewed: number;
    readonly eligible: number;
}

/**
Numeric interval returned by an external statistics library.
*/
export interface PlaytestNumericInterval {
    readonly lower: number;
    readonly upper: number;
    readonly method: string;
    readonly libraryVersion: string;
    readonly confidenceLevel: number;
    readonly resamples: number | null;
    readonly seed: string | null;
}

/**
A finding is a testable, evidence-linked defect claim.
*/
export interface PlaytestFinding {
    /**
  Stable workspace/symptom identity shared across builds, personas and runs.
  */
    readonly identity: PlaytestFindingIdentity;
    /**
  SHA-256 of `identity`; Runtime generates it and Data verifies it.
  */
    readonly fingerprint: string;
    readonly findingId: string;
    readonly version: number;
    readonly title: string;
    readonly description: string;
    /**
  The symptom as the first episode that showed it recorded it, word for word.
  */
    readonly symptom: PlaytestReproductionSymptom;
    readonly severity: PlaytestSeverity;
    readonly investigationStatus: PlaytestFindingInvestigationStatus;
    readonly verificationStage: PlaytestVerificationStage;
    readonly evidenceStatus: PlaytestFindingEvidenceStatus;
    readonly affectedEpisodes: number | null;
    readonly totalEligibleEpisodes: number | null;
    readonly affectedOpportunities: number | null;
    readonly totalEligibleOpportunities: number | null;
    readonly affectedCohorts: readonly string[];
    readonly evidenceRefs: readonly PlaytestEvidenceLocator[];
    readonly issueRefs: readonly string[];
    readonly lastVerifiedBuild: string | null;
    readonly nextReviewAt: string | null;
}
