/**
Private worker/ingress ACP affinity receipts. Only the worker's own handlers
emit them, and the ingress removes them from what a caller sees.

The settlement number orders one worker's create and close answers. A create
takes its number when its turn has settled and a close when the session is gone,
so a session made by a create with a lower number than a close did not outlive
that close, in whichever order the two answers arrive.
*/
export const ACP_SESSION_ID_HEADER = "x-autodev-session-id";
export const ACP_CREATE_OUTCOME_HEADER = "x-autodev-acp-create-outcome";
export const ACP_CREATE_NOT_ADMITTED = "v1:not-admitted";
export const ACP_SETTLEMENT_HEADER = "x-autodev-acp-settlement";
