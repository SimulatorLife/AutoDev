import {
    type ControlApiQualificationResponse,
    QUALIFICATION_AREAS,
    QUALIFICATION_STATUSES,
    type UsageMetricsData
} from "@simulatorlife/autodev-core";
import React from "react";

import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PAGE_SECTION_STACK_CLASS } from "../../components/layout/PageBody.ts";
import { DETAIL_PANEL_CLASS, NESTED_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { SessionIdentityLink } from "../../components/navigation/SessionIdentityLink.ts";
import { NOT_OBSERVED_LABEL, presentValue } from "../../components/status/StatusBadge.ts";
import { DataTable } from "../../components/tables/DataTable.ts";
import { liveSessionColumns, redactedSessionLabel, type UsageActiveSessionIdentity } from "../../components/tables/live-session-columns.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { MONO_META_CLASS, MUTED_META_CLASS, NUMERIC_VALUE_CLASS } from "../../components/ui/text-classes.ts";
import type { OverviewData, OverviewFailures, OverviewLiveActivity, OverviewProviderVerdicts, OverviewRead } from "./overview-types.ts";

const h = React.createElement;

const FACT_GRID_CLASS = "grid list-none grid-cols-1 gap-3 p-0 m-0 sm:grid-cols-3 xl:grid-cols-6";
const WARNING_CLASS = "text-sm text-warning";

/**
An observed count, or the unobserved label: never a defaulted zero.
*/
function count(value: number | null | undefined): string {
    return value === null || value === undefined ? NOT_OBSERVED_LABEL : value.toLocaleString("en-US");
}

function fact(label: string, value: string, note?: string): React.JSX.Element {
    return h(
        "div",
        { key: label, className: `${NESTED_PANEL_CLASS} min-w-0` },
        h("dt", { className: MUTED_META_CLASS }, label),
        // A fact grid is a value slot, so an unobserved fact is the shared
        // placeholder rather than the word repeated across the grid.
        h("dd", { className: "m-0 mt-1 text-lg font-semibold tabular-nums text-fg" }, presentValue(value)),
        note === undefined ? null : h("p", { className: `${MUTED_META_CLASS} mt-1 break-words` }, note)
    );
}

function facts(items: readonly React.JSX.Element[]): React.JSX.Element {
    return h("dl", { className: FACT_GRID_CLASS }, items);
}

/**
Why a source has nothing to show; distinct from an observed zero.
*/
function sourceNotice(read: Exclude<OverviewRead<unknown>, { readonly status: "ok" }>): React.JSX.Element {
    return h(
        "p",
        {
            className: WARNING_CLASS,
            "data-overview-source-status": read.status
        },
        read.status === "not-configured" ? "Not configured: " : "Unavailable: ",
        read.message,
        " ",
        h("span", { className: MONO_META_CLASS }, read.code),
        "."
    );
}

function section(id: string, title: string, body: React.ReactNode): React.JSX.Element {
    return h(
        "section",
        {
            key: id,
            "aria-labelledby": `overview-signal-${id}`,
            "data-overview-signal": id,
            className: `${DETAIL_PANEL_CLASS} flex flex-col gap-3`
        },
        h(
            "h2",
            {
                id: `overview-signal-${id}`,
                className: `${SECTION_HEADING_CLASS} mb-0`
            },
            title
        ),
        body
    );
}

function liveActivityBody(data: OverviewLiveActivity): React.JSX.Element {
    const { activeSessions, liveAgents } = data;
    const identities = activeSessions.sessionIdentities;
    const unattributed = activeSessions.unattributedLiveActivityCount;
    const sessionCount = activeSessions.identifiedSessionCount;
    const sessionCountLabel = count(sessionCount);
    const identityCountLabel = count(identities?.length);
    const runningAgentCountLabel = count(liveAgents?.count);
    const subagentThreadCountLabel = count(activeSessions.activeSubagentThreads);
    const inFlightRequestCountLabel = count(activeSessions.inFlightRequests);
    const isIncomplete = unattributed !== null && unattributed > 0;
    return h(
        React.Fragment,
        null,
        facts([
            fact("Sessions", sessionCount === null ? NOT_OBSERVED_LABEL : isIncomplete ? `${sessionCountLabel}+` : sessionCountLabel),
            fact("Running agents", runningAgentCountLabel),
            fact("Subagent threads", subagentThreadCountLabel),
            fact("In-flight requests", inFlightRequestCountLabel)
        ]),
        activeSessions.lifecycle === "draining" ? h("p", { className: WARNING_CLASS }, "Runtime draining") : null,
        isIncomplete ? h("p", { className: WARNING_CLASS }, "Some activity has no session ID.") : null,
        activeSessions.sessionIdentitiesPartial
            ? h("p", { className: WARNING_CLASS }, `Showing ${identityCountLabel} of ${sessionCountLabel} sessions.`)
            : null,
        identities === null
            ? h("p", { className: MUTED_META_CLASS }, "Session list unavailable.")
            : identities.length === 0
              ? h("p", { className: MUTED_META_CLASS }, isIncomplete ? "No session IDs observed." : "No active sessions.")
              : h(DataTable<UsageActiveSessionIdentity>, {
                    data: identities,
                    columns: liveSessionColumns(),
                    keyExtractor: (session) => session.sessionId,
                    emptyMessage: "No active sessions.",
                    label: "Active sessions"
                })
    );
}

function providersBody(data: OverviewProviderVerdicts): React.JSX.Element {
    const total = count(data.total);
    const ready = count(data.ready);
    const quotaExhausted = count(data.quotaExhausted);
    const notObserved = count(data.notObserved);
    const unavailable = count(data.unavailable);
    const needsAttention = count(data.needsAttention);
    return h(
        React.Fragment,
        null,
        facts([
            fact("Providers", total),
            fact("Ready", ready),
            fact("Quota exhausted", quotaExhausted, data.quotaEvidence === "partial" ? "Partial data" : undefined),
            fact("Not observed", notObserved),
            fact("Unavailable", unavailable),
            fact("Needs attention", needsAttention)
        ])
    );
}

function failuresBody(data: OverviewFailures): React.JSX.Element {
    const scannedSessions = count(data.scannedSessions);
    const failingSessionCount = count(data.failingSessionCount);
    const toolFailures = count(data.toolFailures);
    const routerFailures = count(data.routerFailures);
    return h(
        React.Fragment,
        null,
        facts([
            fact("Sessions scanned", scannedSessions),
            fact("Sessions with failures", failingSessionCount),
            fact("Tool failures", toolFailures),
            fact("Router failures", routerFailures)
        ]),
        data.failingSessions.length === 0
            ? h("p", { className: MUTED_META_CLASS }, "No failures in the scanned sessions.")
            : h(
                  "ul",
                  {
                      role: "list",
                      className: "m-0 flex list-none flex-col gap-1 p-0",
                      "aria-label": "Recent failing sessions"
                  },
                  data.failingSessions.map((row) =>
                      h(
                          "li",
                          { key: row.id, className: "flex flex-wrap gap-x-3 text-sm" },
                          h(SessionIdentityLink, { sessionId: row.id, label: redactedSessionLabel(row.id) }),
                          h("span", { className: NUMERIC_VALUE_CLASS }, `${row.toolFailures} tool, ${row.routerFailures} router`),
                          h(InstantDisplay, { value: row.lastWrite, label: "Last written" })
                      )
                  )
              )
    );
}

function telemetryBody(metrics: UsageMetricsData): React.JSX.Element {
    const logicalRequests = count(metrics.logicalRequests);
    const physicalAttempts = count(metrics.physicalAttempts);
    const failedAttempts = count(metrics.failedAttempts);
    const mcpErrors = count(metrics.mcpErrors);
    const p95Latency = metrics.p95LatencyMs === null ? NOT_OBSERVED_LABEL : `${Math.round(metrics.p95LatencyMs).toLocaleString("en-US")} ms`;
    const estimatedCost = metrics.estimatedCostUsd === null ? NOT_OBSERVED_LABEL : `$${metrics.estimatedCostUsd.toFixed(2)}`;
    return h(
        React.Fragment,
        null,
        facts([
            fact("Logical requests", logicalRequests),
            fact("Provider attempts", physicalAttempts),
            fact("Failed attempts", failedAttempts),
            fact("MCP errors", mcpErrors),
            fact("P95 latency", p95Latency),
            fact("Estimated cost", estimatedCost)
        ])
    );
}

function qualificationBody(data: ControlApiQualificationResponse): React.JSX.Element {
    const { run, generation, stale } = data;
    if (run === null) {
        return h("p", { className: MUTED_META_CLASS }, "No qualification run recorded. Run ", h("code", null, "pnpm autodev qualify"), ".");
    }
    const isCurrent = !stale && generation !== null && generation === run.generation;
    const omittedAreas = QUALIFICATION_AREAS.filter((area) => !run.areas.includes(area));
    const omittedAreaLabels = omittedAreas.join(", ");
    const completed =
        run.completedAt === null
            ? " · Incomplete run"
            : h(React.Fragment, null, " · Completed ", h(InstantDisplay, { value: run.completedAt, label: "Completed" }));
    return h(
        React.Fragment,
        null,
        h(
            "p",
            { className: isCurrent ? MUTED_META_CLASS : WARNING_CLASS, "data-qualification-current": isCurrent },
            isCurrent ? "Current installed generation" : "Historical evidence — current installation is not qualified by this report."
        ),
        h("dl", { className: FACT_GRID_CLASS }, [
            fact("Recorded verdict", run.status),
            fact("Run", run.runId),
            fact("Recorded generation", run.generation),
            fact("Installed generation", generation ?? NOT_OBSERVED_LABEL)
        ]),
        h("p", { className: MUTED_META_CLASS }, "Started ", h(InstantDisplay, { value: run.startedAt, label: "Started" }), completed),
        omittedAreas.length > 0 ? h("p", { className: WARNING_CLASS }, "Partial qualification. Areas not selected: ", omittedAreaLabels, ".") : null,
        facts(QUALIFICATION_STATUSES.map((status) => fact(status, count(run.counts[status])))),
        h(
            "ul",
            { role: "list", className: "m-0 flex list-none flex-col gap-2 p-0", "aria-label": "Qualification checks" },
            run.checks.map((check) =>
                h(
                    "li",
                    { key: check.id, className: `${NESTED_PANEL_CLASS} min-w-0 break-words`, "data-qualification-status": check.status },
                    h(
                        "div",
                        { className: "flex flex-wrap gap-x-3 gap-y-1 text-sm" },
                        h("strong", null, check.title),
                        h("span", { className: MUTED_META_CLASS }, check.area),
                        h("span", { className: NUMERIC_VALUE_CLASS }, check.status),
                        h(InstantDisplay, { value: check.observedAt, label: "Observed" })
                    ),
                    check.detail === undefined ? null : h("p", { className: MUTED_META_CLASS }, check.detail),
                    check.remediation === undefined ? null : h("p", { className: MUTED_META_CLASS }, "Remediation: ", check.remediation)
                )
            )
        )
    );
}

function sourceBody<T>(value: OverviewRead<T>, body: (data: T) => React.JSX.Element): React.JSX.Element {
    return value.status === "ok" ? body(value.data) : sourceNotice(value);
}

/**
The Overview's live signals: one section per authoritative source.
*/
export function OverviewSignals({ data }: { readonly data: OverviewData }): React.JSX.Element {
    return h(
        "div",
        { className: PAGE_SECTION_STACK_CLASS, "data-overview-signals": "" },
        section("live", "Active sessions", sourceBody(data.liveActivity, liveActivityBody)),
        section("providers", "Providers", sourceBody(data.providers, providersBody)),
        section("failures", "Recent failures", sourceBody(data.failures, failuresBody)),
        section("telemetry", "Telemetry, last 24 hours", sourceBody(data.telemetry, telemetryBody)),
        section("qualification", "Installed system qualification", sourceBody(data.qualification, qualificationBody))
    );
}
