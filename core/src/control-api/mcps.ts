import { z } from "zod";

import type { AgentRole } from "../agents/types.ts";
import {
  controlApiRevisionSchema,
  reconciliationViewSchema,
  ruleSyncValidationIssueListSchema
} from "./shared.ts";

export const CONTROL_API_MCPS_SCHEMA_ID = "autodev-control-mcps-v3" as const;
export const CONTROL_API_MCPS_SOURCE = ".rulesync/mcp.jsonc" as const;
export const CONTROL_API_MCP_RUNTIME_SCHEMA_ID =
  "autodev-control-mcp-runtime-v4" as const;
export const CONTROL_API_MCP_APPLIED_SCHEMA_ID =
  "autodev-control-mcp-applied-v3" as const;
export const CONTROL_API_MCP_SERVER_PATCH_SCHEMA_ID =
  "autodev-control-mcp-server-patch-v2" as const;
export const CHATGPT_TUNNEL_SCHEMA_ID = "autodev-chatgpt-tunnel-v2" as const;
export const EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID =
  "autodev-external-workspace-admissions-v1" as const;

const finiteNumberSchema = z.number().refine(Number.isFinite);
const agentRoleSchema = z.custom<AgentRole>(
  (value) => typeof value === "string"
);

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
    approvedCatalogues: z
      .array(mcpApprovedCatalogueSchema)
      .readonly()
      .optional()
  })
  .readonly();

const mcpGatewayGrantsSchema = z.record(z.string(), z.array(z.string()));

export const controlApiMcpGatewaySurfaceSchema = z
  .object({
    role: z.string(),
    url: z.string()
  })
  .readonly();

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
    roles: z.array(z.string()).readonly(),
    surfaces: z.array(controlApiMcpGatewaySurfaceSchema).readonly(),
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

export const controlApiMcpRuntimeHealthSchema = z.enum([
  "configured",
  "ready",
  "error",
  "observed",
  "stale"
]);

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

export const controlApiMcpRuntimeEvidenceSchema = z
  .object(controlApiMcpRuntimeEvidenceShape)
  .readonly();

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

/** The same bounded invocation projection is persisted by the gateway. */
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
    scopes: z
      .array(mcpInFlightScopeSchema)
      .max(MAX_MCP_IN_FLIGHT_SCOPES)
      .readonly(),
    overflowCalls: z.number().int().nonnegative()
  })
  .strict()
  .readonly();

export type McpInFlight = z.infer<typeof mcpInFlightSchema>;

/** Last-reported retained Task pins, not a probe of actual execution. */
export const NATIVE_TASK_STATUSES = [
  "working",
  "input_required",
  "completed",
  "failed",
  "cancelled",
  "terminal_unknown"
] as const;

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
    scopes: z
      .array(nativeTaskScopeSchema)
      .max(MAX_NATIVE_TASK_SCOPES)
      .readonly(),
    overflowTasks: z.number().int().nonnegative()
  })
  .strict()
  .readonly();

export type NativeTaskScopes = z.infer<typeof nativeTaskScopesSchema>;

/**
Verify that scoped native Task counts reconcile with gateway-wide Task totals.
Uncertain creations remain an affected-backend count rather than Task scopes.
*/
export function areNativeTaskScopesReconciled(
  nativeTasks: NativeTaskCounts | null,
  nativeTaskScopes: NativeTaskScopes | null
): boolean {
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

/** Scheduler-owned counts, not inferred from MCP requests or retained Tasks. */
export const commandSchedulerEvidenceSchema = z
  .strictObject({
    activeExecutions: z.number().int().nonnegative(),
    activeSubscribers: z.number().int().nonnegative(),
    queuedRequests: z.number().int().nonnegative(),
    quarantinedWorkspaces: z.number().int().nonnegative(),
    executionStarts: z.number().int().nonnegative(),
    joinedRequests: z.number().int().nonnegative()
  })
  .refine(
    (value) => value.activeSubscribers >= value.activeExecutions,
    "Each active execution has at least one subscriber"
  )
  .readonly();

export type CommandSchedulerEvidence = z.infer<
  typeof commandSchedulerEvidenceSchema
>;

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
      (value.inFlight === null &&
        value.nativeTasks === null &&
        value.nativeTaskScopes === null &&
        !value.commandScheduler) ||
      value.publishedAt !== null,
    {
      message: "Live gateway evidence requires a publication timestamp",
      path: ["publishedAt"]
    }
  )
  .refine(
    (value) =>
      areNativeTaskScopesReconciled(value.nativeTasks, value.nativeTaskScopes),
    {
      message:
        "Native Task scope counts must reconcile with retained Task totals",
      path: ["nativeTaskScopes"]
    }
  )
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

export const controlApiMcpAppliedServerSchema = z
  .object(controlApiMcpLaunchShape)
  .readonly();

export const controlApiMcpDeclaredServerSchema = z
  .object(controlApiMcpLaunchShape)
  .readonly();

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

const optionalNullableStringSchema = z
  .string()
  .min(1)
  .nullable()
  .exactOptional();
const optionalNullableStringArraySchema = z
  .array(z.string())
  .readonly()
  .nullable()
  .exactOptional();
const optionalNullableHeaderMapSchema = z
  .record(z.string(), z.string())
  .readonly()
  .nullable()
  .exactOptional();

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
export const controlApiMcpServerPatchRequestSchema = z
  .object({
    expectedRevision: z.string(),
    launch: controlApiMcpServerPatchLaunchSchema
  })
  .strict()
  .readonly();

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

export const externalWorkspaceAdmissionMutationSchema = z.discriminatedUnion(
  "action",
  [
    z
      .object({
        action: z.literal("admit"),
        expectedRevision: controlApiRevisionSchema,
        conversationKey: externalConversationDigestSchema,
        role: externalRoleSchema,
        workspace: z.string().min(1).max(4096),
        rebind: z.boolean().optional()
      })
      .strict(),
    z
      .object({
        action: z.literal("revoke"),
        expectedRevision: controlApiRevisionSchema,
        conversationKey: externalConversationDigestSchema,
        role: externalRoleSchema
      })
      .strict()
  ]
);

export type ControlApiMcpGatewaySurface = z.infer<
  typeof controlApiMcpGatewaySurfaceSchema
>;
export type ControlApiMcpGateway = z.infer<typeof controlApiMcpGatewaySchema>;
export type ControlApiMcpsResponse = z.infer<
  typeof controlApiMcpsResponseSchema
>;
export type ControlApiMcpRuntimeHealth = z.infer<
  typeof controlApiMcpRuntimeHealthSchema
>;
export type ControlApiMcpRuntimeEvidence = z.infer<
  typeof controlApiMcpRuntimeEvidenceSchema
>;
export type ControlApiMcpRuntimeServer = z.infer<
  typeof controlApiMcpRuntimeServerSchema
>;
export type ControlApiMcpRuntimeHealthCounts = z.infer<
  typeof controlApiMcpRuntimeHealthCountsSchema
>;
export type ControlApiMcpRuntimeResponse = z.infer<
  typeof controlApiMcpRuntimeResponseSchema
>;
export type ControlApiMcpAppliedServer = z.infer<
  typeof controlApiMcpAppliedServerSchema
>;
export type ControlApiMcpDeclaredServer = z.infer<
  typeof controlApiMcpDeclaredServerSchema
>;
export type ControlApiMcpAppliedResponse = z.infer<
  typeof controlApiMcpAppliedResponseSchema
>;
export type ControlApiMcpServerPatchRequest = z.infer<
  typeof controlApiMcpServerPatchRequestSchema
>;
export type ControlApiMcpServerPatchResponse = z.infer<
  typeof controlApiMcpServerPatchResponseSchema
>;
