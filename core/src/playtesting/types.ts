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

import type { AgentRole } from "../agents/types.ts";
import type { WorkspaceVisualPlaytestLimits } from "../workspaces/visual-playtesting-contract.ts";
import type { PlaytestEvidenceLocator } from "./evidence-locator.ts";
import type { PlaytestFindingIdentity } from "./finding-identity.ts";
import type { PlaytestVisualPolicyId } from "./visual-decision.ts";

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
locators -- never rubric scores, metrics, coverage cells or
engine-invariant claims. A discovery packet is refused by every
scored/confirmatory review path and a confirmatory packet is refused by
the discovery review path.
*/
export const PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA = "autodev-playtest-discovery-evidence-packet-v1" as const;
/**
v2 of the discovery evidence packet. v2 is the only version a Core
builder may emit: it persists the episode's exact `PlayerDebriefV1`
as `playerSelfReport` context, so an analyst can read what the
autonomous player reported without mistaking the player-authored
self-report for analyst evidence. The field is reference data, never
an evidence citation; analyst citations remain bound to the packet's
step evidence, frame locators and supplied artifacts. v1 packets
remain valid and readable for historical artifacts and are never
silently upgraded.
*/
export const PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA_V2 = "autodev-playtest-discovery-evidence-packet-v2" as const;
/**
v3 of the discovery evidence packet. v3 is the only version a Core
builder may emit.

v3 fixes the packet's two unbounded carriers, so that a session of a real
game fits the analyst's byte budget instead of being refused:

- The per-step visible state is a bounded projection: every visible
  control keeps its identity, role, enabled state and accessible name
  (capped), the on-screen geometry is not carried (the captured frame is
  the record of the layout), and the number of controls carried per step
  is capped. The projection records what it condensed.
- The step records cover the *selected* steps -- the steps the packet's
  windows cite -- instead of every persisted step, so the packet's own
  byte budget can shed ordinary-sample steps instead of failing. The
  steps left out stay recorded in the packet's omitted windows.

The redundant per-control affordance notes are gone: the visible state
already indexes the affordances by control id, and the note ids were
never citable. v1 and v2 packets remain valid and readable for historical
artifacts and are never silently upgraded.
*/
export const PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA_V3 = "autodev-playtest-discovery-evidence-packet-v3" as const;

/**
Identifier for the v1 human-study import contract.
*/
export const PLAYTESTS_HUMAN_STUDY_SCHEMA = "autodev-playtest-human-study-v1" as const;

/**
Content-hashed launch inventory frozen into every batch.
*/
export const PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA = "autodev-playtest-visual-assignment-manifest-v1" as const;
/**
v5 batches and v9 episodes carry only the visual launch facts; the
one-time Data migration promotes earlier visual rows onto them.
*/
export const PLAYTESTS_BATCH_SCHEMA = "autodev-playtest-batch-v5" as const;
export const PLAYTESTS_EPISODE_SCHEMA = "autodev-playtest-episode-v9" as const;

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
Unscored, packet-grounded analyst output for autonomous visual discovery.
*/
export const PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA = "autodev-playtest-discovery-session-review-v1" as const;

/**
Allowed evidence locator kinds; closed vocabulary.
*/
export const PLAYTESTS_LOCATOR_KINDS = [
    "episode",
    "event",
    "frame",
    "replay-segment",
    "review",
    "finding"
] as const;

export type PlaytestLocatorKind = (typeof PLAYTESTS_LOCATOR_KINDS)[number];

/**
Allowed missing-reason vocabulary; preserved verbatim on artifacts.
*/
export const PLAYTESTS_MISSING_REASONS = [
    "no-consent",
    "withdrawn",
    "missing-ENJ",
    "missing-before-action-probe",
    "missing-feedback",
    "missing-action-or-revision-events",
    "stochastic-outcome-without-probability-target",
    "fork-unsupported",
    "partial-alternatives",
    "reward-or-continuation-contract-mismatch",
    "unsupported-evaluator",
    "unsupported-modality",
    "wrong-instrument",
    "outside-window",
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
Fix-lineage lifecycle states; shared by validators, Data and Control API.
*/
export const PLAYTESTS_FINDING_STATUSES = ["open", "fixed", "regressed", "withdrawn", "stale"] as const;
export type PlaytestFindingStatus = (typeof PLAYTESTS_FINDING_STATUSES)[number];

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
Closed vocabulary of permitted agent roles for analysis/policy work.
*/
export type PlaytestAnalysisRole = Extract<AgentRole, "playtester" | "playtest-analyst" | "validator">;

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
Visual assignments carry no fabricated scenario, seed, or repository facts.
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
Canonical launch inventory for autonomous visual sessions. The grant is
bound by target approval identity/revision and origin only; the entry URL
path, engine scenario and RNG seed are deliberately not copied into it.
*/
export interface PlaytestAssignmentManifest {
    readonly schema: typeof PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA;
    readonly mode: "autonomous-visual";
    readonly batchId: string;
    readonly workspaceId: string;
    readonly targetId: string;
    readonly targetApprovalId: string;
    readonly targetRevision: number;
    readonly targetOrigin: string;
    readonly policyId: PlaytestVisualPolicyId;
    readonly policyVersion: string;
    /**
  Null until a validated player persona/cohort is explicitly assigned.
  */
    readonly cohortId: string | null;
    readonly areasOfFocus: string | null;
    readonly limits: WorkspaceVisualPlaytestLimits;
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
A finding is a testable, evidence-linked design or defect claim.
*/
export interface PlaytestFinding {
    /**
  Stable workspace/game/mechanic identity shared across builds and policies.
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
    readonly severity: PlaytestSeverity;
    readonly status: PlaytestFindingStatus;
    readonly verificationStage: PlaytestVerificationStage;
    readonly evidenceStatus: "verified" | "corroborated" | "hypothesis" | "not observed";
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
