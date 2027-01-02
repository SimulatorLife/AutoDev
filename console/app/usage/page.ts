import {
    type ChatgptConversationReference,
    type ChatgptGoalOperatorView,
    type DelegatedTaskEvidence,
    exactGoalId,
    exactTaskId,
    isExactExecutionReference,
    isHistoricalUsageSelection,
    nativeSessionIdentityForRequestedId,
    type SessionDiagnosticsReport,
    type UsageFilterSelection,
    type UsageGoalMcpCallEvidence,
    type UsageHistoricalTimeRange,
    type UsageOperationGoalUsageResult,
    type UsageOperationQueryFor,
    usageOperationQueryForSelection,
    type UsageOperationResponse,
    type UsageOperationSessionSpansResult,
    type UsageOperationTraceDetailResult,
    type UsageRefreshQuery,
    type UsageSessionEvidence,
    type UsageSessionQuerySelection,
    type UsageSessionSpanSortDirection
} from "@simulatorlife/autodev-core";
import type { Metadata } from "next";
import { redirect } from "next/navigation.js";
import React from "react";

import type { BreadcrumbsProperties } from "../../src/components/navigation/Breadcrumbs.ts";
import { ResourceUnavailable } from "../../src/components/status/ResourceUnavailable.ts";
import { InstantDisplay } from "../../src/components/ui/InstantDisplay.ts";
import { MUTED_BODY_CLASS } from "../../src/components/ui/text-classes.ts";
import { WorkspaceCheckouts } from "../../src/components/WorkspaceCheckouts.ts";
import { ChatgptGoalDetail } from "../../src/features/mcps/chatgpt-goals/index.ts";
import { ChangeAttributionPanel } from "../../src/features/usage/ChangeAttributionPanel.ts";
import { ChatgptVerificationAction } from "../../src/features/usage/ChatgptVerificationAction.ts";
import { GoalMcpActivityPanel } from "../../src/features/usage/GoalMcpActivityPanel.ts";
import {
    type SessionChildUsageEntry,
    type SessionChildUsageSummary,
    type SessionDiagnosticsFailure,
    SessionDiagnosticsView,
    type SessionDiagnosticsViewState,
    type SessionLinkedGoalMcpUsageEntry,
    type SessionLinkedGoalMcpUsageSummary
} from "../../src/features/usage/SessionDiagnosticsView.ts";
import { windowedSpanEvidence } from "../../src/features/usage/task-window.ts";
import { UsageFleetDiagnosticsView, type UsageFleetFailure } from "../../src/features/usage/UsageFleetDiagnosticsView.ts";
import {
    USAGE_TRACE_ORIGIN_PARAM,
    type UsageMcpInventory,
    type UsageTraceLookup,
    UsageView,
    type UsageViewProperties
} from "../../src/features/usage/UsageView.ts";
import type { CanonicalNavSection } from "../../src/lib/navigation.ts";
import { type ObservedProjectCatalog, unavailableObservedProjectCatalog } from "../../src/lib/observed-project-context.ts";
import { sessionDetailScope, taskDetailScope, usageScopeHref, usageSessionHref } from "../../src/lib/routes.ts";
import {
    type ControlApiConfig,
    controlApiFailureCode,
    type ControlApiResult,
    fetchChangeAttribution,
    fetchChatgptConversationLookup,
    fetchChatgptGoals,
    fetchDelegatedTaskLookup,
    fetchFleetSessionScan,
    fetchHookDenials,
    fetchMcpRuntime,
    fetchMcps,
    fetchSearch,
    fetchSessionDiagnostics,
    fetchUsageOperation,
    fetchWorkspaces
} from "../../src/lib/server/control-api.ts";
import { loadUsageActiveSessions } from "../../src/lib/server/usage-active-sessions.ts";
import { type UsageSearchParameters, usageSelectionWindow, usageViewStateFromSearchParameters } from "../../src/lib/server/usage-page-state.ts";
import { ConsolePageShell, readNodeContext } from "../_console.ts";

export const dynamic = "force-dynamic";
const NOT_CONFIGURED = "not-configured";
const HTTP_ERROR = "http-error";
const FLEET_SCAN_LIMIT = 20;
const SPAN_ID_PATTERN = /^[a-fA-F0-9]{16}$/u;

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

function usageTraceDetailLookup(result: UsageOperationTraceDetailResult): UsageTraceLookup {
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
        default: {
            return { kind: "unavailable" };
        }
    }
}

function usageTraceLookup(result: ControlApiResult<UsageOperationResponse> | null): UsageTraceLookup {
    if (result === null) return { kind: NOT_CONFIGURED };
    if (result.kind === "unauthorized") return { kind: "unauthorized" };
    if (result.kind === HTTP_ERROR) return { kind: HTTP_ERROR, status: result.status };
    if (result.kind !== "ok" || result.data.scope !== "trace-detail") return { kind: "unavailable" };
    return usageTraceDetailLookup(result.data.result);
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
function spansFailureFor(result: Exclude<UsageOperationSessionSpansResult, { readonly kind: "ok" }>): SessionDiagnosticsFailure {
    switch (result.kind) {
        case "unauthorized": {
            return diagnosticsFailure(
                "autodev_usage_unauthorized",
                `The Usage endpoint returned HTTP ${result.status}; the Runtime Usage credential was rejected.`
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
                "Set AUTODEV_OPENLIT_USAGE_TOKEN in the Runtime environment or Runtime secret file to read span evidence."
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

type UsageSessionSpanPage = Extract<UsageOperationSessionSpansResult, { readonly kind: "ok" }>["data"];

type SessionSpansRead =
    { readonly kind: "ok"; readonly data: UsageSessionEvidence } | { readonly kind: "failed"; readonly failure: SessionDiagnosticsFailure };

function usageSessionEvidenceForView(page: UsageSessionSpanPage): UsageSessionEvidence {
    return {
        total: page.total,
        limit: page.limit,
        offset: page.offset,
        hasMore: page.hasMore,
        partial: page.partial,
        estimatedCostUsd: page.estimatedCostUsd,
        spans: page.spans.map(({ toolName, goalId, ...span }) => ({
            ...span,
            ...(toolName !== undefined && { toolName }),
            ...(goalId !== undefined && { goalId })
        })),
        toolCalls: page.toolCalls,
        toolElapsedMs: page.toolElapsedMs,
        skillReads: page.skillReads,
        providerToolActivity: page.providerToolActivity
    };
}

function sessionSpansRead(result: ControlApiResult<UsageOperationResponse> | null): SessionSpansRead {
    if (result === null) {
        return {
            kind: "failed",
            failure: diagnosticsFailure(
                "autodev_control_api_not_configured",
                "The Control API credential is not configured, so session span evidence cannot be read."
            )
        };
    }
    if (result.kind !== "ok") return { kind: "failed", failure: controlApiFailure(result) };
    if (result.data.scope !== "session-spans") {
        return {
            kind: "failed",
            failure: diagnosticsFailure("autodev_usage_invalid_response", "The Control API returned a different Usage scope.")
        };
    }
    if (result.data.result.kind !== "ok") {
        return { kind: "failed", failure: spansFailureFor(result.data.result) };
    }
    return { kind: "ok", data: usageSessionEvidenceForView(result.data.result.data) };
}

type GoalMcpUsageRead =
    | { readonly evidence: UsageGoalMcpCallEvidence; readonly unavailableMessage: null }
    | { readonly evidence: null; readonly unavailableMessage: string };

function goalMcpUsageRead(result: ControlApiResult<UsageOperationResponse> | null): GoalMcpUsageRead {
    if (result === null) return { evidence: null, unavailableMessage: "Control API credential is not configured." };
    if (result.kind !== "ok") return { evidence: null, unavailableMessage: result.message };
    if (result.data.scope !== "goal-usage") {
        return { evidence: null, unavailableMessage: "The Control API returned a different Usage scope." };
    }
    const usage = result.data.result;
    return usage.kind === "ok"
        ? { evidence: usage.data, unavailableMessage: null }
        : { evidence: null, unavailableMessage: goalMcpUsageFailure(usage) };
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

function sessionUsageOperationQuery<Scope extends "session-spans" | "goal-usage">(
    query: UsageSessionQuerySelection,
    scope: Scope
): UsageOperationQueryFor<Scope> {
    return {
        scope,
        range: query.range,
        ...(query.range === "CUSTOM" && {
            startDate: query.customRange.startDate,
            endDate: query.customRange.endDate
        })
    };
}

function fetchTraceDetailOperation(spanId: string, config: ControlApiConfig | null): Promise<ControlApiResult<UsageOperationResponse> | null> {
    if (config === null) return Promise.resolve(null);
    return fetchUsageOperation({ scope: "trace-detail", spanId }, config);
}

function sessionViewState(state: ReturnType<typeof usageViewStateFromSearchParameters>, sessionId: string): SessionDiagnosticsViewState {
    return {
        scope: sessionDetailScope(sessionId),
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
        changesOffset: state.changesOffset,
        threadId: state.threadId,
        failureCategory: state.failureCategory
    };
}

function rejectedChatgptLookupMessage(reference: Extract<ChatgptConversationReference, { kind: "rejected" }>): string {
    return reference.reason === "foreign-url"
        ? "That URL is not an https://chatgpt.com/c/<uuid> conversation link, so it was not looked up."
        : "That looks like a ChatGPT link but not a conversation URL (https://chatgpt.com/c/<uuid>), so it was not looked up.";
}

type ChatgptAliasFailure = { readonly message: string; readonly unresolvedUuid?: string; readonly pendingUntil?: string };
type ChatgptAliasResolution = ChatgptAliasFailure | { readonly sessionId: string };

/**
What the session lookup found for an id that matched no session.

A bare UUID is also the shape of a ChatGPT conversation id, so the id is read
as one when the session lookup found nothing. The two answers are different
facts and the page states both: nothing was observed under the id, and no
retained ChatGPT mapping names it either.
*/
const NO_SESSION_OBSERVED = "No AutoDev session matches this id.";
const NATIVE_OBSERVATION_NOTE = "A host session is listed only if the host reported it to AutoDev and the record is still kept.";

async function resolveChatgptAlias(
    reference: Extract<ChatgptConversationReference, { kind: "conversation" }>,
    config: ControlApiConfig | null,
    hasSessionLookupRun: boolean
): Promise<ChatgptAliasResolution> {
    if (config === null) return { message: "ChatGPT conversation lookup is unavailable: the Control API credential is not configured." };
    const result = await fetchChatgptConversationLookup(reference.uuid, config);
    if (result.kind !== "ok") {
        return { message: "ChatGPT conversation lookup is unavailable: " + controlApiFailure(result).message };
    }
    if (result.data.status === "resolved") return { sessionId: result.data.sessionId };
    const sessionLookupNotice = hasSessionLookupRun ? NO_SESSION_OBSERVED + " " + NATIVE_OBSERVATION_NOTE + " " : "";
    if (result.data.status === "conflict") {
        return {
            message: sessionLookupNotice + "Conflicting verified enrollment identities match this ChatGPT conversation. No session was selected."
        };
    }
    if (result.data.status === "pending") {
        return {
            message:
                sessionLookupNotice +
                "ChatGPT conversation identity verification is pending. No session has been linked yet. Complete the challenge in the requested chat, then refresh.",
            unresolvedUuid: reference.uuid,
            pendingUntil: result.data.expiresAt
        };
    }
    return {
        message:
            sessionLookupNotice +
            "No retained verified ChatGPT conversation mapping matches this UUID. It is unresolved, not an empty session. Open a native:chatgpt session from Active sessions or verify the browser conversation identity.",
        unresolvedUuid: reference.uuid
    };
}

function renderSessionLookupFailure(
    state: ReturnType<typeof usageViewStateFromSearchParameters>,
    message: string,
    unresolvedUuid?: string,
    pendingUntil?: string
): React.JSX.Element {
    return React.createElement(UsageView, {
        selection: state.selection,
        sessionScope: { sessionId: null, invalid: true, rawSessionId: state.rawSessionId },
        sessionView: React.createElement(
            "div",
            { className: "flex flex-col gap-4" },
            React.createElement("p", { className: "text-sm text-warning", role: "status" }, message),
            pendingUntil ? React.createElement(InstantDisplay, { value: pendingUntil, label: "Verification expires" }) : null,
            unresolvedUuid
                ? React.createElement(ChatgptVerificationAction, {
                      conversationUuid: unresolvedUuid,
                      hasPendingChallenge: pendingUntil !== undefined
                  })
                : null
        )
    });
}

function resolvedSessionState(state: ReturnType<typeof usageViewStateFromSearchParameters>, sessionId: string) {
    return { ...state, sessionId, rawSessionId: sessionId, chatgptReference: null };
}

const SPAN_PARAM = "spanId";

function usageSpanParameter(parameters: UsageSearchParameters, name: string): string | undefined {
    const raw = parameters[name];
    return typeof raw === "string" ? raw : raw?.length === 1 ? raw[0] : undefined;
}

function usageDetailBreadcrumbs(
    sessionId: string | null,
    state: ReturnType<typeof usageViewStateFromSearchParameters>,
    spanId?: string
): BreadcrumbsProperties["items"] | undefined {
    const threadId = sessionId && state.tab === "threads" ? state.threadId : undefined;
    // Avoid echoing arbitrary malformed query values in the header.
    const span = spanId && SPAN_ID_PATTERN.test(spanId) ? spanId : undefined;
    return sessionId || span ? usageDetailTrail(sessionId, threadId, span, state) : undefined;
}

/**
The trail the operator walked into a session or a span.
*/
function usageDetailTrail(
    sessionId: string | null,
    threadId: string | undefined,
    span: string | undefined,
    state: ReturnType<typeof usageViewStateFromSearchParameters>
): BreadcrumbsProperties["items"] {
    const trail: [BreadcrumbsProperties["items"][number], ...BreadcrumbsProperties["items"][number][]] = [{ label: "Usage", href: "/usage" }];
    if (sessionId) {
        trail.push({
            label: sessionId,
            ...((threadId || span) && { href: usageSessionHref(sessionViewState(state, sessionId), { tab: "overview" }) })
        });
    }
    if (threadId) trail.push({ label: threadId });
    if (span) trail.push({ label: span });
    return trail;
}

type ExecutionScope = { readonly kind: "task" | "goal"; readonly id: string };

type GoalLookup = { readonly kind: "found"; readonly goal: ChatgptGoalOperatorView } | { readonly kind: "missing" | "conflict" | "unavailable" };

async function readGoalLookup(id: string, config: ControlApiConfig | null): Promise<GoalLookup> {
    if (!config) return { kind: "unavailable" };
    const result = await fetchChatgptGoals(config);
    if (result.kind !== "ok") return { kind: "unavailable" };
    const matches = result.data.goals.filter((goal) => goal.id === id);
    if (matches.length > 1) return { kind: "conflict" };
    const [goal] = matches;
    return goal ? { kind: "found", goal } : { kind: "missing" };
}

function lookupNotice(message: string): React.JSX.Element {
    return React.createElement("p", { className: "text-sm text-warning", role: "status" }, message);
}

async function readObservedProjectCatalog(config: ControlApiConfig | null): Promise<ObservedProjectCatalog> {
    if (config === null) return { readOnly: true, status: "unavailable", projects: [] };
    const result = await fetchWorkspaces(config);
    if (result.kind === "ok") return result.data.observedProjectCatalog;
    return {
        readOnly: true,
        status: result.kind === "invalid-response" ? "invalid" : "unavailable",
        projects: []
    };
}

/**
The delegated task's own record, and the scope it puts the page in.

A task is read from the coordinator's retained journal, which is the only
authority for the delegation itself: its lineage, its lifecycle and the
session it ran in.
*/
type TaskLookup =
    | { readonly kind: "resolved"; readonly task: DelegatedTaskEvidence }
    | { readonly kind: "missing" | "conflict" | "unavailable"; readonly message: string };

async function readTaskLookup(id: string, config: ControlApiConfig | null): Promise<TaskLookup> {
    if (!config) return { kind: "unavailable", message: "Task lookup unavailable: the Control API credential is not configured." };
    const result = await fetchDelegatedTaskLookup(id, config);
    if (result.kind !== "ok") return { kind: "unavailable", message: "Task lookup unavailable: " + result.message };
    if (result.data.status === "conflict") return { kind: "conflict", message: "Multiple retained tasks match this ID." };
    if (result.data.status === "unresolved") return { kind: "missing", message: "No retained delegated task matches this ID." };
    return { kind: "resolved", task: result.data.task };
}

/**
The task-scoped page.

A task's page is the session's page, scoped to the task: the same tabs, the
same components and the same metrics, read for the worker session the task
ran in and narrowed to the task's own window. The task's lineage -- its
parent session, its worker session and its lifecycle -- is the panel the
session page does not have, because a session has no parent. It is the
task's only owner on the page: the route resolves the task's record
before it renders, so the panel is what states the task's scope.
*/
async function renderTaskScopedPage(
    state: ReturnType<typeof usageViewStateFromSearchParameters>,
    task: DelegatedTaskEvidence,
    config: ControlApiConfig | null,
    observedProjectCatalog: ObservedProjectCatalog
): Promise<React.JSX.Element> {
    const scope = taskDetailScope(task.taskId, task.workerSession);
    const viewState: SessionDiagnosticsViewState = {
        ...sessionViewState(state, task.workerSession),
        scope
    };
    const querySelection = sessionQuerySelection(state.selection);
    const {
        report,
        diagnosticsFailure: diagnosticsFailureValue,
        spans,
        spansFailure: spansFailureValue
    } = await readSessionEvidence(
        {
            sessionId: task.workerSession,
            eventsLimit: viewState.eventsLimit,
            eventsOffset: viewState.eventsOffset,
            includeItems: viewState.tab === "threads" && viewState.threadId !== undefined,
            itemsLimit: viewState.itemsLimit,
            itemsOffset: viewState.itemsOffset,
            changesOffset: viewState.changesOffset,
            threadId: viewState.threadId,
            taskScope: task.taskId,
            spanLimit: viewState.spanLimit,
            spanOffset: viewState.spanOffset,
            spanSort: viewState.spanSort,
            querySelection
        },
        config
    );

    // The telemetry store answers per session, so a task's spans are the
    // spans of its worker session that fall inside the task's window.
    const spansEvidence =
        spans === null
            ? null
            : windowedSpanEvidence(spans, {
                  start: task.admittedAt ?? task.createdAt,
                  end: task.endedAt
              });

    return React.createElement(SessionDiagnosticsView, {
        state: viewState,
        report,
        diagnosticsFailure: diagnosticsFailureValue,
        spans: spansEvidence,
        spansFailure: spansFailureValue,
        childUsage: null,
        task,
        spansSince: usageSelectionWindow(querySelection).since,
        observedProjectCatalog,
        spanHrefFor: (offset: number): string =>
            usageScopeHref(scope, viewState, {
                tab: "spans",
                spanLimit: viewState.spanLimit,
                spanSort: viewState.spanSort,
                spanOffset: offset
            })
    });
}

function fleetChangesHref(selection: UsageFilterSelection, offset: number): string {
    const parameters = new URLSearchParams(selectionQueryString(selection));
    parameters.set("changesOffset", String(offset));
    return `/usage?${parameters.toString()}`;
}

function goalChangesHref(goalId: string, selection: UsageFilterSelection, offset: number): string {
    const range = sessionRange(selection);
    const parameters = new URLSearchParams({
        goalId,
        range,
        changesOffset: String(offset)
    });
    if (range === "CUSTOM" && selection.customRange) {
        parameters.set("startDate", selection.customRange.startDate);
        parameters.set("endDate", selection.customRange.endDate);
    }
    return `/usage?${parameters.toString()}`;
}

type GoalMcpUsageFailureResult = Exclude<UsageOperationGoalUsageResult, { readonly kind: "ok" }>;

const GOAL_MCP_USAGE_FAILURE_MESSAGES = {
    "not-configured": "The Runtime Usage credential is not configured.",
    unavailable: "The telemetry store could not read the goal MCP call summary.",
    unauthorized: "The telemetry store rejected the Runtime Usage credential.",
    "invalid-goal-id": "The goal ID did not pass exact UUID validation.",
    "invalid-session-id": "The session ID did not pass AutoDev session identity validation.",
    "invalid-response": "The telemetry store returned data outside the fixed goal usage contract."
} as const satisfies Record<Exclude<GoalMcpUsageFailureResult["kind"], "http-error">, string>;

function goalMcpUsageFailure(result: GoalMcpUsageFailureResult): string {
    if (result.kind === "http-error") {
        return `The Usage endpoint returned HTTP ${result.status} for the goal MCP call read.`;
    }
    return GOAL_MCP_USAGE_FAILURE_MESSAGES[result.kind];
}

async function renderGoalDetail(
    goalId: string,
    goal: ChatgptGoalOperatorView,
    state: ReturnType<typeof usageViewStateFromSearchParameters>,
    config: ControlApiConfig | null,
    observedProjectCatalog: ObservedProjectCatalog
): Promise<React.JSX.Element> {
    const goalMcpRequest = config
        ? fetchUsageOperation({ ...sessionUsageOperationQuery(sessionQuerySelection(state.selection), "goal-usage"), goalId }, config)
        : Promise.resolve(null);
    const [changeResult, goalMcpResult] = await Promise.all([
        config ? fetchChangeAttribution({ goalId, offset: state.changesOffset }, config) : Promise.resolve(null),
        goalMcpRequest
    ]);
    const goalMcpUsage = goalMcpUsageRead(goalMcpResult);
    const range = sessionRange(state.selection);
    return React.createElement(
        "div",
        { className: "flex flex-col gap-4" },
        React.createElement(ChatgptGoalDetail, { goal }),
        React.createElement(WorkspaceCheckouts, {
            catalog: observedProjectCatalog,
            identityValue: goal.workspace
        }),
        React.createElement(GoalMcpActivityPanel, {
            evidence: goalMcpUsage.evidence,
            unavailableMessage: goalMcpUsage.unavailableMessage
        }),
        React.createElement(ChangeAttributionPanel, {
            report: changeResult?.kind === "ok" ? changeResult.data : null,
            unavailableMessage:
                changeResult === null ? "Control API credential is not configured." : changeResult.kind === "ok" ? null : changeResult.message,
            title: "Goal file-change & commit output",
            showLineageBreakdown: false,
            showEvidenceTable: true,
            pageHrefFor: (offset: number) => goalChangesHref(goalId, state.selection, offset),
            range,
            ...(range === "CUSTOM" && state.selection.customRange !== undefined && { customRange: state.selection.customRange })
        })
    );
}

async function loadFleetChangeAttribution(
    state: ReturnType<typeof usageViewStateFromSearchParameters>,
    config: ControlApiConfig | null
): Promise<UsageViewProperties["changeAttribution"]> {
    const pageHrefFor = (offset: number) => fleetChangesHref(state.selection, offset);
    if (!config) {
        return {
            report: null,
            unavailableMessage: "Control API credential is not configured.",
            pageHrefFor
        };
    }
    const window = usageSelectionWindow(state.selection);
    const result = await fetchChangeAttribution(
        {
            workspace: state.selection.values.workspace,
            role: state.selection.values.agent,
            provider: state.selection.values.provider,
            model: state.selection.values.model,
            ...(window.since !== undefined && { since: window.since }),
            ...(window.until !== undefined && { until: window.until }),
            offset: state.changesOffset
        },
        config
    );
    return result.kind === "ok" ? { report: result.data, pageHrefFor } : { report: null, unavailableMessage: result.message, pageHrefFor };
}

async function executionDetail(
    scope: ExecutionScope,
    state: ReturnType<typeof usageViewStateFromSearchParameters>,
    config: ControlApiConfig | null,
    observedProjectCatalog: ObservedProjectCatalog,
    goalLookup?: GoalLookup
): Promise<React.JSX.Element> {
    if (scope.kind === "goal") {
        const result = goalLookup ?? (await readGoalLookup(scope.id, config));
        if (result.kind === "found") return renderGoalDetail(scope.id, result.goal, state, config, observedProjectCatalog);
        return lookupNotice(
            result.kind === "missing"
                ? "No retained goal matches this ID."
                : result.kind === "conflict"
                  ? "Multiple retained goals match this ID."
                  : "Goal lookup unavailable."
        );
    }
    const lookup = await readTaskLookup(scope.id, config);
    if (lookup.kind !== "resolved") return lookupNotice(lookup.message);
    return renderTaskScopedPage(state, lookup.task, config, observedProjectCatalog);
}

function renderExecutionScope(scope: ExecutionScope, selection: UsageFilterSelection, content: React.ReactNode): React.JSX.Element {
    return React.createElement(
        ConsolePageShell,
        {
            section: "Usage",
            breadcrumbs: [{ label: "Usage", href: "/usage" }, { label: scope.id }]
        },
        React.createElement(UsageView, { selection, executionScope: scope, executionView: content })
    );
}

/**
The typed goal's own scope.
*/
async function renderTypedGoalScope(
    state: ReturnType<typeof usageViewStateFromSearchParameters>,
    typedGoal: string,
    goalLookup: GoalLookup,
    config: ControlApiConfig | null,
    observedProjectCatalog: ObservedProjectCatalog
): Promise<React.JSX.Element> {
    const scope = { kind: "goal", id: typedGoal } as const;
    return renderExecutionScope(scope, state.selection, await executionDetail(scope, state, config, observedProjectCatalog, goalLookup));
}

/**
The page scoped to one session.

A session id in the top bar scopes the whole page to one session. The
fleet-wide telemetry query is not run at all in that case: it answers a
different question, and running it would put a fleet total beside a
session's own evidence.
*/
async function renderSessionScopedUsagePage(
    section: CanonicalNavSection,
    state: ReturnType<typeof usageViewStateFromSearchParameters>,
    parameters: UsageSearchParameters,
    goalLookup: GoalLookup | undefined,
    config: ControlApiConfig | null
): Promise<React.JSX.Element> {
    const scope = await resolveSessionScope(state, config ?? null);
    const observedProjectCatalog = "message" in scope ? unavailableObservedProjectCatalog() : await readObservedProjectCatalog(config);
    const view = await renderSessionScopedPage(parameters, state, scope, config ?? null, observedProjectCatalog);
    const sessionId =
        "message" in scope
            ? (state.sessionId ?? (state.chatgptReference?.kind === "conversation" ? state.chatgptReference.uuid : null))
            : scope.sessionId;
    const spanId = usageSpanParameter(parameters, SPAN_PARAM);
    const breadcrumbs = usageDetailBreadcrumbs(sessionId, state, spanId);
    return React.createElement(
        ConsolePageShell,
        { section, breadcrumbs },
        goalLookup?.kind === "unavailable" ? lookupNotice("Goal lookup unavailable; showing session lookup.") : null,
        view
    );
}

/**
The live-session page.

The live scope has no interval, so it is served by the Runtime's read-only
control-plane projection rather than by a Usage telemetry query. Asking OpenLIT
for it would request a window that does not exist.
*/
async function renderLiveUsagePage(
    section: CanonicalNavSection,
    selection: UsageFilterSelection,
    query: UsageRefreshQuery,
    config: ControlApiConfig | null,
    observedProjectCatalog: ObservedProjectCatalog
): Promise<React.JSX.Element> {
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
                hint: "Active sessions come from the generated get-runtime-status operation."
            }),
            React.createElement(UsageView, {
                observedProjectCatalog,
                selection,
                freshness: {
                    query,
                    initialObservedAt: liveObservedAt,
                    initialLastSuccessAt: null,
                    snapshot: "unavailable"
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
                observedProjectCatalog,
                selection,
                freshness: {
                    query,
                    initialObservedAt: liveObservedAt,
                    initialLastSuccessAt: null,
                    snapshot: "unavailable"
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
            observedProjectCatalog,
            selection,
            activeSessions: live.activeSessions,
            activeMcpRuntime: mcpRuntimeResult?.kind === "ok" ? mcpRuntimeResult.data : null,
            freshness: {
                query,
                initialObservedAt: liveObservedAt,
                initialLastSuccessAt: liveObservedAt,
                snapshot: "observed"
            }
        })
    );
}

/**
The historical telemetry page.

The historical telemetry is never awaited here. The Runtime operation
answers from its process cache when possible; otherwise the page asks it to
start a read and renders the pending state. The freshness bar uses the
same-origin `/api/usage` adapter to wait for that operation, then refreshes
the page so its next snapshot read can use the Runtime's answer.
*/
async function renderHistoricalUsagePage(
    section: CanonicalNavSection,
    state: ReturnType<typeof usageViewStateFromSearchParameters>,
    selection: UsageFilterSelection,
    query: UsageRefreshQuery,
    parameters: UsageSearchParameters,
    config: ControlApiConfig | null,
    observedProjectCatalogRead: Promise<ObservedProjectCatalog>
): Promise<React.JSX.Element> {
    const selectedSpanId = usageSpanParameter(parameters, SPAN_PARAM);
    const originSpanId = usageSpanParameter(parameters, USAGE_TRACE_ORIGIN_PARAM);
    const breadcrumbs = usageDetailBreadcrumbs(null, state, selectedSpanId);
    const readSnapshot = async () => {
        const result =
            config === null
                ? null
                : await fetchUsageOperation({ ...usageOperationQueryForSelection(selection, "snapshot"), waitForResult: false }, config);
        return result?.kind === "ok" && result.data.scope === "snapshot" && result.data.status === "ok"
            ? { data: result.data.data, observedAt: result.data.observedAt }
            : null;
    };
    const snapshotRead = readSnapshot();
    const readMetricsContext = async () => {
        // These panels render inside historical metrics and are only read when
        // the snapshot is available. They need not wait for the other sources.
        if ((await snapshotRead) === null) return [undefined, undefined] as const;
        return Promise.all([loadUsageMcpInventory(config), loadFleetChangeAttribution(state, config)]);
    };
    const [observedProjectCatalog, snapshot, traceResult, fleetView, [mcpInventory, changeAttribution]] = await Promise.all([
        observedProjectCatalogRead,
        snapshotRead,
        selectedSpanId === undefined ? Promise.resolve(undefined) : fetchTraceDetailOperation(selectedSpanId, config),
        renderFleetView(state, config),
        readMetricsContext()
    ]);
    const traceLookup = traceResult === undefined ? undefined : usageTraceLookup(traceResult);

    return React.createElement(
        ConsolePageShell,
        {
            section,
            breadcrumbs
        },
        React.createElement(UsageView, {
            observedProjectCatalog,
            ...(snapshot !== null && {
                metrics: snapshot.data.metrics,
                filterOptions: snapshot.data.filterOptions,
                traceList: snapshot.data.traceList,
                mcpInventory,
                ...(changeAttribution !== undefined && { changeAttribution })
            }),
            selection,
            fleetView,
            freshness: {
                query,
                initialObservedAt: snapshot?.observedAt ?? new Date().toISOString(),
                initialLastSuccessAt: snapshot?.observedAt ?? null,
                snapshot: snapshot === null ? "pending" : "observed"
            },
            ...(traceLookup !== undefined && { traceLookup }),
            // Only a well-formed span id is carried on into the page's links.
            ...(originSpanId !== undefined && SPAN_ID_PATTERN.test(originSpanId) && { traceOriginSpanId: originSpanId })
        })
    );
}

export default async function UsagePage({ searchParams }: UsagePageProperties): Promise<React.JSX.Element> {
    const { section, config } = readNodeContext("/usage");
    const parameters = await searchParams;
    const state = usageViewStateFromSearchParameters(parameters);
    const isTypedLookup = parameters.lookup === "1";
    const rawTask = parameters.taskId;
    const rawGoal = parameters.goalId;
    const explicitTask = typeof rawTask === "string" ? exactTaskId(rawTask) : null;
    const explicitGoal = typeof rawGoal === "string" ? exactGoalId(rawGoal) : null;
    if (
        (rawTask !== undefined || rawGoal !== undefined) &&
        (state.rawSessionId || (rawTask !== undefined && rawGoal !== undefined) || (!explicitTask && !explicitGoal))
    ) {
        return React.createElement(ConsolePageShell, { section }, lookupNotice("Invalid or conflicting Usage lookup parameters."));
    }
    const taskId = explicitTask ?? (isTypedLookup ? exactTaskId(state.rawSessionId) : null);
    if (taskId) {
        const scope = { kind: "task", id: taskId } as const;
        const observedProjectCatalog = await readObservedProjectCatalog(config);
        return renderExecutionScope(scope, state.selection, await executionDetail(scope, state, config, observedProjectCatalog));
    }
    if (explicitGoal) {
        const scope = { kind: "goal", id: explicitGoal } as const;
        const observedProjectCatalog = await readObservedProjectCatalog(config);
        return renderExecutionScope(scope, state.selection, await executionDetail(scope, state, config, observedProjectCatalog));
    }
    const typedGoal = isTypedLookup ? exactGoalId(state.rawSessionId) : null;
    const goalLookup = typedGoal ? await readGoalLookup(typedGoal, config) : undefined;
    if (typedGoal && goalLookup && goalLookup.kind !== "missing" && goalLookup.kind !== "unavailable") {
        const observedProjectCatalog = await readObservedProjectCatalog(config);
        return renderTypedGoalScope(state, typedGoal, goalLookup, config, observedProjectCatalog);
    }
    if (isTypedLookup && config !== null && state.rawSessionId.length > 0 && !isExactExecutionReference(state.rawSessionId)) {
        const searchResult = await fetchSearch(state.rawSessionId, config, { limit: 1 });
        if (searchResult.kind === "ok" && searchResult.data.results.length > 0) {
            redirect(searchResult.data.results[0]!.consolePath);
        }
    }
    if (state.rawSessionId.length > 0) {
        return renderSessionScopedUsagePage(section, state, parameters, goalLookup, config);
    }
    const observedProjectCatalogRead = readObservedProjectCatalog(config);
    const selection: UsageFilterSelection = state.selection;
    if (!isHistoricalUsageSelection(selection)) {
        return renderLiveUsagePage(section, selection, { scope: "active-sessions-refresh" }, config, await observedProjectCatalogRead);
    }
    const query = usageOperationQueryForSelection(selection, "dashboard-refresh");
    return renderHistoricalUsagePage(section, state, selection, query, parameters, config, observedProjectCatalogRead);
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

The session's own identity is read first, because it decides what the rest of
the page is read for. A host id -- the UUID a Claude Code conversation is
filed under, the `mvs_...` a MiniMax Code session shows -- is an *alias* for
the namespaced identity AutoDev records the session under, and the telemetry
store is keyed by that identity. Reading the diagnostics first resolves the
alias, and the span page is then read for the session the operator asked for
rather than for the text they pasted.

The two reads still degrade independently: a session whose spans the telemetry
store does not have still shows its rollouts, its router requests and its
failures.
*/
const MAX_LINKED_CHILD_USAGE_QUERIES = 12;
const MAX_LINKED_GOAL_MCP_USAGE_QUERIES = 12;

function collectLinkedChildMetadata(
    report: SessionDiagnosticsReport,
    sessionId: string
): Map<string, { role: string | null; provider: string | null; model: string | null; transport: string | null }> {
    const childMeta = new Map<string, { role: string | null; provider: string | null; model: string | null; transport: string | null }>();
    const acpPins = report.acpPins ?? [];
    for (const pin of acpPins) {
        if (pin.sessionId === sessionId) continue;
        childMeta.set(pin.sessionId, { role: pin.role, provider: pin.provider, model: pin.model, transport: pin.transport });
    }
    const delegatedTasks = report.delegatedTasks ?? [];
    for (const task of delegatedTasks) {
        if (!task.workerSession || task.workerSession === sessionId || childMeta.has(task.workerSession)) continue;
        childMeta.set(task.workerSession, { role: task.role, provider: null, model: null, transport: null });
    }
    return childMeta;
}

function summarizeChildSpans(
    childId: string,
    meta: { role: string | null; provider: string | null; model: string | null; transport: string | null },
    data: UsageSessionEvidence
): SessionChildUsageEntry {
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadInputTokens = 0;
    let hasInput = false;
    let hasOutput = false;
    let hasCache = false;
    let modelRequests = 0;
    for (const span of data.spans) {
        if (span.operationName === "chat") modelRequests += 1;
        if (span.inputTokens !== null) {
            inputTokens += span.inputTokens;
            hasInput = true;
        }
        if (span.outputTokens !== null) {
            outputTokens += span.outputTokens;
            hasOutput = true;
        }
        if (span.cacheReadInputTokens === null) continue;
        cacheReadInputTokens += span.cacheReadInputTokens;
        hasCache = true;
    }
    return {
        sessionId: childId,
        role: meta.role,
        provider: meta.provider,
        model: meta.model,
        transport: meta.transport,
        available: true,
        partial: data.partial || data.hasMore,
        spanCount: data.total ?? data.spans.length,
        modelRequests,
        inputTokens: hasInput ? inputTokens : null,
        outputTokens: hasOutput ? outputTokens : null,
        cacheReadInputTokens: hasCache ? cacheReadInputTokens : null,
        estimatedCostUsd: data.estimatedCostUsd
    };
}

function unavailableChildUsageEntry(
    childId: string,
    meta: { role: string | null; provider: string | null; model: string | null; transport: string | null }
): SessionChildUsageEntry {
    return {
        sessionId: childId,
        role: meta.role,
        provider: meta.provider,
        model: meta.model,
        transport: meta.transport,
        available: false,
        partial: false,
        spanCount: null,
        modelRequests: null,
        inputTokens: null,
        outputTokens: null,
        cacheReadInputTokens: null,
        estimatedCostUsd: null
    };
}

async function loadLinkedChildUsage(
    report: SessionDiagnosticsReport,
    sessionId: string,
    querySelection: UsageSessionQuerySelection,
    config: ControlApiConfig | null
): Promise<SessionChildUsageSummary | null> {
    const childMeta = collectLinkedChildMetadata(report, sessionId);
    const allChildIds = childMeta.keys().toArray();
    if (allChildIds.length === 0) return null;
    const isTruncated = allChildIds.length > MAX_LINKED_CHILD_USAGE_QUERIES;
    const queriedIds = allChildIds.slice(0, MAX_LINKED_CHILD_USAGE_QUERIES);
    const results = await Promise.all(
        queriedIds.map(async (childId): Promise<SessionChildUsageEntry> => {
            const meta = childMeta.get(childId)!;
            const response =
                config === null
                    ? null
                    : await fetchUsageOperation(
                          {
                              ...sessionUsageOperationQuery(querySelection, "session-spans"),
                              sessionId: childId,
                              limit: 200,
                              offset: 0,
                              sortDirection: "desc"
                          },
                          config
                      );
            const spans = sessionSpansRead(response);
            return spans.kind === "ok" ? summarizeChildSpans(childId, meta, spans.data) : unavailableChildUsageEntry(childId, meta);
        })
    );

    let observedChildren = 0;
    let unavailableChildren = 0;
    let isPartial = isTruncated;
    let totalModelRequests = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCacheReadInputTokens = 0;
    let hasInputTokens = false;
    let hasOutputTokens = false;
    let hasCacheReadTokens = false;
    let totalCost = 0;
    let hasCost = false;
    for (const child of results) {
        if (!child.available) {
            unavailableChildren += 1;
            continue;
        }
        observedChildren += 1;
        if (child.partial) isPartial = true;
        totalModelRequests += child.modelRequests ?? 0;
        if (child.inputTokens !== null) {
            totalInputTokens += child.inputTokens;
            hasInputTokens = true;
        }
        if (child.outputTokens !== null) {
            totalOutputTokens += child.outputTokens;
            hasOutputTokens = true;
        }
        if (child.cacheReadInputTokens !== null) {
            totalCacheReadInputTokens += child.cacheReadInputTokens;
            hasCacheReadTokens = true;
        }
        if (child.estimatedCostUsd === null) {
            continue;
        }

        totalCost += child.estimatedCostUsd;
        hasCost = true;
    }
    return {
        totalChildren: allChildIds.length,
        observedChildren,
        unavailableChildren,
        partial: isPartial,
        modelRequests: observedChildren > 0 ? totalModelRequests : null,
        inputTokens: hasInputTokens ? totalInputTokens : null,
        outputTokens: hasOutputTokens ? totalOutputTokens : null,
        cacheReadInputTokens: hasCacheReadTokens ? totalCacheReadInputTokens : null,
        estimatedCostUsd: hasCost ? totalCost : null,
        // Only browser-transport children were measured, and that transport reports no tokens or cost.
        isBrowserTransportOnly: observedChildren > 0 && results.every((child) => !child.available || child.transport === "opencli"),
        children: results
    };
}

async function loadLinkedGoalMcpUsage(
    report: SessionDiagnosticsReport,
    sessionId: string,
    querySelection: UsageSessionQuerySelection,
    config: ControlApiConfig | null
): Promise<SessionLinkedGoalMcpUsageSummary | null> {
    if ((report.linkedGoalsStatus !== "observed" && report.linkedGoalsStatus !== "partial") || !report.linkedGoals?.length) return null;
    const allGoalIds = Array.from(new Set(report.linkedGoals.map((goal) => goal.goalId)));
    const queriedGoalIds = allGoalIds.slice(0, MAX_LINKED_GOAL_MCP_USAGE_QUERIES);
    const results = await Promise.all(
        queriedGoalIds.map(async (goalId) => {
            const result =
                config === null
                    ? null
                    : await fetchUsageOperation(
                          {
                              ...sessionUsageOperationQuery(querySelection, "goal-usage"),
                              goalId,
                              sessionId
                          },
                          config
                      );
            const usage = goalMcpUsageRead(result);
            const entry: SessionLinkedGoalMcpUsageEntry =
                usage.evidence === null
                    ? { evidence: { status: "unavailable" }, unavailableMessage: usage.unavailableMessage }
                    : { evidence: usage.evidence, unavailableMessage: null };
            return [goalId, entry] as const;
        })
    );
    return {
        entries: new Map(results),
        unqueriedGoals: allGoalIds.length - queriedGoalIds.length
    };
}

/**
The evidence a session's page is read from.

The session's own identity is read first, because it decides what the rest of
the page is read for: a host id is an alias for the namespaced identity the
session was recorded under, and the telemetry store is keyed by that identity.
The diagnostics and the span page degrade independently -- a session whose
spans the telemetry store does not have still shows its rollouts, its router
requests and its failures.
*/
interface SessionEvidenceRequest {
    readonly sessionId: string;
    readonly eventsLimit: number;
    readonly eventsOffset: number;
    readonly includeItems: boolean;
    readonly itemsLimit: number;
    readonly itemsOffset: number;
    readonly changesOffset: number | undefined;
    readonly threadId: string | undefined;
    readonly taskScope: string | undefined;
    readonly spanLimit: 50 | 100 | 200;
    readonly spanOffset: number;
    readonly spanSort: UsageSessionSpanSortDirection;
    readonly querySelection: UsageSessionQuerySelection;
}

interface SessionEvidence {
    /**
    The identity the session was recorded under: the namespaced identity a
    host id resolved to, and the id itself when it resolved to no other.
    */
    readonly recordedSessionId: string;
    readonly report: SessionDiagnosticsReport | null;
    readonly diagnosticsFailure: SessionDiagnosticsFailure | null;
    readonly spans: UsageSessionEvidence | null;
    readonly spansFailure: SessionDiagnosticsFailure | null;
}

/**
The session's own diagnostics.

Thread provider attribution comes from the Runtime's per-thread router summary
in the report, so the report is read with the threads the page shows.
*/
type SessionDiagnosticsRead =
    { readonly kind: "ok"; readonly report: SessionDiagnosticsReport } | { readonly kind: "failed"; readonly failure: SessionDiagnosticsFailure };

async function readSessionDiagnosticsReport(
    sessionId: string,
    request: SessionEvidenceRequest,
    config: ControlApiConfig | null
): Promise<SessionDiagnosticsRead> {
    if (config === null) {
        return {
            kind: "failed",
            failure: diagnosticsFailure(
                "autodev_control_api_not_configured",
                "The Control API credential is not configured, so the session diagnostics cannot be read."
            )
        };
    }
    const result = await fetchSessionDiagnostics(
        sessionId,
        {
            includeEfficiency: true,
            includeFailures: true,
            includeEvents: true,
            eventsLimit: request.eventsLimit,
            eventsOffset: request.eventsOffset,
            includeItems: request.includeItems,
            itemsLimit: request.itemsLimit,
            itemsOffset: request.itemsOffset,
            ...(request.changesOffset !== undefined && { changesOffset: request.changesOffset }),
            ...(request.taskScope !== undefined && { taskScope: request.taskScope }),
            ...(request.threadId !== undefined && { threadId: request.threadId })
        },
        config
    );
    return result.kind === "ok" ? { kind: "ok", report: result.data } : { kind: "failed", failure: controlApiFailure(result) };
}

async function readSessionEvidence(request: SessionEvidenceRequest, config: ControlApiConfig | null): Promise<SessionEvidence> {
    const diagnosticsResult = await readSessionDiagnosticsReport(request.sessionId, request, config);
    const report = diagnosticsResult.kind === "ok" ? diagnosticsResult.report : null;
    const reportFailure = diagnosticsResult.kind === "ok" ? null : diagnosticsResult.failure;
    // The identity the session was recorded under. A host id resolves to it
    // against observed evidence; an id that is already that identity, and an
    // id that resolved to no session, keep the id the operator typed.
    const resolvedIdentity = nativeSessionIdentityForRequestedId(report?.rootSessionId ?? null, request.sessionId);
    const recordedSessionId = resolvedIdentity ?? request.sessionId;

    const spansResponse =
        config === null
            ? null
            : await fetchUsageOperation(
                  {
                      ...sessionUsageOperationQuery(request.querySelection, "session-spans"),
                      sessionId: recordedSessionId,
                      limit: request.spanLimit,
                      offset: request.spanOffset,
                      sortDirection: request.spanSort
                  },
                  config
              );
    const spansResult = sessionSpansRead(spansResponse);
    return {
        recordedSessionId,
        report,
        diagnosticsFailure: reportFailure,
        spans: spansResult.kind === "ok" ? spansResult.data : null,
        spansFailure: spansResult.kind === "failed" ? spansResult.failure : null
    };
}

async function readSessionScope(state: ReturnType<typeof usageViewStateFromSearchParameters>, sessionId: string, config: ControlApiConfig | null) {
    const querySelection = sessionQuerySelection(state.selection);
    const {
        recordedSessionId,
        report,
        diagnosticsFailure: diagnosticsFailureValue,
        spans: spansEvidence,
        spansFailure: spansFailureValue
    } = await readSessionEvidence(
        {
            sessionId,
            eventsLimit: state.eventsLimit,
            eventsOffset: state.eventsOffset,
            includeItems: state.tab === "threads" && state.threadId !== undefined,
            itemsLimit: state.itemsLimit,
            itemsOffset: state.itemsOffset,
            changesOffset: state.changesOffset,
            threadId: state.threadId,
            taskScope: undefined,
            spanLimit: state.spanLimit,
            spanOffset: state.spanOffset,
            spanSort: state.spanSort,
            querySelection
        },
        config
    );
    // The page is about the session under the identity it is recorded under.
    const resolvedState = recordedSessionId === sessionId ? state : resolvedSessionState(state, recordedSessionId);
    const viewState = sessionViewState(resolvedState, recordedSessionId);
    const [childUsage, goalMcpUsage] = await Promise.all([
        report === null || report.nativeSession === undefined
            ? Promise.resolve(null)
            : loadLinkedChildUsage(report, recordedSessionId, querySelection, config),
        report === null ? Promise.resolve(null) : loadLinkedGoalMcpUsage(report, recordedSessionId, querySelection, config)
    ]);

    return {
        state: resolvedState,
        sessionId: recordedSessionId,
        viewState,
        report,
        diagnosticsFailureValue,
        spansEvidence,
        spansFailureValue,
        childUsage,
        goalMcpUsage
    };
}

type SessionScopeResolution = Awaited<ReturnType<typeof readSessionScope>> | ChatgptAliasFailure;

async function readAliasScope(
    state: ReturnType<typeof usageViewStateFromSearchParameters>,
    reference: Extract<ChatgptConversationReference, { kind: "conversation" }>,
    config: ControlApiConfig | null,
    hasSessionLookupRun: boolean
): Promise<SessionScopeResolution> {
    const resolution = await resolveChatgptAlias(reference, config, hasSessionLookupRun);
    if ("message" in resolution) return resolution;
    return readSessionScope(resolvedSessionState(state, resolution.sessionId), resolution.sessionId, config);
}

async function resolveSessionScope(
    state: ReturnType<typeof usageViewStateFromSearchParameters>,
    config: ControlApiConfig | null
): Promise<SessionScopeResolution> {
    const reference = state.chatgptReference;
    if (reference?.kind === "rejected") return { message: rejectedChatgptLookupMessage(reference) };
    if (state.sessionId === null) {
        if (reference?.kind === "conversation") return readAliasScope(state, reference, config, false);
        return {
            message:
                "That session id is not a valid AutoDev session identity. It must start with a letter or digit and may contain letters, digits, dots, colons, dashes and underscores."
        };
    }

    // A bare UUID may also be a real internal session ID. Prefer exact
    // observed evidence; only then consider a challenge-verified alias.
    const exact = await readSessionScope(state, state.sessionId, config);
    if (reference?.kind !== "conversation" || exact.report?.found === true || (exact.spansEvidence?.total ?? 0) > 0) return exact;
    const alias = await readAliasScope(state, reference, config, true);
    if ("message" in alias && (exact.diagnosticsFailureValue !== null || exact.spansFailureValue !== null)) {
        return {
            message: "Exact session evidence could not be fully checked. " + alias.message,
            ...(alias.pendingUntil && { pendingUntil: alias.pendingUntil })
        };
    }
    return alias;
}

/**
The session the operator looked up, and whether anything was ever observed
for it.

A session id that matches nothing is not a session whose usage is zero: it
is a session that was never observed. A page of zeroed metrics beside a
warning the operator may miss reads as "nothing happened", so the session
page says plainly that there is no matching usage and shows no metrics.
*/
function sessionUsageEvidence(scope: { readonly report: SessionDiagnosticsReport | null; readonly spansEvidence: UsageSessionEvidence | null }): {
    readonly hasUsage: boolean;
} {
    const spanCount = scope.spansEvidence ? (scope.spansEvidence.total ?? scope.spansEvidence.spans.length) : 0;
    return { hasUsage: (scope.report?.found ?? false) || spanCount > 0 };
}

async function renderSessionScopedPage(
    parameters: UsageSearchParameters,
    state: ReturnType<typeof usageViewStateFromSearchParameters>,
    scope: SessionScopeResolution,
    config: ControlApiConfig | null,
    observedProjectCatalog: ObservedProjectCatalog
): Promise<React.JSX.Element> {
    if ("message" in scope) return renderSessionLookupFailure(state, scope.message, scope.unresolvedUuid, scope.pendingUntil);
    const {
        state: resolvedState,
        sessionId,
        viewState,
        report,
        diagnosticsFailureValue,
        spansEvidence,
        spansFailureValue,
        childUsage,
        goalMcpUsage
    } = scope;
    const selectedSpanId = usageSpanParameter(parameters, SPAN_PARAM);
    const traceResult = selectedSpanId === undefined ? undefined : await fetchTraceDetailOperation(selectedSpanId, config);
    const sessionScope = { sessionId, invalid: false, rawSessionId: resolvedState.rawSessionId };
    const { hasUsage } = sessionUsageEvidence(scope);
    if (!hasUsage && diagnosticsFailureValue === null && spansFailureValue === null) {
        const rootThread = report?.threads.find((thread) => thread.parentId === null);
        return React.createElement(UsageView, {
            selection: resolvedState.selection,
            sessionScope,
            sessionView: React.createElement(
                "div",
                { className: "flex flex-col gap-4" },
                React.createElement(WorkspaceCheckouts, {
                    catalog: observedProjectCatalog,
                    identityValue: rootThread?.cwd ?? report?.nativeSession?.workspace
                }),
                React.createElement("p", { className: MUTED_BODY_CLASS, role: "status" }, "No matching usage found.")
            )
        });
    }

    const spanHrefFor = (offset: number): string =>
        usageSessionHref(viewState, {
            tab: "spans",
            spanLimit: viewState.spanLimit,
            spanSort: viewState.spanSort,
            spanOffset: offset,
            spanId: selectedSpanId
        });

    return React.createElement(UsageView, {
        selection: resolvedState.selection,
        sessionScope,
        sessionView: React.createElement(SessionDiagnosticsView, {
            state: viewState,
            report,
            diagnosticsFailure: diagnosticsFailureValue,
            spans: spansEvidence,
            spansFailure: spansFailureValue,
            childUsage,
            goalMcpUsage,
            observedProjectCatalog,
            spanHrefFor
        }),
        ...(traceResult !== undefined && {
            traceLookup: usageTraceLookup(traceResult)
        })
    });
}
