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
    clientVersionLabel,
    clientVersionSourceLabel,
    CODEX_ROUTER_MODEL_PROVIDER,
    compareStrings,
    type DelegatedTaskEvidence,
    formatClientSurface,
    hasClientVersionChannel,
    isClientOwnBuild,
    isNativeToolCallInFlight,
    type NativeInvocationEvidence,
    type NativeObservedTurn,
    type NativeObservedTurnsStatus,
    type NativeTranscriptEvidence,
    type NativeTranscriptTurnsEvidence,
    type NativeTurnBoundary,
    type NativeTurnOrigin,
    type NativeTurnSegment,
    type SessionDelegatedTaskEvidence,
    type SessionDiagnosticsReport,
    type SessionLinkedGoalEvidence,
    type SessionNativeUsageAggregate,
    type SessionPeerRequestEvidence,
    type SessionRouterEventRow,
    type SessionRouterSummary,
    type SessionThreadItem,
    type SessionThreadPromptOverhead,
    type SessionThreadTrace,
    type TaskFailureKind,
    TOOL_FAILURE_CATEGORIES,
    type ToolFailureCategory,
    type UsageCustomRange,
    type UsageGoalMcpCallEvidence,
    type UsageSessionBreakdown,
    type UsageSessionEvidence,
    type UsageSessionSkillReadRow,
    type UsageSessionSpanSummary,
    type UsageSessionToolCallRow
} from "@simulatorlife/autodev-core";
import { type ColumnDef } from "@tanstack/react-table";
import React from "react";

import { StatCard } from "../../components/cards/StatCard.ts";
import { BarChart, type BarChartDatum, CHART_PALETTE } from "../../components/charts/BarChart.ts";
import { FacetLinks } from "../../components/filters/FacetLinks.ts";
import { CALLOUT_ERROR_CLASS, CALLOUT_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PAGE_SECTION_STACK_CLASS } from "../../components/layout/PageBody.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { Pagination } from "../../components/navigation/Pagination.ts";
import { DetailGrid, DetailValue, StatGrid } from "../../components/panels/DetailGrid.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_VALUE } from "../../components/status/StatusBadge.ts";
import { Tag } from "../../components/status/Tag.ts";
import { DataTable, type DataTableFeatures, type DataTableProperties, ROLE_COLUMN_META } from "../../components/tables/DataTable.ts";
import { toolNameSegments } from "../../components/tables/PathText.ts";
import { TabNav } from "../../components/tabs/Tabs.ts";
import { CopyTextButton } from "../../components/ui/CopyTextButton.ts";
import { formatDurationMs } from "../../components/ui/duration.ts";
import { InlineDisplayToggle } from "../../components/ui/InlineDisplayToggle.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { measureRepresentations, type MeasureUnit } from "../../components/ui/measure.ts";
import { formatCostUsd } from "../../components/ui/metrics.ts";
import { ACTION_LINK_CLASS, MUTED_BODY_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { WorkspaceCheckouts } from "../../components/WorkspaceCheckouts.ts";
import { type ObservedProjectCatalog, recordedWorkspaceLabel, unavailableObservedProjectCatalog } from "../../lib/observed-project-context.ts";
import {
    agentDetailHref,
    mcpDetailHref,
    mcpToolPath,
    modelPath,
    providerPath,
    skillDetailHref,
    USAGE_SPAN_PAGE_SIZES,
    type UsageDetailScope,
    usageScopeHref
} from "../../lib/routes.ts";
import { ChangeAttributionPanel } from "./ChangeAttributionPanel.ts";
import { spanTotals } from "./task-window.ts";

/**
The facet value that stands for no narrowing; it never reaches the address.
*/
const ALL_FACET = "all";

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
A tight column of a panel's own lines: a value above its own detail.
*/
const FLEX_COLUMN_GAP_CLASS = "flex flex-col gap-1";

/**
The panel title for the goals a session is associated with.
*/
const LINKED_GOALS_TITLE = "Associated goals";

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
    /**
    The pin's transport; null for a child known only from its delegated task.
    */
    readonly transport: string | null;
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
    readonly isBrowserTransportOnly: boolean;
    readonly children: readonly SessionChildUsageEntry[];
}

export interface SessionLinkedGoalMcpUsageEntry {
    readonly evidence: UsageGoalMcpCallEvidence;
    readonly unavailableMessage: string | null;
}

export interface SessionLinkedGoalMcpUsageSummary {
    readonly entries: ReadonlyMap<string, SessionLinkedGoalMcpUsageEntry>;
    readonly unqueriedGoals: number;
}

export interface SessionDiagnosticsViewProperties {
    readonly state: SessionDiagnosticsViewState;
    readonly report: SessionDiagnosticsReport | null;
    readonly diagnosticsFailure: SessionDiagnosticsFailure | null;
    readonly spans: UsageSessionEvidence | null;
    readonly spansFailure: SessionDiagnosticsFailure | null;
    readonly childUsage?: SessionChildUsageSummary | null;
    readonly goalMcpUsage?: SessionLinkedGoalMcpUsageSummary | null;
    readonly observedProjectCatalog?: ObservedProjectCatalog | undefined;
    readonly spanHrefFor: (offset: number) => string;
    /**
  The delegated task's own record, when the page answers for a task.
  */
    readonly task?: DelegatedTaskEvidence | null;
    /**
  The start of the period the session's tool calls were read for.
  */
    readonly spansSince?: string | undefined;
}

const COUNT_FORMATTER = new Intl.NumberFormat("en-US", {
    maximumFractionDigits: 0
});
const TOKEN_FORMATTER = new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 1
});
const NO_FAILURES_MESSAGE = "No tool call failed in this session.";
const NO_EVENTS_MESSAGE = "No router event was recorded for this session in the router logs.";
const NO_ITEMS_MESSAGE = "No rollout item was recorded for this session.";
const NO_SPANS_MESSAGE = "No span was recorded for this session in the telemetry store.";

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

function skillReadList(reads: readonly ThreadSkillRead[]): React.ReactNode {
    if (reads.length === 0) return NOT_OBSERVED_VALUE;
    return React.createElement(
        "span",
        { className: "flex flex-wrap gap-x-1" },
        ...reads.flatMap((read, index) => [
            index === 0 ? null : React.createElement("span", { key: `separator-${read.skill}` }, ", "),
            skillReadCell(read.skill, skillReadLabel(read), read.skill)
        ])
    );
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
            cell: ({ row: { original: usage } }) => React.createElement(EntityLink, { href: skillDetailHref(usage.skill) }, usage.skill),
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

/**
A part of a whole, as a whole-number percentage.
*/
function percentOf(part: number, whole: number): string {
    return `${Math.round((part / whole) * 100)}%`;
}

function percent(value: number | null): string {
    return value === null ? NOT_OBSERVED_LABEL : `${value}%`;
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

function goalIdentifierLink(goalId: string): React.JSX.Element {
    const href = `/usage?${new URLSearchParams({ goalId })}`;
    return React.createElement(
        "span",
        { className: "inline-flex flex-wrap items-center gap-2" },
        React.createElement(NavigationLink, { href, className: ACTION_LINK_CLASS }, goalId.slice(0, 8)),
        React.createElement(CopyTextButton, { value: goalId, label: "goal ID" }),
        React.createElement(CopyTextButton, { value: href, label: "goal link", absoluteUrl: true })
    );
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

The header names the session the page is about: its identity, its
workspace, its threads and its lifecycle. It does not report how the
operator's id reached that session -- the search field still holds the id
the page is scoped to, and a page that names what it found has nothing to
add by explaining what it matched.
*/
/*
------------------------------------------------------------------
*/

function scopedSessionPin(report: SessionDiagnosticsReport): AcpPinRecord | undefined {
    const id = report.scope?.kind === "task" ? report.scope.workerSession : report.requestedId;
    return report.acpPins?.find((pin) => pin.sessionId === id || pin.acpSessionId === id);
}

/**
The host session the page is about. A managed worker's report also carries the
native session that delegated it; that session's lifecycle, workspace and
missing transcript are the parent's facts, never the worker's.
*/
function ownNativeSession(report: SessionDiagnosticsReport): SessionDiagnosticsReport["nativeSession"] {
    return scopedSessionPin(report) ? undefined : report.nativeSession;
}

const NOT_APPLICABLE_LABEL = "Not applicable";

/**
The host reports no build of itself: its own contract carries none, so the
version is absent rather than merely unread.
*/
const NOT_REPORTED_LABEL = "Not reported";

/**
The OpenCLI transport drives the operator's own ChatGPT conversation: the
site confirms no model and reports no token usage, so those fields are
facts of the transport, not readings that failed to arrive.
*/
const BROWSER_TRANSPORT_UNREPORTED_LABEL = "Not reported (browser transport)";

function pinServedModel(pin: { readonly transport: string; readonly servedModel?: string | null | undefined }): React.ReactNode {
    if (pin.servedModel) return pin.servedModel;
    return pin.transport === "opencli" ? BROWSER_TRANSPORT_UNREPORTED_LABEL : NOT_OBSERVED_VALUE;
}

function pinTransportSession(pin: {
    readonly transport: string;
    readonly acpSessionId: string | null;
    readonly opencliConversationId?: string | null | undefined;
}): React.ReactNode {
    if (pin.transport !== "opencli") return pin.acpSessionId ?? NOT_OBSERVED_VALUE;
    // The Runtime records the conversation once a turn completes and starts each
    // pin at null, so null means no turn completed; only a record that predates
    // the field (undefined) leaves the conversation unobserved.
    if (pin.opencliConversationId === null) return OPENCLI_NO_COMPLETED_TURN_LABEL;
    return pin.opencliConversationId ?? NOT_OBSERVED_VALUE;
}

const OPENCLI_NO_COMPLETED_TURN_LABEL = "No completed turn";

/**
A lifecycle instant in the header, or the nearest one the source did observe,
labelled as what it is.

A ChatGPT conversation reports no start or end of its own: the gateway sees
only its tool calls. Its first and last observed activity are real
observations, so they are shown -- named as observations, never as a start
or an end the host did not report.
*/
function lifecycleInstant(
    label: string,
    value: string | undefined,
    fallback: { readonly value: string | null | undefined; readonly note: string }
): React.ReactNode {
    if (value !== undefined || !fallback.value) return React.createElement(InstantDisplay, { value, label });
    return React.createElement(
        "span",
        { className: "flex flex-col gap-0.5" },
        React.createElement(InstantDisplay, { value: fallback.value, label: fallback.note }),
        React.createElement("span", { className: MUTED_META_CLASS }, fallback.note)
    );
}

/**
What is running in the session now, from the evidence each kind of session
has: an open rollout turn, or a native session's last observed event.
*/
function liveState(report: SessionDiagnosticsReport, rootId: string | undefined, now: number): string {
    const pin = scopedSessionPin(report);
    if (pin && report.threads.length === 0) return pin.closedAt ? "Ended" : NOT_OBSERVED_LABEL;
    const native = ownNativeSession(report);
    // A rollout being written is newer evidence than a hook that fired once.
    if (report.live?.openThreads.some((thread) => thread.id === rootId) === true) return "Open turn";
    if (!native) return "Not running";
    if (native.endedAt) return "Ended";
    if (isNativeToolCallInFlight(native.lastEvent, native.lastObservedAt, now)) return "Tool call in flight";
    if (native.lastEvent === "tool_start" || native.lastEvent === "tool_stop") return "No tool call in flight";
    return NOT_OBSERVED_LABEL;
}

function scopedNativeTranscript(report: SessionDiagnosticsReport, state: SessionDiagnosticsViewState): NativeTranscriptEvidence | undefined {
    return state.scope.kind === "session" && state.threadId === undefined && report.scope?.kind !== "task" && !scopedSessionPin(report)
        ? report.nativeSession?.transcript
        : undefined;
}

function scopedNativeUsageAggregate(report: SessionDiagnosticsReport, state: SessionDiagnosticsViewState): SessionNativeUsageAggregate | undefined {
    return state.scope.kind === "session" && state.threadId === undefined && report.scope?.kind !== "task" && !scopedSessionPin(report)
        ? report.aggregates.nativeUsage
        : undefined;
}

function renderHostVersionFields(
    report: SessionDiagnosticsReport,
    transcript: NativeTranscriptEvidence | undefined,
    cliVersion: string | null | undefined
): React.JSX.Element[] {
    if (transcript?.host?.entrypoint === "claude-desktop") {
        return [
            // The Claude desktop app reports no build of its own. The
            // transcript's runtime version is the engine's, never the app's.
            React.createElement(DetailValue, { key: "app-version", label: "App version" }, NOT_REPORTED_LABEL),
            React.createElement(
                DetailValue,
                { key: "transcript-version", label: "Transcript runtime versions" },
                transcript.host.transcriptVersions.join(", ") || NOT_OBSERVED_VALUE
            )
        ];
    }
    if (report.nativeSession && !scopedSessionPin(report) && report.clientSurface !== "chatgpt") {
        // A native host's own hook contract carries no build of the host.
        return [React.createElement(DetailValue, { key: "host-version", label: clientVersionLabel(report.clientSurface) }, NOT_REPORTED_LABEL)];
    }
    return [
        React.createElement(DetailValue, { key: "client-version", label: clientVersionLabel(report.clientSurface) }, clientVersionValue(report)),
        // The engine build a rollout records is its own fact, never the
        // originating client's version.
        ...(cliVersion && cliVersion !== report.clientVersion?.version
            ? [React.createElement(DetailValue, { key: "engine-version", label: "Codex engine version" }, cliVersion)]
            : [])
    ];
}

/**
The exact version the originating client reported, with the evidence it came
from. A delegated task is read against the client that delegated it, so that
client's own evidence speaks for it. A browser chat is not a client program
with a build of its own, and a managed worker session is not the
originating client's own session.
*/
function clientVersionValue(report: SessionDiagnosticsReport): React.ReactNode {
    // A version beside a surface that does not identify the client is not the
    // client's own version, whoever reported it.
    if (report.clientVersion && isClientOwnBuild(report.clientSurface, report.clientVersion.source)) {
        return `${report.clientVersion.version} (${clientVersionSourceLabel(report.clientVersion.source)})`;
    }
    if (report.clientSurface === "chatgpt") return NOT_APPLICABLE_LABEL;
    // A task is read against the client that delegated it, so the worker's own
    // pin is no reason to read the client's version as not applicable.
    if (report.scope?.kind !== "task" && scopedSessionPin(report)) return NOT_APPLICABLE_LABEL;
    // A host that never reports a build of itself is reported as such; a
    // client that could report one but whose record carries none, and a
    // session with no observed client at all, is not observed.
    return report.clientSurface === null || hasClientVersionChannel(report.clientSurface) ? NOT_OBSERVED_VALUE : NOT_REPORTED_LABEL;
}

/**
The workspace one page is about, as its source recorded it.

A session's own verified binding comes first; otherwise the directory it ran
in, then what its host or its task recorded.
*/
function recordedWorkspace(
    report: SessionDiagnosticsReport | null | undefined,
    scope: SessionDiagnosticsViewState["scope"]["kind"],
    taskWorkspace: string | null | undefined
): string | null {
    const native = report ? ownNativeSession(report) : undefined;
    if (scope === "session" && native?.workspaceBindingObserved) return native.workspace;
    const root = report?.threads.find((thread) => thread.parentId === null);
    const pin = report ? scopedSessionPin(report) : undefined;
    return root?.cwd ?? pin?.cwd ?? native?.workspace ?? taskWorkspace ?? null;
}

function renderContextHeader(
    report: SessionDiagnosticsReport,
    now: number,
    state: SessionDiagnosticsViewState,
    workspaces: ObservedProjectCatalog
): React.JSX.Element {
    const pin = scopedSessionPin(report);
    const native = ownNativeSession(report);
    const root = report.threads.find((thread) => thread.parentId === null);
    const live = liveState(report, root?.id, now);
    const workspace = recordedWorkspace(report, state.scope.kind, null);
    const started = native
        ? (native.startedAt ?? undefined)
        : (report.threads
              .map((thread) => thread.start)
              .filter((value): value is string => typeof value === "string")
              .sort(compareStrings)[0] ?? pin?.createdAt);
    const lastRecorded = report.threads
        .map((thread) => thread.end)
        .filter((value): value is string => typeof value === "string")
        .sort(compareStrings)
        .at(-1);
    const ended = native ? (native.endedAt ?? undefined) : (lastRecorded ?? pin?.closedAt ?? undefined);
    // A Codex host's hook may fire only when the session starts, while its
    // rollout is written for as long as it works, so the later one counts.
    const lastActivity = native ? [native.lastObservedAt, lastRecorded ?? ""].sort(compareStrings).at(-1) : pin?.updatedAt;
    // A native host has no rollout threads and, for ChatGPT, no CLI: those
    // fields do not apply rather than being unobserved.
    const isNativeWithoutThreads = native !== undefined && report.threads.length === 0;
    const observedThreads = pin && report.threads.length === 0 ? NOT_OBSERVED_VALUE : String(report.aggregates.threadCount);
    const transcript = scopedNativeTranscript(report, state);
    return React.createElement(
        DetailGrid,
        { columns: 3 },
        React.createElement(DetailValue, { label: "Session" }, report.rootSessionId ?? report.requestedId),
        React.createElement(DetailValue, { label: "Workspace" }, workspaceCell(workspace, workspaces)),
        React.createElement(DetailValue, { label: "Threads" }, isNativeWithoutThreads ? NOT_APPLICABLE_LABEL : observedThreads),
        React.createElement(
            DetailValue,
            { label: "Started" },
            lifecycleInstant("Started", started, { value: native?.firstObservedAt, note: "First activity" })
        ),
        React.createElement(
            DetailValue,
            { label: "Ended" },
            ended === undefined && lastActivity !== undefined
                ? lifecycleInstant("Ended", undefined, { value: lastActivity, note: "Last activity; no end reported" })
                : React.createElement(InstantDisplay, { value: ended, label: "Ended" })
        ),
        ...renderHostVersionFields(report, transcript, root?.cliVersion),
        React.createElement(
            DetailValue,
            { label: "Client" },
            transcript?.host?.entrypoint === "claude-desktop" ? "Claude Desktop" : formatClientSurface(report.clientSurface)
        ),
        React.createElement(DetailValue, { label: "Live" }, React.createElement(Tag, { children: live })),
        ...(pin
            ? [
                  React.createElement(DetailValue, { key: "pin-session", label: "Worker session" }, pin.sessionId),
                  React.createElement(DetailValue, { key: "pin-provider", label: "Worker provider" }, pin.provider),
                  React.createElement(DetailValue, { key: "pin-model", label: "Allocated model" }, pin.model),
                  React.createElement(DetailValue, { key: "served-model", label: "Provider-confirmed model" }, pinServedModel(pin))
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

This panel is the task's only owner on the page. The task's scope, its id,
its lineage and its window are stated here and nowhere else, so a reader
is never shown the same fact twice under two labels. A task-scoped page
always has the task's record: the route resolves the task before it
renders, so the panel is what states the scope.
*/
/**
Why a delegated task failed, as the coordinator classified it.
*/
const TASK_FAILURE_KIND_LABELS: Readonly<Record<TaskFailureKind, string>> = {
    startup: "executor never started",
    cleanup: "cleanup unverified",
    turn: "turn did not finish",
    cancelled: "cancelled",
    generation_lost: "Router generation lost"
};

/**
How long the task ran before its worker first did something. Records that
start after the task did may have lost an earlier occurrence, so the time is
then an upper bound.

The records are kept per worker session. An occurrence from before this task
belongs to an earlier one and hides this task's own; one from after the task
ended means this task had none.
*/
function firstOccurrenceValue(task: DelegatedTaskEvidence, firstAt: string | null, recordedSince: string | null | undefined): string {
    const startedMs = Date.parse(task.createdAt);
    const isStartCovered = typeof recordedSince === "string" && Date.parse(recordedSince) <= startedMs;
    const firstMs = firstAt === null ? null : Date.parse(firstAt);
    if (firstMs !== null && firstMs < startedMs) return NOT_OBSERVED_LABEL;
    const isAfterTask = firstMs !== null && task.endedAt !== null && firstMs > Date.parse(task.endedAt);
    if (firstMs === null || isAfterTask) return isStartCovered ? "None recorded" : NOT_OBSERVED_LABEL;
    const elapsed = formatDurationMs(firstMs - startedMs);
    return isStartCovered ? `After ${elapsed}` : `Within ${elapsed}`;
}

function firstTestRunValue(task: DelegatedTaskEvidence, spans: UsageSessionEvidence | null, since: string | undefined): string {
    if (spans?.toolCalls.status !== "observed") return NOT_OBSERVED_LABEL;
    const { rows, partial } = spans.toolCalls;
    const tests = rows.find((row) => row.server === "commands" && row.tool === "test");
    if (!tests) return partial ? NOT_OBSERVED_LABEL : firstOccurrenceValue(task, null, since);
    return tests.firstCalledAt === null ? NOT_OBSERVED_LABEL : firstOccurrenceValue(task, tests.firstCalledAt, since);
}

function firstFileChangeValue(task: DelegatedTaskEvidence, changes: SessionDiagnosticsReport["changeAttribution"]): string {
    if (!changes || changes.coverage.status === "unavailable") return NOT_OBSERVED_LABEL;
    return firstOccurrenceValue(task, changes.direct.firstMutationAt, changes.coverage.retainedSince);
}

/**
How much of the task's own time the gateway was running at least one tool
call. The rest is the model, the provider's own tools and waiting. The time
is kept per worker session, so a shared worker's cannot be split by task.
*/
function toolTimeValue(task: DelegatedTaskEvidence, spans: UsageSessionEvidence | null, since: string | undefined): string {
    const elapsedMs = spans?.toolElapsedMs ?? null;
    if (elapsedMs === null || task.sharedWorker) return NOT_OBSERVED_LABEL;
    const isStartCovered = since !== undefined && Date.parse(since) <= Date.parse(task.createdAt);
    if (!isStartCovered) return elapsedMs === 0 ? NOT_OBSERVED_LABEL : `At least ${formatDurationMs(elapsedMs)}`;
    if (task.durationMs === null || task.durationMs === 0) return formatDurationMs(elapsedMs);
    const share = Math.min(100, Math.round((elapsedMs / task.durationMs) * 100));
    return `${formatDurationMs(elapsedMs)} (${share}%)`;
}

function renderTaskScopePanel(
    task: DelegatedTaskEvidence,
    timing: { readonly firstFileChange: string; readonly firstTestRun: string; readonly tools: string },
    state: SessionDiagnosticsViewState,
    workspaces: ObservedProjectCatalog
): React.JSX.Element {
    const sessionHrefFor = (sessionId: string): string => usageScopeHref({ kind: "session", sessionId }, state, { tab: "overview" });
    const goalValue = task.goalId
        ? React.createElement(
              NavigationLink,
              { href: `/usage?${new URLSearchParams({ goalId: task.goalId })}`, className: ACTION_LINK_CLASS },
              task.goalId
          )
        : NOT_OBSERVED_VALUE;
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
    const endedValue = task.endedAt === null ? NOT_OBSERVED_VALUE : React.createElement(InstantDisplay, { value: task.endedAt, label: "Ended" });
    const durationValue = task.durationMs === null ? NOT_OBSERVED_VALUE : formatDurationMs(task.durationMs);
    const statusValue = task.failureKind
        ? `${task.status.replaceAll("_", " ")} (${TASK_FAILURE_KIND_LABELS[task.failureKind]})`
        : task.status.replaceAll("_", " ");
    const eventsValue = String(task.events.length);
    const startedValue = React.createElement(InstantDisplay, { value: task.createdAt, label: "Started" });
    // The role is a named agent with its own page, and the workspace is a
    // workspace with its own page, so both open what they name. The agent is
    // the delegated task's *target* -- the name the delegation addressed,
    // which is not necessarily a role the Console has a page for -- so it
    // stays text rather than pointing at a guessed target.
    //
    // The two values are built beside the grid rather than inside it so that
    // neither the link nor the grid is nested deeper than the call-nesting
    // limit allows.
    const roleValue = React.createElement(DetailValue, { label: "Role" }, roleCell(task.role));
    const agentValue = React.createElement(DetailValue, { label: "Agent" }, task.agent);
    const workspaceValue = React.createElement(DetailValue, { label: "Workspace" }, workspaceCell(task.workspace, workspaces));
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
            roleValue,
            agentValue,
            workspaceValue,
            // The coordinator's task record names a group only for a batch
            // delegation; a single delegated task records no group.
            React.createElement(DetailValue, { label: "Group" }, task.groupId ?? "None (single task)"),
            React.createElement(DetailValue, { label: "Goal" }, goalValue),
            React.createElement(DetailValue, { label: "Parent session" }, parentValue),
            React.createElement(DetailValue, { label: "Worker session" }, workerValue),
            React.createElement(DetailValue, { label: "Started" }, startedValue),
            React.createElement(DetailValue, { label: "Ended" }, endedValue),
            React.createElement(DetailValue, { label: "Duration" }, durationValue),
            React.createElement(DetailValue, { label: "First file change" }, timing.firstFileChange),
            React.createElement(DetailValue, { label: "First test run" }, timing.firstTestRun),
            React.createElement(DetailValue, { label: "Time in MCP tools" }, timing.tools),
            React.createElement(DetailValue, { label: "Lifecycle events" }, eventsValue)
        ),
        sharedNotice
    );
}

function renderAlerts(report: SessionDiagnosticsReport): React.JSX.Element[] {
    const alerts: React.JSX.Element[] = [];
    if (!report.found) {
        // The session page renders this only when the session has usage to
        // show, so the note explains the empty session metrics rather than
        // announcing that nothing was ever recorded.
        alerts.push(React.createElement("p", { className: MUTED_BODY_CLASS, role: "status" }, "Nothing was recorded for this session ID."));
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
Overview.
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
            cell: ({ row: { original: thread } }) => roleCell(thread.role),
            meta: ROLE_COLUMN_META
        },
        {
            id: "provider",
            header: "Routed provider(s)",
            cell: ({ row: { original: thread } }) =>
                threadProviderLabel(
                    thread,
                    routerSummaries.find((summary) => summary.thread === thread.id)
                ),
            meta: { weight: 120, align: "tokens" }
        },
        {
            id: "model",
            header: "Model",
            cell: ({ row: { original: thread } }) =>
                threadModelCell(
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
            cell: ({ row: { original: thread } }) => tokens(thread.efficiency?.tokens.observed ? thread.efficiency.tokens.totalTokens : null),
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
                    reads.length > 0 ? React.createElement("span", { className: MUTED_META_CLASS }, skillReadList(reads)) : null
                );
            },
            meta: { weight: 220, align: "tokens" }
        }
    ];
}

/**
The provider(s) that served a thread. A thread the router served no request
for was not routed: a Codex root reaches its own model provider directly, and its rollout
names that provider, so the cell says so instead of reporting a gap.
*/
function threadProviderLabel(thread: SessionThreadTrace, summary: SessionRouterSummary | undefined): React.ReactNode {
    const isRouted = summary !== undefined && (summary.requests > 0 || summary.providerSequence.length > 0);
    if (!isRouted && thread.modelProvider && thread.modelProvider !== CODEX_ROUTER_MODEL_PROVIDER) {
        return `${thread.modelProvider} (direct, not routed)`;
    }
    return routerProviderLabel(summary);
}

function routerProviderLabel(summary: SessionRouterSummary | undefined): React.ReactNode {
    if (!summary) return NOT_OBSERVED_LABEL;
    if (summary.providerSequence.length === 0) return NOT_OBSERVED_LABEL;
    const providers = summary.providerSequence.flatMap((provider, index) => [
        index === 0 ? null : React.createElement("span", { key: `separator-${index}` }, " → "),
        provider === "?"
            ? React.createElement("span", { key: `unknown-${index}` }, "Unknown provider")
            : React.createElement(EntityLink, { key: `${index}-${provider}`, href: providerPath(provider) }, provider)
    ]);
    const matchNote = summary.matchedBy === "model-window" ? " (matched by model/time window)" : "";
    return React.createElement(React.Fragment, null, ...providers, matchNote);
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

function threadModelCell(thread: SessionThreadTrace, summary: SessionRouterSummary | undefined): React.ReactNode {
    if (summary?.modelSequence.length === 1) {
        const provider = summary.providerSequence.length === 1 && summary.providerSequence[0] !== "?" ? summary.providerSequence[0] : undefined;
        return modelCell(summary.modelSequence[0], provider);
    }
    return threadModelLabel(thread, summary);
}

/**
The tokens the router's spans carry for a session no Codex rollout measured.

An ACP or OpenCLI worker has no rollout threads, so the rollout totals are
not a measurement of it: its tokens are on the router's model-call spans.
The totals cover the spans this page loaded; when those are not the whole
session the card says the figure is a lower bound. A session whose spans
carry no tokens reads as unobserved, not as zero.
*/
function spanTokenStats(spans: UsageSessionEvidence): React.JSX.Element {
    const totals = spanTotals(spans.spans);
    const isWhole = !spans.partial && !spans.hasMore && spans.total !== null && spans.total <= spans.spans.length;
    const inputTokens = totals.inputTokens;
    const cachedInputTokens = totals.cacheReadInputTokens;
    const outputTokens = totals.outputTokens;
    const totalTokens = inputTokens === null && outputTokens === null ? null : (inputTokens ?? 0) + (outputTokens ?? 0);
    const newInputTokens = inputTokens === null ? null : inputTokens - (cachedInputTokens ?? 0);
    const scope = isWhole ? "From the router's model-call spans" : "Loaded spans only (a lower bound)";
    const cacheReadPct =
        cachedInputTokens !== null && inputTokens !== null && inputTokens > 0 ? Math.round((cachedInputTokens / inputTokens) * 1000) / 10 : null;
    return React.createElement(
        StatGrid,
        { columns: 3 },
        React.createElement(StatCard, {
            title: "Total tokens",
            value: tokens(totalTokens),
            subtitle: `${count(newInputTokens)} new + ${count(cachedInputTokens)} cached in / ${count(outputTokens)} out`
        }),
        React.createElement(StatCard, {
            title: "Cache-read rate",
            value: percent(cacheReadPct),
            subtitle: `${count(cachedInputTokens)} cached tokens`
        }),
        React.createElement(StatCard, {
            title: "Source",
            value: isWhole ? "Router spans" : "Router spans (partial)",
            subtitle: scope
        })
    );
}

/**
Rollout threads measure a Codex session; a session without any is measured
by the router's spans instead.
*/
function sessionTokensFor(report: SessionDiagnosticsReport, spans: UsageSessionEvidence | null): React.JSX.Element {
    const { aggregates } = report;
    if (aggregates.threadCount > 0) {
        // A task report's numeric aggregate has no coverage field. Refuse
        // to display placeholders or a partial sum as its measured total.
        if (report.scope?.kind === "task" && report.threads.some((thread) => !thread.efficiency?.tokens.observed)) {
            return React.createElement("p", { className: MUTED_BODY_CLASS }, "Token usage could not be fully attributed to this task.");
        }
        return sessionTokenStats(aggregates);
    }
    return spans
        ? spanTokenStats(spans)
        : React.createElement("p", { className: MUTED_BODY_CLASS }, "Token usage could not be read for this session.");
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
            value: count(aggregates.threadCount === 0 ? null : aggregates.turnsTotal),
            subtitle: aggregates.threadCount === 0 ? "No transcript found" : `${count(aggregates.gapsCount)} gap(s) of 60s or more`
        }),
        React.createElement(StatCard, {
            title: "Estimated cost",
            value: formatCostUsd(estimatedCostUsd),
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
Whether the orchestrator delegated, and how much of its MCP work it did
inline. Counts the session's rollouts do not cover read as not observed.
*/
function delegationStats(delegation: SessionDiagnosticsReport["delegation"]): React.JSX.Element {
    const terminalTasks = delegation.tasks.filter((task) => task.terminal).length;
    return React.createElement(
        StatGrid,
        { columns: 4 },
        React.createElement(StatCard, {
            title: "Delegations",
            value: count(delegation.delegationCalls),
            subtitle: "delegate_request, delegate_batch and peer_delegate calls"
        }),
        React.createElement(StatCard, {
            title: "Task watches",
            value: count(delegation.taskWatchCalls),
            subtitle: "task_watch calls"
        }),
        React.createElement(StatCard, {
            title: "Orchestrator MCP calls",
            value: count(delegation.orchestratorMcpCalls),
            subtitle: `${count(delegation.inlineMcpCalls)} done inline, outside xacpx`
        }),
        React.createElement(StatCard, {
            title: "Delegated tasks",
            value: count(delegation.tasks.length),
            subtitle: `${count(terminalTasks)} reached a terminal state`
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

const FIRST_OBSERVED_LABEL = "First seen";
const LAST_OBSERVED_LABEL = "Last seen";

function renderNativeSummaryGrid(
    native: NonNullable<SessionDiagnosticsReport["nativeSession"]>,
    clientSurface: SessionDiagnosticsReport["clientSurface"],
    workspaces: ObservedProjectCatalog
): React.JSX.Element {
    const workspaceValue =
        native.workspaceHistory && native.workspaceHistory.length > 1
            ? native.workspaceHistory.map((recorded) => recordedWorkspaceLabel(workspaces, recorded)).join(" → ")
            : workspaceCell(native.workspace, workspaces);
    const firstObservedValue = native.firstObservedAt
        ? React.createElement(InstantDisplay, { value: native.firstObservedAt, label: FIRST_OBSERVED_LABEL })
        : NOT_OBSERVED_VALUE;
    const lastObservedValue = React.createElement(InstantDisplay, { value: native.lastObservedAt, label: LAST_OBSERVED_LABEL });
    return React.createElement(
        DetailGrid,
        { columns: 4 },
        React.createElement(DetailValue, { label: "Provider" }, native.provider ?? NOT_OBSERVED_VALUE),
        // ChatGPT sends no model with its MCP calls, which are all the gateway sees
        // of a ChatGPT session; any other host's absent model is a missing reading.
        React.createElement(
            DetailValue,
            { label: "Model" },
            native.model ?? (clientSurface === "chatgpt" ? "Not reported by ChatGPT" : NOT_OBSERVED_VALUE)
        ),
        React.createElement(DetailValue, { label: "Role" }, native.role ? roleCell(native.role) : NOT_OBSERVED_VALUE),
        React.createElement(DetailValue, { label: "Workspace" }, workspaceValue),
        React.createElement(DetailValue, { label: FIRST_OBSERVED_LABEL }, firstObservedValue),
        React.createElement(DetailValue, { label: LAST_OBSERVED_LABEL }, lastObservedValue)
    );
}

const NATIVE_TRANSCRIPT_TITLE = "Native Claude Desktop usage";

function recordedCount(value: number, coverage: "observed" | "partial" | "unavailable"): string {
    if (coverage === "unavailable") return NOT_OBSERVED_LABEL;
    return coverage === "partial" ? `≥ ${count(value)}` : count(value);
}

type NativeRequestEvidence = NonNullable<NativeTranscriptEvidence["requests"]>;

function renderNativeTokenField(field: NativeRequestEvidence["usage"]["input"], requests: NativeRequestEvidence): React.JSX.Element {
    const isPartial = requests.coverage !== "observed" || field.observedRequests !== requests.requests;
    const value = field.tokens === null ? NOT_OBSERVED_VALUE : recordedCount(field.tokens, isPartial ? "partial" : "observed");
    return React.createElement(
        "span",
        { className: FLEX_COLUMN_GAP_CLASS },
        React.createElement("span", null, value),
        React.createElement(
            "span",
            { className: MUTED_META_CLASS },
            `${count(field.observedRequests)} of ${count(requests.requests)} recorded requests`
        )
    );
}

function renderNativeUsageAggregateField(
    field: SessionNativeUsageAggregate["usage"]["input"],
    requestCount: number,
    aggregateCoverage: SessionNativeUsageAggregate["coverage"]
): React.JSX.Element {
    const isPartial = aggregateCoverage !== "observed" || field.observedRequests !== requestCount;
    const value = field.tokens === null ? NOT_OBSERVED_VALUE : recordedCount(field.tokens, isPartial ? "partial" : "observed");
    return React.createElement(
        "span",
        { className: FLEX_COLUMN_GAP_CLASS },
        React.createElement("span", null, value),
        React.createElement("span", { className: MUTED_META_CLASS }, `${count(field.observedRequests)} of ${count(requestCount)} recorded requests`)
    );
}

function renderNativeUsageAggregateGrid(nativeUsage: SessionNativeUsageAggregate): React.JSX.Element {
    const { usage } = nativeUsage;
    const totalValue = count(usage.totalTokens);
    const coverageSummary = `${usage.coverage}: ${count(usage.completeRequests)} of ${count(nativeUsage.requests)} requests complete`;
    const inputField = renderNativeUsageAggregateField(usage.input, nativeUsage.requests, nativeUsage.coverage);
    const outputField = renderNativeUsageAggregateField(usage.output, nativeUsage.requests, nativeUsage.coverage);
    const cacheReadField = renderNativeUsageAggregateField(usage.cacheReadInput, nativeUsage.requests, nativeUsage.coverage);
    const cacheCreationField = renderNativeUsageAggregateField(usage.cacheCreationInput, nativeUsage.requests, nativeUsage.coverage);
    return React.createElement(
        DetailGrid,
        { columns: 4 },
        React.createElement(DetailValue, { label: "Native total tokens" }, totalValue),
        React.createElement(DetailValue, { label: "Token coverage" }, coverageSummary),
        React.createElement(DetailValue, { label: "Reported input tokens" }, inputField),
        React.createElement(DetailValue, { label: "Output tokens" }, outputField),
        React.createElement(DetailValue, { label: "Cache-read input tokens" }, cacheReadField),
        React.createElement(DetailValue, { label: "Cache-creation input tokens" }, cacheCreationField)
    );
}

const INVOCATION_BOUNDARY_LABELS: Readonly<Record<NativeInvocationEvidence["segments"][number]["boundary"], string>> = {
    ended_by_post_invocation: "PostInvocation received",
    ended_by_next_invocation: "Next invocation started",
    open: "Still open",
    unknown: NOT_OBSERVED_LABEL
};

function invocationBoundaryLabel(boundary: NativeInvocationEvidence["segments"][number]["boundary"]): string {
    return INVOCATION_BOUNDARY_LABELS[boundary];
}

const INVOCATION_COVERAGE_COPY: Readonly<Record<NativeInvocationEvidence["coverage"], string>> = {
    observed:
        "Antigravity model invocations. Tool counts are session-level because the hook contract does not link tool events to a model invocation.",
    partial: "Partial hook evidence. Missing, unmatched, duplicate or bounded rows may hide invocations or tool events.",
    unavailable: "No complete Antigravity invocation snapshot is available."
};

const INVOCATION_OPERATION_COVERAGE_LABELS: Readonly<Record<NativeInvocationEvidence["operations"]["coverage"], string>> = {
    unavailable: "Tool operation coverage unavailable",
    partial: "Partial tool operation coverage",
    observed: "Tool operations started"
};

function renderNativeInvocationMetricGrid(evidence: NativeInvocationEvidence, operationCoverageLabel: string): React.JSX.Element {
    const values: readonly { label: string; value: React.ReactNode }[] = [
        { label: "Invocation starts", value: count(evidence.totalStarts) },
        { label: "Unmatched invocation ends", value: count(evidence.unmatchedEnds) },
        {
            label: "Tool operations",
            value: `${operationCoverageLabel}: ${count(evidence.operations.totalOperations)}`
        },
        { label: "Unidentified operations", value: count(evidence.operations.unidentifiedOperations) },
        { label: "Token usage", value: "Not reported by hooks" }
    ];
    return React.createElement(
        DetailGrid,
        { columns: 4 },
        ...values.map(({ label, value }) => React.createElement(DetailValue, { key: label, label }, value))
    );
}

function renderNativeInvocationSegment(segment: NativeInvocationEvidence["segments"][number]): React.JSX.Element {
    return React.createElement(
        "li",
        { key: segment.index, className: FLEX_COLUMN_GAP_CLASS },
        React.createElement("span", null, `Invocation ${segment.index + 1}: ${invocationBoundaryLabel(segment.boundary)}`),
        React.createElement(
            "span",
            { className: MUTED_BODY_CLASS },
            "Model: ",
            segment.model ?? NOT_OBSERVED_VALUE,
            "; started: ",
            React.createElement(InstantDisplay, { value: segment.startedAt, label: "Started" }),
            "; ended: ",
            React.createElement(InstantDisplay, { value: segment.endedAt, label: "Ended" })
        )
    );
}

function renderNativeInvocationSegments(segments: NativeInvocationEvidence["segments"]): React.JSX.Element | null {
    if (segments.length === 0) return null;
    return React.createElement("ol", { className: "list-decimal space-y-2 pl-5" }, ...segments.map(renderNativeInvocationSegment));
}

function renderNativeInvocationEvidencePanel(evidence: NativeInvocationEvidence | undefined): React.JSX.Element | null {
    if (evidence === undefined) return null;
    const operationCategories =
        Object.entries(evidence.operations.byCategory)
            .filter(([, value]) => value > 0)
            .map(([category, value]) => `${category}: ${count(value)}`)
            .join(", ") || "No categorized tool starts recorded";
    const operationCoverageLabel = INVOCATION_OPERATION_COVERAGE_LABELS[evidence.operations.coverage];
    const content: React.ReactNode[] = [
        React.createElement(
            "p",
            {
                className: evidence.coverage === "partial" ? CALLOUT_WARNING_CLASS : MUTED_BODY_CLASS,
                role: evidence.coverage === "partial" ? "status" : undefined
            },
            INVOCATION_COVERAGE_COPY[evidence.coverage]
        ),
        React.createElement(
            "p",
            { className: MUTED_BODY_CLASS },
            "These are model invocations, not human turns. The hook contract does not report token usage or safely join tool calls to a model invocation."
        ),
        renderNativeInvocationMetricGrid(evidence, operationCoverageLabel),
        React.createElement("p", { className: MUTED_BODY_CLASS }, `Operation categories: ${operationCategories}`)
    ];
    const segments = renderNativeInvocationSegments(evidence.segments);
    if (segments !== null) content.push(segments);
    return panel("Antigravity model invocations and tool activity", React.createElement("div", { className: PANEL_CONTENT_STACK_CLASS }, ...content));
}

function renderNativeUsageAggregatePanel(nativeUsage: SessionNativeUsageAggregate | undefined): React.JSX.Element | null {
    if (nativeUsage === undefined || nativeUsage.coverage === "unavailable") return null;
    const scopeLabel =
        nativeUsage.coverage === "partial"
            ? "Partial usage reported by the host; unknown fields are not counted as zero and charges are not inferred."
            : "Usage the host reported; kept separate from Router usage and billing.";
    return panel(
        "Host usage",
        React.createElement(
            "div",
            { className: PANEL_CONTENT_STACK_CLASS },
            React.createElement("p", { className: MUTED_BODY_CLASS }, scopeLabel),
            renderNativeUsageAggregateGrid(nativeUsage)
        )
    );
}

function renderNativeTokenGrid(requests: NativeRequestEvidence): React.JSX.Element {
    const { usage } = requests;
    return React.createElement(
        DetailGrid,
        { columns: 4 },
        React.createElement(DetailValue, { label: "Native total tokens" }, count(usage.totalTokens)),
        React.createElement(
            DetailValue,
            { label: "Token coverage" },
            `${usage.coverage}: ${count(usage.completeRequests)} requests with all token fields`
        ),
        React.createElement(DetailValue, { label: "Reported input tokens" }, renderNativeTokenField(usage.input, requests)),
        React.createElement(DetailValue, { label: "Output tokens" }, renderNativeTokenField(usage.output, requests)),
        React.createElement(DetailValue, { label: "Cache-read input tokens" }, renderNativeTokenField(usage.cacheReadInput, requests)),
        React.createElement(DetailValue, { label: "Cache-creation input tokens" }, renderNativeTokenField(usage.cacheCreationInput, requests))
    );
}

function renderNativeEventGrid(requests: NativeRequestEvidence, userEvents: NonNullable<NativeTranscriptEvidence["userEvents"]>): React.JSX.Element {
    return React.createElement(
        DetailGrid,
        { columns: 4 },
        React.createElement(DetailValue, { label: "Provider requests" }, recordedCount(requests.requests, requests.coverage)),
        React.createElement(
            DetailValue,
            { label: "Terminal responses without API error" },
            recordedCount(requests.successfulRequests, requests.coverage)
        ),
        React.createElement(DetailValue, { label: "API errors" }, recordedCount(requests.apiErrorRequests, requests.coverage)),
        React.createElement(DetailValue, { label: "Unknown request outcomes" }, recordedCount(requests.unknownOutcomeRequests, requests.coverage)),
        React.createElement(DetailValue, { label: "Human starts" }, recordedCount(userEvents.humanStarts, userEvents.coverage)),
        React.createElement(
            DetailValue,
            { label: "Tool-result continuations" },
            recordedCount(userEvents.toolResultContinuations, userEvents.coverage)
        ),
        React.createElement(DetailValue, { label: "Host-generated starts" }, recordedCount(userEvents.hostSyntheticStarts, userEvents.coverage)),
        React.createElement(DetailValue, { label: "Task notifications" }, recordedCount(userEvents.taskNotificationStarts, userEvents.coverage)),
        React.createElement(DetailValue, { label: "Peer starts" }, recordedCount(userEvents.peerStarts, userEvents.coverage)),
        React.createElement(DetailValue, { label: "Unknown user starts" }, recordedCount(userEvents.unknownStarts, userEvents.coverage))
    );
}

const NATIVE_TURN_ORIGIN_LABELS: Record<NativeTurnOrigin, string> = {
    human: "human",
    host_synthetic: "host synthetic",
    task_notification: "task notification",
    peer: "peer",
    unknown: "unknown"
};

const NATIVE_TURN_BOUNDARY_LABELS: Record<NativeTurnBoundary, string> = {
    open: "open",
    ended_by_next_start: "ended by next start",
    unknown: "unknown"
};

function renderNativeTurnTiming(segment: NativeTurnSegment): React.JSX.Element {
    const startNode =
        segment.startedAt === null
            ? React.createElement("span", null, `Start: ${NOT_OBSERVED_LABEL}`)
            : React.createElement("span", null, "Start: ", React.createElement(InstantDisplay, { value: segment.startedAt, label: "Started" }));
    let requestWindowNode: React.JSX.Element;
    if (segment.firstRequestAt === null || segment.lastRequestAt === null) {
        requestWindowNode = React.createElement("span", { className: MUTED_META_CLASS }, `Requests: ${NOT_OBSERVED_LABEL}`);
    } else if (segment.firstRequestAt === segment.lastRequestAt) {
        requestWindowNode = React.createElement(
            "span",
            { className: MUTED_META_CLASS },
            "Requests: ",
            React.createElement(InstantDisplay, { value: segment.firstRequestAt, label: "Request time" })
        );
    } else {
        requestWindowNode = React.createElement(
            "span",
            { className: MUTED_META_CLASS },
            "Requests: ",
            React.createElement(InstantDisplay, { value: segment.firstRequestAt, label: "First request" }),
            " → ",
            React.createElement(InstantDisplay, { value: segment.lastRequestAt, label: "Last request" })
        );
    }
    return React.createElement("span", { className: FLEX_COLUMN_GAP_CLASS }, startNode, requestWindowNode);
}

function renderNativeTurnOperations(segment: NativeTurnSegment): React.JSX.Element {
    const { operations } = segment;
    const headline = operations.coverage === "unavailable" ? NOT_OBSERVED_LABEL : recordedCount(operations.totalOperations, operations.coverage);
    const categories = Object.entries(operations.byCategory)
        .filter(([, total]) => total > 0)
        .map(([category, total]) => `${category.replaceAll("_", " ")}: ${count(total)}`);
    if (operations.conflictingOperations > 0) categories.push(`conflicts: ${count(operations.conflictingOperations)}`);
    if (operations.unidentifiedOperations > 0) categories.push(`unidentified: ${count(operations.unidentifiedOperations)}`);
    const detail = categories.length > 0 ? categories.join(", ") : `${operations.coverage}`;
    return React.createElement(
        "span",
        { className: FLEX_COLUMN_GAP_CLASS },
        React.createElement("span", null, headline),
        React.createElement("span", { className: MUTED_META_CLASS }, detail)
    );
}

function formatNativeTurnTokenField(
    label: string,
    field: NativeTurnSegment["usage"]["input"],
    requestCount: number,
    isSnapshotComplete: boolean
): string {
    const isFieldPartial = !isSnapshotComplete || field.observedRequests !== requestCount;
    const value = field.tokens === null ? NOT_OBSERVED_LABEL : recordedCount(field.tokens, isFieldPartial ? "partial" : "observed");
    return `${label}: ${value} (${count(field.observedRequests)}/${count(requestCount)})`;
}

function renderNativeTurnUsage(segment: NativeTurnSegment, isSnapshotComplete: boolean): React.JSX.Element {
    const { usage } = segment;
    const headline =
        usage.coverage === "observed" && usage.totalTokens !== null
            ? count(usage.totalTokens)
            : usage.coverage === "partial"
              ? `Partial (${NOT_OBSERVED_LABEL})`
              : NOT_OBSERVED_LABEL;
    const components = [
        formatNativeTurnTokenField("Input", usage.input, segment.requests, isSnapshotComplete),
        formatNativeTurnTokenField("Cache-read", usage.cacheReadInput, segment.requests, isSnapshotComplete),
        formatNativeTurnTokenField("Cache-creation", usage.cacheCreationInput, segment.requests, isSnapshotComplete),
        formatNativeTurnTokenField("Output", usage.output, segment.requests, isSnapshotComplete)
    ].join(" · ");
    return React.createElement(
        "span",
        { className: FLEX_COLUMN_GAP_CLASS },
        React.createElement("span", null, headline),
        React.createElement(
            "span",
            { className: MUTED_META_CLASS },
            `${usage.coverage}: ${count(usage.completeRequests)}/${count(segment.requests)} complete`
        ),
        React.createElement("span", { className: MUTED_META_CLASS }, components)
    );
}

function nativeTurnColumns(isSnapshotComplete: boolean): readonly ColumnDef<DataTableFeatures, NativeTurnSegment, unknown>[] {
    return [
        {
            id: "index",
            header: "Turn",
            cell: ({ row: { original: segment } }) => `#${count(segment.index + 1)}`,
            meta: { weight: 64, align: "tokens" }
        },
        {
            id: "origin",
            header: "Origin",
            cell: ({ row: { original: segment } }) => React.createElement(Tag, { children: NATIVE_TURN_ORIGIN_LABELS[segment.origin] }),
            meta: { weight: 120, align: "tokens" }
        },
        {
            id: "boundary",
            header: "Boundary",
            cell: ({ row: { original: segment } }) => React.createElement(Tag, { children: NATIVE_TURN_BOUNDARY_LABELS[segment.boundary] }),
            meta: { weight: 140, align: "tokens" }
        },
        {
            id: "timing",
            header: "Timing",
            cell: ({ row: { original: segment } }) => renderNativeTurnTiming(segment),
            meta: { weight: 220, align: "tokens" }
        },
        {
            id: "providerModel",
            header: "Provider / Models",
            cell: ({ row: { original: segment } }) =>
                React.createElement(
                    "span",
                    { className: FLEX_COLUMN_GAP_CLASS },
                    React.createElement("span", null, segment.provider ?? NOT_OBSERVED_LABEL),
                    React.createElement(
                        "span",
                        { className: MUTED_META_CLASS },
                        segment.models.length > 0 ? segment.models.join(", ") : NOT_OBSERVED_LABEL
                    )
                ),
            meta: { weight: 180, align: "tokens" }
        },
        {
            id: "requests",
            header: "Requests",
            cell: ({ row: { original: segment } }) =>
                React.createElement(
                    "span",
                    { className: FLEX_COLUMN_GAP_CLASS },
                    React.createElement("span", null, count(segment.requests)),
                    React.createElement(
                        "span",
                        { className: MUTED_META_CLASS },
                        `ok ${count(segment.successfulRequests)} · err ${count(segment.apiErrorRequests)} · unk ${count(segment.unknownOutcomeRequests)}`
                    )
                ),
            meta: { weight: 140, align: "tokens" }
        },
        {
            id: "tokens",
            header: "Native tokens",
            cell: ({ row: { original: segment } }) => renderNativeTurnUsage(segment, isSnapshotComplete),
            meta: { weight: 240, align: "tokens" }
        },
        {
            id: "operations",
            header: "Operations",
            cell: ({ row: { original: segment } }) => renderNativeTurnOperations(segment),
            meta: { weight: 190, align: "tokens" }
        }
    ];
}

function renderNativeTranscriptTurnsSection(turns: NativeTranscriptTurnsEvidence | null, isSnapshotComplete: boolean): React.JSX.Element | null {
    if (turns === null) return null;
    const summaryText =
        turns.coverage === "unavailable"
            ? "Per-turn breakdown is unavailable for this incomplete transcript snapshot."
            : turns.coverage === "partial"
              ? `Partial per-turn breakdown (${count(turns.segments.length)} of ${count(turns.totalStarts)} explicit starts${turns.truncated ? ", truncated at bound" : ""}${turns.unattributedRequests > 0 ? `, ${count(turns.unattributedRequests)} unattributed requests` : ""}). Boundaries reflect explicit starts, never inferred human turn completion.`
              : `Per-turn breakdown (${count(turns.totalStarts)} explicit starts). Boundaries reflect explicit starts, never inferred human turn completion.`;
    return React.createElement(
        "section",
        { "aria-labelledby": "native-transcript-turns-heading", className: PANEL_CONTENT_STACK_CLASS },
        React.createElement("h3", { id: "native-transcript-turns-heading", className: SECTION_HEADING_CLASS }, "Recorded per-turn segments"),
        React.createElement(
            "p",
            {
                className: turns.coverage === "partial" ? CALLOUT_WARNING_CLASS : MUTED_BODY_CLASS,
                role: turns.coverage === "partial" ? "status" : undefined
            },
            summaryText
        ),
        turns.segments.length === 0
            ? React.createElement("p", { className: MUTED_BODY_CLASS }, "No explicit user turn start was recorded in this transcript snapshot.")
            : React.createElement<DataTableProperties<NativeTurnSegment>>(DataTable, {
                  data: turns.segments,
                  columns: nativeTurnColumns(isSnapshotComplete),
                  keyExtractor: (segment) => String(segment.index),
                  emptyMessage: "No explicit user turn start was recorded.",
                  label: "Recorded per-turn segments"
              })
    );
}

function renderNativeTranscriptPanel(transcript: NativeTranscriptEvidence | undefined): React.JSX.Element | null {
    if (transcript === undefined) return null;
    const { requests, userEvents, turns } = transcript;
    if (requests === null || userEvents === null || transcript.status === "unavailable") {
        return panel(
            "Claude Desktop transcript evidence",
            React.createElement(
                "p",
                { className: MUTED_BODY_CLASS },
                "Native transcript evidence is unavailable. No verified usage totals can be reported."
            )
        );
    }
    const isSnapshotComplete = requests.coverage === "observed" && userEvents.coverage === "observed";
    const hasPerTurnBreakdown = turns !== null;
    return panel(
        NATIVE_TRANSCRIPT_TITLE,
        React.createElement(
            "div",
            { className: PANEL_CONTENT_STACK_CLASS },
            React.createElement(
                "p",
                {
                    className: transcript.status === "partial" ? CALLOUT_WARNING_CLASS : MUTED_BODY_CLASS,
                    role: transcript.status === "partial" ? "status" : undefined
                },
                transcript.status === "partial"
                    ? "Partial transcript snapshot. Values marked ≥ are recorded lower bounds; complete totals may be unavailable."
                    : "Transcript snapshot. Provider requests, tool-result continuations and user starts are separate events, not completed human turns."
            ),
            renderNativeEventGrid(requests, userEvents),
            renderNativeTokenGrid(requests),
            renderNativeTranscriptTurnsSection(turns, isSnapshotComplete),
            React.createElement(
                "p",
                { className: MUTED_BODY_CLASS },
                hasPerTurnBreakdown
                    ? "Source: recorded native transcript (Claude Desktop main-chain snapshot). Per-turn segments reflect explicit user starts, redacted operation categories and recorded token coverage; human turn completion and provider billing are not measured here. Managed Router and MCP telemetry remain separate."
                    : "Source: recorded native transcript, whole-session snapshot. Human turn completion, per-turn usage and provider billing are not measured here. Managed Router and MCP telemetry remain separate."
            )
        )
    );
}

const MCP_ACTIVITY_TITLE = "MCP tool activity";

function sumOf<Row>(rows: readonly Row[], read: (row: Row) => number): number {
    let total = 0;
    for (const row of rows) total += read(row);
    return total;
}

/**
The value of a count read from a session-wide breakdown.

A breakdown the source did not answer is unobserved, never zero; a truncated
one is a lower bound and says so.
*/
function breakdownCount<Row>(breakdown: UsageSessionBreakdown<Row>, read: (rows: readonly Row[]) => number): string {
    if (breakdown.status === "unavailable") return NOT_OBSERVED_LABEL;
    const value = count(read(breakdown.rows));
    return breakdown.partial ? `≥ ${value}` : value;
}

function mcpServerLabel(server: string | null): string {
    return server ?? "Unattributed server";
}

function providerCell(provider: string | null | undefined): React.ReactNode {
    return provider ? React.createElement(EntityLink, { href: providerPath(provider) }, provider) : NOT_OBSERVED_VALUE;
}

function modelCell(model: string | null | undefined, provider: string | null | undefined): React.ReactNode {
    if (!model) return NOT_OBSERVED_VALUE;
    return React.createElement(EntityLink, { href: provider ? modelPath(provider, model) : undefined }, model);
}

function roleCell(role: string | null | undefined): React.ReactNode {
    return role ? React.createElement(EntityLink, { href: agentDetailHref(role) }, role) : NOT_OBSERVED_VALUE;
}

/**
The task and role identity columns are the same in both delegated-task tables.
*/
const DELEGATED_TASK_IDENTITY_COLUMNS: DataTableProperties<SessionDelegatedTaskEvidence>["columns"] = [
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
        cell: ({ row: { original: task } }) => roleCell(task.role),
        meta: ROLE_COLUMN_META
    }
];

function workspaceCell(workspace: string | null | undefined, catalog: ObservedProjectCatalog): React.ReactNode {
    return workspace ? recordedWorkspaceLabel(catalog, workspace) : NOT_OBSERVED_VALUE;
}

function mcpServerCell(server: string | null): React.ReactNode {
    if (server === null || server.trim().length === 0) return mcpServerLabel(server);
    return React.createElement(EntityLink, { href: mcpDetailHref(server) }, server);
}

function skillReadCell(skill: string, label = skill, key?: string): React.ReactNode {
    if (skill.trim().length === 0) return label;
    return React.createElement(EntityLink, { key, href: skillDetailHref(skill) }, label);
}

function mcpToolCell(server: string | null, tool: string): React.ReactNode {
    const href = server && server.trim().length > 0 ? mcpToolPath(server, tool) : undefined;
    return React.createElement(EntityLink, { href }, tool);
}

function toolCallDuration(durationMs: number | null): string {
    return durationMs === null ? NOT_OBSERVED_LABEL : formatDurationMs(durationMs);
}

function toolCallColumns(): readonly ColumnDef<DataTableFeatures, UsageSessionToolCallRow, unknown>[] {
    return [
        {
            id: "server",
            header: "MCP server",
            cell: ({ row: { original: row } }) => mcpServerCell(row.server),
            meta: { weight: 160, align: "tokens" }
        },
        {
            id: "tool",
            header: "Tool",
            cell: ({ row: { original: row } }) => mcpToolCell(row.server, row.tool),
            meta: { weight: 240, align: "tokens" }
        },
        {
            id: "calls",
            header: "Calls",
            cell: ({ row: { original: row } }) => count(row.calls),
            meta: { weight: 90, align: "tokens" }
        },
        {
            id: "errors",
            header: "Errors",
            cell: ({ row: { original: row } }) => count(row.errors),
            meta: { weight: 90, align: "tokens" }
        },
        {
            id: "average-duration",
            header: "Average time",
            cell: ({ row: { original: row } }) => toolCallDuration(row.totalDurationMs === null ? null : row.totalDurationMs / row.calls),
            meta: { weight: 110, align: "tokens" }
        },
        {
            id: "slowest-duration",
            header: "Slowest",
            cell: ({ row: { original: row } }) => toolCallDuration(row.slowestDurationMs),
            meta: { weight: 100, align: "tokens" }
        }
    ];
}

function skillReadColumns(): readonly ColumnDef<DataTableFeatures, UsageSessionSkillReadRow, unknown>[] {
    return [
        {
            id: "skill",
            header: "Skill",
            cell: ({ row: { original: row } }) => skillReadCell(row.skill),
            meta: { weight: 260, align: "tokens" }
        },
        {
            id: "reads",
            header: "SKILL.md reads",
            cell: ({ row: { original: row } }) => count(row.reads),
            meta: { weight: 120, align: "tokens" }
        },
        {
            id: "errors",
            header: "Failed reads",
            cell: ({ row: { original: row } }) => count(row.errors),
            meta: { weight: 110, align: "tokens" }
        }
    ];
}

/**
The MCP tool calls and skill reads of the scoped session.

Both are session-wide breakdowns the telemetry store answers over every
matching span, so the counts are the session's, not the loaded span page's:
a page of model spans can no longer read as a session with zero tools. A
task's breakdowns are its worker session's, and the panel says so, because a
reused worker session also carries its other tasks' calls.
*/
function renderMcpActivityPanel(
    spans: UsageSessionEvidence | null,
    spansFailure: SessionDiagnosticsFailure | null,
    scope: UsageDetailScope
): React.JSX.Element | null {
    if (spansFailure !== null) {
        return panel(MCP_ACTIVITY_TITLE, React.createElement("p", { className: CALLOUT_WARNING_CLASS, role: "status" }, spansFailure.message));
    }
    if (spans === null) return null;
    const { toolCalls, skillReads } = spans;
    const toolRows = toolCalls.status === "observed" ? toolCalls.rows : [];
    const skillRows = skillReads.status === "observed" ? skillReads.rows : [];
    const failedSkillReads = sumOf(skillRows, (row) => row.errors);
    const callsByServer: Record<string, number> = {};
    for (const row of toolRows) {
        const server = mcpServerLabel(row.server);
        callsByServer[server] = (callsByServer[server] ?? 0) + row.calls;
    }
    const serverCount = Object.keys(callsByServer).length;
    const totalCalls = sumOf(toolRows, (row) => row.calls);
    const totalErrors = sumOf(toolRows, (row) => row.errors);
    const isToolsObserved = toolCalls.status === "observed";
    const statsGrid = React.createElement(
        StatGrid,
        { columns: 4 },
        React.createElement(StatCard, {
            title: "MCP tool calls",
            value: breakdownCount(toolCalls, (rows) => sumOf(rows, (row) => row.calls)),
            subtitle: isToolsObserved
                ? toolCalls.partial
                    ? "Lower bound: the breakdown was truncated"
                    : "Every call in the selected date range"
                : "The tool-call breakdown was not answered"
        }),
        React.createElement(StatCard, {
            title: "MCP call errors",
            value: breakdownCount(toolCalls, (rows) => sumOf(rows, (row) => row.errors)),
            subtitle:
                isToolsObserved && totalCalls > 0 ? `${percentOf(totalErrors, totalCalls)} of calls failed or were denied` : "Failed or denied calls"
        }),
        React.createElement(StatCard, {
            title: "Distinct tools",
            value: breakdownCount(toolCalls, (rows) => rows.length),
            subtitle: isToolsObserved ? `Across ${count(serverCount)} MCP server(s)` : NOT_OBSERVED_VALUE
        }),
        React.createElement(StatCard, {
            title: "Skill reads",
            value: breakdownCount(skillReads, (rows) => sumOf(rows, (row) => row.reads)),
            subtitle:
                skillReads.status === "observed"
                    ? `${count(skillRows.length)} distinct skill(s), ${count(failedSkillReads)} failed read(s)`
                    : "The skill-read breakdown was not answered"
        })
    );
    const serverChart =
        serverCount > 0
            ? React.createElement(BarChart, {
                  data: chartData(callsByServer).map((datum) => ({
                      ...datum,
                      displayLabel:
                          datum.label === "Unattributed server"
                              ? datum.label
                              : React.createElement(EntityLink, { href: mcpDetailHref(datum.label) }, datum.label)
                  })),
                  label: "MCP tool calls by server",
                  notObservedMessage: "No MCP tool call was recorded.",
                  emptyMessage: "No MCP tool call was recorded.",
                  barClass: CHART_PALETTE.series3.bar
              })
            : null;
    const toolTable = isToolsObserved
        ? React.createElement<DataTableProperties<UsageSessionToolCallRow>>(DataTable, {
              data: toolRows,
              columns: toolCallColumns(),
              keyExtractor: (row) => `${row.server ?? ""}\0${row.tool}`,
              emptyMessage: "No MCP tool call was recorded for this session in the selected date range.",
              label: "MCP tool calls by tool"
          })
        : null;
    const skillTable =
        skillReads.status === "observed"
            ? React.createElement<DataTableProperties<UsageSessionSkillReadRow>>(DataTable, {
                  data: skillRows,
                  columns: skillReadColumns(),
                  keyExtractor: (row) => row.skill,
                  emptyMessage: "No skill read was recorded for this session in the selected date range.",
                  label: "Skill reads"
              })
            : null;
    const scopeNote =
        scope.kind === "task"
            ? React.createElement(
                  "p",
                  { className: MUTED_META_CLASS },
                  `Counted across worker session ${scope.sessionId}: a reused worker session also carries its other tasks' calls.`
              )
            : null;
    return panel(
        MCP_ACTIVITY_TITLE,
        React.createElement("div", { className: PANEL_CONTENT_STACK_CLASS }, statsGrid, scopeNote, serverChart, toolTable, skillTable)
    );
}

function renderProviderToolActivityPanel(spans: UsageSessionEvidence | null, scope: UsageDetailScope): React.JSX.Element | null {
    if (spans === null) return null;
    const activity = spans.providerToolActivity;
    if (activity.status !== "reported") {
        return panel(
            "Provider tool activity",
            React.createElement(
                "p",
                { className: MUTED_META_CLASS },
                activity.status === "not-reported" ? "No provider tool activity report was received." : "Provider tool activity could not be read."
            )
        );
    }
    const prefix = activity.partial ? "≥" : "";
    const cards = [
        ["Tool calls", activity.observedCalls],
        ["Completed", activity.completedCalls],
        ["Failed", activity.failedCalls],
        ["Cancelled", activity.cancelledCalls],
        ["Unknown outcome", activity.unknownOutcomes],
        ["Unmatched updates", activity.unmatchedCalls]
    ] as const;
    // Tools and waiting are inside an attempt; the rest is the model sending output, and starting and ending the attempt.
    const { runningMs, waitingMs, attemptMs } = activity;
    const restMs = runningMs === null || waitingMs === null || attemptMs === null ? null : Math.max(0, attemptMs - runningMs - waitingMs);
    const times = [
        ["Time in tools", runningMs],
        ["Waiting for the model", waitingMs],
        ["Model output and setup", restMs]
    ] as const;
    const stats = [
        ...cards.map(([title, value]) => React.createElement(StatCard, { key: title, title, value: `${prefix}${count(value)}` })),
        ...times.map(([title, value]) =>
            React.createElement(StatCard, { key: title, title, value: value === null ? NOT_OBSERVED_VALUE : formatDurationMs(value) })
        )
    ];
    const note =
        `${activity.partial ? "Partial lower bound" : "Reported activity"} across ${count(activity.reportingAttempts)} reporting attempt(s). ` +
        "Provider notifications may include native tools and MCP calls; they are not added to the gateway MCP total. Unreported attempts are not measured. Overlapping calls count once in the time." +
        (scope.kind === "task" ? " Counts cover the entire worker session, including other tasks." : "");
    return panel(
        "Provider tool activity",
        React.createElement(
            "div",
            { className: PANEL_CONTENT_STACK_CLASS },
            React.createElement(StatGrid, { columns: 3 }, ...stats),
            React.createElement("p", { className: MUTED_META_CLASS }, note)
        )
    );
}

function renderChildUsagePanel(childUsage: SessionChildUsageSummary | null | undefined): React.JSX.Element | null {
    if (!childUsage || childUsage.totalChildren === 0) return null;
    const scopeNote =
        childUsage.unavailableChildren > 0 || childUsage.partial
            ? `Observed ${childUsage.observedChildren}/${childUsage.totalChildren} delegated child session(s) in the selected date range${childUsage.partial ? " (partial)" : ""}. Tokens and cost of the ChatGPT conversation itself are unknown.`
            : `Measured across ${childUsage.observedChildren} delegated child session(s) in the selected date range. Tokens and cost of the ChatGPT conversation itself are unknown.`;
    const isTotalTokensObserved = childUsage.inputTokens !== null || childUsage.outputTokens !== null;
    const totalTokens = isTotalTokensObserved ? (childUsage.inputTokens ?? 0) + (childUsage.outputTokens ?? 0) : null;
    const cacheSubtitle = childUsage.cacheReadInputTokens === null ? "Cache reads unknown" : `${tokens(childUsage.cacheReadInputTokens)} cached`;
    const totalSubtitle = totalTokens === null ? NOT_OBSERVED_VALUE : `${tokens(totalTokens)} total`;
    // A browser transport reports no tokens or cost, so their absence is a fact of the transport.
    const unreported = <T>(value: T): T | string => (childUsage.isBrowserTransportOnly ? BROWSER_TRANSPORT_UNREPORTED_LABEL : value);
    const costValue = childUsage.estimatedCostUsd === null ? unreported(NOT_OBSERVED_VALUE) : formatCostUsd(childUsage.estimatedCostUsd);
    const requestsCard = React.createElement(StatCard, {
        title: "Child model requests",
        value: count(childUsage.modelRequests),
        subtitle: `${count(childUsage.observedChildren)} child session(s)`
    });
    const inputCard = React.createElement(StatCard, {
        title: "Child input tokens",
        value: childUsage.inputTokens === null ? unreported(tokens(null)) : tokens(childUsage.inputTokens),
        subtitle: childUsage.cacheReadInputTokens === null ? unreported(cacheSubtitle) : cacheSubtitle
    });
    const outputCard = React.createElement(StatCard, {
        title: "Child output tokens",
        value: childUsage.outputTokens === null ? unreported(tokens(null)) : tokens(childUsage.outputTokens),
        subtitle: totalTokens === null ? unreported(totalSubtitle) : totalSubtitle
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

function renderSessionGoalMcpUsageCell(summary: SessionLinkedGoalMcpUsageSummary, goalId: string): React.ReactNode {
    const entry = summary.entries.get(goalId);
    if (!entry) return "Not queried (per-page limit)";
    if (entry.evidence.status === "unavailable") {
        return React.createElement(
            "div",
            { className: FLEX_COLUMN_GAP_CLASS },
            React.createElement("span", null, "Unavailable"),
            entry.unavailableMessage && React.createElement("span", { className: MUTED_META_CLASS }, entry.unavailableMessage)
        );
    }
    const prefix = entry.evidence.partial ? "At least " : "";
    return React.createElement(
        "div",
        { className: FLEX_COLUMN_GAP_CLASS },
        React.createElement("span", null, `${prefix}${COUNT_FORMATTER.format(entry.evidence.calls)} calls`),
        React.createElement(
            "span",
            { className: MUTED_META_CLASS },
            [
                `${prefix}${COUNT_FORMATTER.format(entry.evidence.operationCalls)} operations`,
                `${prefix}${COUNT_FORMATTER.format(entry.evidence.diagnosticCalls)} diagnostics`,
                `${prefix}${COUNT_FORMATTER.format(entry.evidence.unclassifiedCalls)} unclassified`,
                `${prefix}${COUNT_FORMATTER.format(entry.evidence.errors)} errors`
            ].join(" · ")
        )
    );
}

function renderDelegatedTasksPanel(
    delegatedTasks: readonly SessionDelegatedTaskEvidence[],
    state: SessionDiagnosticsViewState,
    workspaces: ObservedProjectCatalog
): React.JSX.Element | null {
    return delegatedTasks.length > 0
        ? panel(
              "Delegated tasks",
              React.createElement<DataTableProperties<SessionDelegatedTaskEvidence>>(DataTable, {
                  data: delegatedTasks,
                  columns: [
                      ...DELEGATED_TASK_IDENTITY_COLUMNS,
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
                          cell: ({ row: { original: task } }) => workspaceCell(task.workspace, workspaces),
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
                                  : NOT_OBSERVED_VALUE,
                          meta: { weight: 200, align: "tokens" }
                      },
                      {
                          id: "goal",
                          header: "Goal",
                          cell: ({ row: { original: task } }) =>
                              task.goalId ? goalIdentifierLink(task.goalId) : task.provenanceRecorded ? "No goal" : NOT_OBSERVED_VALUE,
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
                  emptyMessage: "No delegated task was recorded.",
                  label: "Delegated tasks"
              })
          )
        : null;
}

function renderPeerRequestsPanel(peerRequests: readonly SessionPeerRequestEvidence[]): React.JSX.Element | null {
    return peerRequests.length > 0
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
                          cell: ({ row: { original: peer } }) => (peer.goalId ? goalIdentifierLink(peer.goalId) : NOT_OBSERVED_VALUE),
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
                  emptyMessage: "No peer request was recorded.",
                  label: "Peer requests"
              })
          )
        : null;
}

function renderLinkedGoalLiveness(liveness: SessionLinkedGoalEvidence["liveness"]): React.JSX.Element {
    if (!liveness) return React.createElement("span", { className: MUTED_META_CLASS }, "Continuation status: Unknown");
    const wait = liveness.waitReason?.replaceAll("_", " ") ?? "No wait recorded";
    const next = liveness.nextRecoveryAction?.replaceAll("_", " ");
    return React.createElement(
        React.Fragment,
        null,
        React.createElement("span", { className: MUTED_META_CLASS }, `Continuation wait: ${wait}`),
        next && React.createElement("span", { className: MUTED_META_CLASS }, `Next recovery: ${next}`),
        liveness.overdue && React.createElement(Tag, { children: "Overdue" }),
        liveness.pendingSince && React.createElement(InstantDisplay, { value: liveness.pendingSince, label: "Continuation pending since" }),
        liveness.lastObservedAt && React.createElement(InstantDisplay, { value: liveness.lastObservedAt, label: "Continuation last seen" }),
        liveness.lastSettlementAt && React.createElement(InstantDisplay, { value: liveness.lastSettlementAt, label: "Continuation last settled" })
    );
}

function renderLinkedGoalsPanel(
    linkedGoals: readonly SessionLinkedGoalEvidence[],
    linkedGoalsStatus: SessionDiagnosticsReport["linkedGoalsStatus"],
    goalMcpUsage: SessionLinkedGoalMcpUsageSummary | null | undefined,
    workspaces: ObservedProjectCatalog
): React.JSX.Element | null {
    if (linkedGoalsStatus === "unavailable") {
        return panel(
            LINKED_GOALS_TITLE,
            React.createElement("p", { className: CALLOUT_WARNING_CLASS, role: "status" }, "Goal association evidence is unavailable.")
        );
    }
    if (linkedGoalsStatus === "observed" && linkedGoals.length === 0) {
        return panel(LINKED_GOALS_TITLE, React.createElement("p", { className: MUTED_BODY_CLASS }, "No associated goal was recorded."));
    }
    if (linkedGoalsStatus === "partial" && linkedGoals.length === 0) {
        return panel(
            LINKED_GOALS_TITLE,
            React.createElement("p", { className: CALLOUT_WARNING_CLASS, role: "status" }, "Goal association evidence is partial.")
        );
    }
    if (linkedGoals.length === 0) return null;
    const sessionGoalMcpUsageColumn: ColumnDef<DataTableFeatures, SessionLinkedGoalEvidence, unknown> | null =
        goalMcpUsage === null || goalMcpUsage === undefined
            ? null
            : {
                  id: "sessionMcpCalls",
                  header: "MCP calls in session",
                  cell: ({ row: { original: goal } }) => renderSessionGoalMcpUsageCell(goalMcpUsage, goal.goalId),
                  meta: { weight: 250, align: "tokens" }
              };

    const unqueriedGoalsNote =
        goalMcpUsage && goalMcpUsage.unqueriedGoals > 0
            ? `${String(goalMcpUsage.unqueriedGoals)} linked goal MCP summary read(s) were skipped at the per-page limit.`
            : null;
    return panel(
        LINKED_GOALS_TITLE,
        React.createElement(
            React.Fragment,
            null,
            linkedGoalsStatus === "partial" &&
                React.createElement("p", { className: CALLOUT_WARNING_CLASS, role: "status" }, "Some goal records could not be read."),
            goalMcpUsage &&
                React.createElement("p", { className: MUTED_BODY_CLASS }, "Goal MCP calls are matched to this session and the selected time range."),
            unqueriedGoalsNote === null ? null : React.createElement("p", { className: CALLOUT_WARNING_CLASS, role: "status" }, unqueriedGoalsNote),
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
                    ...(sessionGoalMcpUsageColumn === null ? [] : [sessionGoalMcpUsageColumn]),
                    {
                        id: "workspace",
                        header: "Workspace",
                        cell: ({ row: { original: goal } }) => workspaceCell(goal.workspace, workspaces),
                        meta: { weight: 150, align: "tokens" }
                    },
                    {
                        id: "status",
                        header: "Status",
                        cell: ({ row: { original: goal } }) => {
                            const stopReason =
                                goal.stopCode?.replaceAll("_", " ") ??
                                (goal.status === "open" || goal.status === "completed" ? "Not applicable" : NOT_OBSERVED_LABEL);
                            return React.createElement(
                                "div",
                                { className: FLEX_COLUMN_GAP_CLASS },
                                React.createElement(Tag, { children: goal.status?.replaceAll("_", " ") ?? NOT_OBSERVED_LABEL }),
                                React.createElement("span", { className: MUTED_META_CLASS }, `Stop: ${stopReason}`),
                                renderLinkedGoalLiveness(goal.liveness)
                            );
                        },
                        meta: { weight: 150, align: "tokens" }
                    },
                    {
                        id: "progress",
                        header: "Progress",
                        cell: ({ row: { original: goal } }) => (goal.progressPercent === null ? NOT_OBSERVED_VALUE : `${goal.progressPercent}%`),
                        meta: { weight: 90, align: "tokens" }
                    },
                    {
                        id: "budget",
                        header: "Budget use",
                        cell: ({ row: { original: goal } }) =>
                            [
                                `Continuations ${goal.budget.continuationsDispatched ?? NOT_OBSERVED_LABEL} / ${goal.budget.maxContinuations ?? NOT_OBSERVED_LABEL}`,
                                `Active ${goal.budget.activeElapsedMs === null ? NOT_OBSERVED_LABEL : formatDurationMs(goal.budget.activeElapsedMs)} / ${goal.budget.maxWallTimeMinutes === null ? NOT_OBSERVED_LABEL : `${String(goal.budget.maxWallTimeMinutes)} min`}`,
                                `No progress ${goal.budget.consecutiveNoProgress ?? NOT_OBSERVED_LABEL} / ${goal.budget.maxNoProgressContinuations ?? NOT_OBSERVED_LABEL}`
                            ].join(" · "),
                        meta: { weight: 230, align: "tokens" }
                    },
                    {
                        id: "latestAttempt",
                        header: "Latest continuation",
                        cell: ({ row: { original: goal } }) => {
                            if (goal.latestAttemptObserved !== true) return NOT_OBSERVED_VALUE;
                            const attempt = goal.latestAttempt;
                            if (!attempt) return "No continuation attempt was recorded.";
                            return React.createElement(
                                "div",
                                { className: "space-y-1" },
                                React.createElement(Tag, {
                                    children: [attempt.status, attempt.mode]
                                        .filter(Boolean)
                                        .map((value) => value?.replaceAll("_", " "))
                                        .join(" · ")
                                }),
                                React.createElement(
                                    "div",
                                    { className: MUTED_META_CLASS },
                                    "Requested: ",
                                    attempt.requestedAt
                                        ? React.createElement(InstantDisplay, {
                                              value: attempt.requestedAt,
                                              label: "Continuation requested"
                                          })
                                        : NOT_OBSERVED_VALUE,
                                    " · Claimed: ",
                                    attempt.claimedAt
                                        ? React.createElement(InstantDisplay, {
                                              value: attempt.claimedAt,
                                              label: "Continuation claimed"
                                          })
                                        : NOT_OBSERVED_VALUE,
                                    " · Settled: ",
                                    attempt.settledAt
                                        ? React.createElement(InstantDisplay, {
                                              value: attempt.settledAt,
                                              label: "Continuation settled"
                                          })
                                        : NOT_OBSERVED_VALUE,
                                    " · Delivery: ",
                                    attempt.deliveryEvidence?.replaceAll("_", " ") ?? NOT_OBSERVED_LABEL
                                )
                            );
                        },
                        meta: { weight: 300, align: "tokens" }
                    },
                    {
                        id: "verificationChecks",
                        header: "Gateway checks",
                        cell: ({ row: { original: goal } }) => {
                            const checks = goal.verificationChecks;
                            if (!checks) return NOT_OBSERVED_VALUE;
                            const other =
                                checks.interrupted === null || checks.unavailable === null || checks.unknown === null
                                    ? NOT_OBSERVED_LABEL
                                    : String(checks.interrupted + checks.unavailable + checks.unknown);
                            return [
                                `${checks.total ?? NOT_OBSERVED_LABEL} total`,
                                `${checks.passed ?? NOT_OBSERVED_LABEL} passed`,
                                `${checks.failed ?? NOT_OBSERVED_LABEL} failed`,
                                `${checks.pending ?? NOT_OBSERVED_LABEL} pending`,
                                `${checks.blocked ?? NOT_OBSERVED_LABEL} blocked`,
                                `${other} other`,
                                `${checks.stale ?? NOT_OBSERVED_LABEL} stale`
                            ].join(" · ");
                        },
                        meta: { weight: 260, align: "tokens" }
                    },
                    {
                        id: "lifecycle",
                        header: "Lifecycle",
                        cell: ({ row: { original: goal } }) =>
                            React.createElement(
                                "div",
                                { className: FLEX_COLUMN_GAP_CLASS },
                                React.createElement(
                                    "span",
                                    null,
                                    "Created: ",
                                    goal.createdAt
                                        ? React.createElement(InstantDisplay, { value: goal.createdAt, label: "Goal created" })
                                        : NOT_OBSERVED_VALUE
                                ),
                                React.createElement(
                                    "span",
                                    null,
                                    "Updated: ",
                                    goal.updatedAt
                                        ? React.createElement(InstantDisplay, { value: goal.updatedAt, label: "Goal updated" })
                                        : NOT_OBSERVED_VALUE
                                )
                            ),
                        meta: { weight: 190, align: "tokens" }
                    }
                ],
                keyExtractor: (goal) => goal.goalId,
                emptyMessage: "No associated goal was recorded.",
                label: LINKED_GOALS_TITLE
            })
        )
    );
}

function renderAcpPinsPanel(
    acpPins: readonly AcpPinRecord[],
    childUsageById: ReadonlyMap<string, SessionChildUsageEntry>,
    state: SessionDiagnosticsViewState
): React.JSX.Element | null {
    return acpPins.length > 0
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
                          cell: ({ row: { original: pin } }) => roleCell(pin.role),
                          meta: ROLE_COLUMN_META
                      },
                      {
                          id: "provider",
                          header: "Provider",
                          cell: ({ row: { original: pin } }) => providerCell(pin.provider),
                          meta: { weight: 140, align: "tokens" }
                      },
                      {
                          id: "model",
                          header: "Allocated model",
                          cell: ({ row: { original: pin } }) => modelCell(pin.model, pin.provider),
                          meta: { weight: 180, align: "tokens" }
                      },
                      {
                          id: "servedModel",
                          header: "Provider-confirmed model",
                          cell: ({ row: { original: pin } }) => (pin.servedModel ? modelCell(pin.servedModel, pin.provider) : pinServedModel(pin)),
                          meta: { weight: 180, align: "tokens" }
                      },
                      {
                          id: "tokens",
                          header: "Measured tokens",
                          cell: ({ row: { original: pin } }) => {
                              const usage = childUsageById.get(pin.sessionId);
                              if (
                                  pin.transport === "opencli" &&
                                  (!usage || !usage.available || (usage.inputTokens === null && usage.outputTokens === null))
                              )
                                  return BROWSER_TRANSPORT_UNREPORTED_LABEL;
                              if (!usage || !usage.available) return NOT_OBSERVED_VALUE;
                              if (usage.inputTokens === null && usage.outputTokens === null) return NOT_OBSERVED_VALUE;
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
                          // ACP's session ID, or the ChatGPT conversation an OpenCLI
                          // session is pinned to: each transport's own session identity.
                          header: "Transport session",
                          cell: ({ row: { original: pin } }) => pinTransportSession(pin),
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
                  emptyMessage: "No ACP session pins were recorded."
              })
          )
        : null;
}

function renderOverviewCharts(report: SessionDiagnosticsReport, isWithoutRollouts: boolean): React.ReactNode[] {
    const aggregates = report.aggregates;
    const routerObserved = report.found && (report.router.length > 0 || aggregates.routerRequests > 0);
    const byProvider = routerObserved
        ? chartData(Object.fromEntries(Object.entries(aggregates.byProvider).map(([provider, stats]) => [provider, stats.requests])))
        : null;
    const hasRolloutEvidence = report.found && report.threads.length > 0;
    const failuresByCategory = hasRolloutEvidence ? chartData(aggregates.toolFailuresByCategory) : null;
    const skippedByReason = chartData(aggregates.routerSkippedByReason);
    const tools = report.found && aggregates.toolCallsCoverage === "observed" ? chartData(aggregates.toolCallsByName) : null;
    const retainedTools = tools ?? [];
    const topTools = retainedTools.slice(0, 10);
    const toolCallsNotObservedMessage = "Tool call evidence is unavailable because no transcript of this session was found.";
    const toolCallsEmptyMessage = "No tool calls were recorded in this session.";
    const turns = hasRolloutEvidence ? chartData(aggregates.turnsByOutcome) : null;
    const allToolsChart =
        retainedTools.length > topTools.length
            ? React.createElement(BarChart, {
                  data: retainedTools,
                  label: "All retained tool calls by name",
                  notObservedMessage: toolCallsNotObservedMessage,
                  emptyMessage: toolCallsEmptyMessage,
                  barClass: CHART_PALETTE.series3.bar
              })
            : null;
    const toolCallsDisclosure =
        allToolsChart === null
            ? null
            : React.createElement(
                  "details",
                  { className: "flex flex-col gap-2", "data-retained-tool-expansion": "true" },
                  React.createElement(
                      "summary",
                      {
                          className: "cursor-pointer rounded text-sm text-fg-secondary"
                      },
                      `Show all ${String(retainedTools.length)} retained tool names`
                  ),
                  allToolsChart
              );
    const toolCallsChart = React.createElement(
        React.Fragment,
        null,
        retainedTools.length === 0
            ? null
            : React.createElement(
                  "p",
                  { className: MUTED_BODY_CLASS, "data-retained-tool-count": String(retainedTools.length) },
                  `Showing ${String(topTools.length)} of ${String(retainedTools.length)} retained tool names; the report does not state whether additional names were omitted upstream.`
              ),
        React.createElement(BarChart, {
            data: tools === null ? null : topTools,
            label: "Top tool calls",
            notObservedMessage: toolCallsNotObservedMessage,
            emptyMessage: toolCallsEmptyMessage,
            barClass: CHART_PALETTE.series3.bar
        }),
        toolCallsDisclosure
    );
    return [
        panel(
            "Requests by provider",
            React.createElement(BarChart, {
                data: byProvider,
                label: "Requests by provider",
                notObservedMessage: "Router request evidence is unavailable for this session.",
                emptyMessage: "No requests were recorded for this session.",
                barClass: CHART_PALETTE.series1.bar
            })
        ),
        isWithoutRollouts
            ? null
            : panel(
                  "Turns by outcome",
                  React.createElement(BarChart, {
                      data: turns,
                      label: "Turns by outcome",
                      notObservedMessage: "Turn outcome evidence is unavailable because no transcript of this session was found.",
                      emptyMessage: "No turn outcomes were recorded in this session.",
                      barClass: CHART_PALETTE.series2.bar
                  })
              ),
        isWithoutRollouts ? null : panel("Top tool calls", toolCallsChart),
        isWithoutRollouts
            ? null
            : panel(
                  "Tool failures by category",
                  React.createElement(BarChart, {
                      data: failuresByCategory,
                      label: "Tool failures by category",
                      notObservedMessage: "Tool failure evidence is unavailable because no transcript of this session was found.",
                      emptyMessage: "No tool failures were recorded in this session.",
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
            : React.createElement("div")
    ];
}

function renderOverview(
    report: SessionDiagnosticsReport,
    spans: UsageSessionEvidence | null,
    spansFailure: SessionDiagnosticsFailure | null,
    childUsage: SessionChildUsageSummary | null | undefined,
    state: SessionDiagnosticsViewState,
    goalMcpUsage: SessionLinkedGoalMcpUsageSummary | null | undefined,
    workspaces: ObservedProjectCatalog
): React.JSX.Element[] {
    const aggregates = report.aggregates;

    const acpPins = report.acpPins ?? [];
    const delegatedTasks = report.delegatedTasks ?? [];
    const peerRequests = report.peerRequests ?? [];
    const linkedGoals = report.linkedGoals ?? [];
    const linkedGoalsStatus = report.linkedGoalsStatus;
    const childUsageById = new Map((childUsage?.children ?? []).map((entry) => [entry.sessionId, entry]));
    const sessionThreadColumns = threadColumns(state, report.router);
    const skillRows = sessionSkillUsage(report);
    const sessionSkillColumns = skillUsageColumns(state);
    const worker = scopedSessionPin(report);
    // A native host and a managed worker have no rollout, so the panels read
    // from one do not apply. The worker's tokens are on the Router's spans.
    const isWithoutRollouts = (worker !== undefined || report.nativeSession !== undefined) && report.threads.length === 0;

    const transcript = scopedNativeTranscript(report, state);
    const nativeUsageAggregate = scopedNativeUsageAggregate(report, state);
    const nativeSessionPanel = report.nativeSession
        ? panel(
              worker ? "Parent native session" : "Native session",
              React.createElement(
                  "div",
                  { className: PANEL_CONTENT_STACK_CLASS },
                  renderNativeSummaryGrid(report.nativeSession, report.clientSurface, workspaces),
                  transcript === undefined && worker === undefined
                      ? React.createElement(
                            "p",
                            { className: MUTED_BODY_CLASS },
                            report.nativeSession?.invocationEvidence
                                ? "The host transcript, token usage and turn completion are unavailable. Host invocations and session-level operation categories are shown separately."
                                : "The host transcript, model usage and turn completion are unavailable. The session's MCP tool calls and linked delegated child sessions are reported separately below."
                        )
                      : null
              )
          )
        : null;

    const delegatedTasksPanel = renderDelegatedTasksPanel(delegatedTasks, state, workspaces);

    const peerRequestsPanel = renderPeerRequestsPanel(peerRequests);

    const linkedGoalsPanel = renderLinkedGoalsPanel(linkedGoals, linkedGoalsStatus, goalMcpUsage, workspaces);

    return [
        React.createElement(
            "div",
            { className: PAGE_SECTION_STACK_CLASS },
            nativeSessionPanel,
            transcript === undefined ? renderNativeUsageAggregatePanel(nativeUsageAggregate) : renderNativeTranscriptPanel(transcript),
            renderNativeInvocationEvidencePanel(ownNativeSession(report)?.invocationEvidence),
            renderMcpActivityPanel(spans, spansFailure, state.scope),
            renderProviderToolActivityPanel(spans, state.scope),
            renderChildUsagePanel(childUsage),
            delegatedTasksPanel,
            peerRequestsPanel,
            linkedGoalsPanel,
            renderAcpPinsPanel(acpPins, childUsageById, state),
            isWithoutRollouts && worker === undefined ? null : panel("Session tokens", sessionTokensFor(report, spans)),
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
            !isWithoutRollouts || aggregates.routerRequests > 0
                ? panel("Router and turns", routerTurnStats(aggregates, spans?.estimatedCostUsd ?? null))
                : null,
            isWithoutRollouts ? null : panel("Context, prompts and tools", contextPromptToolStats(aggregates)),
            panel("Delegation", delegationStats(report.delegation)),
            ...renderOverviewCharts(report, isWithoutRollouts),
            isWithoutRollouts
                ? null
                : panel(
                      "Threads",
                      React.createElement<DataTableProperties<SessionThreadTrace>>(DataTable, {
                          data: report.threads,
                          columns: sessionThreadColumns,
                          keyExtractor: (thread) => thread.id,
                          emptyMessage: "No thread was recorded for this session.",
                          label: "Session threads"
                      })
                  ),
            isWithoutRollouts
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
Threads & Turns.
------------------------------------------------------------------
*/

function turnColumns(): readonly ColumnDef<DataTableFeatures, SessionThreadTrace["turns"][number], unknown>[] {
    return [
        {
            id: "turn",
            header: "Turn",
            cell: ({ row: { original: turn } }) => turn.turnId || NOT_OBSERVED_VALUE,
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
    const skillReads = skillReadList(threadSkillReads(thread));
    return React.createElement(
        DetailGrid,
        { columns: 3 },
        React.createElement(DetailValue, { label: "Model" }, threadModelCell(thread, routerSummary)),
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
        React.createElement(DetailValue, { label: "SKILL.md reads" }, skillReads),
        React.createElement(
            DetailValue,
            { label: "Skills loaded by root" },
            Object.entries(efficiency?.prompt.skillsByRoot ?? {})
                .map(([root, loaded]) => `${root}: ${loaded}`)
                .join(" · ") || NOT_OBSERVED_VALUE
        ),
        React.createElement(
            DetailValue,
            { label: "Pre-edit investigation" },
            thread.investigation.observed
                ? `${count(thread.investigation.toolCalls)} calls, ${count(
                      thread.investigation.filesRead
                  )} files read, ${count(thread.investigation.repeatedReads)} repeated`
                : NOT_OBSERVED_VALUE
        ),
        React.createElement(
            DetailValue,
            { label: "Context searches" },
            thread.investigation.observed
                ? `${count(thread.investigation.searches)} searches, ${count(thread.investigation.repeatedSearches)} repeated`
                : NOT_OBSERVED_VALUE
        ),
        React.createElement(
            DetailValue,
            { label: "Context MCP calls" },
            thread.investigation.observed
                ? `ccc ${count(thread.investigation.context.ccc)} · graph ${count(
                      thread.investigation.context.graph
                  )} · lsp ${count(thread.investigation.context.lsp)}`
                : NOT_OBSERVED_VALUE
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
            emptyMessage: "No turn was recorded for this thread.",
            label: "Thread turns"
        })
    );
    const gapsPanel = panel(
        "Silences of a minute or more",
        React.createElement<DataTableProperties<SessionThreadTrace["gaps"][number]>>(DataTable, {
            data: thread.gaps,
            columns: gapColumns(),
            keyExtractor: (gap) => `${thread.id}:${gap.at}:${gap.before}`,
            emptyMessage: "No silence of a minute or more was recorded.",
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
    const turnEvidencePanel =
        thread.turnEvidence === undefined
            ? null
            : panel(
                  "Codex rollout per-turn evidence",
                  React.createElement(
                      "div",
                      { className: PANEL_CONTENT_STACK_CLASS },
                      renderNativeTranscriptTurnsSection(thread.turnEvidence, thread.turnEvidence.coverage === "observed"),
                      React.createElement(
                          "p",
                          { className: MUTED_BODY_CLASS },
                          "Source: recorded Codex rollout for this thread. Per-turn segments reflect explicit task starts, redacted operation categories and incremental token snapshots; managed Router and OTel span telemetry remain separate."
                      )
                  )
              );
    return React.createElement(
        "div",
        { className: PAGE_SECTION_STACK_CLASS },
        threadDetailPanel,
        turnsPanel,
        turnEvidencePanel,
        gapsPanel,
        rolloutItemsPanel
    );
}

function renderNativeObservedTurnsPanel(
    turns: readonly NativeObservedTurn[] | undefined,
    status: NativeObservedTurnsStatus | undefined
): React.JSX.Element {
    if (!turns || turns.length === 0) {
        const message =
            status === "observed"
                ? "No assistant turn was recorded in the browser for this session."
                : status === "partial"
                  ? "The turn history from the browser is partial; some records could not be read."
                  : "Native turn history is unavailable. Turn timing is recorded only while browser tracking is on; MCP tool calls are not equated to assistant turns.";
        return panel(
            "Native turns",
            React.createElement(
                "p",
                { className: status === "partial" ? CALLOUT_WARNING_CLASS : MUTED_BODY_CLASS, role: status === "partial" ? "status" : undefined },
                message
            )
        );
    }
    return panel(
        "Turns seen in the browser",
        React.createElement(
            "div",
            { className: PANEL_CONTENT_STACK_CLASS },
            status === "partial" &&
                React.createElement(
                    "p",
                    { className: CALLOUT_WARNING_CLASS, role: "status" },
                    "Some turn records from the browser could not be read."
                ),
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
                        cell: ({ row: { original: turn } }) =>
                            turn.durationMs === null ? NOT_OBSERVED_VALUE : `${Math.round(turn.durationMs / 100) / 10}s`,
                        meta: { weight: 90, align: "tokens" }
                    },
                    {
                        id: "interTurn",
                        header: "Inter-turn",
                        cell: ({ row: { original: turn } }) =>
                            turn.interTurnMs === null ? NOT_OBSERVED_VALUE : `${Math.round(turn.interTurnMs / 100) / 10}s`,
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
                        cell: ({ row: { original: turn } }) => (turn.goalId ? goalIdentifierLink(turn.goalId) : NOT_OBSERVED_VALUE),
                        meta: { weight: 100, align: "tokens" }
                    }
                ],
                keyExtractor: (turn) => turn.turnKey,
                emptyMessage: "No turn was recorded in the browser.",
                label: "Turns seen in the browser"
            })
        )
    );
}

function renderThreads(report: SessionDiagnosticsReport, state: SessionDiagnosticsViewState): React.JSX.Element {
    const selected = state.threadId ? report.threads.filter((thread) => thread.id === state.threadId) : report.threads;
    const thread = selected[0] ?? null;
    const threadContent =
        thread === null
            ? React.createElement(
                  "p",
                  { className: MUTED_BODY_CLASS },
                  report.acpPins && report.acpPins.length > 0
                      ? "No Codex rollout thread was recorded; delegated ACP child sessions are listed on Overview and Router Requests."
                      : "No thread was recorded for this session."
              )
            : renderSelectedThreadPanels(thread, report, state);
    return React.createElement(
        "div",
        { className: PAGE_SECTION_STACK_CLASS },
        renderNativeTranscriptPanel(scopedNativeTranscript(report, state)),
        report.nativeSession && report.clientSurface === "chatgpt"
            ? renderNativeObservedTurnsPanel(report.nativeSession.observedTurns, report.nativeSession.observedTurnsStatus)
            : null,
        report.threads.length > 0
            ? React.createElement(FacetLinks, {
                  label: "Thread",
                  options: [
                      { value: ALL_FACET, label: "All threads" },
                      ...report.threads.map((entry) => ({ value: entry.id, label: entry.nickname ?? entry.id }))
                  ],
                  selected: state.threadId ?? ALL_FACET,
                  href: (id) => sessionViewHref(state, { threadId: id === ALL_FACET ? undefined : id, itemsOffset: 0 })
              })
            : null,
        threadContent
    );
}

/*
------------------------------------------------------------------
Failures & Hooks.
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
            cell: ({ row: { original: row } }) => toolNameSegments(row.tool),
            meta: { weight: 180, align: "tokens" }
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
            cell: ({ row: { original: row } }) => providerCell(row.provider),
            meta: { weight: 120, align: "tokens" }
        },
        {
            id: "status",
            header: "Status",
            cell: ({ row: { original: row } }) => (row.status === null ? NOT_OBSERVED_VALUE : String(row.status)),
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

function renderFailures(report: SessionDiagnosticsReport, spans: UsageSessionEvidence | null, state: SessionDiagnosticsViewState): React.JSX.Element {
    const allRows = failureRows(report);
    const rows = state.failureCategory ? allRows.filter((row) => row.category === state.failureCategory) : allRows;
    const categories = TOOL_FAILURE_CATEGORIES.filter((category) => allRows.some((row) => row.category === category));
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

    return React.createElement(
        "div",
        { className: PAGE_SECTION_STACK_CLASS },
        React.createElement(FacetLinks, {
            label: "Failure category",
            options: [{ value: ALL_FACET, label: "All categories" }, ...categories.map((category) => ({ value: category, label: category }))],
            selected: state.failureCategory ?? ALL_FACET,
            href: (category) => sessionViewHref(state, { failureCategory: category === ALL_FACET ? undefined : category })
        }),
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
                              cell: ({ row: { original: span } }) => roleCell(span.role),
                              meta: ROLE_COLUMN_META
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
                          ...DELEGATED_TASK_IDENTITY_COLUMNS,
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
        panel("Router failures", routerFailureTable)
    );
}

/*
------------------------------------------------------------------
Router Requests.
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
                        cell: ({ row: { original: event } }) => providerCell(event.provider),
                        meta: { weight: 120, align: "tokens" }
                    },
                    {
                        id: "model",
                        header: "Model",
                        cell: ({ row: { original: event } }) => modelCell(event.model, event.provider),
                        meta: { weight: 140, align: "tokens" }
                    },
                    {
                        id: "outcome",
                        header: "Outcome",
                        cell: ({ row: { original: event } }) => event.outcome ?? NOT_OBSERVED_VALUE,
                        meta: { weight: 110, align: "tokens" }
                    },
                    {
                        id: "elapsed",
                        header: "Elapsed (ms)",
                        cell: ({ row: { original: event } }) => (event.elapsedMs === null ? NOT_OBSERVED_VALUE : String(event.elapsedMs)),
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
        scopedNativeTranscript(report, state)
            ? React.createElement(
                  "p",
                  { className: MUTED_BODY_CLASS },
                  "This tab shows managed Router requests. Native provider request evidence is separate on Overview."
              )
            : null,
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
                emptyMessage: "No router request was recorded for this session.",
                label: "Router summary"
            })
        ),
        routerEventsPanel
    );
}

/*
------------------------------------------------------------------
OTel Spans.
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
                    : NOT_OBSERVED_VALUE,
            meta: { weight: 180, align: "tokens" }
        },
        {
            id: "provider",
            header: "Provider",
            cell: ({ row: { original: span } }) => providerCell(span.provider),
            meta: { weight: 110, align: "tokens" }
        },
        {
            id: "role",
            header: "Role",
            cell: ({ row: { original: span } }) => roleCell(span.role),
            meta: ROLE_COLUMN_META
        },
        {
            id: "input",
            header: "Input",
            cell: ({ row: { original: span } }) => (span.inputTokens === null ? NOT_OBSERVED_VALUE : COUNT_FORMATTER.format(span.inputTokens)),
            meta: { weight: 90, align: "tokens" }
        },
        {
            id: "output",
            header: "Output",
            cell: ({ row: { original: span } }) => (span.outputTokens === null ? NOT_OBSERVED_VALUE : COUNT_FORMATTER.format(span.outputTokens)),
            meta: { weight: 90, align: "tokens" }
        },
        {
            id: "effort",
            header: "Effort",
            cell: ({ row: { original: span } }) => span.reasoningEffort ?? NOT_OBSERVED_VALUE,
            meta: { weight: 90, align: "tokens" }
        },
        {
            id: "first-output",
            header: "First output",
            cell: ({ row: { original: span } }) => (span.firstOutputMs === null ? NOT_OBSERVED_VALUE : formatDurationMs(span.firstOutputMs)),
            meta: { weight: 110, align: "tokens" }
        },
        {
            id: "cost",
            header: "Cost",
            cell: ({ row: { original: span } }) => (span.costUsd === null ? NOT_OBSERVED_VALUE : formatCostUsd(span.costUsd)),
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
    const pageSizeFacet = React.createElement(FacetLinks, {
        label: "Page size",
        options: USAGE_SPAN_PAGE_SIZES.map((size) => ({ value: `${size}`, label: `${size}` })),
        selected: String(state.spanLimit),
        href: (size) => sessionViewHref(state, { spanLimit: Number(size), spanOffset: 0 })
    });
    const columns = spanColumns();
    return React.createElement(
        "div",
        { className: "flex flex-col gap-4" },
        childLinks,
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center gap-3" },
            pageSizeFacet,
            React.createElement(FacetLinks<"desc" | "asc">, {
                label: "Sort",
                options: [
                    { value: "desc", label: "Newest first" },
                    { value: "asc", label: "Oldest first" }
                ],
                selected: state.spanSort,
                href: (sort) => sessionViewHref(state, { spanSort: sort, spanOffset: 0 })
            })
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
The view.
------------------------------------------------------------------
*/

export function SessionDiagnosticsView({
    state,
    report,
    diagnosticsFailure,
    spans,
    spansFailure,
    childUsage,
    goalMcpUsage,
    observedProjectCatalog = unavailableObservedProjectCatalog(),
    spanHrefFor,
    task,
    spansSince
}: SessionDiagnosticsViewProperties): React.JSX.Element {
    // The page is rendered per request, so its live state is read against the
    // instant it is rendered.
    const renderedAt = Date.now();
    const body = ((): React.JSX.Element => {
        if (diagnosticsFailure !== null) {
            return React.createElement("p", { className: CALLOUT_ERROR_CLASS, role: "status" }, diagnosticsFailure.message);
        }
        if (report === null) {
            return React.createElement("p", { className: MUTED_BODY_CLASS }, "The session diagnostics could not be read.");
        }
        const transcript = scopedNativeTranscript(report, state);
        const nativeUsageAggregate = scopedNativeUsageAggregate(report, state);
        const hasExtendedEvidence =
            (transcript !== undefined && transcript.status !== "unavailable") ||
            (nativeUsageAggregate !== undefined && nativeUsageAggregate.coverage !== "unavailable") ||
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
                renderNativeSummaryGrid(report.nativeSession, report.clientSurface, observedProjectCatalog),
                transcript === undefined
                    ? React.createElement(
                          "p",
                          { className: MUTED_BODY_CLASS },
                          "AutoDev knows when this session started and ended. Its transcript, per-turn usage and Router diagnostics are unavailable."
                      )
                    : renderNativeTranscriptPanel(transcript)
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
                    ...renderOverview(report, spans, spansFailure, childUsage, state, goalMcpUsage, observedProjectCatalog)
                );
            }
        }
    })();

    return React.createElement(
        "div",
        { className: PAGE_SECTION_STACK_CLASS, "data-session-diagnostics": "true" },
        React.createElement(WorkspaceCheckouts, {
            catalog: observedProjectCatalog,
            identityValue: recordedWorkspace(report, state.scope.kind, task?.workspace)
        }),
        task === null || task === undefined
            ? null
            : renderTaskScopePanel(
                  task,
                  {
                      firstFileChange: firstFileChangeValue(task, report?.changeAttribution),
                      firstTestRun: firstTestRunValue(task, spans, spansSince),
                      tools: toolTimeValue(task, spans, spansSince)
                  },
                  state,
                  observedProjectCatalog
              ),
        report === null
            ? React.createElement("div")
            : React.createElement(
                  "div",
                  { className: PANEL_CONTENT_STACK_CLASS },
                  renderContextHeader(report, renderedAt, state, observedProjectCatalog),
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
