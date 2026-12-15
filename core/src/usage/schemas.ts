import { z } from "zod";

import { OBSERVATION_SIGNAL_IDS } from "./observation-signals.ts";
import { USAGE_VARIABLE_IDS, type UsageSnapshot } from "./types.ts";

export const USAGE_API_SCHEMA = "autodev-console-usage-v2" as const;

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

const usageMetricsDataSchema = z.strictObject({
    logicalRequests: nullableNumberSchema,
    unobservedSignals: z.array(
        z.strictObject({
            signal: z.enum(OBSERVATION_SIGNAL_IDS),
            reason: z.string()
        })
    ),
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
    providerHops: nullableNumberSchema,
    providerHopRatePercent: nullableNumberSchema,
    providerHopsOverTime: z.array(timeBucketCountSchema).nullable(),
    providerHopsByRoute: z.array(breakdownCountSchema).nullable(),
    providerHopsByProvider: z.array(breakdownCountSchema).nullable(),
    providerHopsByRole: z.array(breakdownCountSchema).nullable(),
    providerHopsByWorkspace: z.array(breakdownCountSchema).nullable(),
    providerHopsByReason: z.array(breakdownCountSchema).nullable(),
    providerHopsUnsupportedFilters: z.array(z.enum(["provider", "model", "skill"])),
    providerHopsBreakdownsPartial: z.boolean(),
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
