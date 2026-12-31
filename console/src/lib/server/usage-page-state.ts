/**
Usage URL filter parsing and range conversion helpers.
*/

import {
    type ChatgptConversationReference,
    isToolFailureCategory,
    parseChatgptConversationReference,
    safeAutoDevelopmentSessionId,
    type ToolFailureCategory,
    USAGE_VARIABLE_IDS,
    type UsageCustomRange,
    type UsageFilterSelection,
    type UsageHistoricalTimeRange,
    type UsageSessionSpanSortDirection,
    type UsageTimeRange,
    type UsageVariableId
} from "@simulatorlife/autodev-core";

import { firstQueryValue, type RawQueryValue, USAGE_HOOK_WINDOW_DAYS, USAGE_SPAN_PAGE_SIZES } from "../routes.ts";

const VALID_RANGES = new Set<UsageTimeRange>(["24H", "7D", "1M", "3M", "CUSTOM", "ACTIVE_SESSIONS"]);

/**
The range the fleet-wide Usage views open on when the URL names none.
*/
const FLEET_DEFAULT_RANGE = "24H" satisfies UsageTimeRange;

/**
The range a session, goal or task view opens on when the URL names none.

An operator looking at one session, goal or task wants all of its usage, not
its last day. The exact-ID endpoints still take a bounded range, so the default
is the widest historical preset: 90 days, which spans the whole telemetry
retention (about 30 days). Choosing a narrower range stays available.
*/
const SCOPED_DEFAULT_RANGE = "3M" satisfies UsageTimeRange;

/**
The URL parameters that scope the Usage page to one session, goal or task.
*/
const USAGE_ID_SCOPE_PARAMETERS = ["sessionId", "goalId", "taskId"] as const;

export type UsageSearchParameters = Readonly<Record<string, RawQueryValue>>;

function isIdScoped(searchParameters: UsageSearchParameters): boolean {
    return USAGE_ID_SCOPE_PARAMETERS.some((name) => (firstQueryValue(searchParameters[name]) ?? "").trim().length > 0);
}

function usageSelectionFromSearchParameters(searchParameters: UsageSearchParameters, now = new Date()): UsageFilterSelection {
    const rawRange = firstQueryValue(searchParameters.range) ?? "";
    const defaultRange = isIdScoped(searchParameters) ? SCOPED_DEFAULT_RANGE : FLEET_DEFAULT_RANGE;
    const range: UsageTimeRange = VALID_RANGES.has(rawRange as UsageTimeRange) ? (rawRange as UsageTimeRange) : defaultRange;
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
bounds.

Preset ranges (`24H`, `7D`, `1M`, `3M`) anchor on `now` rather than reusing the
hidden default `customRange`. Custom date-only bounds expand `startDate` to
UTC start-of-day and `endDate` to UTC end-of-day so events on the end date are
included.
*/
export function usageSelectionWindow(
    selection: { readonly range: "CUSTOM"; readonly customRange: UsageCustomRange } | { readonly range: Exclude<UsageTimeRange, "CUSTOM"> },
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
const SMALL_PAGE_LIMITS = [50, 100] as const;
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
        spanLimit: oneOf(firstQueryValue(searchParameters.spanLimit) ?? "", USAGE_SPAN_PAGE_SIZES, 50),
        spanSort: rawSpanSort === "asc" ? "asc" : "desc",
        eventsOffset: offsetValue(firstQueryValue(searchParameters.eventsOffset) ?? ""),
        eventsLimit: oneOf(firstQueryValue(searchParameters.eventsLimit) ?? "", SMALL_PAGE_LIMITS, 50),
        itemsOffset: offsetValue(firstQueryValue(searchParameters.itemsOffset) ?? ""),
        itemsLimit: oneOf(firstQueryValue(searchParameters.itemsLimit) ?? "", SMALL_PAGE_LIMITS, 50),
        changesOffset: offsetValue(firstQueryValue(searchParameters.changesOffset) ?? ""),
        threadId,
        failureCategory: isToolFailureCategory(rawFailureCategory) ? rawFailureCategory : undefined,
        hooksSinceDays: oneOf(firstQueryValue(searchParameters.hooksSinceDays) ?? "", USAGE_HOOK_WINDOW_DAYS, 7)
    };
}
