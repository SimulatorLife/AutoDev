/**
The session-scoped Usage view.

A session id in the top filter bar scopes the whole `/usage` page to one
session: its rollouts, its router requests, its failures and its spans. The
five tabs are the same report read five ways, and every one of them is
server-rendered from the Control API's diagnostics routes -- there is no
browser-side telemetry request and no second copy of the diagnostics logic.

The page is a server component on purpose. The previous session lookup was a
client island that posted to a browser proxy route and could only ever show
a fixed 200-span sample of one metric source; a session's evidence lives in
the rollouts, the router logs and the span store together, and it has to be
read server-side to be read at all.
*/

import {
    type AcpPinRecord,
    compareStrings,
    type DelegatedTaskEvidence,
    formatClientSurface,
    type NativeObservedTurn,
    type SessionDelegatedTaskEvidence,
    type SessionDiagnosticsReport,
    type SessionLinkedGoalEvidence,
    type SessionPeerRequestEvidence,
    type SessionRouterEventRow,
    type SessionRouterSummary,
    type SessionThreadItem,
    type SessionThreadPromptOverhead,
    type SessionThreadTrace,
    TOOL_FAILURE_CATEGORIES,
    type ToolFailureCategory,
    type UsageCustomRange,
    type UsageSessionEvidence,
    type UsageSessionSpanSummary
} from "@simulatorlife/autodev-core";
import { type ColumnDef } from "@tanstack/react-table";
import React from "react";

import { StatCard } from "../../components/cards/StatCard.ts";
import { BarChart, type BarChartDatum, CHART_PALETTE } from "../../components/charts/BarChart.ts";
import { CALLOUT_ERROR_CLASS, CALLOUT_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PAGE_SECTION_STACK_CLASS } from "../../components/layout/PageBody.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { Pagination } from "../../components/navigation/Pagination.ts";
import { DetailGrid, DetailValue, StatGrid } from "../../components/panels/DetailGrid.ts";
import { NOT_OBSERVED_LABEL } from "../../components/status/StatusBadge.ts";
import { Tag } from "../../components/status/Tag.ts";
import { DataTable, type DataTableFeatures, type DataTableProperties } from "../../components/tables/DataTable.ts";
import { TabNav } from "../../components/tabs/Tabs.ts";
import { formatDurationMs } from "../../components/ui/duration.ts";
import { InlineDisplayToggle } from "../../components/ui/InlineDisplayToggle.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { measureRepresentations, type MeasureUnit } from "../../components/ui/measure.ts";
import { ACTION_LINK_CLASS, MUTED_BODY_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { type UsageDetailScope, usageScopeHref } from "../../lib/routes.ts";
import { ChangeAttributionPanel } from "./ChangeAttributionPanel.ts";

/**
The tabs the session-scoped page offers.
*/
const SESSION_TABS = [
    { id: "overview", label: "Overview" },
    { id: "changes", label: "Changes" },
    { id: "threads", label: "Threads & Turns" },
    { id: "failures", label: "Failures & Hooks" },
    { id: "requests", label: "Router Requests" },
    { id: "spans", label: "OTel Spans" }
] as const;

/**
A panel's own stack: the blocks inside one panel, at the tighter rhythm.

The page's top-level sections use the shared section stack; the content
inside a panel is a tighter column, so it gets its own name rather than
repeating the same class string.
*/
const PANEL_CONTENT_STACK_CLASS = "flex flex-col gap-3";

/**
The column header every time-carrying table uses.
*/
const TIME_UTC_HEADER = "Time";

/**
The session-scoped page's own state.
*/
export interface SessionDiagnosticsViewState {
    /**
  What the page answers for: one session, or one delegated task.
  */
    readonly scope: UsageDetailScope;
    readonly sessionId: string;
    readonly range: string;
    readonly customRange?: UsageCustomRange;
    readonly tab: string;
    readonly spanOffset: number;
    readonly spanLimit: 50 | 100 | 200;
    readonly spanSort: "desc" | "asc";
    readonly eventsOffset: number;
    readonly eventsLimit: 50 | 100;
    readonly itemsOffset: number;
    readonly itemsLimit: 50 | 100;
    readonly changesOffset?: number;
    readonly threadId: string | undefined;
    readonly failureCategory: ToolFailureCategory | undefined;
}
/**
A read that did not produce evidence, and why.
*/
export interface SessionDiagnosticsFailure {
    readonly code: string;
    readonly message: string;
}

export interface SessionChildUsageEntry {
    readonly sessionId: string;
    readonly role: string | null;
    readonly provider: string | null;
    readonly model: string | null;
    readonly available: boolean;
    readonly partial: boolean;
    readonly spanCount: number | null;
    readonly modelRequests: number | null;
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly cacheReadInputTokens: number | null;
    readonly estimatedCostUsd: number | null;
}

export interface SessionChildUsageSummary {
    readonly totalChildren: number;
    readonly observedChildren: number;
    readonly unavailableChildren: number;
    readonly partial: boolean;
    readonly modelRequests: number | null;
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly cacheReadInputTokens: number | null;
    readonly estimatedCostUsd: number | null;
    readonly children: readonly SessionChildUsageEntry[];
}

export interface SessionDiagnosticsViewProperties {
    readonly state: SessionDiagnosticsViewState;
    readonly report: SessionDiagnosticsReport | null;
    readonly diagnosticsFailure: SessionDiagnosticsFailure | null;
    readonly spans: UsageSessionEvidence | null;
    readonly spansFailure: SessionDiagnosticsFailure | null;
    readonly childUsage?: SessionChildUsageSummary | null;
    readonly spanHrefFor: (offset: number) => string;
    /**
  The delegated task's own record, when the page answers for a task.
  */
    readonly task?: DelegatedTaskEvidence | null;
}

const COUNT_FORMATTER = new Intl.NumberFormat("en-US", {
    maximumFractionDigits: 0
});
const TOKEN_FORMATTER = new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 1
});
const COST_FORMATTER = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 4
});
const NO_FAILURES_MESSAGE = "No tool call failed in this session's observed rollouts.";
const NO_EVENTS_MESSAGE = "No router event was observed for this session in the router logs.";
const NO_ITEMS_MESSAGE = "No rollout item was observed for this session.";
const NO_SPANS_MESSAGE = "No span was observed for this session in the telemetry store.";

function count(value: number | null): string {
    return value === null ? NOT_OBSERVED_LABEL : COUNT_FORMATTER.format(value);
}

/**
The units the initial developer prompt can be read in.
*/
function promptSizeUnits(prompt: SessionThreadPromptOverhead | undefined): ReturnType<typeof measureRepresentations> {
    const units: MeasureUnit[] = [
        {
            id: "bytes",
            value: prompt?.initialDeveloperBytes ?? null
        },
        {
            id: "characters",
            value: prompt?.initialDeveloperChars ?? null
        },
        {
            id: "tokens",
            value: prompt?.initialDeveloperTokens ?? null
        }
    ];
    return measureRepresentations(units);
}

/**
One skill a thread read, with its read count when the engine supplies it.
*/
interface ThreadSkillRead {
    readonly skill: string;
    readonly reads: number | null;
}

function threadSkillReads(thread: SessionThreadTrace): ThreadSkillRead[] {
    const prompt = thread.efficiency?.prompt;
    return (prompt?.skillsRead ?? []).map((skill) => ({
        skill,
        reads: prompt?.skillReadCounts[skill] ?? null
    }));
}

/**
"skill", or "skill ×N" when the count was observed.
*/
function skillReadLabel(read: ThreadSkillRead): string {
    return read.reads === null ? read.skill : read.skill + " ×" + read.reads;
}

const SKILL_NAME_COLLATOR = new Intl.Collator("en-US");

/**
One skill read in the session and the threads that read it.
*/
interface SessionSkillUsage {
    readonly skill: string;
    readonly threads: readonly SessionThreadTrace[];
    readonly reads: number | null;
}

function sessionSkillUsage(report: SessionDiagnosticsReport): SessionSkillUsage[] {
    const bySkill = new Map<string, { threads: SessionThreadTrace[]; reads: number | null }>();
    for (const thread of report.threads) {
        for (const read of threadSkillReads(thread)) {
            const entry = bySkill.get(read.skill) ?? { threads: [], reads: null };
            entry.threads.push(thread);
            if (read.reads !== null) entry.reads = (entry.reads ?? 0) + read.reads;
            bySkill.set(read.skill, entry);
        }
    }
    return Array.from(bySkill, ([skill, entry]) => ({
        skill,
        ...entry
    })).sort((a, b) => b.threads.length - a.threads.length || SKILL_NAME_COLLATOR.compare(a.skill, b.skill));
}

function skillUsageColumns(state: SessionDiagnosticsViewState): readonly ColumnDef<DataTableFeatures, SessionSkillUsage, unknown>[] {
    return [
        {
            id: "skill",
            header: "Skill",
            cell: ({ row: { original: usage } }) => usage.skill,
            meta: { weight: 220, align: "tokens" }
        },
        {
            id: "threads",
            header: "Threads",
            cell: ({ row: { original: usage } }) =>
                React.createElement(
                    "span",
                    { className: "flex flex-wrap gap-x-3 gap-y-1" },
                    ...usage.threads.map((thread) =>
                        React.createElement(
                            NavigationLink,
                            {
                                key: thread.id,
                                href: sessionViewHref(state, {
                                    tab: "threads",
                                    threadId: thread.id,
                                    itemsOffset: 0
                                }),
                                className: ACTION_LINK_CLASS
                            },
                            thread.nickname ?? thread.role ?? thread.id
                        )
                    )
                ),
            meta: { weight: 320, align: "tokens" }
        },
        {
            id: "reads",
            header: "Reads",
            cell: ({ row: { original: usage } }) => count(usage.reads),
            meta: { weight: 90, align: "tokens" }
        }
    ];
}

function tokens(value: number | null): string {
    return value === null ? NOT_OBSERVED_LABEL : TOKEN_FORMATTER.format(value);
}

function percent(value: number | null): string {
    return value === null ? NOT_OBSERVED_LABEL : `${value}%`;
}

function cost(value: number | null): string {
    return value === null ? NOT_OBSERVED_LABEL : COST_FORMATTER.format(value);
}

function chartData(entries: Readonly<Record<string, number>>): readonly BarChartDatum[] {
    return Object.entries(entries)
        .map(([name, value]) => ({
            label: name,
            value,
            valueText: COUNT_FORMATTER.format(value)
        }))
        .sort((a, b) => b.value - a.value);
}

/**
The URL of one view of the scoped page.

Every control in the session view is a link to another URL rather than a
browser-side state change, so the page stays addressable, bookmarkable and
reachable by the back button -- and every tab keeps the scope it was opened
with, whether that scope is a session or a delegated task.
*/
function sessionViewHref(state: SessionDiagnosticsViewState, changes: Readonly<Record<string, string | number | undefined>>): string {
    return usageScopeHref(state.scope, state, {
        threadId: state.threadId,
        failureCategory: state.failureCategory,
        ...changes
    });
}
function panel(title: string, children: React.ReactNode): React.JSX.Element {
    return React.createElement(
        "section",
        { className: PANEL_CONTENT_STACK_CLASS },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, title),
        React.createElement("div", { className: LIST_PANEL_CLASS }, children)
    );
}

/*
------------------------------------------------------------------
*/
/*
The session context header.
*/
/*
------------------------------------------------------------------
*/

function scopedSessionPin(report: SessionDiagnosticsReport): AcpPinRecord | undefined {
    const id = report.scope?.kind === "task" ? report.scope.workerSession : report.requestedId;
    return report.acpPins?.find((pin) => pin.sessionId === id || pin.acpSessionId === id);
}

function renderContextHeader(report: SessionDiagnosticsReport): React.JSX.Element {
    const pin = scopedSessionPin(report);
    const native = report.nativeSession;
    const root = report.threads.find((thread) => thread.parentId === null);
    const workspace = root?.cwd ?? native?.workspace ?? null;
    const started = native
        ? (native.startedAt ?? undefined)
        : report.threads
              .map((thread) => thread.start)
              .filter((value): value is string => typeof value === "string")
              .sort(compareStrings)[0];
    const ended = native
        ? (native.endedAt ?? undefined)
        : report.threads
              .map((thread) => thread.end)
              .filter((value): value is string => typeof value === "string")
              .sort(compareStrings)
              .at(-1);
    const openThread = report.live?.openThreads.some((thread) => thread.id === root?.id);
    return React.createElement(
        DetailGrid,
        { columns: 3 },
        React.createElement(DetailValue, { label: "Session" }, report.rootSessionId ?? report.requestedId),
        React.createElement(DetailValue, { label: "Workspace" }, workspace ?? NOT_OBSERVED_LABEL),
        React.createElement(DetailValue, { label: "Threads" }, native ? NOT_OBSERVED_LABEL : String(report.aggregates.threadCount)),
        React.createElement(DetailValue, { label: "Started" }, React.createElement(InstantDisplay, { value: started, label: "Started" })),
        React.createElement(DetailValue, { label: "Ended" }, React.createElement(InstantDisplay, { value: ended, label: "Ended" })),
        React.createElement(DetailValue, { label: "CLI version" }, root?.cliVersion ?? NOT_OBSERVED_LABEL),
        React.createElement(DetailValue, { label: "Client" }, formatClientSurface(report.clientSurface)),
        React.createElement(
            DetailValue,
            { label: "Live" },
            React.createElement(
                Tag,
                native
                    ? {
                          children: native.endedAt ? "End observed" : NOT_OBSERVED_LABEL
                      }
                    : { children: openThread === true ? "Open turn" : "Not running" }
            )
        ),
        React.createElement(
            DetailValue,
            { label: "Matched by" },
            report.matchedByThreadId ? "A child thread id; the whole session is shown." : "The session root."
        ),
        React.createElement(DetailValue, { label: "Resolved from" }, report.requestedId),
        ...(pin
            ? [
                  React.createElement(DetailValue, { key: "pin-session", label: "Worker session" }, pin.sessionId),
                  React.createElement(DetailValue, { key: "pin-provider", label: "Worker provider" }, pin.provider),
                  React.createElement(DetailValue, { key: "pin-model", label: "Allocated model" }, pin.model),
                  React.createElement(DetailValue, { key: "served-model", label: "Provider-confirmed model" }, pin.servedModel ?? NOT_OBSERVED_LABEL)
              ]
            : [])
    );
}

/**
The delegated task the page is about.

A task's record is the coordinator's own: the delegation's lineage, the
lifecycle the coordinator observed, and the parent session the task was
delegated from. The parent session is a link, because a task is only
readable against the session that asked for it.
*/
function renderTaskScopePanel(task: DelegatedTaskEvidence, state: SessionDiagnosticsViewState): React.JSX.Element {
    const sessionHrefFor = (sessionId: string): string => usageScopeHref({ kind: "session", sessionId }, state, { tab: "overview" });
    const goalValue = task.goalId
        ? React.createElement(
              NavigationLink,
              { href: `/usage?${new URLSearchParams({ goalId: task.goalId })}`, className: ACTION_LINK_CLASS },
              task.goalId
          )
        : NOT_OBSERVED_LABEL;
    const parentValue = React.createElement(
        NavigationLink,
        { href: sessionHrefFor(task.coordinatorSession), className: ACTION_LINK_CLASS },
        task.coordinatorSession
    );
    const workerValue = React.createElement(
        NavigationLink,
        { href: sessionHrefFor(task.workerSession), className: ACTION_LINK_CLASS },
        task.workerSession
    );
    const endedValue = task.endedAt === null ? NOT_OBSERVED_LABEL : React.createElement(InstantDisplay, { value: task.endedAt, label: "Ended" });
    const durationValue = task.durationMs === null ? NOT_OBSERVED_LABEL : formatDurationMs(task.durationMs);
    const statusValue = task.status.replaceAll("_", " ");
    const eventsValue = String(task.events.length);
    const startedValue = React.createElement(InstantDisplay, { value: task.createdAt, label: "Started" });
    const sharedNotice = task.sharedWorker
        ? React.createElement(
              "p",
              { className: CALLOUT_WARNING_CLASS, role: "status" },
              "This worker session also carried another delegated task, so the evidence below is this task's window of that session rather than the whole of it."
          )
        : null;
    return React.createElement(
        "section",
        { className: PANEL_CONTENT_STACK_CLASS, "data-task-scope": "true" },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Delegated task"),
        React.createElement(
            DetailGrid,
            { columns: 4 },
            React.createElement(DetailValue, { label: "Task ID" }, task.taskId),
            React.createElement(DetailValue, { label: "Status" }, statusValue),
            React.createElement(DetailValue, { label: "Role" }, task.role),
            React.createElement(DetailValue, { label: "Agent" }, task.agent),
            React.createElement(DetailValue, { label: "Workspace" }, task.workspace ?? NOT_OBSERVED_LABEL),
            React.createElement(DetailValue, { label: "Group" }, task.groupId ?? NOT_OBSERVED_LABEL),
            React.createElement(DetailValue, { label: "Goal" }, goalValue),
            React.createElement(DetailValue, { label: "Parent session" }, parentValue),
            React.createElement(DetailValue, { label: "Worker session" }, workerValue),
            React.createElement(DetailValue, { label: "Started" }, startedValue),
            React.createElement(DetailValue, { label: "Ended" }, endedValue),
            React.createElement(DetailValue, { label: "Duration" }, durationValue),
            React.createElement(DetailValue, { label: "Lifecycle events" }, eventsValue)
        ),
        sharedNotice
    );
}

/**
The scope of the page, as the header names it.
*/
function renderScopeHeader(state: SessionDiagnosticsViewState, report: SessionDiagnosticsReport | null): React.JSX.Element[] {
    if (state.scope.kind !== "task") return [];
    const task = report?.scope?.kind === "task" ? report.scope : null;
    if (task === null) return [];
    const windowValue = React.createElement("span", null, `${task.startedAt ?? NOT_OBSERVED_LABEL} → ${task.endedAt ?? "still open"}`);
    return [
        React.createElement(
            "div",
            { className: PANEL_CONTENT_STACK_CLASS },
            React.createElement(
                DetailGrid,
                {
                    columns: 3
                },
                React.createElement(DetailValue, { label: "Scope" }, "Delegated task"),
                React.createElement(DetailValue, { label: "Task ID" }, task.id),
                React.createElement(DetailValue, { label: "Parent session" }, task.parentSessionId),
                React.createElement(DetailValue, { label: "Worker session" }, task.workerSession),
                React.createElement(DetailValue, { label: "Task window" }, windowValue)
            )
        )
    ];
}

function renderAlerts(report: SessionDiagnosticsReport): React.JSX.Element[] {
    const alerts: React.JSX.Element[] = [];
    if (!report.found) {
        // The session page renders this only when the session has usage to
        // show, so the note explains the empty session metrics rather than
        // announcing that nothing was ever recorded.
        alerts.push(
            React.createElement(
                "p",
                { className: MUTED_BODY_CLASS, role: "status" },
                "No rollout or retained native lifecycle observation was recorded for this session ID."
            )
        );
    }
    if (report.bridgeAlerts.length > 0) {
        alerts.push(
            React.createElement(
                "p",
                { className: CALLOUT_WARNING_CLASS, role: "status" },
                `${report.bridgeAlerts.length} bridge log(s) reported problems in the observed tail.`
            )
        );
    }
    const drift = report.live?.drift ?? null;
    if (drift && drift.differing.length > 0) {
        alerts.push(
            React.createElement(
                "p",
                { className: CALLOUT_WARNING_CLASS, role: "status" },
                `${drift.differing.length} installed runtime file(s) differ from the checkout; the running services execute the installed copies.`
            )
        );
    }
    const liveCount = report.live?.router.canonicalLiveCount ?? null;
    const openThreads = report.live?.openThreads.length ?? null;
    if (liveCount !== null && openThreads !== null && liveCount !== openThreads) {
        alerts.push(
            React.createElement(
                "p",
                { className: CALLOUT_WARNING_CLASS, role: "status" },
                `The router reports ${liveCount} live agents while ${openThreads} thread(s) have an open turn.`
            )
        );
    }
    return alerts;
}

/*
------------------------------------------------------------------
*/
/*
Overview.
*/
/*
------------------------------------------------------------------
*/

function threadColumns(
    state: SessionDiagnosticsViewState,
    routerSummaries: readonly SessionRouterSummary[]
): readonly ColumnDef<DataTableFeatures, SessionThreadTrace, unknown>[] {
    return [
        {
            id: "thread",
            header: "Thread",
            cell: ({ row: { original: thread } }) =>
                React.createElement(
                    NavigationLink,
                    {
                        href: sessionViewHref(state, {
                            tab: "threads",
                            threadId: thread.id,
                            itemsOffset: 0
                        }),
                        className: ACTION_LINK_CLASS
                    },
                    thread.nickname ?? thread.id
                ),
            meta: { weight: 200, align: "tokens" }
        },
        {
            id: "role",
            header: "Role",
            cell: ({ row: { original: thread } }) => thread.role ?? NOT_OBSERVED_LABEL,
            meta: { weight: 90, align: "tokens" }
        },
        {
            id: "provider",
            header: "Routed provider(s)",
            cell: ({ row: { original: thread } }) => routerProviderLabel(routerSummaries.find((summary) => summary.thread === thread.id)),
            meta: { weight: 120, align: "tokens" }
        },
        {
            id: "model",
            header: "Model",
            cell: ({ row: { original: thread } }) =>
                threadModelLabel(
                    thread,
                    routerSummaries.find((summary) => summary.thread === thread.id)
                ),
            meta: { weight: 130, align: "tokens" }
        },
        {
            id: "turns",
            header: "Turns",
            cell: ({ row: { original: thread } }) => String(thread.turns.length),
            meta: { weight: 70, align: "tokens" }
        },
        {
            id: "tokens",
            header: "Tokens",
            cell: ({ row: { original: thread } }) => tokens(thread.efficiency?.tokens.totalTokens ?? null),
            meta: { weight: 90, align: "tokens" }
        },
        {
            id: "cache",
            header: "Cache %",
            cell: ({ row: { original: thread } }) => percent(thread.efficiency?.tokens.cacheHitPct ?? null),
            meta: { weight: 80, align: "tokens" }
        },
        {
            id: "compactions",
            header: "Compactions",
            cell: ({ row: { original: thread } }) => String(thread.efficiency?.compaction.count ?? 0),
            meta: { weight: 90, align: "tokens" }
        },
        {
            id: "failures",
            header: "Failures",
            cell: ({ row: { original: thread } }) => String(thread.toolFailures.length),
            meta: { weight: 80, align: "tokens" }
        },
        {
            id: "skills",
            header: "Skills",
            cell: ({ row: { original: thread } }) => {
                const reads = threadSkillReads(thread);
                return React.createElement(
                    "span",
                    { className: "flex flex-col gap-0.5" },
                    React.createElement("span", null, `${thread.efficiency?.prompt.skillsLoaded ?? 0} loaded / ${reads.length} read`),
                    reads.length > 0 ? React.createElement("span", { className: MUTED_META_CLASS }, reads.map(skillReadLabel).join(", ")) : null
                );
            },
            meta: { weight: 220, align: "tokens" }
        }
    ];
}

function routerProviderLabel(summary: SessionRouterSummary | undefined): string {
    if (!summary) return NOT_OBSERVED_LABEL;
    const providers = summary.providerSequence.map((provider) => (provider === "?" ? "Unknown provider" : provider));
    if (providers.length === 0) return NOT_OBSERVED_LABEL;
    const matchNote = summary.matchedBy === "model-window" ? " (matched by model/time window)" : "";
    return `${providers.join(" → ")}${matchNote}`;
}

/**
The upstream model(s) that served a thread. The thread's own model is the
alias Codex requested (`autodev/orchestrator`); the router knows the real
one, so it is used whenever the router saw the thread.
*/
function threadModelLabel(thread: SessionThreadTrace, summary: SessionRouterSummary | undefined): string {
    if (summary && summary.modelSequence.length > 0) return summary.modelSequence.join(" → ");
    return thread.model ?? NOT_OBSERVED_LABEL;
}

function sessionTokenStats(aggregates: SessionDiagnosticsReport["aggregates"]): React.JSX.Element {
    const newInputTokens = count(aggregates.inputTokens - aggregates.cachedInputTokens);
    const cachedInputTokens = count(aggregates.cachedInputTokens);
    const outputTokens = count(aggregates.outputTokens);
    const reasoningTokens = count(aggregates.reasoningOutputTokens);
    const cacheDrops = count(aggregates.cacheDrops);
    return React.createElement(
        StatGrid,
        { columns: 4 },
        React.createElement(StatCard, {
            title: "Total tokens",
            value: tokens(aggregates.totalTokens),
            subtitle: `${newInputTokens} new + ${cachedInputTokens} cached in / ${outputTokens} out`
        }),
        React.createElement(StatCard, {
            title: "Reasoning share",
            value: percent(aggregates.reasoningPct),
            subtitle: `${reasoningTokens} reasoning tokens`
        }),
        React.createElement(StatCard, {
            title: "Cache-read rate",
            value: percent(aggregates.cacheHitPct),
            subtitle: `${cachedInputTokens} cached tokens`
        }),
        React.createElement(StatCard, {
            title: "Peak input",
            value: tokens(aggregates.peakInputTokens),
            subtitle: `${cacheDrops} cache drop(s)`
        })
    );
}

function routerTurnStats(aggregates: SessionDiagnosticsReport["aggregates"], estimatedCostUsd: number | null): React.JSX.Element {
    return React.createElement(
        StatGrid,
        { columns: 4 },
        React.createElement(StatCard, {
            title: "Router requests",
            value: count(aggregates.routerRequests),
            subtitle: `${count(aggregates.routerFailures)} failed`
        }),
        React.createElement(StatCard, {
            title: "Router skipped",
            value: count(aggregates.routerSkippedTotal),
            subtitle: `${count(aggregates.routerRetries)} retried`
        }),
        React.createElement(StatCard, {
            title: "Turns",
            value: count(aggregates.turnsTotal),
            subtitle: `${count(aggregates.gapsCount)} gap(s) of 60s or more`
        }),
        React.createElement(StatCard, {
            title: "Estimated cost",
            value: cost(estimatedCostUsd),
            subtitle: "OpenLIT's pricing estimate for the session"
        })
    );
}

function contextPromptToolStats(aggregates: SessionDiagnosticsReport["aggregates"]): React.JSX.Element {
    return React.createElement(
        StatGrid,
        { columns: 4 },
        React.createElement(StatCard, {
            title: "Compactions",
            value: count(aggregates.compactions),
            subtitle: `${count(aggregates.contextCompactedEvents)} context_compacted events`
        }),
        React.createElement(StatCard, {
            title: "Largest replacement",
            value: count(aggregates.maxReplacementItems),
            subtitle: `${count(aggregates.maxReplacementBytes)} bytes, ${count(aggregates.maxReplacementImages)} image(s)`
        }),
        React.createElement(StatCard, {
            title: "Prompt overhead",
            value: count(aggregates.maxInitialDeveloperBytes),
            subtitle: `${count(aggregates.maxSkillsCatalogBytes)} bytes of skill catalog`
        }),
        React.createElement(StatCard, {
            title: "Tool calls",
            value: count(aggregates.toolCallsTotal),
            subtitle: `${count(aggregates.toolFailuresTotal)} failed, ${count(aggregates.preToolUseBlocks)} hook-blocked`
        })
    );
}

/**
The URL of a child session's own page.

A child session is an entity of its own, so its link opens the session scope
rather than the task scope the link was found in: the operator is leaving the
task and opening the session it names.
*/
function childSessionHref(state: SessionDiagnosticsViewState, childSessionId: string, tab: "overview" | "spans" = "overview"): string {
    return usageScopeHref({ kind: "session", sessionId: childSessionId }, state, { tab, spanOffset: 0, eventsOffset: 0, itemsOffset: 0 });
}

const FIRST_OBSERVED_LABEL = "First observed";
const LAST_OBSERVED_LABEL = "Last observed";

function renderNativeSummaryGrid(native: NonNullable<SessionDiagnosticsReport["nativeSession"]>): React.JSX.Element {
    const workspaceValue =
        native.workspaceHistory && native.workspaceHistory.length > 1
            ? native.workspaceHistory.join(" → ")
            : (native.workspace ?? NOT_OBSERVED_LABEL);
    const firstObservedValue = native.firstObservedAt
        ? React.createElement(InstantDisplay, { value: native.firstObservedAt, label: FIRST_OBSERVED_LABEL })
        : NOT_OBSERVED_LABEL;
    const lastObservedValue = React.createElement(InstantDisplay, { value: native.lastObservedAt, label: LAST_OBSERVED_LABEL });
    return React.createElement(
        DetailGrid,
        { columns: 4 },
        React.createElement(DetailValue, { label: "Model" }, native.model ?? NOT_OBSERVED_LABEL),
        React.createElement(DetailValue, { label: "Workspace" }, workspaceValue),
        React.createElement(DetailValue, { label: FIRST_OBSERVED_LABEL }, firstObservedValue),
        React.createElement(DetailValue, { label: LAST_OBSERVED_LABEL }, lastObservedValue)
    );
}

function renderDirectMcpActivityPanel(spans: UsageSessionEvidence | null, spansFailure: SessionDiagnosticsFailure | null): React.JSX.Element | null {
    if (spansFailure !== null) {
        return panel(
            "Direct AutoDev MCP activity",
            React.createElement("p", { className: CALLOUT_WARNING_CLASS, role: "status" }, spansFailure.message)
        );
    }
    if (spans === null) return null;
    const mcpSpans = spans.spans.filter((span) => span.operationName === "execute_tool");
    if (mcpSpans.length === 0 && (spans.total ?? 0) === 0) {
        return panel(
            "Direct AutoDev MCP activity",
            React.createElement("p", { className: MUTED_BODY_CLASS }, "No direct MCP tool call was recorded in the selected date range.")
        );
    }
    const countsByTool: Record<string, number> = {};
    let errorCount = 0;
    for (const span of mcpSpans) {
        const name = span.toolName ?? span.operationName;
        countsByTool[name] = (countsByTool[name] ?? 0) + 1;
        if (span.statusCode === "ERROR") errorCount += 1;
    }
    const totalCalls = spans.total ?? mcpSpans.length;
    const isSampled = spans.partial || spans.hasMore || mcpSpans.length < totalCalls;
    const topTools = chartData(countsByTool).slice(0, 10);
    const callsCard = React.createElement(StatCard, {
        title: "MCP tool calls",
        value: count(totalCalls),
        subtitle: isSampled ? `Top tools from ${count(mcpSpans.length)} loaded span(s)` : "In selected date range"
    });
    const errorsCard = React.createElement(StatCard, {
        title: "MCP call errors",
        value: count(errorCount),
        subtitle: isSampled ? "In loaded span page" : "Failed or denied calls"
    });
    const distinctCard = React.createElement(StatCard, {
        title: "Distinct tools",
        value: count(Object.keys(countsByTool).length),
        subtitle: "Observed MCP tools"
    });
    const statsGrid = React.createElement(StatGrid, { columns: 3 }, callsCard, errorsCard, distinctCard);
    const toolsChart =
        topTools.length > 0
            ? React.createElement(BarChart, {
                  data: topTools,
                  label: "Direct MCP tools",
                  notObservedMessage: "No direct MCP tool call was observed.",
                  emptyMessage: "No direct MCP tool call was observed.",
                  barClass: CHART_PALETTE.series3.bar
              })
            : null;
    return panel("Direct AutoDev MCP activity", React.createElement("div", { className: PANEL_CONTENT_STACK_CLASS }, statsGrid, toolsChart));
}

function renderChildUsagePanel(childUsage: SessionChildUsageSummary | null | undefined): React.JSX.Element | null {
    if (!childUsage || childUsage.totalChildren === 0) return null;
    const scopeNote =
        childUsage.unavailableChildren > 0 || childUsage.partial
            ? `Observed ${childUsage.observedChildren}/${childUsage.totalChildren} delegated child session(s) in the selected date range${childUsage.partial ? " (partial)" : ""}. Native ChatGPT host tokens and cost remain unobserved.`
            : `Measured across ${childUsage.observedChildren} delegated child session(s) in the selected date range. Native ChatGPT host tokens and cost remain unobserved.`;
    const isTotalTokensObserved = childUsage.inputTokens !== null || childUsage.outputTokens !== null;
    const totalTokens = isTotalTokensObserved ? (childUsage.inputTokens ?? 0) + (childUsage.outputTokens ?? 0) : null;
    const cacheSubtitle = childUsage.cacheReadInputTokens === null ? "Cache reads not observed" : `${tokens(childUsage.cacheReadInputTokens)} cached`;
    const totalSubtitle = totalTokens === null ? NOT_OBSERVED_LABEL : `${tokens(totalTokens)} total`;
    const costValue = childUsage.estimatedCostUsd === null ? NOT_OBSERVED_LABEL : COST_FORMATTER.format(childUsage.estimatedCostUsd);
    const requestsCard = React.createElement(StatCard, {
        title: "Child model requests",
        value: count(childUsage.modelRequests),
        subtitle: `${count(childUsage.observedChildren)} child session(s)`
    });
    const inputCard = React.createElement(StatCard, {
        title: "Child input tokens",
        value: tokens(childUsage.inputTokens),
        subtitle: cacheSubtitle
    });
    const outputCard = React.createElement(StatCard, {
        title: "Child output tokens",
        value: tokens(childUsage.outputTokens),
        subtitle: totalSubtitle
    });
    const costCard = React.createElement(StatCard, {
        title: "Child estimated cost",
        value: costValue,
        subtitle: "Excludes native host cost"
    });
    const statsGrid = React.createElement(StatGrid, { columns: 4 }, requestsCard, inputCard, outputCard, costCard);
    return panel(
        "Delegated child model usage",
        React.createElement(
            "div",
            { className: PANEL_CONTENT_STACK_CLASS },
            statsGrid,
            React.createElement("p", { className: MUTED_META_CLASS }, scopeNote)
        )
    );
}

function renderOverview(
    report: SessionDiagnosticsReport,
    spans: UsageSessionEvidence | null,
    spansFailure: SessionDiagnosticsFailure | null,
    childUsage: SessionChildUsageSummary | null | undefined,
    state: SessionDiagnosticsViewState
): React.JSX.Element[] {
    const aggregates = report.aggregates;
    const byProvider = chartData(Object.fromEntries(Object.entries(aggregates.byProvider).map(([provider, stats]) => [provider, stats.requests])));
    const failuresByCategory = chartData(aggregates.toolFailuresByCategory);
    const skippedByReason = chartData(aggregates.routerSkippedByReason);
    const tools = chartData(aggregates.toolCallsByName);
    const topTools = tools.slice(0, 10);
    const turns = chartData(aggregates.turnsByOutcome);

    const acpPins = report.acpPins ?? [];
    const delegatedTasks = report.delegatedTasks ?? [];
    const peerRequests = report.peerRequests ?? [];
    const linkedGoals = report.linkedGoals ?? [];
    const childUsageById = new Map((childUsage?.children ?? []).map((entry) => [entry.sessionId, entry]));
    const sessionThreadColumns = threadColumns(state, report.router);
    const skillRows = sessionSkillUsage(report);
    const sessionSkillColumns = skillUsageColumns(state);
    const isNativeWithoutRollouts = report.nativeSession !== undefined && report.threads.length === 0;

    const nativeSessionPanel = report.nativeSession
        ? panel(
              scopedSessionPin(report) ? "Parent native session" : "Native session",
              React.createElement(
                  "div",
                  { className: PANEL_CONTENT_STACK_CLASS },
                  renderNativeSummaryGrid(report.nativeSession),
                  React.createElement(
                      "p",
                      { className: MUTED_BODY_CLASS },
                      "Native session transcript, host model usage and turn completion are not observed. Direct AutoDev MCP calls and linked delegated child sessions are reported separately below."
                  )
              )
          )
        : null;

    const delegatedTasksPanel =
        delegatedTasks.length > 0
            ? panel(
                  "Delegated tasks",
                  React.createElement<DataTableProperties<SessionDelegatedTaskEvidence>>(DataTable, {
                      data: delegatedTasks,
                      columns: [
                          {
                              id: "taskId",
                              header: "Task",
                              cell: ({ row: { original: task } }) =>
                                  React.createElement(
                                      NavigationLink,
                                      {
                                          href: `/usage?${new URLSearchParams({ taskId: task.taskId })}`,
                                          className: ACTION_LINK_CLASS
                                      },
                                      task.taskId
                                  ),
                              meta: { weight: 180, align: "tokens" }
                          },
                          {
                              id: "role",
                              header: "Role",
                              cell: ({ row: { original: task } }) => task.role,
                              meta: { weight: 100, align: "tokens" }
                          },
                          {
                              id: "status",
                              header: "Status",
                              cell: ({ row: { original: task } }) =>
                                  React.createElement(
                                      "span",
                                      { className: "flex flex-wrap gap-1" },
                                      React.createElement(Tag, { children: task.status.replaceAll("_", " ") }),
                                      task.allocationLimited
                                          ? React.createElement(Tag, { children: "quota limited" })
                                          : task.allocationUnavailable
                                            ? React.createElement(Tag, { children: "provider unavailable" })
                                            : null
                                  ),
                              meta: { weight: 150, align: "tokens" }
                          },
                          {
                              id: "workspace",
                              header: "Workspace",
                              cell: ({ row: { original: task } }) => task.workspace ?? NOT_OBSERVED_LABEL,
                              meta: { weight: 120, align: "tokens" }
                          },
                          {
                              id: "worker",
                              header: "Child session",
                              cell: ({ row: { original: task } }) =>
                                  task.workerSession
                                      ? React.createElement(
                                            NavigationLink,
                                            {
                                                href: childSessionHref(state, task.workerSession),
                                                className: ACTION_LINK_CLASS
                                            },
                                            task.workerSession
                                        )
                                      : NOT_OBSERVED_LABEL,
                              meta: { weight: 200, align: "tokens" }
                          },
                          {
                              id: "goal",
                              header: "Goal",
                              cell: ({ row: { original: task } }) =>
                                  task.goalId
                                      ? React.createElement(
                                            NavigationLink,
                                            {
                                                href: `/usage?${new URLSearchParams({ goalId: task.goalId })}`,
                                                className: ACTION_LINK_CLASS
                                            },
                                            task.goalId.slice(0, 8)
                                        )
                                      : NOT_OBSERVED_LABEL,
                              meta: { weight: 110, align: "tokens" }
                          },
                          {
                              id: "updated",
                              header: "Updated",
                              cell: ({ row: { original: task } }) => React.createElement(InstantDisplay, { value: task.updatedAt, label: "Updated" }),
                              meta: { weight: 160, align: "tokens" }
                          }
                      ],
                      keyExtractor: (task) => task.taskId,
                      emptyMessage: "No delegated task was observed.",
                      label: "Delegated tasks"
                  })
              )
            : null;

    const peerRequestsPanel =
        peerRequests.length > 0
            ? panel(
                  "Peer requests",
                  React.createElement<DataTableProperties<SessionPeerRequestEvidence>>(DataTable, {
                      data: peerRequests,
                      columns: [
                          {
                              id: "requestId",
                              header: "Request",
                              cell: ({ row: { original: peer } }) => peer.requestId,
                              meta: { weight: 180, align: "tokens" }
                          },
                          {
                              id: "route",
                              header: "Originator → Target",
                              cell: ({ row: { original: peer } }) => `${peer.originatorAlias} → ${peer.targetAlias}`,
                              meta: { weight: 180, align: "tokens" }
                          },
                          {
                              id: "status",
                              header: "Status",
                              cell: ({ row: { original: peer } }) => React.createElement(Tag, { children: peer.status.replaceAll("_", " ") }),
                              meta: { weight: 120, align: "tokens" }
                          },
                          {
                              id: "goal",
                              header: "Goal",
                              cell: ({ row: { original: peer } }) =>
                                  peer.goalId
                                      ? React.createElement(
                                            NavigationLink,
                                            {
                                                href: `/usage?${new URLSearchParams({ goalId: peer.goalId })}`,
                                                className: ACTION_LINK_CLASS
                                            },
                                            peer.goalId.slice(0, 8)
                                        )
                                      : NOT_OBSERVED_LABEL,
                              meta: { weight: 110, align: "tokens" }
                          },
                          {
                              id: "updated",
                              header: "Updated",
                              cell: ({ row: { original: peer } }) => React.createElement(InstantDisplay, { value: peer.updatedAt, label: "Updated" }),
                              meta: { weight: 160, align: "tokens" }
                          }
                      ],
                      keyExtractor: (peer) => peer.requestId,
                      emptyMessage: "No peer request was observed.",
                      label: "Peer requests"
                  })
              )
            : null;

    const linkedGoalsPanel =
        linkedGoals.length > 0
            ? panel(
                  "Associated goals",
                  React.createElement<DataTableProperties<SessionLinkedGoalEvidence>>(DataTable, {
                      data: linkedGoals,
                      columns: [
                          {
                              id: "goalId",
                              header: "Goal",
                              cell: ({ row: { original: goal } }) =>
                                  React.createElement(
                                      NavigationLink,
                                      {
                                          href: `/usage?${new URLSearchParams({ goalId: goal.goalId })}`,
                                          className: ACTION_LINK_CLASS
                                      },
                                      goal.goalId
                                  ),
                              meta: { weight: 220, align: "tokens" }
                          },
                          {
                              id: "title",
                              header: "Title",
                              cell: ({ row: { original: goal } }) => goal.title,
                              meta: { weight: 220, align: "tokens" }
                          },
                          {
                              id: "status",
                              header: "Status",
                              cell: ({ row: { original: goal } }) => React.createElement(Tag, { children: goal.status.replaceAll("_", " ") }),
                              meta: { weight: 120, align: "tokens" }
                          },
                          {
                              id: "progress",
                              header: "Progress",
                              cell: ({ row: { original: goal } }) => `${goal.progressPercent}%`,
                              meta: { weight: 90, align: "tokens" }
                          },
                          {
                              id: "continuations",
                              header: "Continuations",
                              cell: ({ row: { original: goal } }) => String(goal.continuationsDispatched),
                              meta: { weight: 110, align: "tokens" }
                          },
                          {
                              id: "updated",
                              header: "Updated",
                              cell: ({ row: { original: goal } }) => React.createElement(InstantDisplay, { value: goal.updatedAt, label: "Updated" }),
                              meta: { weight: 160, align: "tokens" }
                          }
                      ],
                      keyExtractor: (goal) => goal.goalId,
                      emptyMessage: "No associated goal was observed.",
                      label: "Associated goals"
                  })
              )
            : null;

    return [
        React.createElement(
            "div",
            { className: PAGE_SECTION_STACK_CLASS },
            nativeSessionPanel,
            report.nativeSession ? renderDirectMcpActivityPanel(spans, spansFailure) : null,
            renderChildUsagePanel(childUsage),
            delegatedTasksPanel,
            peerRequestsPanel,
            linkedGoalsPanel,
            acpPins.length > 0
                ? panel(
                      "ACP session pins",
                      React.createElement<DataTableProperties<AcpPinRecord>>(DataTable, {
                          data: acpPins,
                          columns: [
                              {
                                  id: "session",
                                  header: "Pin session",
                                  cell: ({ row: { original: pin } }) =>
                                      React.createElement(
                                          NavigationLink,
                                          {
                                              href: childSessionHref(state, pin.sessionId, "spans"),
                                              className: ACTION_LINK_CLASS
                                          },
                                          pin.sessionId
                                      ),
                                  meta: { weight: 210, align: "tokens" }
                              },
                              {
                                  id: "role",
                                  header: "Role",
                                  cell: ({ row: { original: pin } }) => pin.role,
                                  meta: { weight: 110, align: "tokens" }
                              },
                              {
                                  id: "provider",
                                  header: "Provider",
                                  cell: ({ row: { original: pin } }) => pin.provider,
                                  meta: { weight: 140, align: "tokens" }
                              },
                              {
                                  id: "model",
                                  header: "Allocated model",
                                  cell: ({ row: { original: pin } }) => pin.model,
                                  meta: { weight: 180, align: "tokens" }
                              },
                              {
                                  id: "servedModel",
                                  header: "Provider-confirmed model",
                                  cell: ({ row: { original: pin } }) => pin.servedModel ?? NOT_OBSERVED_LABEL,
                                  meta: { weight: 180, align: "tokens" }
                              },
                              {
                                  id: "tokens",
                                  header: "Measured tokens",
                                  cell: ({ row: { original: pin } }) => {
                                      const usage = childUsageById.get(pin.sessionId);
                                      if (!usage || !usage.available) return NOT_OBSERVED_LABEL;
                                      if (usage.inputTokens === null && usage.outputTokens === null) return NOT_OBSERVED_LABEL;
                                      return `${tokens(usage.inputTokens)} in / ${tokens(usage.outputTokens)} out`;
                                  },
                                  meta: { weight: 150, align: "tokens" }
                              },
                              {
                                  id: "transport",
                                  header: "Transport",
                                  cell: ({ row: { original: pin } }) => pin.transport,
                                  meta: { weight: 90, align: "tokens" }
                              },
                              {
                                  id: "acpSession",
                                  header: "ACP session ID",
                                  cell: ({ row: { original: pin } }) => pin.acpSessionId ?? NOT_OBSERVED_LABEL,
                                  meta: { weight: 200, align: "tokens" }
                              },
                              {
                                  id: "status",
                                  header: "Status",
                                  cell: ({ row: { original: pin } }) =>
                                      React.createElement(Tag, {
                                          children: pin.closedAt ? "Closed" : "Active"
                                      }),
                                  meta: { weight: 90, align: "tokens" }
                              }
                          ],
                          keyExtractor: (pin) => pin.sessionId,
                          emptyMessage: "No ACP session pins were observed."
                      })
                  )
                : null,
            isNativeWithoutRollouts ? null : panel("Session tokens", sessionTokenStats(aggregates)),
            report.changeAttribution
                ? React.createElement(ChangeAttributionPanel, {
                      report: report.changeAttribution,
                      title: "File-change & commit output",
                      showLineageBreakdown: true,
                      showEvidenceTable: false,
                      range: state.range,
                      ...(state.customRange !== undefined && { customRange: state.customRange })
                  })
                : null,
            !isNativeWithoutRollouts || aggregates.routerRequests > 0
                ? panel("Router and turns", routerTurnStats(aggregates, spans?.estimatedCostUsd ?? null))
                : null,
            isNativeWithoutRollouts ? null : panel("Context, prompts and tools", contextPromptToolStats(aggregates)),
            panel(
                "Requests by provider",
                React.createElement(BarChart, {
                    data: byProvider,
                    label: "Requests by provider",
                    notObservedMessage: "The router logs reported no request for this session.",
                    emptyMessage: "The router logs reported no request for this session.",
                    barClass: CHART_PALETTE.series1.bar
                })
            ),
            isNativeWithoutRollouts
                ? null
                : panel(
                      "Turns by outcome",
                      React.createElement(BarChart, {
                          data: turns,
                          label: "Turns by outcome",
                          notObservedMessage: "No turn outcome was observed.",
                          emptyMessage: "No turn outcome was observed.",
                          barClass: CHART_PALETTE.series2.bar
                      })
                  ),
            isNativeWithoutRollouts
                ? null
                : panel(
                      "Top tool calls",
                      React.createElement(BarChart, {
                          data: topTools,
                          label: "Top tool calls",
                          notObservedMessage: "No tool call was observed.",
                          emptyMessage: "No tool call was observed.",
                          barClass: CHART_PALETTE.series3.bar
                      })
                  ),
            isNativeWithoutRollouts
                ? null
                : panel(
                      "Tool failures by category",
                      React.createElement(BarChart, {
                          data: failuresByCategory,
                          label: "Tool failures by category",
                          notObservedMessage: NO_FAILURES_MESSAGE,
                          emptyMessage: NO_FAILURES_MESSAGE,
                          barClass: CHART_PALETTE.series4.bar
                      })
                  ),
            skippedByReason.length > 0
                ? panel(
                      "Router skips by reason",
                      React.createElement(BarChart, {
                          data: skippedByReason,
                          label: "Router skips by reason",
                          notObservedMessage: "No router request was skipped.",
                          emptyMessage: "No router request was skipped.",
                          barClass: CHART_PALETTE.series5.bar
                      })
                  )
                : React.createElement("div"),
            isNativeWithoutRollouts
                ? null
                : panel(
                      "Threads",
                      React.createElement<DataTableProperties<SessionThreadTrace>>(DataTable, {
                          data: report.threads,
                          columns: sessionThreadColumns,
                          keyExtractor: (thread) => thread.id,
                          emptyMessage: "No thread was observed for this session.",
                          label: "Session threads"
                      })
                  ),
            isNativeWithoutRollouts
                ? null
                : panel(
                      "Skill usage",
                      React.createElement<DataTableProperties<SessionSkillUsage>>(DataTable, {
                          data: skillRows,
                          columns: sessionSkillColumns,
                          keyExtractor: (usage) => usage.skill,
                          emptyMessage: "No thread read a SKILL.md in this session.",
                          label: "Session skill usage"
                      })
                  )
        )
    ];
}

/*
------------------------------------------------------------------
*/
/*
Threads & Turns.
*/
/*
------------------------------------------------------------------
*/

function turnColumns(): readonly ColumnDef<DataTableFeatures, SessionThreadTrace["turns"][number], unknown>[] {
    return [
        {
            id: "turn",
            header: "Turn",
            cell: ({ row: { original: turn } }) => turn.turnId || NOT_OBSERVED_LABEL,
            meta: { weight: 160, align: "tokens" }
        },
        {
            id: "started",
            header: "Started",
            cell: ({ row: { original: turn } }) =>
                React.createElement(InstantDisplay, {
                    value: turn.started,
                    label: "Turn start"
                }),
            meta: { weight: 170, align: "tokens" }
        },
        {
            id: "ended",
            header: "Ended",
            cell: ({ row: { original: turn } }) =>
                turn.ended
                    ? React.createElement(InstantDisplay, {
                          value: turn.ended,
                          label: "Turn end"
                      })
                    : "open",
            meta: { weight: 170, align: "tokens" }
        },
        {
            id: "outcome",
            header: "Outcome",
            cell: ({ row: { original: turn } }) => turn.outcome,
            meta: { weight: 120, align: "tokens" }
        },
        {
            id: "detail",
            header: "Detail",
            cell: ({ row: { original: turn } }) => turn.detail ?? "",
            meta: { weight: 260, align: "tokens" }
        }
    ];
}

function gapColumns(): readonly ColumnDef<DataTableFeatures, SessionThreadTrace["gaps"][number], unknown>[] {
    return [
        {
            id: "seconds",
            header: "Gap (s)",
            cell: ({ row: { original: gap } }) => String(gap.seconds),
            meta: { weight: 80, align: "tokens" }
        },
        {
            id: "at",
            header: "At",
            cell: ({ row: { original: gap } }) =>
                React.createElement(InstantDisplay, {
                    value: gap.at,
                    label: "Gap time"
                }),
            meta: { weight: 170, align: "tokens" }
        },
        {
            id: "after",
            header: "After",
            cell: ({ row: { original: gap } }) => gap.after,
            meta: { weight: 200, align: "tokens" }
        },
        {
            id: "before",
            header: "Before",
            cell: ({ row: { original: gap } }) => gap.before,
            meta: { weight: 200, align: "tokens" }
        }
    ];
}

function itemColumns(): readonly ColumnDef<DataTableFeatures, SessionThreadItem, unknown>[] {
    return [
        {
            id: "at",
            header: "At",
            cell: ({ row: { original: item } }) =>
                React.createElement(InstantDisplay, {
                    value: item.at,
                    label: "Item time"
                }),
            meta: { weight: 170, align: "tokens" }
        },
        {
            id: "kind",
            header: "Kind",
            cell: ({ row: { original: item } }) => item.kind,
            meta: { weight: 140, align: "tokens" }
        },
        {
            id: "detail",
            header: "Detail",
            cell: ({ row: { original: item } }) => item.detail,
            meta: { weight: 420, align: "tokens" }
        }
    ];
}

function renderThreadDetail(thread: SessionThreadTrace, routerSummary: SessionRouterSummary | undefined): React.JSX.Element {
    const efficiency = thread.efficiency;
    const promptRepresentations = promptSizeUnits(efficiency?.prompt);
    return React.createElement(
        DetailGrid,
        { columns: 3 },
        React.createElement(DetailValue, { label: "Model" }, threadModelLabel(thread, routerSummary)),
        React.createElement(DetailValue, { label: "Routed provider(s)" }, routerProviderLabel(routerSummary)),
        React.createElement(
            DetailValue,
            { label: "Initial developer prompt" },
            React.createElement(InlineDisplayToggle, {
                label: "Initial developer prompt size",
                representations: promptRepresentations,
                dataAttribute: "initial-developer-prompt"
            })
        ),
        React.createElement(
            DetailValue,
            { label: "Skill catalog" },
            `${count(efficiency?.prompt.skillsCatalogBytes ?? 0)} bytes across ${count(efficiency?.prompt.skillsLoaded ?? 0)} skills`
        ),
        React.createElement(DetailValue, { label: "SKILL.md reads" }, threadSkillReads(thread).map(skillReadLabel).join(", ") || NOT_OBSERVED_LABEL),
        React.createElement(
            DetailValue,
            { label: "Skills loaded by root" },
            Object.entries(efficiency?.prompt.skillsByRoot ?? {})
                .map(([root, loaded]) => `${root}: ${loaded}`)
                .join(" · ") || NOT_OBSERVED_LABEL
        ),
        React.createElement(
            DetailValue,
            { label: "Pre-edit investigation" },
            thread.investigation.observed
                ? `${count(thread.investigation.toolCalls)} calls, ${count(
                      thread.investigation.filesRead
                  )} files read, ${count(thread.investigation.repeatedReads)} repeated`
                : NOT_OBSERVED_LABEL
        ),
        React.createElement(
            DetailValue,
            { label: "Context searches" },
            thread.investigation.observed
                ? `${count(thread.investigation.searches)} searches, ${count(thread.investigation.repeatedSearches)} repeated`
                : NOT_OBSERVED_LABEL
        ),
        React.createElement(
            DetailValue,
            { label: "Context MCP calls" },
            thread.investigation.observed
                ? `ccc ${count(thread.investigation.context.ccc)} · cgc ${count(
                      thread.investigation.context.cgc
                  )} · lsp ${count(thread.investigation.context.lsp)}`
                : NOT_OBSERVED_LABEL
        )
    );
}

function renderSelectedThreadPanels(
    thread: SessionThreadTrace,
    report: SessionDiagnosticsReport,
    state: SessionDiagnosticsViewState
): React.JSX.Element {
    const routerSummary = report.router.find((summary) => summary.thread === thread.id);
    const threadDetailPanel = panel("Thread detail", renderThreadDetail(thread, routerSummary));
    const turnsPanel = panel(
        "Turns",
        React.createElement<DataTableProperties<SessionThreadTrace["turns"][number]>>(DataTable, {
            data: thread.turns,
            columns: turnColumns(),
            keyExtractor: (turn) => `${thread.id}:${turn.turnId}:${turn.started ?? ""}`,
            emptyMessage: "No turn was observed for this thread.",
            label: "Thread turns"
        })
    );
    const gapsPanel = panel(
        "Silences of a minute or more",
        React.createElement<DataTableProperties<SessionThreadTrace["gaps"][number]>>(DataTable, {
            data: thread.gaps,
            columns: gapColumns(),
            keyExtractor: (gap) => `${thread.id}:${gap.at}:${gap.before}`,
            emptyMessage: "No silence of a minute or more was observed.",
            label: "Thread gaps"
        })
    );
    const itemColumnDefinitions = itemColumns();
    const rolloutItemsPanel =
        state.threadId === undefined
            ? React.createElement("div")
            : panel(
                  "Rollout items",
                  React.createElement(
                      "div",
                      { className: PANEL_CONTENT_STACK_CLASS },
                      React.createElement<DataTableProperties<SessionThreadItem>>(DataTable, {
                          data: report.itemsPage.items,
                          columns: itemColumnDefinitions,
                          keyExtractor: (item) => `${item.threadId}:${item.at}:${item.kind}`,
                          emptyMessage: NO_ITEMS_MESSAGE,
                          label: "Rollout items"
                      }),
                      React.createElement(Pagination, {
                          label: "Rollout items",
                          offset: report.itemsPage.offset,
                          limit: report.itemsPage.limit,
                          total: report.itemsPage.total,
                          hrefForOffset: (offset) => sessionViewHref(state, { itemsOffset: offset })
                      })
                  )
              );
    return React.createElement("div", { className: PAGE_SECTION_STACK_CLASS }, threadDetailPanel, turnsPanel, gapsPanel, rolloutItemsPanel);
}

function renderNativeObservedTurnsPanel(turns: readonly NativeObservedTurn[] | undefined): React.JSX.Element {
    if (!turns || turns.length === 0) {
        return panel(
            "Native turns",
            React.createElement(
                "p",
                { className: MUTED_BODY_CLASS },
                "Native assistant turns were not observed for this session. Turn timing is recorded only when an authorized browser lifecycle observer is active; MCP tool calls are not equated to assistant turns."
            )
        );
    }
    return panel(
        "Browser-observed native turns",
        React.createElement<DataTableProperties<NativeObservedTurn>>(DataTable, {
            data: turns,
            columns: [
                {
                    id: "turnKey",
                    header: "Turn",
                    cell: ({ row: { original: turn } }) => turn.turnKey,
                    meta: { weight: 210, align: "tokens" }
                },
                {
                    id: "started",
                    header: "Started",
                    cell: ({ row: { original: turn } }) => React.createElement(InstantDisplay, { value: turn.startedAt, label: "Started" }),
                    meta: { weight: 160, align: "tokens" }
                },
                {
                    id: "ended",
                    header: "Ended",
                    cell: ({ row: { original: turn } }) => React.createElement(InstantDisplay, { value: turn.endedAt, label: "Ended" }),
                    meta: { weight: 160, align: "tokens" }
                },
                {
                    id: "duration",
                    header: "Duration",
                    cell: ({ row: { original: turn } }) => `${Math.round(turn.durationMs / 100) / 10}s`,
                    meta: { weight: 90, align: "tokens" }
                },
                {
                    id: "interTurn",
                    header: "Inter-turn",
                    cell: ({ row: { original: turn } }) =>
                        turn.interTurnMs === null ? NOT_OBSERVED_LABEL : `${Math.round(turn.interTurnMs / 100) / 10}s`,
                    meta: { weight: 100, align: "tokens" }
                },
                {
                    id: "outcome",
                    header: "Outcome",
                    cell: ({ row: { original: turn } }) => React.createElement(Tag, { children: turn.outcome }),
                    meta: { weight: 110, align: "tokens" }
                },
                {
                    id: "goal",
                    header: "Goal",
                    cell: ({ row: { original: turn } }) =>
                        turn.goalId
                            ? React.createElement(
                                  NavigationLink,
                                  {
                                      href: `/usage?${new URLSearchParams({ goalId: turn.goalId })}`,
                                      className: ACTION_LINK_CLASS
                                  },
                                  turn.goalId.slice(0, 8)
                              )
                            : NOT_OBSERVED_LABEL,
                    meta: { weight: 100, align: "tokens" }
                }
            ],
            keyExtractor: (turn) => turn.turnKey,
            emptyMessage: "No browser-observed native turn was recorded.",
            label: "Browser-observed native turns"
        })
    );
}

function renderThreads(report: SessionDiagnosticsReport, state: SessionDiagnosticsViewState): React.JSX.Element {
    const selected = state.threadId ? report.threads.filter((thread) => thread.id === state.threadId) : report.threads;
    const thread = selected[0] ?? null;
    const threadLinks = [
        React.createElement(
            NavigationLink,
            {
                key: "all",
                href: sessionViewHref(state, { threadId: undefined, itemsOffset: 0 }),
                className: ACTION_LINK_CLASS,
                "aria-current": state.threadId === undefined ? "page" : undefined
            },
            "All threads"
        ),
        ...report.threads.map((entry) =>
            React.createElement(
                NavigationLink,
                {
                    key: entry.id,
                    href: sessionViewHref(state, { threadId: entry.id, itemsOffset: 0 }),
                    className: ACTION_LINK_CLASS,
                    "aria-current": state.threadId === entry.id ? "page" : undefined
                },
                entry.nickname ?? entry.id
            )
        )
    ];
    const threadContent =
        thread === null
            ? React.createElement(
                  "p",
                  { className: MUTED_BODY_CLASS },
                  report.acpPins && report.acpPins.length > 0
                      ? "No Codex rollout thread was observed; delegated ACP child sessions are listed on Overview and Router Requests."
                      : "No thread was observed for this session."
              )
            : renderSelectedThreadPanels(thread, report, state);
    return React.createElement(
        "div",
        { className: PAGE_SECTION_STACK_CLASS },
        report.nativeSession ? renderNativeObservedTurnsPanel(report.nativeSession.observedTurns) : null,
        report.threads.length > 0
            ? React.createElement("nav", { "aria-label": "Thread filter", className: "flex flex-wrap gap-3" }, ...threadLinks)
            : null,
        threadContent
    );
}

/*
------------------------------------------------------------------
*/
/*
Failures & Hooks.
*/
/*
------------------------------------------------------------------
*/

interface RouterFailureRow {
    readonly key: string;
    readonly at: string;
    readonly thread: string;
    readonly provider: string;
    readonly status: number | null;
    readonly failureClass: string;
}

interface FailureRow {
    readonly key: string;
    readonly at: string;
    readonly thread: string;
    readonly tool: string;
    readonly category: ToolFailureCategory;
    readonly detail: string;
    readonly input: string;
}

function failureRows(report: SessionDiagnosticsReport): FailureRow[] {
    const rows: FailureRow[] = [];
    for (const thread of report.threads) {
        for (const failure of thread.toolFailures) {
            rows.push({
                key: `${thread.id}:${failure.callId}:${failure.at}`,
                at: failure.at,
                thread: thread.nickname ?? thread.id,
                tool: failure.tool,
                category: failure.category ?? "other",
                detail: failure.detail,
                input: failure.input ?? ""
            });
        }
    }
    return rows;
}

function failureAtColumn<Row extends { readonly at: string }>(): ColumnDef<DataTableFeatures, Row, unknown> {
    return {
        id: "at",
        header: TIME_UTC_HEADER,
        cell: ({ row: { original: row } }) =>
            React.createElement(InstantDisplay, {
                value: row.at,
                label: "Request time"
            }),
        meta: { weight: 170, align: "tokens" }
    };
}

function failureColumns(): readonly ColumnDef<DataTableFeatures, FailureRow, unknown>[] {
    return [
        failureAtColumn<FailureRow>(),
        {
            id: "thread",
            header: "Thread",
            cell: ({ row: { original: row } }) => row.thread,
            meta: { weight: 160, align: "tokens" }
        },
        {
            id: "tool",
            header: "Tool",
            cell: ({ row: { original: row } }) => row.tool,
            meta: { weight: 110, align: "tokens" }
        },
        {
            id: "category",
            header: "Category",
            cell: ({ row: { original: row } }) => React.createElement(Tag, { children: row.category }),
            meta: { weight: 150, align: "tokens" }
        },
        {
            id: "detail",
            header: "Detail",
            cell: ({ row: { original: row } }) => row.detail,
            meta: { weight: 320, align: "tokens" }
        },
        {
            id: "input",
            header: "Sanitized input",
            cell: ({ row: { original: row } }) => row.input,
            meta: { weight: 240, align: "tokens" }
        }
    ];
}

function routerFailureColumns(): readonly ColumnDef<DataTableFeatures, RouterFailureRow, unknown>[] {
    return [
        failureAtColumn<RouterFailureRow>(),
        {
            id: "thread",
            header: "Thread",
            cell: ({ row: { original: row } }) => row.thread,
            meta: { weight: 200, align: "tokens" }
        },
        {
            id: "provider",
            header: "Provider",
            cell: ({ row: { original: row } }) => row.provider,
            meta: { weight: 120, align: "tokens" }
        },
        {
            id: "status",
            header: "Status",
            cell: ({ row: { original: row } }) => (row.status === null ? NOT_OBSERVED_LABEL : String(row.status)),
            meta: { weight: 80, align: "tokens" }
        },
        {
            id: "class",
            header: "Failure class",
            cell: ({ row: { original: row } }) => row.failureClass,
            meta: { weight: 220, align: "tokens" }
        }
    ];
}

function bridgeAlertElement(alert: SessionDiagnosticsReport["bridgeAlerts"][number]): React.JSX.Element {
    const samples = alert.samples.map((sample, index) =>
        React.createElement("p", { key: `${alert.file}:${index}`, className: MUTED_BODY_CLASS }, sample)
    );
    return React.createElement(
        "div",
        { key: alert.file, className: "flex flex-col gap-1" },
        React.createElement("p", { className: MUTED_META_CLASS }, `${alert.file}: ${alert.count} matching line(s)`),
        ...samples
    );
}

function bridgeAlertsPanel(bridgeAlerts: SessionDiagnosticsReport["bridgeAlerts"]): React.JSX.Element {
    const content =
        bridgeAlerts.length === 0
            ? React.createElement("p", { className: MUTED_BODY_CLASS }, "No bridge log line reported a problem in the observed tail.")
            : React.createElement("div", { className: PANEL_CONTENT_STACK_CLASS }, ...bridgeAlerts.map(bridgeAlertElement));
    return panel("Bridge log alerts", content);
}

function renderFailures(report: SessionDiagnosticsReport, spans: UsageSessionEvidence | null, state: SessionDiagnosticsViewState): React.JSX.Element {
    const allRows = failureRows(report);
    const rows = state.failureCategory ? allRows.filter((row) => row.category === state.failureCategory) : allRows;
    const categoryLinks = [
        React.createElement(
            NavigationLink,
            {
                key: "all",
                href: sessionViewHref(state, { failureCategory: undefined }),
                className: ACTION_LINK_CLASS,
                "aria-current": state.failureCategory === undefined ? "page" : undefined
            },
            "All categories"
        ),
        ...TOOL_FAILURE_CATEGORIES.filter((category) => allRows.some((row) => row.category === category)).map((category) =>
            React.createElement(
                NavigationLink,
                {
                    key: category,
                    href: sessionViewHref(state, { failureCategory: category }),
                    className: ACTION_LINK_CLASS,
                    "aria-current": state.failureCategory === category ? "page" : undefined
                },
                category
            )
        )
    ];
    const routerFailures = report.router.flatMap((summary) =>
        summary.failures.map((failure) => ({
            key: `${summary.thread}:${failure.requestId}:${failure.at}`,
            at: failure.at,
            thread: summary.thread,
            provider: failure.provider ?? NOT_OBSERVED_LABEL,
            status: failure.status ?? null,
            failureClass: failure.failureClass ?? NOT_OBSERVED_LABEL
        }))
    );
    const mcpErrorSpans = (spans?.spans ?? []).filter((span) => span.operationName === "execute_tool" && span.statusCode === "ERROR");
    const failedTasks = (report.delegatedTasks ?? []).filter(
        (task) => task.status === "failed" || task.status === "cancelled" || task.allocationUnavailable || task.allocationLimited
    );
    const toolFailureTable = React.createElement<DataTableProperties<FailureRow>>(DataTable, {
        data: rows,
        columns: failureColumns(),
        keyExtractor: (row) => row.key,
        emptyMessage: NO_FAILURES_MESSAGE,
        label: "Tool failures"
    });
    const routerFailureTable = React.createElement<DataTableProperties<RouterFailureRow>>(DataTable, {
        data: routerFailures,
        columns: routerFailureColumns(),
        keyExtractor: (row) => row.key,
        emptyMessage: "No router request failed for this session.",
        label: "Router failures"
    });
    const bridgeAlerts = bridgeAlertsPanel(report.bridgeAlerts);

    return React.createElement(
        "div",
        { className: PAGE_SECTION_STACK_CLASS },
        React.createElement(
            "nav",
            {
                "aria-label": "Failure category filter",
                className: "flex flex-wrap gap-3"
            },
            ...categoryLinks
        ),
        mcpErrorSpans.length > 0
            ? panel(
                  "Direct MCP call failures",
                  React.createElement<DataTableProperties<UsageSessionSpanSummary>>(DataTable, {
                      data: mcpErrorSpans,
                      columns: [
                          {
                              id: "time",
                              header: TIME_UTC_HEADER,
                              cell: ({ row: { original: span } }) => React.createElement(InstantDisplay, { value: span.timestamp, label: "Time" }),
                              meta: { weight: 170, align: "tokens" }
                          },
                          {
                              id: "tool",
                              header: "Tool",
                              cell: ({ row: { original: span } }) => span.toolName ?? span.operationName,
                              meta: { weight: 220, align: "tokens" }
                          },
                          {
                              id: "role",
                              header: "Role",
                              cell: ({ row: { original: span } }) => span.role ?? NOT_OBSERVED_LABEL,
                              meta: { weight: 100, align: "tokens" }
                          },
                          {
                              id: "status",
                              header: "Status",
                              cell: ({ row: { original: span } }) => React.createElement(Tag, { children: span.statusCode }),
                              meta: { weight: 100, align: "tokens" }
                          }
                      ],
                      keyExtractor: (span) => span.spanId,
                      emptyMessage: "No direct MCP call failed.",
                      label: "Direct MCP call failures"
                  })
              )
            : null,
        failedTasks.length > 0
            ? panel(
                  "Failed or blocked delegated tasks",
                  React.createElement<DataTableProperties<SessionDelegatedTaskEvidence>>(DataTable, {
                      data: failedTasks,
                      columns: [
                          {
                              id: "taskId",
                              header: "Task",
                              cell: ({ row: { original: task } }) =>
                                  React.createElement(
                                      NavigationLink,
                                      {
                                          href: `/usage?${new URLSearchParams({ taskId: task.taskId })}`,
                                          className: ACTION_LINK_CLASS
                                      },
                                      task.taskId
                                  ),
                              meta: { weight: 180, align: "tokens" }
                          },
                          {
                              id: "role",
                              header: "Role",
                              cell: ({ row: { original: task } }) => task.role,
                              meta: { weight: 100, align: "tokens" }
                          },
                          {
                              id: "status",
                              header: "Status",
                              cell: ({ row: { original: task } }) => React.createElement(Tag, { children: task.status.replaceAll("_", " ") }),
                              meta: { weight: 120, align: "tokens" }
                          },
                          {
                              id: "updated",
                              header: "Updated",
                              cell: ({ row: { original: task } }) => React.createElement(InstantDisplay, { value: task.updatedAt, label: "Updated" }),
                              meta: { weight: 170, align: "tokens" }
                          }
                      ],
                      keyExtractor: (task) => task.taskId,
                      emptyMessage: "No delegated task failed.",
                      label: "Failed delegated tasks"
                  })
              )
            : null,
        panel("Tool failures", toolFailureTable),
        panel("Router failures", routerFailureTable),
        bridgeAlerts
    );
}

/*
------------------------------------------------------------------
*/
/*
Router Requests.
*/
/*
------------------------------------------------------------------
*/

function renderRequests(report: SessionDiagnosticsReport, state: SessionDiagnosticsViewState): React.JSX.Element {
    const routerEventsPanel = panel(
        "Router events",
        React.createElement(
            "div",
            { className: PANEL_CONTENT_STACK_CLASS },
            React.createElement<DataTableProperties<SessionRouterEventRow>>(DataTable, {
                data: report.eventsPage.items,
                columns: [
                    {
                        id: "at",
                        header: TIME_UTC_HEADER,
                        cell: ({ row: { original: event } }) =>
                            React.createElement(InstantDisplay, {
                                value: event.at,
                                label: "Event time"
                            }),
                        meta: { weight: 170, align: "tokens" }
                    },
                    {
                        id: "phase",
                        header: "Phase",
                        cell: ({ row: { original: event } }) => event.phase,
                        meta: { weight: 120, align: "tokens" }
                    },
                    {
                        id: "provider",
                        header: "Provider",
                        cell: ({ row: { original: event } }) => event.provider ?? NOT_OBSERVED_LABEL,
                        meta: { weight: 120, align: "tokens" }
                    },
                    {
                        id: "model",
                        header: "Model",
                        cell: ({ row: { original: event } }) => event.model ?? NOT_OBSERVED_LABEL,
                        meta: { weight: 140, align: "tokens" }
                    },
                    {
                        id: "outcome",
                        header: "Outcome",
                        cell: ({ row: { original: event } }) => event.outcome ?? NOT_OBSERVED_LABEL,
                        meta: { weight: 110, align: "tokens" }
                    },
                    {
                        id: "elapsed",
                        header: "Elapsed (ms)",
                        cell: ({ row: { original: event } }) => (event.elapsedMs === null ? NOT_OBSERVED_LABEL : String(event.elapsedMs)),
                        meta: { weight: 110, align: "tokens" }
                    }
                ],
                keyExtractor: (event: SessionRouterEventRow) => `${event.at}:${event.requestId}:${event.phase}`,
                emptyMessage: NO_EVENTS_MESSAGE,
                label: "Router events"
            }),
            React.createElement(Pagination, {
                label: "Router events",
                offset: report.eventsPage.offset,
                limit: report.eventsPage.limit,
                total: report.eventsPage.total,
                hrefForOffset: (offset) => sessionViewHref(state, { eventsOffset: offset })
            })
        )
    );
    return React.createElement(
        "div",
        { className: PAGE_SECTION_STACK_CLASS },
        panel(
            "Per-thread router summary",
            React.createElement<DataTableProperties<SessionRouterSummary>>(DataTable, {
                data: report.router,
                columns: [
                    {
                        id: "thread",
                        header: "Thread",
                        cell: ({ row: { original: summary } }) => summary.thread,
                        meta: { weight: 220, align: "tokens" }
                    },
                    {
                        id: "matched",
                        header: "Match",
                        cell: ({ row: { original: summary } }) => summary.matchedBy,
                        meta: { weight: 120, align: "tokens" }
                    },
                    {
                        id: "requests",
                        header: "Requests",
                        cell: ({ row: { original: summary } }) => String(summary.requests),
                        meta: { weight: 90, align: "tokens" }
                    },
                    {
                        id: "providers",
                        header: "Provider sequence",
                        cell: ({ row: { original: summary } }) => routerProviderLabel(summary),
                        meta: { weight: 220, align: "tokens" }
                    },
                    {
                        id: "failures",
                        header: "Failures",
                        cell: ({ row: { original: summary } }) => String(summary.failures.length),
                        meta: { weight: 90, align: "tokens" }
                    },
                    {
                        id: "skipped",
                        header: "Skipped",
                        cell: ({ row: { original: summary } }) => String(summary.skipped?.length ?? 0),
                        meta: { weight: 90, align: "tokens" }
                    },
                    {
                        id: "retries",
                        header: "Retries",
                        cell: ({ row: { original: summary } }) => String(summary.retries ?? 0),
                        meta: { weight: 80, align: "tokens" }
                    },
                    {
                        id: "exhaustion",
                        header: "Exhaustion waits",
                        cell: ({ row: { original: summary } }) => String(summary.exhaustionWaits?.count ?? 0),
                        meta: { weight: 120, align: "tokens" }
                    },
                    {
                        id: "transport",
                        header: "Transport errors",
                        cell: ({ row: { original: summary } }) => String(summary.transportErrors ?? 0),
                        meta: { weight: 120, align: "tokens" }
                    }
                ],
                keyExtractor: (summary) => summary.thread,
                emptyMessage: "No router request was observed for this session.",
                label: "Router summary"
            })
        ),
        routerEventsPanel
    );
}

/*
------------------------------------------------------------------
*/
/*
OTel Spans.
*/
/*
------------------------------------------------------------------
*/

function spanColumns(): readonly ColumnDef<DataTableFeatures, UsageSessionSpanSummary, unknown>[] {
    return [
        {
            id: "time",
            header: TIME_UTC_HEADER,
            cell: ({ row: { original: span } }) =>
                React.createElement(InstantDisplay, {
                    value: span.timestamp,
                    label: "Span time"
                }),
            meta: { weight: 180, align: "tokens" }
        },
        {
            id: "operation",
            header: "Operation",
            cell: ({ row: { original: span } }) => span.toolName ?? span.operationName,
            meta: { weight: 180, align: "tokens" }
        },
        {
            id: "goal",
            header: "Goal",
            cell: ({ row: { original: span } }) =>
                span.goalId
                    ? React.createElement(
                          NavigationLink,
                          {
                              href: `/usage?${new URLSearchParams({ goalId: span.goalId })}`,
                              className: ACTION_LINK_CLASS
                          },
                          span.goalId
                      )
                    : NOT_OBSERVED_LABEL,
            meta: { weight: 180, align: "tokens" }
        },
        {
            id: "provider",
            header: "Provider",
            cell: ({ row: { original: span } }) => span.provider ?? NOT_OBSERVED_LABEL,
            meta: { weight: 110, align: "tokens" }
        },
        {
            id: "role",
            header: "Role",
            cell: ({ row: { original: span } }) => span.role ?? NOT_OBSERVED_LABEL,
            meta: { weight: 100, align: "tokens" }
        },
        {
            id: "input",
            header: "Input",
            cell: ({ row: { original: span } }) => (span.inputTokens === null ? NOT_OBSERVED_LABEL : COUNT_FORMATTER.format(span.inputTokens)),
            meta: { weight: 90, align: "tokens" }
        },
        {
            id: "output",
            header: "Output",
            cell: ({ row: { original: span } }) => (span.outputTokens === null ? NOT_OBSERVED_LABEL : COUNT_FORMATTER.format(span.outputTokens)),
            meta: { weight: 90, align: "tokens" }
        },
        {
            id: "cost",
            header: "Cost",
            cell: ({ row: { original: span } }) => (span.costUsd === null ? NOT_OBSERVED_LABEL : COST_FORMATTER.format(span.costUsd)),
            meta: { weight: 100, align: "tokens" }
        }
    ];
}

function renderSpans(
    state: SessionDiagnosticsViewState,
    spans: UsageSessionEvidence | null,
    spansFailure: SessionDiagnosticsFailure | null,
    childUsage: SessionChildUsageSummary | null | undefined,
    spanHrefFor: (offset: number) => string
): React.JSX.Element {
    const childLinks =
        childUsage && childUsage.children.length > 0
            ? React.createElement(
                  "div",
                  { className: "flex flex-wrap items-center gap-3" },
                  React.createElement("span", { className: MUTED_META_CLASS }, "Delegated child spans:"),
                  ...childUsage.children.map((child) =>
                      React.createElement(
                          NavigationLink,
                          {
                              key: child.sessionId,
                              href: childSessionHref(state, child.sessionId, "spans"),
                              className: ACTION_LINK_CLASS
                          },
                          `${child.sessionId} (${child.spanCount === null ? NOT_OBSERVED_LABEL : count(child.spanCount)})`
                      )
                  )
              )
            : null;
    if (spansFailure !== null) {
        return React.createElement(
            "div",
            { className: "flex flex-col gap-4" },
            childLinks,
            React.createElement("p", { className: CALLOUT_ERROR_CLASS, role: "status" }, spansFailure.message)
        );
    }
    if (spans === null) {
        return React.createElement(
            "div",
            { className: "flex flex-col gap-4" },
            childLinks,
            React.createElement("p", { className: MUTED_BODY_CLASS }, "The telemetry store reported no span evidence for this session.")
        );
    }
    const total = spans.total ?? spans.spans.length;
    const columns = spanColumns();
    return React.createElement(
        "div",
        { className: "flex flex-col gap-4" },
        childLinks,
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center gap-3" },
            React.createElement("span", { className: MUTED_META_CLASS }, `Page size: ${state.spanLimit}`),
            ...[50, 100, 200].map((size) =>
                React.createElement(
                    NavigationLink,
                    {
                        key: String(size),
                        href: sessionViewHref(state, {
                            spanLimit: size,
                            spanOffset: 0
                        }),
                        className: ACTION_LINK_CLASS,
                        "aria-current": state.spanLimit === size ? "page" : undefined
                    },
                    String(size)
                )
            ),
            React.createElement("span", { className: MUTED_META_CLASS }, "Sort:"),
            ...(["desc", "asc"] as const).map((sort) =>
                React.createElement(
                    NavigationLink,
                    {
                        key: sort,
                        href: sessionViewHref(state, { spanSort: sort, spanOffset: 0 }),
                        className: ACTION_LINK_CLASS,
                        "aria-current": state.spanSort === sort ? "page" : undefined
                    },
                    sort === "desc" ? "Newest first" : "Oldest first"
                )
            )
        ),
        React.createElement(
            "div",
            { className: LIST_PANEL_CLASS },
            React.createElement<DataTableProperties<UsageSessionSpanSummary>>(DataTable, {
                data: spans.spans,
                columns,
                keyExtractor: (span) => span.spanId,
                emptyMessage: NO_SPANS_MESSAGE,
                label: "Session spans"
            })
        ),
        React.createElement(Pagination, {
            label: "Spans",
            offset: state.spanOffset,
            limit: state.spanLimit,
            total,
            hrefForOffset: spanHrefFor
        })
    );
}

/*
------------------------------------------------------------------
*/
/*
The view.
*/
/*
------------------------------------------------------------------
*/

export function SessionDiagnosticsView({
    state,
    report,
    diagnosticsFailure,
    spans,
    spansFailure,
    childUsage,
    spanHrefFor,
    task
}: SessionDiagnosticsViewProperties): React.JSX.Element {
    const body = ((): React.JSX.Element => {
        if (diagnosticsFailure !== null) {
            return React.createElement("p", { className: CALLOUT_ERROR_CLASS, role: "status" }, diagnosticsFailure.message);
        }
        if (report === null) {
            return React.createElement("p", { className: MUTED_BODY_CLASS }, "The session diagnostics could not be read.");
        }
        const hasExtendedEvidence =
            report.threads.length > 0 ||
            (report.acpPins?.length ?? 0) > 0 ||
            (report.delegatedTasks?.length ?? 0) > 0 ||
            (report.peerRequests?.length ?? 0) > 0 ||
            (report.linkedGoals?.length ?? 0) > 0 ||
            (report.changeAttribution !== undefined &&
                (report.changeAttribution.inclusive.commits > 0 || report.changeAttribution.inclusive.mutationEvents > 0)) ||
            (report.nativeSession?.observedTurns?.length ?? 0) > 0 ||
            report.router.length > 0 ||
            (spans !== null && ((spans.total ?? spans.spans.length) > 0 || spans.spans.length > 0));
        if (!hasExtendedEvidence && state.tab !== "spans" && state.tab !== "changes" && report.nativeSession) {
            return React.createElement(
                "div",
                { className: PANEL_CONTENT_STACK_CLASS },
                renderNativeSummaryGrid(report.nativeSession),
                React.createElement(
                    "p",
                    { className: MUTED_BODY_CLASS },
                    "Native session lifecycle was observed. Transcript, per-turn usage and managed router diagnostics are not observed for this session."
                )
            );
        }
        switch (state.tab) {
            case "changes": {
                return React.createElement(ChangeAttributionPanel, {
                    report: report.changeAttribution ?? null,
                    title: "File-change & commit attribution",
                    showLineageBreakdown: true,
                    showEvidenceTable: true,
                    range: state.range,
                    ...(state.customRange !== undefined && { customRange: state.customRange }),
                    pageHrefFor: (offset: number) =>
                        sessionViewHref(state, {
                            tab: "changes",
                            changesOffset: offset
                        })
                });
            }
            case "threads": {
                return renderThreads(report, state);
            }
            case "failures": {
                return renderFailures(report, spans, state);
            }
            case "requests": {
                return renderRequests(report, state);
            }
            case "spans": {
                return renderSpans(state, spans, spansFailure, childUsage, spanHrefFor);
            }
            default: {
                return React.createElement(
                    "div",
                    { className: PAGE_SECTION_STACK_CLASS },
                    ...renderOverview(report, spans, spansFailure, childUsage, state)
                );
            }
        }
    })();

    return React.createElement(
        "div",
        { className: PAGE_SECTION_STACK_CLASS, "data-session-diagnostics": "true" },
        task === null || task === undefined ? null : renderTaskScopePanel(task, state),
        report === null
            ? React.createElement("div")
            : React.createElement(
                  "div",
                  { className: PANEL_CONTENT_STACK_CLASS },
                  ...renderScopeHeader(state, report),
                  renderContextHeader(report),
                  ...renderAlerts(report)
              ),
        React.createElement(TabNav, {
            navLabel: "Session diagnostics",
            basePath: "/usage",
            tabs: SESSION_TABS.map((tab) => ({ id: tab.id, label: tab.label })),
            activeTabId: state.tab,
            hrefFor: (tabId: string) =>
                sessionViewHref(state, {
                    tab: tabId,
                    spanOffset: tabId === "spans" ? state.spanOffset : undefined,
                    eventsOffset: tabId === "requests" ? state.eventsOffset : undefined,
                    itemsOffset: tabId === "threads" ? state.itemsOffset : undefined,
                    changesOffset: tabId === "changes" ? state.changesOffset : undefined
                })
        }),
        body
    );
}
