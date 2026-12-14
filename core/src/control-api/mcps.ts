import { z } from "zod";

import type { AgentRole } from "../agents/types.ts";
import { controlApiRevisionSchema, reconciliationViewSchema, ruleSyncValidationIssueListSchema } from "./shared.ts";

export const CONTROL_API_MCPS_SCHEMA_ID = "autodev-control-mcps-v3" as const;
export const CONTROL_API_MCP_CATALOG_OPERATION_NAME = "get-mcp-catalog" as const;
export const CONTROL_API_MCPS_SOURCE = ".rulesync/mcp.jsonc" as const;
export const CONTROL_API_MCP_RUNTIME_SCHEMA_ID = "autodev-control-mcp-runtime-v4" as const;
export const CONTROL_API_MCP_RUNTIME_OPERATION_NAME = "get-mcp-runtime" as const;
export const CONTROL_API_MCP_APPLIED_SCHEMA_ID = "autodev-control-mcp-applied-v3" as const;
export const CONTROL_API_MCP_APPLIED_OPERATION_NAME = "get-mcp-applied" as const;
export const CONTROL_API_MCP_SERVER_PATCH_SCHEMA_ID = "autodev-control-mcp-server-patch-v2" as const;
export const CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME = "update-mcp-server" as const;
export const CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME = "get-chatgpt-tunnel-status" as const;
export const CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME = "update-chatgpt-tunnel" as const;
export const CHATGPT_TUNNEL_SCHEMA_ID = "autodev-chatgpt-tunnel-v2" as const;
export const EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID = "autodev-external-workspace-admissions-v1" as const;
export const EXTERNAL_WORKSPACE_ADMISSION_CONTROL_PATH = "/control/mcp-gateway/external-workspaces";
export const CHATGPT_GOALS_SCHEMA_ID = "autodev-chatgpt-goals-v1" as const;

/**
Operator-visible view and recovery controls for durable ChatGPT web goals.
Never carries raw platform session tokens, signed grants, or permit secrets.
*/
export const CHATGPT_GOALS_CONTROL_PATH = "/control/mcp-gateway/goals";

/**
How a continuation's delivery was established: host/bridge acknowledgment,
operator reconciliation, historical observed-prompt evidence, or the exact
authenticated lookup from the enrolled native conversation.
*/
export const CHATGPT_GOAL_DELIVERY_EVIDENCE = ["acknowledgment", "observed_turn", "authenticated_lookup", "operator"] as const;

/**
Content-free lifecycle of an enrolled ChatGPT tab's latest turn.
*/
export const CHATGPT_GOAL_BROWSER_LIFECYCLES = ["generating", "completed", "cancelled", "inactive", "unknown"] as const;

/**
The browser goal coordinator's per-observation decisions.
*/
export const CHATGPT_GOAL_BROWSER_DECISIONS = [
    "no_goal",
    "goal_not_eligible",
    "binding_unavailable",
    "lifecycle_wait",
    "human_activity",
    "turn_already_continued",
    "work_active",
    "dispatch_refused",
    "dispatched",
    "delivery_observed",
    "delivery_ambiguous",
    "not_sent",
    "turn_cancelled",
    "observation_failed",
    "tab_closed",
    "enrollment_pending",
    "challenge_submitted",
    "enrollment_failed",
    "goal_activated",
    "transport_recovering",
    "enrollment_recovered",
    "transport_suspended"
] as const;

export const CHATGPT_GOAL_BROWSER_RECOVERY_STATES = ["transient_loss", "reconnecting", "re_verifying", "suspended"] as const;

/**
Where an enrollment came from: the operator's diagnostics/recovery command, or
an explicit `/goal` request from the conversation itself.
*/
export const CHATGPT_GOAL_BROWSER_ORIGINS = ["operator", "goal_request"] as const;

export const CHATGPT_GOAL_ENROLLMENT_ACTIVATION_STATES = [
    "awaiting_identity",
    "awaiting_turn_end",
    "challenge_submitted",
    "activated",
    "failed"
] as const;

export const CHATGPT_GOAL_PROBE_BRIDGE_OUTCOMES = ["acknowledged", "denied", "ambiguous", "not_sent"] as const;

export const CHATGPT_GOAL_PROBE_AMBIGUITY_REASONS = [
    "acknowledgment_timeout",
    "host_reported_failure",
    "malformed_reply",
    "resource_teardown",
    "tool_cancelled"
] as const;

const finiteNumberSchema = z.number().refine(Number.isFinite);
const agentRoleSchema = z.custom<AgentRole>((value) => typeof value === "string");

export const mcpTargetOverrideSchema = z
    .object({
        target: z.string(),
        enabled: z.boolean(),
        defaultToolsApprovalMode: z.string().exactOptional(),
        enabledTools: z.array(z.string()).readonly().exactOptional()
    })
    .readonly();

export const mcpApprovedCatalogueSchema = z
    .object({
        home: z.string(),
        state: z.enum(["approved", "pending", "unavailable", "unknown"]),
        approvedDigest: z.string().nullable(),
        proposedDigest: z.string().nullable(),
        approvedPath: z.string()
    })
    .readonly();

export const mcpServerTransportSchema = z.enum(["stdio", "http", "unknown"]);

export const controlApiMcpServerRowSchema = z
    .object({
        name: z.string(),
        enabled: z.boolean().nullable(),
        transport: mcpServerTransportSchema,
        targetOverrides: z.array(mcpTargetOverrideSchema).readonly(),
        command: z.string().exactOptional(),
        args: z.array(z.string()).readonly().exactOptional(),
        url: z.string().exactOptional(),
        envKeys: z.array(z.string()).readonly().exactOptional(),
        cwd: z.string().exactOptional(),
        defaultToolsApprovalMode: z.string().exactOptional(),
        declared: z.boolean(),
        roles: z.array(agentRoleSchema).readonly(),
        approvedCatalogues: z.array(mcpApprovedCatalogueSchema).readonly().optional()
    })
    .readonly();

const mcpGatewayGrantsSchema = z.record(z.string(), z.array(z.string()));

export const controlApiMcpGatewaySchema = z
    .object({
        label: z.string(),
        installed: z.boolean(),
        ready: z.boolean(),
        port: z.number().nullable(),
        readinessUrl: z.string().nullable(),
        generation: z.string().nullable(),
        workspace: z.string().nullable(),
        role: z.string(),
        // Every role the one ChatGPT surface serves, primary role first.
        roles: z.array(z.string()).readonly(),
        // The one surface ChatGPT reaches, or null before the gateway is installed.
        surfaceUrl: z.string().nullable(),
        reviewed: mcpGatewayGrantsSchema,
        grants: mcpGatewayGrantsSchema,
        error: z.string().nullable()
    })
    .readonly();

export const controlApiMcpsResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_MCPS_SCHEMA_ID),
        source: z.literal(CONTROL_API_MCPS_SOURCE),
        revision: z.string().nullable(),
        readOnly: z.boolean(),
        valid: z.boolean().nullable(),
        issues: ruleSyncValidationIssueListSchema,
        servers: z.array(controlApiMcpServerRowSchema).readonly(),
        gateway: controlApiMcpGatewaySchema
    })
    .readonly();

export const controlApiMcpRuntimeHealthSchema = z.enum(["configured", "ready", "error", "observed", "stale"]);

const controlApiMcpRuntimeEvidenceShape = {
    health: controlApiMcpRuntimeHealthSchema,
    lastSeenAt: z.string().nullable(),
    lastStatus: z.string(),
    initAttempts: z.number().nullable(),
    toolDiscoveryAttempts: z.number().nullable(),
    failures: finiteNumberSchema,
    toolCalls: finiteNumberSchema,
    averageDurationMs: finiteNumberSchema,
    roles: z
        .array(
            z
                .object({
                    role: z.string(),
                    health: controlApiMcpRuntimeHealthSchema,
                    lastSeenAt: z.string().nullable(),
                    lastStatus: z.string()
                })
                .readonly()
        )
        .readonly(),
    tools: z
        .array(
            z
                .object({
                    name: z.string(),
                    count: finiteNumberSchema,
                    errors: finiteNumberSchema
                })
                .readonly()
        )
        .readonly()
} as const;

export const controlApiMcpRuntimeEvidenceSchema = z.object(controlApiMcpRuntimeEvidenceShape).readonly();

export const controlApiMcpRuntimeServerSchema = z
    .object({
        ...controlApiMcpRuntimeEvidenceShape,
        name: z.string()
    })
    .readonly();

export const controlApiMcpRuntimeHealthCountsSchema = z
    .object({
        ready: finiteNumberSchema,
        error: finiteNumberSchema,
        stale: finiteNumberSchema,
        configured: finiteNumberSchema,
        observed: finiteNumberSchema
    })
    .readonly();

/**
The same bounded invocation projection is persisted by the gateway.
*/
export const MAX_MCP_IN_FLIGHT_SCOPES = 1024;
export const mcpInFlightScopeSchema = z
    .object({
        server: z.string().min(1),
        tool: z.string().min(1),
        role: z.string().nullable(),
        workspace: z.string().nullable(),
        sessionId: z.string().nullable(),
        count: z.number().int().positive()
    })
    .strict();

export const mcpInFlightSchema = z
    .object({
        scopes: z.array(mcpInFlightScopeSchema).max(MAX_MCP_IN_FLIGHT_SCOPES).readonly(),
        overflowCalls: z.number().int().nonnegative()
    })
    .strict()
    .readonly();

export type McpInFlight = z.infer<typeof mcpInFlightSchema>;

/**
Last-reported retained Task pins, not a probe of actual execution.
*/
export const NATIVE_TASK_STATUSES = ["working", "input_required", "completed", "failed", "cancelled", "terminal_unknown"] as const;

export const nativeTaskStatusSchema = z.enum(NATIVE_TASK_STATUSES);

export type NativeTaskStatus = z.infer<typeof nativeTaskStatusSchema>;

export const nativeTaskCountsSchema = z
    .object({
        working: z.number().int().nonnegative(),
        input_required: z.number().int().nonnegative(),
        completed: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        cancelled: z.number().int().nonnegative(),
        terminal_unknown: z.number().int().nonnegative(),
        uncertainBackends: z.number().int().nonnegative()
    })
    .strict();

export type NativeTaskCounts = z.infer<typeof nativeTaskCountsSchema>;

/**
Keep the Task attribution budget independent of the pending RPC budget.
*/
export const MAX_NATIVE_TASK_SCOPES = 1024;

export const nativeTaskScopeSchema = mcpInFlightScopeSchema
    .extend({
        status: nativeTaskStatusSchema
    })
    .strict();

export type NativeTaskScope = z.infer<typeof nativeTaskScopeSchema>;

export const nativeTaskScopesSchema = z
    .object({
        scopes: z.array(nativeTaskScopeSchema).max(MAX_NATIVE_TASK_SCOPES).readonly(),
        overflowTasks: z.number().int().nonnegative()
    })
    .strict()
    .readonly();

export type NativeTaskScopes = z.infer<typeof nativeTaskScopesSchema>;

/**
Verify that scoped native Task counts reconcile with gateway-wide Task totals.
Uncertain creations remain an affected-backend count rather than Task scopes.
*/
export function areNativeTaskScopesReconciled(nativeTasks: NativeTaskCounts | null, nativeTaskScopes: NativeTaskScopes | null): boolean {
    if (!nativeTasks || !nativeTaskScopes) {
        return nativeTasks === null && nativeTaskScopes === null;
    }
    const accounted: Record<NativeTaskStatus, number> = {
        working: 0,
        input_required: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
        terminal_unknown: 0
    };
    for (const scope of nativeTaskScopes.scopes) {
        accounted[scope.status] += scope.count;
    }
    let unscoped = 0;
    for (const status of NATIVE_TASK_STATUSES) {
        const remaining = nativeTasks[status] - accounted[status];
        if (remaining < 0) return false;
        unscoped += remaining;
    }
    return unscoped === nativeTaskScopes.overflowTasks;
}

/**
Scheduler-owned counts and bounded active-execution status, not inferred from
MCP requests or retained Tasks. Never carries arguments, output, or raw paths.
*/
export const commandSchedulerActiveCommandSchema = z
    .strictObject({
        commandId: z.string().min(1).max(64),
        phase: z.enum(["observing_inputs", "executing", "cleaning_up"]),
        elapsedMs: z.number().int().nonnegative(),
        subscribers: z.number().int().positive(),
        possiblyStalled: z.boolean()
    })
    .readonly();

export type CommandSchedulerActiveCommand = z.infer<typeof commandSchedulerActiveCommandSchema>;

export const commandSchedulerEvidenceSchema = z
    .strictObject({
        activeExecutions: z.number().int().nonnegative(),
        activeSubscribers: z.number().int().nonnegative(),
        queuedRequests: z.number().int().nonnegative(),
        quarantinedWorkspaces: z.number().int().nonnegative(),
        executionStarts: z.number().int().nonnegative(),
        joinedRequests: z.number().int().nonnegative(),
        activeCommands: z.array(commandSchedulerActiveCommandSchema).max(16).readonly().optional()
    })
    .refine((value) => value.activeSubscribers >= value.activeExecutions, "Each active execution has at least one subscriber")
    .readonly();

export type CommandSchedulerEvidence = z.infer<typeof commandSchedulerEvidenceSchema>;

export const controlApiMcpRuntimeResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_MCP_RUNTIME_SCHEMA_ID),
        source: z.string(),
        publishedAt: z.iso.datetime().nullable(),
        inFlight: mcpInFlightSchema.nullable(),
        nativeTasks: nativeTaskCountsSchema.readonly().nullable(),
        nativeTaskScopes: nativeTaskScopesSchema.nullable(),
        commandScheduler: commandSchedulerEvidenceSchema.nullable().optional(),
        observedServers: z.number().nullable(),
        health: controlApiMcpRuntimeHealthCountsSchema.nullable(),
        servers: z.array(controlApiMcpRuntimeServerSchema).readonly()
    })
    .refine(
        (value) =>
            (value.inFlight === null && value.nativeTasks === null && value.nativeTaskScopes === null && !value.commandScheduler) ||
            value.publishedAt !== null,
        {
            message: "Live gateway evidence requires a publication timestamp",
            path: ["publishedAt"]
        }
    )
    .refine((value) => areNativeTaskScopesReconciled(value.nativeTasks, value.nativeTaskScopes), {
        message: "Native Task scope counts must reconcile with retained Task totals",
        path: ["nativeTaskScopes"]
    })
    .readonly();

const controlApiMcpLaunchShape = {
    name: z.string(),
    command: z.string().nullable(),
    args: z.array(z.string()).readonly(),
    cwd: z.string().nullable(),
    url: z.string().nullable(),
    bearerTokenEnvVar: z.string().nullable(),
    httpHeaderNames: z.array(z.string()).readonly()
} as const;

export const controlApiMcpAppliedServerSchema = z.object(controlApiMcpLaunchShape).readonly();

export const controlApiMcpDeclaredServerSchema = z.object(controlApiMcpLaunchShape).readonly();

export const controlApiMcpAppliedResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_MCP_APPLIED_SCHEMA_ID),
        source: z.string(),
        declarationSource: z.literal(CONTROL_API_MCPS_SOURCE),
        target: z.string(),
        available: z.boolean(),
        declaredServers: z.array(controlApiMcpDeclaredServerSchema).readonly(),
        servers: z.array(controlApiMcpAppliedServerSchema).readonly(),
        reconciliation: reconciliationViewSchema
    })
    .readonly();

const optionalNullableStringSchema = z.string().min(1).nullable().exactOptional();
const optionalNullableStringArraySchema = z.array(z.string()).readonly().nullable().exactOptional();
const optionalNullableHeaderMapSchema = z.record(z.string(), z.string()).readonly().nullable().exactOptional();

const controlApiMcpServerPatchLaunchSchema = z
    .object({
        command: optionalNullableStringSchema,
        args: optionalNullableStringArraySchema,
        cwd: optionalNullableStringSchema,
        url: optionalNullableStringSchema,
        bearerTokenEnvVar: optionalNullableStringSchema,
        httpHeaders: optionalNullableHeaderMapSchema
    })
    .readonly();

/**
The body a canonical MCP declaration write carries.

The launch configuration distinguishes three states per key: a key the request
does not mention is left as the declaration has it, and a key the request takes
away is `null`. The body therefore carries exactly the revision and the
launch configuration, and nothing else.
*/
const controlApiMcpServerPatchFields = {
    expectedRevision: z.string(),
    launch: controlApiMcpServerPatchLaunchSchema
};

const controlApiMcpServerNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);

export const controlApiMcpServerPatchRequestSchema = z.object(controlApiMcpServerPatchFields).strict().readonly();

const controlApiMcpServerPatchOperationLaunchSchema = z.union([
    z.string().transform((value, context) => {
        try {
            return controlApiMcpServerPatchLaunchSchema.parse(JSON.parse(value));
        } catch {
            context.addIssue({
                code: "custom",
                message: "launch must be a valid JSON-encoded MCP launch configuration."
            });
            return z.NEVER;
        }
    }),
    controlApiMcpServerPatchLaunchSchema
]);

export const controlApiMcpServerPatchOperationOptionsSchema = z
    .object({
        name: controlApiMcpServerNameSchema,
        expectedRevision: z.string(),
        launch: controlApiMcpServerPatchOperationLaunchSchema
    })
    .strict();

export const controlApiMcpServerPatchResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_MCP_SERVER_PATCH_SCHEMA_ID),
        name: z.string(),
        target: z.string(),
        revision: z.string(),
        changed: z.boolean(),
        launch: controlApiMcpDeclaredServerSchema,
        reconciliation: reconciliationViewSchema
    })
    .readonly();

export const chatgptTunnelStatusSchema = z
    .object({
        schema: z.literal(CHATGPT_TUNNEL_SCHEMA_ID),
        revision: controlApiRevisionSchema,
        configured: z.boolean(),
        enabled: z.boolean(),
        ready: z.boolean(),
        roles: z.array(z.string()).readonly(),
        tunnelId: z.string().nullable()
    })
    .readonly();
export type ChatgptTunnelStatus = z.infer<typeof chatgptTunnelStatusSchema>;

export const chatgptTunnelMutationSchema = z
    .object({
        action: z.enum(["disable", "enable", "forget", "rotate"]),
        expectedRevision: controlApiRevisionSchema,
        runtimeKey: z.string().min(1).max(4096).exactOptional()
    })
    .strict()
    .superRefine((mutation, context) => {
        const hasRuntimeKey = Object.hasOwn(mutation, "runtimeKey");
        const isRotate = mutation.action === "rotate";
        if (isRotate && !hasRuntimeKey) {
            context.addIssue({
                code: "custom",
                path: ["runtimeKey"],
                message: "A runtime key is required when rotating the tunnel."
            });
        } else if (!isRotate && hasRuntimeKey) {
            context.addIssue({
                code: "custom",
                path: ["runtimeKey"],
                message: "A runtime key is only accepted when rotating the tunnel."
            });
        }
    });
export type ChatgptTunnelMutation = z.infer<typeof chatgptTunnelMutationSchema>;

const externalConversationDigestSchema = z.string().regex(/^[0-9a-f]{24}$/u);
const externalRoleSchema = z.string().regex(/^[a-z0-9-]+$/u);

export const externalWorkspaceBindingViewSchema = z
    .object({
        bindingId: z.string().min(1),
        conversationKey: externalConversationDigestSchema,
        role: externalRoleSchema,
        workspace: z.string().min(1),
        workspaceLabel: z.string().min(1),
        session: z.string().min(1),
        admittedAt: z.string().min(1),
        expiresAt: z.string().min(1),
        admittedBy: z.string().min(1)
    })
    .readonly();

export const pendingExternalWorkspaceRequestSchema = z
    .object({
        conversationKey: externalConversationDigestSchema,
        role: externalRoleSchema,
        firstSeenAt: z.string().min(1),
        lastSeenAt: z.string().min(1),
        expiresAt: z.string().min(1),
        nominatedProject: z.string().min(1).exactOptional()
    })
    .readonly();

export const externalWorkspaceAdmissionsStatusSchema = z
    .object({
        schema: z.literal(EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID),
        revision: controlApiRevisionSchema,
        bindings: z.array(externalWorkspaceBindingViewSchema).readonly(),
        pending: z.array(pendingExternalWorkspaceRequestSchema).readonly()
    })
    .readonly();

export const externalWorkspaceAdmissionInputSchema = z
    .object({
        expectedRevision: controlApiRevisionSchema,
        conversationKey: externalConversationDigestSchema,
        role: externalRoleSchema,
        workspace: z.string().min(1).max(4096),
        rebind: z.boolean().optional()
    })
    .strict();

export const externalWorkspaceRevocationInputSchema = z
    .object({
        expectedRevision: controlApiRevisionSchema,
        conversationKey: externalConversationDigestSchema,
        role: externalRoleSchema
    })
    .strict();

const chatgptGoalRecordKeySchema = z.string().regex(/^[0-9a-f]{64}$/u);
const chatgptGoalStatusViewSchema = z.enum(["open", "paused", "blocked", "completed", "cancelled"]);
const chatgptGoalCheckSourceViewSchema = z.enum(["gateway_command", "gateway_xacpx_validator"]);
const chatgptGoalCheckOutcomeViewSchema = z.enum(["passed", "failed", "pending", "interrupted", "unavailable", "unknown", "blocked"]);
const chatgptGoalObservedCheckViewSchema = z
    .object({
        id: z.string().min(1),
        source: chatgptGoalCheckSourceViewSchema,
        name: z.string().min(1),
        scope: z.string().min(1).optional(),
        outcome: chatgptGoalCheckOutcomeViewSchema,
        observedAt: z.string().min(1),
        startedAt: z.iso.datetime().optional(),
        executionId: z.string().min(1).optional(),
        stale: z.boolean(),
        invalidatedAt: z.string().min(1).nullable(),
        detail: z.string().optional()
    })
    .readonly();
const chatgptGoalCheckpointViewSchema = z
    .object({
        revision: z.number().int().nonnegative(),
        recordedAt: z.string().min(1),
        status: chatgptGoalStatusViewSchema,
        progressPercent: z.number().int().min(0).max(100),
        progressSummary: z.string(),
        remainingWorkCount: z.number().int().nonnegative(),
        passedCheckCount: z.number().int().nonnegative(),
        fingerprint: z.string().min(1)
    })
    .readonly();
const chatgptGoalDispatchAttemptViewSchema = z
    .object({
        dispatchId: z.string().min(1),
        revision: z.number().int().nonnegative(),
        mode: z.enum(["user_confirmed", "automatic"]),
        status: z.enum(["pending", "claimed", "acknowledged", "ambiguous", "denied", "expired", "cancelled"]),
        progressFingerprint: z
            .string()
            .regex(/^[0-9a-f]{16}$/u)
            .optional(),
        requestedAt: z.string().min(1),
        claimedAt: z.string().min(1).nullable(),
        settledAt: z.string().min(1).nullable(),
        reason: z.string().nullable(),
        deliveryEvidence: z.enum(CHATGPT_GOAL_DELIVERY_EVIDENCE).optional()
    })
    .readonly();
const chatgptGoalStopReasonViewSchema = z
    .object({
        code: z.string().min(1),
        message: z.string().min(1),
        recordedAt: z.string().min(1)
    })
    .readonly();

const chatgptGoalObservationReferenceViewSchema = z
    .object({
        id: z.string().min(1),
        source: chatgptGoalCheckSourceViewSchema,
        name: z.string().min(1),
        scope: z.string().min(1).optional(),
        outcome: chatgptGoalCheckOutcomeViewSchema,
        freshness: z.enum(["fresh", "stale", "unverified"]),
        executionId: z.string().min(1).optional()
    })
    .readonly();
const chatgptGoalEvidenceViewSchema = z
    .object({
        passed: z.array(chatgptGoalObservationReferenceViewSchema).readonly(),
        pending: z.array(chatgptGoalObservationReferenceViewSchema).readonly(),
        outstanding: z.array(chatgptGoalObservationReferenceViewSchema).readonly()
    })
    .readonly();
const chatgptGoalCompletionCriterionViewSchema = z
    .object({
        criterion: z.string().min(1),
        origin: z.enum(["user", "agent"]),
        status: z.enum(["met", "not_applicable"]),
        evidence: z.string().min(1),
        basis: z.enum(["observed", "asserted"]),
        observations: z.array(chatgptGoalObservationReferenceViewSchema).readonly()
    })
    .readonly();
const chatgptGoalCompletionFailureViewSchema = z
    .object({
        observation: chatgptGoalObservationReferenceViewSchema,
        explanation: z.string().min(1)
    })
    .readonly();

const chatgptGoalCompletionViewSchema = z
    .object({
        recordedAt: z.string().min(1),
        summary: z.string(),
        criteria: z.array(chatgptGoalCompletionCriterionViewSchema).readonly(),
        failures: z.array(chatgptGoalCompletionFailureViewSchema).readonly(),
        limitations: z.array(z.string().min(1)).readonly(),
        observations: chatgptGoalEvidenceViewSchema
    })
    .readonly();
const chatgptGoalBudgetViewSchema = z
    .object({
        maxContinuations: z.number().int().positive(),
        maxWallTimeMinutes: z.number().int().positive(),
        maxNoProgressContinuations: z.number().int().positive()
    })
    .readonly();
const chatgptGoalObservedUsageViewSchema = z
    .object({
        continuationsDispatched: z.number().int().nonnegative(),
        consecutiveNoProgress: z.number().int().nonnegative(),
        activeElapsedMs: z.number().int().nonnegative(),
        lastResumedAt: z.string().min(1).nullable(),
        lastDispatchAt: z.string().min(1).nullable()
    })
    .readonly();
const chatgptGoalRemainingBudgetViewSchema = z
    .object({
        continuationsRemaining: z.number().int().nonnegative(),
        activeElapsedMs: z.number().int().nonnegative(),
        wallTimeMinutesRemaining: z.number().int().nonnegative(),
        noProgressContinuationsRemaining: z.number().int().nonnegative()
    })
    .readonly();

const delegatedWorkTaskViewSchema = z
    .object({
        taskId: z.string().min(1),
        agent: z.string().min(1),
        role: z.string().min(1),
        status: z.string().min(1),
        updatedAt: z.iso.datetime()
    })
    .readonly();

const delegatedWorkPeerViewSchema = z
    .object({
        requestId: z.string().min(1),
        target: z.string().min(1),
        status: z.string().min(1),
        updatedAt: z.iso.datetime()
    })
    .readonly();

const delegatedWorkViewSchema = z
    .object({
        totalTasks: z.number().int().nonnegative(),
        // Coordinator tasks whose goal association was never observed.
        unobservedTasks: z.number().int().nonnegative(),
        tasks: z.array(delegatedWorkTaskViewSchema).readonly(),
        peers: z
            .object({
                total: z.number().int().nonnegative(),
                // Peer requests whose goal association was never observed.
                unobserved: z.number().int().nonnegative(),
                requests: z.array(delegatedWorkPeerViewSchema).readonly()
            })
            .readonly()
    })
    .readonly();

const chatgptGoalContinuationLivenessViewSchema = z
    .object({
        pendingTurnKey: z.string().min(1).nullable(),
        pendingEnrollmentId: z.string().uuid().nullable(),
        pendingSince: z.iso.datetime().nullable(),
        prerequisiteIds: z.array(z.string().min(1)).readonly(),
        waitReason: z.string().min(1).nullable(),
        waitDetail: z.string().min(1).nullable(),
        lastObservedAt: z.iso.datetime().nullable(),
        lastSettlementAt: z.iso.datetime().nullable(),
        lastSettlementSummary: z.string().min(1).nullable(),
        nextRecoveryAction: z.string().min(1).nullable(),
        overdue: z.boolean()
    })
    .readonly();

const chatgptGoalProviderWaitViewSchema = z
    .object({
        role: z.string().min(1),
        requestedAt: z.iso.datetime(),
        lastCheckedAt: z.iso.datetime().nullable(),
        nextCheckAt: z.iso.datetime().nullable(),
        state: z.enum(["pending", "waiting", "available", "unobservable"])
    })
    .readonly();

const chatgptGoalProgressEvaluationViewSchema = z
    .object({
        recordedAt: z.iso.datetime(),
        revision: z.number().int().positive(),
        dispatchId: z.string().uuid().nullable(),
        outcome: z.enum(["initial", "advanced", "no_progress"]),
        observedProgress: z.number().int().nonnegative(),
        previousProgress: z.number().int().nonnegative(),
        consecutiveNoProgress: z.number().int().nonnegative(),
        reason: z.string().min(1),
        evidenceKinds: z.array(z.enum(["workspace_mutation", "delegated_deliverable", "validation_check"])).readonly()
    })
    .readonly();

const chatgptGoalProgressEvidenceViewSchema = z
    .object({
        workspaceMutations: z.number().int().nonnegative(),
        delegatedDeliverables: z.number().int().nonnegative(),
        validationChecks: z.number().int().nonnegative(),
        lastEvaluation: chatgptGoalProgressEvaluationViewSchema.nullable()
    })
    .readonly();

const chatgptGoalOperatorViewSchema = z
    .object({
        recordKey: chatgptGoalRecordKeySchema,
        recordVersion: z.union([z.literal(1), z.literal(2)]),
        orphaned: z.boolean(),
        conversationKey: externalConversationDigestSchema.nullable(),
        role: externalRoleSchema.nullable(),
        workspace: z.string().min(1).nullable(),
        workspaceLabel: z.string().min(1).nullable(),
        revision: z.number().int().nonnegative(),
        id: z.string().min(1),
        title: z.string().min(1),
        objective: z.string().min(1).nullable(),
        description: z.string(),
        status: chatgptGoalStatusViewSchema,
        acceptanceCriteria: z.array(z.string()).readonly(),
        userRequirements: z.array(z.string()).readonly(),
        remainingWork: z.array(z.string()).readonly(),
        progressPercent: z.number().int().min(0).max(100),
        progressSummary: z.string(),
        reportedEvidence: z.array(z.string()).readonly(),
        observedChecks: z.array(chatgptGoalObservedCheckViewSchema).readonly(),
        evidence: chatgptGoalEvidenceViewSchema,
        completion: chatgptGoalCompletionViewSchema.nullable(),
        checkpoints: z.array(chatgptGoalCheckpointViewSchema).readonly(),
        commandsRecovery: z.enum(["idle", "busy", "unavailable"]).nullable(),
        clearBlockedReason: z.string().min(1).nullable(),
        delegatedWork: delegatedWorkViewSchema.nullable(),
        budget: chatgptGoalBudgetViewSchema,
        observedUsage: chatgptGoalObservedUsageViewSchema,
        remainingBudget: chatgptGoalRemainingBudgetViewSchema,
        stopReason: chatgptGoalStopReasonViewSchema.nullable(),
        liveness: chatgptGoalContinuationLivenessViewSchema.nullable().exactOptional(),
        providerWait: chatgptGoalProviderWaitViewSchema.nullable().exactOptional(),
        progressEvidence: chatgptGoalProgressEvidenceViewSchema.nullable().exactOptional(),
        inFlightDispatch: chatgptGoalDispatchAttemptViewSchema.nullable(),
        recentDispatches: z.array(chatgptGoalDispatchAttemptViewSchema).readonly(),
        createdAt: z.string().min(1),
        updatedAt: z.string().min(1)
    })
    .readonly();

export const chatgptGoalProbeAmbiguitySchema = z.discriminatedUnion("reason", [
    z.strictObject({ reason: z.enum(CHATGPT_GOAL_PROBE_AMBIGUITY_REASONS) }),
    z.strictObject({ reason: z.literal("rpc_error"), rpcErrorCode: z.int32() })
]);

export const chatgptGoalProbeEvidenceSchema = z
    .strictObject({
        probeId: z.string().uuid(),
        role: z.string().min(1).max(64),
        issuedAt: z.iso.datetime(),
        expiresAt: z.iso.datetime(),
        claimedAt: z.iso.datetime().nullable(),
        reportExpiresAt: z.iso.datetime().exactOptional(),
        widgetResourceUri: z.string().max(160).exactOptional(),
        widgetBridgeOutcome: z.enum(["not_observed", ...CHATGPT_GOAL_PROBE_BRIDGE_OUTCOMES]),
        widgetBridgeAmbiguity: chatgptGoalProbeAmbiguitySchema.exactOptional(),
        widgetReportedAt: z.iso.datetime().exactOptional(),
        hostDelivery: z.literal("not_observed")
    })
    .readonly();

export const chatgptGoalProbeEvidenceListSchema = z.array(chatgptGoalProbeEvidenceSchema).readonly().nullable();

const chatgptGoalBrowserRecoveryViewSchema = z
    .strictObject({
        state: z.enum(CHATGPT_GOAL_BROWSER_RECOVERY_STATES),
        reason: z.string(),
        since: z.iso.datetime(),
        attempts: z.number().int().nonnegative(),
        nextAttemptAt: z.iso.datetime().nullable(),
        lastError: z.string().nullable(),
        confirmedClosedAt: z.iso.datetime().optional()
    })
    .readonly();

export const chatgptGoalBrowserTabViewSchema = z
    .strictObject({
        enrollmentId: z.string().uuid(),
        status: z.enum(["pending_identity", "challenging", "verified", "revoked"]),
        browserConversationId: z
            .string()
            .regex(/^[A-Za-z0-9_-]{8,128}$/u)
            .nullable(),
        conversationKey: externalConversationDigestSchema.nullable(),
        role: externalRoleSchema.nullable(),
        createdAt: z.iso.datetime(),
        verifiedAt: z.iso.datetime().nullable(),
        revokedAt: z.iso.datetime().nullable(),
        revokedReason: z.string().nullable(),
        inFlightDispatchId: z.string().uuid().nullable(),
        lastDecision: z
            .strictObject({
                decision: z.enum(CHATGPT_GOAL_BROWSER_DECISIONS),
                lifecycle: z.enum(CHATGPT_GOAL_BROWSER_LIFECYCLES).nullable(),
                reason: z.string(),
                observedAt: z.iso.datetime()
            })
            .readonly()
            .nullable(),
        origin: z.enum(CHATGPT_GOAL_BROWSER_ORIGINS),
        activation: z
            .strictObject({
                state: z.enum(CHATGPT_GOAL_ENROLLMENT_ACTIVATION_STATES),
                requestedAt: z.iso.datetime(),
                expiresAt: z.iso.datetime(),
                settledAt: z.iso.datetime().nullable(),
                outcome: z.string().nullable()
            })
            .readonly()
            .nullable(),
        recovery: chatgptGoalBrowserRecoveryViewSchema.nullable().exactOptional()
    })
    .readonly();

export const chatgptGoalsStatusSchema = z
    .object({
        schema: z.literal(CHATGPT_GOALS_SCHEMA_ID),
        observedAt: z.string().min(1),
        automaticContinuationTransport: z.enum(["unqualified", "qualified", "unavailable"]),
        userConfirmedContinuationTransport: z.enum(["configured", "unavailable", "unknown"]),
        userConfirmedContinuationRoles: z.array(externalRoleSchema).readonly(),
        diagnosticProbes: chatgptGoalProbeEvidenceListSchema,
        browserTabs: z.array(chatgptGoalBrowserTabViewSchema).readonly().nullable(),
        goals: z.array(chatgptGoalOperatorViewSchema).readonly()
    })
    .readonly();

export const chatgptGoalOperatorMutationSchema = z.discriminatedUnion("action", [
    z
        .object({
            action: z.enum(["pause", "resume", "cancel", "clear"]),
            recordKey: chatgptGoalRecordKeySchema,
            expectedRevision: z.number().int().nonnegative().safe(),
            reason: z.string().trim().min(1).max(300).optional()
        })
        .strict(),
    z
        .object({
            action: z.literal("reconcile_ambiguous"),
            recordKey: chatgptGoalRecordKeySchema,
            expectedRevision: z.number().int().nonnegative().safe(),
            dispatchId: z.string().uuid(),
            outcome: z.enum(["acknowledged", "cancelled"]),
            reason: z.string().trim().min(1).max(240).optional()
        })
        .strict()
]);

/**
The ChatGPT goals contract, read out of the schemas that enforce it.

The Runtime publishes these shapes and the Console validates them against the
same schemas, so the types are inferred here rather than spelled out twice: a
field the producer emits cannot be missing from the type a reader holds.
*/
export type ChatgptGoalStatusView = z.infer<typeof chatgptGoalStatusViewSchema>;
export type ChatgptGoalCheckSourceView = z.infer<typeof chatgptGoalCheckSourceViewSchema>;
export type ChatgptGoalCheckOutcomeView = z.infer<typeof chatgptGoalCheckOutcomeViewSchema>;
export type ChatgptGoalObservedCheckView = z.infer<typeof chatgptGoalObservedCheckViewSchema>;
export type ChatgptGoalObservationReferenceView = z.infer<typeof chatgptGoalObservationReferenceViewSchema>;
export type ChatgptGoalEvidenceView = z.infer<typeof chatgptGoalEvidenceViewSchema>;
export type ChatgptGoalCompletionView = z.infer<typeof chatgptGoalCompletionViewSchema>;
export type ChatgptGoalCheckpointView = z.infer<typeof chatgptGoalCheckpointViewSchema>;
export type ChatgptGoalDispatchAttemptView = z.infer<typeof chatgptGoalDispatchAttemptViewSchema>;
export type ChatgptGoalStopReasonView = z.infer<typeof chatgptGoalStopReasonViewSchema>;
export type ChatgptGoalContinuationLivenessView = z.infer<typeof chatgptGoalContinuationLivenessViewSchema>;
export type ChatgptGoalProviderWaitView = z.infer<typeof chatgptGoalProviderWaitViewSchema>;
export type ChatgptGoalProgressEvaluationView = z.infer<typeof chatgptGoalProgressEvaluationViewSchema>;
export type ChatgptGoalProgressEvidenceView = z.infer<typeof chatgptGoalProgressEvidenceViewSchema>;
export type ChatgptGoalBrowserRecoveryView = z.infer<typeof chatgptGoalBrowserRecoveryViewSchema>;
export type ChatgptGoalBrowserTabView = z.infer<typeof chatgptGoalBrowserTabViewSchema>;
export type ChatgptGoalOperatorView = z.infer<typeof chatgptGoalOperatorViewSchema>;
export type ChatgptGoalProbeAmbiguity = z.infer<typeof chatgptGoalProbeAmbiguitySchema>;
export type ChatgptGoalProbeEvidence = z.infer<typeof chatgptGoalProbeEvidenceSchema>;
export type ChatgptGoalsStatus = z.infer<typeof chatgptGoalsStatusSchema>;
export type ChatgptGoalOperatorMutation = z.infer<typeof chatgptGoalOperatorMutationSchema>;

export type ControlApiMcpGateway = z.infer<typeof controlApiMcpGatewaySchema>;
export type ControlApiMcpsResponse = z.infer<typeof controlApiMcpsResponseSchema>;
export type ControlApiMcpRuntimeHealth = z.infer<typeof controlApiMcpRuntimeHealthSchema>;
export type ControlApiMcpRuntimeEvidence = z.infer<typeof controlApiMcpRuntimeEvidenceSchema>;
export type ControlApiMcpRuntimeServer = z.infer<typeof controlApiMcpRuntimeServerSchema>;
export type ControlApiMcpRuntimeHealthCounts = z.infer<typeof controlApiMcpRuntimeHealthCountsSchema>;
export type ControlApiMcpRuntimeResponse = z.infer<typeof controlApiMcpRuntimeResponseSchema>;
export type ControlApiMcpAppliedServer = z.infer<typeof controlApiMcpAppliedServerSchema>;
export type ControlApiMcpDeclaredServer = z.infer<typeof controlApiMcpDeclaredServerSchema>;
export type ControlApiMcpAppliedResponse = z.infer<typeof controlApiMcpAppliedResponseSchema>;
export type ControlApiMcpServerPatchRequest = z.infer<typeof controlApiMcpServerPatchRequestSchema>;
export type ControlApiMcpServerPatchOperationOptions = z.infer<typeof controlApiMcpServerPatchOperationOptionsSchema>;
export type ControlApiMcpServerPatchResponse = z.infer<typeof controlApiMcpServerPatchResponseSchema>;
