import {
    deriveAgentLaunchSuccessRatePercent,
    deriveContextCompactionRatePercent,
    deriveProviderHopRatePercent,
    isOpenTelemetrySpanId,
    isOpenTelemetryTraceId,
    isRecord,
    type ObservationSignalId,
    type ObservationSignalInventory,
    safeAutoDevelopmentSessionId,
    unobservedObservationSignals,
    USAGE_GIT_COMMIT_TIME_BUCKET_COUNT,
    USAGE_VARIABLE_IDS,
    type UsageAgentLaunchMetrics,
    type UsageAgentLaunchPreSelectionFilter,
    type UsageAgentLaunchSummary,
    type UsageAgentLaunchUnsupportedFilter,
    type UsageBreakdownCount,
    type UsageCompactionUnsupportedFilter,
    type UsageFilterOptions,
    type UsageFilterSelection,
    type UsageGitChangeMetrics,
    type UsageGitChangeUnsupportedFilter,
    type UsageGoalMcpCallEvidence,
    type UsageMcpServerCallCount,
    type UsageMcpToolCallCount,
    type UsageMcpToolErrorCount,
    type UsageMetricsData,
    type UsageProviderHopUnsupportedFilter,
    type UsageSessionBreakdown,
    type UsageSessionEvidence,
    type UsageSessionQuerySelection,
    type UsageSessionSkillReadRow,
    type UsageSessionSpanPagination,
    type UsageSessionSpanSortDirection,
    type UsageSessionSpanSummary,
    type UsageSessionToolCallRow,
    type UsageSnapshot,
    type UsageTimeBucketCount,
    type UsageTraceAttempt,
    type UsageTraceDetail,
    type UsageTraceList,
    type UsageTraceSpan,
    type UsageTraceStatus,
    type UsageUnobservedSignal,
    type UsageVariableId,
    type UsageWidgetId,
    type UsageWorkspaceRequestBreakdown,
    type UsageWorkspaceRequestCount
} from "@simulatorlife/autodev-core";

const TRAILING_SLASHES = /\/+$/u;
const USAGE_API_PATH = "/api/autodev/usage";
const TRACE_DETAIL_API_PATH = "/api/autodev/usage/span";
const SESSION_USAGE_API_PATH = "/api/autodev/usage/session";
const GOAL_USAGE_API_PATH = "/api/autodev/usage/goal";
const SESSION_USAGE_SCHEMA = "autodev-openlit-session-usage-v5";
const GOAL_USAGE_SCHEMA = "autodev-openlit-goal-usage-v1";
const MAX_SESSION_SPANS = 200;
const DEFAULT_SESSION_SPAN_LIMIT = 50;
const MAX_SESSION_SPAN_OFFSET = 100_000;
const MAX_SESSION_LABEL_LENGTH = 128;
const NOT_APPLICABLE_KIND = "not-applicable" as const;

/**
The ceiling the deployed OpenLIT puts on one ClickHouse query.

The Usage API answers with the whole dashboard for the requested window,
and it runs its widget, filter, trace and git queries in parallel, so its
own answer is bounded by its slowest single query -- and that query gives
up at this ceiling. The OpenLIT ClickHouse client states this ceiling
explicitly: its own library default was 30 seconds, which was short
enough for the widest range to fail under load.
*/
export const OPENLIT_QUERY_TIMEOUT_MS = 120_000;

/**
The ceiling on a Usage API request.

It has to sit above the ceiling of the service, not level with it. A
client that gave up at the same instant as the service would race the
service's own answer: the request would be reported as unreachable for a
range the service was about to answer, and whether the console showed the
range or an error would depend on which side gave up first. Half again the
service's ceiling leaves room for the API's own fan-out and for the
answer to travel back.
*/
export const REQUEST_TIMEOUT_MS = OPENLIT_QUERY_TIMEOUT_MS + OPENLIT_QUERY_TIMEOUT_MS / 2;
const MAX_TRACE_SPANS = 200;
const MAX_USAGE_TRACE_ATTEMPTS = 25;
const TRACE_STATUS_CODES = new Set<UsageTraceStatus>(["OK", "ERROR", "UNSET", "UNKNOWN"]);
/**
Every widget the Usage service answers with.

The parser accepts a response only when it carries all of them, so a
response that omits one is not a partial answer -- it is an answer the
Console cannot use.
*/
/**
The widgets that answer for one counted signal.

The names are declared once so the widget list, the evidence reads and the
metric projections cannot drift apart: a widget id written twice is two
places to forget.
*/
const CONTEXT_COMPACTION_WIDGET: UsageWidgetId = "context-compactions";
const CONTEXT_COMPACTION_TIME_SERIES_WIDGET: UsageWidgetId = "context-compactions-over-time";
const CONTEXT_COMPACTION_WORKSPACE_WIDGET: UsageWidgetId = "context-compactions-by-workspace";
const CONTEXT_COMPACTION_MODEL_WIDGET: UsageWidgetId = "context-compactions-by-model";
const CONTEXT_COMPACTION_AGENT_WIDGET: UsageWidgetId = "context-compactions-by-agent";
const CONTEXT_COMPACTION_PROVIDER_WIDGET: UsageWidgetId = "context-compactions-by-provider";
const PROVIDER_HOP_WIDGET: UsageWidgetId = "provider-hops";
const PROVIDER_HOP_TIME_SERIES_WIDGET: UsageWidgetId = "provider-hops-over-time";
const ATTEMPTS_BY_MODEL_WIDGET: UsageWidgetId = "attempts-by-model";
/**
The per-server MCP breakdown: the durable evidence of which MCP server
served which role's calls.
*/
const MCP_BY_SERVER_WIDGET: UsageWidgetId = "mcp-by-server";
const MCP_TOOL_CALLS_BY_SERVER_AND_TOOL_WIDGET: UsageWidgetId = "mcp-tool-calls-by-server-and-tool";
const MCP_TOOL_ERRORS_BY_SERVER_AND_TOOL_WIDGET: UsageWidgetId = "mcp-tool-errors-by-server-and-tool";

export const USAGE_WIDGET_IDS: readonly UsageWidgetId[] = [
    "logical-requests",
    "requests-by-agent",
    "requests-by-model",
    "requests-by-workspace",
    "input-tokens",
    "output-tokens",
    "cache-rate",
    "p95-latency",
    "p95-provider-queue",
    "p95-provider-site",
    "attempts-by-provider",
    ATTEMPTS_BY_MODEL_WIDGET,
    "mcp-calls",
    "mcp-duration",
    "mcp-errors",
    MCP_BY_SERVER_WIDGET,
    MCP_TOOL_CALLS_BY_SERVER_AND_TOOL_WIDGET,
    MCP_TOOL_ERRORS_BY_SERVER_AND_TOOL_WIDGET,
    "attempt-errors-by-provider",
    CONTEXT_COMPACTION_WIDGET,
    CONTEXT_COMPACTION_TIME_SERIES_WIDGET,
    CONTEXT_COMPACTION_WORKSPACE_WIDGET,
    CONTEXT_COMPACTION_MODEL_WIDGET,
    CONTEXT_COMPACTION_AGENT_WIDGET,
    CONTEXT_COMPACTION_PROVIDER_WIDGET,
    "git-commits",
    "git-commits-over-time",
    "git-files-changed",
    "git-files-added",
    "git-files-deleted",
    "git-lines-added",
    "git-lines-removed",
    "git-partial-commits",
    "git-commits-by-workspace",
    "git-commits-by-provider",
    "git-commits-by-agent",
    PROVIDER_HOP_WIDGET,
    PROVIDER_HOP_TIME_SERIES_WIDGET,
    "provider-hops-by-route",
    "provider-hops-by-provider",
    "provider-hops-by-role",
    "provider-hops-by-workspace",
    "provider-hops-by-reason",
    "agent-launches-root-stages",
    "agent-launches-child-stages",
    "agent-launches-root-rejections",
    "agent-launches-child-rejections",
    "agent-launches-failed-before-start-by-provider",
    "agent-launches-by-role",
    "skill-events-by-event",
    "estimated-cost"
];
const USAGE_WIDGET_ID_SET = new Set<string>(USAGE_WIDGET_IDS);
const OPENLIT_INVALID_RESPONSE_KIND = "invalid-response" as const;
const OPENLIT_UNREACHABLE_KIND = "unreachable" as const;
const OPENLIT_HTTP_ERROR_KIND = "http-error" as const;

interface OpenLITRatio {
    readonly numerator: string;
    readonly denominator: string;
    readonly multiplier?: number;
}

interface OpenLITWidgetResult {
    readonly key: UsageWidgetId;
    readonly querySucceeded: boolean;
    readonly observed: boolean;
    readonly partial: boolean;
    readonly rows: readonly unknown[];
    readonly valuePath?: string;
    readonly ratio?: OpenLITRatio;
    readonly xAxis?: string;
    readonly yAxis?: string;
    /**
    The grouping axes a breakdown carries, in order.

    A breakdown grouped on more than one attribute names each axis
    separately, so a consumer reads the server and the role from their
    own columns instead of guessing which column holds which fact.
    */
    readonly groupAxes?: readonly string[];
}

interface OpenLITUsageResponse {
    readonly schema: "autodev-openlit-usage-v7";
    readonly widgets: readonly OpenLITWidgetResult[];
    readonly filterOptions: Readonly<Record<UsageVariableId, { readonly supported: boolean; readonly values: readonly string[] }>>;
    readonly traceList: UsageTraceList;
}

export interface OpenLITUsageClientConfig {
    readonly baseUrl: string;
    readonly serviceToken: string;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly timeoutMs?: number | undefined;
}

export interface OpenLITUsageRequestOptions {
    readonly timeoutMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
    /**
  What the Runtime declares it observes.

  The declaration decides whether a count panel may answer with a number: a
  signal the Runtime does not publish has no count, and the empty aggregate
  it would carry says "none happened" where the truth is "nobody looked".

  The declaration may still be in flight when the telemetry read starts: the
  read is issued at once and the snapshot is parsed once the declaration is
  in, so the two travel together instead of one waiting for the other.
  */
    readonly observationSignals?: ObservationSignalInventory | null | Promise<ObservationSignalInventory | null> | undefined;
}

function abortError(signal?: AbortSignal): unknown {
    return signal?.reason ?? Object.assign(new Error("The Usage read was cancelled."), { name: "AbortError" });
}

export type OpenLITUsageResult =
    | { readonly kind: "ok"; readonly data: UsageSnapshot }
    | { readonly kind: typeof OPENLIT_INVALID_RESPONSE_KIND }
    | { readonly kind: "unauthorized"; readonly status: number }
    | { readonly kind: typeof OPENLIT_HTTP_ERROR_KIND; readonly status: number }
    | { readonly kind: typeof OPENLIT_UNREACHABLE_KIND };

export type OpenLITTraceResult =
    | { readonly kind: "ok"; readonly data: UsageTraceDetail }
    | { readonly kind: "invalid-span-id" }
    | { readonly kind: "not-found" }
    | { readonly kind: "unauthorized"; readonly status: number }
    | { readonly kind: typeof OPENLIT_HTTP_ERROR_KIND; readonly status: number }
    | { readonly kind: typeof OPENLIT_UNREACHABLE_KIND };

export type OpenLITSessionResult =
    | { readonly kind: "ok"; readonly data: UsageSessionEvidence }
    | { readonly kind: "invalid-session-id" }
    | { readonly kind: typeof OPENLIT_INVALID_RESPONSE_KIND }
    | { readonly kind: "unavailable" }
    | { readonly kind: "unauthorized"; readonly status: number }
    | { readonly kind: typeof OPENLIT_HTTP_ERROR_KIND; readonly status: number };

export type OpenLITGoalUsageResult =
    | { readonly kind: "ok"; readonly data: UsageGoalMcpCallEvidence }
    | { readonly kind: "invalid-goal-id" }
    | { readonly kind: "invalid-session-id" }
    | { readonly kind: typeof OPENLIT_INVALID_RESPONSE_KIND }
    | { readonly kind: "unavailable" }
    | { readonly kind: "unauthorized"; readonly status: number }
    | { readonly kind: typeof OPENLIT_HTTP_ERROR_KIND; readonly status: number };

export class OpenLITUsageClient {
    readonly baseUrl: string;
    readonly serviceToken: string;
    readonly fetchImpl: typeof fetch;
    readonly timeoutMs: number;

    constructor(config: OpenLITUsageClientConfig) {
        this.baseUrl = config.baseUrl.replace(TRAILING_SLASHES, "");
        this.serviceToken = config.serviceToken;
        this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
        this.timeoutMs =
            typeof config.timeoutMs === "number" && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : REQUEST_TIMEOUT_MS;
    }

    private resolveTimeoutMs(options?: OpenLITUsageRequestOptions): number {
        const candidate = options?.timeoutMs;
        if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
            return candidate;
        }
        return this.timeoutMs;
    }

    private jsonRequestHeaders(hasJsonBody = false): Record<string, string> {
        return {
            Authorization: `Bearer ${this.serviceToken}`,
            Accept: "application/json",
            ...(hasJsonBody && { "Content-Type": "application/json" })
        };
    }

    private async fetchWithTimeout(url: string, init: Omit<RequestInit, "signal">, options?: OpenLITUsageRequestOptions): Promise<Response> {
        const controller = new AbortController();
        const callerSignal = options?.signal;
        const abortFromCaller = (): void => {
            controller.abort(callerSignal?.reason ?? Object.assign(new Error("The Usage read was cancelled."), { name: "AbortError" }));
        };
        if (callerSignal?.aborted) {
            abortFromCaller();
        } else {
            callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
        }
        const timer = setTimeout(() => controller.abort(), this.resolveTimeoutMs(options));
        try {
            return await this.fetchImpl(url, {
                ...init,
                signal: controller.signal
            });
        } finally {
            clearTimeout(timer);
            callerSignal?.removeEventListener("abort", abortFromCaller);
        }
    }

    private async postScopedUsage<T>(
        apiPath: string,
        payload: Record<string, unknown>,
        parse: (body: unknown) => { readonly status: "unavailable" } | { readonly status: "observed"; readonly data: T } | null,
        options?: OpenLITUsageRequestOptions
    ): Promise<
        | { readonly kind: "ok"; readonly data: T }
        | { readonly kind: typeof OPENLIT_INVALID_RESPONSE_KIND }
        | { readonly kind: "unavailable" }
        | { readonly kind: "unauthorized"; readonly status: number }
        | { readonly kind: typeof OPENLIT_HTTP_ERROR_KIND; readonly status: number }
    > {
        try {
            const response = await this.fetchWithTimeout(
                `${this.baseUrl}${apiPath}`,
                {
                    method: "POST",
                    headers: this.jsonRequestHeaders(true),
                    body: JSON.stringify(payload),
                    cache: "no-store"
                },
                options
            );
            if (response.status === 401 || response.status === 403) {
                return { kind: "unauthorized", status: response.status };
            }
            let body: unknown;
            try {
                body = await response.json();
            } catch {
                return response.ok ? { kind: OPENLIT_INVALID_RESPONSE_KIND } : { kind: OPENLIT_HTTP_ERROR_KIND, status: response.status };
            }
            const parsed = parse(body);
            if (parsed?.status === "unavailable") return { kind: "unavailable" };
            if (!response.ok) return { kind: OPENLIT_HTTP_ERROR_KIND, status: response.status };
            if (!parsed) return { kind: OPENLIT_INVALID_RESPONSE_KIND };
            return { kind: "ok", data: parsed.data };
        } catch {
            return { kind: "unavailable" };
        }
    }

    async queryTrace(spanId: string, options?: OpenLITUsageRequestOptions): Promise<OpenLITTraceResult> {
        if (!isOpenTelemetrySpanId(spanId)) return { kind: "invalid-span-id" };

        try {
            const response = await this.fetchWithTimeout(
                `${this.baseUrl}${TRACE_DETAIL_API_PATH}/${encodeURIComponent(spanId)}`,
                {
                    method: "GET",
                    headers: this.jsonRequestHeaders()
                },
                options
            );
            if (response.status === 401 || response.status === 403) {
                return { kind: "unauthorized", status: response.status };
            }
            if (response.status === 404) {
                try {
                    const error = await response.json();
                    if (isRecord(error) && isRecord(error.error) && error.error.code === "autodev_usage_trace_not_found") {
                        return { kind: "not-found" };
                    }
                } catch {
                    // A generic 404 (for example a not-yet-deployed trace route) is not
                    // evidence that this span is absent from the telemetry source.
                }
                return { kind: OPENLIT_HTTP_ERROR_KIND, status: 404 };
            }
            if (!response.ok) return { kind: OPENLIT_HTTP_ERROR_KIND, status: response.status };

            const detail = parseOpenLITTraceDetail(await response.json());
            return detail ? { kind: "ok", data: detail } : { kind: OPENLIT_UNREACHABLE_KIND };
        } catch {
            return { kind: OPENLIT_UNREACHABLE_KIND };
        }
    }

    /**
  Read one page of a session's spans.
  
  The page is a window onto the session's full span list: the response
  carries the exact `total`, the `hasMore` flag, and the session's whole
  cost estimate rather than this page's.
  */
    querySession(
        sessionId: unknown,
        selection: UsageSessionQuerySelection,
        pagination?: UsageSessionSpanPagination,
        options?: OpenLITUsageRequestOptions
    ): Promise<OpenLITSessionResult> {
        const validatedSessionId = safeAutoDevelopmentSessionId(sessionId);
        if (!validatedSessionId) return Promise.resolve({ kind: "invalid-session-id" });
        const page = normalizeSessionSpanPagination(pagination);

        return this.postScopedUsage(
            SESSION_USAGE_API_PATH,
            {
                sessionId: validatedSessionId,
                range: selection.range,
                ...(selection.range === "CUSTOM" && {
                    customRange: selection.customRange
                }),
                limit: page.limit,
                offset: page.offset,
                sortDirection: page.sortDirection
            },
            (body) => parseOpenLITSessionUsage(body, page),
            options
        );
    }

    queryGoal(
        query: { readonly goalId: unknown; readonly sessionId?: unknown },
        selection: UsageSessionQuerySelection,
        options?: OpenLITUsageRequestOptions
    ): Promise<OpenLITGoalUsageResult> {
        const { goalId } = query;
        if (typeof goalId !== "string" || !SESSION_GOAL_ID_PATTERN.test(goalId)) return Promise.resolve({ kind: "invalid-goal-id" });
        const sessionId = query.sessionId === undefined ? undefined : safeAutoDevelopmentSessionId(query.sessionId);
        if (sessionId === null && query.sessionId !== undefined) return Promise.resolve({ kind: "invalid-session-id" });

        return this.postScopedUsage(
            GOAL_USAGE_API_PATH,
            {
                goalId,
                ...(sessionId !== undefined && { sessionId }),
                range: selection.range,
                ...(selection.range === "CUSTOM" && {
                    customRange: selection.customRange
                })
            },
            parseOpenLITGoalUsage,
            options
        );
    }

    async query(selection: UsageFilterSelection, options?: OpenLITUsageRequestOptions): Promise<OpenLITUsageResult> {
        try {
            const response = await this.fetchWithTimeout(
                `${this.baseUrl}${USAGE_API_PATH}`,
                {
                    method: "POST",
                    headers: this.jsonRequestHeaders(true),
                    body: JSON.stringify({ selection })
                },
                options
            );
            if (response.status === 401 || response.status === 403) return { kind: "unauthorized", status: response.status };
            if (!response.ok) return { kind: OPENLIT_HTTP_ERROR_KIND, status: response.status };

            let body: unknown;
            try {
                body = await response.json();
            } catch {
                if (options?.signal?.aborted) throw abortError(options.signal);
                return { kind: OPENLIT_INVALID_RESPONSE_KIND };
            }
            const parsed = parseOpenLITUsageResponse(body);
            if (!parsed) return { kind: OPENLIT_INVALID_RESPONSE_KIND };
            const observationSignals = await (options?.observationSignals ?? null);
            return { kind: "ok", data: toUsageSnapshot(parsed, selection, observationSignals) };
        } catch (error) {
            if (options?.signal?.aborted) throw error;
            return { kind: OPENLIT_UNREACHABLE_KIND };
        }
    }
}

type ParsedSessionUsage = { readonly status: "unavailable" } | { readonly status: "observed"; readonly data: UsageSessionEvidence };

const SESSION_SPAN_KEYS = new Set([
    "spanId",
    "traceId",
    "parentSpanId",
    "operationName",
    "timestamp",
    "durationNs",
    "statusCode",
    "provider",
    "conversationId",
    "requestedModel",
    "role",
    "workspace",
    "inputTokens",
    "outputTokens",
    "cacheReadInputTokens",
    "costUsd",
    "compactionProvider",
    "hopRoute",
    "hopFrom",
    "hopTo",
    "hopReason"
]);
const OPTIONAL_SESSION_SPAN_KEYS = new Set(["toolName", "goalId"]);
const SESSION_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/u;
const SESSION_GOAL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function hasControlCharacter(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code === 0x7f || code <= 0x1f) return true;
    }
    return false;
}

function safeSessionLabel(value: unknown): string | null | undefined {
    if (value === null) return null;
    const label = typeof value === "string" ? value.trim() : "";
    return typeof value === "string" && label.length > 0 && label.length <= MAX_SESSION_LABEL_LENGTH && !hasControlCharacter(label)
        ? label
        : undefined;
}

function sessionNumber(value: unknown, requiresInteger: boolean): number | null | undefined {
    if (value === null) return null;
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && (!requiresInteger || Number.isSafeInteger(value)) ? value : undefined;
}

/**
Clamp a requested page into the bounds the endpoint accepts.

The bounds are the endpoint's own, applied here as well so a caller cannot
ask for a page the endpoint will refuse.
*/
export function normalizeSessionSpanPagination(pagination: UsageSessionSpanPagination | undefined): {
    readonly limit: number;
    readonly offset: number;
    readonly sortDirection: UsageSessionSpanSortDirection;
} {
    const requestedLimit = pagination?.limit;
    const limit =
        typeof requestedLimit === "number" && Number.isFinite(requestedLimit) && requestedLimit >= 1
            ? Math.min(Math.floor(requestedLimit), MAX_SESSION_SPANS)
            : DEFAULT_SESSION_SPAN_LIMIT;
    const requestedOffset = pagination?.offset;
    const offset =
        typeof requestedOffset === "number" && Number.isFinite(requestedOffset) && requestedOffset >= 0
            ? Math.min(Math.floor(requestedOffset), MAX_SESSION_SPAN_OFFSET)
            : 0;
    const sortDirection = pagination?.sortDirection === "asc" ? "asc" : "desc";
    return { limit, offset, sortDirection };
}

function isValidSessionUsagePageBounds(
    value: Record<string, unknown>,
    requestedPage: ReturnType<typeof normalizeSessionSpanPagination>,
    total: number | null | undefined,
    limit: number | null | undefined,
    offset: number | null | undefined,
    estimatedCostUsd: number | null | undefined
): boolean {
    if (
        estimatedCostUsd === undefined ||
        offset === null ||
        offset === undefined ||
        total === undefined ||
        limit === undefined ||
        limit === null ||
        limit !== requestedPage.limit ||
        limit < 1 ||
        limit > MAX_SESSION_SPANS ||
        offset !== requestedPage.offset ||
        offset > MAX_SESSION_SPAN_OFFSET ||
        !Array.isArray(value.spans) ||
        value.spans.length > limit
    ) {
        return false;
    }
    if (total === null) return true;
    const end = offset + value.spans.length;
    if (end > total) return false;
    const isHasMoreExpected = end < total;
    return value.partial === true || value.hasMore === isHasMoreExpected;
}

function hasExactSessionSpanKeys(candidate: Record<string, unknown>): boolean {
    let requiredCount = 0;
    for (const key of Object.keys(candidate)) {
        if (SESSION_SPAN_KEYS.has(key)) requiredCount += 1;
        else if (!OPTIONAL_SESSION_SPAN_KEYS.has(key)) return false;
    }
    return requiredCount === SESSION_SPAN_KEYS.size;
}

function parseOpenLITSessionSpan(candidate: unknown, spanIds: Set<string>): UsageSessionSpanSummary | null {
    if (!isRecord(candidate) || !hasExactSessionSpanKeys(candidate)) return null;
    if (
        (Object.hasOwn(candidate, "toolName") && (typeof candidate.toolName !== "string" || !SESSION_TOOL_NAME_PATTERN.test(candidate.toolName))) ||
        (Object.hasOwn(candidate, "goalId") && (typeof candidate.goalId !== "string" || !SESSION_GOAL_ID_PATTERN.test(candidate.goalId))) ||
        typeof candidate.spanId !== "string" ||
        !isOpenTelemetrySpanId(candidate.spanId) ||
        spanIds.has(candidate.spanId) ||
        typeof candidate.traceId !== "string" ||
        !isOpenTelemetryTraceId(candidate.traceId) ||
        (candidate.parentSpanId !== null && (typeof candidate.parentSpanId !== "string" || !isOpenTelemetrySpanId(candidate.parentSpanId))) ||
        typeof candidate.statusCode !== "string" ||
        !TRACE_STATUS_CODES.has(candidate.statusCode as UsageTraceStatus)
    )
        return null;

    if (typeof candidate.timestamp !== "string") return null;
    const timestampMs = Date.parse(candidate.timestamp);
    if (!Number.isFinite(timestampMs)) return null;

    const operationName = safeSessionLabel(candidate.operationName);
    const durationNs = sessionNumber(candidate.durationNs, true);
    const costUsd = sessionNumber(candidate.costUsd, false);
    if (typeof operationName !== "string" || typeof durationNs !== "number" || costUsd === undefined) return null;

    const provider = safeSessionLabel(candidate.provider);
    const conversationId = safeSessionLabel(candidate.conversationId);
    const requestedModel = safeSessionLabel(candidate.requestedModel);
    const role = safeSessionLabel(candidate.role);
    const workspace = safeSessionLabel(candidate.workspace);
    const compactionProvider = safeSessionLabel(candidate.compactionProvider);
    const hopRoute = safeSessionLabel(candidate.hopRoute);
    const hopFrom = safeSessionLabel(candidate.hopFrom);
    const hopTo = safeSessionLabel(candidate.hopTo);
    const hopReason = safeSessionLabel(candidate.hopReason);
    const inputTokens = sessionNumber(candidate.inputTokens, true);
    const outputTokens = sessionNumber(candidate.outputTokens, true);
    const cacheReadInputTokens = sessionNumber(candidate.cacheReadInputTokens, true);
    if (
        provider === undefined ||
        conversationId === undefined ||
        requestedModel === undefined ||
        role === undefined ||
        workspace === undefined ||
        compactionProvider === undefined ||
        hopRoute === undefined ||
        hopFrom === undefined ||
        hopTo === undefined ||
        hopReason === undefined ||
        inputTokens === undefined ||
        outputTokens === undefined ||
        cacheReadInputTokens === undefined
    ) {
        return null;
    }

    spanIds.add(candidate.spanId);
    return {
        spanId: candidate.spanId.toLowerCase(),
        traceId: candidate.traceId.toLowerCase(),
        parentSpanId: typeof candidate.parentSpanId === "string" ? candidate.parentSpanId.toLowerCase() : null,
        operationName,
        ...(typeof candidate.toolName === "string" && { toolName: candidate.toolName }),
        ...(typeof candidate.goalId === "string" && { goalId: candidate.goalId }),
        timestamp: new Date(timestampMs).toISOString(),
        durationNs,
        statusCode: candidate.statusCode as UsageTraceStatus,
        provider,
        conversationId,
        requestedModel,
        role,
        workspace,
        inputTokens,
        outputTokens,
        cacheReadInputTokens,
        costUsd,
        compactionProvider,
        hopRoute,
        hopFrom,
        hopTo,
        hopReason
    };
}

const MAX_SESSION_BREAKDOWN_ROWS = 500;
const SESSION_SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const UNAVAILABLE_SESSION_BREAKDOWN = { status: "unavailable" } as const;

/**
Validate one session-wide breakdown: either the source's explicit
unavailable answer, or a bounded set of rows every one of which reads.

A breakdown with one unreadable row is not trimmed to the rows that read:
the rest would be a smaller number presented as the whole.
*/
function parseSessionBreakdown<Row>(value: unknown, parseRow: (row: unknown) => Row | null): UsageSessionBreakdown<Row> | null {
    if (!isRecord(value)) return null;
    if (value.status === "unavailable") return Object.keys(value).length === 1 ? UNAVAILABLE_SESSION_BREAKDOWN : null;
    if (
        value.status !== "observed" ||
        typeof value.partial !== "boolean" ||
        !Array.isArray(value.rows) ||
        value.rows.length > MAX_SESSION_BREAKDOWN_ROWS
    )
        return null;
    const rows: Row[] = [];
    for (const candidate of value.rows) {
        const row = parseRow(candidate);
        if (row === null) return null;
        rows.push(row);
    }
    return { status: "observed", partial: value.partial, rows };
}

function parseSessionToolCallRow(value: unknown): UsageSessionToolCallRow | null {
    if (!isRecord(value) || Object.keys(value).length !== 4) return null;
    const server = safeSessionLabel(value.server);
    const calls = sessionNumber(value.calls, true);
    const errors = sessionNumber(value.errors, true);
    if (
        typeof calls !== "number" ||
        typeof errors !== "number" ||
        server === undefined ||
        typeof value.tool !== "string" ||
        calls < 1 ||
        errors > calls ||
        !SESSION_TOOL_NAME_PATTERN.test(value.tool)
    )
        return null;
    return { server, tool: value.tool, calls, errors };
}

function parseSessionSkillReadRow(value: unknown): UsageSessionSkillReadRow | null {
    if (!isRecord(value) || Object.keys(value).length !== 3) return null;
    const reads = sessionNumber(value.reads, true);
    const errors = sessionNumber(value.errors, true);
    if (
        typeof reads !== "number" ||
        typeof errors !== "number" ||
        typeof value.skill !== "string" ||
        reads + errors < 1 ||
        !SESSION_SKILL_NAME_PATTERN.test(value.skill)
    )
        return null;
    return { skill: value.skill, reads, errors };
}

function parseOpenLITSessionUsage(value: unknown, requestedPage: ReturnType<typeof normalizeSessionSpanPagination>): ParsedSessionUsage | null {
    if (
        !isRecord(value) ||
        value.schema !== SESSION_USAGE_SCHEMA ||
        (value.status !== "observed" && value.status !== "unavailable") ||
        typeof value.partial !== "boolean" ||
        typeof value.hasMore !== "boolean" ||
        !Array.isArray(value.spans) ||
        value.spans.length > MAX_SESSION_SPANS
    )
        return null;
    if (value.status === "unavailable") {
        return value.spans.length === 0 &&
            !value.partial &&
            !value.hasMore &&
            value.total === null &&
            value.estimatedCostUsd === null &&
            value.limit === requestedPage.limit &&
            value.offset === requestedPage.offset
            ? { status: "unavailable" }
            : null;
    }

    const total = sessionNumber(value.total, true);
    const limit = sessionNumber(value.limit, true);
    const offset = sessionNumber(value.offset, true);
    const estimatedCostUsd = sessionNumber(value.estimatedCostUsd, false);
    if (!isValidSessionUsagePageBounds(value, requestedPage, total, limit, offset, estimatedCostUsd)) return null;
    const validTotal = total as number | null;
    const validLimit = limit as number;
    const validOffset = offset as number;
    const validEstimatedCostUsd = estimatedCostUsd as number | null;
    const toolCalls = parseSessionBreakdown(value.toolCalls, parseSessionToolCallRow);
    const skillReads = parseSessionBreakdown(value.skillReads, parseSessionSkillReadRow);
    if (toolCalls === null || skillReads === null) return null;

    const spans: UsageSessionSpanSummary[] = [];
    const spanIds = new Set<string>();
    for (const candidate of value.spans) {
        const parsed = parseOpenLITSessionSpan(candidate, spanIds);
        if (!parsed) return null;
        spans.push(parsed);
    }
    // ClickHouse SUM() over zero matching rows or rows with no cost attribute
    // returns 0. Never report an unobserved cost aggregate as a measured $0.
    const isCompleteSinglePage = validOffset === 0 && !value.hasMore && !value.partial;
    const hasObservedSpanCost = spans.some((span) => span.costUsd !== null);
    const sanitizedCost =
        validEstimatedCostUsd === 0 && (validTotal === 0 || (isCompleteSinglePage && !hasObservedSpanCost)) ? null : validEstimatedCostUsd;
    return {
        status: "observed",
        data: {
            total: validTotal,
            limit: validLimit,
            offset: validOffset,
            hasMore: value.hasMore,
            partial: value.partial,
            estimatedCostUsd: sanitizedCost,
            spans,
            toolCalls,
            skillReads
        }
    };
}

type ParsedGoalUsage = { readonly status: "unavailable" } | { readonly status: "observed"; readonly data: UsageGoalMcpCallEvidence };

const GOAL_USAGE_RESPONSE_KEYS = new Set([
    "schema",
    "status",
    "partial",
    "calls",
    "diagnosticCalls",
    "operationCalls",
    "unclassifiedCalls",
    "errors"
]);
const UNAVAILABLE_GOAL_USAGE_KEYS = new Set(["schema", "status"]);

function parseOpenLITGoalUsage(value: unknown): ParsedGoalUsage | null {
    if (!isRecord(value) || value.schema !== GOAL_USAGE_SCHEMA || (value.status !== "observed" && value.status !== "unavailable")) return null;
    const keys = new Set(Object.keys(value));
    const expectedKeys = value.status === "unavailable" ? UNAVAILABLE_GOAL_USAGE_KEYS : GOAL_USAGE_RESPONSE_KEYS;
    if (keys.size !== expectedKeys.size || !keys.isSubsetOf(expectedKeys)) return null;
    if (value.status === "unavailable") return { status: "unavailable" };
    if (typeof value.partial !== "boolean") return null;
    const calls = sessionNumber(value.calls, true);
    const diagnosticCalls = sessionNumber(value.diagnosticCalls, true);
    const operationCalls = sessionNumber(value.operationCalls, true);
    const unclassifiedCalls = sessionNumber(value.unclassifiedCalls, true);
    const errors = sessionNumber(value.errors, true);
    if (
        calls === undefined ||
        calls === null ||
        diagnosticCalls === undefined ||
        diagnosticCalls === null ||
        operationCalls === undefined ||
        operationCalls === null ||
        unclassifiedCalls === undefined ||
        unclassifiedCalls === null ||
        errors === undefined ||
        errors === null ||
        diagnosticCalls + operationCalls + unclassifiedCalls !== calls ||
        errors > calls
    ) {
        return null;
    }
    return {
        status: "observed",
        data: {
            status: "observed",
            partial: value.partial,
            calls,
            diagnosticCalls,
            operationCalls,
            unclassifiedCalls,
            errors
        }
    };
}

function parseOpenLITTraceDetail(value: unknown): UsageTraceDetail | null {
    if (
        !isRecord(value) ||
        value.schema !== "autodev-openlit-trace-detail-v1" ||
        typeof value.traceId !== "string" ||
        !isOpenTelemetryTraceId(value.traceId) ||
        typeof value.selectedSpanId !== "string" ||
        !isOpenTelemetrySpanId(value.selectedSpanId) ||
        typeof value.partial !== "boolean" ||
        !Array.isArray(value.spans) ||
        value.spans.length === 0 ||
        value.spans.length > MAX_TRACE_SPANS
    ) {
        return null;
    }

    const spans: UsageTraceSpan[] = [];
    const spanIds = new Set<string>();
    for (const candidate of value.spans) {
        if (
            !isRecord(candidate) ||
            typeof candidate.spanId !== "string" ||
            !isOpenTelemetrySpanId(candidate.spanId) ||
            spanIds.has(candidate.spanId) ||
            (candidate.parentSpanId !== null && (typeof candidate.parentSpanId !== "string" || !isOpenTelemetrySpanId(candidate.parentSpanId))) ||
            typeof candidate.spanName !== "string" ||
            candidate.spanName.length > 256 ||
            typeof candidate.serviceName !== "string" ||
            candidate.serviceName.length > 256 ||
            typeof candidate.timestamp !== "string" ||
            !Number.isFinite(Date.parse(candidate.timestamp)) ||
            typeof candidate.durationNs !== "number" ||
            !Number.isSafeInteger(candidate.durationNs) ||
            candidate.durationNs < 0 ||
            typeof candidate.statusCode !== "string" ||
            !TRACE_STATUS_CODES.has(candidate.statusCode as UsageTraceStatus)
        ) {
            return null;
        }

        spanIds.add(candidate.spanId);
        spans.push({
            spanId: candidate.spanId,
            parentSpanId: candidate.parentSpanId as string | null,
            spanName: candidate.spanName,
            serviceName: candidate.serviceName,
            timestamp: candidate.timestamp,
            durationNs: candidate.durationNs,
            statusCode: candidate.statusCode as UsageTraceStatus
        });
    }

    if (!spanIds.has(value.selectedSpanId)) return null;
    return {
        schema: "autodev-openlit-trace-detail-v1",
        traceId: value.traceId,
        selectedSpanId: value.selectedSpanId,
        spans,
        partial: value.partial
    };
}

function parseOpenLITUsageResponse(value: unknown): OpenLITUsageResponse | null {
    if (!isRecord(value) || value.schema !== "autodev-openlit-usage-v7" || !Array.isArray(value.widgets)) return null;

    const widgets: OpenLITWidgetResult[] = [];
    const seenWidgetIds = new Set<UsageWidgetId>();
    for (const candidate of value.widgets) {
        const widget = parseWidgetResult(candidate);
        if (!widget || seenWidgetIds.has(widget.key)) return null;
        seenWidgetIds.add(widget.key);
        widgets.push(widget);
    }

    if (widgets.length !== USAGE_WIDGET_IDS.length || USAGE_WIDGET_IDS.some((id) => !seenWidgetIds.has(id))) {
        return null;
    }

    const filterOptions = parseFilterOptions(value.filterOptions);
    if (!filterOptions) return null;
    const traceList = parseOpenLITTraceList(value.traceList);
    if (!traceList) return null;
    return {
        schema: "autodev-openlit-usage-v7",
        widgets,
        filterOptions,
        traceList
    };
}

function parseOpenLITTraceList(value: unknown): UsageTraceList | null {
    if (!isRecord(value) || typeof value.kind !== "string") return null;
    if (value.kind === "unavailable") return { kind: "unavailable" };
    if (value.kind === NOT_APPLICABLE_KIND && (value.reason === "skill-filter" || value.reason === "unsupported-filter")) {
        return { kind: NOT_APPLICABLE_KIND, reason: value.reason };
    }
    if (
        value.kind !== "observed" ||
        typeof value.partial !== "boolean" ||
        !Array.isArray(value.attempts) ||
        value.attempts.length > MAX_USAGE_TRACE_ATTEMPTS
    ) {
        return null;
    }

    const attempts: UsageTraceAttempt[] = [];
    const spanIds = new Set<string>();
    for (const candidate of value.attempts) {
        if (
            !isRecord(candidate) ||
            typeof candidate.spanId !== "string" ||
            !isOpenTelemetrySpanId(candidate.spanId) ||
            spanIds.has(candidate.spanId) ||
            typeof candidate.timestamp !== "string" ||
            !Number.isFinite(Date.parse(candidate.timestamp)) ||
            typeof candidate.durationNs !== "number" ||
            !Number.isSafeInteger(candidate.durationNs) ||
            candidate.durationNs < 0 ||
            typeof candidate.statusCode !== "string" ||
            !TRACE_STATUS_CODES.has(candidate.statusCode as UsageTraceStatus) ||
            !isNullableLabel(candidate.provider) ||
            !isNullableLabel(candidate.model) ||
            !isNullableLabel(candidate.role)
        ) {
            return null;
        }
        spanIds.add(candidate.spanId);
        attempts.push({
            spanId: candidate.spanId,
            timestamp: candidate.timestamp,
            durationNs: candidate.durationNs,
            statusCode: candidate.statusCode as UsageTraceStatus,
            provider: candidate.provider as string | null,
            model: candidate.model as string | null,
            role: candidate.role as string | null
        });
    }
    return { kind: "observed", attempts, partial: value.partial };
}

function isNullableLabel(value: unknown): value is string | null {
    return value === null || (typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value);
}

function parseWidgetResult(candidate: unknown): OpenLITWidgetResult | null {
    if (
        !isRecord(candidate) ||
        typeof candidate.key !== "string" ||
        !USAGE_WIDGET_ID_SET.has(candidate.key) ||
        typeof candidate.querySucceeded !== "boolean" ||
        typeof candidate.observed !== "boolean" ||
        typeof candidate.partial !== "boolean" ||
        !Array.isArray(candidate.rows)
    ) {
        return null;
    }

    const ratio = candidate.ratio === undefined ? undefined : parseRatio(candidate.ratio);
    if (ratio === null && candidate.ratio !== undefined) return null;
    const groupAxes = candidate.groupAxes === undefined ? undefined : parseGroupAxes(candidate.groupAxes);
    // A declared axis list that is not usable is a broken answer, not an
    // absent one: the widget claims a breakdown it cannot deliver.
    if (groupAxes === null) return null;
    return {
        key: candidate.key as UsageWidgetId,
        querySucceeded: candidate.querySucceeded,
        observed: candidate.observed,
        partial: candidate.partial,
        rows: candidate.rows,
        ...(typeof candidate.valuePath === "string" && {
            valuePath: candidate.valuePath
        }),
        ...(ratio && { ratio }),
        ...(typeof candidate.xAxis === "string" && { xAxis: candidate.xAxis }),
        ...(typeof candidate.yAxis === "string" && { yAxis: candidate.yAxis }),
        ...(groupAxes && { groupAxes })
    };
}

/**
Whether a declared grouping axis names a column a row can carry.
*/
function isGroupAxis(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= 64;
}

/**
The grouping axes a breakdown declares, or null when the declared list is
not a usable answer.

An absent list means the breakdown groups on a single axis, which the
widget's own xAxis already names. A present list must name every axis
with a column the rows actually carry, so a consumer never reads a
column that is not there.
*/
function parseGroupAxes(value: unknown): readonly string[] | null {
    if (!Array.isArray(value) || value.length < 2 || value.some((axis) => !isGroupAxis(axis))) return null;
    return value as readonly string[];
}

function parseRatio(value: unknown): OpenLITRatio | null {
    if (!isRecord(value) || typeof value.numerator !== "string" || typeof value.denominator !== "string") {
        return null;
    }
    if (value.multiplier !== undefined && (typeof value.multiplier !== "number" || !Number.isFinite(value.multiplier))) {
        return null;
    }
    return {
        numerator: value.numerator,
        denominator: value.denominator,
        ...(typeof value.multiplier === "number" && {
            multiplier: value.multiplier
        })
    };
}

function parseFilterOptions(value: unknown): OpenLITUsageResponse["filterOptions"] | null {
    if (!isRecord(value)) return null;
    const filterOptions = {} as Record<UsageVariableId, { readonly supported: boolean; readonly values: readonly string[] }>;
    for (const id of USAGE_VARIABLE_IDS) {
        const option = value[id];
        if (
            !isRecord(option) ||
            typeof option.supported !== "boolean" ||
            !Array.isArray(option.values) ||
            option.values.some((entry) => typeof entry !== "string")
        ) {
            return null;
        }
        filterOptions[id] = {
            supported: option.supported,
            values: option.values as string[]
        };
    }
    return filterOptions;
}

function readValuePath(rows: readonly unknown[], path: string): unknown {
    const separator = path.indexOf(".");
    if (separator <= 0) return null;
    const rowIndex = Number(path.slice(0, separator));
    if (!Number.isSafeInteger(rowIndex) || rowIndex < 0) return null;
    const row = rows[rowIndex];
    if (!isRecord(row)) return null;
    return row[path.slice(separator + 1)];
}

function numberValue(value: unknown): number | null {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value !== "string" || value.trim().length === 0) return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
}

function observedMetric(widget: OpenLITWidgetResult | undefined): number | null {
    if (!widget?.observed || !widget.valuePath) return null;
    return numberValue(readValuePath(widget.rows, widget.valuePath));
}

function observedCount(widget: OpenLITWidgetResult | undefined): number | null {
    const count = observedMetric(widget);
    return count !== null && Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function ratioMetric(widget: OpenLITWidgetResult | undefined): number | null {
    if (!widget?.observed || !widget.ratio) return null;
    const numerator = numberValue(readValuePath(widget.rows, widget.ratio.numerator));
    const denominator = numberValue(readValuePath(widget.rows, widget.ratio.denominator));
    if (numerator === null || denominator === null || denominator === 0) return null;
    return (numerator / denominator) * (widget.ratio.multiplier ?? 1);
}

function groupedRows(widget: OpenLITWidgetResult | undefined): readonly { readonly name: string; readonly count: number }[] | null {
    if (!widget?.observed || !widget.xAxis || !widget.yAxis) return null;
    const rows: { readonly name: string; readonly count: number }[] = [];
    for (const candidate of widget.rows) {
        if (!isRecord(candidate)) return null;
        const name = candidate[widget.xAxis];
        const count = numberValue(candidate[widget.yAxis]);
        if (typeof name !== "string" || count === null || count < 0) return null;
        rows.push({ name, count });
    }
    return rows;
}

/**
The per-server MCP calls the source observed.

The breakdown groups on two axes: the server that served the call and the
role the call was admitted under. A row must name a server -- that is the
identity a consumer matches -- while a missing role is reported as an
absence, never as a placeholder: the gateway serves many roles from one
process, so the role is a fact about the call, and a call without one
belongs to no role that can be named.
*/
interface ParsedMcpServerCallRows {
    readonly rows: readonly UsageMcpServerCallCount[];
    readonly partial: boolean;
}

function mcpCallsByServerRows(widget: OpenLITWidgetResult | undefined): ParsedMcpServerCallRows | null {
    if (!widget?.observed || !widget.yAxis) return null;
    const axes = widget.groupAxes;
    if (!axes || axes.length < 2) return null;
    const serverAxis = axes[0];
    const roleAxis = axes[1];
    if (!serverAxis || !roleAxis) return null;
    const rows: UsageMcpServerCallCount[] = [];
    let partial = widget.partial;
    for (const candidate of widget.rows) {
        if (!isRecord(candidate)) {
            partial = true;
            continue;
        }
        const server = candidate[serverAxis];
        const count = numberValue(candidate[widget.yAxis]);
        const role = candidate[roleAxis];
        if (
            count === null ||
            typeof server !== "string" ||
            !Number.isSafeInteger(count) ||
            count < 0 ||
            server.length === 0 ||
            (role !== undefined && role !== null && typeof role !== "string")
        ) {
            partial = true;
            continue;
        }
        if (role === undefined) partial = true;
        rows.push({
            server,
            role: typeof role === "string" && role.length > 0 ? role : null,
            count
        });
    }
    return { rows, partial };
}

interface ParsedMcpToolCallRows {
    readonly rows: readonly UsageMcpToolCallCount[];
    readonly partial: boolean;
}

function mcpToolCallRows(widget: OpenLITWidgetResult | undefined): ParsedMcpToolCallRows | null {
    if (!widget?.observed || !widget.yAxis) return null;
    const axes = widget.groupAxes;
    const serverAxis = axes?.[0];
    const toolAxis = axes?.[1];
    if (!serverAxis || !toolAxis) return null;

    const rows: UsageMcpToolCallCount[] = [];
    let partial = widget.partial;
    for (const candidate of widget.rows) {
        if (!isRecord(candidate)) {
            partial = true;
            continue;
        }
        const server = candidate[serverAxis];
        const tool = candidate[toolAxis];
        const calls = numberValue(candidate[widget.yAxis]);
        if (
            typeof server !== "string" ||
            typeof tool !== "string" ||
            calls === null ||
            server.length === 0 ||
            tool.length === 0 ||
            !Number.isSafeInteger(calls) ||
            calls < 0
        ) {
            // Old spans have no gateway-verified backend tool name. Keep
            // the valid groups and let total reconciliation expose the gap.
            partial = true;
            continue;
        }
        const p95Seconds = numberValue(candidate.p95_seconds);
        const p95DurationMs = p95Seconds === null || p95Seconds < 0 ? null : milliseconds(p95Seconds);
        rows.push({ server, tool, calls, p95DurationMs });
    }
    return { rows, partial };
}

interface ParsedMcpToolErrorRows {
    readonly rows: readonly UsageMcpToolErrorCount[];
    readonly partial: boolean;
}

function mcpToolErrorRows(widget: OpenLITWidgetResult | undefined): ParsedMcpToolErrorRows | null {
    if (!widget?.observed || !widget.yAxis) return null;
    const axes = widget.groupAxes;
    const serverAxis = axes?.[0];
    const toolAxis = axes?.[1];
    if (!serverAxis || !toolAxis) return null;

    const rows: UsageMcpToolErrorCount[] = [];
    let partial = widget.partial;
    for (const candidate of widget.rows) {
        if (!isRecord(candidate)) {
            partial = true;
            continue;
        }
        const server = candidate[serverAxis];
        const tool = candidate[toolAxis];
        const errors = numberValue(candidate[widget.yAxis]);
        if (
            typeof server !== "string" ||
            typeof tool !== "string" ||
            errors === null ||
            server.length === 0 ||
            tool.length === 0 ||
            !Number.isSafeInteger(errors) ||
            errors < 0
        ) {
            partial = true;
            continue;
        }
        rows.push({ server, tool, errors });
    }
    return { rows, partial };
}

function contextCompactionRows(
    widget: OpenLITWidgetResult | undefined,
    total: number | null
): readonly { readonly name: string; readonly count: number }[] | null {
    if (!widget?.querySucceeded) return null;
    if (widget.rows.length === 0) return total === 0 ? [] : null;
    const rows = groupedRows(widget);
    return rows?.every((row) => Number.isSafeInteger(row.count) && row.count >= 0) ? rows : null;
}

function contextCompactionUnsupportedFilters(selection: UsageFilterSelection): readonly UsageCompactionUnsupportedFilter[] {
    const unsupported: UsageCompactionUnsupportedFilter[] = [];
    if ((selection.values.provider?.length ?? 0) > 0) {
        unsupported.push("provider");
    }
    if ((selection.values.skill?.length ?? 0) > 0) {
        unsupported.push("skill");
    }
    return unsupported;
}

/**
The filters a provider hop cannot answer.

A hop records the provider that now serves the agent, the provider it came
from, the agent's role and its workspace. It does not record the requested
model or a skill, so a selection on either of them cannot describe hops.
*/
function providerHopUnsupportedFilters(selection: UsageFilterSelection): readonly UsageProviderHopUnsupportedFilter[] {
    const unsupported: UsageProviderHopUnsupportedFilter[] = [];
    if ((selection.values.provider?.length ?? 0) > 0) unsupported.push("provider");
    if ((selection.values.model?.length ?? 0) > 0) unsupported.push("model");
    if ((selection.values.skill?.length ?? 0) > 0) unsupported.push("skill");
    return unsupported;
}

function gitChangeUnsupportedFilters(selection: UsageFilterSelection): readonly UsageGitChangeUnsupportedFilter[] {
    const unsupported: UsageGitChangeUnsupportedFilter[] = [];
    if ((selection.values.model?.length ?? 0) > 0) unsupported.push("model");
    if ((selection.values.skill?.length ?? 0) > 0) unsupported.push("skill");
    return unsupported;
}

function unavailableGitChanges(
    status: UsageGitChangeMetrics["status"],
    unsupportedFilters: readonly UsageGitChangeUnsupportedFilter[],
    notApplicableReason: UsageGitChangeMetrics["notApplicableReason"] = null
): UsageGitChangeMetrics {
    return {
        status,
        notApplicableReason,
        unsupportedFilters,
        partial: null,
        breakdownsPartial: false,
        commitsOverTime: null,
        commitsOverTimePartial: false,
        commits: null,
        filesChanged: null,
        filesAdded: null,
        filesDeleted: null,
        linesAdded: null,
        linesRemoved: null,
        partialCommits: null,
        commitsByWorkspace: null,
        commitsByProvider: null,
        commitsByAgent: null
    };
}

/**
A counted Git metric.

The Git widgets answer from a metric query, and their `observed` flag
means "the query matched a data point" rather than "the source answered
the question". The two are the same for a widget whose query always
returns a row, and they are not the same for a metric query: a query that
succeeded and matched nothing is a count of zero, not an absence of
evidence. Reading it as absent sends the reader after a capture the
source made and reported as empty -- and it is why a scoped view whose
filter matched no commit rendered every Git panel as unobserved.

A query that did not succeed is the unobserved case, and it is the only
one.
*/
function gitCount(widget: OpenLITWidgetResult | undefined): number | null {
    if (!widget?.querySucceeded) return null;
    if (!widget.observed || widget.rows.length === 0) return 0;
    return observedMetric(widget);
}

function gitCommitTimeSeriesForWidget(
    widget: OpenLITWidgetResult | undefined,
    commits: number
): { readonly rows: readonly UsageTimeBucketCount[] | null; readonly partial: boolean } {
    if (!widget?.querySucceeded) return { rows: null, partial: false };
    if (widget.partial || widget.xAxis !== "bucket" || widget.yAxis !== "count" || widget.rows.length !== USAGE_GIT_COMMIT_TIME_BUCKET_COUNT) {
        return { rows: null, partial: true };
    }

    const rows: UsageTimeBucketCount[] = [];
    let total = 0;
    let previousBucket = "";
    for (const candidate of widget.rows) {
        if (!isRecord(candidate)) return { rows: null, partial: true };
        const bucket = candidate.bucket;
        if (typeof bucket !== "string" || bucket.length > 64) return { rows: null, partial: true };
        const count = numberValue(candidate.count);
        const bucketTime = Date.parse(bucket);
        if (!Number.isFinite(bucketTime)) return { rows: null, partial: true };
        const canonicalBucket = new Date(bucketTime).toISOString();
        if (
            canonicalBucket !== bucket ||
            count === null ||
            !Number.isSafeInteger(count) ||
            count < 0 ||
            bucket <= previousBucket ||
            total > Number.MAX_SAFE_INTEGER - count
        )
            return { rows: null, partial: true };
        total += count;
        previousBucket = bucket;
        rows.push({ bucket, count });
    }
    if (total !== commits) return { rows: null, partial: true };
    return { rows: commits === 0 ? [] : rows, partial: false };
}

/**
Read the partial-commit count without turning a malformed observed value
into zero. Only a successful empty query is evidence that no partial diff
was measured in the selected range.
*/
function observedPartialCommitCount(widget: OpenLITWidgetResult | undefined): number | null {
    if (!widget?.querySucceeded) return null;
    if (!widget.observed && widget.rows.length === 0 && !widget.partial) return 0;
    return observedCount(widget);
}

/**
One bounded breakdown of counts by category.

An empty breakdown is only read as "no rows at all" when the total it
breaks down agrees with it; otherwise the source returned rows it cannot
explain and the breakdown is not observed. A breakdown the source did not
observe is not an empty one either: it is missing.
*/
function breakdownRows(widget: OpenLITWidgetResult | undefined, total: number | null): readonly UsageBreakdownCount[] | null {
    if (!widget?.querySucceeded) return null;
    if (!widget.observed || widget.rows.length === 0) {
        return total === 0 ? [] : null;
    }
    const rows = groupedRows(widget);
    return rows?.every((row) => Number.isSafeInteger(row.count) && row.count >= 0) ? rows : null;
}

/**
The logical-request breakdown by workspace.

This is the one breakdown whose group key can be absent, so it cannot reuse
`groupedRows`: a group key the source renders as an empty or null value is
a request that carried no workspace attribution, not a malformed row, and
rejecting the whole breakdown because of it would throw away every
attributed workspace with it. Such requests belong to no workspace, so they
are reported with a `null` workspace rather than folded into one.

An empty breakdown is only read as "no requests at all" when the logical
request total agrees; otherwise the source returned rows it cannot explain
and the breakdown is not observed.
*/
function workspaceRequestBreakdown(widget: OpenLITWidgetResult | undefined, observedRequests: number | null): UsageWorkspaceRequestBreakdown | null {
    if (!widget?.querySucceeded || !widget.observed || !widget.xAxis || !widget.yAxis) return null;
    if (widget.rows.length === 0) {
        return observedRequests === 0 ? { rows: [], partial: widget.partial } : null;
    }

    const counts = new Map<string | null, number>();
    for (const candidate of widget.rows) {
        if (!isRecord(candidate)) return null;
        const rawName = candidate[widget.xAxis];
        if (rawName !== null && rawName !== undefined && typeof rawName !== "string") {
            return null;
        }
        const name = typeof rawName === "string" ? rawName.trim() : "";
        const count = numberValue(candidate[widget.yAxis]);
        if (count === null || !Number.isSafeInteger(count) || count < 0) return null;
        const workspace = name === "" ? null : name;
        counts.set(workspace, (counts.get(workspace) ?? 0) + count);
    }

    const rows: UsageWorkspaceRequestCount[] = Array.from(counts, ([workspace, count]) => ({ workspace, count }));
    return { rows, partial: widget.partial };
}

function gitChangeMetrics(widgets: ReadonlyMap<UsageWidgetId, OpenLITWidgetResult>, selection: UsageFilterSelection): UsageGitChangeMetrics {
    const unsupportedFilters = gitChangeUnsupportedFilters(selection);
    if (selection.range === "ACTIVE_SESSIONS") {
        return unavailableGitChanges(NOT_APPLICABLE_KIND, unsupportedFilters, "active-sessions");
    }
    if (unsupportedFilters.length > 0) {
        return unavailableGitChanges(NOT_APPLICABLE_KIND, unsupportedFilters, "unsupported-filter");
    }

    const commitsWidget = widgets.get("git-commits");
    const commits = gitCount(commitsWidget);
    const status: UsageGitChangeMetrics["status"] =
        commitsWidget?.querySucceeded === true ? (commits === null ? "not-observed" : "observed") : "unavailable";
    if (status !== "observed") {
        return unavailableGitChanges(status, unsupportedFilters);
    }
    const partialWidget = widgets.get("git-partial-commits");
    const partialCommits = observedPartialCommitCount(partialWidget);
    const commitTimeSeries = gitCommitTimeSeriesForWidget(widgets.get("git-commits-over-time"), commits ?? 0);
    const isLineTotalsComplete = partialCommits === 0;
    const breakdownIds: readonly UsageWidgetId[] = ["git-commits-by-workspace", "git-commits-by-provider", "git-commits-by-agent"];
    const isBreakdownsPartial = breakdownIds.some((id) => widgets.get(id)?.partial === true);

    return {
        status,
        notApplicableReason: null,
        unsupportedFilters,
        partial: partialCommits === null ? null : partialCommits > 0,
        breakdownsPartial: isBreakdownsPartial,
        commits,
        filesChanged: gitCount(widgets.get("git-files-changed")),
        filesAdded: gitCount(widgets.get("git-files-added")),
        filesDeleted: gitCount(widgets.get("git-files-deleted")),
        // numstat cannot report line counts for binary or otherwise unsummarized
        // diffs. A sum of the rows it could read is not the complete range total,
        // and an all-binary range must not become a measured zero.
        linesAdded: isLineTotalsComplete ? gitCount(widgets.get("git-lines-added")) : null,
        linesRemoved: isLineTotalsComplete ? gitCount(widgets.get("git-lines-removed")) : null,
        partialCommits,
        commitsOverTime: commitTimeSeries.rows,
        commitsOverTimePartial: commitTimeSeries.partial,
        commitsByWorkspace: breakdownRows(widgets.get("git-commits-by-workspace"), commits),
        commitsByProvider: breakdownRows(widgets.get("git-commits-by-provider"), commits),
        commitsByAgent: breakdownRows(widgets.get("git-commits-by-agent"), commits)
    };
}

const LAUNCH_STAGES = new Set(["attempted", "admitted", "rejected", "started", "failed_before_start", "succeeded", "failed", "cancelled"]);

const AGENT_LAUNCH_BREAKDOWN_IDS: readonly UsageWidgetId[] = [
    "agent-launches-root-rejections",
    "agent-launches-child-rejections",
    "agent-launches-failed-before-start-by-provider",
    "agent-launches-by-role"
];

function agentLaunchUnsupportedFilters(selection: UsageFilterSelection): readonly UsageAgentLaunchUnsupportedFilter[] {
    return (selection.values.skill?.length ?? 0) > 0 ? ["skill"] : [];
}

function agentLaunchPreSelectionUnsupportedFilters(selection: UsageFilterSelection): readonly UsageAgentLaunchPreSelectionFilter[] {
    const filters: UsageAgentLaunchPreSelectionFilter[] = [];
    if ((selection.values.provider?.length ?? 0) > 0) filters.push("provider");
    if ((selection.values.model?.length ?? 0) > 0) filters.push("model");
    return filters;
}

function emptyAgentLaunchSummary(): UsageAgentLaunchSummary {
    return {
        attempted: null,
        admitted: null,
        rejected: null,
        started: null,
        failedBeforeStart: null,
        resolved: null,
        unresolvedInRange: null,
        launchSuccessRatePercent: null,
        succeeded: null,
        failed: null,
        cancelled: null,
        rejectionReasons: null
    };
}

function unavailableAgentLaunches(
    status: UsageAgentLaunchMetrics["status"],
    unsupportedFilters: readonly UsageAgentLaunchUnsupportedFilter[],
    preSelectionUnsupportedFilters: readonly UsageAgentLaunchPreSelectionFilter[],
    notApplicableReason: UsageAgentLaunchMetrics["notApplicableReason"] = null
): UsageAgentLaunchMetrics {
    return {
        status,
        notApplicableReason,
        unsupportedFilters,
        preSelectionApplicable: status !== NOT_APPLICABLE_KIND && preSelectionUnsupportedFilters.length === 0,
        preSelectionUnsupportedFilters,
        breakdownsPartial: false,
        root: emptyAgentLaunchSummary(),
        child: emptyAgentLaunchSummary(),
        failedBeforeStartByProvider: null,
        attemptsByRole: null
    };
}

function parseStageCounts(widget: OpenLITWidgetResult | undefined): ReadonlyMap<string, number> | null {
    if (!widget?.querySucceeded) return null;
    const counts = new Map<string, number>();
    if (!widget.observed && widget.rows.length === 0) return counts;
    const rows = groupedRows(widget);
    if (!rows) return null;
    for (const row of rows) {
        if (!LAUNCH_STAGES.has(row.name) || !Number.isSafeInteger(row.count) || row.count < 0) {
            return null;
        }
        counts.set(row.name, (counts.get(row.name) ?? 0) + row.count);
    }
    return counts;
}

function buildAgentLaunchSummary(
    stages: ReadonlyMap<string, number>,
    rejectionWidget: OpenLITWidgetResult | undefined,
    isPreSelectionApplicable: boolean
): UsageAgentLaunchSummary {
    const count = (stage: string) => stages.get(stage) ?? 0;
    const admitted = count("admitted");
    const started = count("started");
    const failedBeforeStart = count("failed_before_start");
    const succeeded = count("succeeded");
    const failed = count("failed");
    const cancelled = count("cancelled");
    if (!isPreSelectionApplicable) {
        return {
            attempted: null,
            admitted,
            rejected: null,
            started,
            failedBeforeStart,
            resolved: null,
            unresolvedInRange: null,
            launchSuccessRatePercent: null,
            succeeded,
            failed,
            cancelled,
            rejectionReasons: null
        };
    }
    const attempted = count("attempted");
    const rejected = count("rejected");
    const resolved = started + rejected + failedBeforeStart;
    return {
        attempted,
        admitted,
        rejected,
        started,
        failedBeforeStart,
        resolved,
        unresolvedInRange: attempted >= resolved ? attempted - resolved : null,
        launchSuccessRatePercent: deriveAgentLaunchSuccessRatePercent(started, rejected, failedBeforeStart),
        succeeded,
        failed,
        cancelled,
        rejectionReasons: breakdownRows(rejectionWidget, rejected)
    };
}

function agentLaunchMetrics(widgets: ReadonlyMap<UsageWidgetId, OpenLITWidgetResult>, selection: UsageFilterSelection): UsageAgentLaunchMetrics {
    const unsupportedFilters = agentLaunchUnsupportedFilters(selection);
    const preSelectionUnsupportedFilters = agentLaunchPreSelectionUnsupportedFilters(selection);
    if (selection.range === "ACTIVE_SESSIONS") {
        return unavailableAgentLaunches(NOT_APPLICABLE_KIND, unsupportedFilters, preSelectionUnsupportedFilters, "active-sessions");
    }
    if (unsupportedFilters.length > 0) {
        return unavailableAgentLaunches(NOT_APPLICABLE_KIND, unsupportedFilters, preSelectionUnsupportedFilters, "unsupported-filter");
    }
    const rootWidget = widgets.get("agent-launches-root-stages");
    const childWidget = widgets.get("agent-launches-child-stages");
    if (rootWidget?.querySucceeded !== true || childWidget?.querySucceeded !== true) {
        return unavailableAgentLaunches("unavailable", unsupportedFilters, preSelectionUnsupportedFilters);
    }
    const rootStages = parseStageCounts(rootWidget);
    const childStages = parseStageCounts(childWidget);
    if (!rootStages || !childStages) {
        return unavailableAgentLaunches("not-observed", unsupportedFilters, preSelectionUnsupportedFilters);
    }
    const isPreSelectionApplicable = preSelectionUnsupportedFilters.length === 0;
    const root = buildAgentLaunchSummary(rootStages, widgets.get("agent-launches-root-rejections"), isPreSelectionApplicable);
    const child = buildAgentLaunchSummary(childStages, widgets.get("agent-launches-child-rejections"), isPreSelectionApplicable);
    const failedBeforeStartTotal = (root.failedBeforeStart ?? 0) + (child.failedBeforeStart ?? 0);
    const attemptedTotal = isPreSelectionApplicable && root.attempted !== null && child.attempted !== null ? root.attempted + child.attempted : null;

    return {
        status: "observed",
        notApplicableReason: null,
        unsupportedFilters,
        preSelectionApplicable: isPreSelectionApplicable,
        preSelectionUnsupportedFilters,
        breakdownsPartial: AGENT_LAUNCH_BREAKDOWN_IDS.some((id) => widgets.get(id)?.partial === true),
        root,
        child,
        failedBeforeStartByProvider: breakdownRows(widgets.get("agent-launches-failed-before-start-by-provider"), failedBeforeStartTotal),
        attemptsByRole: isPreSelectionApplicable ? breakdownRows(widgets.get("agent-launches-by-role"), attemptedTotal) : null
    };
}

/**
The provider-hop evidence one Usage snapshot carries.
*/
interface ProviderHopMetrics {
    readonly providerHops: number | null;
    readonly providerHopRatePercent: number | null;
    readonly providerHopsOverTime: readonly UsageTimeBucketCount[] | null;
    readonly providerHopsByRoute: readonly UsageBreakdownCount[] | null;
    readonly providerHopsByProvider: readonly UsageBreakdownCount[] | null;
    readonly providerHopsByRole: readonly UsageBreakdownCount[] | null;
    readonly providerHopsByWorkspace: readonly UsageBreakdownCount[] | null;
    readonly providerHopsByReason: readonly UsageBreakdownCount[] | null;
    readonly providerHopsUnsupportedFilters: readonly UsageProviderHopUnsupportedFilter[];
    readonly providerHopsBreakdownsPartial: boolean;
}

const PROVIDER_HOP_BREAKDOWN_IDS: readonly UsageWidgetId[] = [
    "provider-hops-by-route",
    "provider-hops-by-provider",
    "provider-hops-by-role",
    "provider-hops-by-workspace",
    "provider-hops-by-reason"
];

/**
Read the provider-hop evidence.

A hop is recorded on the logical request that observed it, so the hop count
and its breakdowns answer the same question about the same requests. A
selection on a dimension the hop does not carry leaves the whole evidence
unavailable rather than answering it for every provider, model or skill.

A hop the Runtime does not publish is unavailable for the same reason an
unobserved compaction is: the empty aggregate would say "no hop happened"
where the truth is that no hop was ever recorded.
*/
function providerHopMetrics(
    widgets: ReadonlyMap<UsageWidgetId, OpenLITWidgetResult>,
    selection: UsageFilterSelection,
    logicalRequests: number | null,
    isObserved: boolean
): ProviderHopMetrics {
    const unsupportedFilters = providerHopUnsupportedFilters(selection);
    if (!isObserved || unsupportedFilters.length > 0) {
        return {
            providerHops: null,
            providerHopRatePercent: null,
            providerHopsOverTime: null,
            providerHopsByRoute: null,
            providerHopsByProvider: null,
            providerHopsByRole: null,
            providerHopsByWorkspace: null,
            providerHopsByReason: null,
            providerHopsUnsupportedFilters: unsupportedFilters,
            providerHopsBreakdownsPartial: false
        };
    }
    const providerHops = observedCount(widgets.get("provider-hops"));
    const timeSeries = breakdownRows(widgets.get("provider-hops-over-time"), providerHops);
    return {
        providerHops,
        providerHopRatePercent: deriveProviderHopRatePercent(providerHops, logicalRequests),
        providerHopsOverTime: timeSeries?.map(({ name, count }) => ({ bucket: name, count })) ?? null,
        providerHopsByRoute: breakdownRows(widgets.get("provider-hops-by-route"), providerHops),
        providerHopsByProvider: breakdownRows(widgets.get("provider-hops-by-provider"), providerHops),
        providerHopsByRole: breakdownRows(widgets.get("provider-hops-by-role"), providerHops),
        providerHopsByWorkspace: breakdownRows(widgets.get("provider-hops-by-workspace"), providerHops),
        providerHopsByReason: breakdownRows(widgets.get("provider-hops-by-reason"), providerHops),
        providerHopsUnsupportedFilters: unsupportedFilters,
        providerHopsBreakdownsPartial: PROVIDER_HOP_BREAKDOWN_IDS.some((id) => widgets.get(id)?.partial === true)
    };
}

const CONTEXT_COMPACTION_SIGNAL: ObservationSignalId = "context-compaction";
const PROVIDER_HOP_SIGNAL: ObservationSignalId = "provider-hop";
const SERVED_MODEL_SIGNAL: ObservationSignalId = "served-model";

/**
The widgets whose rows carry the evidence of one signal.

A panel that counts a rare event reads the same aggregate either way: the
count query answers with a zero row whether the event never happened or the
producer never published the signal at all. The Runtime's declaration is
what separates "none happened" from "nobody looked".
*/
const CONTEXT_COMPACTION_ROW_IDS: readonly UsageWidgetId[] = [
    CONTEXT_COMPACTION_TIME_SERIES_WIDGET,
    CONTEXT_COMPACTION_WORKSPACE_WIDGET,
    CONTEXT_COMPACTION_MODEL_WIDGET,
    CONTEXT_COMPACTION_AGENT_WIDGET,
    CONTEXT_COMPACTION_PROVIDER_WIDGET
];

const PROVIDER_HOP_ROW_IDS: readonly UsageWidgetId[] = [PROVIDER_HOP_TIME_SERIES_WIDGET, ...PROVIDER_HOP_BREAKDOWN_IDS];

/**
Whether the window's own evidence contains an event of a signal.
*/
function hasSignalEvidence(count: number | null, rows: readonly unknown[]): boolean {
    if (count !== null && count > 0) return true;
    return rows.length > 0;
}

/**
The rows of the widgets that carry a signal's evidence.
*/
function signalEvidenceRows(widgets: ReadonlyMap<UsageWidgetId, OpenLITWidgetResult>, ids: readonly UsageWidgetId[]): readonly unknown[] {
    return ids.flatMap((id) => widgets.get(id)?.rows ?? []);
}

/**
Whether a signal may be counted from this window's evidence.

Two things make a count observable: the Runtime declares that it publishes
the signal, or the window's own evidence contains an event of it. A signal
that is neither declared nor observed has no count.
*/
function isSignalObserved(signal: ObservationSignalId, inventory: ObservationSignalInventory | null, hasObservedEvidence: boolean): boolean {
    if (hasObservedEvidence) return true;
    return inventory?.signals.some((candidate) => candidate.id === signal && candidate.availability === "published") === true;
}

/**
The reason a signal is not observed.

The Runtime's own reason comes first: it says why the signal cannot be
observed, which is a fact about the deployment. A signal the Runtime did
not declare at all is unknown, and the reason says so rather than guessing.
*/
function unobservedSignalReason(signal: ObservationSignalId, unobserved: ReadonlyMap<ObservationSignalId, string>): string {
    return unobserved.get(signal) ?? "The Runtime did not declare that it publishes this observation signal.";
}

/**
Which of the counted signals this window may report, and which it may not.

The three signals are counted from the same kind of aggregate, so they are
resolved together: each one is observed when the Runtime declares it
published or when the window's own evidence contains an event of it.
*/
function countedSignalAvailability(
    widgets: ReadonlyMap<UsageWidgetId, OpenLITWidgetResult>,
    inventory: ObservationSignalInventory | null
): {
    readonly isCompactionObserved: boolean;
    readonly isHopObserved: boolean;
    readonly isServedModelObserved: boolean;
    readonly unobservedSignals: readonly UsageUnobservedSignal[];
} {
    const unobserved = unobservedObservationSignals(inventory);
    const compactionCount = observedCount(widgets.get(CONTEXT_COMPACTION_WIDGET));
    const compactionRows = signalEvidenceRows(widgets, CONTEXT_COMPACTION_ROW_IDS);
    const isCompactionObserved = isSignalObserved(CONTEXT_COMPACTION_SIGNAL, inventory, hasSignalEvidence(compactionCount, compactionRows));
    const hopCount = observedCount(widgets.get(PROVIDER_HOP_WIDGET));
    const hopRows = signalEvidenceRows(widgets, PROVIDER_HOP_ROW_IDS);
    const isHopObserved = isSignalObserved(PROVIDER_HOP_SIGNAL, inventory, hasSignalEvidence(hopCount, hopRows));
    const servedModelRows = signalEvidenceRows(widgets, [ATTEMPTS_BY_MODEL_WIDGET]);
    const isServedModelObserved = isSignalObserved(SERVED_MODEL_SIGNAL, inventory, hasSignalEvidence(null, servedModelRows));
    const unobservedSignals: UsageUnobservedSignal[] = [];
    if (!isCompactionObserved) {
        unobservedSignals.push({ signal: CONTEXT_COMPACTION_SIGNAL, reason: unobservedSignalReason(CONTEXT_COMPACTION_SIGNAL, unobserved) });
    }
    if (!isHopObserved) {
        unobservedSignals.push({ signal: PROVIDER_HOP_SIGNAL, reason: unobservedSignalReason(PROVIDER_HOP_SIGNAL, unobserved) });
    }
    if (!isServedModelObserved) {
        unobservedSignals.push({ signal: SERVED_MODEL_SIGNAL, reason: unobservedSignalReason(SERVED_MODEL_SIGNAL, unobserved) });
    }
    return { isCompactionObserved, isHopObserved, isServedModelObserved, unobservedSignals };
}

/**
The compaction evidence one Usage snapshot carries.

A compaction panel answers only when the selection leaves the signal
answerable and the signal itself was observed: a filter the signal does not
carry rules it out, and a signal nobody recorded cannot be counted.
*/
function compactionMetrics(
    widgets: ReadonlyMap<UsageWidgetId, OpenLITWidgetResult>,
    selection: UsageFilterSelection,
    isObserved: boolean
): Pick<
    UsageMetricsData,
    | "contextCompactions"
    | "contextCompactionRatePercent"
    | "contextCompactionsOverTime"
    | "contextCompactionsByWorkspace"
    | "contextCompactionsByModel"
    | "contextCompactionsByAgent"
    | "contextCompactionsByProvider"
    | "contextCompactionsUnsupportedFilters"
    | "contextCompactionsBreakdownsPartial"
> {
    const unsupportedFilters = contextCompactionUnsupportedFilters(selection);
    const logicalRequests = observedCount(widgets.get("logical-requests"));
    const compactions = observedCount(widgets.get(CONTEXT_COMPACTION_WIDGET));
    const isReported = unsupportedFilters.length === 0 && isObserved;
    const timeSeries = contextCompactionRows(widgets.get(CONTEXT_COMPACTION_TIME_SERIES_WIDGET), compactions);
    const isBreakdownsPartial = [
        CONTEXT_COMPACTION_WORKSPACE_WIDGET,
        CONTEXT_COMPACTION_MODEL_WIDGET,
        CONTEXT_COMPACTION_AGENT_WIDGET,
        CONTEXT_COMPACTION_PROVIDER_WIDGET
    ].some((id) => {
        const widget = widgets.get(id);
        return widget?.querySucceeded === true && widget.partial;
    });
    return {
        contextCompactions: isReported ? compactions : null,
        contextCompactionRatePercent: isReported ? deriveContextCompactionRatePercent(compactions, logicalRequests) : null,
        contextCompactionsOverTime: isReported
            ? (timeSeries?.map(({ name, count }) => ({
                  bucket: name,
                  count
              })) ?? null)
            : null,
        contextCompactionsByWorkspace: isReported ? contextCompactionRows(widgets.get(CONTEXT_COMPACTION_WORKSPACE_WIDGET), compactions) : null,
        contextCompactionsByModel: isReported ? contextCompactionRows(widgets.get(CONTEXT_COMPACTION_MODEL_WIDGET), compactions) : null,
        contextCompactionsByAgent: isReported ? contextCompactionRows(widgets.get(CONTEXT_COMPACTION_AGENT_WIDGET), compactions) : null,
        contextCompactionsByProvider: isReported ? contextCompactionRows(widgets.get(CONTEXT_COMPACTION_PROVIDER_WIDGET), compactions) : null,
        contextCompactionsUnsupportedFilters: unsupportedFilters,
        contextCompactionsBreakdownsPartial: isReported && isBreakdownsPartial
    };
}

function toUsageSnapshot(
    response: OpenLITUsageResponse,
    selection: UsageFilterSelection,
    inventory: ObservationSignalInventory | null
): UsageSnapshot {
    const widgets = new Map(response.widgets.map((widget) => [widget.key, widget]));
    const attempts = groupedRows(widgets.get("attempts-by-provider"));
    const attemptsByModel = groupedRows(widgets.get("attempts-by-model"));
    const attemptErrors = groupedRows(widgets.get("attempt-errors-by-provider"));
    const requests = groupedRows(widgets.get("requests-by-agent"));
    const requestsByModel = groupedRows(widgets.get("requests-by-model"));
    const mcpCalls = observedCount(widgets.get("mcp-calls"));
    const mcpErrors = observedCount(widgets.get("mcp-errors"));
    const mcpServerWidget = widgets.get(MCP_BY_SERVER_WIDGET);
    const parsedMcpServerRows = mcpCallsByServerRows(mcpServerWidget);
    const mcpServerCallTotal = parsedMcpServerRows?.rows.reduce((total, row) => total + row.count, 0) ?? null;
    const mcpCallsByServerPartial =
        !mcpServerWidget?.observed ||
        parsedMcpServerRows === null ||
        parsedMcpServerRows.partial ||
        mcpCalls === null ||
        mcpServerCallTotal === null ||
        !Number.isSafeInteger(mcpServerCallTotal) ||
        mcpServerCallTotal !== mcpCalls;
    const mcpToolCallsWidget = widgets.get(MCP_TOOL_CALLS_BY_SERVER_AND_TOOL_WIDGET);
    const parsedMcpToolCallRows = mcpToolCallRows(mcpToolCallsWidget);
    const mcpToolErrorsWidget = widgets.get(MCP_TOOL_ERRORS_BY_SERVER_AND_TOOL_WIDGET);
    const parsedMcpToolErrorRows = mcpToolErrorRows(mcpToolErrorsWidget);
    const mcpToolCallsByServerAndToolPartial =
        !mcpToolCallsWidget?.observed ||
        parsedMcpToolCallRows === null ||
        parsedMcpToolCallRows.partial ||
        mcpCalls === null ||
        parsedMcpToolCallRows.rows.reduce((total, row) => total + row.calls, 0) !== mcpCalls;
    const mcpToolErrorsByServerAndToolPartial =
        !mcpToolErrorsWidget?.observed ||
        parsedMcpToolErrorRows === null ||
        parsedMcpToolErrorRows.partial ||
        mcpErrors === null ||
        parsedMcpToolErrorRows.rows.reduce((total, row) => total + row.errors, 0) !== mcpErrors;
    const skillEvents = groupedRows(widgets.get("skill-events-by-event"));
    const logicalRequests = observedCount(widgets.get("logical-requests"));
    const { isCompactionObserved, isHopObserved, isServedModelObserved, unobservedSignals } = countedSignalAvailability(widgets, inventory);
    const compactions = compactionMetrics(widgets, selection, isCompactionObserved);
    const hops = providerHopMetrics(widgets, selection, logicalRequests, isHopObserved);
    const metrics: UsageMetricsData = {
        logicalRequests,
        unobservedSignals,
        totalInputTokens: observedMetric(widgets.get("input-tokens")),
        totalOutputTokens: observedMetric(widgets.get("output-tokens")),
        cacheReadRate: ratioMetric(widgets.get("cache-rate")),
        p95LatencyMs: milliseconds(observedMetric(widgets.get("p95-latency"))),
        p95ProviderQueueMs: milliseconds(observedMetric(widgets.get("p95-provider-queue"))),
        p95ProviderSiteMs: milliseconds(observedMetric(widgets.get("p95-provider-site"))),
        estimatedCostUsd: observedMetric(widgets.get("estimated-cost")),
        physicalAttempts: attempts === null ? null : attempts.reduce((total, row) => total + row.count, 0),
        mcpCalls,
        p95McpDurationMs: milliseconds(observedMetric(widgets.get("mcp-duration"))),
        mcpErrors,
        mcpCallsByServer: parsedMcpServerRows?.rows ?? null,
        mcpCallsByServerPartial,
        mcpToolCallsByServerAndTool: parsedMcpToolCallRows?.rows ?? null,
        mcpToolCallsByServerAndToolPartial,
        mcpToolErrorsByServerAndTool: parsedMcpToolErrorRows?.rows ?? null,
        mcpToolErrorsByServerAndToolPartial,
        failedAttempts: attemptErrors === null ? null : attemptErrors.reduce((total, row) => total + row.count, 0),
        attemptErrorsByProvider: attemptErrors === null ? null : attemptErrors.map(({ name, count }) => ({ provider: name, count })),
        ...compactions,
        providerHops: hops.providerHops,
        providerHopRatePercent: hops.providerHopRatePercent,
        providerHopsOverTime: hops.providerHopsOverTime,
        providerHopsByRoute: hops.providerHopsByRoute,
        providerHopsByProvider: hops.providerHopsByProvider,
        providerHopsByRole: hops.providerHopsByRole,
        providerHopsByWorkspace: hops.providerHopsByWorkspace,
        providerHopsByReason: hops.providerHopsByReason,
        providerHopsUnsupportedFilters: hops.providerHopsUnsupportedFilters,
        providerHopsBreakdownsPartial: hops.providerHopsBreakdownsPartial,
        gitChanges: gitChangeMetrics(widgets, selection),
        skillEventsByEvent: skillEvents === null ? null : skillEvents.map(({ name, count }) => ({ event: name, count })),
        requestsByRole: requests === null ? null : requests.map(({ name, count }) => ({ role: name, count })),
        requestsByModel: requestsByModel === null ? null : requestsByModel.map(({ name, count }) => ({ model: name, count })),
        requestsByWorkspace: workspaceRequestBreakdown(widgets.get("requests-by-workspace"), logicalRequests),
        agentLaunches: agentLaunchMetrics(widgets, selection),
        attemptsByProvider: attempts === null ? null : attempts.map(({ name, count }) => ({ provider: name, count })),
        attemptsByModel: isServedModelObserved && attemptsByModel !== null ? attemptsByModel.map(({ name, count }) => ({ model: name, count })) : null
    };
    const filterOptions: UsageFilterOptions = {
        workspace: observedFilterOptions(response, "workspace"),
        provider: observedFilterOptions(response, "provider"),
        model: observedFilterOptions(response, "model"),
        agent: observedFilterOptions(response, "agent"),
        skill: observedFilterOptions(response, "skill")
    };
    return { metrics, filterOptions, traceList: response.traceList };
}

function observedFilterOptions(response: OpenLITUsageResponse, id: UsageVariableId): readonly string[] | null {
    const option = response.filterOptions[id];
    return option.supported ? option.values : null;
}

function milliseconds(value: number | null): number | null {
    if (value === null) return null;
    const durationMs = value * 1000;
    return Number.isFinite(durationMs) ? durationMs : null;
}
