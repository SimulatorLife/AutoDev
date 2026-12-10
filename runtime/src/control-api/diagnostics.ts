/**
The read-only session diagnostics routes of the Control API.

These routes are the single source the Console and Runtime CLI read a
session's evidence from. The repository-only AutoDev MCP reads these same
authenticated responses for the session-diagnostics skill. They are
read-only, so both the `viewer` and the `operator` role may read them, and
every route answers `format=json` (the default) or `format=text`.

The live router status is injected rather than fetched: the Control API runs
inside the router's own process, so asking it to call itself over loopback
would be a round trip to answer a question it already holds.
*/

import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import path from "node:path";

import {
    CHANGE_ATTRIBUTION_PAGE_DEFAULT,
    CHANGE_ATTRIBUTION_PAGE_LIMIT,
    CHANGE_ATTRIBUTION_PATH,
    CHATGPT_CONVERSATION_LOOKUP_PATH,
    type DelegatedTaskLookup,
    delegatedTaskLookupSchema,
    exactGoalId,
    exactTaskId,
    parseChatgptConversationReference,
    RECOVERY_DIAGNOSTICS_PATH,
    renderChangeAttributionReport,
    renderFleetScanReport,
    renderHookDenialsReport,
    renderRecentSessions,
    renderSessionDiagnosticsReport,
    safeAutoDevelopmentSessionId,
    SESSION_EVENTS_PAGE_DEFAULT,
    SESSION_EVENTS_PAGE_LIMIT,
    SESSION_FLEET_SCAN_LIMIT,
    SESSION_HOOK_DENIAL_WINDOW_DAYS,
    SESSION_ITEMS_PAGE_DEFAULT,
    SESSION_ITEMS_PAGE_LIMIT,
    SESSION_RECENT_LIMIT,
    TASK_LOOKUP_PATH
} from "@simulatorlife/autodev-core";
import {
    buildSessionDiagnosticsReport,
    hookDenialsResponse,
    listRecentSessionsResponse,
    queryChangeAttribution,
    rolloutRoots,
    scanRecentSessions,
    type TaskReportScope
} from "@simulatorlife/autodev-data/diagnostics";

import { resolveChatgptConversationAlias } from "../mcp/chatgpt-conversation-aliases.ts";
import { errorBody, sendJson } from "../router/proxy.ts";
import { collectRecoveryDiagnostics, renderRecoveryDiagnosticsText } from "../router/recovery-diagnostics.ts";
import { coordinatorJournalDirectory, lookupRetainedTaskEvidence } from "../router/xacpx-journal.ts";

/**
The base path the diagnostics routes are mounted under.
*/
export const CONTROL_API_DIAGNOSTICS_PATH = "/control/diagnostics";

const RECENT_PATH = `${CONTROL_API_DIAGNOSTICS_PATH}/sessions/recent`;
const SCAN_PATH = `${CONTROL_API_DIAGNOSTICS_PATH}/sessions/scan`;
const HOOKS_PATH = `${CONTROL_API_DIAGNOSTICS_PATH}/hooks`;
const RECOVERY_PATH = RECOVERY_DIAGNOSTICS_PATH;
const SESSIONS_PATH = `${CONTROL_API_DIAGNOSTICS_PATH}/sessions`;

const CONTROL_VARY_HEADER = "Authorization, X-AutoDev-Actor";
const DEFAULT_ROUTER_LOG = "codex-model-router.launchd.err.log";
const WHOLE_NUMBER_PATTERN = /^\d+$/u;

/**
The router's status, read in-process.

The Control API runs inside the router, so it can answer the live question
without a loopback call. When no provider is registered the live section of
a report says the router was unreachable, which is what a separate process
would also have found.
*/
export type ControlApiDiagnosticsRouterStatusSource = () => unknown;

/**
The registered router status source. The state lives in an object so that
registering it is a property write rather than a module-level rebinding.
*/
const diagnosticsRouterStatusState: { source: ControlApiDiagnosticsRouterStatusSource | null } = { source: null };

/**
Register the in-process router status the diagnostics read.
*/
export function setControlApiDiagnosticsRouterStatusSource(source: ControlApiDiagnosticsRouterStatusSource | null): void {
    diagnosticsRouterStatusState.source = source;
}

/**
The registered in-process router status, if any.
*/
export function controlApiDiagnosticsRouterStatusSource(): ControlApiDiagnosticsRouterStatusSource | null {
    return diagnosticsRouterStatusState.source;
}

/**
How the diagnostics routes find the machine they are reading.
*/
export interface ControlApiDiagnosticsOptions {
    readonly codexHome?: string | undefined;
    readonly repositoryRoot?: string | undefined;
}

/**
The router log the diagnostics read, under the given `$CODEX_HOME`.
*/
export function diagnosticsRouterLog(codexHome: string): string {
    return path.join(codexHome, "run", DEFAULT_ROUTER_LOG);
}

function resolvedCodexHome(options: ControlApiDiagnosticsOptions): string {
    const explicit = options.codexHome?.trim();
    if (explicit) return explicit;
    const fromEnvironment = process.env.CODEX_HOME?.trim();
    if (fromEnvironment) return fromEnvironment;
    const home = process.env.HOME?.trim() || homedir();
    return path.join(home, ".codex");
}

function sendError(response: ServerResponse, status: number, code: string, message: string): void {
    sendJson(response, status, errorBody(message, "autodev_control_api_error", { code }), { "cache-control": "no-store", vary: CONTROL_VARY_HEADER });
}

function sendText(response: ServerResponse, text: string): void {
    const encoded = Buffer.from(text, "utf8");
    response.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": encoded.length,
        connection: "close",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        vary: CONTROL_VARY_HEADER
    });
    response.end(encoded);
}

function sendJsonBody(response: ServerResponse, body: unknown): void {
    sendJson(response, 200, body, {
        "cache-control": "no-store",
        vary: CONTROL_VARY_HEADER
    });
}

class DiagnosticsRequestError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.code = code;
    }
}

/**
A boolean query flag; anything else is a rejected request.
*/
function isBooleanParameter(parameters: URLSearchParams, name: string, isFallback: boolean): boolean {
    const raw = parameters.get(name);
    if (raw === null) return isFallback;
    if (raw === "0") return false;
    if (raw === "1") return true;
    throw new DiagnosticsRequestError("autodev_control_api_invalid_diagnostics_query", `The ${name} parameter must be 0 or 1.`);
}

function boundedInteger(parameters: URLSearchParams, name: string, fallback: number, minimum: number, maximum: number): number {
    const raw = parameters.get(name);
    if (raw === null) return fallback;
    if (!WHOLE_NUMBER_PATTERN.test(raw)) {
        throw new DiagnosticsRequestError("autodev_control_api_invalid_diagnostics_query", `The ${name} parameter must be a whole number.`);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
        throw new DiagnosticsRequestError("autodev_control_api_invalid_diagnostics_query", `The ${name} parameter is out of range.`);
    }
    return value;
}

function formatParameter(parameters: URLSearchParams): "json" | "text" {
    const raw = parameters.get("format");
    if (raw === null || raw === "json") return "json";
    if (raw === "text") return "text";
    throw new DiagnosticsRequestError("autodev_control_api_invalid_diagnostics_query", "The format parameter must be json or text.");
}

/**
Reject any parameter the route does not define.
*/
function rejectUnknownParameters(parameters: URLSearchParams, allowed: readonly string[]): void {
    for (const key of parameters.keys()) {
        if (!allowed.includes(key)) {
            throw new DiagnosticsRequestError(
                "autodev_control_api_invalid_diagnostics_query",
                "The request carries a parameter this route does not accept."
            );
        }
    }
}

/**
The `?limit=N` of a fleet route, bounded by that route's own ceiling.
*/
function limitParameter(parameters: URLSearchParams, maximum: number): number {
    return boundedInteger(parameters, "limit", maximum, 1, maximum);
}

const SESSION_PARAMS = [
    "format",
    "offline",
    "includeEfficiency",
    "includeFailures",
    "allFailures",
    "includeEvents",
    "eventsLimit",
    "eventsOffset",
    "includeItems",
    "itemsLimit",
    "itemsOffset",
    "changesLimit",
    "changesOffset",
    "threadId",
    "taskScope"
] as const;

const CHANGES_PARAMS = [
    "format",
    "workspace",
    "role",
    "provider",
    "model",
    "sessionId",
    "taskId",
    "goalId",
    "since",
    "until",
    "limit",
    "offset"
] as const;

const RECENT_PARAMS = ["format", "limit"] as const;
const SCAN_PARAMS = ["format", "limit"] as const;
const HOOKS_PARAMS = ["format", "sinceDays"] as const;
const RECOVERY_PARAMS = ["format", "dirtyOnly"] as const;

function handleRecoveryRoute(response: ServerResponse, parameters: URLSearchParams, codexHome: string): void {
    rejectUnknownParameters(parameters, RECOVERY_PARAMS);
    const format = formatParameter(parameters);
    const isDirtyOnly = isBooleanParameter(parameters, "dirtyOnly", false);
    const body = collectRecoveryDiagnostics(codexHome, isDirtyOnly);
    if (format === "text") sendText(response, renderRecoveryDiagnosticsText(body));
    else sendJsonBody(response, body);
}

/**
Handle one diagnostics request.

Returns false when the path is not a diagnostics path, so the caller can
fall through to its own routing.
*/
export async function didHandleControlApiDiagnosticsRequest(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    options: ControlApiDiagnosticsOptions = {}
): Promise<boolean> {
    if (!pathname.startsWith(`${CONTROL_API_DIAGNOSTICS_PATH}/`)) return false;
    const method = request.method ?? "GET";
    if (method !== "GET") {
        response.setHeader("allow", "GET");
        sendError(response, 405, "autodev_control_api_method_not_allowed", "The diagnostics routes are read-only via GET.");
        return true;
    }

    let parameters: URLSearchParams;
    try {
        parameters = new URL(request.url ?? "/", "http://127.0.0.1").searchParams;
    } catch {
        sendError(response, 400, "autodev_control_api_invalid_diagnostics_query", "The request's query string could not be read.");
        return true;
    }

    const codexHome = resolvedCodexHome(options);
    try {
        if (await didHandleDiagnosticsRoute(response, pathname, parameters, codexHome, options)) {
            return true;
        }
    } catch (error) {
        if (error instanceof DiagnosticsRequestError) {
            sendError(response, 400, error.code, error.message);
            return true;
        }
        throw error;
    }

    sendError(response, 404, "autodev_control_api_unknown_path", "Unknown Control API path.");
    return true;
}

/**
Answer one diagnostics route, or report that the path names no route.
*/
async function didHandleDiagnosticsRoute(
    response: ServerResponse,
    pathname: string,
    parameters: URLSearchParams,
    codexHome: string,
    options: ControlApiDiagnosticsOptions
): Promise<boolean> {
    if (pathname === RECENT_PATH) {
        rejectUnknownParameters(parameters, RECENT_PARAMS);
        const format = formatParameter(parameters);
        const limit = limitParameter(parameters, SESSION_RECENT_LIMIT);
        const body = listRecentSessionsResponse(rolloutRoots(codexHome), limit, diagnosticsRouterLog(codexHome), codexHome);
        if (format === "text") sendText(response, renderRecentSessions(body));
        else sendJsonBody(response, body);
        return true;
    }
    if (pathname === SCAN_PATH) {
        rejectUnknownParameters(parameters, SCAN_PARAMS);
        const format = formatParameter(parameters);
        const limit = limitParameter(parameters, SESSION_FLEET_SCAN_LIMIT);
        const body = scanRecentSessions({
            codexHome,
            routerLog: diagnosticsRouterLog(codexHome),
            limit
        });
        if (format === "text") sendText(response, renderFleetScanReport(body));
        else sendJsonBody(response, body);
        return true;
    }
    if (pathname === HOOKS_PATH) {
        rejectUnknownParameters(parameters, HOOKS_PARAMS);
        const format = formatParameter(parameters);
        const sinceDays = boundedInteger(parameters, "sinceDays", 7, 1, SESSION_HOOK_DENIAL_WINDOW_DAYS);
        const body = hookDenialsResponse(codexHome, sinceDays);
        if (format === "text") sendText(response, renderHookDenialsReport(body.summary));
        else sendJsonBody(response, body);
        return true;
    }
    if (pathname === RECOVERY_PATH) {
        handleRecoveryRoute(response, parameters, codexHome);
        return true;
    }
    if (pathname === TASK_LOOKUP_PATH) {
        handleTaskLookupRoute(response, parameters, codexHome);
        return true;
    }
    if (pathname === CHATGPT_CONVERSATION_LOOKUP_PATH) {
        handleChatgptLookupRoute(response, parameters, codexHome);
        return true;
    }
    if (pathname === CHANGE_ATTRIBUTION_PATH) {
        handleChangeAttributionRoute(response, parameters, codexHome);
        return true;
    }
    if (pathname.startsWith(`${SESSIONS_PATH}/`)) {
        await handleSessionRoute(response, pathname.slice(`${SESSIONS_PATH}/`.length), parameters, codexHome, options);
        return true;
    }
    return false;
}

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const MAX_MULTI_VALUE_FILTER = 32;

function optionalIsoParameter(parameters: URLSearchParams, name: string, boundary: "start" | "end" = "start"): string | null {
    const raw = parameters.get(name);
    if (raw === null || raw.trim() === "") return null;
    const trimmed = raw.trim();
    const normalized = DATE_ONLY_PATTERN.test(trimmed) ? `${trimmed}${boundary === "end" ? "T23:59:59.999Z" : "T00:00:00.000Z"}` : trimmed;
    const ms = Date.parse(normalized);
    if (!Number.isFinite(ms)) {
        throw new DiagnosticsRequestError("autodev_control_api_invalid_diagnostics_query", `The ${name} parameter must be a valid ISO timestamp.`);
    }
    return new Date(ms).toISOString();
}

function optionalBoundedTextListParameter(parameters: URLSearchParams, name: string, maxLength = 128): readonly string[] | undefined {
    const values: string[] = [];
    const seen = new Set<string>();
    for (const raw of parameters.getAll(name)) {
        const trimmed = raw.trim();
        if (trimmed.length === 0) continue;
        if (trimmed.length > maxLength) {
            throw new DiagnosticsRequestError("autodev_control_api_invalid_diagnostics_query", `The ${name} parameter exceeds maximum length.`);
        }
        if (seen.has(trimmed)) continue;
        seen.add(trimmed);
        values.push(trimmed);
        if (values.length > MAX_MULTI_VALUE_FILTER) {
            throw new DiagnosticsRequestError("autodev_control_api_invalid_diagnostics_query", `The ${name} parameter exceeds maximum filter count.`);
        }
    }
    return values.length > 0 ? values : undefined;
}

function resolveChangeAttributionTaskWindow(
    rawTaskId: string,
    codexHome: string,
    response: ServerResponse
):
    | {
          readonly kind: "ok";
          readonly taskWindow: {
              readonly taskId: string;
              readonly workerSession: string;
              readonly startedAt: string | null;
              readonly endedAt: string | null;
          };
      }
    | { readonly kind: "responded" } {
    const taskId = exactTaskId(rawTaskId);
    if (!taskId) {
        sendError(response, 400, "autodev_control_api_invalid_task_id", "Invalid delegated task ID.");
        return { kind: "responded" };
    }
    let lookup: DelegatedTaskLookup;
    try {
        lookup = lookupRetainedTaskEvidence(coordinatorJournalDirectory(codexHome), taskId);
    } catch {
        sendError(response, 503, "autodev_task_lookup_unavailable", "Retained coordinator task evidence could not be fully read.");
        return { kind: "responded" };
    }
    if (lookup.status === "unresolved") {
        sendError(response, 404, "autodev_control_api_unknown_task", "No retained delegated task matches this ID.");
        return { kind: "responded" };
    }
    if (lookup.status === "conflict") {
        sendError(response, 409, "autodev_control_api_conflicting_task", "Multiple retained tasks match this ID.");
        return { kind: "responded" };
    }
    return {
        kind: "ok",
        taskWindow: {
            taskId: lookup.task.taskId,
            workerSession: lookup.task.workerSession,
            startedAt: lookup.task.admittedAt ?? lookup.task.createdAt,
            endedAt: lookup.task.endedAt
        }
    };
}

/**
The change-attribution query a request carried. A filter the request did not
carry is left out of the query rather than sent as an empty value.
*/
function changeAttributionQuery(input: {
    readonly codexHome: string;
    readonly sessionId: string | undefined;
    readonly taskWindow:
        | {
              readonly taskId: string;
              readonly workerSession: string;
              readonly startedAt: string | null;
              readonly endedAt: string | null;
          }
        | undefined;
    readonly goalId: string | undefined;
    readonly workspace: readonly string[] | undefined;
    readonly role: readonly string[] | undefined;
    readonly provider: readonly string[] | undefined;
    readonly model: readonly string[] | undefined;
    readonly since: string | null;
    readonly until: string | null;
    readonly limit: number;
    readonly offset: number;
}): Parameters<typeof queryChangeAttribution>[0] {
    return {
        codexHome: input.codexHome,
        ...(input.sessionId !== undefined && { sessionId: input.sessionId }),
        ...(input.taskWindow !== undefined && { taskWindow: input.taskWindow }),
        ...(input.goalId !== undefined && { goalId: input.goalId }),
        ...(input.workspace !== undefined && { workspace: input.workspace }),
        ...(input.role !== undefined && { role: input.role }),
        ...(input.provider !== undefined && { provider: input.provider }),
        ...(input.model !== undefined && { model: input.model }),
        ...(input.since !== null && { since: input.since }),
        ...(input.until !== null && { until: input.until }),
        limit: input.limit,
        offset: input.offset
    };
}

function handleChangeAttributionRoute(response: ServerResponse, parameters: URLSearchParams, codexHome: string): void {
    rejectUnknownParameters(parameters, CHANGES_PARAMS);
    const format = formatParameter(parameters);
    const limit = boundedInteger(parameters, "limit", CHANGE_ATTRIBUTION_PAGE_DEFAULT, 1, CHANGE_ATTRIBUTION_PAGE_LIMIT);
    const offset = boundedInteger(parameters, "offset", 0, 0, 100_000);
    const since = optionalIsoParameter(parameters, "since", "start");
    const until = optionalIsoParameter(parameters, "until", "end");
    if (since !== null && until !== null && Date.parse(since) > Date.parse(until)) {
        throw new DiagnosticsRequestError("autodev_control_api_invalid_diagnostics_query", "The since parameter must not be after until.");
    }
    const workspace = optionalBoundedTextListParameter(parameters, "workspace", 100);
    const role = optionalBoundedTextListParameter(parameters, "role", 64);
    const provider = optionalBoundedTextListParameter(parameters, "provider", 64);
    const model = optionalBoundedTextListParameter(parameters, "model", 128);

    const rawSessionId = parameters.get("sessionId");
    const sessionId = rawSessionId === null ? undefined : (safeAutoDevelopmentSessionId(rawSessionId) ?? undefined);
    if (rawSessionId !== null && !sessionId) {
        sendError(response, 400, "autodev_control_api_invalid_session_id", "The session id is not a valid AutoDev session identity.");
        return;
    }

    const rawGoalId = parameters.get("goalId");
    const goalId = rawGoalId === null ? undefined : (exactGoalId(rawGoalId) ?? undefined);
    if (rawGoalId !== null && !goalId) {
        sendError(response, 400, "autodev_control_api_invalid_goal_id", "Invalid goal ID.");
        return;
    }

    const rawTaskId = parameters.get("taskId");
    let taskWindow:
        | {
              readonly taskId: string;
              readonly workerSession: string;
              readonly startedAt: string | null;
              readonly endedAt: string | null;
          }
        | undefined;
    if (rawTaskId !== null) {
        const resolved = resolveChangeAttributionTaskWindow(rawTaskId, codexHome, response);
        if (resolved.kind === "responded") return;
        taskWindow = resolved.taskWindow;
    }

    const body = queryChangeAttribution(
        changeAttributionQuery({
            codexHome,
            sessionId,
            taskWindow,
            goalId,
            workspace,
            role,
            provider,
            model,
            since,
            until,
            limit,
            offset
        })
    );
    if (format === "text") sendText(response, renderChangeAttributionReport(body));
    else sendJsonBody(response, body);
}

function handleTaskLookupRoute(response: ServerResponse, parameters: URLSearchParams, codexHome: string): void {
    rejectUnknownParameters(parameters, ["taskId"]);
    const taskId = exactTaskId(parameters.get("taskId") ?? "");
    if (taskId === null || parameters.getAll("taskId").length !== 1) {
        sendError(response, 400, "autodev_control_api_invalid_task_id", "Invalid delegated task ID.");
        return;
    }
    try {
        const result = lookupRetainedTaskEvidence(coordinatorJournalDirectory(codexHome), taskId);
        sendJsonBody(response, delegatedTaskLookupSchema.parse(result));
    } catch {
        sendError(response, 503, "autodev_task_lookup_unavailable", "Retained coordinator task evidence could not be fully read.");
    }
}

function handleChatgptLookupRoute(response: ServerResponse, parameters: URLSearchParams, codexHome: string): void {
    rejectUnknownParameters(parameters, ["conversationId"]);
    const reference = parseChatgptConversationReference(parameters.get("conversationId") ?? "");
    if (parameters.getAll("conversationId").length !== 1 || reference?.kind !== "conversation" || reference.source !== "uuid") {
        sendError(response, 400, "autodev_control_api_invalid_chatgpt_reference", "The ChatGPT conversation UUID is invalid.");
        return;
    }
    try {
        sendJsonBody(response, resolveChatgptConversationAlias(codexHome, reference.uuid));
    } catch {
        sendError(response, 503, "autodev_chatgpt_lookup_store_unavailable", "Verified ChatGPT enrollment history is unreadable or invalid.");
    }
}

/**
The delegated task a session report answers for, or null when the request
named none.

A task scope is read from the coordinator's retained journal, because the
coordinator is the only party that admitted the delegation. The scope is the
task's window: the worker session's evidence between the task's admission and
its terminal transition.
*/
function readTaskScope(
    response: ServerResponse,
    parameters: URLSearchParams,
    sessionId: string,
    codexHome: string
): { readonly kind: "none" | "refused" } | { readonly kind: "scope"; readonly scope: TaskReportScope } {
    const rawTaskScope = parameters.get("taskScope");
    if (rawTaskScope === null) return { kind: "none" };
    const taskScopeId = exactTaskId(rawTaskScope);
    if (taskScopeId === null) {
        sendError(response, 400, "autodev_control_api_invalid_task_id", "Invalid delegated task ID.");
        return { kind: "refused" };
    }
    let lookup: DelegatedTaskLookup;
    try {
        lookup = lookupRetainedTaskEvidence(coordinatorJournalDirectory(codexHome), taskScopeId);
    } catch {
        sendError(response, 503, "autodev_task_lookup_unavailable", "Retained coordinator task evidence could not be fully read.");
        return { kind: "refused" };
    }
    if (lookup.status === "unresolved") {
        sendError(response, 404, "autodev_control_api_unknown_task", "No retained delegated task matches this ID.");
        return { kind: "refused" };
    }
    if (lookup.status === "conflict") {
        sendError(response, 409, "autodev_control_api_conflicting_task", "Multiple retained tasks match this ID.");
        return { kind: "refused" };
    }
    const task = lookup.task;
    if (task.workerSession !== sessionId) {
        sendError(response, 400, "autodev_control_api_task_session_mismatch", "That task did not run in this session.");
        return { kind: "refused" };
    }
    return {
        kind: "scope",
        scope: {
            taskId: task.taskId,
            parentSessionId: task.coordinatorSession,
            workerSession: task.workerSession,
            startedAt: task.admittedAt ?? task.createdAt,
            endedAt: task.endedAt,
            sharedWorker: task.sharedWorker
        }
    };
}

async function handleSessionRoute(
    response: ServerResponse,
    rawId: string,
    parameters: URLSearchParams,
    codexHome: string,
    options: ControlApiDiagnosticsOptions
): Promise<void> {
    rejectUnknownParameters(parameters, SESSION_PARAMS);
    const format = formatParameter(parameters);
    const sessionId = safeAutoDevelopmentSessionId(decodeURIComponent(rawId));
    if (!sessionId) {
        sendError(response, 400, "autodev_control_api_invalid_session_id", "The session id is not a valid AutoDev session identity.");
        return;
    }
    const rawThreadId = parameters.get("threadId");
    const validatedThreadId = rawThreadId === null ? null : safeAutoDevelopmentSessionId(rawThreadId);
    if (rawThreadId !== null && !validatedThreadId) {
        sendError(response, 400, "autodev_control_api_invalid_thread_id", "The thread id is not a valid AutoDev session identity.");
        return;
    }
    const threadId = validatedThreadId ?? undefined;
    const isIncludeEvents = isBooleanParameter(parameters, "includeEvents", false);
    const isIncludeItems = isBooleanParameter(parameters, "includeItems", false);
    // A task scope answers for one delegated task rather than for the whole
    // session: the task's own window of the worker session, plus the work
    // attributable to the task's descendants.
    const taskScopeResult = readTaskScope(response, parameters, sessionId, codexHome);
    if (taskScopeResult.kind === "refused") return;
    const taskScope = taskScopeResult.kind === "scope" ? taskScopeResult.scope : undefined;
    const report = await buildSessionDiagnosticsReport({
        id: sessionId,
        codexHome,
        routerLog: diagnosticsRouterLog(codexHome),
        offline: isBooleanParameter(parameters, "offline", false),
        includeEfficiency: isBooleanParameter(parameters, "includeEfficiency", true),
        includeEvents: isIncludeEvents,
        eventsLimit: boundedInteger(parameters, "eventsLimit", SESSION_EVENTS_PAGE_DEFAULT, 1, SESSION_EVENTS_PAGE_LIMIT),
        eventsOffset: boundedInteger(parameters, "eventsOffset", 0, 0, 100_000),
        includeItems: isIncludeItems,
        itemsLimit: boundedInteger(parameters, "itemsLimit", SESSION_ITEMS_PAGE_DEFAULT, 1, SESSION_ITEMS_PAGE_LIMIT),
        itemsOffset: boundedInteger(parameters, "itemsOffset", 0, 0, 100_000),
        changesLimit: boundedInteger(parameters, "changesLimit", CHANGE_ATTRIBUTION_PAGE_DEFAULT, 1, CHANGE_ATTRIBUTION_PAGE_LIMIT),
        changesOffset: boundedInteger(parameters, "changesOffset", 0, 0, 100_000),
        ...(threadId !== undefined && { threadId }),
        ...(taskScope !== undefined && { taskScope }),
        ...(options.repositoryRoot !== undefined && {
            repoRoot: options.repositoryRoot
        }),
        ...(diagnosticsRouterStatusState.source !== null && { routerStatus: diagnosticsRouterStatusState.source })
    });
    if (format === "text") {
        sendText(
            response,
            renderSessionDiagnosticsReport(report, {
                failures: isBooleanParameter(parameters, "includeFailures", false),
                allFailures: isBooleanParameter(parameters, "allFailures", false),
                efficiency: isBooleanParameter(parameters, "includeEfficiency", true),
                items: isIncludeItems,
                events: isIncludeEvents
            })
        );
        return;
    }
    sendJsonBody(response, report);
}
