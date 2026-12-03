import {
    type ChatgptConversationReference,
    isHistoricalUsageSelection,
    type UsageFilterSelection,
    type UsageHistoricalTimeRange,
    type UsageSessionQuerySelection
} from "@simulatorlife/autodev-core";
import type { Metadata } from "next";
import React from "react";

import {
    type SessionDiagnosticsFailure,
    SessionDiagnosticsView,
    type SessionDiagnosticsViewState
} from "../../src/features/usage/SessionDiagnosticsView.ts";
import { ACTIVE_SESSIONS_REFRESH_SCOPE, DASHBOARD_REFRESH_SCOPE } from "../../src/features/usage/usage-api.ts";
import { UsageFleetDiagnosticsView, type UsageFleetFailure } from "../../src/features/usage/UsageFleetDiagnosticsView.ts";
import { type UsageMcpInventory, type UsageTraceLookup, UsageView } from "../../src/features/usage/UsageView.ts";
import {
    type ControlApiConfig,
    controlApiFailureCode,
    type ControlApiResult,
    fetchFleetSessionScan,
    fetchHookDenials,
    fetchMcpRuntime,
    fetchMcps,
    fetchSessionDiagnostics
} from "../../src/lib/server/control-api.ts";
import {
    type ConsoleSessionUsageResult,
    describeUsageEndpointFailure,
    loadOpenLITSessionUsage,
    loadOpenLITTrace,
    type UsageSearchParameters,
    usageViewStateFromSearchParameters
} from "../../src/lib/server/openlit-usage.ts";
import { usageSessionHref } from "../../src/lib/routes.ts";
import { loadUsageActiveSessions } from "../../src/lib/server/usage-active-sessions.ts";
import { readUsageTelemetryWithTimestamp } from "../../src/lib/server/usage-telemetry.ts";
import { ConsolePageShell, readNodeContext, ResourceUnavailable } from "../_console.ts";

export const dynamic = "force-dynamic";
const NOT_CONFIGURED = "not-configured";
const HTTP_ERROR = "http-error";
const FLEET_SCAN_LIMIT = 20;

interface UsagePageProperties {
    readonly searchParams: Promise<UsageSearchParameters>;
}

export const metadata: Metadata = {
    title: "Usage"
};

function selectionQueryString(selection: UsageFilterSelection): string {
    const parameters = new URLSearchParams({ range: selection.range });
    const axes = Object.entries(selection.values);
    for (const [axis, values] of axes) {
        if (!values) continue;
        for (const value of values) parameters.append(axis, value);
    }
    if (selection.customRange) {
        parameters.set("startDate", selection.customRange.startDate);
        parameters.set("endDate", selection.customRange.endDate);
    }
    return parameters.toString();
}

function usageTraceLookup(result: Awaited<ReturnType<typeof loadOpenLITTrace>>): UsageTraceLookup {
    switch (result.kind) {
        case "ok": {
            return { kind: "observed", detail: result.data };
        }
        case NOT_CONFIGURED: {
            return { kind: NOT_CONFIGURED };
        }
        case "invalid-span-id": {
            return { kind: "invalid-span-id" };
        }
        case "not-found": {
            return { kind: "not-found" };
        }
        case "unauthorized": {
            return { kind: "unauthorized" };
        }
        case HTTP_ERROR: {
            return { kind: HTTP_ERROR, status: result.status };
        }
        case "unreachable": {
            return { kind: "unavailable" };
        }
        default: {
            throw new Error("Unhandled Usage trace result.");
        }
    }
}

function diagnosticsFailure(code: string, message: string): SessionDiagnosticsFailure {
    return { code, message };
}

/**
The span read's refusal, as the failure the view renders.

Every refusal is named: an unreachable telemetry store and a credential the
store rejected are different problems with different next steps, and a
generic "could not be read" would hide which one happened.
*/
function spansFailureFor(result: Exclude<ConsoleSessionUsageResult, { readonly kind: "ok" }>): SessionDiagnosticsFailure {
    switch (result.kind) {
        case "unauthorized": {
            return diagnosticsFailure(
                "autodev_usage_unauthorized",
                `The Usage endpoint returned HTTP ${result.status}; the server-side Usage credential was rejected.`
            );
        }
        case HTTP_ERROR: {
            return diagnosticsFailure(`autodev_usage_http_${result.status}`, `The Usage endpoint returned HTTP ${result.status}.`);
        }
        case "invalid-response": {
            return diagnosticsFailure(
                "autodev_openlit_usage_invalid_response",
                "The telemetry store's span evidence did not match the validated AutoDev session-usage schema."
            );
        }
        case "invalid-session-id": {
            return diagnosticsFailure("autodev_usage_invalid_session_id", "That session id is not a valid AutoDev session identity.");
        }
        case NOT_CONFIGURED: {
            return diagnosticsFailure(
                "autodev_usage_credentials_disabled",
                "Set AUTODEV_OPENLIT_USAGE_TOKEN in the Next.js server environment to read span evidence."
            );
        }
        default: {
            return diagnosticsFailure("autodev_usage_unavailable", "The telemetry store could not be reached for this session's span evidence.");
        }
    }
}

/**
A Control API refusal, as the failure the view renders.

The unreachable case has no `code` of its own -- it has a deadline flag --
so the shared failure-code mapping answers for it.
*/
function controlApiFailure(result: Exclude<ControlApiResult<unknown>, { readonly kind: "ok" }>): SessionDiagnosticsFailure {
    if (result.kind === "unreachable") {
        return {
            code: controlApiFailureCode(result),
            message: result.message
        };
    }
    return { code: result.code, message: result.message };
}

function fleetFailure(code: string, message: string): UsageFleetFailure {
    return { code, message };
}

/**
The historical range a session-scoped page queries.

The live-session scope has no interval, so a session scope over it falls
back to the shortest historical window: the span store is queried over a
window, and there has to be one.
*/
function sessionRange(selection: UsageFilterSelection): UsageHistoricalTimeRange | "CUSTOM" {
    if (selection.range === "CUSTOM") return "CUSTOM";
    if (selection.range === "ACTIVE_SESSIONS") return "24H";
    return selection.range;
}

function sessionQuerySelection(selection: UsageFilterSelection): UsageSessionQuerySelection {
    const range = sessionRange(selection);
    if (range === "CUSTOM") {
        return {
            range: "CUSTOM",
            customRange: selection.customRange ?? {
                startDate: "1970-01-01",
                endDate: "1970-01-01"
            }
        };
    }
    return { range };
}

function sessionViewState(state: ReturnType<typeof usageViewStateFromSearchParameters>, sessionId: string): SessionDiagnosticsViewState {
    return {
        sessionId,
        range: sessionRange(state.selection),
        ...(state.selection.customRange !== undefined && { customRange: state.selection.customRange }),
        tab: state.tab,
        spanOffset: state.spanOffset,
        spanLimit: state.spanLimit,
        spanSort: state.spanSort,
        eventsOffset: state.eventsOffset,
        eventsLimit: state.eventsLimit,
        itemsOffset: state.itemsOffset,
        itemsLimit: state.itemsLimit,
        threadId: state.threadId,
        failureCategory: state.failureCategory
    };
}

/**
The explicit answer for a typed ChatGPT conversation reference.

No verified conversation-UUID-to-session mapping exists: the gateway observes
`native:chatgpt:<digest>` under an anonymized platform key that cannot be
derived from the browser UUID. The reference is therefore reported as
unresolved or rejected, never as an empty successful session.
*/
function chatgptLookupMessage(reference: ChatgptConversationReference | null): string | null {
    if (reference === null) return null;
    if (reference.kind === "rejected") {
        return reference.reason === "foreign-url"
            ? "That URL is not a canonical https://chatgpt.com/c/<uuid> conversation link, so it was not looked up."
            : "That looks like a ChatGPT link but not a conversation URL (https://chatgpt.com/c/<uuid>), so it was not looked up.";
    }
    return "No verified mapping from this ChatGPT conversation to an observed session exists, so it is unresolved (not an empty session). AutoDev never derives the gateway's anonymized session from a browser UUID. Open the session from Active sessions, or enter its native:chatgpt:<id> identity.";
}

export default async function UsagePage({ searchParams }: UsagePageProperties): Promise<React.JSX.Element> {
    const { section, config } = readNodeContext("/usage");
    const parameters = await searchParams;
    const state = usageViewStateFromSearchParameters(parameters);

    // A session id in the top bar scopes the whole page to one session. The
    // fleet-wide telemetry query is not run at all in that case: it answers a
    // different question, and running it would put a fleet total beside a
    // session's own evidence.
    if (state.rawSessionId.length > 0) {
        return React.createElement(ConsolePageShell, { section }, await renderSessionScopedPage(parameters, state, config ?? null));
    }

    // The live-session scope has no interval, so it is served by the Runtime's
    // read-only control-plane projection rather than by a Usage telemetry query.
    // Asking OpenLIT for it would request a window that does not exist.
    const selection: UsageFilterSelection = state.selection;
    const queryString = selectionQueryString(selection);
    if (!isHistoricalUsageSelection(selection)) {
        const [live, mcpRuntimeResult] = await Promise.all([
            loadUsageActiveSessions(config ?? null),
            config ? fetchMcpRuntime(config) : Promise.resolve(null)
        ]);
        const liveObservedAt = new Date().toISOString();
        if (live.kind === NOT_CONFIGURED) {
            return React.createElement(
                ConsolePageShell,
                { section },
                React.createElement(ResourceUnavailable, {
                    title: "Control API credential is not configured",
                    code: live.code,
                    message: "Set AUTODEV_CONTROL_API_TOKEN in the Next.js server environment to read live session state.",
                    hint: "Active sessions come from the Runtime's read-only /control/runtime projection."
                }),
                React.createElement(UsageView, {
                    selection,
                    freshness: {
                        scope: ACTIVE_SESSIONS_REFRESH_SCOPE,
                        queryString,
                        initialObservedAt: liveObservedAt,
                        initialLastSuccessAt: null,
                        hasSnapshot: false
                    }
                })
            );
        }
        if (live.kind === "unavailable") {
            return React.createElement(
                ConsolePageShell,
                { section },
                React.createElement(ResourceUnavailable, {
                    title: "Live session state could not be read",
                    code: live.code,
                    message: live.message,
                    hint: "An unavailable read is not an idle Runtime; no session count is shown until the Runtime reports one."
                }),
                React.createElement(UsageView, {
                    selection,
                    freshness: {
                        scope: ACTIVE_SESSIONS_REFRESH_SCOPE,
                        queryString,
                        initialObservedAt: liveObservedAt,
                        initialLastSuccessAt: null,
                        hasSnapshot: false
                    }
                })
            );
        }
        return React.createElement(
            ConsolePageShell,
            {
                section
            },
            React.createElement(UsageView, {
                selection,
                activeSessions: live.activeSessions,
                activeMcpRuntime: mcpRuntimeResult?.kind === "ok" ? mcpRuntimeResult.data : null,
                freshness: {
                    scope: ACTIVE_SESSIONS_REFRESH_SCOPE,
                    queryString,
                    initialObservedAt: liveObservedAt,
                    initialLastSuccessAt: liveObservedAt,
                    hasSnapshot: true
                }
            })
        );
    }

    const rawSpanId = parameters.spanId;
    const selectedSpanId = typeof rawSpanId === "string" ? rawSpanId : rawSpanId?.length === 1 ? rawSpanId[0] : undefined;
    const hasTraceSelection = rawSpanId !== undefined;
    const [snapshot, traceResult] = await Promise.all([
        readUsageTelemetryWithTimestamp(selection),
        hasTraceSelection ? loadOpenLITTrace(selectedSpanId ?? "") : Promise.resolve(undefined)
    ]);
    const { result, observedAt } = snapshot;
    const traceLookup = traceResult === undefined || (result.kind !== "ok" && traceResult.kind !== "ok") ? undefined : usageTraceLookup(traceResult);

    if (result.kind !== "ok") {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, describeUsageEndpointFailure(result)),
            React.createElement(UsageView, {
                selection,
                freshness: {
                    scope: DASHBOARD_REFRESH_SCOPE,
                    queryString,
                    initialObservedAt: observedAt,
                    initialLastSuccessAt: null,
                    hasSnapshot: false
                },
                ...(traceLookup !== undefined && { traceLookup })
            })
        );
    }

    const [fleetView, mcpInventory] = await Promise.all([renderFleetView(state, config ?? null), loadUsageMcpInventory(config ?? null)]);

    return React.createElement(
        ConsolePageShell,
        {
            section
        },
        React.createElement(UsageView, {
            metrics: result.data.metrics,
            filterOptions: result.data.filterOptions,
            traceList: result.data.traceList,
            selection,
            fleetView,
            mcpInventory,
            freshness: {
                scope: DASHBOARD_REFRESH_SCOPE,
                queryString,
                initialObservedAt: observedAt,
                initialLastSuccessAt: observedAt,
                hasSnapshot: true
            },
            ...(traceLookup !== undefined && { traceLookup })
        })
    );
}

/**
MCP server inventory and Runtime usage observations for the Usage page.

Reuses the same two Control API reads as `/mcps`: the catalog read
describes what is configured and exposed, and the runtime read reports
calls and failures accumulated since router start. Unavailability stays
explicit rather than collapsing to an empty server list.
*/
async function loadUsageMcpInventory(config: ControlApiConfig | null): Promise<UsageMcpInventory> {
    if (config === null) {
        return {
            kind: "unavailable",
            code: "autodev_control_api_not_configured",
            message: "The Control API credential is not configured, so MCP server inventory and runtime usage cannot be read."
        };
    }
    const [catalogResult, runtimeResult] = await Promise.all([fetchMcps(config), fetchMcpRuntime(config)]);
    if (catalogResult.kind !== "ok") {
        return {
            kind: "unavailable",
            code: controlApiFailureCode(catalogResult),
            message: catalogResult.message
        };
    }
    return {
        kind: "observed",
        servers: catalogResult.data.servers,
        sourceValidity: catalogResult.data.valid,
        validationIssues: catalogResult.data.issues,
        runtime: runtimeResult.kind === "ok" ? runtimeResult.data : null,
        runtimeFailure:
            runtimeResult.kind === "ok"
                ? null
                : {
                      code: controlApiFailureCode(runtimeResult),
                      message: runtimeResult.message
                  }
    };
}

/**
The unscoped fleet diagnostics view.

Only the selected view is read: the fleet scan walks every recent session's
rollout, and the hook summary reads the whole hook log, so neither is worth
reading for a page that will not show it.
*/
async function renderFleetView(
    state: ReturnType<typeof usageViewStateFromSearchParameters>,
    config: ControlApiConfig | null
): Promise<React.JSX.Element> {
    if (state.view === "overview") {
        return React.createElement(UsageFleetDiagnosticsView, {
            view: "overview",
            range: sessionRange(state.selection),
            scan: null,
            scanFailure: null,
            hooks: null,
            hooksFailure: null,
            hooksSinceDays: state.hooksSinceDays
        });
    }
    if (config === null) {
        return React.createElement(UsageFleetDiagnosticsView, {
            view: state.view,
            range: sessionRange(state.selection),
            scan: null,
            scanFailure: fleetFailure(
                "autodev_control_api_not_configured",
                "The Control API credential is not configured, so the fleet diagnostics cannot be read."
            ),
            hooks: null,
            hooksFailure: fleetFailure(
                "autodev_control_api_not_configured",
                "The Control API credential is not configured, so the fleet diagnostics cannot be read."
            ),
            hooksSinceDays: state.hooksSinceDays
        });
    }
    if (state.view === "sessions") {
        const scan = await fetchFleetSessionScan(FLEET_SCAN_LIMIT, config);
        return React.createElement(UsageFleetDiagnosticsView, {
            view: "sessions",
            range: sessionRange(state.selection),
            scan: scan.kind === "ok" ? scan.data : null,
            scanFailure: scan.kind === "ok" ? null : fleetFailure(controlApiFailureCode(scan), scan.message),
            hooks: null,
            hooksFailure: null,
            hooksSinceDays: state.hooksSinceDays
        });
    }
    const hooks = await fetchHookDenials(state.hooksSinceDays, config);
    return React.createElement(UsageFleetDiagnosticsView, {
        view: "hooks",
        range: sessionRange(state.selection),
        scan: null,
        scanFailure: null,
        hooks: hooks.kind === "ok" ? hooks.data : null,
        hooksFailure: hooks.kind === "ok" ? null : fleetFailure(controlApiFailureCode(hooks), hooks.message),
        hooksSinceDays: state.hooksSinceDays
    });
}

/**
The session-scoped page.

The Control API's diagnostics read and the OpenLIT span page are read in
parallel and degrade independently: a session whose spans the telemetry
store does not have still shows its rollouts, its router requests and its
failures.
*/
async function renderSessionScopedPage(
    parameters: UsageSearchParameters,
    state: ReturnType<typeof usageViewStateFromSearchParameters>,
    config: ControlApiConfig | null
): Promise<React.JSX.Element> {
    if (state.sessionId === null) {
        return React.createElement(UsageView, {
            selection: state.selection,
            sessionScope: {
                sessionId: null,
                invalid: true,
                rawSessionId: state.rawSessionId
            },
            sessionView: React.createElement(
                "p",
                { className: "text-sm text-warning", role: "status" },
                chatgptLookupMessage(state.chatgptReference) ??
                    "That session id is not a valid AutoDev session identity. It must start with a letter or digit and may contain letters, digits, dots, colons, dashes and underscores."
            )
        });
    }
    const sessionId = state.sessionId;
    const viewState = sessionViewState(state, sessionId);
    const rawSpanId = parameters.spanId;
    const selectedSpanId = typeof rawSpanId === "string" ? rawSpanId : rawSpanId?.length === 1 ? rawSpanId[0] : undefined;

    // Diagnostics, the requested span page, and selected trace read are
    // independent and degrade separately. Thread provider attribution comes
    // from the Runtime's per-thread router summary in the diagnostics report.
    const [diagnosticsResult, spansResult, traceResult] = await Promise.all([
        config === null
            ? Promise.resolve({
                  kind: "failed" as const,
                  failure: diagnosticsFailure(
                      "autodev_control_api_not_configured",
                      "The Control API credential is not configured, so the session diagnostics cannot be read."
                  )
              })
            : (async () => {
                  const result = await fetchSessionDiagnostics(
                      sessionId,
                      {
                          includeEfficiency: true,
                          includeFailures: true,
                          includeEvents: true,
                          eventsLimit: viewState.eventsLimit,
                          eventsOffset: viewState.eventsOffset,
                          includeItems: true,
                          itemsLimit: viewState.itemsLimit,
                          itemsOffset: viewState.itemsOffset,
                          ...(viewState.threadId !== undefined && {
                              threadId: viewState.threadId
                          })
                      },
                      config
                  );
                  return result.kind === "ok"
                      ? { kind: "ok" as const, report: result.data }
                      : { kind: "failed" as const, failure: controlApiFailure(result) };
              })(),
        loadOpenLITSessionUsage(sessionId, sessionQuerySelection(state.selection), {
            limit: viewState.spanLimit,
            offset: viewState.spanOffset,
            sortDirection: viewState.spanSort
        }),
        selectedSpanId === undefined ? Promise.resolve(undefined) : loadOpenLITTrace(selectedSpanId)
    ]);

    const report = diagnosticsResult.kind === "ok" ? diagnosticsResult.report : null;
    const diagnosticsFailureValue = diagnosticsResult.kind === "ok" ? null : diagnosticsResult.failure;
    const spansEvidence = spansResult.kind === "ok" ? spansResult.data : null;
    const spansFailureValue = spansResult.kind === "ok" ? null : spansFailureFor(spansResult);

    const spanHrefFor = (offset: number): string =>
        usageSessionHref(viewState, {
            tab: "spans",
            spanLimit: viewState.spanLimit,
            spanSort: viewState.spanSort,
            spanOffset: offset,
            spanId: selectedSpanId
        });

    return React.createElement(UsageView, {
        selection: state.selection,
        sessionScope: {
            sessionId,
            invalid: false,
            rawSessionId: state.rawSessionId
        },
        sessionView: React.createElement(
            React.Fragment,
            null,
            state.chatgptReference?.kind === "conversation"
                ? React.createElement(
                      "p",
                      { className: "text-sm text-warning", role: "status", "data-chatgpt-alias": "unresolved" },
                      "Matched only as an exact internal session ID. " + chatgptLookupMessage(state.chatgptReference)
                  )
                : null,
            React.createElement(SessionDiagnosticsView, {
                state: viewState,
                report,
                diagnosticsFailure: diagnosticsFailureValue,
                spans: spansEvidence,
                spansFailure: spansFailureValue,
                spanHrefFor
            })
        ),
        ...(traceResult !== undefined && {
            traceLookup: usageTraceLookup(traceResult)
        })
    });
}
