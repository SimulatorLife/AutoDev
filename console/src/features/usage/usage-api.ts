/**
The Console's own Usage telemetry contract.

The Console reads the Usage telemetry from the server and hands the
browser a small, scoped answer: the request breakdown a workspace row
needs, the provider attempts one provider's panel needs, the tool calls
one tool's panel needs. The whole dashboard is never handed over -- it is
an enormous payload, and the surfaces that want one number from it do not
need the other forty.

This module owns that contract on both sides of the wire: the shape of
the answer, the names of the scopes, the rules a request has to satisfy
before it is answered at all, and the validation a browser applies to the
answer before it renders it. The route that serves it and the islands
that read it both take their rules from here, so the two cannot drift
into disagreeing about what a payload means.

The schema string is versioned. A payload that carries a schema this
Console does not know is refused rather than read on a guess: the answer
would otherwise be rendered with the wrong vocabulary, and a wrong number
in a telemetry panel is worse than no number at all.
*/

import { isRecord, type UsageWorkspaceRequestBreakdown } from "@simulatorlife/autodev-core";

/**
The version of the contract this Console speaks.
*/
export const USAGE_API_SCHEMA = "autodev-console-usage-v2";

/**
The scopes the endpoint answers.

Each scope is one question, and each question is answered by one read of
the telemetry store. The scopes exist because the surfaces that want
telemetry do not want the same slice of it: a workspace row wants one
breakdown, a provider panel wants one provider's attempts, and a tool
panel wants one tool's calls.
*/
const WORKSPACE_REQUESTS_SCOPE = "workspace-requests";
const PROVIDER_USAGE_SCOPE = "provider-usage";
const TOOL_USAGE_SCOPE = "tool-usage";

export const USAGE_API_SCOPES = [WORKSPACE_REQUESTS_SCOPE, PROVIDER_USAGE_SCOPE, TOOL_USAGE_SCOPE] as const;

export type UsageApiScope = (typeof USAGE_API_SCOPES)[number];

/**
The longest provider id the endpoint will read.

A provider id is a short identifier, and an unbounded one would let a
caller ask the telemetry store about a scope of any size at all. The
bound is generous enough for every id the Console knows and short enough
that the scope it names is a scope.
*/
export const MAX_USAGE_PROVIDER_ID_LENGTH = 128;

/**
What a provider id may look like.

The ids in this Console are names -- a vendor name, a role-qualified
name -- and the ones that carry a path carry it as a slash. Everything
else is a character the id never has, and an id that carries one is not a
provider the Console can scope a read to.
*/
const USAGE_PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u;

/**
Is this string a provider id the endpoint will scope a read to?

The three refusals are the three ways the id fails to name a provider:
it names nothing at all, it is longer than any provider id could be, and
it carries characters a provider id does not have. Each of them would
otherwise become a scope the telemetry store is asked about and answers
as an empty set -- which the caller would read as "this provider made no
requests", a measurement nobody made.
*/
export function isUsageProviderId(value: string): boolean {
    return value.length > 0 && value.length <= MAX_USAGE_PROVIDER_ID_LENGTH && USAGE_PROVIDER_ID_PATTERN.test(value);
}

/**
What the Usage source said about the workspaces' logical requests.

The three states are the three the Console keeps apart everywhere it
renders this fact: a measured breakdown, a source that answered without
one, and a source that could not be read at all. A source that could not
be read is not a source that measured nothing.
*/
export type UsageWorkspaceRequestSource =
    | { readonly kind: "unavailable" }
    | { readonly kind: "not-observed" }
    | {
          readonly kind: "observed";
          readonly breakdown: UsageWorkspaceRequestBreakdown;
      };

/**
What the Usage source said about one provider's attempts.

The attempt breakdowns are the only provider-scoped evidence the Console
shows. They are null when the source answered without them, which is not
the same as an empty list: an empty list is a measured zero and a null is
an absence.
*/
export type UsageProviderAttemptSource =
    | { readonly kind: "not-configured" }
    | { readonly kind: "unavailable" }
    | {
          readonly kind: "available";
          readonly attemptsByProvider:
              | readonly {
                    readonly provider: string;
                    readonly count: number;
                }[]
              | null;
          readonly attemptErrorsByProvider:
              | readonly {
                    readonly provider: string;
                    readonly count: number;
                }[]
              | null;
      };

/**
What the Usage source said about one tool's calls, errors, and latency.

Rows retain the gateway-verified backend server/tool pair, so same-named
tools on different MCP servers never merge. Partial counts are lower bounds
when older spans lack that pair or a grouped query truncates.
*/
export interface UsageToolCallRow {
    readonly server: string;
    readonly tool: string;
    readonly calls: number;
    readonly p95DurationMs: number | null;
}

export interface UsageToolErrorRow {
    readonly server: string;
    readonly tool: string;
    readonly errors: number;
}

export type UsageToolCallSource =
    | { readonly kind: "not-configured" }
    | { readonly kind: "unavailable" }
    | {
          readonly kind: "available";
          readonly callsByServerAndTool: readonly UsageToolCallRow[] | null;
          readonly callsPartial: boolean;
          readonly errorsByServerAndTool: readonly UsageToolErrorRow[] | null;
          readonly errorsPartial: boolean;
      };

export interface UsageApiWorkspaceRequestsPayload {
    readonly schema: typeof USAGE_API_SCHEMA;
    readonly scope: "workspace-requests";
    readonly source: UsageWorkspaceRequestSource;
}

export interface UsageApiProviderUsagePayload {
    readonly schema: typeof USAGE_API_SCHEMA;
    readonly scope: "provider-usage";
    readonly provider: string;
    readonly source: UsageProviderAttemptSource;
}

export interface UsageApiToolUsagePayload {
    readonly schema: typeof USAGE_API_SCHEMA;
    readonly scope: "tool-usage";
    readonly source: UsageToolCallSource;
}

export type UsageApiPayload = UsageApiWorkspaceRequestsPayload | UsageApiProviderUsagePayload | UsageApiToolUsagePayload;

/**
The address of one scoped read.

The scopes are named in the query rather than in the path because the
scopes are the questions, not the resources: the endpoint has one
resource -- the Console's telemetry -- and three questions about it.
*/
export function usageApiUrl(scope: UsageApiScope, parameters: Readonly<Record<string, string>> = {}): string {
    const search = new URLSearchParams({ scope, ...parameters });
    return `/api/usage?${search.toString()}`;
}

/**
The numeric contract shared by every count in a scoped Usage payload.
*/
export function isNonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isCountRow(value: unknown): boolean {
    return isRecord(value) && typeof value.provider === "string" && isNonNegativeSafeInteger(value.count);
}

function isToolCallRow(value: unknown): value is UsageToolCallRow {
    return (
        isRecord(value) &&
        typeof value.server === "string" &&
        value.server.length > 0 &&
        typeof value.tool === "string" &&
        value.tool.length > 0 &&
        isNonNegativeSafeInteger(value.calls) &&
        (value.p95DurationMs === null ||
            (typeof value.p95DurationMs === "number" && Number.isFinite(value.p95DurationMs) && value.p95DurationMs >= 0))
    );
}

function isToolErrorRow(value: unknown): value is UsageToolErrorRow {
    return (
        isRecord(value) &&
        typeof value.server === "string" &&
        value.server.length > 0 &&
        typeof value.tool === "string" &&
        value.tool.length > 0 &&
        isNonNegativeSafeInteger(value.errors)
    );
}

function isBreakdown(value: unknown): value is UsageWorkspaceRequestBreakdown {
    return (
        isRecord(value) &&
        typeof value.partial === "boolean" &&
        Array.isArray(value.rows) &&
        value.rows.every(
            (row) => isRecord(row) && (row.workspace === null || typeof row.workspace === "string") && isNonNegativeSafeInteger(row.count)
        )
    );
}

/**
The dashboard's two reads of its historical telemetry.

`dashboard-read` is the read a pending page makes: the page rendered
without telemetry because the cache had none, so there is no rendered
snapshot to bypass and the read takes the cached answer when one has
arrived since. `dashboard-refresh` is the scheduled and explicit refresh of
a page that already shows a snapshot, and it bypasses the cache so the
refresh is a new observation rather than the one already on screen.
*/
export const DASHBOARD_READ_SCOPE = "dashboard-read";
export const DASHBOARD_REFRESH_SCOPE = "dashboard-refresh";
export const ACTIVE_SESSIONS_REFRESH_SCOPE = "active-sessions-refresh";

export type UsageRefreshScope = typeof DASHBOARD_READ_SCOPE | typeof DASHBOARD_REFRESH_SCOPE | typeof ACTIVE_SESSIONS_REFRESH_SCOPE;

const USAGE_REFRESH_SCOPES: ReadonlySet<unknown> = new Set([DASHBOARD_READ_SCOPE, DASHBOARD_REFRESH_SCOPE, ACTIVE_SESSIONS_REFRESH_SCOPE]);

export type UsageRefreshPayload =
    | {
          readonly schema: typeof USAGE_API_SCHEMA;
          readonly scope: UsageRefreshScope;
          readonly status: "ok";
          readonly observedAt: string;
      }
    | {
          readonly schema: typeof USAGE_API_SCHEMA;
          readonly scope: UsageRefreshScope;
          readonly status: "error";
          readonly observedAt: string;
          readonly failureTitle: string;
          readonly failureCode: string;
          readonly failureMessage: string;
          readonly failureHint: string | null;
          readonly httpStatus: number | null;
      };

/**
The address of one read of the Usage dashboard's telemetry or one live refresh
probe of the Active Sessions scope.
*/
export function usageRefreshUrl(scope: UsageRefreshScope, queryString = ""): string {
    const parameters = new URLSearchParams(queryString);
    parameters.set("scope", scope);
    return `/api/usage?${parameters.toString()}`;
}

/**
Validate a dashboard read or refresh probe payload returned by `/api/usage`.

A failure carries the whole unavailable state -- title, code, reason and
what to do -- because a pending page renders it from this payload alone:
the page's own render never saw the failure.
*/
export function parseUsageRefreshPayload(json: unknown): UsageRefreshPayload | null {
    if (!isRecord(json) || json.schema !== USAGE_API_SCHEMA || !USAGE_REFRESH_SCOPES.has(json.scope)) return null;
    const scope = json.scope as UsageRefreshScope;
    if (typeof json.observedAt !== "string" || json.observedAt.trim() === "") {
        return null;
    }
    if (json.status === "ok") {
        return {
            schema: USAGE_API_SCHEMA,
            scope,
            status: "ok",
            observedAt: json.observedAt
        };
    }
    if (
        json.status === "error" &&
        typeof json.failureTitle === "string" &&
        json.failureTitle.length > 0 &&
        typeof json.failureCode === "string" &&
        json.failureCode.length > 0 &&
        typeof json.failureMessage === "string" &&
        json.failureMessage.length > 0 &&
        (json.failureHint === null || (typeof json.failureHint === "string" && json.failureHint.length > 0)) &&
        (json.httpStatus === null || isNonNegativeSafeInteger(json.httpStatus))
    ) {
        return {
            schema: USAGE_API_SCHEMA,
            scope,
            status: "error",
            observedAt: json.observedAt,
            failureTitle: json.failureTitle,
            failureCode: json.failureCode,
            failureMessage: json.failureMessage,
            failureHint: json.failureHint,
            httpStatus: json.httpStatus
        };
    }
    return null;
}

/**
Validate a payload the browser was handed.

The answer is validated rather than trusted: the payload is a JSON body
that crossed a network, and a body that does not match the contract is
not a smaller answer, it is a different answer. A payload the Console
cannot read becomes an unavailable state, which the surfaces render as
the absence of evidence rather than as a measurement.
*/
export function parseUsageApiPayload(json: unknown): UsageApiPayload | null {
    if (!isRecord(json) || json.schema !== USAGE_API_SCHEMA) return null;
    const source = json.source;
    if (!isRecord(source)) return null;
    if (json.scope === WORKSPACE_REQUESTS_SCOPE) {
        return parseWorkspaceRequestsPayload(source);
    }
    if (json.scope === PROVIDER_USAGE_SCOPE) {
        return parseProviderUsagePayload(json.provider, source);
    }
    if (json.scope === TOOL_USAGE_SCOPE) return parseToolUsagePayload(source);
    return null;
}

function parseWorkspaceRequestsPayload(source: Record<string, unknown>): UsageApiPayload | null {
    if (source.kind === "unavailable" || source.kind === "not-observed") {
        return {
            schema: USAGE_API_SCHEMA,
            scope: WORKSPACE_REQUESTS_SCOPE,
            source: { kind: source.kind }
        };
    }
    if (source.kind === "observed" && isBreakdown(source.breakdown)) {
        return {
            schema: USAGE_API_SCHEMA,
            scope: WORKSPACE_REQUESTS_SCOPE,
            source: { kind: "observed", breakdown: source.breakdown }
        };
    }
    return null;
}

function parseProviderUsagePayload(provider: unknown, source: Record<string, unknown>): UsageApiPayload | null {
    if (typeof provider !== "string") return null;
    if (source.kind === "not-configured" || source.kind === "unavailable") {
        return {
            schema: USAGE_API_SCHEMA,
            scope: PROVIDER_USAGE_SCOPE,
            provider,
            source: { kind: source.kind }
        };
    }
    if (source.kind !== "available") return null;
    const attempts = source.attemptsByProvider;
    if (attempts !== null && !Array.isArray(attempts)) return null;
    const errors = source.attemptErrorsByProvider;
    if (errors !== null && !Array.isArray(errors)) return null;
    if (attempts !== null && !attempts.every(isCountRow)) return null;
    if (errors !== null && !errors.every(isCountRow)) return null;
    return {
        schema: USAGE_API_SCHEMA,
        scope: PROVIDER_USAGE_SCOPE,
        provider,
        source: {
            kind: "available",
            attemptsByProvider: attempts,
            attemptErrorsByProvider: errors
        }
    };
}

function parseToolUsagePayload(source: Record<string, unknown>): UsageApiPayload | null {
    if (source.kind === "not-configured" || source.kind === "unavailable") {
        return {
            schema: USAGE_API_SCHEMA,
            scope: TOOL_USAGE_SCOPE,
            source: { kind: source.kind }
        };
    }
    if (source.kind !== "available") return null;

    const calls = source.callsByServerAndTool;
    const errors = source.errorsByServerAndTool;
    const callsPartial = source.callsPartial;
    const errorsPartial = source.errorsPartial;
    if (typeof callsPartial !== "boolean" || typeof errorsPartial !== "boolean") return null;
    if (calls !== null && (!Array.isArray(calls) || !calls.every(isToolCallRow))) return null;
    if (errors !== null && (!Array.isArray(errors) || !errors.every(isToolErrorRow))) return null;
    return {
        schema: USAGE_API_SCHEMA,
        scope: TOOL_USAGE_SCOPE,
        source: {
            kind: "available",
            callsByServerAndTool: calls as readonly UsageToolCallRow[] | null,
            callsPartial,
            errorsByServerAndTool: errors as readonly UsageToolErrorRow[] | null,
            errorsPartial
        }
    };
}
