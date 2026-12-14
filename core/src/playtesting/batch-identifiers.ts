/**
Zod-free batch/session identifiers and bounded constants shared across Core,
Runtime, and Console client bundles.
*/

/**
First-milestone bound: one batch freezes at most 1,000 assignments.
*/
export const PLAYTESTS_MAX_BATCH_ASSIGNMENTS = 1000;

/**
First-milestone maximum complete sessions reviewed per batch.
*/
export const PLAYTESTS_MAX_BATCH_REVIEW_SESSIONS = 40;

/**
Bound on one explicit Console analyst dispatch. It cannot exceed the
preregistered per-batch critique ceiling.
*/
export const PLAYTESTS_MAX_ANALYSIS_SESSIONS = PLAYTESTS_MAX_BATCH_REVIEW_SESSIONS;

/**
Prepared cross-session MCP reads return complete packets in one response;
keep that transport bound separate from Console dispatch, which returns
packet identifiers and lets the analyst read packets one at a time.
*/
export const PLAYTESTS_MAX_CROSS_SESSION_PACKET_SESSIONS = 16;
export const PLAYTESTS_MAX_ASSIGNMENT_MANIFEST_BYTES = 256 * 1024;
export const PLAYTESTS_ASSIGNMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;

/**
Runtime-owned persisted episode identity: unique per frozen batch
assignment. A game's own episode id is only its protocol handle -- games may
derive it from the seed, so it repeats across builds and batches and must
never key persisted evidence.
*/
export function playtestEpisodeRecordId(batchId: string, assignmentId: string): string {
    return batchId + "." + assignmentId;
}

/**
The prefix every batch id carries, which an episode id does not repeat.
*/
const BATCH_ID_PREFIX_PATTERN = /^batch-/u;

/**
Stable visual episode ID shared by Runtime execution and live Watch links.
*/
export function playtestVisualEpisodeRecordId(batchId: string, assignmentId: string): string {
    return "ep-" + batchId.replace(BATCH_ID_PREFIX_PATTERN, "").slice(0, 16) + "-" + assignmentId;
}
