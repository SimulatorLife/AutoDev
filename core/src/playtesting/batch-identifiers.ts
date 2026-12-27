/**
Zod-free batch/session identifiers and bounded constants shared across Core,
Runtime, and Console client bundles.
*/

/**
First-milestone bound: one batch freezes at most 1,000 assignments.
*/
export const PLAYTESTS_MAX_BATCH_ASSIGNMENTS = 1000;

/**
How many sessions one analyst dispatch reviews together, and so how many
episodes one discovery evidence packet covers at most.
*/
export const PLAYTESTS_MAX_ANALYSIS_SESSIONS = 4;

export const PLAYTESTS_MAX_ASSIGNMENT_MANIFEST_BYTES = 256 * 1024;
export const PLAYTESTS_ASSIGNMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;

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
