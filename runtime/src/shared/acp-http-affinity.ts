/**
Private worker/ingress ACP affinity receipt. Only the worker's own collection
handler emits this versioned outcome, and withdraws it before a turn is admitted.
*/
export const ACP_SESSION_ID_HEADER = "x-autodev-session-id";
export const ACP_CREATE_OUTCOME_HEADER = "x-autodev-acp-create-outcome";
export const ACP_CREATE_NOT_ADMITTED = "v1:not-admitted";
