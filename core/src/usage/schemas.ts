import { z } from "zod";

import { hasControlCharacters } from "../shared/text-guards.ts";
import { OBSERVATION_SIGNAL_IDS } from "./observation-signals.ts";
import {
    isOpenTelemetrySpanId,
    isOpenTelemetryTraceId,
    USAGE_VARIABLE_IDS,
    type UsageFilterSelection,
    type UsageGoalMcpCallEvidence,
    type UsageSessionSpanSortDirection,
    type UsageSnapshot,
    type UsageTimeRange,
    type UsageTraceDetail,
    type UsageTraceSpan,
    type UsageTraceStatus
} from "./types.ts";

export const USAGE_API_SCHEMA = "autodev-console-usage-v2" as const;
export const USAGE_OPERATION_RANGES = ["24H", "7D", "1M", "3M", "CUSTOM", "ACTIVE_SESSIONS"] as const satisfies readonly UsageTimeRange[];
export const USAGE_OPERATION_SCOPES = [
    "snapshot",
    "dashboard-read",
    "dashboard-refresh",
    "active-sessions-refresh",
    "workspace-requests",
    "provider-usage",
    "tool-usage",
    "session-spans",
    "goal-usage",
    "trace-detail"
] as const;

export type UsageOperationScope = (typeof USAGE_OPERATION_SCOPES)[number];

export interface UsageOperationQuery {
    scope: UsageOperationScope;
    range?: UsageTimeRange;
    workspace?: string[];
    provider?: string[];
    model?: string[];
    agent?: string[];
    skill?: string[];
    startDate?: string;
    endDate?: string;
    waitForResult?: boolean;
    sessionId?: string;
    goalId?: string;
    spanId?: string;
    limit?: number;
    offset?: number;
    sortDirection?: UsageSessionSpanSortDirection;
}

const nullableNumberSchema = z.number().nullable();
const countSchema = z.number().nonnegative();
const breakdownCountSchema = z.strictObject({
    name: z.string(),
    count: countSchema
});
const timeBucketCountSchema = z.strictObject({
    bucket: z.string(),
    count: countSchema
});
const usageStatusSchema = z.enum(["observed", "not-observed", "unavailable", "not-applicable"]);
const usageNotApplicableReasonSchema = z.enum(["active-sessions", "unsupported-filter"]);

const usageGitChangeMetricsSchema = z.strictObject({
    status: usageStatusSchema,
    notApplicableReason: usageNotApplicableReasonSchema.nullable(),
    unsupportedFilters: z.array(z.enum(["model", "skill"])),
    partial: z.boolean().nullable(),
    breakdownsPartial: z.boolean(),
    commitsOverTime: z.array(timeBucketCountSchema).nullable(),
    commitsOverTimePartial: z.boolean(),
    commits: nullableNumberSchema,
    filesChanged: nullableNumberSchema,
    filesAdded: nullableNumberSchema,
    filesDeleted: nullableNumberSchema,
    linesAdded: nullableNumberSchema,
    linesRemoved: nullableNumberSchema,
    partialCommits: nullableNumberSchema,
    commitsByWorkspace: z.array(breakdownCountSchema).nullable(),
    commitsByProvider: z.array(breakdownCountSchema).nullable(),
    commitsByAgent: z.array(breakdownCountSchema).nullable()
});

const usageAgentLaunchSummarySchema = z.strictObject({
    attempted: nullableNumberSchema,
    admitted: nullableNumberSchema,
    rejected: nullableNumberSchema,
    started: nullableNumberSchema,
    failedBeforeStart: nullableNumberSchema,
    resolved: nullableNumberSchema,
    unresolvedInRange: nullableNumberSchema,
    launchSuccessRatePercent: nullableNumberSchema,
    succeeded: nullableNumberSchema,
    failed: nullableNumberSchema,
    cancelled: nullableNumberSchema,
    rejectionReasons: z.array(breakdownCountSchema).nullable()
});

const usageAgentLaunchMetricsSchema = z.strictObject({
    status: usageStatusSchema,
    notApplicableReason: usageNotApplicableReasonSchema.nullable(),
    unsupportedFilters: z.array(z.literal("skill")),
    preSelectionApplicable: z.boolean(),
    preSelectionUnsupportedFilters: z.array(z.enum(["provider", "model"])),
    breakdownsPartial: z.boolean(),
    root: usageAgentLaunchSummarySchema,
    child: usageAgentLaunchSummarySchema,
    failedBeforeStartByProvider: z.array(breakdownCountSchema).nullable(),
    attemptsByRole: z.array(breakdownCountSchema).nullable()
});

const usageWorkspaceRequestCountSchema = z.strictObject({
    workspace: z.string().nullable(),
    count: countSchema
});

const usageWorkspaceRequestBreakdownSchema = z.strictObject({
    rows: z.array(usageWorkspaceRequestCountSchema),
    partial: z.boolean()
});

const usageMcpServerCallCountSchema = z.strictObject({
    server: z.string(),
    role: z.string().nullable(),
    count: countSchema
});

const usageMcpToolCallCountSchema = z.strictObject({
    server: z.string(),
    tool: z.string(),
    calls: countSchema,
    p50DurationMs: nullableNumberSchema,
    p95DurationMs: nullableNumberSchema
});

const usageMcpToolErrorCountSchema = z.strictObject({
    server: z.string(),
    tool: z.string(),
    errors: countSchema
});

const providerCountSchema = z.strictObject({
    provider: z.string(),
    count: countSchema
});
const modelCountSchema = z.strictObject({
    model: z.string(),
    count: countSchema
});
const roleCountSchema = z.strictObject({
    role: z.string(),
    count: countSchema
});
const skillEventCountSchema = z.strictObject({
    event: z.string(),
    count: countSchema
});

const unobservedSignalSchema = z.strictObject({
    signal: z.enum(OBSERVATION_SIGNAL_IDS),
    reason: z.string()
});

const usageMetricsDataSchema = z.strictObject({
    logicalRequests: nullableNumberSchema,
    unobservedSignals: z.array(unobservedSignalSchema),
    totalInputTokens: nullableNumberSchema,
    totalOutputTokens: nullableNumberSchema,
    cacheReadRate: nullableNumberSchema,
    p95LatencyMs: nullableNumberSchema,
    p95ProviderQueueMs: nullableNumberSchema,
    p95ProviderSiteMs: nullableNumberSchema,
    estimatedCostUsd: nullableNumberSchema,
    physicalAttempts: nullableNumberSchema,
    mcpCalls: nullableNumberSchema,
    p95McpDurationMs: nullableNumberSchema,
    mcpErrors: nullableNumberSchema,
    mcpCallsByServer: z.array(usageMcpServerCallCountSchema).nullable(),
    mcpCallsByServerPartial: z.boolean(),
    mcpToolCallsByServerAndTool: z.array(usageMcpToolCallCountSchema).nullable(),
    mcpToolCallsByServerAndToolPartial: z.boolean(),
    mcpToolErrorsByServerAndTool: z.array(usageMcpToolErrorCountSchema).nullable(),
    mcpToolErrorsByServerAndToolPartial: z.boolean(),
    failedAttempts: nullableNumberSchema,
    attemptErrorsByProvider: z.array(providerCountSchema).nullable(),
    contextCompactions: nullableNumberSchema,
    contextCompactionRatePercent: nullableNumberSchema,
    contextCompactionsOverTime: z.array(timeBucketCountSchema).nullable(),
    contextCompactionsByWorkspace: z.array(breakdownCountSchema).nullable(),
    contextCompactionsByModel: z.array(breakdownCountSchema).nullable(),
    contextCompactionsByAgent: z.array(breakdownCountSchema).nullable(),
    contextCompactionsByProvider: z.array(breakdownCountSchema).nullable(),
    contextCompactionsUnsupportedFilters: z.array(z.enum(["provider", "skill"])),
    contextCompactionsBreakdownsPartial: z.boolean(),
    gitChanges: usageGitChangeMetricsSchema,
    skillEventsByEvent: z.array(skillEventCountSchema).nullable(),
    requestsByRole: z.array(roleCountSchema).nullable(),
    requestsByModel: z.array(modelCountSchema).nullable(),
    requestsByWorkspace: usageWorkspaceRequestBreakdownSchema.nullable(),
    agentLaunches: usageAgentLaunchMetricsSchema,
    attemptsByProvider: z.array(providerCountSchema).nullable(),
    attemptsByModel: z.array(modelCountSchema).nullable()
});

const usageTraceStatusSchema = z.enum(["OK", "ERROR", "UNSET", "UNKNOWN"]);
const usageTraceAttemptSchema = z.strictObject({
    spanId: z.string(),
    timestamp: z.string(),
    durationNs: z.number().nonnegative(),
    statusCode: usageTraceStatusSchema,
    provider: z.string().nullable(),
    model: z.string().nullable(),
    role: z.string().nullable()
});
const usageTraceListSchema = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("unavailable") }),
    z.strictObject({
        kind: z.literal("not-applicable"),
        reason: z.enum(["skill-filter", "unsupported-filter"])
    }),
    z.strictObject({
        kind: z.literal("observed"),
        attempts: z.array(usageTraceAttemptSchema),
        partial: z.boolean()
    })
]);

const usageFilterOptionsSchema = z.strictObject({
    workspace: z.array(z.string()).nullable(),
    provider: z.array(z.string()).nullable(),
    model: z.array(z.string()).nullable(),
    agent: z.array(z.string()).nullable(),
    skill: z.array(z.string()).nullable()
});

export const usageSnapshotSchema: z.ZodType<UsageSnapshot> = z.strictObject({
    metrics: usageMetricsDataSchema,
    filterOptions: usageFilterOptionsSchema,
    traceList: usageTraceListSchema
});

export const usageVariableIdSchema = z.enum(USAGE_VARIABLE_IDS);

const USAGE_SCOPE_SNAPSHOT = "snapshot";
const USAGE_SCOPE_DASHBOARD_READ = "dashboard-read";
const USAGE_SCOPE_DASHBOARD_REFRESH = "dashboard-refresh";
const USAGE_SCOPE_ACTIVE_SESSIONS_REFRESH = "active-sessions-refresh";
const USAGE_KIND_UNAVAILABLE = "unavailable";
const USAGE_KIND_NOT_CONFIGURED = "not-configured";
const USAGE_KIND_AVAILABLE = "available";

export const usageOperationFailureFieldsSchema = {
    failureTitle: z.string(),
    failureCode: z.string(),
    failureMessage: z.string(),
    failureHint: z.string().nullable(),
    httpStatus: z.number().int().nonnegative().nullable()
} as const;

export interface UsageOperationFailure {
    readonly failureTitle: string;
    readonly failureCode: string;
    readonly failureMessage: string;
    readonly failureHint: string | null;
    readonly httpStatus: number | null;
}

const usageRefreshScopeSchema = z.enum([USAGE_SCOPE_DASHBOARD_READ, USAGE_SCOPE_DASHBOARD_REFRESH, USAGE_SCOPE_ACTIVE_SESSIONS_REFRESH]);
const refreshSuccessSchema = z.strictObject({
    schema: z.literal(USAGE_API_SCHEMA),
    scope: usageRefreshScopeSchema,
    status: z.literal("ok"),
    observedAt: z.string()
});
const refreshFailureSchema = z.strictObject({
    schema: z.literal(USAGE_API_SCHEMA),
    scope: usageRefreshScopeSchema,
    status: z.literal("error"),
    observedAt: z.string(),
    ...usageOperationFailureFieldsSchema
});
const snapshotPendingSchema = z.strictObject({
    schema: z.literal(USAGE_API_SCHEMA),
    scope: z.literal(USAGE_SCOPE_SNAPSHOT),
    status: z.literal("pending"),
    observedAt: z.string()
});
const snapshotSuccessSchema = z.strictObject({
    schema: z.literal(USAGE_API_SCHEMA),
    scope: z.literal(USAGE_SCOPE_SNAPSHOT),
    status: z.literal("ok"),
    observedAt: z.string(),
    data: usageSnapshotSchema
});
const snapshotFailureSchema = z.strictObject({
    schema: z.literal(USAGE_API_SCHEMA),
    scope: z.literal(USAGE_SCOPE_SNAPSHOT),
    status: z.literal("error"),
    observedAt: z.string(),
    ...usageOperationFailureFieldsSchema
});

const workspaceRequestRowSchema = z.strictObject({
    workspace: z.string().nullable(),
    count: countSchema
});
const workspaceRequestBreakdownSchema = z.strictObject({
    rows: z.array(workspaceRequestRowSchema),
    partial: z.boolean()
});
const workspaceRequestSourceSchema = z.union([
    z.strictObject({ kind: z.literal(USAGE_KIND_UNAVAILABLE) }),
    z.strictObject({ kind: z.literal("not-observed") }),
    z.strictObject({
        kind: z.literal("observed"),
        breakdown: workspaceRequestBreakdownSchema
    })
]);

const usageOperationProviderCountSchema = z.strictObject({
    provider: z.string(),
    count: countSchema
});
const providerUsageSourceSchema = z.union([
    z.strictObject({ kind: z.literal(USAGE_KIND_NOT_CONFIGURED) }),
    z.strictObject({ kind: z.literal(USAGE_KIND_UNAVAILABLE) }),
    z.strictObject({
        kind: z.literal(USAGE_KIND_AVAILABLE),
        attemptsByProvider: z.array(usageOperationProviderCountSchema).nullable(),
        attemptErrorsByProvider: z.array(usageOperationProviderCountSchema).nullable()
    })
]);

const usageOperationToolCallRowSchema = z.strictObject({
    server: z.string().min(1),
    tool: z.string().min(1),
    calls: z.number().int().nonnegative(),
    p50DurationMs: nullableNumberSchema,
    p95DurationMs: nullableNumberSchema
});
const usageOperationToolErrorRowSchema = z.strictObject({
    server: z.string().min(1),
    tool: z.string().min(1),
    errors: z.number().int().nonnegative()
});
const toolUsageSourceSchema = z.union([
    z.strictObject({ kind: z.literal(USAGE_KIND_NOT_CONFIGURED) }),
    z.strictObject({ kind: z.literal(USAGE_KIND_UNAVAILABLE) }),
    z.strictObject({
        kind: z.literal(USAGE_KIND_AVAILABLE),
        callsByServerAndTool: z.array(usageOperationToolCallRowSchema).nullable(),
        callsPartial: z.boolean(),
        errorsByServerAndTool: z.array(usageOperationToolErrorRowSchema).nullable(),
        errorsPartial: z.boolean()
    })
]);

const usageOperationTraceStatusSchema = z.enum(["OK", "ERROR", "UNSET", "UNKNOWN"] satisfies readonly UsageTraceStatus[]);
const usageOperationSpanIdSchema = z
    .string()
    .regex(/^(?!0{16}$)[0-9a-f]{16}$/iu)
    .refine(isOpenTelemetrySpanId);
const usageOperationTraceIdSchema = z
    .string()
    .regex(/^(?!0{32}$)[0-9a-f]{32}$/iu)
    .refine(isOpenTelemetryTraceId);
const usageSessionLabelSchema = z
    .string()
    .min(1)
    .max(128)
    .refine((value) => !hasControlCharacters(value));
const usageSessionSpanSchema = z.strictObject({
    spanId: usageOperationSpanIdSchema,
    traceId: usageOperationTraceIdSchema,
    parentSpanId: usageOperationSpanIdSchema.nullable(),
    operationName: usageSessionLabelSchema,
    toolName: z
        .string()
        .regex(/^[A-Za-z0-9_.:-]{1,64}$/u)
        .optional(),
    goalId: z
        .string()
        .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)
        .optional(),
    timestamp: z.string().refine((value) => Number.isFinite(Date.parse(value))),
    durationNs: z.number().int().nonnegative(),
    statusCode: usageOperationTraceStatusSchema,
    provider: usageSessionLabelSchema.nullable(),
    conversationId: usageSessionLabelSchema.nullable(),
    requestedModel: usageSessionLabelSchema.nullable(),
    reasoningEffort: usageSessionLabelSchema.nullable(),
    role: usageSessionLabelSchema.nullable(),
    workspace: usageSessionLabelSchema.nullable(),
    inputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
    cacheReadInputTokens: z.number().int().nonnegative().nullable(),
    firstOutputMs: z.number().int().nonnegative().nullable(),
    costUsd: z.number().nonnegative().nullable(),
    compactionProvider: usageSessionLabelSchema.nullable()
});
export const usageSessionToolCallRowSchema = z
    .strictObject({
        server: usageSessionLabelSchema.nullable(),
        tool: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/u),
        calls: z.number().int().positive(),
        errors: z.number().int().nonnegative(),
        totalDurationMs: z.number().int().nonnegative().nullable(),
        slowestDurationMs: z.number().int().nonnegative().nullable(),
        firstCalledAt: z.string().datetime().nullable()
    })
    .refine((row) => row.errors <= row.calls)
    .refine(({ totalDurationMs, slowestDurationMs }) =>
        totalDurationMs === null || slowestDurationMs === null ? totalDurationMs === slowestDurationMs : slowestDurationMs <= totalDurationMs
    );
const usageSessionToolCallBreakdownSchema = z.union([
    z.strictObject({ status: z.literal("unavailable") }),
    z.strictObject({
        status: z.literal("observed"),
        partial: z.boolean(),
        rows: z.array(usageSessionToolCallRowSchema).max(500).readonly()
    })
]);
const usageSessionSkillReadRowSchema = z
    .strictObject({
        skill: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u),
        reads: z.number().int().nonnegative(),
        errors: z.number().int().nonnegative()
    })
    .refine((row) => row.reads + row.errors > 0);
const usageSessionSkillReadBreakdownSchema = z.union([
    z.strictObject({ status: z.literal("unavailable") }),
    z.strictObject({
        status: z.literal("observed"),
        partial: z.boolean(),
        rows: z.array(usageSessionSkillReadRowSchema).max(500).readonly()
    })
]);
export const usageProviderToolActivitySchema = z.union([
    z.strictObject({ status: z.enum(["unavailable", "not-reported"]) }),
    z
        .strictObject({
            status: z.literal("reported"),
            partial: z.boolean(),
            reportingAttempts: z.number().int().positive(),
            observedCalls: z.number().int().nonnegative(),
            completedCalls: z.number().int().nonnegative(),
            failedCalls: z.number().int().nonnegative(),
            cancelledCalls: z.number().int().nonnegative(),
            unknownOutcomes: z.number().int().nonnegative(),
            unmatchedCalls: z.number().int().nonnegative(),
            runningMs: z.number().int().nonnegative().nullable(),
            waitingMs: z.number().int().nonnegative().nullable(),
            attemptMs: z.number().int().nonnegative().nullable()
        })
        .refine(
            (activity) =>
                activity.completedCalls + activity.failedCalls + activity.cancelledCalls + activity.unknownOutcomes === activity.observedCalls &&
                (activity.partial || activity.unmatchedCalls === 0)
        )
]);
const usageOperationSessionPageSchema = z
    .strictObject({
        total: z.number().int().nonnegative().nullable(),
        limit: z.number().int().min(1).max(200),
        offset: z.number().int().min(0).max(100_000),
        sortDirection: z.enum(["desc", "asc"] satisfies readonly UsageSessionSpanSortDirection[]),
        hasMore: z.boolean(),
        partial: z.boolean(),
        estimatedCostUsd: z.number().nonnegative().nullable(),
        spans: z.array(usageSessionSpanSchema).max(200).readonly(),
        toolCalls: usageSessionToolCallBreakdownSchema,
        toolElapsedMs: z.number().int().nonnegative().nullable(),
        skillReads: usageSessionSkillReadBreakdownSchema,
        providerToolActivity: usageProviderToolActivitySchema
    })
    .superRefine((page, context) => {
        const spanIds = new Set<string>();
        for (const [index, span] of page.spans.entries()) {
            if (spanIds.has(span.spanId)) {
                context.addIssue({ code: "custom", path: ["spans", index, "spanId"], message: "Session span ids must be unique." });
            }
            spanIds.add(span.spanId);
        }
        if (page.total === null) return;
        const end = page.offset + page.spans.length;
        if (end > page.total) {
            context.addIssue({ code: "custom", path: ["spans"], message: "The session span page cannot extend beyond its total." });
        }
        const shouldHaveMore = end < page.total;
        if (!page.partial && page.hasMore !== shouldHaveMore) {
            context.addIssue({ code: "custom", path: ["hasMore"], message: "The session span page has an inconsistent hasMore value." });
        }
    });
const usageSessionSpansResultSchema = z.union([
    z.strictObject({ kind: z.literal(USAGE_KIND_NOT_CONFIGURED) }),
    z.strictObject({ kind: z.literal("invalid-session-id") }),
    z.strictObject({ kind: z.literal("invalid-response") }),
    z.strictObject({ kind: z.literal(USAGE_KIND_UNAVAILABLE) }),
    z.strictObject({ kind: z.literal("unauthorized"), status: z.number().int().min(100).max(599) }),
    z.strictObject({ kind: z.literal("http-error"), status: z.number().int().min(100).max(599) }),
    z.strictObject({ kind: z.literal("ok"), data: usageOperationSessionPageSchema })
]);
const usageGoalEvidenceSchema: z.ZodType<UsageGoalMcpCallEvidence> = z.union([
    z.strictObject({ status: z.literal("unavailable") }),
    z
        .strictObject({
            status: z.literal("observed"),
            partial: z.boolean(),
            calls: z.number().int().nonnegative(),
            diagnosticCalls: z.number().int().nonnegative(),
            operationCalls: z.number().int().nonnegative(),
            unclassifiedCalls: z.number().int().nonnegative(),
            errors: z.number().int().nonnegative()
        })
        .refine((value) => value.diagnosticCalls + value.operationCalls + value.unclassifiedCalls === value.calls && value.errors <= value.calls)
]);
const usageGoalResultSchema = z.union([
    z.strictObject({ kind: z.literal(USAGE_KIND_NOT_CONFIGURED) }),
    z.strictObject({ kind: z.literal("invalid-goal-id") }),
    z.strictObject({ kind: z.literal("invalid-session-id") }),
    z.strictObject({ kind: z.literal("invalid-response") }),
    z.strictObject({ kind: z.literal(USAGE_KIND_UNAVAILABLE) }),
    z.strictObject({ kind: z.literal("unauthorized"), status: z.number().int().min(100).max(599) }),
    z.strictObject({ kind: z.literal("http-error"), status: z.number().int().min(100).max(599) }),
    z.strictObject({ kind: z.literal("ok"), data: usageGoalEvidenceSchema })
]);
export const USAGE_TRACE_DETAIL_MAX_SPANS = 200;

const usageTraceDetailSpanSchema: z.ZodType<UsageTraceSpan> = z.strictObject({
    spanId: usageOperationSpanIdSchema,
    parentSpanId: usageOperationSpanIdSchema.nullable(),
    spanName: z.string().max(256),
    serviceName: z.string().max(256),
    timestamp: z.string().refine((value) => Number.isFinite(Date.parse(value))),
    durationNs: z.number().int().nonnegative(),
    statusCode: usageOperationTraceStatusSchema
});
export const usageTraceDetailSchema: z.ZodType<UsageTraceDetail> = z
    .strictObject({
        schema: z.literal("autodev-openlit-trace-detail-v1"),
        traceId: usageOperationTraceIdSchema,
        selectedSpanId: usageOperationSpanIdSchema,
        spans: z.array(usageTraceDetailSpanSchema).min(1).max(USAGE_TRACE_DETAIL_MAX_SPANS).readonly(),
        partial: z.boolean()
    })
    .superRefine((detail, context) => {
        const spanIds = new Set<string>();
        for (const [index, span] of detail.spans.entries()) {
            if (spanIds.has(span.spanId)) {
                context.addIssue({ code: "custom", path: ["spans", index, "spanId"], message: "Trace span ids must be unique." });
            }
            spanIds.add(span.spanId);
        }
        if (!spanIds.has(detail.selectedSpanId)) {
            context.addIssue({ code: "custom", path: ["selectedSpanId"], message: "The selected span must be part of the trace detail." });
        }
    });
const usageTraceDetailResultSchema = z.union([
    z.strictObject({ kind: z.literal(USAGE_KIND_NOT_CONFIGURED) }),
    z.strictObject({ kind: z.literal("invalid-span-id") }),
    z.strictObject({ kind: z.literal("not-found") }),
    z.strictObject({ kind: z.literal("unreachable") }),
    z.strictObject({ kind: z.literal("unauthorized"), status: z.number().int().min(100).max(599) }),
    z.strictObject({ kind: z.literal("http-error"), status: z.number().int().min(100).max(599) }),
    z.strictObject({ kind: z.literal("ok"), data: usageTraceDetailSchema })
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
    }),
    z.strictObject({
        schema: z.literal(USAGE_API_SCHEMA),
        scope: z.literal("session-spans"),
        sessionId: z.string(),
        result: usageSessionSpansResultSchema
    }),
    z.strictObject({
        schema: z.literal(USAGE_API_SCHEMA),
        scope: z.literal("goal-usage"),
        goalId: z.string(),
        sessionId: z.string().optional(),
        result: usageGoalResultSchema
    }),
    z.strictObject({
        schema: z.literal(USAGE_API_SCHEMA),
        scope: z.literal("trace-detail"),
        spanId: z.string(),
        result: usageTraceDetailResultSchema
    })
]);

export type UsageOperationResponse = z.infer<typeof usageOperationResponseSchema>;
export type UsageOperationSessionPage = z.infer<typeof usageOperationSessionPageSchema>;
export type UsageOperationSessionSpansResult = z.infer<typeof usageSessionSpansResultSchema>;
export type UsageOperationGoalUsageResult = z.infer<typeof usageGoalResultSchema>;
export type UsageOperationTraceDetailResult = z.infer<typeof usageTraceDetailResultSchema>;
export type UsageRefreshPayload = Extract<
    UsageOperationResponse,
    { readonly scope: "dashboard-read" | "dashboard-refresh" | "active-sessions-refresh" }
>;
export type UsageRefreshScope = UsageRefreshPayload["scope"];
export type UsageOperationQueryFor<Scope extends UsageOperationScope> = Omit<UsageOperationQuery, "scope"> & {
    readonly scope: Scope;
};
export type UsageWorkspaceRequestSource = Extract<UsageOperationResponse, { readonly scope: "workspace-requests" }>["source"];
export type UsageScopedPanelResponse = Extract<UsageOperationResponse, { readonly scope: "workspace-requests" | "provider-usage" | "tool-usage" }>;
export type UsageResponseFor<Query extends UsageOperationQuery> = Extract<UsageOperationResponse, { readonly scope: Query["scope"] }>;
export type UsageRefreshQuery = UsageOperationQueryFor<UsageRefreshScope>;

/**
Translate the Usage page's filter selection into the canonical operation input.
*/
export function usageOperationQueryForSelection<Scope extends UsageOperationScope>(
    selection: UsageFilterSelection,
    scope: Scope
): UsageOperationQueryFor<Scope> {
    return {
        scope,
        range: selection.range,
        workspace: [...(selection.values.workspace ?? [])],
        provider: [...(selection.values.provider ?? [])],
        model: [...(selection.values.model ?? [])],
        agent: [...(selection.values.agent ?? [])],
        skill: [...(selection.values.skill ?? [])],
        ...(selection.customRange !== undefined && {
            startDate: selection.customRange.startDate,
            endDate: selection.customRange.endDate
        })
    };
}
