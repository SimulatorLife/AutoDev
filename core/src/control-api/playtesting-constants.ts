/**
Zod-free Playtesting Control API constants, schema identifiers, and state
predicates so Console browser bundles never load Zod.
*/

export const REVIEW_EVIDENCE_STATUS_VALUES = ["verified", "corroborated", "hypothesis", "not observed"] as const;
export const REVIEW_CLAIM_STATUS_VALUES = ["hypothesis", "not observed"] as const;

export const CONTROL_API_PLAYTESTING_READINESS_SCHEMA = "autodev-control-playtesting-readiness-v1" as const;
export const CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID = "autodev-control-playtesting-capabilities-v5" as const;
export const CONTROL_API_PLAYTESTING_RUNS_SCHEMA_ID = "autodev-control-playtesting-runs-v2" as const;
export const CONTROL_API_PLAYTESTING_RUN_STARTED_SCHEMA_ID = "autodev-control-playtesting-run-started-v3" as const;
export const CONTROL_API_PLAYTESTING_RUN_REQUEST_SCHEMA_ID = "autodev-control-playtesting-run-request-v2" as const;
export const CONTROL_API_PLAYTESTING_RUN_STATUS_SCHEMA_ID = "autodev-control-playtesting-run-status-v1" as const;
export const CONTROL_API_PLAYTESTING_RUN_CANCELLATION_SCHEMA_ID = "autodev-control-playtesting-run-cancellation-v1" as const;
export const CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID = "autodev-control-playtesting-analysis-v1" as const;
export const CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID = "autodev-control-playtesting-analyses-v1" as const;
export const CONTROL_API_PLAYTESTING_REVIEWS_SCHEMA_ID = "autodev-control-playtesting-reviews-v2" as const;
export const CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_SCHEMA_ID = "autodev-control-playtesting-episode-finding-counts-v1" as const;
/**
The most sessions one finding-count read names: the largest page of sessions
a list can show.
*/
export const CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_MAX_EPISODES = 500;
export const CONTROL_API_PLAYTESTING_HUMAN_VALIDATION_SCHEMA_ID = "autodev-control-playtesting-human-validation-v1" as const;
export const CONTROL_API_PLAYTESTING_HUMAN_IMPORT_SCHEMA_ID = "autodev-control-playtesting-human-import-v1" as const;
export const CONTROL_API_PLAYTESTING_HUMAN_CONSENT_SCHEMA_ID = "autodev-control-playtesting-human-consent-v1" as const;
export const CONTROL_API_PLAYTESTING_HUMAN_WITHDRAWAL_SCHEMA_ID = "autodev-control-playtesting-human-withdrawal-v1" as const;
export const CONTROL_API_PLAYTESTING_HUMAN_QUARANTINES_SCHEMA_ID = "autodev-control-playtesting-human-quarantines-v1" as const;
export const CONTROL_API_PLAYTESTING_HUMAN_STUDY_REGISTRATION_SCHEMA_ID = "autodev-control-playtesting-human-study-registration-v1" as const;
export const CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID = "autodev-control-playtesting-page-v1" as const;
export const CONTROL_API_PLAYTESTING_EPISODE_REVIEW_STATUSES = ["reviewed", "unreviewed"] as const;
export const CONTROL_API_PLAYTESTING_DETAIL_SCHEMA_ID = "autodev-control-playtesting-detail-v6" as const;

export const PLAYTEST_WORKSPACE_ID_PATTERN = /^[^/\\\s]+\/[^/\\\s]+$/u;
export const PLAYTEST_SHA_PATTERN = /^(?:[a-f\d]{40}|[a-f\d]{64})$/iu;
export const PLAYTEST_CAPABILITY_REVISION_PATTERN = /^[a-f\d]{64}$/u;
export const PLAYTEST_RUN_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
export const PLAYTEST_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
export const PLAYTEST_ENTITY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
/**
The identifiers one run's assignment manifest names, and the identifiers one
session record carries. The Core schemas and the browser-safe contract guards
read the same patterns, so a published identifier is read the same way twice.
*/
export const PLAYTEST_ASSIGNMENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
export const PLAYTEST_EPISODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;

/**
The canonical run-state set. Runtime validates against it and the Console
validates responses against it, so a terminal state cannot exist on one side
of the boundary and be rejected on the other.
*/
export const CONTROL_API_PLAYTESTING_RUN_STATES = ["running", "persisting", "completed", "failed", "cancelled", "truncated"] as const;

export type ControlApiPlaytestingRunState = (typeof CONTROL_API_PLAYTESTING_RUN_STATES)[number];

/**
The states one analyst run can be in.
*/
export const CONTROL_API_PLAYTESTING_ANALYST_RUN_STATUSES = ["running", "completed", "partial", "failed"] as const;

export function isControlApiPlaytestingRunState(value: unknown): value is ControlApiPlaytestingRunState {
    return typeof value === "string" && (CONTROL_API_PLAYTESTING_RUN_STATES as readonly string[]).includes(value);
}

/**
Reasons the current Runtime emits when it refuses one requested episode in
an analyst dispatch. The wire response accepts any non-empty reason string,
so this tuple narrows the Runtime producer without closing the Core contract.
*/
export const CONTROL_API_PLAYTESTING_ANALYSIS_RECEIPT_REASONS = [
    "critique-budget-exhausted",
    "measurement-version-differs",
    "packet-unavailable",
    "review-already-running",
    "review-already-submitted",
    "run-not-terminal"
] as const;

export type ControlApiPlaytestingAnalysisReceiptReason = (typeof CONTROL_API_PLAYTESTING_ANALYSIS_RECEIPT_REASONS)[number];
