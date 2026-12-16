import {
    compareStrings,
    type ControlApiRuntimeResponse,
    exactGoalId,
    isOpenTelemetrySpanId,
    safeAutoDevelopmentSessionId,
    USAGE_API_SCHEMA,
    USAGE_OPERATION_RANGES,
    USAGE_OPERATION_SCOPES,
    type UsageFilterSelection,
    type UsageOperationFailure,
    type UsageOperationResponse,
    usageOperationResponseSchema,
    type UsageSessionQuerySelection,
    type UsageSnapshot
} from "@simulatorlife/autodev-core";
import { OpenLITUsageClient, type OpenLITUsageResult } from "@simulatorlife/autodev-data/usage";
import { z } from "incur";

import { readControlApiRuntimeStatus } from "../control-api/runtime-status.ts";
import { readRuntimeSecret } from "../shared/runtime-secrets.ts";
import { registerAutoDevelopmentOperationPolicy } from "./policy-metadata.ts";

const DEFAULT_OPENLIT_USAGE_BASE_URL = "http://127.0.0.1:3000";
const DEFAULT_USAGE_TELEMETRY_TTL_MS = 300_000;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u;
const SCOPE_SNAPSHOT = "snapshot";
const SCOPE_DASHBOARD_READ = "dashboard-read";
const SCOPE_DASHBOARD_REFRESH = "dashboard-refresh";
const SCOPE_ACTIVE_SESSIONS_REFRESH = "active-sessions-refresh";
const SCOPE_WORKSPACE_REQUESTS = "workspace-requests";
const SCOPE_PROVIDER_USAGE = "provider-usage";
const SCOPE_TOOL_USAGE = "tool-usage";
const SCOPE_SESSION_SPANS = "session-spans";
const SCOPE_GOAL_USAGE = "goal-usage";
const SCOPE_TRACE_DETAIL = "trace-detail";
const RESULT_KIND_NOT_CONFIGURED = "not-configured";
const RESULT_KIND_UNAVAILABLE = "unavailable";
const USAGE_FILTER_IDS = ["workspace", "provider", "model", "agent", "skill"] as const;
const READ_ONLY_MCP_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
} as const;

/**
Reads the Runtime's live projection: router lifecycle, concurrency and observation signals.
*/
export type UsageRuntimeStatusSource = (now: number) => ControlApiRuntimeResponse;
type UsageLoadResult = OpenLITUsageResult | { readonly kind: typeof RESULT_KIND_NOT_CONFIGURED };
type UsageTelemetrySnapshot = {
    readonly result: UsageLoadResult;
    readonly observedAt: string;
};
type CachedUsageTelemetry = {
    readonly result: Extract<UsageLoadResult, { readonly kind: "ok" }>;
    readonly observedAt: string;
    readonly expiresAt: number;
};

const usageFilterValuesSchema = z
    .array(z.string())
    .default([])
    .transform((entries) => [...new Set(entries.map((value) => value.trim()).filter(Boolean))].slice(0, 32).map((value) => value.slice(0, 256)));
const usageDateInputSchema = z.string().max(64).optional();
// eslint-disable-next-line unicorn/prefer-await -- Zod catch is a schema fallback, not a Promise method.
const usageOperationRangeSchema = z.enum(USAGE_OPERATION_RANGES).catch("24H").default("24H");
const usageSessionIdSchema = z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u)
    .refine((value) => safeAutoDevelopmentSessionId(value) === value);
const usageGoalIdSchema = z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu)
    .refine((value) => exactGoalId(value) === value);
const usageSpanIdSchema = z
    .string()
    .regex(/^(?!0{16}$)[0-9a-f]{16}$/iu)
    .refine(isOpenTelemetrySpanId);
const usageSessionLimitSchema = z.coerce.number().int().min(1).max(200).default(50);
const usageSessionOffsetSchema = z.coerce.number().int().min(0).max(100_000).default(0);
const usageSessionSortDirectionSchema = z.enum(["desc", "asc"]).default("desc");
const usageWaitForResultSchema = z.union([z.boolean(), z.stringbool({ truthy: ["true"], falsy: ["false"] })]).default(true);

const DASHBOARD_READ_SCOPES: ReadonlySet<string> = new Set([SCOPE_SNAPSHOT, SCOPE_DASHBOARD_READ, SCOPE_DASHBOARD_REFRESH]);
const DIRECT_TELEMETRY_SCOPES: ReadonlySet<string> = new Set([SCOPE_SESSION_SPANS, SCOPE_GOAL_USAGE, SCOPE_TRACE_DETAIL]);

interface UsageRefineFlags {
    readonly hasFilters: boolean;
    readonly hasCustomDate: boolean;
    readonly hasNonDefaultPagination: boolean;
    readonly hasSessionIdentity: boolean;
    readonly hasGoalIdentity: boolean;
    readonly hasSpanIdentity: boolean;
}

function hasInvalidCustomDates(startDate: string | undefined, endDate: string | undefined): boolean {
    return [startDate, endDate].some((value) => value !== undefined && value.trim() !== "" && !DATE_ONLY_PATTERN.test(value.trim()));
}

function refineHistoricalIdScopedRead(
    options: {
        readonly range: string;
        readonly startDate?: string | undefined;
        readonly endDate?: string | undefined;
        readonly waitForResult: boolean;
    },
    flags: UsageRefineFlags,
    context: z.RefinementCtx,
    spec: {
        readonly hasRequiredId: boolean;
        readonly idPath: "sessionId" | "goalId";
        readonly idMessage: string;
        readonly hasForbiddenOption: boolean;
        readonly scopeMessage: string;
        readonly customDateMessage: string;
    }
): void {
    if (!spec.hasRequiredId) {
        context.addIssue({ code: "custom", path: [spec.idPath], message: spec.idMessage });
    }
    if (
        spec.hasForbiddenOption ||
        flags.hasFilters ||
        options.range === "ACTIVE_SESSIONS" ||
        (flags.hasCustomDate && options.range !== "CUSTOM") ||
        options.waitForResult === false
    ) {
        context.addIssue({ code: "custom", path: ["scope"], message: spec.scopeMessage });
    }
    if (options.range === "CUSTOM" && hasInvalidCustomDates(options.startDate, options.endDate)) {
        context.addIssue({ code: "custom", path: ["startDate"], message: spec.customDateMessage });
    }
}

function refineSessionSpansScope(
    options: {
        readonly range: string;
        readonly startDate?: string | undefined;
        readonly endDate?: string | undefined;
        readonly waitForResult: boolean;
    },
    flags: UsageRefineFlags,
    context: z.RefinementCtx
): void {
    refineHistoricalIdScopedRead(options, flags, context, {
        hasRequiredId: flags.hasSessionIdentity,
        idPath: "sessionId",
        idMessage: "Session spans require a valid session id.",
        hasForbiddenOption: flags.hasGoalIdentity || flags.hasSpanIdentity,
        scopeMessage: "Session spans accept only a session id, historical range, and page options.",
        customDateMessage: "A custom session range must use YYYY-MM-DD dates."
    });
}

function refineGoalUsageScope(
    options: {
        readonly range: string;
        readonly startDate?: string | undefined;
        readonly endDate?: string | undefined;
        readonly waitForResult: boolean;
    },
    flags: UsageRefineFlags,
    context: z.RefinementCtx
): void {
    refineHistoricalIdScopedRead(options, flags, context, {
        hasRequiredId: flags.hasGoalIdentity,
        idPath: "goalId",
        idMessage: "Goal usage requires a valid goal id.",
        hasForbiddenOption: flags.hasSpanIdentity || flags.hasNonDefaultPagination,
        scopeMessage: "Goal usage accepts a goal id, optional session binding, and historical range.",
        customDateMessage: "A custom goal range must use YYYY-MM-DD dates."
    });
}

function refineTraceOrGeneralScope(
    options: { readonly scope: string; readonly range: string; readonly waitForResult: boolean },
    flags: UsageRefineFlags,
    context: z.RefinementCtx
): void {
    if (options.scope === SCOPE_TRACE_DETAIL) {
        if (!flags.hasSpanIdentity) {
            context.addIssue({ code: "custom", path: ["spanId"], message: "Trace detail requires a valid selected span id." });
        }
        if (
            flags.hasSessionIdentity ||
            flags.hasGoalIdentity ||
            flags.hasFilters ||
            flags.hasCustomDate ||
            flags.hasNonDefaultPagination ||
            options.range !== "24H" ||
            options.waitForResult === false
        ) {
            context.addIssue({ code: "custom", path: ["scope"], message: "Trace detail accepts only a selected span id." });
        }
        return;
    }
    if (flags.hasSessionIdentity || flags.hasGoalIdentity || flags.hasSpanIdentity || flags.hasNonDefaultPagination) {
        context.addIssue({
            code: "custom",
            path: ["scope"],
            message: "Session, goal, span, and page options are valid only for their corresponding Usage scope."
        });
    }
}

function refineProviderOrToolScope(
    options: {
        readonly scope: string;
        readonly provider: readonly string[];
        readonly startDate?: string | undefined;
        readonly endDate?: string | undefined;
    },
    context: z.RefinementCtx
): void {
    if (options.scope === SCOPE_PROVIDER_USAGE) {
        const provider = options.provider[0];
        if (provider === undefined || options.provider.length !== 1 || provider.length > 128 || !PROVIDER_ID_PATTERN.test(provider)) {
            context.addIssue({
                code: "custom",
                path: ["provider"],
                message: "A provider scope must name exactly one valid provider id."
            });
        }
        return;
    }
    if (options.scope !== SCOPE_TOOL_USAGE) return;
    for (const [name, value] of [
        ["startDate", options.startDate],
        ["endDate", options.endDate]
    ] as const) {
        if (value !== undefined && value !== "" && !DATE_ONLY_PATTERN.test(value)) {
            context.addIssue({
                code: "custom",
                path: [name],
                message: "A tool Usage window must use YYYY-MM-DD dates."
            });
        }
    }
}

export const usageOperationOptionsSchema = registerAutoDevelopmentOperationPolicy(
    z
        .strictObject({
            scope: z.enum(USAGE_OPERATION_SCOPES).describe("The Usage view or scoped read to return."),
            range: usageOperationRangeSchema.describe("Historical window for the Usage read; missing or invalid values default to 24H."),
            workspace: usageFilterValuesSchema.describe("Workspace filter values; repeat the option to select several."),
            provider: usageFilterValuesSchema.describe("Provider filter values; repeat the option to select several."),
            model: usageFilterValuesSchema.describe("Model filter values; repeat the option to select several."),
            agent: usageFilterValuesSchema.describe("Agent filter values; repeat the option to select several."),
            skill: usageFilterValuesSchema.describe("Skill filter values; repeat the option to select several."),
            startDate: usageDateInputSchema.describe("Inclusive custom-range start date in YYYY-MM-DD form."),
            endDate: usageDateInputSchema.describe("Inclusive custom-range end date in YYYY-MM-DD form."),
            waitForResult: usageWaitForResultSchema.describe(
                "Wait for a cache miss to finish; set false to read the current snapshot without waiting."
            ),
            sessionId: usageSessionIdSchema.optional().describe("Exact AutoDev session identity for session spans or goal binding."),
            goalId: usageGoalIdSchema.optional().describe("Exact goal UUID for goal usage."),
            spanId: usageSpanIdSchema.optional().describe("Selected OpenTelemetry span id for trace detail."),
            limit: usageSessionLimitSchema.describe("Maximum session spans to return; defaults to 50 and cannot exceed 200."),
            offset: usageSessionOffsetSchema.describe("Session span offset; defaults to 0 and cannot exceed 100000."),
            sortDirection: usageSessionSortDirectionSchema.describe("Session span order; defaults to descending.")
        })
        .superRefine((options, context) => {
            if (options.range === "ACTIVE_SESSIONS" && DASHBOARD_READ_SCOPES.has(options.scope)) {
                context.addIssue({
                    code: "custom",
                    path: ["range"],
                    message: "The ACTIVE_SESSIONS range is only valid for the active-session view."
                });
            }
            const flags: UsageRefineFlags = {
                hasFilters: [options.workspace, options.provider, options.model, options.agent, options.skill].some((values) => values.length > 0),
                hasCustomDate: [options.startDate, options.endDate].some((value) => value !== undefined && value.trim() !== ""),
                hasNonDefaultPagination: options.limit !== 50 || options.offset !== 0 || options.sortDirection !== "desc",
                hasSessionIdentity: options.sessionId !== undefined,
                hasGoalIdentity: options.goalId !== undefined,
                hasSpanIdentity: options.spanId !== undefined
            };
            if (options.scope === SCOPE_SESSION_SPANS) refineSessionSpansScope(options, flags, context);
            else if (options.scope === SCOPE_GOAL_USAGE) refineGoalUsageScope(options, flags, context);
            else refineTraceOrGeneralScope(options, flags, context);
            refineProviderOrToolScope(options, context);
        }),
    { readOnly: true }
);

type UsageOperationOptions = z.infer<typeof usageOperationOptionsSchema>;

export const USAGE_TELEMETRY_TTL_MS = DEFAULT_USAGE_TELEMETRY_TTL_MS;

function usageTelemetryCacheKey(selection: UsageFilterSelection): string {
    const values: Record<string, readonly string[]> = {};
    for (const axis of Object.keys(selection.values).sort(compareStrings)) {
        const axisValues = selection.values[axis as keyof typeof selection.values];
        if (axisValues === undefined) continue;
        values[axis] = [...axisValues].sort(compareStrings);
    }
    return JSON.stringify({
        range: selection.range,
        values,
        ...(selection.customRange !== undefined && { customRange: selection.customRange })
    });
}

function ignorePromiseRejection(): undefined {
    return undefined;
}

function finishSharedLoad(inFlight: Map<string, InFlightUsageTelemetryRead>, shared: InFlightUsageTelemetryRead): void {
    shared.settled = true;
    if (inFlight.get(shared.key) === shared) inFlight.delete(shared.key);
}

export class UsageTelemetryReader {
    private readonly cache = new Map<string, CachedUsageTelemetry>();
    private readonly inFlight = new Map<string, InFlightUsageTelemetryRead>();
    private readonly load: (selection: UsageFilterSelection, signal: AbortSignal) => Promise<UsageLoadResult>;
    private readonly now: () => number;
    private readonly ttlMs: number;

    constructor(
        load: (selection: UsageFilterSelection, signal: AbortSignal) => Promise<UsageLoadResult>,
        now: () => number = Date.now,
        ttlMs = DEFAULT_USAGE_TELEMETRY_TTL_MS
    ) {
        this.load = load;
        this.now = now;
        this.ttlMs = ttlMs;
    }

    private async prefetch(selection: UsageFilterSelection): Promise<void> {
        try {
            await this.read(selection);
        } catch {
            ignorePromiseRejection();
        }
    }

    private async executeSharedLoad(shared: InFlightUsageTelemetryRead, selection: UsageFilterSelection): Promise<UsageTelemetrySnapshot> {
        await Promise.resolve();
        try {
            const result = await this.load(selection, shared.controller.signal);
            const completedAt = this.now();
            const observedAt = new Date(completedAt).toISOString();
            if (result.kind === "ok") {
                this.cache.set(shared.key, { result, observedAt, expiresAt: completedAt + this.ttlMs });
            }
            return { result, observedAt };
        } finally {
            finishSharedLoad(this.inFlight, shared);
        }
    }

    private waitFor(shared: InFlightUsageTelemetryRead, signal?: AbortSignal): Promise<UsageTelemetrySnapshot> {
        shared.waiters += 1;
        return new Promise((resolve, reject) => {
            let isComplete = false;
            const finish = (callback: () => void): void => {
                if (isComplete) return;
                isComplete = true;
                signal?.removeEventListener("abort", onAbort);
                shared.waiters -= 1;
                if (shared.waiters === 0 && !shared.settled) {
                    if (this.inFlight.get(shared.key) === shared) this.inFlight.delete(shared.key);
                    shared.controller.abort();
                }
                callback();
            };
            const onAbort = (): void => finish(() => reject(abortError(signal)));
            if (signal !== undefined) {
                if (signal.aborted) {
                    onAbort();
                    return;
                }
                signal.addEventListener("abort", onAbort, { once: true });
            }
            void (async () => {
                try {
                    const snapshot = await shared.promise;
                    finish(() => resolve(snapshot));
                } catch (error: unknown) {
                    finish(() => reject(error));
                }
            })();
        });
    }

    read(selection: UsageFilterSelection, isForceRefresh = false, signal?: AbortSignal): Promise<UsageTelemetrySnapshot> {
        if (signal?.aborted) return Promise.reject(abortError(signal));
        const key = usageTelemetryCacheKey(selection);
        if (!isForceRefresh) {
            const cached = this.cache.get(key);
            if (cached !== undefined) {
                if (cached.expiresAt > this.now()) {
                    return Promise.resolve({ result: cached.result, observedAt: cached.observedAt });
                }
                this.cache.delete(key);
            }
        }

        let shared = this.inFlight.get(key);
        if (shared === undefined) {
            const controller = new AbortController();
            const nextShared: InFlightUsageTelemetryRead = {
                key,
                controller,
                promise: Promise.resolve({ result: { kind: RESULT_KIND_NOT_CONFIGURED }, observedAt: "" }),
                waiters: 0,
                settled: false
            };
            nextShared.promise = this.executeSharedLoad(nextShared, selection);
            this.inFlight.set(key, nextShared);
            shared = nextShared;
        }
        return this.waitFor(shared, signal);
    }

    peek(selection: UsageFilterSelection): { readonly data: UsageSnapshot; readonly observedAt: string } | null {
        const cached = this.cache.get(usageTelemetryCacheKey(selection));
        if (cached !== undefined && cached.expiresAt > this.now()) {
            return { data: cached.result.data, observedAt: cached.observedAt };
        }
        void this.prefetch(selection);
        return null;
    }

    clear(): void {
        this.cache.clear();
        for (const shared of this.inFlight.values()) shared.controller.abort();
        this.inFlight.clear();
    }
}

type InFlightUsageTelemetryRead = {
    readonly key: string;
    readonly controller: AbortController;
    promise: Promise<UsageTelemetrySnapshot>;
    waiters: number;
    settled: boolean;
};

function abortError(signal?: AbortSignal): unknown {
    return signal?.reason ?? new DOMException("The Usage read was cancelled.", "AbortError");
}

function calendarDate(now: Date, daysBefore: number): string {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysBefore));
    return date.toISOString().slice(0, 10);
}

function filterValues(options: UsageOperationOptions): UsageFilterSelection["values"] {
    const values: Partial<Record<(typeof USAGE_FILTER_IDS)[number], readonly string[]>> = {};
    for (const id of USAGE_FILTER_IDS) {
        const entries = options[id];
        if (entries.length > 0) values[id] = entries;
    }
    return values;
}

function selectionForScope(options: UsageOperationOptions, now: Date): UsageFilterSelection {
    if (options.scope === SCOPE_PROVIDER_USAGE) {
        const provider = options.provider[0];
        return { range: "7D", values: { provider: provider === undefined ? [] : [provider] } };
    }
    if (options.scope === SCOPE_TOOL_USAGE) {
        return {
            range: "24H",
            values: {},
            customRange: { startDate: options.startDate ?? "", endDate: options.endDate ?? "" }
        };
    }
    const values = filterValues(options);
    const customRange = {
        startDate: options.startDate?.trim() || calendarDate(now, 14),
        endDate: options.endDate?.trim() || calendarDate(now, 0)
    };
    if (options.range === "ACTIVE_SESSIONS") return { range: options.range, values };
    if (options.range === "CUSTOM") return { range: options.range, values, customRange };
    return { range: options.range, values, customRange };
}

function sessionQuerySelectionForScope(options: UsageOperationOptions, now: Date): UsageSessionQuerySelection {
    if (options.range === "CUSTOM") {
        return {
            range: "CUSTOM",
            customRange: {
                startDate: options.startDate?.trim() || calendarDate(now, 14),
                endDate: options.endDate?.trim() || calendarDate(now, 0)
            }
        };
    }
    if (options.range === "ACTIVE_SESSIONS") return { range: "24H" };
    return { range: options.range };
}

function usageFailure(result: Exclude<UsageLoadResult, { readonly kind: "ok" }>): UsageOperationFailure {
    switch (result.kind) {
        case RESULT_KIND_NOT_CONFIGURED: {
            return {
                failureTitle: "Usage telemetry credential is not configured",
                failureCode: "autodev_usage_credentials_disabled",
                failureMessage:
                    "Set AUTODEV_OPENLIT_USAGE_TOKEN in the Runtime environment or provide it through the Runtime secret file to read telemetry.",
                failureHint: "The Usage token stays server-side and is never part of operation inputs, outputs, or logs.",
                httpStatus: null
            };
        }
        case "unreachable": {
            return {
                failureTitle: "Usage telemetry service could not be reached",
                failureCode: "autodev_openlit_usage_unreachable",
                failureMessage: "The Runtime could not connect to the configured OpenLIT Usage endpoint.",
                failureHint:
                    "Check that OpenLIT is running and AUTODEV_OPENLIT_USAGE_URL points to its HTTP service. No sample telemetry is substituted.",
                httpStatus: null
            };
        }
        case "invalid-response": {
            return {
                failureTitle: "Usage telemetry response was invalid",
                failureCode: "autodev_openlit_usage_invalid_response",
                failureMessage: "OpenLIT returned data that does not match the validated AutoDev Usage response schema.",
                failureHint:
                    "Confirm OpenLIT serves the required AutoDev Usage v6 contract. After an upgrade, rebuild and restart the managed Runtime; metric panels stay hidden until validation succeeds.",
                httpStatus: null
            };
        }
        case "unauthorized": {
            return {
                failureTitle: "Usage telemetry service rejected the server credential",
                failureCode: "autodev_openlit_usage_unauthorized",
                failureMessage: `The Usage endpoint returned HTTP ${result.status}.`,
                failureHint: "Verify the dedicated server-side Usage credential; it is never sent to the browser.",
                httpStatus: result.status
            };
        }
        case "http-error": {
            return {
                failureTitle: "Usage query failed",
                failureCode: `autodev_openlit_usage_http_${result.status}`,
                failureMessage: `The Usage endpoint returned HTTP ${result.status}.`,
                failureHint: "Check the OpenLIT Usage endpoint status and keep telemetry unavailable until the read succeeds.",
                httpStatus: result.status
            };
        }
        default: {
            return {
                failureTitle: "Usage query failed",
                failureCode: "autodev_openlit_usage_unknown_failure",
                failureMessage: "The Usage read failed for a reason the Runtime does not recognise.",
                failureHint: "Check that the Runtime and the OpenLIT Usage service run the documented contract, then retry the read.",
                httpStatus: null
            };
        }
    }
}

const usageReadersByEnvironment = new WeakMap<NodeJS.ProcessEnv, WeakMap<() => number, UsageTelemetryReader>>();

function createUsageTelemetryReader(
    environment: NodeJS.ProcessEnv,
    now: () => number,
    readRuntimeStatus: UsageRuntimeStatusSource
): UsageTelemetryReader {
    return new UsageTelemetryReader(
        (selection, signal): Promise<UsageLoadResult> =>
            Promise.try(() => {
                const serviceToken = readRuntimeSecret("AUTODEV_OPENLIT_USAGE_TOKEN", environment)?.trim();
                if (!serviceToken) return Promise.resolve<UsageLoadResult>({ kind: RESULT_KIND_NOT_CONFIGURED });
                const baseUrl = environment.AUTODEV_OPENLIT_USAGE_URL?.trim() || DEFAULT_OPENLIT_USAGE_BASE_URL;
                const runtimeSignals = readRuntimeStatus(now()).telemetry ?? null;
                return new OpenLITUsageClient({ baseUrl, serviceToken }).query(selection, {
                    signal,
                    observationSignals: runtimeSignals
                });
            }),
        now
    );
}

function usageTelemetryReaderFor(environment: NodeJS.ProcessEnv, now: () => number): UsageTelemetryReader {
    let readersByClock = usageReadersByEnvironment.get(environment);
    if (readersByClock === undefined) {
        readersByClock = new WeakMap();
        usageReadersByEnvironment.set(environment, readersByClock);
    }
    let reader = readersByClock.get(now);
    if (reader === undefined) {
        reader = createUsageTelemetryReader(environment, now, readControlApiRuntimeStatus);
        readersByClock.set(now, reader);
    }
    return reader;
}

function openLITUsageClientFor(environment: NodeJS.ProcessEnv): OpenLITUsageClient | null {
    const serviceToken = readRuntimeSecret("AUTODEV_OPENLIT_USAGE_TOKEN", environment)?.trim();
    if (!serviceToken) return null;
    const baseUrl = environment.AUTODEV_OPENLIT_USAGE_URL?.trim() || DEFAULT_OPENLIT_USAGE_BASE_URL;
    return new OpenLITUsageClient({ baseUrl, serviceToken });
}

function throwIfUsageReadAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw abortError(signal);
}

async function sessionSpansOperationResponse(
    options: UsageOperationOptions,
    client: OpenLITUsageClient | null,
    now: Date,
    signal?: AbortSignal
): Promise<UsageOperationResponse> {
    const sessionId = options.sessionId;
    if (sessionId === undefined) throw new TypeError("Validated session-spans input is missing its session id.");
    let result: Awaited<ReturnType<OpenLITUsageClient["querySession"]>> | { readonly kind: typeof RESULT_KIND_NOT_CONFIGURED };
    if (client === null) {
        result = { kind: RESULT_KIND_NOT_CONFIGURED };
    } else {
        result = await client.querySession(
            sessionId,
            sessionQuerySelectionForScope(options, now),
            { limit: options.limit, offset: options.offset, sortDirection: options.sortDirection },
            { signal }
        );
        throwIfUsageReadAborted(signal);
    }
    return {
        schema: USAGE_API_SCHEMA,
        scope: SCOPE_SESSION_SPANS,
        sessionId,
        result: result.kind === "ok" ? { ...result, data: { ...result.data, sortDirection: options.sortDirection } } : result
    };
}

async function goalUsageOperationResponse(
    options: UsageOperationOptions,
    client: OpenLITUsageClient | null,
    now: Date,
    signal?: AbortSignal
): Promise<UsageOperationResponse> {
    const goalId = options.goalId;
    if (goalId === undefined) throw new TypeError("Validated goal-usage input is missing its goal id.");
    const sessionId = options.sessionId;
    let result: Awaited<ReturnType<OpenLITUsageClient["queryGoal"]>> | { readonly kind: typeof RESULT_KIND_NOT_CONFIGURED };
    if (client === null) {
        result = { kind: RESULT_KIND_NOT_CONFIGURED };
    } else {
        result = await client.queryGoal({ goalId, ...(sessionId !== undefined && { sessionId }) }, sessionQuerySelectionForScope(options, now), {
            signal
        });
        throwIfUsageReadAborted(signal);
    }
    return {
        schema: USAGE_API_SCHEMA,
        scope: SCOPE_GOAL_USAGE,
        goalId,
        ...(sessionId !== undefined && { sessionId }),
        result
    };
}

async function traceDetailOperationResponse(
    options: UsageOperationOptions,
    client: OpenLITUsageClient | null,
    signal?: AbortSignal
): Promise<UsageOperationResponse> {
    const spanId = options.spanId;
    if (spanId === undefined) throw new TypeError("Validated trace-detail input is missing its span id.");
    let result: Awaited<ReturnType<OpenLITUsageClient["queryTrace"]>> | { readonly kind: typeof RESULT_KIND_NOT_CONFIGURED };
    if (client === null) {
        result = { kind: RESULT_KIND_NOT_CONFIGURED };
    } else {
        result = await client.queryTrace(spanId, { signal });
        throwIfUsageReadAborted(signal);
    }
    return { schema: USAGE_API_SCHEMA, scope: SCOPE_TRACE_DETAIL, spanId, result };
}

function workspaceRequestsOperationResponse(result: UsageLoadResult): UsageOperationResponse {
    if (result.kind !== "ok") return { schema: USAGE_API_SCHEMA, scope: SCOPE_WORKSPACE_REQUESTS, source: { kind: RESULT_KIND_UNAVAILABLE } };
    const breakdown = result.data.metrics.requestsByWorkspace;
    return {
        schema: USAGE_API_SCHEMA,
        scope: SCOPE_WORKSPACE_REQUESTS,
        source:
            breakdown === null ? { kind: "not-observed" } : { kind: "observed", breakdown: { rows: [...breakdown.rows], partial: breakdown.partial } }
    };
}

function providerUsageOperationResponse(provider: string, result: UsageLoadResult): UsageOperationResponse {
    if (result.kind === RESULT_KIND_NOT_CONFIGURED) {
        return { schema: USAGE_API_SCHEMA, scope: SCOPE_PROVIDER_USAGE, provider, source: { kind: RESULT_KIND_NOT_CONFIGURED } };
    }
    if (result.kind !== "ok") {
        return { schema: USAGE_API_SCHEMA, scope: SCOPE_PROVIDER_USAGE, provider, source: { kind: RESULT_KIND_UNAVAILABLE } };
    }
    return {
        schema: USAGE_API_SCHEMA,
        scope: SCOPE_PROVIDER_USAGE,
        provider,
        source: {
            kind: "available",
            attemptsByProvider: result.data.metrics.attemptsByProvider === null ? null : [...result.data.metrics.attemptsByProvider],
            attemptErrorsByProvider: result.data.metrics.attemptErrorsByProvider === null ? null : [...result.data.metrics.attemptErrorsByProvider]
        }
    };
}

function toolUsageOperationResponse(result: UsageLoadResult): UsageOperationResponse {
    if (result.kind === RESULT_KIND_NOT_CONFIGURED) {
        return { schema: USAGE_API_SCHEMA, scope: SCOPE_TOOL_USAGE, source: { kind: RESULT_KIND_NOT_CONFIGURED } };
    }
    if (result.kind !== "ok") return { schema: USAGE_API_SCHEMA, scope: SCOPE_TOOL_USAGE, source: { kind: RESULT_KIND_UNAVAILABLE } };
    const metrics = result.data.metrics;
    return {
        schema: USAGE_API_SCHEMA,
        scope: SCOPE_TOOL_USAGE,
        source: {
            kind: "available",
            callsByServerAndTool: metrics.mcpToolCallsByServerAndTool === null ? null : [...metrics.mcpToolCallsByServerAndTool],
            callsPartial: metrics.mcpToolCallsByServerAndToolPartial,
            errorsByServerAndTool: metrics.mcpToolErrorsByServerAndTool === null ? null : [...metrics.mcpToolErrorsByServerAndTool],
            errorsPartial: metrics.mcpToolErrorsByServerAndToolPartial
        }
    };
}

function operationResponse(options: UsageOperationOptions, snapshot: UsageTelemetrySnapshot): UsageOperationResponse {
    const { result, observedAt } = snapshot;
    switch (options.scope) {
        case SCOPE_SNAPSHOT: {
            return result.kind === "ok"
                ? { schema: USAGE_API_SCHEMA, scope: SCOPE_SNAPSHOT, status: "ok", observedAt, data: result.data }
                : { schema: USAGE_API_SCHEMA, scope: SCOPE_SNAPSHOT, status: "error", observedAt, ...usageFailure(result) };
        }
        case SCOPE_DASHBOARD_READ:
        case SCOPE_DASHBOARD_REFRESH: {
            return result.kind === "ok"
                ? { schema: USAGE_API_SCHEMA, scope: options.scope, status: "ok", observedAt }
                : { schema: USAGE_API_SCHEMA, scope: options.scope, status: "error", observedAt, ...usageFailure(result) };
        }
        case SCOPE_WORKSPACE_REQUESTS: {
            return workspaceRequestsOperationResponse(result);
        }
        case SCOPE_PROVIDER_USAGE: {
            return providerUsageOperationResponse(options.provider[0] ?? "", result);
        }
        case SCOPE_TOOL_USAGE: {
            return toolUsageOperationResponse(result);
        }
        default: {
            throw new TypeError("The active-session refresh does not read historical Usage telemetry.");
        }
    }
}

function activeSessionsRefreshResponse(now: number, readRuntimeStatus: UsageRuntimeStatusSource): UsageOperationResponse {
    const observedAt = new Date(now).toISOString();
    try {
        readRuntimeStatus(now);
        return { schema: USAGE_API_SCHEMA, scope: SCOPE_ACTIVE_SESSIONS_REFRESH, status: "ok", observedAt };
    } catch {
        return {
            schema: USAGE_API_SCHEMA,
            scope: SCOPE_ACTIVE_SESSIONS_REFRESH,
            status: "error",
            observedAt,
            failureTitle: "Live session state could not be read",
            failureCode: "autodev_control_api_runtime_unavailable",
            failureMessage: "The AutoDev Runtime could not read its live session state.",
            failureHint: null,
            httpStatus: null
        };
    }
}

export type UsageOperationDefinition = {
    readonly description: string;
    readonly options: typeof usageOperationOptionsSchema;
    readonly output: typeof usageOperationResponseSchema;
    readonly mcp: {
        readonly title: string;
        readonly annotations: typeof READ_ONLY_MCP_ANNOTATIONS;
    };
    readonly run: (context: {
        readonly options: UsageOperationOptions;
        readonly request?: Request | undefined;
        readonly mcp?: { readonly signal?: AbortSignal | undefined } | undefined;
    }) => Promise<UsageOperationResponse>;
};

export function createUsageOperationDefinition(
    options: {
        readonly environment?: NodeJS.ProcessEnv;
        readonly now?: () => number;
        readonly reader?: UsageTelemetryReader;
        /**
        The live projection this Runtime reports; defaults to the in-process router's.
        */
        readonly readRuntimeStatus?: UsageRuntimeStatusSource;
    } = {}
): UsageOperationDefinition {
    const environment = options.environment ?? process.env;
    const now = options.now ?? Date.now;
    const readRuntimeStatus = options.readRuntimeStatus ?? readControlApiRuntimeStatus;
    const reader =
        options.reader ??
        (options.readRuntimeStatus === undefined
            ? usageTelemetryReaderFor(environment, now)
            : createUsageTelemetryReader(environment, now, options.readRuntimeStatus));

    return {
        description: "Read the canonical AutoDev Usage telemetry snapshot or one scoped Usage view.",
        options: usageOperationOptionsSchema,
        output: usageOperationResponseSchema,
        mcp: {
            title: "Get AutoDev Usage",
            annotations: READ_ONLY_MCP_ANNOTATIONS
        },
        run: async ({ options: input, request, mcp }) => {
            if (input.scope === SCOPE_ACTIVE_SESSIONS_REFRESH) return activeSessionsRefreshResponse(now(), readRuntimeStatus);
            const signal = request?.signal ?? mcp?.signal;
            if (DIRECT_TELEMETRY_SCOPES.has(input.scope)) {
                throwIfUsageReadAborted(signal);
                const client = openLITUsageClientFor(environment);
                const operationNow = new Date(now());
                if (input.scope === SCOPE_SESSION_SPANS) return sessionSpansOperationResponse(input, client, operationNow, signal);
                if (input.scope === SCOPE_GOAL_USAGE) return goalUsageOperationResponse(input, client, operationNow, signal);
                return traceDetailOperationResponse(input, client, signal);
            }
            const selection = selectionForScope(input, new Date(now()));
            if (input.scope === SCOPE_SNAPSHOT && !input.waitForResult) {
                const cached = reader.peek(selection);
                return cached === null
                    ? { schema: USAGE_API_SCHEMA, scope: SCOPE_SNAPSHOT, status: "pending", observedAt: new Date(now()).toISOString() }
                    : { schema: USAGE_API_SCHEMA, scope: SCOPE_SNAPSHOT, status: "ok", observedAt: cached.observedAt, data: cached.data };
            }
            const snapshot = await reader.read(selection, input.scope === SCOPE_DASHBOARD_REFRESH, signal);
            return operationResponse(input, snapshot);
        }
    };
}
