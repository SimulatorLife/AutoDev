import { Cli, z } from "incur";
import { type UsageFilterSelection, type UsageSnapshot, USAGE_API_SCHEMA, compareStrings, usageSnapshotSchema } from "@simulatorlife/autodev-core";
import { OpenLITUsageClient, type OpenLITUsageResult } from "@simulatorlife/autodev-data/usage";

import { readControlApiRuntimeStatus } from "../control-api/runtime-status.ts";
import { readRuntimeSecret } from "../shared/runtime-secrets.ts";
import { registerAutoDevelopmentOperationPolicy } from "./policy-metadata.ts";

const DEFAULT_OPENLIT_USAGE_BASE_URL = "http://127.0.0.1:3000";
const DEFAULT_USAGE_TELEMETRY_TTL_MS = 300_000;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u;
const USAGE_RANGES = ["24H", "7D", "1M", "3M", "CUSTOM", "ACTIVE_SESSIONS"] as const;
const USAGE_SCOPES = [
    "snapshot",
    "dashboard-read",
    "dashboard-refresh",
    "active-sessions-refresh",
    "workspace-requests",
    "provider-usage",
    "tool-usage"
] as const;
const USAGE_FILTER_IDS = ["workspace", "provider", "model", "agent", "skill"] as const;
const READ_ONLY_MCP_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
} as const;

type UsageOperationScope = (typeof USAGE_SCOPES)[number];
type UsageLoadResult = OpenLITUsageResult | { readonly kind: "not-configured" };
type UsageTelemetrySnapshot = {
    readonly result: UsageLoadResult;
    readonly observedAt: string;
};
type CachedUsageTelemetry = {
    readonly result: Extract<UsageLoadResult, { readonly kind: "ok" }>;
    readonly observedAt: string;
    readonly expiresAt: number;
};

const usageFilterValuesSchema = z.array(z.string().max(256)).max(32).default([]);
const usageDateInputSchema = z.string().max(64).optional();

export const usageOperationOptionsSchema = registerAutoDevelopmentOperationPolicy(
    z
        .strictObject({
            scope: z.enum(USAGE_SCOPES).describe("The Usage view or scoped read to return."),
            range: z
                .enum(USAGE_RANGES)
                .catch("24H")
                .default("24H")
                .describe("Historical window for the dashboard snapshot; missing or invalid values default to 24H."),
            workspace: usageFilterValuesSchema.describe("Workspace filter values; repeat the option to select several."),
            provider: usageFilterValuesSchema.describe("Provider filter values; repeat the option to select several."),
            model: usageFilterValuesSchema.describe("Model filter values; repeat the option to select several."),
            agent: usageFilterValuesSchema.describe("Agent filter values; repeat the option to select several."),
            skill: usageFilterValuesSchema.describe("Skill filter values; repeat the option to select several."),
            startDate: usageDateInputSchema.describe("Inclusive custom-range start date in YYYY-MM-DD form."),
            endDate: usageDateInputSchema.describe("Inclusive custom-range end date in YYYY-MM-DD form."),
            waitForResult: z
                .boolean()
                .default(true)
                .describe("Wait for a cache miss to finish; set false to read the current snapshot without waiting.")
        })
        .superRefine((options, context) => {
            if (options.scope === "provider-usage") {
                const provider = options.provider[0];
                if (options.provider.length !== 1 || provider === undefined || provider.length > 128 || !PROVIDER_ID_PATTERN.test(provider)) {
                    context.addIssue({
                        code: "custom",
                        path: ["provider"],
                        message: "A provider scope must name exactly one valid provider id."
                    });
                }
            }
            if (options.scope === "tool-usage") {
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
        }),
    { readOnly: true }
);

const usageFailureFieldsSchema = {
    failureTitle: z.string(),
    failureCode: z.string(),
    failureMessage: z.string(),
    failureHint: z.string().nullable(),
    httpStatus: z.number().int().nonnegative().nullable()
} as const;
const usageFailureResponseSchema = z.strictObject(usageFailureFieldsSchema);

const refreshSuccessSchema = z.strictObject({
    schema: z.literal(USAGE_API_SCHEMA),
    scope: z.enum(["dashboard-read", "dashboard-refresh", "active-sessions-refresh"]),
    status: z.literal("ok"),
    observedAt: z.string()
});
const refreshFailureSchema = z.strictObject({
    schema: z.literal(USAGE_API_SCHEMA),
    scope: z.enum(["dashboard-read", "dashboard-refresh", "active-sessions-refresh"]),
    status: z.literal("error"),
    observedAt: z.string(),
    ...usageFailureFieldsSchema
});
const snapshotPendingSchema = z.strictObject({
    schema: z.literal(USAGE_API_SCHEMA),
    scope: z.literal("snapshot"),
    status: z.literal("pending"),
    observedAt: z.string()
});
const snapshotSuccessSchema = z.strictObject({
    schema: z.literal(USAGE_API_SCHEMA),
    scope: z.literal("snapshot"),
    status: z.literal("ok"),
    observedAt: z.string(),
    data: usageSnapshotSchema
});
const snapshotFailureSchema = z.strictObject({
    schema: z.literal(USAGE_API_SCHEMA),
    scope: z.literal("snapshot"),
    status: z.literal("error"),
    observedAt: z.string(),
    ...usageFailureFieldsSchema
});
const workspaceRequestSourceSchema = z.union([
    z.strictObject({ kind: z.literal("unavailable") }),
    z.strictObject({ kind: z.literal("not-observed") }),
    z.strictObject({
        kind: z.literal("observed"),
        breakdown: z.strictObject({
            rows: z.array(z.strictObject({ workspace: z.string().nullable(), count: z.number().nonnegative() })),
            partial: z.boolean()
        })
    })
]);
const providerUsageSourceSchema = z.union([
    z.strictObject({ kind: z.literal("not-configured") }),
    z.strictObject({ kind: z.literal("unavailable") }),
    z.strictObject({
        kind: z.literal("available"),
        attemptsByProvider: z.array(z.strictObject({ provider: z.string(), count: z.number().nonnegative() })).nullable(),
        attemptErrorsByProvider: z.array(z.strictObject({ provider: z.string(), count: z.number().nonnegative() })).nullable()
    })
]);
const toolUsageSourceSchema = z.union([
    z.strictObject({ kind: z.literal("not-configured") }),
    z.strictObject({ kind: z.literal("unavailable") }),
    z.strictObject({
        kind: z.literal("available"),
        callsByServerAndTool: z
            .array(
                z.strictObject({
                    server: z.string().min(1),
                    tool: z.string().min(1),
                    calls: z.number().int().nonnegative(),
                    p95DurationMs: z.number().nonnegative().nullable()
                })
            )
            .nullable(),
        callsPartial: z.boolean(),
        errorsByServerAndTool: z
            .array(z.strictObject({ server: z.string().min(1), tool: z.string().min(1), errors: z.number().int().nonnegative() }))
            .nullable(),
        errorsPartial: z.boolean()
    })
]);

export const usageOperationResponseSchema = z.union([
    snapshotPendingSchema,
    snapshotSuccessSchema,
    snapshotFailureSchema,
    refreshSuccessSchema,
    refreshFailureSchema,
    z.strictObject({
        schema: z.literal(USAGE_API_SCHEMA),
        scope: z.literal("workspace-requests"),
        source: workspaceRequestSourceSchema
    }),
    z.strictObject({
        schema: z.literal(USAGE_API_SCHEMA),
        scope: z.literal("provider-usage"),
        provider: z.string(),
        source: providerUsageSourceSchema
    }),
    z.strictObject({
        schema: z.literal(USAGE_API_SCHEMA),
        scope: z.literal("tool-usage"),
        source: toolUsageSourceSchema
    })
]);

export type UsageOperationOptions = z.infer<typeof usageOperationOptionsSchema>;
export type UsageOperationResponse = z.infer<typeof usageOperationResponseSchema>;

export const USAGE_TELEMETRY_TTL_MS = DEFAULT_USAGE_TELEMETRY_TTL_MS;

export function usageTelemetryCacheKey(selection: UsageFilterSelection): string {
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

    read(selection: UsageFilterSelection, forceRefresh = false, signal?: AbortSignal): Promise<UsageTelemetrySnapshot> {
        if (signal?.aborted) return Promise.reject(abortError(signal));
        const key = usageTelemetryCacheKey(selection);
        if (!forceRefresh) {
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
                promise: Promise.resolve({ result: { kind: "not-configured" }, observedAt: "" }),
                waiters: 0,
                settled: false
            };
            nextShared.promise = Promise.resolve()
                .then(async () => {
                    const result = await this.load(selection, controller.signal);
                    const completedAt = this.now();
                    const observedAt = new Date(completedAt).toISOString();
                    if (result.kind === "ok") {
                        this.cache.set(key, { result, observedAt, expiresAt: completedAt + this.ttlMs });
                    }
                    return { result, observedAt };
                })
                .finally(() => {
                    nextShared.settled = true;
                    if (this.inFlight.get(key) === nextShared) this.inFlight.delete(key);
                });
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
        void this.read(selection).catch(() => undefined);
        return null;
    }

    clear(): void {
        this.cache.clear();
        for (const shared of this.inFlight.values()) shared.controller.abort();
        this.inFlight.clear();
    }

    private waitFor(shared: InFlightUsageTelemetryRead, signal?: AbortSignal): Promise<UsageTelemetrySnapshot> {
        shared.waiters += 1;
        return new Promise((resolve, reject) => {
            let complete = false;
            const finish = (callback: () => void): void => {
                if (complete) return;
                complete = true;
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
            shared.promise.then(
                (snapshot) => finish(() => resolve(snapshot)),
                (error: unknown) => finish(() => reject(error))
            );
        });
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
    return signal?.reason ?? Object.assign(new Error("The Usage read was cancelled."), { name: "AbortError" });
}

function calendarDate(now: Date, daysBefore: number): string {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysBefore));
    return date.toISOString().slice(0, 10);
}

function filterValues(options: UsageOperationOptions): UsageFilterSelection["values"] {
    const values: Partial<Record<(typeof USAGE_FILTER_IDS)[number], readonly string[]>> = {};
    for (const id of USAGE_FILTER_IDS) {
        const entries = options[id];
        const normalized = [...new Set(entries.map((value) => value.trim()).filter(Boolean))].slice(0, 32).map((value) => value.slice(0, 256));
        if (normalized.length > 0) values[id] = normalized;
    }
    return values;
}

function selectionForScope(options: UsageOperationOptions, now: Date): UsageFilterSelection {
    if (options.scope === "provider-usage") {
        const provider = options.provider[0];
        return { range: "7D", values: { provider: provider === undefined ? [] : [provider] } };
    }
    if (options.scope === "tool-usage") {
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

function usageFailure(result: Exclude<UsageLoadResult, { readonly kind: "ok" }>): z.infer<typeof usageFailureResponseSchema> {
    switch (result.kind) {
        case "not-configured":
            return {
                failureTitle: "Usage telemetry credential is not configured",
                failureCode: "autodev_usage_credentials_disabled",
                failureMessage:
                    "Set AUTODEV_OPENLIT_USAGE_TOKEN in the Runtime environment or provide it through the Runtime secret file to read telemetry.",
                failureHint: "The Usage token stays server-side and is never part of operation inputs, outputs, or logs.",
                httpStatus: null
            };
        case "unreachable":
            return {
                failureTitle: "Usage telemetry service could not be reached",
                failureCode: "autodev_openlit_usage_unreachable",
                failureMessage: "The Runtime could not connect to the configured OpenLIT Usage endpoint.",
                failureHint:
                    "Check that OpenLIT is running and AUTODEV_OPENLIT_USAGE_URL points to its HTTP service. No sample telemetry is substituted.",
                httpStatus: null
            };
        case "invalid-response":
            return {
                failureTitle: "Usage telemetry response was invalid",
                failureCode: "autodev_openlit_usage_invalid_response",
                failureMessage: "OpenLIT returned data that does not match the validated AutoDev Usage response schema.",
                failureHint:
                    "Confirm OpenLIT serves the required AutoDev Usage v6 contract. After an upgrade, rebuild and restart the managed Runtime; metric panels stay hidden until validation succeeds.",
                httpStatus: null
            };
        case "unauthorized":
            return {
                failureTitle: "Usage telemetry service rejected the server credential",
                failureCode: "autodev_openlit_usage_unauthorized",
                failureMessage: `The Usage endpoint returned HTTP ${result.status}.`,
                failureHint: "Verify the dedicated server-side Usage credential; it is never sent to the browser.",
                httpStatus: result.status
            };
        case "http-error":
            return {
                failureTitle: "Usage query failed",
                failureCode: `autodev_openlit_usage_http_${result.status}`,
                failureMessage: `The Usage endpoint returned HTTP ${result.status}.`,
                failureHint: "Check the OpenLIT Usage endpoint status and keep telemetry unavailable until the read succeeds.",
                httpStatus: result.status
            };
        default:
            return {
                failureTitle: "Usage query failed",
                failureCode: "autodev_openlit_usage_unknown_failure",
                failureMessage: "The Usage read failed for a reason the Runtime does not recognise.",
                failureHint: "Check that the Runtime and the OpenLIT Usage service run the documented contract, then retry the read.",
                httpStatus: null
            };
    }
}

const usageReadersByEnvironment = new WeakMap<NodeJS.ProcessEnv, WeakMap<() => number, UsageTelemetryReader>>();

function createUsageTelemetryReader(environment: NodeJS.ProcessEnv, now: () => number): UsageTelemetryReader {
    return new UsageTelemetryReader(async (selection, signal) => {
        const serviceToken = readRuntimeSecret("AUTODEV_OPENLIT_USAGE_TOKEN", environment)?.trim();
        if (!serviceToken) return { kind: "not-configured" };
        const baseUrl = environment.AUTODEV_OPENLIT_USAGE_URL?.trim() || DEFAULT_OPENLIT_USAGE_BASE_URL;
        const runtimeSignals = readControlApiRuntimeStatus(now()).telemetry ?? null;
        return new OpenLITUsageClient({ baseUrl, serviceToken }).query(selection, {
            signal,
            observationSignals: runtimeSignals
        });
    }, now);
}

function usageTelemetryReaderFor(environment: NodeJS.ProcessEnv, now: () => number): UsageTelemetryReader {
    let readersByClock = usageReadersByEnvironment.get(environment);
    if (readersByClock === undefined) {
        readersByClock = new WeakMap();
        usageReadersByEnvironment.set(environment, readersByClock);
    }
    let reader = readersByClock.get(now);
    if (reader === undefined) {
        reader = createUsageTelemetryReader(environment, now);
        readersByClock.set(now, reader);
    }
    return reader;
}

function operationResponse(options: UsageOperationOptions, snapshot: UsageTelemetrySnapshot): UsageOperationResponse {
    const { result, observedAt } = snapshot;
    if (options.scope === "snapshot") {
        if (result.kind === "ok") return { schema: USAGE_API_SCHEMA, scope: "snapshot", status: "ok", observedAt, data: result.data };
        return { schema: USAGE_API_SCHEMA, scope: "snapshot", status: "error", observedAt, ...usageFailure(result) };
    }
    if (options.scope === "dashboard-read" || options.scope === "dashboard-refresh") {
        if (result.kind === "ok") return { schema: USAGE_API_SCHEMA, scope: options.scope, status: "ok", observedAt };
        return { schema: USAGE_API_SCHEMA, scope: options.scope, status: "error", observedAt, ...usageFailure(result) };
    }
    if (options.scope === "workspace-requests") {
        if (result.kind !== "ok") return { schema: USAGE_API_SCHEMA, scope: options.scope, source: { kind: "unavailable" } };
        const breakdown = result.data.metrics.requestsByWorkspace;
        return {
            schema: USAGE_API_SCHEMA,
            scope: options.scope,
            source:
                breakdown === null
                    ? { kind: "not-observed" }
                    : { kind: "observed", breakdown: { rows: [...breakdown.rows], partial: breakdown.partial } }
        };
    }
    if (options.scope === "provider-usage") {
        const provider = options.provider[0] ?? "";
        if (result.kind === "not-configured") {
            return { schema: USAGE_API_SCHEMA, scope: options.scope, provider, source: { kind: "not-configured" } };
        }
        if (result.kind !== "ok") {
            return { schema: USAGE_API_SCHEMA, scope: options.scope, provider, source: { kind: "unavailable" } };
        }
        return {
            schema: USAGE_API_SCHEMA,
            scope: options.scope,
            provider,
            source: {
                kind: "available",
                attemptsByProvider: result.data.metrics.attemptsByProvider === null ? null : [...result.data.metrics.attemptsByProvider],
                attemptErrorsByProvider:
                    result.data.metrics.attemptErrorsByProvider === null ? null : [...result.data.metrics.attemptErrorsByProvider]
            }
        };
    }
    if (options.scope === "tool-usage") {
        if (result.kind === "not-configured") {
            return { schema: USAGE_API_SCHEMA, scope: options.scope, source: { kind: "not-configured" } };
        }
        if (result.kind !== "ok") return { schema: USAGE_API_SCHEMA, scope: options.scope, source: { kind: "unavailable" } };
        return {
            schema: USAGE_API_SCHEMA,
            scope: options.scope,
            source: {
                kind: "available",
                callsByServerAndTool:
                    result.data.metrics.mcpToolCallsByServerAndTool === null ? null : [...result.data.metrics.mcpToolCallsByServerAndTool],
                callsPartial: result.data.metrics.mcpToolCallsByServerAndToolPartial,
                errorsByServerAndTool:
                    result.data.metrics.mcpToolErrorsByServerAndTool === null ? null : [...result.data.metrics.mcpToolErrorsByServerAndTool],
                errorsPartial: result.data.metrics.mcpToolErrorsByServerAndToolPartial
            }
        };
    }
    throw new TypeError("The active-session refresh does not read historical Usage telemetry.");
}

function activeSessionsRefreshResponse(now: number): UsageOperationResponse {
    const observedAt = new Date(now).toISOString();
    try {
        readControlApiRuntimeStatus(now);
        return { schema: USAGE_API_SCHEMA, scope: "active-sessions-refresh", status: "ok", observedAt };
    } catch {
        return {
            schema: USAGE_API_SCHEMA,
            scope: "active-sessions-refresh",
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
    } = {}
): UsageOperationDefinition {
    const environment = options.environment ?? process.env;
    const now = options.now ?? Date.now;
    const reader = options.reader ?? usageTelemetryReaderFor(environment, now);

    return {
        description: "Read the canonical AutoDev Usage telemetry snapshot or one scoped Usage view.",
        options: usageOperationOptionsSchema,
        output: usageOperationResponseSchema,
        mcp: {
            title: "Get AutoDev Usage",
            annotations: READ_ONLY_MCP_ANNOTATIONS
        },
        run: async ({ options: input, request, mcp }) => {
            if (input.scope === "active-sessions-refresh") return activeSessionsRefreshResponse(now());
            const selection = selectionForScope(input, new Date(now()));
            if (input.scope === "snapshot" && !input.waitForResult) {
                const cached = reader.peek(selection);
                return cached === null
                    ? { schema: USAGE_API_SCHEMA, scope: "snapshot", status: "pending", observedAt: new Date(now()).toISOString() }
                    : { schema: USAGE_API_SCHEMA, scope: "snapshot", status: "ok", observedAt: cached.observedAt, data: cached.data };
            }
            const snapshot = await reader.read(selection, input.scope === "dashboard-refresh", request?.signal ?? mcp?.signal);
            return operationResponse(input, snapshot);
        }
    };
}
