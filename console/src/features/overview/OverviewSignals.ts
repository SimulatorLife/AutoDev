import {
    type ControlApiQualificationResponse,
    QUALIFICATION_AREAS,
    qualificationCounts,
    type QualificationEvidence,
    type QualificationStatus,
    qualificationVerdict,
    type UsageMetricsData
} from "@simulatorlife/autodev-core";
import React from "react";

import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PAGE_SECTION_STACK_CLASS } from "../../components/layout/PageBody.ts";
import { DETAIL_PANEL_CLASS, NESTED_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { SessionIdentityLink } from "../../components/navigation/EntityLink.ts";
import { NOT_OBSERVED_LABEL, presentValue, StatusBadge, type StatusBadgeVariant } from "../../components/status/StatusBadge.ts";
import { redactedSessionLabel } from "../../components/tables/live-session-columns.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { formatCostUsd, formatLatencyMs } from "../../components/ui/metrics.ts";
import { MONO_META_CLASS, MUTED_META_CLASS, NUMERIC_VALUE_CLASS } from "../../components/ui/text-classes.ts";
import { LiveActivitySignals } from "./LiveActivitySignals.ts";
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

/**
The live-activity panel is rendered in the browser: the counts it shows and
the session list it lists are the Runtime's live state, and they move while
the operator watches them.
*/
function liveActivityBody(data: OverviewLiveActivity): React.JSX.Element {
    return h(LiveActivitySignals, {
        initialActiveSessions: data.activeSessions,
        initialLiveAgents: data.liveAgents
    });
}

function providersBody(data: OverviewProviderVerdicts): React.JSX.Element {
    const total = count(data.total);
    const ready = count(data.ready);
    const quotaExhausted = count(data.quotaExhausted);
    const quotaReportedExhausted = count(data.quotaReportedExhausted);
    const notObserved = count(data.notObserved);
    const unavailable = count(data.unavailable);
    const needsAttention = count(data.needsAttention);
    return h(
        React.Fragment,
        null,
        facts([
            fact("Providers", total),
            fact("Ready", ready),
            fact("Quota blocked", quotaExhausted),
            fact("Quota reports exhausted", quotaReportedExhausted, data.quotaEvidence === "partial" ? "Partial data" : undefined),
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
    const coverage = (observed: number): string => `${count(observed)}/${scannedSessions} covered`;
    const failureCoverage = coverage(data.failureSessionsObserved);
    const toolCoverage = coverage(data.toolFailureSessionsObserved);
    const routerCoverage = coverage(data.routerFailureSessionsObserved);
    return h(
        React.Fragment,
        null,
        facts([
            fact("Sessions scanned", scannedSessions),
            fact("Sessions with observed failures", failingSessionCount, failureCoverage),
            fact("Tool failures", toolFailures, toolCoverage),
            fact("Router failures", routerFailures, routerCoverage)
        ]),
        data.failingSessions.length === 0
            ? h(
                  "p",
                  { className: MUTED_META_CLASS },
                  data.failureSessionsObserved === 0
                      ? "Failure evidence is not observed for these sessions."
                      : "No failures observed in the covered sessions."
              )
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
                          h("span", { className: NUMERIC_VALUE_CLASS }, `${count(row.toolFailures)} tool, ${count(row.routerFailures)} router`),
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
    // The cost and the latency are rendered by the shared metric owner, so
    // a sub-cent cost keeps its digits here as it does on Usage, and a
    // latency reads the same on both surfaces.
    const p95Latency = formatLatencyMs(metrics.p95LatencyMs);
    const estimatedCost = formatCostUsd(metrics.estimatedCostUsd);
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

/**
The verdicts in the order they are read, exceptions first, each with the
shared badge it is shown with. The order is the source's own precedence.
*/
const VERDICTS: Readonly<Record<QualificationStatus, { readonly badge: StatusBadgeVariant; readonly label: string }>> = {
    failed: { badge: "error", label: "Failed" },
    blocked: { badge: "unavailable", label: "Blocked" },
    untested: { badge: "pending", label: "Untested" },
    unsupported: { badge: "not-observed", label: "Unsupported" },
    passed: { badge: "valid", label: "Passed" }
};
const VERDICT_ORDER = Object.keys(VERDICTS) as QualificationStatus[];

function verdictBadge(status: QualificationStatus): React.JSX.Element {
    const { badge, label } = VERDICTS[status];
    return h(StatusBadge, { status: badge, label });
}

function qualificationCheckItem(check: QualificationEvidence): React.JSX.Element {
    const heading = h(
        "div",
        { className: "flex flex-wrap items-center gap-x-3 gap-y-1 text-sm" },
        h("strong", null, check.title),
        h("span", { className: MUTED_META_CLASS }, check.area),
        verdictBadge(check.status),
        h(InstantDisplay, { value: check.observedAt, label: "Observed" })
    );
    return h(
        "li",
        { key: check.id, className: `${NESTED_PANEL_CLASS} min-w-0 break-words`, "data-qualification-status": check.status },
        heading,
        check.detail === undefined ? null : h("p", { className: MUTED_META_CLASS }, check.detail),
        check.remediation === undefined ? null : h("p", { className: MUTED_META_CLASS }, "Remediation: ", check.remediation)
    );
}

function qualificationCheckList(label: string, checks: readonly QualificationEvidence[]): React.JSX.Element | null {
    if (checks.length === 0) return null;
    return h("ul", { role: "list", className: "m-0 flex list-none flex-col gap-2 p-0", "aria-label": label }, checks.map(qualificationCheckItem));
}

/**
What an operator opens to audit the run: its exact identity and the checks
that passed. The native disclosure works from the keyboard without a script.
*/
function qualificationRunRecord(
    run: NonNullable<ControlApiQualificationResponse["run"]>,
    generation: string | null,
    passed: readonly QualificationEvidence[]
): React.JSX.Element {
    const completed =
        run.completedAt === null ? null : h(React.Fragment, null, " · Completed ", h(InstantDisplay, { value: run.completedAt, label: "Completed" }));
    const started = h(InstantDisplay, { value: run.startedAt, label: "Started" });
    const identity = [
        fact("Run", run.runId),
        fact("Recorded generation", run.generation),
        fact("Installed generation", generation ?? NOT_OBSERVED_LABEL)
    ];
    return h(
        "details",
        { className: "rounded border border-border px-3 py-2", "data-qualification-details": "true" },
        h("summary", { className: "min-h-6 cursor-pointer text-sm font-medium" }, `Run record and passed checks (${count(passed.length)})`),
        h(
            "div",
            { className: "mt-3 flex flex-col gap-3" },
            h("dl", { className: FACT_GRID_CLASS }, identity),
            h("p", { className: MUTED_META_CLASS }, "Started ", started, completed),
            qualificationCheckList("Passed qualification checks", passed)
        )
    );
}

/**
The installed system's qualification, exception first: whether the report is
about this installation, what its checks support, how many carry each verdict
and every check that did not pass. The passed checks wait behind a disclosure.
*/
function qualificationBody(data: ControlApiQualificationResponse): React.JSX.Element {
    const { run, generation, stale } = data;
    if (run === null) {
        return h("p", { className: MUTED_META_CLASS }, "No qualification run recorded. Run ", h("code", null, "pnpm autodev qualify"), ".");
    }
    const isCurrent = !stale && generation !== null && generation === run.generation;
    const omittedAreas = QUALIFICATION_AREAS.filter((area) => !run.areas.includes(area));
    const statuses = run.checks.map((check) => check.status);
    const counts = qualificationCounts(statuses);
    const verdict = qualificationVerdict(statuses);
    const exceptions = run.checks
        .filter((check) => check.status !== "passed")
        .toSorted((left, right) => VERDICT_ORDER.indexOf(left.status) - VERDICT_ORDER.indexOf(right.status));
    const passed = run.checks.filter((check) => check.status === "passed");
    const disagreement = `The recorded report says ${VERDICTS[run.status].label}, but its checks do not support that.`;
    return h(
        React.Fragment,
        null,
        h(
            "p",
            { className: isCurrent ? MUTED_META_CLASS : WARNING_CLASS, "data-qualification-current": isCurrent },
            isCurrent ? "Current installed generation" : "Historical evidence — current installation is not qualified by this report."
        ),
        h("p", { className: "flex flex-wrap items-center gap-2 text-sm", "data-qualification-verdict": verdict }, "Verdict", verdictBadge(verdict)),
        run.completedAt === null ? h("p", { className: WARNING_CLASS }, "Incomplete run.") : null,
        omittedAreas.length > 0
            ? h("p", { className: WARNING_CLASS }, "Partial qualification. Areas not selected: ", omittedAreas.join(", "), ".")
            : null,
        verdict === run.status ? null : h("p", { className: WARNING_CLASS }, disagreement),
        facts(VERDICT_ORDER.map((status) => fact(VERDICTS[status].label, count(counts[status])))),
        qualificationCheckList("Qualification checks that did not pass", exceptions),
        qualificationRunRecord(run, generation, passed)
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
