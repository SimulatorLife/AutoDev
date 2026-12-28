/**
Runtime-owned Playtesting role vocabularies composed from Core's service
roles and the Runtime roles used by its trusted session and client.
*/
import { type AgentRole, CONTROL_API_PLAYTESTING_SERVICE_ROLES, PLAYTESTS_ANALYST_ROLE } from "@simulatorlife/autodev-core";

export const PLAYTEST_CONTROL_VIEWER_ROLE = "control-viewer" as const;

/**
Playtest run-control actors use a configured AgentRole or the Runtime's
Control API viewer identity. AgentRole stays open because workspace catalogs
can name configured agent roles the Core does not enumerate.
*/
export type PlaytestRunControlRole = AgentRole | typeof PLAYTEST_CONTROL_VIEWER_ROLE;

/**
Session roles carried across the authenticated Playtesting Control API
boundary. The Runtime supplies session-only roles; Core keeps ownership of
the roles bound to a scoped service credential.
*/
export const RUNTIME_PLAYTESTING_SESSION_ROLES = Object.freeze(["orchestrator", PLAYTEST_CONTROL_VIEWER_ROLE] as const);

export const PLAYTESTING_SESSION_ROLES = Object.freeze([...CONTROL_API_PLAYTESTING_SERVICE_ROLES, ...RUNTIME_PLAYTESTING_SESSION_ROLES] as const);

export type PlaytestingSessionRole = (typeof PLAYTESTING_SESSION_ROLES)[number];

/**
Roles accepted by the Runtime's Playtesting Control API client configuration.
The analyst role is validated here even though its environment adapter does not
create a run-control client for it.
*/
export const PLAYTEST_CONTROL_API_CLIENT_ROLES = Object.freeze([PLAYTESTS_ANALYST_ROLE, ...CONTROL_API_PLAYTESTING_SERVICE_ROLES] as const);

export type PlaytestControlApiClientRole = (typeof PLAYTEST_CONTROL_API_CLIENT_ROLES)[number];
