/**
Runtime-owned Playtesting role vocabularies composed from Core's service
roles and the Runtime roles used by its trusted session and client.
*/
import { CONTROL_API_PLAYTESTING_SERVICE_ROLES } from "@simulatorlife/autodev-core";

/**
Session roles carried across the authenticated Playtesting Control API
boundary. The Runtime supplies session-only roles; Core keeps ownership of
the roles bound to a scoped service credential.
*/
export const RUNTIME_PLAYTESTING_SESSION_ROLES = Object.freeze(["orchestrator", "control-viewer"] as const);

export const PLAYTESTING_SESSION_ROLES = Object.freeze([
    ...CONTROL_API_PLAYTESTING_SERVICE_ROLES,
    ...RUNTIME_PLAYTESTING_SESSION_ROLES
] as const);

export type PlaytestingSessionRole = (typeof PLAYTESTING_SESSION_ROLES)[number];

/**
Roles accepted by the Runtime's Playtesting Control API client configuration.
The analyst role does not create a run-control client; it is retained here
because the environment adapter explicitly validates its optional role value.
*/
export const PLAYTEST_CONTROL_API_CLIENT_ROLES = Object.freeze(["playtest-analyst", ...CONTROL_API_PLAYTESTING_SERVICE_ROLES] as const);

export type PlaytestControlApiClientRole = (typeof PLAYTEST_CONTROL_API_CLIENT_ROLES)[number];
