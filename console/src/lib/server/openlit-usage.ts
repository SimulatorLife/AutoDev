/**
Server-only OpenLIT Usage adapter configuration and URL filter parsing.
*/

import path from "node:path";

import {
    type ChatgptConversationReference,
    isToolFailureCategory,
    type ObservationSignalInventory,
    parseChatgptConversationReference,
    safeAutoDevelopmentSessionId,
    type ToolFailureCategory,
    USAGE_VARIABLE_IDS,
    type UsageCustomRange,
    type UsageFilterSelection,
    type UsageHistoricalTimeRange,
    type UsageSessionQuerySelection,
    type UsageSessionSpanPagination,
    type UsageSessionSpanSortDirection,
    type UsageTimeRange,
    type UsageVariableId
} from "@simulatorlife/autodev-core";
import {
    type OpenLITGoalUsageResult,
    type OpenLITSessionResult,
    type OpenLITTraceResult,
    OpenLITUsageClient,
    type OpenLITUsageResult
} from "@simulatorlife/autodev-data/usage";

import { firstQueryValue, type RawQueryValue } from "../routes.ts";
import { readSecretFromFile } from "./secret-file.ts";

const DEFAULT_OPENLIT_USAGE_BASE_URL = "http://127.0.0.1:3000";
const NOT_CONFIGURED_KIND = "not-configured";
const TRAILING_SLASHES = /\/+$/u;
const VALID_RANGES = new Set<UsageTimeRange>(["24H", "7D", "1M", "3M", "CUSTOM", "ACTIVE_SESSIONS"]);

export interface OpenLITUsageConfig {
    readonly baseUrl: string;
    readonly serviceToken: string;
}

export type OpenLITUsageEnvironment = Readonly<Record<string, string | undefined>>;

export type ConsoleUsageResult = OpenLITUsageResult | { readonly kind: "not-configured" };

export type ConsoleTraceResult = OpenLITTraceResult | { readonly kind: "not-configured" };

export type ConsoleSessionUsageResult = OpenLITSessionResult | { readonly kind: "not-configured" };

export type ConsoleGoalMcpUsageResult = OpenLITGoalUsageResult | { readonly kind: "not-configured" };

export interface UsageEndpointFailureDescription {
    readonly title: string;
    readonly code: string;
    readonly message: string;
    readonly hint: string;
    readonly httpStatus: number | null;
}

/**
Single authoritative mapping from an OpenLIT Usage read failure into the
Console's operator-facing code, message, and remediation hint.
*/
export function describeUsageEndpointFailure(result: Exclude<ConsoleUsageResult, { readonly kind: "ok" }>): UsageEndpointFailureDescription {
    switch (result.kind) {
        case NOT_CONFIGURED_KIND: {
            return {
                title: "Usage telemetry credential is not configured",
                code: "autodev_usage_credentials_disabled",
                message: "Set AUTODEV_OPENLIT_USAGE_TOKEN in the Next.js server environment to read telemetry.",
                hint: "The Usage token is server-only and is never sent to the browser.",
                httpStatus: null
            };
        }
        case "unreachable": {
            return {
                title: "Usage telemetry service could not be reached",
                code: "autodev_openlit_usage_unreachable",
                message: "The Console could not connect to the configured OpenLIT Usage endpoint.",
                hint: "Check that OpenLIT is running and AUTODEV_OPENLIT_USAGE_URL points to its HTTP service. No sample telemetry is substituted.",
                httpStatus: null
            };
        }
        case "invalid-response": {
            return {
                title: "Usage telemetry response was invalid",
                code: "autodev_openlit_usage_invalid_response",
                message: "OpenLIT returned data that does not match the validated AutoDev Usage response schema.",
                hint: "Confirm OpenLIT serves the required AutoDev Usage v6 contract. After an upgrade, rebuild and restart the managed Console; metric panels stay hidden until validation succeeds.",
                httpStatus: null
            };
        }
        case "unauthorized": {
            return {
                title: "Usage telemetry service rejected the server credential",
                code: "autodev_openlit_usage_unauthorized",
                message: `The Usage endpoint returned HTTP ${result.status}.`,
                hint: "Verify the dedicated server-side Usage credential; it is never sent to the browser.",
                httpStatus: result.status
            };
        }
        case "http-error": {
            return {
                title: "Usage query failed",
                code: `autodev_openlit_usage_http_${result.status}`,
                message: `The Usage endpoint returned HTTP ${result.status}.`,
                hint: "Check the OpenLIT Usage endpoint status and keep telemetry unavailable until the read succeeds.",
                httpStatus: result.status
            };
        }
        default: {
            // The cases above cover every failure kind the Usage contract
            // defines. A kind outside it is a contract mismatch, and the
            // operator is told that rather than shown an empty failure.
            return {
                title: "Usage query failed",
                code: "autodev_openlit_usage_unknown_failure",
                message: "The Usage read failed for a reason the Console does not recognise.",
                hint: "Check that the Console and the OpenLIT Usage service run the documented contract, then retry the read.",
                httpStatus: null
            };
        }
    }
}

export function readOpenLITUsageConfig(environment: OpenLITUsageEnvironment = process.env): OpenLITUsageConfig | null {
    let serviceToken = environment.AUTODEV_OPENLIT_USAGE_TOKEN?.trim() ?? "";
    if (!serviceToken) {
        const home = environment.HOME?.trim();
        const codexHome = environment.CODEX_HOME?.trim() || (home ? path.join(home, ".codex") : null);
        if (codexHome) {
            const secretFile = environment.AUTODEV_OPENLIT_SECRET_FILE?.trim() || path.join(codexHome, "openlit-secrets.env");
            serviceToken = readSecretFromFile(secretFile, "AUTODEV_OPENLIT_USAGE_TOKEN") ?? "";
        }
    }
    if (!serviceToken) return null;
    const baseUrl = environment.AUTODEV_OPENLIT_USAGE_URL?.trim() || DEFAULT_OPENLIT_USAGE_BASE_URL;
    return { baseUrl: baseUrl.replace(TRAILING_SLASHES, ""), serviceToken };
}

export function loadOpenLITUsage(
    selection: UsageFilterSelection,
    environment: OpenLITUsageEnvironment = process.env,
    observationSignals: ObservationSignalInventory | null | Promise<ObservationSignalInventory | null> = null
): Promise<ConsoleUsageResult> {
    const config = readOpenLITUsageConfig(environment);
    if (!config) return Promise.resolve({ kind: NOT_CONFIGURED_KIND });
    return new OpenLITUsageClient(config).query(selection, { observationSignals });
}

export function loadOpenLITSessionUsage(
    sessionId: unknown,
    selection: UsageSessionQuerySelection,
    pagination: UsageSessionSpanPagination | undefined,
    environment: OpenLITUsageEnvironment = process.env
): Promise<ConsoleSessionUsageResult> {
    const config = readOpenLITUsageConfig(environment);
    if (!config) return Promise.resolve({ kind: NOT_CONFIGURED_KIND });
    return new OpenLITUsageClient(config).querySession(sessionId, selection, pagination);
}

export function loadOpenLITGoalUsage(
    query: { readonly goalId: unknown; readonly sessionId?: unknown },
    selection: UsageSessionQuerySelection,
    environment: OpenLITUsageEnvironment = process.env
): Promise<ConsoleGoalMcpUsageResult> {
    const config = readOpenLITUsageConfig(environment);
    if (!config) return Promise.resolve({ kind: NOT_CONFIGURED_KIND });
    return new OpenLITUsageClient(config).queryGoal(query, selection);
}

export function loadOpenLITTrace(spanId: string, environment: OpenLITUsageEnvironment = process.env): Promise<ConsoleTraceResult> {
    const config = readOpenLITUsageConfig(environment);
    if (!config) return Promise.resolve({ kind: NOT_CONFIGURED_KIND });
    return new OpenLITUsageClient(config).queryTrace(spanId);
}

export type UsageSearchParameters = Readonly<Record<string, RawQueryValue>>;

export function usageSelectionFromSearchParameters(searchParameters: UsageSearchParameters, now = new Date()): UsageFilterSelection {
    const rawRange = firstQueryValue(searchParameters.range) ?? "";
    const range: UsageTimeRange = VALID_RANGES.has(rawRange as UsageTimeRange) ? (rawRange as UsageTimeRange) : "24H";
    const values: Partial<Record<UsageVariableId, readonly string[]>> = {};
    for (const id of USAGE_VARIABLE_IDS) {
        const raw = searchParameters[id];
        const entries = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
        const normalized = [...new Set(entries.map((value) => value.trim()).filter(Boolean))].slice(0, 32).map((value) => value.slice(0, 256));
        if (normalized.length > 0) values[id] = normalized;
    }
    const customRange: UsageCustomRange = {
        startDate: firstQueryValue(searchParameters.startDate) || calendarDate(now, 14),
        endDate: firstQueryValue(searchParameters.endDate) || calendarDate(now, 0)
    };
    if (range === "CUSTOM") return { range, values, customRange };
    // The live-session scope carries no bounds. Defaulting `customRange` onto it
    // would put a 14-day window on a selection that has no window at all, and the
    // two date inputs would then silently describe something that does not apply.
    if (range === "ACTIVE_SESSIONS") return { range, values };
    const presetRange = range as Exclude<UsageHistoricalTimeRange, "CUSTOM">;
    return { range: presetRange, values, customRange };
}

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const PRESET_WINDOW_MS: Readonly<Record<Exclude<UsageHistoricalTimeRange, "CUSTOM">, number>> = {
    "24H": 24 * 60 * 60 * 1000,
    "7D": 7 * 24 * 60 * 60 * 1000,
    "1M": 30 * 24 * 60 * 60 * 1000,
    "3M": 90 * 24 * 60 * 60 * 1000
};

/**
Resolve a historical Usage selection into inclusive ISO-8601 `since`/`until`
bounds for file-change and commit attribution reads.

Preset ranges (`24H`, `7D`, `1M`, `3M`) anchor on `now` rather than reusing the
hidden default `customRange`. Custom date-only bounds expand `startDate` to
UTC start-of-day and `endDate` to UTC end-of-day so events on the end date are
included.
*/
export function changeAttributionWindowForSelection(
    selection: UsageFilterSelection,
    now = new Date()
): { readonly since?: string | undefined; readonly until?: string | undefined } {
    if (selection.range === "ACTIVE_SESSIONS") return {};
    if (selection.range === "CUSTOM") {
        const startRaw = selection.customRange.startDate.trim();
        const endRaw = selection.customRange.endDate.trim();
        const sinceNormalized = DATE_ONLY_PATTERN.test(startRaw) ? `${startRaw}T00:00:00.000Z` : startRaw;
        const untilNormalized = DATE_ONLY_PATTERN.test(endRaw) ? `${endRaw}T23:59:59.999Z` : endRaw;
        const sinceMs = Date.parse(sinceNormalized);
        const untilMs = Date.parse(untilNormalized);
        const since = Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : undefined;
        const until = Number.isFinite(untilMs) ? new Date(untilMs).toISOString() : undefined;
        if (since !== undefined && until !== undefined && sinceMs > untilMs) {
            return { since: until, until: since };
        }
        return {
            ...(since !== undefined && { since }),
            ...(until !== undefined && { until })
        };
    }
    const windowMs = PRESET_WINDOW_MS[selection.range];
    return {
        since: new Date(now.getTime() - windowMs).toISOString(),
        until: now.toISOString()
    };
}

function calendarDate(now: Date, daysBefore: number): string {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysBefore));
    return date.toISOString().slice(0, 10);
}

/**
The unscoped Usage views: the fleet aggregate and the two fleet diagnostics.
*/
type UsageFleetView = "overview" | "sessions" | "hooks";

/**
The session-scoped Usage tabs.
*/
type UsageSessionTab = "overview" | "changes" | "threads" | "failures" | "requests" | "spans";

/**
Everything the Usage page reads out of its own URL.
*/
export interface UsageViewState {
    readonly selection: UsageFilterSelection;
    /**
  The session id exactly as the operator typed it, before validation.
  */
    readonly rawSessionId: string;
    /**
  The typed text read as a ChatGPT conversation UUID or canonical URL, or null
  when it is an ordinary session id. Lookup text only: it is never an identity.
  */
    readonly chatgptReference: ChatgptConversationReference | null;
    /**
  The validated session id, or null when the typed one is not usable.
  */
    readonly sessionId: string | null;
    readonly view: UsageFleetView;
    readonly tab: UsageSessionTab;
    readonly spanOffset: number;
    readonly spanLimit: 50 | 100 | 200;
    readonly spanSort: UsageSessionSpanSortDirection;
    readonly eventsOffset: number;
    readonly eventsLimit: 50 | 100;
    readonly itemsOffset: number;
    readonly itemsLimit: 50 | 100;
    readonly changesOffset: number;
    readonly threadId: string | undefined;
    readonly failureCategory: ToolFailureCategory | undefined;
    readonly hooksSinceDays: 1 | 7 | 30;
}

const FLEET_VIEWS = new Set<UsageFleetView>(["overview", "sessions", "hooks"]);
const SESSION_TABS = new Set<UsageSessionTab>(["overview", "changes", "threads", "failures", "requests", "spans"]);
const SPAN_LIMITS = [50, 100, 200] as const;
const SMALL_PAGE_LIMITS = [50, 100] as const;
const HOOK_WINDOWS = [1, 7, 30] as const;
const WHOLE_NUMBER_PATTERN = /^\d+$/u;

function oneOf<T extends number>(value: string, allowed: readonly T[], fallback: T): T {
    const parsed = Number(value);
    return (allowed as readonly number[]).includes(parsed) ? (parsed as T) : fallback;
}

function offsetValue(value: string): number {
    if (!WHOLE_NUMBER_PATTERN.test(value)) return 0;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

/**
Read the Usage page's view state out of its URL.

A session id is a *view scope*, not a Usage filter: it is validated with the
shared session-identity rule, it never becomes an OpenTelemetry metric
dimension, and it is carried separately from the filter selection so the
fleet-wide query can be skipped entirely when it is present.
*/
export function usageViewStateFromSearchParameters(searchParameters: UsageSearchParameters, now = new Date()): UsageViewState {
    const selection = usageSelectionFromSearchParameters(searchParameters, now);
    const rawSessionId = (firstQueryValue(searchParameters.sessionId) ?? "").trim();
    const validatedThreadId = (firstQueryValue(searchParameters.threadId) ?? "").trim();
    const threadId = safeAutoDevelopmentSessionId(validatedThreadId) ?? undefined;
    const rawFailureCategory = (firstQueryValue(searchParameters.failureCategory) ?? "").trim();
    const rawView = firstQueryValue(searchParameters.view) ?? "";
    const rawTab = firstQueryValue(searchParameters.tab) ?? "";
    const rawSpanSort = firstQueryValue(searchParameters.spanSort) ?? "";
    return {
        selection,
        rawSessionId,
        chatgptReference: parseChatgptConversationReference(rawSessionId),
        sessionId: safeAutoDevelopmentSessionId(rawSessionId),
        view: FLEET_VIEWS.has(rawView as UsageFleetView) ? (rawView as UsageFleetView) : "overview",
        tab: SESSION_TABS.has(rawTab as UsageSessionTab) ? (rawTab as UsageSessionTab) : "overview",
        spanOffset: offsetValue(firstQueryValue(searchParameters.spanOffset) ?? ""),
        spanLimit: oneOf(firstQueryValue(searchParameters.spanLimit) ?? "", SPAN_LIMITS, 50),
        spanSort: rawSpanSort === "asc" ? "asc" : "desc",
        eventsOffset: offsetValue(firstQueryValue(searchParameters.eventsOffset) ?? ""),
        eventsLimit: oneOf(firstQueryValue(searchParameters.eventsLimit) ?? "", SMALL_PAGE_LIMITS, 50),
        itemsOffset: offsetValue(firstQueryValue(searchParameters.itemsOffset) ?? ""),
        itemsLimit: oneOf(firstQueryValue(searchParameters.itemsLimit) ?? "", SMALL_PAGE_LIMITS, 50),
        changesOffset: offsetValue(firstQueryValue(searchParameters.changesOffset) ?? ""),
        threadId,
        failureCategory: isToolFailureCategory(rawFailureCategory) ? rawFailureCategory : undefined,
        hooksSinceDays: oneOf(firstQueryValue(searchParameters.hooksSinceDays) ?? "", HOOK_WINDOWS, 7)
    };
}
