import {
    CONTROL_API_LIVE_SESSION_IDENTITY_LIMIT,
    type ControlApiMcpRuntimeResponse,
    type McpServerResource,
    type ObservationSignalId,
    type RuleSyncValidationIssue,
    type SessionChangeAttributionReport,
    USAGE_VARIABLE_IDS,
    type UsageActiveSessions,
    type UsageAgentLaunchMetrics,
    type UsageAgentLaunchSummary,
    type UsageFilterOptions,
    type UsageFilterSelection,
    type UsageGitChangeMetrics,
    type UsageMcpServerCallCount,
    type UsageMcpToolCallCount,
    type UsageMcpToolErrorCount,
    type UsageMetricsData,
    type UsageTraceAttempt,
    type UsageTraceDetail,
    type UsageTraceList,
    type UsageTraceSpan
} from "@simulatorlife/autodev-core";
import type { ColumnDef } from "@tanstack/react-table";
import React from "react";

import { StatCard } from "../../components/cards/StatCard.ts";
import { BarChart, CHART_PALETTE } from "../../components/charts/BarChart.ts";
import { FilterBar } from "../../components/filters/FilterBar.ts";
import { AutoSubmitSelectField } from "../../components/forms/AutoSubmitSelectField.ts";
import { SelectField } from "../../components/forms/SelectField.ts";
import { TextField } from "../../components/forms/TextField.ts";
import { CALLOUT_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PAGE_SECTION_STACK_CLASS, PageBody } from "../../components/layout/PageBody.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { gridRowClass, StatGrid } from "../../components/panels/DetailGrid.ts";
import { SourceValidationIssues } from "../../components/status/SourceValidationIssues.ts";
import {
    NOT_OBSERVED_LABEL,
    NOT_OBSERVED_STATUS,
    NOT_OBSERVED_VALUE,
    StatusBadge,
    type StatusBadgeVariant
} from "../../components/status/StatusBadge.ts";
import { Chip, chipList } from "../../components/tables/Chips.ts";
import { DataTable, type DataTableFeatures, type DataTableProperties } from "../../components/tables/DataTable.ts";
import { liveSessionColumns, redactedSessionLabel, type UsageActiveSessionIdentity } from "../../components/tables/live-session-columns.ts";
import { TraceStatus } from "../../components/traces/TraceStatus.ts";
import { DiffCounts, type DiffTone } from "../../components/ui/DiffCounts.ts";
import { formatDurationMs, formatSpanDuration } from "../../components/ui/duration.ts";
import { FIELD_GROUP_CLASS, TEXT_CONTROL_CLASS } from "../../components/ui/field-classes.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { ACTION_LINK_CLASS, MONO_ID_LINK_CLASS, MUTED_BODY_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { agentDetailHref, isWorkspaceId, mcpDetailHref, mcpToolPath, modelPath, providerPath, workspacePath } from "../../lib/routes.ts";
import { mcpDefaultState, McpNativeTaskEvidence, mcpNativeTasksSummaryLabel } from "../mcps/runtime-evidence.ts";
import { ChangeAttributionPanel } from "./ChangeAttributionPanel.ts";
import { UsageFreshnessControls, type UsageFreshnessProperties } from "./UsageFreshnessControls.ts";

/**
Observability Usage view.

The Usage dashboard renders only fixed, source-confirmed OpenLIT widgets.
Cost is explicitly an estimate from OpenLIT's pricing attribute; missing or
malformed observations remain unknown rather than becoming synthetic zeroes.

Filter selections are GET form state in the URL. The server page uses that
state to query OpenLIT; this component never performs browser-side telemetry
requests or infers filter values.
*/

export interface UsageViewProperties {
    readonly metrics?: UsageMetricsData | undefined;
    readonly filterOptions?: UsageFilterOptions | undefined;
    readonly traceList?: UsageTraceList | undefined;
    readonly traceLookup?: UsageTraceLookup | undefined;
    readonly selection?: UsageFilterSelection | undefined;
    /**
  Live Runtime evidence for the `ACTIVE_SESSIONS` scope.
  
  `undefined` means the scope could not be read at all — the page renders
  that as unavailable rather than as an empty scope.
  */
    readonly activeSessions?: UsageActiveSessions | undefined;
    /**
  Live gateway MCP runtime evidence for the `ACTIVE_SESSIONS` scope.

  Read through the generated MCP Runtime operation, separately from the
  `get-runtime-status` operation. An unavailable or stale gateway observation
  leaves live session counts intact and renders Native MCP Tasks as Not observed.
  */
    readonly activeMcpRuntime?: ControlApiMcpRuntimeResponse | null | undefined;
    /**
  The session scope the page is narrowed to, when the operator typed one.
  
  `sessionId` is the validated identity; `invalid` says the typed value was
  not one, which is a different fact from "no session was typed".
  */
    readonly sessionScope?:
        | {
              readonly sessionId: string | null;
              readonly invalid: boolean;
              readonly rawSessionId: string;
          }
        | undefined;
    /**
  The session-scoped body, rendered instead of the fleet body.
  */
    readonly sessionView?: React.ReactNode | undefined;
    readonly executionScope?: { readonly kind: "task" | "goal"; readonly id: string } | undefined;
    readonly executionView?: React.ReactNode | undefined;
    /**
  The unscoped fleet diagnostics view, rendered above the historical body.
  */
    readonly fleetView?: React.ReactNode | undefined;
    /**
  Control API MCP server inventory and Runtime usage observations.
  
  Absent or `kind: "unavailable"` renders an explicit unavailable state
  rather than an empty server list.
  */
    readonly mcpInventory?: UsageMcpInventory | undefined;
    readonly changeAttribution?:
        | {
              readonly report: SessionChangeAttributionReport | null;
              readonly unavailableMessage?: string | null;
              readonly pageHrefFor?: ((offset: number) => string) | undefined;
          }
        | undefined;
    /**
  Observation/freshness metadata and live auto-refresh configuration.
  */
    readonly freshness?: UsageFreshnessProperties | undefined;
}

export type UsageMcpInventory =
    | {
          readonly kind: "observed";
          readonly servers: readonly McpServerResource[];
          readonly sourceValidity: boolean | null;
          readonly validationIssues: readonly RuleSyncValidationIssue[];
          readonly runtime: ControlApiMcpRuntimeResponse | null;
          readonly runtimeFailure: {
              readonly code: string;
              readonly message: string;
          } | null;
      }
    | {
          readonly kind: "unavailable";
          readonly code: string;
          readonly message: string;
      };

export type UsageTraceLookup =
    | { readonly kind: "observed"; readonly detail: UsageTraceDetail }
    | {
          readonly kind: "invalid-span-id" | "not-found" | "unavailable" | "not-configured" | "unauthorized";
      }
    | { readonly kind: "http-error"; readonly status: number };

const COUNT_FORMATTER = new Intl.NumberFormat("en-US", {
    maximumFractionDigits: 0
});
const RECENT_PROVIDER_ATTEMPTS_LABEL = "Recent provider attempts";
const TOKEN_FORMATTER = new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 1
});
const COST_FORMATTER = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
});
const SUB_DOLLAR_COST_FORMATTER = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 6
});
const CONTEXT_COMPACTION_EMPTY_MESSAGE = "No source-confirmed compactions were observed in this time range.";
const PROVIDER_HOP_EMPTY_MESSAGE = "No provider hops were observed in this time range.";
const NOT_APPLICABLE_STATUS = "not-applicable" as const;

export function formatTokenCount(value: number | null): string {
    if (value === null) return NOT_OBSERVED_LABEL;
    return TOKEN_FORMATTER.format(value);
}

export function formatCacheRate(value: number | null): string {
    if (value === null) return NOT_OBSERVED_LABEL;
    return `${value.toFixed(1)}%`;
}

export function formatLatency(value: number | null): string {
    if (value === null) return NOT_OBSERVED_LABEL;
    return formatDurationMs(value);
}

export function formatCount(value: number | null): string {
    return value === null ? NOT_OBSERVED_LABEL : COUNT_FORMATTER.format(value);
}

export function formatEstimatedCost(value: number | null): string {
    if (value === null) return NOT_OBSERVED_LABEL;
    return (value >= 1 ? COST_FORMATTER : SUB_DOLLAR_COST_FORMATTER).format(value);
}

function formatLifecycle(state: UsageActiveSessions["lifecycle"], changedAt: string | null): string {
    if (state === null) return NOT_OBSERVED_LABEL;
    if (state !== "draining") return "Ready";
    return changedAt === null ? "Draining" : `Draining since ${changedAt}`;
}

function renderActiveSessionStats(active: UsageActiveSessions): React.JSX.Element {
    return React.createElement(
        StatGrid,
        { columns: 3 },
        React.createElement(StatCard, {
            title: "Active Sessions",
            value: formatCount(active.activeSessions),
            subtitle: "Runtime concurrency count; identity list is separate"
        }),
        React.createElement(StatCard, {
            title: "Identified Sessions",
            value: formatCount(active.identifiedSessionCount),
            subtitle: "Distinct source-confirmed IDs on live agent activity"
        }),
        React.createElement(StatCard, {
            title: "Active Subagent Threads",
            value: formatCount(active.activeSubagentThreads),
            subtitle: "Runtime-reported live threads"
        }),
        React.createElement(StatCard, {
            title: "In-flight Requests",
            value: formatCount(active.inFlightRequests),
            subtitle: "Runtime-reported provider requests"
        }),
        React.createElement(StatCard, {
            title: "Router Lifecycle",
            value: formatLifecycle(active.lifecycle, active.lifecycleChangedAt),
            subtitle: "Runtime lifecycle state"
        })
    );
}

function renderActiveSessionNotices(active: UsageActiveSessions): React.ReactNode[] {
    const notices: React.ReactNode[] = [];
    if (active.sessionIdentitiesPartial) {
        notices.push(
            React.createElement(
                "p",
                { className: CALLOUT_WARNING_CLASS, role: "status" },
                `The live session list reached its ${CONTROL_API_LIVE_SESSION_IDENTITY_LIMIT}-session limit; the identified-session count remains exact.`
            )
        );
    }
    if (active.unattributedLiveActivityCount !== null && active.unattributedLiveActivityCount > 0) {
        notices.push(
            React.createElement(
                "p",
                { className: CALLOUT_WARNING_CLASS, role: "status" },
                `${formatCount(active.unattributedLiveActivityCount)} live activity record${active.unattributedLiveActivityCount === 1 ? "" : "s"} had no source-confirmed session ID. These records are omitted from the identified list, not guessed into a session.`
            )
        );
    }
    return notices;
}

function renderActiveSessionIdentities(active: UsageActiveSessions, activeMcpRuntime: ControlApiMcpRuntimeResponse | null): React.ReactNode {
    if (active.sessionIdentities === null) {
        return React.createElement(
            "p",
            { className: MUTED_BODY_CLASS, role: "status" },
            "The Runtime did not report per-session identity; no session list is shown."
        );
    }
    if (active.sessionIdentities.length === 0) {
        return React.createElement(
            "p",
            { className: MUTED_BODY_CLASS, role: "status" },
            active.unattributedLiveActivityCount === 0
                ? "No identified live sessions were observed."
                : "No live session IDs were identified; see the unattributed activity count above."
        );
    }
    return React.createElement(DataTable<UsageActiveSessionIdentity>, {
        data: active.sessionIdentities,
        columns: liveSessionColumns((sessionId) => mcpNativeTasksSummaryLabel(activeMcpRuntime, (scope) => scope.sessionId === sessionId)),
        keyExtractor: (session) => session.sessionId,
        emptyMessage: "No identified live sessions were observed.",
        label: "Live Runtime sessions"
    });
}

function renderActiveSessionsScope(
    active: UsageActiveSessions | undefined,
    activeMcpRuntime: ControlApiMcpRuntimeResponse | null = null
): React.JSX.Element {
    if (active === undefined) {
        return React.createElement(
            "div",
            null,
            React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Active Sessions"),
            React.createElement(
                "div",
                { className: LIST_PANEL_CLASS },
                React.createElement(
                    "p",
                    { className: MUTED_BODY_CLASS },
                    "Live session state is unavailable. The Runtime did not report session evidence, so no count is shown; an unavailable read is not an idle Runtime."
                )
            )
        );
    }

    const stats = renderActiveSessionStats(active);
    const notices = renderActiveSessionNotices(active);
    const identities = renderActiveSessionIdentities(active, activeMcpRuntime);
    const taskEvidence = React.createElement(McpNativeTaskEvidence, {
        runtime: activeMcpRuntime,
        formatSessionId: redactedSessionLabel
    });

    return React.createElement(
        "div",
        null,
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Active Sessions"),
        React.createElement("div", { className: PAGE_SECTION_STACK_CLASS }, stats, ...notices, identities, taskEvidence)
    );
}

function formatDimension(value: string): string {
    return value.trim().length === 0 ? "Not attributed" : value;
}

/**
The word a panel or card uses when the signal cannot answer the selection.

"Not observed" is the Console's word for "the source reported nothing".
A signal that cannot answer the selected filter is a different fact: the
source reported it, and the selection is what rules it out. Giving both
the same word sends the reader looking for a capture that is there, and
hides the one thing that explains the missing panel.
*/
const NOT_APPLICABLE_LABEL = "Not applicable";

/**
A counted value, or why it is not counted.

`unsupportedFilters` names the selected filters the signal does not
carry. An empty list means the signal simply was not observed.
*/
function formatSignalCount(value: number | null, unsupportedFilters: readonly string[]): string {
    if (value !== null) return formatCount(value);
    return unsupportedFilters.length > 0 ? NOT_APPLICABLE_LABEL : NOT_OBSERVED_LABEL;
}

/**
The message a panel shows when it has nothing to draw.

A signal that cannot answer the selected filter is not a signal that was
not observed, so the panel says which of the two it is. The subject is
the panel's own name, so the message names what is missing rather than
repeating the section's explanation on every panel.
*/
function panelUnavailableMessage(subject: string, unsupportedFilters: readonly string[]): string {
    if (unsupportedFilters.length === 0) return `${subject} not observed.`;
    return `${subject} is unavailable for the selected ${unsupportedFilters.join(" and ")} filter${unsupportedFilters.length === 1 ? "" : "s"}.`;
}

/**
The notice that says an observation signal was never observed here, and why.

The Runtime declares the signals it cannot observe, and the reason is part
of the evidence: "not observed" alone does not say whether a signal is
unsupported in this architecture, absent from the window, or failed to be
collected.
*/
function unobservedSignalNotice(metrics: UsageMetricsData, signal: ObservationSignalId, subject: string): React.JSX.Element | null {
    const observed = metrics.unobservedSignals.find((candidate) => candidate.signal === signal);
    if (!observed) return null;
    return React.createElement(
        "p",
        {
            className: CALLOUT_WARNING_CLASS,
            role: "status",
            "data-observation-signal": signal
        },
        `${subject} is not observed in this deployment: ${observed.reason}`
    );
}

const DEFAULT_SELECTION: UsageFilterSelection = {
    range: "24H",
    values: {}
};

const USAGE_TRACE_DETAIL_FEATURE = "usage-trace-detail";
const USAGE_TRACE_DETAIL_HEADING_ID = "usage-trace-detail-heading";
const USAGE_TRACE_DETAIL_TITLE = "Trace detail";

function renderFilterSelect(
    name: "workspace" | "provider" | "model" | "agent" | "skill",
    label: string,
    // `undefined` while the telemetry read is still in flight; `null` once the
    // read returned without reporting this dimension.
    options: readonly string[] | null | undefined,
    selected: readonly string[]
): React.JSX.Element {
    if (options === null || options === undefined) {
        const isPending = options === undefined;
        return React.createElement(
            "div",
            { className: FIELD_GROUP_CLASS },
            React.createElement(SelectField, {
                name: `${name}-unobserved`,
                label: `${label}:`,
                options: [{ value: "", label: isPending ? "Loading" : NOT_OBSERVED_LABEL }],
                disabled: true,
                // The control is not broken, so it says why it is unusable: either
                // the telemetry read has not returned yet, or it returned without
                // reporting this dimension.
                disabledReason: isPending
                    ? `The telemetry read is still loading, so ${label.toLowerCase()} options are not available yet.`
                    : `No ${label.toLowerCase()} options were observed, so this filter cannot narrow the results. The telemetry source has not reported this dimension.`,
                dataAttributes: { "data-filter-options-observed": isPending ? "pending" : "false" }
            }),
            ...selected.map((value) =>
                React.createElement("input", {
                    key: value,
                    type: "hidden",
                    name,
                    value
                })
            ),
            React.createElement(
                "span",
                { className: MUTED_META_CLASS },
                selected.length > 0 ? `Selected: ${selected.join(", ")}` : "No selection is active."
            )
        );
    }

    const values = [...new Set([...options, ...selected])];
    const selectedValues = selected.length === 0 ? [""] : selected;
    return React.createElement(
        "div",
        { className: FIELD_GROUP_CLASS },
        React.createElement(SelectField, {
            name,
            label: `${label}:`,
            multiple: true,
            defaultValue: selectedValues,
            options: [{ value: "", label: "All" }, ...values.map((value) => ({ value, label: value }))],
            dataAttributes: { "data-filter-options-observed": "true" }
        })
    );
}

/**
Render the non-Active-Sessions scope controls: the custom-date disclosure
when the scope's own meta line otherwise. Split out of `UsageView` so the
scope ternary's internal branching (open state, date bounds) does not add
to that function's cognitive complexity.
*/
function renderScopeMeta(selection: UsageFilterSelection, isActiveSessions: boolean, todayUtc: string): React.JSX.Element {
    if (isActiveSessions) {
        return React.createElement("span", { className: MUTED_META_CLASS }, "Live Runtime state, not a time range.");
    }

    return React.createElement(
        "details",
        {
            className: `flex min-w-0 flex-wrap items-center gap-2 ${MUTED_META_CLASS}`,
            open: selection.range === "CUSTOM"
        },
        React.createElement("summary", { className: "cursor-pointer" }, "Custom dates"),
        React.createElement(
            "label",
            { className: FIELD_GROUP_CLASS },
            React.createElement("span", null, "From (UTC):"),
            React.createElement("input", {
                type: "date",
                name: "startDate",
                defaultValue: selection.customRange?.startDate ?? "",
                max: selection.customRange?.endDate ?? todayUtc,
                "aria-label": "Custom range start date",
                className: TEXT_CONTROL_CLASS
            })
        ),
        React.createElement(
            "label",
            { className: FIELD_GROUP_CLASS },
            React.createElement("span", null, "To (UTC):"),
            React.createElement("input", {
                type: "date",
                name: "endDate",
                defaultValue: selection.customRange?.endDate ?? "",
                min: selection.customRange?.startDate,
                max: todayUtc,
                "aria-label": "Custom range end date",
                className: TEXT_CONTROL_CLASS
            })
        ),
        React.createElement("span", null, "Custom range accepts up to 90 days; current telemetry retention is about 30 days.")
    );
}

/**
Render the historical filter controls (workspace/provider/model/agent/skill)
or the Active-Sessions explainer in their place. Split out of `UsageView`
so the five `renderFilterSelect` call sites do not add to that function's
cognitive complexity.
*/
function renderFilterControls(
    isActiveSessions: boolean,
    filterOptions: UsageFilterOptions | undefined,
    selectedValues: UsageFilterSelection["values"]
): React.JSX.Element {
    if (isActiveSessions) {
        // These dimensions narrow a historical telemetry query. The Runtime's live
        // projection knows none of them, so offering the controls here would be
        // offering filters that cannot change the reading below them.
        return React.createElement(
            "span",
            { className: MUTED_META_CLASS },
            "Workspace, provider, model, role, and skill filters do not narrow live session state."
        );
    }

    return React.createElement(
        "div",
        { className: "contents" },
        renderFilterSelect("workspace", "Workspace", filterOptions?.workspace, selectedValues.workspace ?? []),
        renderFilterSelect("provider", "Provider", filterOptions?.provider, selectedValues.provider ?? []),
        renderFilterSelect("model", "Requested model", filterOptions?.model, selectedValues.model ?? []),
        renderFilterSelect("agent", "Agent / role", filterOptions?.agent, selectedValues.agent ?? []),
        renderFilterSelect("skill", "Skill", filterOptions?.skill, selectedValues.skill ?? [])
    );
}

function usageHref(selection: UsageFilterSelection, spanId?: string): string {
    const parameters = new URLSearchParams({ range: selection.range });
    for (const id of USAGE_VARIABLE_IDS) {
        const selectedValues = selection.values[id] ?? [];
        for (const value of selectedValues) parameters.append(id, value);
    }
    if (selection.customRange) {
        parameters.set("startDate", selection.customRange.startDate);
        parameters.set("endDate", selection.customRange.endDate);
    }
    if (spanId) parameters.set("spanId", spanId);
    return `/usage?${parameters.toString()}`;
}

function formatTraceDuration(durationNs: number): string {
    return formatSpanDuration(durationNs);
}

function traceAttemptColumns(selection: UsageFilterSelection): readonly ColumnDef<DataTableFeatures, UsageTraceAttempt>[] {
    return [
        {
            id: "time",
            header: "Time",
            cell: ({ row: { original: attempt } }) =>
                React.createElement(InstantDisplay, {
                    value: attempt.timestamp,
                    label: "Attempt time"
                }),
            meta: {
                weight: 190,
                align: "tokens"
            }
        },
        {
            id: "provider",
            header: "Provider",
            cell: ({ row: { original: attempt } }) =>
                attempt.provider ? React.createElement(EntityLink, { href: providerPath(attempt.provider) }, attempt.provider) : NOT_OBSERVED_VALUE,
            meta: {
                weight: 120,
                align: "tokens"
            }
        },
        {
            id: "model",
            header: "Model",
            cell: ({ row: { original: attempt } }) =>
                attempt.model
                    ? React.createElement(
                          EntityLink,
                          { href: attempt.provider ? modelPath(attempt.provider, attempt.model) : undefined },
                          attempt.model
                      )
                    : NOT_OBSERVED_VALUE,
            meta: {
                weight: 210,
                align: "tokens"
            }
        },
        {
            id: "role",
            header: "Role",
            cell: ({ row: { original: attempt } }) =>
                attempt.role ? React.createElement(EntityLink, { href: agentDetailHref(attempt.role) }, attempt.role) : NOT_OBSERVED_VALUE,
            meta: {
                weight: 120,
                align: "tokens"
            }
        },
        {
            id: "duration",
            header: "Duration",
            cell: ({ row: { original: attempt } }) => formatTraceDuration(attempt.durationNs),
            meta: {
                weight: 100
            }
        },
        {
            id: "status",
            header: "Status",
            cell: ({ row: { original: attempt } }) => React.createElement(TraceStatus, { statusCode: attempt.statusCode }),
            meta: {
                weight: 90
            }
        },
        {
            id: "span",
            header: "Span",
            cell: ({ row: { original: attempt } }) =>
                React.createElement(
                    NavigationLink,
                    {
                        href: usageHref(selection, attempt.spanId),
                        className: `font-mono text-xs ${ACTION_LINK_CLASS}`,
                        "aria-label": `Inspect trace for span ${attempt.spanId}`,
                        dataAttributes: { "data-usage-trace-span-id": attempt.spanId }
                    },
                    attempt.spanId
                ),
            meta: {
                weight: 150,
                align: "tokens"
            }
        }
    ];
}

function traceSpanColumns(selection: UsageFilterSelection, selectedSpanId: string): readonly ColumnDef<DataTableFeatures, UsageTraceSpan>[] {
    return [
        {
            id: "span",
            header: "Span",
            cell: ({ row: { original: span } }) =>
                React.createElement(
                    NavigationLink,
                    {
                        href: usageHref(selection, span.spanId),
                        className: `font-mono text-xs ${ACTION_LINK_CLASS}`,
                        "aria-label": `Inspect span ${span.spanId}${span.spanId === selectedSpanId ? ", selected" : ""}`,
                        ...(span.spanId === selectedSpanId && {
                            "aria-current": "true",
                            "data-trace-selected": "true"
                        })
                    },
                    span.spanId
                ),
            meta: {
                weight: 150,
                align: "tokens"
            }
        },
        {
            id: "parent",
            header: "Parent span",
            cell: ({ row: { original: span } }) =>
                span.parentSpanId
                    ? React.createElement(
                          NavigationLink,
                          {
                              href: usageHref(selection, span.parentSpanId),
                              className: `font-mono text-xs ${ACTION_LINK_CLASS}`,
                              "aria-label": `Inspect parent span ${span.parentSpanId}`
                          },
                          span.parentSpanId
                      )
                    : "Root span",
            meta: {
                weight: 150,
                align: "tokens"
            }
        },
        {
            id: "operation",
            header: "Operation",
            cell: ({ row: { original: span } }) => span.spanName || NOT_OBSERVED_VALUE,
            meta: {
                weight: 190,
                align: "tokens"
            }
        },
        {
            id: "service",
            header: "Service",
            cell: ({ row: { original: span } }) => span.serviceName || NOT_OBSERVED_VALUE,
            meta: {
                weight: 130,
                align: "tokens"
            }
        },
        {
            id: "time",
            header: "Time",
            cell: ({ row: { original: span } }) =>
                React.createElement(InstantDisplay, {
                    value: span.timestamp,
                    label: "Span time"
                }),
            meta: {
                weight: 190,
                align: "tokens"
            }
        },
        {
            id: "duration",
            header: "Duration",
            cell: ({ row: { original: span } }) => formatTraceDuration(span.durationNs),
            meta: {
                weight: 100
            }
        },
        {
            id: "status",
            header: "Status",
            cell: ({ row: { original: span } }) => React.createElement(TraceStatus, { statusCode: span.statusCode }),
            meta: {
                weight: 90
            }
        }
    ];
}

function renderRecentAttempts(traceList: UsageTraceList | undefined, selection: UsageFilterSelection): React.JSX.Element | null {
    if (traceList === undefined) return null;
    let content: React.ReactNode;
    if (traceList.kind === "unavailable") {
        content = React.createElement(
            "p",
            { className: MUTED_BODY_CLASS, role: "status" },
            `${RECENT_PROVIDER_ATTEMPTS_LABEL} were not observed. Aggregate Usage metrics may still be available.`
        );
    } else if (traceList.kind === NOT_APPLICABLE_STATUS) {
        content = React.createElement(
            "p",
            { className: MUTED_BODY_CLASS },
            traceList.reason === "skill-filter"
                ? `${RECENT_PROVIDER_ATTEMPTS_LABEL} are not shown with a Skill filter because the source cannot safely attribute provider attempts to a skill.`
                : `${RECENT_PROVIDER_ATTEMPTS_LABEL} are not available for this filter combination.`
        );
    } else {
        content = React.createElement(
            React.Fragment,
            null,
            traceList.partial
                ? React.createElement(
                      "p",
                      { className: MUTED_META_CLASS, role: "status" },
                      "This list is partial; older matching attempts are outside the bounded recent read."
                  )
                : null,
            React.createElement<DataTableProperties<UsageTraceAttempt>>(DataTable, {
                data: traceList.attempts,
                columns: traceAttemptColumns(selection),
                keyExtractor: (attempt) => attempt.spanId,
                emptyMessage: "No provider attempts were observed in this scope."
            })
        );
    }

    return React.createElement(
        "section",
        {
            className: "flex flex-col gap-3",
            "aria-labelledby": "usage-recent-attempts-heading",
            "data-feature": "usage-recent-attempts",
            "data-trace-list-state": traceList.kind
        },
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center justify-between gap-3" },
            React.createElement(
                "h2",
                {
                    id: "usage-recent-attempts-heading",
                    className: SECTION_HEADING_CLASS
                },
                RECENT_PROVIDER_ATTEMPTS_LABEL
            ),
            React.createElement("p", { className: MUTED_META_CLASS }, "Newest 25 matching attempts. Select a span to inspect its trace.")
        ),
        content
    );
}

function renderTraceDetailHeader(selection: UsageFilterSelection): React.JSX.Element {
    const closeHref = usageHref(selection);
    return React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-3" },
        React.createElement("h2", { id: USAGE_TRACE_DETAIL_HEADING_ID, className: SECTION_HEADING_CLASS }, USAGE_TRACE_DETAIL_TITLE),
        React.createElement(
            NavigationLink,
            {
                href: closeHref,
                className: `text-xs ${ACTION_LINK_CLASS}`
            },
            "Close trace detail"
        )
    );
}

function renderTraceDetailFacts(detail: UsageTraceDetail): React.JSX.Element {
    const traceId = React.createElement("span", null, "Trace ID: ", React.createElement("code", { className: "font-mono text-fg" }, detail.traceId));
    const spanCount = React.createElement("span", null, `${detail.spans.length} spans shown`);
    const selectedSpan = React.createElement(
        "span",
        null,
        "Selected span: ",
        React.createElement("code", { className: "font-mono text-fg" }, detail.selectedSpanId)
    );
    const partialNotice = detail.partial
        ? React.createElement(
              "span",
              { role: "status", className: "text-warning" },
              "Trace is partial; additional spans were omitted by the bounded result limit."
          )
        : null;

    return React.createElement(
        "div",
        { className: "flex flex-wrap gap-4 text-xs text-fg-secondary" },
        traceId,
        spanCount,
        selectedSpan,
        partialNotice
    );
}

function renderTraceLookup(traceLookup: UsageTraceLookup, selection: UsageFilterSelection): React.JSX.Element {
    if (traceLookup.kind !== "observed") {
        const message: Record<Exclude<UsageTraceLookup["kind"], "observed" | "http-error">, string> = {
            "invalid-span-id": "The selected value is not a valid OpenTelemetry span id.",
            "not-found": "OpenLIT no longer has this span in the retained trace data.",
            unavailable: "The selected trace could not be read from OpenLIT.",
            "not-configured": "The Usage telemetry credential is not configured.",
            unauthorized: "OpenLIT rejected the server-side Usage credential."
        };
        const errorMessage = traceLookup.kind === "http-error" ? `The trace query returned HTTP ${traceLookup.status}.` : message[traceLookup.kind];
        return React.createElement(
            "section",
            {
                className: `flex flex-col gap-3 ${LIST_PANEL_CLASS}`,
                role: "alert",
                "aria-labelledby": USAGE_TRACE_DETAIL_HEADING_ID,
                "data-feature": USAGE_TRACE_DETAIL_FEATURE,
                "data-trace-state": traceLookup.kind
            },
            React.createElement("h2", { id: USAGE_TRACE_DETAIL_HEADING_ID, className: SECTION_HEADING_CLASS }, USAGE_TRACE_DETAIL_TITLE),
            React.createElement("p", { className: MUTED_BODY_CLASS }, errorMessage),
            React.createElement(
                NavigationLink,
                {
                    href: usageHref(selection),
                    className: `w-fit text-xs ${ACTION_LINK_CLASS}`
                },
                "Back to recent attempts"
            )
        );
    }

    const { detail } = traceLookup;
    return React.createElement(
        "section",
        {
            className: `flex flex-col gap-3 ${LIST_PANEL_CLASS}`,
            "aria-labelledby": USAGE_TRACE_DETAIL_HEADING_ID,
            "data-feature": USAGE_TRACE_DETAIL_FEATURE,
            "data-trace-state": "observed",
            "data-trace-partial": detail.partial ? "true" : "false"
        },
        renderTraceDetailHeader(selection),
        renderTraceDetailFacts(detail),
        React.createElement<DataTableProperties<UsageTraceSpan>>(DataTable, {
            data: detail.spans,
            columns: traceSpanColumns(selection, detail.selectedSpanId),
            keyExtractor: (span) => span.spanId,
            emptyMessage: "No trace spans were observed."
        })
    );
}

/**
Render the historical (non-Active-Sessions) metrics widgets. Split out of
`UsageView` so this scope's `null`/`undefined` BarChart-data checks do not
add to that function's cognitive complexity; `UsageView` only decides
*whether* to call this, never *what* it renders.
*/
function launchSummaryCardValue(isApplicable: boolean, value: number | null, formatter: (candidate: number | null) => string = formatCount): string {
    return isApplicable ? formatter(value) : "Not applicable";
}

function renderLaunchSummaryCards(summary: UsageAgentLaunchSummary, isPreSelectionApplicable: boolean): React.JSX.Element {
    return React.createElement(
        StatGrid,
        { columns: 4 },
        React.createElement(StatCard, {
            title: "Attempted",
            value: launchSummaryCardValue(isPreSelectionApplicable, summary.attempted),
            subtitle: "Total launch attempts submitted"
        }),
        React.createElement(StatCard, {
            title: "Admitted",
            value: formatCount(summary.admitted),
            subtitle: "Passed capacity & policy checks"
        }),
        React.createElement(StatCard, {
            title: "Rejected",
            value: launchSummaryCardValue(isPreSelectionApplicable, summary.rejected),
            subtitle: "Refused before admission"
        }),
        React.createElement(StatCard, {
            title: "Launch Success Rate",
            // A rate over zero resolved launches has no value: the counters
            // were read and nothing launched, which is not an unread rate.
            value:
                isPreSelectionApplicable &&
                summary.launchSuccessRatePercent === null &&
                summary.started === 0 &&
                summary.rejected === 0 &&
                summary.failedBeforeStart === 0
                    ? "No launches"
                    : launchSummaryCardValue(isPreSelectionApplicable, summary.launchSuccessRatePercent, formatCacheRate),
            subtitle: "Started / (started + rejected + failed before start)"
        }),
        React.createElement(StatCard, {
            title: "Started",
            value: formatCount(summary.started),
            subtitle: "Entered active execution"
        }),
        React.createElement(StatCard, {
            title: "Failed Before Start",
            value: formatCount(summary.failedBeforeStart),
            subtitle: "Admitted but failed before turn started"
        }),
        React.createElement(StatCard, {
            title: "Unresolved Attempts",
            value: launchSummaryCardValue(isPreSelectionApplicable, summary.unresolvedInRange),
            subtitle: "Attempted less resolved stages in the selected range"
        }),
        React.createElement(StatCard, {
            title: "Work Outcomes (OK / Fail / Cancel)",
            value: `${formatCount(summary.succeeded)} / ${formatCount(summary.failed)} / ${formatCount(summary.cancelled)}`,
            subtitle: "Post-start execution outcomes"
        })
    );
}

function renderLaunchSummaryGrid(
    kind: "root" | "child",
    title: string,
    summary: UsageAgentLaunchSummary,
    isPreSelectionApplicable: boolean
): React.JSX.Element {
    return React.createElement(
        "div",
        {
            className: PAGE_SECTION_STACK_CLASS,
            "data-agent-launches-kind": kind
        },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, title),
        renderLaunchSummaryCards(summary, isPreSelectionApplicable)
    );
}

function renderAgentLaunchMetrics(metrics: UsageAgentLaunchMetrics): React.JSX.Element {
    if (metrics.status === NOT_APPLICABLE_STATUS) {
        const reason =
            metrics.notApplicableReason === "active-sessions"
                ? "Agent launch counters are historical and have no Active Sessions scope."
                : `Agent launch counters are unavailable for the selected ${metrics.unsupportedFilters.join(" and ")} filter; launch stages do not carry those dimensions.`;
        return React.createElement(
            "section",
            { "data-agent-launches": NOT_APPLICABLE_STATUS },
            React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Agent launches"),
            React.createElement("p", { className: CALLOUT_WARNING_CLASS, role: "status" }, reason)
        );
    }

    const unavailableMessage =
        metrics.status === "unavailable"
            ? "Agent launch counters are unavailable for this time range."
            : metrics.status === NOT_OBSERVED_STATUS
              ? "No agent launch events were observed in this time range."
              : null;
    const preSelectionUnavailableText = metrics.preSelectionApplicable
        ? "Pre-selection rejection telemetry not observed."
        : `Not applicable: pre-selection ${metrics.preSelectionUnsupportedFilters.join(" and ")} filter is active; rejections and initial attempts occur before provider/model selection.`;

    return React.createElement(
        "section",
        {
            className: PAGE_SECTION_STACK_CLASS,
            "data-agent-launches": metrics.status
        },
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Agent launches"),
        unavailableMessage === null
            ? null
            : React.createElement(
                  "p",
                  {
                      className: metrics.status === "unavailable" ? CALLOUT_WARNING_CLASS : MUTED_BODY_CLASS,
                      role: "status"
                  },
                  unavailableMessage
              ),
        metrics.preSelectionApplicable
            ? null
            : React.createElement(
                  "p",
                  {
                      className: CALLOUT_WARNING_CLASS,
                      role: "status",
                      "data-agent-launches-preselection": NOT_APPLICABLE_STATUS
                  },
                  `Pre-selection launch counters (Attempted, Rejected, Launch Success Rate, Unresolved Attempts, rejection reasons, and attempts by role) are Not applicable under the selected ${metrics.preSelectionUnsupportedFilters.join(" and ")} filter. Admitted, Started, Failed Before Start, and work outcome counters remain filtered.`
              ),
        metrics.breakdownsPartial
            ? React.createElement(
                  "p",
                  {
                      className: CALLOUT_WARNING_CLASS,
                      role: "status",
                      "data-agent-launches-breakdowns": "partial"
                  },
                  "An agent-launch breakdown reached its result limit; shown categories may be partial."
              )
            : null,
        renderLaunchSummaryGrid("root", "Root agent launches", metrics.root, metrics.preSelectionApplicable),
        renderLaunchSummaryGrid("child", "Child agent delegations", metrics.child, metrics.preSelectionApplicable),
        React.createElement(
            "div",
            { className: gridRowClass(2, "gap-6") },
            ...[
                {
                    title: "Root Rejections by Reason",
                    data: metrics.root.rejectionReasons,
                    label: "Root launch rejections by reason",
                    notObservedMessage: preSelectionUnavailableText,
                    emptyMessage: "No root agent launches were rejected in this range.",
                    barClass: CHART_PALETTE.series1.bar,
                    valueClass: CHART_PALETTE.series1.value
                },
                {
                    title: "Child Rejections by Reason",
                    data: metrics.child.rejectionReasons,
                    label: "Child delegation rejections by reason",
                    notObservedMessage: preSelectionUnavailableText,
                    emptyMessage: "No child delegations were rejected in this range.",
                    barClass: CHART_PALETTE.series2.bar,
                    valueClass: CHART_PALETTE.series2.value
                },
                {
                    title: "Failed Before Start by Provider",
                    data: metrics.failedBeforeStartByProvider,
                    label: "Pre-start launch failures by provider",
                    notObservedMessage: "Pre-start failure telemetry not observed.",
                    emptyMessage: "No admitted launches failed before start in this range.",
                    barClass: CHART_PALETTE.series5.bar,
                    valueClass: CHART_PALETTE.series5.value
                },
                {
                    title: "Launch Attempts by Role",
                    data: metrics.attemptsByRole,
                    label: "Agent launch attempts by role",
                    notObservedMessage: preSelectionUnavailableText,
                    emptyMessage: "No agent launch attempts were observed in this range.",
                    barClass: CHART_PALETTE.series3.bar,
                    valueClass: CHART_PALETTE.series3.value
                }
            ].map((panel) =>
                React.createElement(
                    "div",
                    { key: panel.title, className: LIST_PANEL_CLASS },
                    React.createElement("h3", { className: SECTION_HEADING_CLASS }, panel.title),
                    React.createElement(BarChart, {
                        data:
                            panel.data === null
                                ? null
                                : panel.data.map((item) => ({
                                      label: formatDimension(item.name),
                                      value: item.count,
                                      valueText: formatCount(item.count)
                                  })),
                        label: panel.label,
                        notObservedMessage: panel.notObservedMessage,
                        emptyMessage: panel.emptyMessage,
                        barClass: panel.barClass,
                        valueClass: panel.valueClass
                    })
                )
            )
        )
    );
}

/**
The line totals, in the colours a diff's lines are read in.

Git's numstat reports both halves of a diff or neither, so a window with a
partial diff has no line measurement at all. That is shown as the unobserved
placeholder rather than as a coloured zero, which would read as "no lines were added".
*/
function renderGitLineCounts(metrics: UsageGitChangeMetrics): React.ReactNode {
    if (metrics.linesAdded === null || metrics.linesRemoved === null) return NOT_OBSERVED_VALUE;
    return React.createElement(DiffCounts, {
        parts: [
            { value: metrics.linesAdded, tone: "added", label: "Added lines" },
            { value: metrics.linesRemoved, tone: "removed", label: "Removed lines" }
        ],
        separator: " / "
    });
}

/**
One file count, in the colour its direction wears.
*/
function renderGitFileCount(value: number | null, tone: DiffTone, label: string): React.ReactNode {
    if (value === null) return NOT_OBSERVED_VALUE;
    return React.createElement(DiffCounts, { parts: [{ value, tone, label }] });
}

/**
The git change cards, with every count that carries a direction in the colour
that direction wears.
*/
function renderGitChangeSummaryCards(metrics: UsageGitChangeMetrics): React.JSX.Element {
    return React.createElement(
        StatGrid,
        { columns: 3 },
        React.createElement(StatCard, {
            title: "Agent Commits",
            value: formatCount(metrics.commits),
            subtitle: "Commit identity confirmed"
        }),
        React.createElement(StatCard, {
            title: "Files Changed",
            value: formatCount(metrics.filesChanged),
            subtitle: "Distinct paths; includes additions and deletions"
        }),
        React.createElement(StatCard, {
            title: "Lines Added / Removed",
            value: renderGitLineCounts(metrics),
            subtitle: "Git numstat; unavailable when any diff is partial"
        }),
        React.createElement(StatCard, {
            title: "Files Added",
            value: renderGitFileCount(metrics.filesAdded, "added", "Added files"),
            subtitle: "Subset of files changed"
        }),
        React.createElement(StatCard, {
            title: "Files Deleted",
            value: renderGitFileCount(metrics.filesDeleted, "removed", "Deleted files"),
            subtitle: "Subset of files changed"
        }),
        React.createElement(StatCard, {
            title: "Partial Commits",
            value: formatCount(metrics.partialCommits),
            subtitle: "Binary or unsummarized diffs"
        })
    );
}

function renderGitChangeMetrics(metrics: UsageGitChangeMetrics): React.JSX.Element {
    if (metrics.status === NOT_APPLICABLE_STATUS) {
        const reason =
            metrics.notApplicableReason === "active-sessions"
                ? "Git change output is historical and has no Active Sessions scope."
                : `Git change output is unavailable for the selected ${metrics.unsupportedFilters.join(" and ")} filter; commit identity does not include those dimensions.`;
        return React.createElement(
            "section",
            { "data-git-change-output": NOT_APPLICABLE_STATUS },
            React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Git change output"),
            React.createElement("p", { className: CALLOUT_WARNING_CLASS, role: "status" }, reason)
        );
    }

    const unavailableMessage =
        metrics.status === "unavailable"
            ? "Git change metrics are unavailable for this time range."
            : metrics.status === NOT_OBSERVED_STATUS
              ? "No source-confirmed AutoDev commits were observed in this time range."
              : null;
    const commitsOverTimeChart = usageBarChartPanel(
        "Agent Commits Over Time",
        usageTimeBucketData(metrics.commitsOverTime, "Agent commit time bucket"),
        "Source-confirmed agent commits by time bucket",
        "Agent commit time-series data not observed.",
        "No source-confirmed agent commits were observed in this time range.",
        CHART_PALETTE.series3
    );
    return React.createElement(
        "section",
        {
            className: PAGE_SECTION_STACK_CLASS,
            "data-git-change-output": metrics.status
        },
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Git change output"),
        unavailableMessage === null
            ? null
            : React.createElement(
                  "p",
                  {
                      className: metrics.status === "unavailable" ? CALLOUT_WARNING_CLASS : MUTED_BODY_CLASS,
                      role: "status"
                  },
                  unavailableMessage
              ),
        metrics.partial === true
            ? React.createElement(
                  "p",
                  {
                      className: CALLOUT_WARNING_CLASS,
                      role: "status",
                      "data-git-change-output-partial": "true"
                  },
                  `Partial diff measurements were observed for ${formatCount(metrics.partialCommits)} commit${metrics.partialCommits === 1 ? "" : "s"}; line totals are unavailable because one or more diffs could not be fully summarized.`
              )
            : null,
        metrics.commitsOverTimePartial
            ? React.createElement(
                  "p",
                  { className: CALLOUT_WARNING_CLASS, role: "status", "data-git-commits-over-time": "partial" },
                  "Commit time buckets did not reconcile with the range total, so the chart is hidden."
              )
            : null,
        metrics.breakdownsPartial
            ? React.createElement(
                  "p",
                  {
                      className: CALLOUT_WARNING_CLASS,
                      role: "status",
                      "data-git-change-breakdowns": "partial"
                  },
                  "A Git breakdown reached its result limit; shown categories may be partial."
              )
            : null,
        renderGitChangeSummaryCards(metrics),
        React.createElement("div", { className: "grid grid-cols-1 items-start gap-6" }, commitsOverTimeChart),
        React.createElement(
            "div",
            { className: gridRowClass(3, "gap-6") },
            ...[
                {
                    title: "Commits by workspace",
                    data: metrics.commitsByWorkspace,
                    label: "Source-confirmed agent commits by workspace",
                    notObservedMessage: "Workspace commit telemetry not observed.",
                    emptyMessage: "No workspace-attributed commits were observed.",
                    barClass: CHART_PALETTE.series1.bar,
                    valueClass: CHART_PALETTE.series1.value,
                    hrefForName: (name: string) => (isWorkspaceId(name) ? workspacePath(name) : undefined)
                },
                {
                    title: "Commits by provider",
                    data: metrics.commitsByProvider,
                    label: "Source-confirmed agent commits by provider",
                    notObservedMessage: "Provider commit telemetry not observed.",
                    emptyMessage: "No provider-attributed commits were observed.",
                    barClass: CHART_PALETTE.series2.bar,
                    valueClass: CHART_PALETTE.series2.value,
                    hrefForName: (name: string) => (name.length > 0 ? providerPath(name) : undefined)
                },
                {
                    title: "Commits by agent role",
                    data: metrics.commitsByAgent,
                    label: "Source-confirmed agent commits by role",
                    notObservedMessage: "Agent-role commit telemetry not observed.",
                    emptyMessage: "No agent-attributed commits were observed.",
                    barClass: CHART_PALETTE.series4.bar,
                    valueClass: CHART_PALETTE.series4.value,
                    hrefForName: (name: string) => (name.length > 0 ? agentDetailHref(name) : undefined)
                }
            ].map((chart) =>
                React.createElement(
                    "div",
                    { key: chart.title, className: LIST_PANEL_CLASS },
                    React.createElement("h3", { className: SECTION_HEADING_CLASS }, chart.title),
                    React.createElement(BarChart, {
                        data:
                            chart.data === null
                                ? null
                                : chart.data.map((item) => {
                                      const label = formatDimension(item.name);
                                      const href = chart.hrefForName(item.name);
                                      return {
                                          label,
                                          ...(href !== undefined && {
                                              displayLabel: React.createElement(EntityLink, { href }, label)
                                          }),
                                          value: item.count,
                                          valueText: formatCount(item.count)
                                      };
                                  }),
                        label: chart.label,
                        notObservedMessage: chart.notObservedMessage,
                        emptyMessage: chart.emptyMessage,
                        barClass: chart.barClass,
                        valueClass: chart.valueClass
                    })
                )
            )
        )
    );
}

/**
The provider-hop section of the Usage page.

A hop is a fact about one request: that request changed the provider
serving an agent. It is its own section because it is its own story --
which pair of providers the agent moved between, why it moved, and where
it moved -- and because none of the page's other history (requests,
reliability, skills) can explain a change of provider.
*/
type ProviderHopBreakdown = readonly Readonly<{ name: string; count: number }>[];

function providerHopNotice(metrics: UsageMetricsData): React.JSX.Element | null {
    const unsupportedFilters = metrics.providerHopsUnsupportedFilters;
    const filterNotice =
        unsupportedFilters.length === 0
            ? null
            : React.createElement(
                  "p",
                  {
                      className: CALLOUT_WARNING_CLASS,
                      role: "status",
                      "data-provider-hop-scope": NOT_APPLICABLE_STATUS
                  },
                  `Provider hop data is unavailable for the selected ${unsupportedFilters.join(" and ")} filter${unsupportedFilters.length === 1 ? "" : "s"}; this source records a hop on the logical request that observed it, and that request does not carry those dimensions.`
              );
    const partialNotice = metrics.providerHopsBreakdownsPartial
        ? React.createElement(
              "p",
              {
                  className: CALLOUT_WARNING_CLASS,
                  role: "status",
                  "data-provider-hop-breakdowns": "partial"
              },
              "A provider hop breakdown reached its 20-row limit; the shown categories may be partial."
          )
        : null;
    const signalNotice = unobservedSignalNotice(metrics, "provider-hop", "Provider hop data");
    return React.createElement(React.Fragment, null, filterNotice, signalNotice, partialNotice);
}

function providerHopSummary(metrics: UsageMetricsData): React.JSX.Element {
    const unsupportedFilters = metrics.providerHopsUnsupportedFilters;
    const count = formatSignalCount(metrics.providerHops, unsupportedFilters);
    const rate =
        metrics.providerHopRatePercent === null && unsupportedFilters.length > 0
            ? NOT_APPLICABLE_LABEL
            : formatCacheRate(metrics.providerHopRatePercent);
    const countCard = React.createElement(StatCard, {
        title: "Provider Hops",
        value: count,
        subtitle: "Requests that changed the provider serving the agent"
    });
    const rateCard = React.createElement(StatCard, {
        title: "Hops per Request",
        value: rate,
        subtitle: "Provider hops / logical routed requests"
    });
    return React.createElement(StatGrid, { columns: 2 }, countCard, rateCard);
}

function providerHopTimeChart(metrics: UsageMetricsData): React.JSX.Element {
    const data =
        metrics.providerHopsOverTime === null
            ? null
            : metrics.providerHopsOverTime.map((item) => ({
                  label: item.bucket,
                  displayLabel: bucketDisplay(item.bucket, "Provider hop time bucket"),
                  value: item.count,
                  valueText: formatCount(item.count)
              }));
    const unsupportedFilters = metrics.providerHopsUnsupportedFilters;
    const title = React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Provider Hops Over Time");
    const chart = React.createElement(BarChart, {
        data,
        label: "Provider hops by time bucket",
        notObservedMessage: panelUnavailableMessage("Provider hop time-series data", unsupportedFilters),
        emptyMessage: PROVIDER_HOP_EMPTY_MESSAGE,
        barClass: CHART_PALETTE.series3.bar,
        valueClass: CHART_PALETTE.series3.value
    });
    return React.createElement("div", { className: LIST_PANEL_CLASS }, title, chart);
}

function providerHopRouteDisplayLabel(route: string): React.ReactNode {
    const [from, to, extra] = route.split(" → ", 3);
    if (!from || !to || extra !== undefined) return route;
    return React.createElement(
        React.Fragment,
        null,
        React.createElement(EntityLink, { href: providerPath(from) }, from),
        " → ",
        React.createElement(EntityLink, { href: providerPath(to) }, to)
    );
}

function providerHopBreakdownPanel(
    titleText: string,
    breakdown: ProviderHopBreakdown | null | undefined,
    chartLabel: string,
    unavailableLabel: string,
    palette:
        | (typeof CHART_PALETTE)["series1"]
        | (typeof CHART_PALETTE)["series2"]
        | (typeof CHART_PALETTE)["series3"]
        | (typeof CHART_PALETTE)["series4"]
        | (typeof CHART_PALETTE)["series5"],
    unsupportedFilters: readonly string[],
    hrefForName?: (name: string) => string | undefined,
    displayLabelForName?: (name: string) => React.ReactNode
): React.JSX.Element {
    const data =
        breakdown === null || breakdown === undefined
            ? null
            : breakdown.map((item) => {
                  const label = formatDimension(item.name);
                  const href = hrefForName?.(item.name);
                  return {
                      label,
                      ...(displayLabelForName === undefined
                          ? href === undefined
                              ? {}
                              : { displayLabel: React.createElement(EntityLink, { href }, label) }
                          : { displayLabel: displayLabelForName(item.name) }),
                      value: item.count,
                      valueText: formatCount(item.count)
                  };
              });
    const title = React.createElement("h3", { className: SECTION_HEADING_CLASS }, titleText);
    const chart = React.createElement(BarChart, {
        data,
        label: chartLabel,
        notObservedMessage: panelUnavailableMessage(unavailableLabel, unsupportedFilters),
        emptyMessage: PROVIDER_HOP_EMPTY_MESSAGE,
        barClass: palette.bar,
        valueClass: palette.value
    });
    return React.createElement("div", { className: LIST_PANEL_CLASS }, title, chart);
}

function renderProviderHopMetrics(metrics: UsageMetricsData): React.JSX.Element {
    const heading = React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Provider hops");
    const notice = providerHopNotice(metrics);
    const summary = providerHopSummary(metrics);
    const timeChart = providerHopTimeChart(metrics);
    const unsupportedFilters = metrics.providerHopsUnsupportedFilters;
    const byRoute = providerHopBreakdownPanel(
        "Provider Hops by Route",
        metrics.providerHopsByRoute,
        "Provider hops by the provider pair the agent moved between",
        "Provider hop route breakdown",
        CHART_PALETTE.series1,
        unsupportedFilters,
        undefined,
        providerHopRouteDisplayLabel
    );
    const byReason = providerHopBreakdownPanel(
        "Provider Hops by Reason",
        metrics.providerHopsByReason,
        "Provider hops by why the provider changed",
        "Provider hop reason breakdown",
        CHART_PALETTE.series2,
        unsupportedFilters
    );
    const routeBreakdowns = React.createElement("div", { className: gridRowClass(2, "gap-6") }, byRoute, byReason);
    const byProvider = providerHopBreakdownPanel(
        "Provider Hops by Provider",
        metrics.providerHopsByProvider,
        "Provider hops by the provider that now serves the agent",
        "Provider hop provider breakdown",
        CHART_PALETTE.series3,
        unsupportedFilters,
        (name) => (name.length > 0 ? providerPath(name) : undefined)
    );
    const byWorkspace = providerHopBreakdownPanel(
        "Provider Hops by Workspace",
        metrics.providerHopsByWorkspace,
        "Provider hops by workspace",
        "Provider hop workspace breakdown",
        CHART_PALETTE.series4,
        unsupportedFilters,
        (name) => (isWorkspaceId(name) ? workspacePath(name) : undefined)
    );
    const byRole = providerHopBreakdownPanel(
        "Provider Hops by Agent Role",
        metrics.providerHopsByRole,
        "Provider hops by agent role",
        "Provider hop agent-role breakdown",
        CHART_PALETTE.series5,
        unsupportedFilters,
        (name) => (name.length > 0 ? agentDetailHref(name) : undefined)
    );
    const dimensionBreakdowns = React.createElement("div", { className: gridRowClass(3, "gap-6") }, byProvider, byWorkspace, byRole);
    const content = React.createElement(
        "div",
        { className: PAGE_SECTION_STACK_CLASS },
        notice,
        summary,
        timeChart,
        routeBreakdowns,
        dimensionBreakdowns
    );
    return React.createElement("div", null, heading, content);
}

interface UsageMcpServerRow {
    readonly name: string;
    readonly configured: boolean;
    readonly roles: readonly string[];
    /**
    The roles whose calls the sources observed for this server, or null
    when no source observed a role for it.

    Null is the absence of evidence, not an empty set of roles: a server
    nobody called has no roles, and that is not the same fact as a server
    whose calls were observed under a role nobody recorded.
    */
    readonly usedByRoles: readonly string[] | null;
    readonly enabled: boolean | null;
    /**
    The declared default state as the MCPs page states it: enabled, disabled,
    target-only, or not declared for a server only the gateway reported.
    */
    readonly defaultState: { readonly status: StatusBadgeVariant; readonly label: string };
    readonly usageState:
        | "used"
        | "used-with-errors"
        | "no-calls-observed"
        | "disabled"
        | "not-exposed"
        | "observed-unconfigured"
        | "stale"
        | typeof NOT_OBSERVED_STATUS;
    /**
    The calls the durable telemetry observed in the selected range, or
    null when the durable source did not answer for this server.
    */
    readonly rangeToolCalls: number | null;
    /**
    True when a displayed historical count is a lower bound.
    */
    readonly rangeToolCallsPartial: boolean;
    /**
    The calls the live gateway ledger accumulated since it started, or
    null when the Runtime published no observations at all.
    */
    readonly toolCalls: number | null;
    readonly failures: number | null;
}

/**
The durable per-server MCP evidence for the selected range.

The live gateway ledger only covers the calls served since the gateway
process started, so it cannot answer whether a server was used before
that restart. The durable telemetry can, and it carries the role each
call was admitted under.
*/
interface UsageMcpDurableEvidence {
    /**
    The observed calls per server and role, or null when the durable
    source did not answer with the breakdown.
    */
    readonly callsByServer: readonly UsageMcpServerCallCount[] | null;
    /**
    True when the source did not answer completely, grouped rows were
    malformed or truncated, or their total does not reconcile with MCP calls.
    Shown counts and role lists are then lower bounds; an absent server is
    not reported as a measured zero.
    */
    readonly partial: boolean;
}

interface UsageMcpToolActivityRow {
    readonly server: string;
    readonly tool: string;
    readonly calls: number | null;
    readonly errors: number | null;
    readonly p95DurationMs: number | null;
    readonly callsPartial: boolean;
    readonly errorsPartial: boolean;
}

function observedRoles(observation: ControlApiMcpRuntimeResponse["servers"][number] | undefined): readonly string[] {
    return (observation?.roles ?? []).map((seen) => seen.role);
}

/**
The durable calls one server is attributed with, and the roles they were
admitted under.

A server missing from a complete breakdown made no calls. A server
missing from a truncated one is simply not reported, and calling that a
measured zero would report a number the source never measured.
*/
function durableCallsFor(
    evidence: UsageMcpDurableEvidence,
    server: string
): { readonly calls: number | null; readonly roles: readonly string[]; readonly partial: boolean } {
    if (evidence.callsByServer === null) return { calls: null, roles: [], partial: evidence.partial };
    const roles = new Set<string>();
    let calls = 0;
    for (const row of evidence.callsByServer) {
        if (row.server !== server) continue;
        calls += row.count;
        if (row.role !== null) roles.add(row.role);
    }
    if (calls > 0) return { calls, roles: [...roles], partial: evidence.partial };
    if (evidence.partial) return { calls: null, roles: [], partial: true };
    return { calls: 0, roles: [], partial: false };
}

/**
The roles seen calling a server, as a reading. An empty list is an observed
"none" whenever the durable telemetry answered for the range; only a durable
read that did not answer (or answered partially and saw nothing) leaves the
roles unobserved.
*/
function rolesWhenRead(durableEvidence: { readonly calls: number | null }, roles: readonly string[]): readonly string[] | null {
    return roles.length === 0 && durableEvidence.calls === null ? null : roles;
}

/**
The row of a server the live gateway ledger never reported on.

The ledger only covers the calls served since the gateway process
started, so a server it does not mention is not an unused server: only
the durable telemetry can say that nobody called it.
*/
function unobservedMcpRow(
    server: McpServerResource,
    durableEvidence: { readonly calls: number | null; readonly roles: readonly string[]; readonly partial: boolean }
): UsageMcpServerRow {
    return {
        name: server.name,
        configured: true,
        roles: server.roles,
        usedByRoles: rolesWhenRead(durableEvidence, durableEvidence.roles),
        enabled: server.enabled,
        defaultState: mcpDefaultState(server, "Enabled", "Disabled"),
        usageState: NOT_OBSERVED_STATUS,
        rangeToolCalls: durableEvidence.calls,
        rangeToolCallsPartial: durableEvidence.partial,
        toolCalls: null,
        failures: null
    };
}

/**
The usage state of a server both sources reported on.

"No calls observed" is only honest when both sources were read and
neither saw a call. A source that did not answer leaves the server
unobserved, not unused.
*/
function mcpUsageState(
    server: McpServerResource,
    observation: ControlApiMcpRuntimeResponse["servers"][number] | undefined,
    durableEvidence: { readonly calls: number | null }
): UsageMcpServerRow["usageState"] {
    if (observation?.health === "stale") return "stale";
    const toolCalls = observation?.toolCalls ?? 0;
    const failures = observation?.failures ?? 0;
    const hasActivity = toolCalls > 0 || failures > 0 || (durableEvidence.calls ?? 0) > 0;
    if (hasActivity) return failures > 0 ? "used-with-errors" : "used";
    if (server.enabled === false) return "disabled";
    if (server.roles.length === 0) return "not-exposed";
    return durableEvidence.calls === null ? NOT_OBSERVED_STATUS : "no-calls-observed";
}

function buildUsageMcpRows(
    servers: readonly McpServerResource[],
    runtime: ControlApiMcpRuntimeResponse | null,
    durable: UsageMcpDurableEvidence
): readonly UsageMcpServerRow[] {
    const isRuntimeObserved = runtime !== null && runtime.observedServers !== null;
    const observationsByName = new Map((runtime?.servers ?? []).map((server) => [server.name, server] as const));
    const configuredNames = new Set(servers.map((server) => server.name));

    const rows: UsageMcpServerRow[] = servers.map((server) => {
        const observation = observationsByName.get(server.name);
        const durableEvidence = durableCallsFor(durable, server.name);
        if (!isRuntimeObserved) {
            return unobservedMcpRow(server, durableEvidence);
        }
        const toolCalls = observation?.toolCalls ?? 0;
        const failures = observation?.failures ?? 0;
        const usedByRoles = [...new Set([...durableEvidence.roles, ...observedRoles(observation)])];
        return {
            name: server.name,
            configured: true,
            roles: server.roles,
            usedByRoles: rolesWhenRead(durableEvidence, usedByRoles),
            enabled: server.enabled,
            defaultState: mcpDefaultState(server, "Enabled", "Disabled"),
            usageState: mcpUsageState(server, observation, durableEvidence),
            rangeToolCalls: durableEvidence.calls,
            rangeToolCallsPartial: durableEvidence.partial,
            toolCalls,
            failures
        };
    });

    if (isRuntimeObserved) {
        for (const observed of runtime.servers) {
            if (configuredNames.has(observed.name)) continue;
            const durableEvidence = durableCallsFor(durable, observed.name);
            rows.push({
                name: observed.name,
                configured: false,
                roles: [],
                usedByRoles: [...new Set([...durableEvidence.roles, ...observedRoles(observed)])],
                enabled: null,
                defaultState: { status: "unavailable", label: "Not declared" },
                usageState: observed.health === "stale" ? "stale" : "observed-unconfigured",
                rangeToolCalls: durableEvidence.calls,
                rangeToolCallsPartial: durableEvidence.partial,
                toolCalls: observed.toolCalls,
                failures: observed.failures
            });
        }
    }

    return rows;
}

const MCP_USAGE_BADGE_DESCRIPTORS: Readonly<
    Record<
        UsageMcpServerRow["usageState"],
        {
            readonly status: "configured" | "invalid" | "unavailable" | typeof NOT_OBSERVED_STATUS;
            readonly label: string;
        }
    >
> = {
    used: { status: "configured", label: "Used" },
    "used-with-errors": { status: "invalid", label: "Used (errors)" },
    "no-calls-observed": {
        status: NOT_OBSERVED_STATUS,
        label: "No calls observed"
    },
    disabled: { status: NOT_OBSERVED_STATUS, label: "Disabled" },
    "not-exposed": { status: NOT_OBSERVED_STATUS, label: "Not exposed" },
    "observed-unconfigured": {
        status: "configured",
        label: "Observed (unconfigured)"
    },
    stale: { status: "unavailable", label: "Stale" },
    [NOT_OBSERVED_STATUS]: { status: NOT_OBSERVED_STATUS, label: NOT_OBSERVED_LABEL }
};

function mcpUsageBadge(state: UsageMcpServerRow["usageState"]): React.JSX.Element {
    const descriptor = MCP_USAGE_BADGE_DESCRIPTORS[state];
    return React.createElement(
        "span",
        { "data-mcp-usage-state": state },
        React.createElement(StatusBadge, {
            status: descriptor.status,
            label: descriptor.label
        })
    );
}

function renderMcpServersPanel(mcpInventory: UsageMcpInventory | undefined, durable: UsageMcpDurableEvidence): React.JSX.Element {
    const windowNote = React.createElement(
        "p",
        { className: `${MUTED_META_CLASS} mb-3` },
        "Server inventory and live gateway call counts come from the generated Control API operations. Calls in the selected range come from durable MCP telemetry (OpenLIT), which retains calls the shared gateway served before its last restart. A server counts as used when either source observed a call for it."
    );
    const coverageNote = durable.partial
        ? React.createElement(
              "p",
              { className: `${MUTED_META_CLASS} mb-3`, role: "status" },
              "Historical server coverage is incomplete. Range counts marked ≥ and listed used roles are lower bounds; a server missing from this breakdown is Not observed."
          )
        : null;

    if (mcpInventory === undefined || mcpInventory.kind === "unavailable") {
        const code = mcpInventory === undefined ? "autodev_control_api_unavailable" : mcpInventory.code;
        const message = mcpInventory === undefined ? "Control API MCP server inventory is unavailable for this view." : mcpInventory.message;
        return React.createElement(
            "div",
            {
                className: LIST_PANEL_CLASS,
                "data-mcp-inventory-status": "unavailable"
            },
            React.createElement("h3", { className: SECTION_HEADING_CLASS }, "MCP servers"),
            windowNote,
            React.createElement(
                "div",
                { className: CALLOUT_WARNING_CLASS, role: "status" },
                React.createElement("p", { className: "font-medium" }, "MCP server inventory is unavailable"),
                React.createElement("p", { className: "mt-1 text-xs" }, message),
                React.createElement("p", { className: `mt-1 font-mono ${MUTED_META_CLASS}` }, code)
            )
        );
    }

    const isRuntimeObserved = mcpInventory.runtime !== null && mcpInventory.runtime.observedServers !== null;
    const rows = buildUsageMcpRows(mcpInventory.servers, mcpInventory.runtime, durable);
    const exposedCount = rows.filter((row) => row.configured && row.enabled !== false && row.roles.length > 0).length;
    const usedCount = rows.filter(
        (row) =>
            row.usageState === "used" ||
            row.usageState === "used-with-errors" ||
            row.usageState === "observed-unconfigured" ||
            (row.usageState === "stale" && ((row.toolCalls ?? 0) > 0 || (row.failures ?? 0) > 0))
    ).length;
    const staleCount = rows.filter((row) => row.usageState === "stale").length;
    const isRuntimeStale = staleCount > 0 || (mcpInventory.runtime?.health?.stale ?? 0) > 0;
    const noCallsObservedCount = rows.filter((row) => row.usageState === "no-calls-observed").length;

    const columns: ColumnDef<DataTableFeatures, UsageMcpServerRow>[] = [
        {
            id: "name",
            header: "Server",
            cell: ({ row: { original: server } }) =>
                React.createElement(
                    NavigationLink,
                    {
                        className: MONO_ID_LINK_CLASS,
                        href: mcpDetailHref(server.name),
                        title: server.name
                    },
                    server.name
                ),
            meta: { weight: 140 }
        },
        {
            id: "roles",
            header: "Exposed roles",
            cell: ({ row: { original: server } }) =>
                chipList({
                    items: server.roles,
                    emptyLabel: server.configured ? "No roles assigned" : "Not in catalog",
                    testId: "usage-mcp-roles",
                    renderItem: (role) =>
                        React.createElement(
                            Chip,
                            {
                                href: agentDetailHref(role),
                                label: `Open agent role ${role} for MCP ${server.name}`
                            },
                            role
                        )
                }),
            meta: { align: "tokens", weight: 145 }
        },
        {
            id: "usedByRoles",
            header: "Used by roles",
            cell: ({ row: { original: server } }) =>
                server.usedByRoles === null
                    ? NOT_OBSERVED_VALUE
                    : chipList({
                          items: server.usedByRoles,
                          // The sources answered and no role's call was among
                          // them: an observed "none", not a missing reading.
                          emptyLabel: "None",
                          testId: "usage-mcp-used-by-roles",
                          renderItem: (role) =>
                              React.createElement(
                                  Chip,
                                  {
                                      href: agentDetailHref(role),
                                      label: `Open agent role ${role} for MCP ${server.name}`
                                  },
                                  role
                              )
                      }),
            meta: { align: "tokens", weight: 140 }
        },
        {
            id: "enabled",
            header: "Enabled",
            cell: ({ row: { original: server } }) => React.createElement(StatusBadge, server.defaultState),
            meta: { weight: 155 }
        },
        {
            id: "usage",
            header: "Observed use",
            cell: ({ row: { original: server } }) => mcpUsageBadge(server.usageState),
            meta: { weight: 200 }
        },
        {
            id: "rangeCalls",
            header: "Calls (in range)",
            cell: ({ row: { original: server } }) => formatCountWithPartial(server.rangeToolCalls, server.rangeToolCallsPartial),
            meta: { weight: 115 }
        },
        {
            id: "calls",
            header: "Calls (since start)",
            cell: ({ row: { original: server } }) => formatCount(server.toolCalls),
            meta: { weight: 105 }
        },
        {
            id: "failures",
            header: "Failures (since start)",
            cell: ({ row: { original: server } }) => formatCount(server.failures),
            meta: { weight: 105 }
        }
    ];

    const tableProperties: DataTableProperties<UsageMcpServerRow> = {
        data: rows,
        columns,
        keyExtractor: (row) => row.name,
        emptyMessage: "No MCP servers are configured or observed.",
        label: "MCP servers"
    };

    const heading = React.createElement("h3", { className: SECTION_HEADING_CLASS }, "MCP servers");
    const validationIssues =
        mcpInventory.sourceValidity === false && mcpInventory.validationIssues.length > 0
            ? React.createElement(
                  "div",
                  { className: "mb-3" },
                  React.createElement(SourceValidationIssues, {
                      issues: mcpInventory.validationIssues,
                      testId: "usage-mcp-validation-issues",
                      subject: "MCP source"
                  })
              )
            : null;
    const staleNotice = isRuntimeStale
        ? React.createElement(
              "p",
              {
                  className: `${CALLOUT_WARNING_CLASS} mb-3`,
                  role: "status",
                  "data-mcp-runtime-stale": "true"
              },
              "Runtime MCP observations are stale: the shared MCP gateway process has exited, so shown calls and failures reflect the last ledger written before exit."
          )
        : null;
    const summaryText = `${COUNT_FORMATTER.format(mcpInventory.servers.length)} configured · ${COUNT_FORMATTER.format(exposedCount)} exposed · ${COUNT_FORMATTER.format(usedCount)} used · ${COUNT_FORMATTER.format(noCallsObservedCount)} no calls observed${staleCount > 0 ? ` · ${COUNT_FORMATTER.format(staleCount)} stale` : ""}`;
    const summary = React.createElement("p", { className: `${MUTED_BODY_CLASS} mb-3` }, summaryText);
    const observedNotice = React.createElement(React.Fragment, null, staleNotice, summary);
    const runtimeFailureMessage =
        mcpInventory.runtimeFailure === null
            ? "Runtime MCP observations are not attached; calls and failures are shown as Not observed."
            : `Runtime MCP observations are unavailable (${mcpInventory.runtimeFailure.code}): ${mcpInventory.runtimeFailure.message} Calls and failures are shown as Not observed.`;
    const unavailableNotice = React.createElement("p", { className: `${CALLOUT_WARNING_CLASS} mb-3`, role: "status" }, runtimeFailureMessage);
    const runtimeNotice = isRuntimeObserved ? observedNotice : unavailableNotice;
    const table = React.createElement(DataTable<UsageMcpServerRow>, tableProperties);
    return React.createElement(
        "div",
        { "data-mcp-inventory-status": isRuntimeObserved ? "observed" : "runtime-unavailable" },
        heading,
        windowNote,
        coverageNote,
        validationIssues,
        runtimeNotice,
        table
    );
}

type UsageChartDatum = Readonly<{
    label: string;
    value: number;
    valueText: string;
    displayLabel?: React.ReactNode;
}>;

type UsageChartPalette = (typeof CHART_PALETTE)[keyof typeof CHART_PALETTE];

function usageBreakdownData<Item extends Readonly<{ count: number }>>(
    rows: readonly Item[] | null | undefined,
    getName: (item: Item) => string,
    hrefForItem?: (item: Item) => string | undefined
): readonly UsageChartDatum[] | null {
    if (rows === null || rows === undefined) return null;
    return rows.map((item) => {
        const label = formatDimension(getName(item));
        const href = hrefForItem?.(item);
        return {
            label,
            ...(href !== undefined && {
                displayLabel: React.createElement(EntityLink, { href }, label)
            }),
            value: item.count,
            valueText: formatCount(item.count)
        };
    });
}

function usageTimeBucketData(rows: readonly Readonly<{ bucket: string; count: number }>[] | null, label: string): readonly UsageChartDatum[] | null {
    if (rows === null) return null;
    return rows.map((item) => ({
        label: item.bucket,
        displayLabel: bucketDisplay(item.bucket, label),
        value: item.count,
        valueText: formatCount(item.count)
    }));
}

function usageBarChartPanel(
    titleText: string,
    data: readonly UsageChartDatum[] | null,
    label: string,
    notObservedMessage: string,
    emptyMessage: string,
    palette: UsageChartPalette
): React.JSX.Element {
    const title = React.createElement("h3", { className: SECTION_HEADING_CLASS }, titleText);
    const chart = React.createElement(BarChart, {
        data,
        label,
        notObservedMessage,
        emptyMessage,
        barClass: palette.bar,
        valueClass: palette.value
    });
    return React.createElement("div", { className: LIST_PANEL_CLASS }, title, chart);
}

function usageRequestSummary(metrics: UsageMetricsData): React.JSX.Element {
    const heading = React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Requests & model usage");
    const requestCard = React.createElement(StatCard, {
        title: "Logical Routed Requests",
        value: formatCount(metrics.logicalRequests),
        subtitle: "autodev.routed_request"
    });
    const tokenCard = React.createElement(StatCard, {
        title: "Input / Output Tokens",
        value: `${formatTokenCount(metrics.totalInputTokens)} / ${formatTokenCount(metrics.totalOutputTokens)}`,
        subtitle: "Physical attempt totals"
    });
    const cacheRateCard = React.createElement(StatCard, {
        title: "Cache-read Rate",
        value: formatCacheRate(metrics.cacheReadRate),
        subtitle: "Cached / Input tokens"
    });
    const costCard = React.createElement(StatCard, {
        title: "Estimated Cost",
        value: formatEstimatedCost(metrics.estimatedCostUsd),
        subtitle: "OpenLIT pricing estimate; not billed cost"
    });
    const cards = React.createElement(StatGrid, { columns: 4 }, requestCard, tokenCard, cacheRateCard, costCard);
    return React.createElement("div", null, heading, cards);
}

function usageAttemptLatencySummary(metrics: UsageMetricsData): React.JSX.Element {
    const heading = React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Attempt latency");
    const latencyCard = React.createElement(StatCard, {
        title: "P95 Latency",
        value: formatLatency(metrics.p95LatencyMs),
        subtitle: "Physical attempt duration"
    });
    const queueCard = React.createElement(StatCard, {
        title: "P95 Provider Queue",
        value: formatLatency(metrics.p95ProviderQueueMs),
        subtitle: "Waiting for the provider, e.g. a free browser tab"
    });
    const providerCard = React.createElement(StatCard, {
        title: "P95 Provider On-site",
        value: formatLatency(metrics.p95ProviderSiteMs),
        subtitle: "On the provider once it took the attempt"
    });
    const cards = React.createElement(StatGrid, { columns: 3 }, latencyCard, queueCard, providerCard);
    return React.createElement("div", null, heading, cards);
}

function selectedProviderForServedModelLinks(selection?: UsageFilterSelection): string | undefined {
    const providers = selection?.values.provider;
    return providers?.length === 1 && providers[0] ? providers[0] : undefined;
}

function usageRequestBreakdownCharts(metrics: UsageMetricsData, selection?: UsageFilterSelection): React.JSX.Element {
    const selectedProvider = selectedProviderForServedModelLinks(selection);
    const servedModelHref = (model: string) => (selectedProvider !== undefined && model.length > 0 ? modelPath(selectedProvider, model) : undefined);
    const requestsByRole = usageBreakdownData(
        metrics.requestsByRole,
        (item) => item.role,
        (item) => (item.role.length > 0 ? agentDetailHref(item.role) : undefined)
    );
    const attemptsByProvider = usageBreakdownData(
        metrics.attemptsByProvider,
        (item) => item.provider,
        (item) => (item.provider.length > 0 ? providerPath(item.provider) : undefined)
    );
    const requestsByModel = usageBreakdownData(metrics.requestsByModel, (item) => item.model);
    const attemptsByModel = usageBreakdownData(
        metrics.attemptsByModel,
        (item) => item.model,
        (item) => servedModelHref(item.model)
    );
    const roleChart = usageBarChartPanel(
        "Requests by Agent Role",
        requestsByRole,
        "Logical routed requests by agent role",
        "Role telemetry not observed.",
        "No logical requests were observed in this time range.",
        CHART_PALETTE.series1
    );
    const providerChart = usageBarChartPanel(
        "Physical Attempts by Provider",
        attemptsByProvider,
        "Physical attempts by provider",
        "Provider attempt telemetry not observed.",
        "No provider attempts were observed in this time range.",
        CHART_PALETTE.series2
    );
    const modelChart = usageBarChartPanel(
        "Requests by Model",
        requestsByModel,
        "Logical routed requests by model",
        "Requested model telemetry not observed.",
        "No logical requests were observed in this time range.",
        CHART_PALETTE.series1
    );
    const servedModelReason = metrics.unobservedSignals.find((candidate) => candidate.signal === "served-model")?.reason ?? null;
    const servedModelChart = usageBarChartPanel(
        "Physical Attempts by Model",
        attemptsByModel,
        "Physical attempts by model",
        servedModelReason === null
            ? "Served model attempt telemetry not observed."
            : `Served model attempt telemetry not observed: ${servedModelReason}`,
        // The panel groups attempts that carry a confirmed served model, so an
        // empty panel says no attempt confirmed one -- not that no attempt
        // ran.
        "No attempt confirmed a served model in this time range.",
        CHART_PALETTE.series2
    );
    return React.createElement("div", { className: gridRowClass(2, "gap-6") }, roleChart, providerChart, modelChart, servedModelChart);
}

function contextCompactionNotices(metrics: UsageMetricsData): React.JSX.Element {
    const unsupportedFilters = metrics.contextCompactionsUnsupportedFilters;
    const filterNotice =
        unsupportedFilters.length === 0
            ? null
            : React.createElement(
                  "p",
                  {
                      className: CALLOUT_WARNING_CLASS,
                      role: "status",
                      "data-context-compaction-scope": NOT_APPLICABLE_STATUS
                  },
                  `Context compaction data is unavailable for the selected ${unsupportedFilters.join(" and ")} filter${unsupportedFilters.length === 1 ? "" : "s"}; this source attributes compactions to logical requests, not those dimensions.`
              );
    const partialNotice = metrics.contextCompactionsBreakdownsPartial
        ? React.createElement(
              "p",
              {
                  className: CALLOUT_WARNING_CLASS,
                  role: "status",
                  "data-context-compaction-breakdowns": "partial"
              },
              "A compaction breakdown reached its 20-row limit; the shown categories may be partial."
          )
        : null;
    const signalNotice = unobservedSignalNotice(metrics, "context-compaction", "Context compaction data");
    return React.createElement(React.Fragment, null, filterNotice, signalNotice, partialNotice);
}

function contextCompactionSummary(metrics: UsageMetricsData): React.JSX.Element {
    const unsupportedFilters = metrics.contextCompactionsUnsupportedFilters;
    const attempts = React.createElement(StatCard, {
        title: "Physical Attempts",
        value: formatCount(metrics.physicalAttempts),
        subtitle: "Provider/model attempt spans"
    });
    const failures = React.createElement(StatCard, {
        title: "Failed Provider Attempts",
        value: formatCount(metrics.failedAttempts),
        subtitle: "GenAI attempt spans with error status"
    });
    const compactions = React.createElement(StatCard, {
        title: "Context Compactions",
        value: formatSignalCount(metrics.contextCompactions, unsupportedFilters),
        subtitle: "Source-confirmed logical requests"
    });
    const rate =
        metrics.contextCompactionRatePercent === null && unsupportedFilters.length > 0
            ? NOT_APPLICABLE_LABEL
            : formatCacheRate(metrics.contextCompactionRatePercent);
    const compactionRate = React.createElement(StatCard, {
        title: "Compactions per Request",
        value: rate,
        subtitle: "Compactions / logical routed requests"
    });
    return React.createElement(StatGrid, { columns: 4 }, attempts, failures, compactions, compactionRate);
}

function contextCompactionCharts(metrics: UsageMetricsData): React.JSX.Element {
    const unsupportedFilters = metrics.contextCompactionsUnsupportedFilters;
    const overTimeData = usageTimeBucketData(metrics.contextCompactionsOverTime, "Context compaction time bucket");
    const overTimeChart = usageBarChartPanel(
        "Context Compactions Over Time",
        overTimeData,
        "Source-confirmed context compactions by time bucket",
        panelUnavailableMessage("Compaction time-series data", unsupportedFilters),
        CONTEXT_COMPACTION_EMPTY_MESSAGE,
        CHART_PALETTE.series3
    );
    const workspaceData = usageBreakdownData(
        metrics.contextCompactionsByWorkspace,
        (item) => item.name,
        (item) => (isWorkspaceId(item.name) ? workspacePath(item.name) : undefined)
    );
    const modelData = usageBreakdownData(metrics.contextCompactionsByModel, (item) => item.name);
    const agentData = usageBreakdownData(
        metrics.contextCompactionsByAgent,
        (item) => item.name,
        (item) => (item.name.length > 0 ? agentDetailHref(item.name) : undefined)
    );
    const providerData = usageBreakdownData(
        metrics.contextCompactionsByProvider,
        (item) => item.name,
        (item) => (item.name.length > 0 ? providerPath(item.name) : undefined)
    );
    const workspaceChart = usageBarChartPanel(
        "Context Compactions by Workspace",
        workspaceData,
        "Source-confirmed context compactions by workspace",
        panelUnavailableMessage("Workspace compaction breakdown", unsupportedFilters),
        CONTEXT_COMPACTION_EMPTY_MESSAGE,
        CHART_PALETTE.series1
    );
    const modelChart = usageBarChartPanel(
        "Context Compactions by Requested Model",
        modelData,
        "Source-confirmed context compactions by requested model",
        panelUnavailableMessage("Requested-model compaction breakdown", unsupportedFilters),
        CONTEXT_COMPACTION_EMPTY_MESSAGE,
        CHART_PALETTE.series2
    );
    const agentChart = usageBarChartPanel(
        "Context Compactions by Agent Role",
        agentData,
        "Source-confirmed context compactions by agent role",
        panelUnavailableMessage("Agent-role compaction breakdown", unsupportedFilters),
        CONTEXT_COMPACTION_EMPTY_MESSAGE,
        CHART_PALETTE.series4
    );
    const providerChart = usageBarChartPanel(
        "Context Compactions by Provider",
        providerData,
        "Source-confirmed context compactions by the provider that served them",
        panelUnavailableMessage("Provider compaction breakdown", unsupportedFilters),
        CONTEXT_COMPACTION_EMPTY_MESSAGE,
        CHART_PALETTE.series5
    );
    const breakdownRow = React.createElement("div", { className: gridRowClass(2, "gap-6") }, workspaceChart, modelChart, agentChart, providerChart);
    const attemptErrorsData = usageBreakdownData(
        metrics.attemptErrorsByProvider,
        (item) => item.provider,
        (item) => (item.provider.length > 0 ? providerPath(item.provider) : undefined)
    );
    const failedAttemptsChart = usageBarChartPanel(
        "Failed attempts by provider",
        attemptErrorsData,
        "Failed provider attempts",
        "Provider failure telemetry not observed.",
        "No failed provider attempts were observed in this time range.",
        CHART_PALETTE.series5
    );
    return React.createElement(React.Fragment, null, overTimeChart, breakdownRow, failedAttemptsChart);
}

function renderReliabilityAndContextMetrics(metrics: UsageMetricsData): React.JSX.Element {
    const heading = React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Reliability & context");
    const notices = contextCompactionNotices(metrics);
    const summary = contextCompactionSummary(metrics);
    const charts = contextCompactionCharts(metrics);
    const content = React.createElement("div", { className: PAGE_SECTION_STACK_CLASS }, notices, summary, charts);
    return React.createElement("div", null, heading, content);
}

function renderSkillActivity(metrics: UsageMetricsData): React.JSX.Element {
    const data = usageBreakdownData(metrics.skillEventsByEvent, (item) => item.event);
    return usageBarChartPanel(
        "Skill activity",
        data,
        "Skill observations by event",
        "Skill telemetry not observed.",
        "No skill observations were reported in this time range.",
        CHART_PALETTE.series4
    );
}

/**
The key one server/tool pair is counted under.

JSON keeps the pair unambiguous when a server name or a tool name contains
the separator a plain concatenation would have used.
*/
function mcpToolPairKey(server: string, tool: string): string {
    return JSON.stringify([server, tool]);
}

/**
One collator for the MCP tool activity order.

`localeCompare` builds an `Intl.Collator` on every call, and this table
sorts once per render; hoisting it keeps the ordering identical and the
allocation out of the comparison.
*/
const MCP_TOOL_ACTIVITY_COLLATOR = new Intl.Collator();

function mcpToolActivityRows(metrics: UsageMetricsData): readonly UsageMcpToolActivityRow[] {
    const calls = metrics.mcpToolCallsByServerAndTool;
    const errors = metrics.mcpToolErrorsByServerAndTool;
    const callsByPair = new Map<string, UsageMcpToolCallCount>();
    const errorsByPair = new Map<string, UsageMcpToolErrorCount>();
    const pairs = new Map<string, { readonly server: string; readonly tool: string }>();
    const callRows = calls ?? [];
    const errorRows = errors ?? [];

    for (const row of callRows) {
        const key = mcpToolPairKey(row.server, row.tool);
        callsByPair.set(key, row);
        pairs.set(key, { server: row.server, tool: row.tool });
    }
    for (const row of errorRows) {
        const key = mcpToolPairKey(row.server, row.tool);
        errorsByPair.set(key, row);
        pairs.set(key, { server: row.server, tool: row.tool });
    }

    return Array.from(pairs, ([key, pair]) => {
        const callRow = callsByPair.get(key);
        const errorRow = errorsByPair.get(key);
        const callCount = calls === null ? null : (callRow?.calls ?? (metrics.mcpToolCallsByServerAndToolPartial ? null : 0));
        const errorCount = errors === null ? null : (errorRow?.errors ?? (metrics.mcpToolErrorsByServerAndToolPartial ? null : 0));
        return {
            ...pair,
            calls: callCount,
            errors: errorCount,
            p95DurationMs: metrics.mcpToolCallsByServerAndToolPartial ? null : (callRow?.p95DurationMs ?? null),
            callsPartial: callCount !== null && metrics.mcpToolCallsByServerAndToolPartial,
            errorsPartial: errorCount !== null && metrics.mcpToolErrorsByServerAndToolPartial
        };
    }).sort((left, right) => {
        const callsDifference = (right.calls ?? -1) - (left.calls ?? -1);
        return (
            callsDifference ||
            MCP_TOOL_ACTIVITY_COLLATOR.compare(left.server, right.server) ||
            MCP_TOOL_ACTIVITY_COLLATOR.compare(left.tool, right.tool)
        );
    });
}

function formatCountWithPartial(value: number | null, isPartial: boolean): string {
    const count = formatCount(value);
    return value === null || !isPartial ? count : `≥ ${count}`;
}

function renderMcpToolBreakdown(metrics: UsageMetricsData): React.JSX.Element {
    const callRows = metrics.mcpToolCallsByServerAndTool;
    const errorRows = metrics.mcpToolErrorsByServerAndTool;
    const rows = mcpToolActivityRows(metrics);
    const callsPartial = metrics.mcpToolCallsByServerAndToolPartial;
    const errorsPartial = metrics.mcpToolErrorsByServerAndToolPartial;
    const isCallsObserved = callRows !== null;
    const isErrorsObserved = errorRows !== null;
    const columns: ColumnDef<DataTableFeatures, UsageMcpToolActivityRow>[] = [
        {
            id: "server",
            header: "Server",
            cell: ({ row: { original } }) =>
                React.createElement(
                    EntityLink,
                    {
                        href: original.server.length > 0 ? mcpDetailHref(original.server) : undefined,
                        className: "font-mono"
                    },
                    original.server
                ),
            meta: { weight: 120 }
        },
        {
            id: "tool",
            header: "Backend tool",
            cell: ({ row: { original } }) =>
                React.createElement(
                    EntityLink,
                    {
                        href: original.server.length > 0 ? mcpToolPath(original.server, original.tool) : undefined,
                        className: "font-mono"
                    },
                    original.tool
                ),
            meta: { weight: 170 }
        },
        {
            id: "calls",
            header: "Calls",
            cell: ({ row: { original } }) => formatCountWithPartial(original.calls, original.callsPartial),
            meta: { align: "tokens", weight: 95 }
        },
        {
            id: "errors",
            header: "Errors",
            cell: ({ row: { original } }) => formatCountWithPartial(original.errors, original.errorsPartial),
            meta: { align: "tokens", weight: 95 }
        },
        {
            id: "p95",
            header: "P95 gateway duration",
            cell: ({ row: { original } }) => formatLatency(original.p95DurationMs),
            meta: { align: "tokens", weight: 135 }
        }
    ];
    const tableProperties: DataTableProperties<UsageMcpToolActivityRow> = {
        data: rows,
        columns,
        keyExtractor: (row) => JSON.stringify([row.server, row.tool]),
        emptyMessage:
            isCallsObserved || isErrorsObserved
                ? callsPartial || errorsPartial
                    ? "No verified server/tool rows are available; the source remains partial."
                    : "No MCP tool calls were observed in this range."
                : "Per-tool telemetry was not observed.",
        label: "MCP calls, errors, and P95 by server and backend tool"
    };
    const callNote = isCallsObserved
        ? callsPartial
            ? "Call counts marked ≥ are lower bounds; per-tool P95 is unobserved until call coverage is complete."
            : "Calls use the exact admitted server/tool pair; P95 is gateway span round-trip duration."
        : "The per-tool call breakdown was not observed.";
    const errorNote = isErrorsObserved
        ? errorsPartial
            ? "Error counts marked ≥ are lower bounds."
            : "Errors are grouped by the same admitted server/tool pair."
        : "The per-tool error breakdown was not observed.";
    return React.createElement(
        "section",
        {
            "data-mcp-tool-breakdown":
                isCallsObserved || isErrorsObserved ? (callsPartial || errorsPartial ? "partial" : "observed") : NOT_OBSERVED_STATUS
        },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Calls by server and backend tool"),
        React.createElement("p", { className: `${MUTED_META_CLASS} mb-3` }, `${callNote} ${errorNote}`),
        React.createElement(DataTable<UsageMcpToolActivityRow>, tableProperties)
    );
}

function renderMcpToolActivity(metrics: UsageMetricsData, mcpInventory: UsageMcpInventory | undefined): React.JSX.Element {
    const heading = React.createElement("h2", { className: SECTION_HEADING_CLASS }, "MCP tool activity");
    const calls = React.createElement(StatCard, {
        title: "MCP Tool Calls",
        value: formatCount(metrics.mcpCalls),
        subtitle: "MCP tool-call round trips"
    });
    const duration = React.createElement(StatCard, {
        title: "P95 Tool-call Duration",
        value: formatLatency(metrics.p95McpDurationMs),
        subtitle: "MCP tool-call round trip"
    });
    const errors = React.createElement(StatCard, {
        title: "MCP Tool Errors",
        value: formatCount(metrics.mcpErrors),
        subtitle: "Errored MCP tool calls"
    });
    const summary = React.createElement(StatGrid, { columns: 3 }, calls, duration, errors);
    const toolBreakdown = renderMcpToolBreakdown(metrics);
    const servers = renderMcpServersPanel(mcpInventory, {
        callsByServer: metrics.mcpCallsByServer,
        partial: metrics.mcpCallsByServerPartial
    });
    return React.createElement(React.Fragment, null, heading, summary, toolBreakdown, servers);
}

function renderHistoricalMetrics(
    metrics: UsageMetricsData,
    mcpInventory: UsageMcpInventory | undefined,
    changeAttribution?: UsageViewProperties["changeAttribution"],
    selection?: UsageFilterSelection
): React.JSX.Element {
    const requestSummary = usageRequestSummary(metrics);
    const latencySummary = usageAttemptLatencySummary(metrics);
    const requestCharts = usageRequestBreakdownCharts(metrics, selection);
    const reliability = renderReliabilityAndContextMetrics(metrics);
    const providerHops = renderProviderHopMetrics(metrics);
    const skillActivity = renderSkillActivity(metrics);
    const mcpActivity = renderMcpToolActivity(metrics, mcpInventory);
    const agentLaunches = renderAgentLaunchMetrics(metrics.agentLaunches);
    const gitChanges = renderGitChangeMetrics(metrics.gitChanges);
    const fileAttribution =
        changeAttribution === undefined
            ? null
            : React.createElement(ChangeAttributionPanel, {
                  report: changeAttribution.report,
                  unavailableMessage: changeAttribution.unavailableMessage,
                  showLineageBreakdown: false,
                  showEvidenceTable: true,
                  pageHrefFor: changeAttribution.pageHrefFor,
                  range: selection?.range ?? "24H",
                  ...(selection?.range === "CUSTOM" && { customRange: selection.customRange })
              });
    return React.createElement(
        React.Fragment,
        null,
        requestSummary,
        latencySummary,
        requestCharts,
        reliability,
        providerHops,
        skillActivity,
        mcpActivity,
        agentLaunches,
        gitChanges,
        fileAttribution
    );
}

/**
OpenLIT time-series buckets are UTC wall-clock labels, not local times.
*/
function timeBucketInstant(bucket: string): string | null {
    if (
        (bucket.length !== 16 && bucket.length !== 19) ||
        (bucket[10] !== " " && bucket[10] !== "T") ||
        bucket[13] !== ":" ||
        (bucket.length === 19 && bucket[16] !== ":")
    ) {
        return null;
    }
    const digitPositions = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15];
    if (bucket.length === 19) digitPositions.push(17, 18);
    if (
        digitPositions.some((index) => {
            const char = bucket[index];
            return char === undefined || char < "0" || char > "9";
        })
    ) {
        return null;
    }
    const wallClock = `${bucket.slice(0, 10)}T${bucket.slice(11, 16)}:${bucket.length === 19 ? bucket.slice(17, 19) : "00"}`;
    const date = new Date(`${wallClock}Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 19) !== wallClock) {
        return null;
    }
    return `${wallClock}Z`;
}

function bucketDisplay(bucket: string, label: string): React.ReactNode | undefined {
    const value = timeBucketInstant(bucket);
    return value === null ? undefined : React.createElement(InstantDisplay, { value, label });
}

function areUsageMetricsObserved(metrics: UsageMetricsData | undefined): boolean {
    if (metrics === undefined) return false;
    const signals: readonly unknown[] = [
        metrics.logicalRequests,
        metrics.totalInputTokens,
        metrics.totalOutputTokens,
        metrics.cacheReadRate,
        metrics.p95LatencyMs,
        metrics.p95ProviderQueueMs,
        metrics.p95ProviderSiteMs,
        metrics.estimatedCostUsd,
        metrics.physicalAttempts,
        metrics.mcpCalls,
        metrics.p95McpDurationMs,
        metrics.mcpErrors,
        metrics.failedAttempts,
        metrics.attemptErrorsByProvider,
        metrics.contextCompactions,
        metrics.contextCompactionRatePercent,
        metrics.contextCompactionsOverTime,
        metrics.contextCompactionsByWorkspace,
        metrics.contextCompactionsByModel,
        metrics.contextCompactionsByAgent,
        metrics.contextCompactionsByProvider,
        metrics.providerHops,
        metrics.providerHopRatePercent,
        metrics.providerHopsOverTime,
        metrics.providerHopsByRoute,
        metrics.providerHopsByProvider,
        metrics.providerHopsByRole,
        metrics.providerHopsByWorkspace,
        metrics.providerHopsByReason,
        metrics.skillEventsByEvent,
        metrics.requestsByRole,
        metrics.requestsByModel,
        metrics.attemptsByProvider,
        metrics.attemptsByModel,
        metrics.mcpToolCallsByServerAndTool,
        metrics.mcpToolErrorsByServerAndTool
    ];
    return metrics.gitChanges.status === "observed" || metrics.agentLaunches.status === "observed" || signals.some((value) => value !== null);
}

type UsageBodyProperties = Omit<
    Pick<
        UsageViewProperties,
        | "activeMcpRuntime"
        | "activeSessions"
        | "executionScope"
        | "executionView"
        | "fleetView"
        | "metrics"
        | "mcpInventory"
        | "sessionView"
        | "traceList"
        | "traceLookup"
    >,
    never
> & {
    readonly selection: UsageFilterSelection;
    readonly isActiveSessions: boolean;
    readonly isDetailScoped: boolean;
};

function renderUsageFilterBar(
    selection: UsageFilterSelection,
    filterOptions: UsageFilterOptions | undefined,
    selectedValues: UsageFilterSelection["values"],
    isActiveSessions: boolean,
    isDetailScoped: boolean,
    executionScope: UsageViewProperties["executionScope"],
    sessionScope: UsageViewProperties["sessionScope"],
    todayUtc: string
): React.JSX.Element {
    const scopeSelect = React.createElement(isActiveSessions ? AutoSubmitSelectField : SelectField, {
        name: "range",
        // Not "Time range": this control now holds a selection that is
        // not a time range, and a label that promises only a window
        // would misdescribe one of its own options.
        label: "Usage scope:",
        defaultValue: selection.range,
        options: [
            { value: "ACTIVE_SESSIONS", label: "Active sessions" },
            { value: "24H", label: "Last 24 hours" },
            { value: "7D", label: "Last 7 days" },
            { value: "1M", label: "Last 30 days" },
            { value: "3M", label: "Last 90 days" },
            { value: "CUSTOM", label: "Custom range" }
        ]
    });
    const rangeField = React.createElement("div", { className: FIELD_GROUP_CLASS }, scopeSelect);
    const rangeAndMeta = React.createElement(
        "div",
        { className: "flex min-w-0 flex-wrap gap-3 items-center" },
        rangeField,
        renderScopeMeta(selection, isActiveSessions, todayUtc)
    );
    const searchInput = React.createElement(TextField, {
        id: "usage-session-id",
        name: "sessionId",
        label: "Search by ID:",
        hideLabel: true,
        defaultValue: executionScope?.id ?? sessionScope?.rawSessionId ?? "",
        placeholder: "Session, thread, task or goal ID",
        maxLength: 128,
        className: "min-w-48 basis-56",
        testId: "usage-session-id"
    });
    const clearHref = isDetailScoped ? usageHref(selection) : undefined;
    const clearSessionLink =
        clearHref === undefined
            ? null
            : React.createElement(
                  NavigationLink,
                  {
                      href: clearHref,
                      className: ACTION_LINK_CLASS,
                      dataAttributes: { "data-usage-clear-session": "true" }
                  },
                  executionScope ? "Clear search" : "Clear session"
              );
    const additionalFilters = isDetailScoped ? null : renderFilterControls(isActiveSessions, filterOptions, selectedValues);

    return React.createElement(
        FilterBar,
        {
            label: "Usage filters",
            action: "/usage",
            submitTestId: "usage-apply",
            submitMode: isActiveSessions ? "on-change" : "explicit"
        },
        rangeAndMeta,
        React.createElement("input", { type: "hidden", name: "lookup", value: "1" }),
        searchInput,
        clearSessionLink,
        additionalFilters
    );
}

function renderSessionFleetFilterNotice(selection: UsageFilterSelection, isSessionScoped: boolean): React.ReactNode {
    if (!isSessionScoped) return null;
    const leftoverFilters = Object.entries(selection.values).filter(([, values]) => (values ?? []).length > 0);
    if (leftoverFilters.length === 0) return null;

    const filterNames = leftoverFilters.map(([name]) => name).join(", ");
    return React.createElement(
        "p",
        { className: CALLOUT_WARNING_CLASS, role: "status" },
        `This page is scoped to one session, so the fleet filters (${filterNames}) are not applied. Clear the session to use them.`
    );
}

function renderUsageBody({
    isActiveSessions,
    isDetailScoped,
    activeSessions,
    activeMcpRuntime,
    executionScope,
    executionView,
    fleetView,
    mcpInventory,
    changeAttribution,
    metrics,
    selection,
    sessionView,
    traceList,
    traceLookup
}: UsageBodyProperties & { readonly changeAttribution?: UsageViewProperties["changeAttribution"] }): React.ReactNode {
    if (isDetailScoped) return executionScope ? executionView : sessionView;

    const traceDetail = !isActiveSessions && traceLookup ? renderTraceLookup(traceLookup, selection) : null;
    const activeSessionView = isActiveSessions ? renderActiveSessionsScope(activeSessions, activeMcpRuntime) : null;
    const history =
        isActiveSessions || metrics === undefined
            ? null
            : React.createElement(
                  React.Fragment,
                  null,
                  renderHistoricalMetrics(metrics, mcpInventory, changeAttribution, selection),
                  renderRecentAttempts(traceList, selection)
              );

    return React.createElement(React.Fragment, null, fleetView, traceDetail, activeSessionView, history);
}

export function UsageView({
    metrics,
    filterOptions,
    traceList,
    traceLookup,
    selection = DEFAULT_SELECTION,
    activeSessions,
    activeMcpRuntime = null,
    sessionScope,
    sessionView,
    executionScope,
    executionView,
    fleetView,
    mcpInventory,
    changeAttribution,
    freshness
}: UsageViewProperties): React.JSX.Element {
    const selectedValues = selection.values;
    const todayUtc = new Date().toISOString().slice(0, 10);
    // The live scope has no interval, so the custom bounds do not describe
    // anything here. Rendering them would offer an operator a control that cannot
    // affect the reading in front of them.
    const isActiveSessions = selection.range === "ACTIVE_SESSIONS";
    const isObserved = areUsageMetricsObserved(metrics);
    // A session scope replaces the fleet body entirely: the page is about one
    // session, and the fleet-wide metrics would be a different question answered
    // beside it.
    const isSessionScoped = sessionScope !== undefined;
    const isDetailScoped = isSessionScoped || executionScope !== undefined;

    const filterBar = renderUsageFilterBar(
        selection,
        filterOptions,
        selectedValues,
        isActiveSessions,
        isDetailScoped,
        executionScope,
        sessionScope,
        todayUtc
    );
    const sessionFilterNotice = renderSessionFleetFilterNotice(selection, isSessionScoped);
    const freshnessControls = isDetailScoped || freshness === undefined ? null : React.createElement(UsageFreshnessControls, freshness);
    const usageBody = renderUsageBody({
        isActiveSessions,
        isDetailScoped,
        activeSessions,
        activeMcpRuntime,
        executionScope,
        executionView,
        fleetView,
        mcpInventory,
        changeAttribution,
        metrics,
        selection,
        sessionView,
        traceList,
        traceLookup
    });

    return React.createElement(
        PageBody,
        {
            feature: "usage",
            attributes: {
                "data-usage-observed": isObserved ? "true" : "false",
                "data-usage-session-scoped": isSessionScoped ? "true" : "false",
                ...(executionScope && { "data-usage-execution-scoped": executionScope.kind })
            }
        },
        filterBar,
        sessionFilterNotice,
        freshnessControls,
        usageBody
    );
}
