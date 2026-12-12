import { realpathSync } from "node:fs";

import {
    CHANGE_ATTRIBUTION_PAGE_DEFAULT,
    CHANGE_ATTRIBUTION_PAGE_LIMIT,
    type ChatgptConversationLookup,
    chatgptGoalOperatorMutationSchema,
    chatgptGoalProbeEvidenceListSchema,
    chatgptGoalsStatusSchema,
    CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_AGENTS_OPERATION_NAME,
    CONTROL_API_CONTRACT,
    CONTROL_API_CONTRACT_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_SCHEMA_ID,
    CONTROL_API_HOOKS_APPLIED_OPERATION_NAME,
    CONTROL_API_HOOKS_OPERATION_NAME,
    CONTROL_API_PERMISSIONS_OPERATION_NAME,
    CONTROL_API_ROUTING_OPERATION_NAME,
    CONTROL_API_PROMPTS_OPERATION_NAME,
    CONTROL_API_PROMPT_DETAIL_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSION_OPERATION_NAME,
    CONTROL_API_SKILLS_OPERATION_NAME,
    CONTROL_API_SKILL_CONTENT_OPERATION_NAME,
    CONTROL_API_MCP_APPLIED_OPERATION_NAME,
    CONTROL_API_MCP_CATALOG_OPERATION_NAME,
    CONTROL_API_MCP_RUNTIME_OPERATION_NAME,
    CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME,
    CONTROL_API_TOOLS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    CONTROL_API_PROVIDER_MODELS_OPERATION_NAME,
    CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME,
    controlApiProviderModelsResponseSchema,
    controlApiProviderVersionsResponseSchema,
    controlApiProvidersResponseSchema,
    controlApiAgentEnablementPatchResponseSchema,
    controlApiAgentEnablementUpdateOptionsSchema,
    controlApiAgentsResponseSchema,
    controlApiContractResponseSchema,
    controlApiEvaluationsResponseSchema,
    controlApiGithubManagedJobPatchResponseSchema,
    controlApiGithubManagedJobUpdateOptionsSchema,
    controlApiGithubResponseSchema,
    controlApiGithubWorkflowEnablementPatchResponseSchema,
    controlApiGithubWorkflowEnablementUpdateOptionsSchema,
    controlApiHooksAppliedResponseSchema,
    controlApiHooksResponseSchema,
    controlApiPermissionsResponseSchema,
    controlApiRoutingResponseSchema,
    controlApiPromptDetailResponseSchema,
    controlApiPromptVersionResponseSchema,
    controlApiPromptVersionsResponseSchema,
    controlApiPromptsResponseSchema,
    controlApiSkillContentResponseSchema,
    controlApiSkillsResponseSchema,
    controlApiMcpAppliedResponseSchema,
    controlApiMcpRuntimeResponseSchema,
    controlApiMcpServerPatchOperationOptionsSchema,
    controlApiMcpServerPatchResponseSchema,
    controlApiMcpsResponseSchema,
    controlApiModelsResponseSchema,
    controlApiProviderRoutingUpdateResponseSchema,
    controlApiQualificationResponseSchema,
    controlApiRuntimeResponseSchema,
    controlApiToolsRequestSchema,
    controlApiToolsResponseSchema,
    controlApiWorkspacePatchResponseSchema,
    controlApiWorkspacesResponseSchema,
    delegatedTaskLookupSchema,
    exactGoalId,
    exactTaskId,
    EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID,
    externalWorkspaceAdmissionInputSchema,
    externalWorkspaceAdmissionsStatusSchema,
    externalWorkspaceRevocationInputSchema,
    parseChatgptConversationReference,
    recoveryDiagnosticsReportSchema,
    safeAutoDevelopmentSessionId,
    SESSION_EVENTS_PAGE_DEFAULT,
    SESSION_EVENTS_PAGE_LIMIT,
    SESSION_FLEET_SCAN_LIMIT,
    SESSION_HOOK_DENIAL_WINDOW_DAYS,
    SESSION_ITEMS_PAGE_DEFAULT,
    SESSION_ITEMS_PAGE_LIMIT,
    SESSION_RECENT_LIMIT,
    sessionChangeAttributionReportSchema,
    type SessionDiagnosticsReport,
    sessionDiagnosticsReportSchema,
    sessionFleetScanResponseSchema,
    sessionHookDenialsResponseSchema,
    sessionRecentListResponseSchema,
    workspaceCatalogUpdateInputSchema
} from "@simulatorlife/autodev-core";
import {
    EvaluationRepository,
    EvaluationSourceUnavailableError,
    WorkspaceCatalogConflictError,
    WorkspaceCatalogUnknownWorkspaceError,
    WorkspaceCatalogValidationError,
    RULE_SYNC_COMMAND_HISTORY_MAX_PAGE_SIZE,
    RULE_SYNC_COMMAND_HISTORY_PAGE_SIZE
} from "@simulatorlife/autodev-data";
import { queryChangeAttribution } from "@simulatorlife/autodev-data/diagnostics";
import { Cli, z } from "incur";

import { registerAutoDevelopmentOperationPolicy } from "./policy-metadata.ts";

import { AgentEnablementMutationError, updateAgentEnablement } from "../control-api/agent-mutations.ts";
import { readAgentsCatalog } from "../control-api/agents-catalog.ts";
import {
    defaultCodexHomeForReconciliation,
    readPromptDetail,
    readPromptVersion,
    readPromptVersions,
    readPromptsCatalog
} from "../control-api/prompt-catalog.ts";
import { readControlApiPermissionsView } from "../control-api/permissions-view.ts";
import { readControlApiRoutingView } from "../control-api/routing-view.ts";
import { readSkillContent, readSkillsCatalog } from "../control-api/skill-catalog.ts";
import {
    githubManagedJobAuditResource,
    githubWorkflowAuditResource,
    githubWorkflowsView,
    updateGithubManagedJobPolicy,
    updateGithubWorkflowEnablement
} from "../control-api/github.ts";
import { readHooksCatalog } from "../control-api/hooks-catalog.ts";
import { hooksAppliedView } from "../control-api/hooks-applied.ts";
import { readMcpCatalog } from "../control-api/mcp-catalog.ts";
import { mcpAppliedView } from "../control-api/mcp-applied.ts";
import { mcpRuntimeView } from "../control-api/mcp-runtime.ts";
import { defaultMcpCodexHome, McpServerMutationError, updateMcpServer } from "../control-api/mcp-mutations.ts";
import { auditMutation } from "../control-api/operation-audit.ts";
import { QualificationRunUnavailableError, qualificationView } from "../control-api/qualification.ts";
import { readControlApiRuntimeStatus } from "../control-api/runtime-status.ts";
import { compareSessionInvestigations } from "../mcp/autodev-investigation-compare.ts";
import { type ChatgptBrowserTabDriver, createOpenCliChatgptTabDriver } from "../mcp/chatgpt-browser-turns.ts";
import {
    createChatgptConversationAliasStore,
    diagnosticsVerificationPrompt,
    resolveChatgptConversationAlias,
    verifiedAliasSchema,
    verifyChatgptConversation
} from "../mcp/chatgpt-conversation-aliases.ts";
import {
    applyGatewayOperatorGoalAction,
    getGatewayOperatorGoalLastClear,
    GoalWorkSettlementError,
    readGatewayOperatorGoalStatus
} from "../mcp/chatgpt-goal-operator.ts";
import { type ChatgptGoalOperatorAction, chatgptGoalOperatorClearReceiptSchema } from "../mcp/chatgpt-goals.ts";
import { admitExternalWorkspace, revokeExternalWorkspace } from "../mcp/external-workspace-admission.ts";
import { ExternalWorkspaceAdmissionError, readExternalWorkspaceState, toBindingView } from "../mcp/external-workspace-state.ts";
import { createAutoDevelopmentPlaytestingOperations } from "../playtesting/mcp-main.ts";
import { collectRecoveryDiagnostics } from "../router/recovery-diagnostics.ts";
import { routerRuntimeStatusSchema } from "../router/status.ts";
import { fetchRouterStatus } from "../router/status-client.ts";
import { errorMessage } from "../shared/error-message.ts";
import { mcpGatewayDirectory } from "../shared/local-admission.ts";
import { nativeSessionIdentity } from "../shared/native-session-observation.ts";
import { ProviderRoutingMutationError, providerRoutingUpdateSchema } from "../shared/provider-routing-contract.ts";
import { PROVIDER_CONTROL_CATALOG_RPC_METHOD, providerControlCatalogRpcResponseSchema } from "../shared/provider-catalog-rpc.ts";
import { resolveXacpxOrchestrationSocketPath } from "../shared/xacpx-socket-path.ts";
import { requestXacpxOrchestration, XacpxOrchestrationError } from "../xacpx/orchestration-client.ts";
import {
    AutoDevelopmentDiagnosticsError,
    lookupAutoDevelopmentTaskEvidence,
    readAutoDevelopmentDiagnostics,
    resolveAutoDevelopmentCodexHome
} from "./autodev-diagnostics.ts";
import { readToolsCatalog } from "./tools-catalog.ts";
import {
    applyWorkspaceCatalogUpdate,
    readWorkspaceCatalog,
    workspaceCatalogEntryAuditResource,
    workspaceCatalogUpdateResponse
} from "./workspace-catalog.ts";

const ROLE_ENV = "AUTODEV_AGENT_ROLE";
const WORKSPACE_ENV = "AUTODEV_MCP_WORKSPACE";
const INTERNAL_REPOSITORY_ENV = "AUTODEV_INTERNAL_REPO_ROOT";
const COORDINATOR_ENV = "AUTODEV_XACPX_COORDINATOR_SESSION";
const CHATGPT_GOAL_RECORD_KEY_PATTERN = /^[0-9a-f]{64}$/u;

export const CHATGPT_GOAL_OPERATOR_OPERATION_NAMES = {
    status: "get-chatgpt-goal-status",
    probes: "list-chatgpt-goal-probes",
    lastClear: "get-chatgpt-goal-receipt",
    pause: "pause-chatgpt-goal",
    resume: "resume-chatgpt-goal",
    cancel: "cancel-chatgpt-goal",
    clear: "archive-chatgpt-goal",
    reconcile: "reconcile-chatgpt-goal"
} as const;

export const CHATGPT_GOAL_OPERATOR_MUTATION_OPERATIONS: ReadonlySet<string> = new Set([
    CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.pause,
    CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.resume,
    CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.cancel,
    CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.clear,
    CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.reconcile
]);

/**
The canonical GitHub operations. The identifier of the workflow or managed job
travels in the operation body rather than in the URL, so one operation owns one
request contract on every surface.
*/
export const PROVIDER_ROUTING_OPERATION_NAME = "update-provider-routing" as const;

export const GITHUB_CONTROL_OPERATION_NAMES = {
    workflows: "get-github-workflows",
    workflowEnablement: "update-github-workflow-enablement",
    managedJobEnablement: "update-github-managed-job-enablement"
} as const;

/**
The audit identities of the GitHub mutations. They name the same actions the
retired Control API routes recorded, so an operator's audit history keeps its
meaning after the routes are gone.
*/
export const GITHUB_CONTROL_AUDIT_ACTIONS = {
    workflowEnablement: "patch_github_workflow_enablement",
    managedJobEnablement: "patch_github_managed_job_enablement"
} as const;

export const GITHUB_CONTROL_MUTATION_OPERATIONS: ReadonlySet<string> = new Set([
    GITHUB_CONTROL_OPERATION_NAMES.workflowEnablement,
    GITHUB_CONTROL_OPERATION_NAMES.managedJobEnablement
]);

export interface AutoDevelopmentMcpScope {
    readonly workspace: string;
    readonly coordinatorSession: string;
}

/**
The gateway supplies the role, active workspace and AutoDev checkout root.
This operation set has no authority when it is run outside that exact
repository scope.
*/
export function resolveAutoDevelopmentMcpScope(environment: NodeJS.ProcessEnv = process.env): AutoDevelopmentMcpScope {
    const role = environment[ROLE_ENV]?.trim().toLowerCase();
    if (role !== "orchestrator") throw new Error("The AutoDev MCP is available only to the orchestrator role.");
    const workspace = environment[WORKSPACE_ENV]?.trim();
    const repositoryRoot = environment[INTERNAL_REPOSITORY_ENV]?.trim();
    const coordinatorSession = environment[COORDINATOR_ENV]?.trim();
    if (!workspace || !repositoryRoot || !coordinatorSession) {
        throw new Error("The AutoDev MCP requires a gateway-admitted AutoDev repository coordinator scope.");
    }
    try {
        if (realpathSync(workspace) !== realpathSync(repositoryRoot)) {
            throw new Error("The AutoDev MCP is available only while the AutoDev repository is the active workspace.");
        }
    } catch (error) {
        if (error instanceof Error && error.message.startsWith("The AutoDev MCP")) throw error;
        throw new Error("The AutoDev MCP could not verify the active repository scope.", { cause: error });
    }
    return { workspace, coordinatorSession };
}

const operationBooleanOptionSchema = z
    .union([z.boolean(), z.stringbool({ truthy: ["true"], falsy: ["false"] })])
    .describe("A boolean option; HTTP query values use true or false.");

const sessionDiagnosticsOptionsSchema = z
    .object({
        sessionId: z
            .string()
            .trim()
            .refine((value) => safeAutoDevelopmentSessionId(value) !== null, "Enter a valid AutoDev session ID."),
        includeEfficiency: operationBooleanOptionSchema.default(true),
        includeFailures: operationBooleanOptionSchema.default(false),
        allFailures: operationBooleanOptionSchema.default(false),
        includeItems: operationBooleanOptionSchema.default(false),
        itemsLimit: z.coerce.number().int().min(1).max(SESSION_ITEMS_PAGE_LIMIT).default(SESSION_ITEMS_PAGE_DEFAULT),
        itemsOffset: z.coerce.number().int().min(0).max(100_000).default(0),
        includeEvents: operationBooleanOptionSchema.default(false),
        eventsLimit: z.coerce.number().int().min(1).max(SESSION_EVENTS_PAGE_LIMIT).default(SESSION_EVENTS_PAGE_DEFAULT),
        eventsOffset: z.coerce.number().int().min(0).max(100_000).default(0),
        changesLimit: z.coerce.number().int().min(1).max(CHANGE_ATTRIBUTION_PAGE_LIMIT).default(CHANGE_ATTRIBUTION_PAGE_DEFAULT),
        changesOffset: z.coerce.number().int().min(0).max(100_000).default(0),
        threadId: z
            .string()
            .trim()
            .refine((value) => safeAutoDevelopmentSessionId(value) !== null, "Enter a valid AutoDev thread ID.")
            .optional(),
        taskScope: z
            .string()
            .trim()
            .refine((value) => exactTaskId(value) !== null, "Enter a valid delegated task ID.")
            .optional(),
        offline: operationBooleanOptionSchema.default(false)
    })
    .strict();

const recentSessionsOptionsSchema = z
    .object({ limit: z.coerce.number().int().min(1).max(SESSION_RECENT_LIMIT).default(SESSION_RECENT_LIMIT) })
    .strict();

const fleetSessionScanOptionsSchema = z.object({ limit: z.coerce.number().int().min(1).max(SESSION_FLEET_SCAN_LIMIT).default(10) }).strict();

const hookDenialsOptionsSchema = z.object({ sinceDays: z.coerce.number().int().min(1).max(SESSION_HOOK_DENIAL_WINDOW_DAYS).default(7) }).strict();

const chatgptConversationIdOptionSchema = z
    .string()
    .trim()
    .min(1)
    .refine(
        (value) => parseChatgptConversationReference(value)?.kind === "conversation",
        "Enter a ChatGPT conversation UUID or a supported chatgpt.com conversation URL."
    )
    .transform((value) => {
        const reference = parseChatgptConversationReference(value);
        return reference?.kind === "conversation" ? reference.uuid : value;
    });

const chatgptConversationLookupOptionsSchema = z.object({ conversationId: chatgptConversationIdOptionSchema }).strict();

const recoveryDiagnosticsOptionsSchema = z.object({ dirtyOnly: operationBooleanOptionSchema.default(false) }).strict();

const delegatedTaskLookupOptionsSchema = z
    .object({
        taskId: z
            .string()
            .trim()
            .refine((value) => exactTaskId(value) !== null, "Enter a valid delegated task ID.")
    })
    .strict();

const MAX_MULTI_VALUE_FILTER = 32;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

function normalizeAttributionTimestamp(raw: string, boundary: "start" | "end"): string {
    const normalized = DATE_ONLY_PATTERN.test(raw) ? `${raw}${boundary === "end" ? "T23:59:59.999Z" : "T00:00:00.000Z"}` : raw;
    return new Date(Date.parse(normalized)).toISOString();
}

function attributionTimestampSchema(name: string, boundary: "start" | "end") {
    return z
        .string()
        .trim()
        .optional()
        .refine(
            (value) =>
                value === undefined ||
                value === "" ||
                Number.isFinite(
                    Date.parse(DATE_ONLY_PATTERN.test(value) ? `${value}${boundary === "end" ? "T23:59:59.999Z" : "T00:00:00.000Z"}` : value)
                ),
            `The ${name} parameter must be a valid ISO timestamp.`
        )
        .transform((value) => (value === undefined || value === "" ? undefined : normalizeAttributionTimestamp(value, boundary)));
}

function attributionFilterListSchema(maxLength: number) {
    return z
        .union([
            z
                .string()
                .max(maxLength * MAX_MULTI_VALUE_FILTER)
                .describe("Comma-separated list of values."),
            z.array(z.string()).max(MAX_MULTI_VALUE_FILTER)
        ])
        .optional()
        .transform((value) =>
            value === undefined
                ? undefined
                : [...new Set((Array.isArray(value) ? value : value.split(",")).map((item) => item.trim()).filter(Boolean))]
        )
        .pipe(z.array(z.string().min(1).max(maxLength)).max(MAX_MULTI_VALUE_FILTER).optional());
}

const changeAttributionOptionsSchema = z
    .object({
        sessionId: z
            .string()
            .trim()
            .refine((value) => safeAutoDevelopmentSessionId(value) !== null, "Enter a valid AutoDev session ID.")
            .optional(),
        taskId: z
            .string()
            .trim()
            .refine((value) => exactTaskId(value) !== null, "Enter a valid delegated task ID.")
            .optional(),
        goalId: z
            .string()
            .trim()
            .refine((value) => exactGoalId(value) !== null, "Enter a valid AutoDev goal ID.")
            .optional(),
        workspace: attributionFilterListSchema(100),
        role: attributionFilterListSchema(64),
        provider: attributionFilterListSchema(64),
        model: attributionFilterListSchema(128),
        since: attributionTimestampSchema("since", "start"),
        until: attributionTimestampSchema("until", "end"),
        limit: z.coerce.number().int().min(1).max(CHANGE_ATTRIBUTION_PAGE_LIMIT).default(CHANGE_ATTRIBUTION_PAGE_DEFAULT),
        offset: z.coerce.number().int().min(0).max(100_000).default(0)
    })
    .strict()
    .refine(({ since, until }) => since === undefined || until === undefined || Date.parse(since) <= Date.parse(until), {
        message: "The since parameter must not be after until.",
        path: ["since"]
    });

const nativeChatgptSessionIdSchema = z.string().regex(/^native:chatgpt:[0-9a-f]{24}$/u);
const conversationSessionIdSchema = z.union([z.string().uuid(), nativeChatgptSessionIdSchema]);
const chatgptConversationAliasesOutputSchema = z.array(verifiedAliasSchema.extend({ sessionId: conversationSessionIdSchema.nullable() }).strict());
const beginChatgptConversationVerificationOptionsSchema = registerAutoDevelopmentOperationPolicy(
    z
        .object({
            conversationId: chatgptConversationIdOptionSchema,
            submit: operationBooleanOptionSchema.default(false)
        })
        .strict(),
    { requiredRole: "operator", maxRequestBodyBytes: 8192 }
);
const manualChatgptConversationVerificationSchema = z
    .object({
        mode: z.literal("manual"),
        verificationId: z.string().uuid(),
        browserConversationId: z.string().uuid(),
        challenge: z.string().min(16).max(128),
        expiresAt: z.iso.datetime(),
        prompt: z.string().min(1).max(1000)
    })
    .strict();
const explicitTabChatgptConversationVerificationSchema = z
    .object({
        mode: z.literal("explicit_tab"),
        verificationId: z.string().uuid(),
        browserConversationId: z.string().uuid(),
        expiresAt: z.iso.datetime(),
        submitted: z.boolean()
    })
    .strict();
const chatgptConversationVerificationOutputSchema = z.discriminatedUnion("mode", [
    manualChatgptConversationVerificationSchema,
    explicitTabChatgptConversationVerificationSchema
]);
const resolvedConversationLookupSchema = z
    .object({
        status: z.literal("resolved"),
        sessionId: conversationSessionIdSchema
    })
    .strict();
const unresolvedConversationLookupSchema = z.object({ status: z.literal("unresolved") }).strict();
const conflictingConversationLookupSchema = z.object({ status: z.literal("conflict") }).strict();
const chatgptConversationLookupOutputSchema = z.union([
    resolvedConversationLookupSchema,
    unresolvedConversationLookupSchema,
    conflictingConversationLookupSchema
]);

const READ_ONLY_MCP_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
};

const ROUTING_UPDATE_MCP_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
};

const OPERATOR_MUTATION_MCP_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false
};

export type AutoDevelopmentDiagnosticsQuery =
    | ({ readonly kind: "session" } & z.output<typeof sessionDiagnosticsOptionsSchema>)
    | ({ readonly kind: "recent" } & z.output<typeof recentSessionsOptionsSchema>)
    | ({ readonly kind: "scan" } & z.output<typeof fleetSessionScanOptionsSchema>)
    | ({ readonly kind: "hooks" } & z.output<typeof hookDenialsOptionsSchema>);

export interface AutoDevelopmentOperationsOptions {
    readonly environment?: NodeJS.ProcessEnv;
    readonly request?: typeof requestXacpxOrchestration;
    readonly diagnostics?: (query: AutoDevelopmentDiagnosticsQuery, options?: { readonly environment?: NodeJS.ProcessEnv }) => Promise<unknown>;
    readonly evaluationRepository?: Pick<EvaluationRepository, "listEvaluations">;
    readonly operatorActor?: string | null;
    readonly chatgptBrowserTabDriver?: () => ChatgptBrowserTabDriver;
    readonly playtestingOptions?: NonNullable<Parameters<typeof createAutoDevelopmentPlaytestingOperations>[0]["overrides"]>;
}

const nullableString = z.string().nullable();
const providerPrioritySchema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal("auto"), z.literal("disabled")]).nullable();
const providerSelectionSchema = z
    .object({
        provider: z.string(),
        model: nullableString,
        reasoningEffort: nullableString
    })
    .nullable();
const rolePrioritySchema = z.object({ configured: providerPrioritySchema, effectiveGroup: z.number().nullable() }).strict();
const providerPrioritiesSchema = z.object({ orchestrator: rolePrioritySchema, subagent: rolePrioritySchema }).strict();
const assignedProviderModelSchema = z
    .object({
        model: nullableString,
        modelSource: z.string(),
        reasoningEffort: nullableString
    })
    .strict();
const effectiveProviderModelSchema = z
    .object({
        model: z.string(),
        reasoningEffort: nullableString,
        selected: z.boolean()
    })
    .nullable();
const providerEligibilitySchema = z.object({ status: z.string(), reason: z.string().nullable(), detail: z.string().nullable() }).strict();
const providerModelRecordSchema = z.record(z.string(), z.unknown());
const providerDiscoverySchema = z.object({ status: z.string(), models: z.array(providerModelRecordSchema) }).strict();
const providerLimitsSchema = z.record(z.string(), z.unknown()).nullable();
const providerCapacitySchema = z
    .object({
        maxConcurrentRequests: z.number().nullable(),
        limits: providerLimitsSchema
    })
    .strict();
const providerInventoryItemSchema = z
    .object({
        id: z.string(),
        enabled: z.boolean(),
        enabledForScope: z.boolean(),
        priorities: providerPrioritiesSchema,
        assigned: assignedProviderModelSchema,
        effective: effectiveProviderModelSchema,
        eligibility: providerEligibilitySchema,
        discovery: providerDiscoverySchema,
        capacity: providerCapacitySchema,
        modelApi: z.unknown().nullable()
    })
    .strict();
const providerInventorySchema = z
    .object({
        observedAt: z.string(),
        role: z.string(),
        scope: z.enum(["orchestrator", "subagent"]),
        roleEnabled: z.boolean(),
        selection: providerSelectionSchema,
        providers: z.array(providerInventoryItemSchema)
    })
    .strict();
const providerRoutingUpdateOutputSchema = z.union([providerInventorySchema, controlApiProviderRoutingUpdateResponseSchema]);

const metricNames = ["toolCalls", "tokens", "filesRead", "repeatedReads", "searches", "repeatedSearches", "ccc", "cgc", "lsp"] as const;
const metricNameSchema = z.enum(metricNames);
const metricSummarySchema = z
    .object({
        observed: z.number().int().nonnegative(),
        missing: z.number().int().nonnegative(),
        unavailableThreads: z.number().int().nonnegative(),
        total: z.number().nullable(),
        mean: z.number().nullable()
    })
    .strict();
const investigationSummarySchema = z
    .object({
        threads: z.number().int().nonnegative(),
        observedThreads: z.number().int().nonnegative(),
        unavailableThreads: z.number().int().nonnegative(),
        metrics: z.record(metricNameSchema, metricSummarySchema)
    })
    .strict();
const investigationMetricDeltaSchema = z.object({ total: z.number().nullable(), mean: z.number().nullable() }).strict();
const investigationComparisonSchema = z
    .object({
        note: z.string(),
        before: investigationSummarySchema,
        after: investigationSummarySchema,
        deltas: z.record(metricNameSchema, investigationMetricDeltaSchema)
    })
    .strict();

const chatgptGoalProbeListOutputSchema = z.strictObject({
    probes: chatgptGoalProbeEvidenceListSchema
});
const chatgptGoalLastClearOutputSchema = z.strictObject({
    receipt: chatgptGoalOperatorClearReceiptSchema.nullable()
});
const chatgptGoalRecordMutationOptionsSchema = registerAutoDevelopmentOperationPolicy(
    chatgptGoalOperatorMutationSchema.options[0].omit({ action: true }),
    { requiredRole: "operator", maxRequestBodyBytes: 32_768 }
);
const chatgptGoalReconcileOptionsSchema = registerAutoDevelopmentOperationPolicy(
    chatgptGoalOperatorMutationSchema.options[1].omit({ action: true }),
    { requiredRole: "operator", maxRequestBodyBytes: 32_768 }
);

function readChatgptGoalStatus(environment: NodeJS.ProcessEnv): z.output<typeof chatgptGoalsStatusSchema> {
    try {
        return readGatewayOperatorGoalStatus(resolveAutoDevelopmentCodexHome(environment));
    } catch {
        throw new AutoDevelopmentDiagnosticsError("autodev_chatgpt_goals_unavailable", "ChatGPT goal state is unavailable or invalid.");
    }
}

function requireChatgptGoalOperator(operatorActor: string | null | undefined): void {
    if (!operatorActor?.trim()) {
        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_forbidden", "ChatGPT goal controls require an operator.");
    }
}

function chatgptGoalOperatorTarget(options: z.output<typeof chatgptGoalRecordMutationOptionsSchema>): {
    readonly recordKey: string;
    readonly expectedRevision: number;
    readonly reason?: string;
} {
    return {
        recordKey: options.recordKey,
        expectedRevision: options.expectedRevision,
        ...(options.reason !== undefined && { reason: options.reason })
    };
}

function applyChatgptGoalOperatorAction(
    environment: NodeJS.ProcessEnv,
    operatorActor: string | null | undefined,
    action: ChatgptGoalOperatorAction
): z.output<typeof chatgptGoalsStatusSchema> {
    requireChatgptGoalOperator(operatorActor);
    const codexHome = resolveAutoDevelopmentCodexHome(environment);
    try {
        applyGatewayOperatorGoalAction(codexHome, action);
    } catch (error) {
        const message = errorMessage(error);
        const conflict = error instanceof GoalWorkSettlementError || message.includes("revision changed") || message.includes("busy");
        const code = conflict
            ? "autodev_chatgpt_goal_conflict"
            : message.includes("not found")
              ? "autodev_chatgpt_goal_not_found"
              : "autodev_chatgpt_goal_action_invalid";
        throw new AutoDevelopmentDiagnosticsError(code, message);
    }
    return readChatgptGoalStatus(environment);
}

type OperationErrorContext = {
    readonly error: (options: { readonly code: string; readonly message: string }) => never;
};

async function execute<T>(context: OperationErrorContext, operation: () => Promise<T> | T): Promise<T> {
    try {
        return await operation();
    } catch (error) {
        return context.error({
            code:
                error instanceof ProviderRoutingMutationError || error instanceof AutoDevelopmentDiagnosticsError
                    ? error.code
                    : error instanceof ExternalWorkspaceAdmissionError
                      ? `autodev_external_workspace_${error.code}`
                      : "autodev_operation_failed",
            message: errorMessage(error)
        });
    }
}

function externalWorkspaceAdmissionsView(environment: NodeJS.ProcessEnv): z.output<typeof externalWorkspaceAdmissionsStatusSchema> {
    const codexHome = resolveAutoDevelopmentCodexHome(environment);
    try {
        const state = readExternalWorkspaceState(codexHome);
        return externalWorkspaceAdmissionsStatusSchema.parse({
            schema: EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID,
            revision: state.revision,
            bindings: state.bindings.map(toBindingView),
            pending: state.pending
        });
    } catch (error) {
        if (error instanceof ExternalWorkspaceAdmissionError) throw error;
        throw new AutoDevelopmentDiagnosticsError(
            "autodev_external_workspace_admissions_unavailable",
            "External workspace admission state is unavailable or invalid."
        );
    }
}

function requireExternalWorkspaceOperator(operatorActor: string | null | undefined): string {
    return requireOperatorActor(operatorActor, "External workspace admission controls require an operator.");
}

/**
The GitHub mutations name the operator that changed a workflow or a managed
job, so they need an identified operator rather than merely an authorized one.
*/
function requireGithubOperator(operatorActor: string | null | undefined): string {
    return requireOperatorActor(operatorActor, "GitHub workflow and managed job controls require an operator.");
}

/**
The role the GitHub read reports its write capabilities for. An unidentified
caller is a viewer: it may read the catalog but never change it.
*/
function githubActorRole(operatorActor: string | null | undefined): "viewer" | "operator" {
    return operatorActor?.trim() ? "operator" : "viewer";
}

function requireOperatorActor(operatorActor: string | null | undefined, message: string): string {
    const actor = operatorActor?.trim();
    if (!actor) {
        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_forbidden", message);
    }
    return actor;
}

function requireChatgptConversationOperator(operatorActor: string | null | undefined): void {
    if (!operatorActor?.trim()) {
        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_forbidden", "ChatGPT conversation identity operations require an operator.");
    }
}

export function createAutoDevelopmentCli({
    environment = process.env,
    request = requestXacpxOrchestration,
    diagnostics = readAutoDevelopmentDiagnostics,
    evaluationRepository = new EvaluationRepository(),
    operatorActor = null,
    chatgptBrowserTabDriver,
    playtestingOptions
}: AutoDevelopmentOperationsOptions = {}) {
    const socketPath = resolveXacpxOrchestrationSocketPath(undefined, environment);
    const playtestingOperations = createAutoDevelopmentPlaytestingOperations({
        environment,
        ...(playtestingOptions !== undefined && { overrides: playtestingOptions })
    });
    let registration: Promise<void> | undefined;

    const registerCoordinator = async (scope: AutoDevelopmentMcpScope): Promise<void> => {
        await request(socketPath, "coordinator.register_external", {
            coordinatorSession: scope.coordinatorSession,
            workspace: scope.workspace
        });
    };

    const ensureCoordinator = async (scope: AutoDevelopmentMcpScope): Promise<void> => {
        registration ??= registerCoordinator(scope);
        const pending = registration;
        try {
            await pending;
        } catch (error) {
            if (registration === pending) registration = undefined;
            throw error;
        }
    };

    const callRouter = async (scope: AutoDevelopmentMcpScope, method: string, parameters: Record<string, unknown>): Promise<unknown> => {
        await ensureCoordinator(scope);
        return request(socketPath, method, parameters);
    };

    const readProviderCatalog = async (scope: AutoDevelopmentMcpScope) =>
        providerControlCatalogRpcResponseSchema.parse(
            await callRouter(scope, PROVIDER_CONTROL_CATALOG_RPC_METHOD, {
                coordinatorSession: scope.coordinatorSession
            })
        );

    const readDiagnostics = async <T extends z.ZodType>(query: AutoDevelopmentDiagnosticsQuery, outputSchema: T): Promise<z.output<T>> => {
        resolveAutoDevelopmentMcpScope(environment);
        return outputSchema.parse(await diagnostics(query, { environment }));
    };

    const operations = Cli.create("operations", {
        description: "AutoDev first-party operations.",
        version: "1.0.0",
        mcp: { name: "autodev", stateless: true, tools: { discovery: "direct" } }
    })
        .command("get-router-status", {
            description: "Read current operational Router status without historical telemetry or routing event bodies.",
            options: z.object({}).strict(),
            output: routerRuntimeStatusSchema,
            mcp: { title: "Get AutoDev Router status", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, async () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    return routerRuntimeStatusSchema.parse(await fetchRouterStatus(environment));
                })
        })
        .command("get-runtime-status", {
            description: "Read the source-backed Runtime lifecycle, concurrency, live activity, and telemetry observation status.",
            options: z.object({}).strict(),
            output: controlApiRuntimeResponseSchema,
            mcp: { title: "Get AutoDev Runtime status", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    return readControlApiRuntimeStatus(Date.now());
                })
        })
        .command("get-qualification-status", {
            description: "Read the last recorded qualification report and whether it is stale for the installed Runtime generation.",
            options: z.object({}).strict(),
            output: controlApiQualificationResponseSchema,
            mcp: { title: "Get AutoDev qualification status", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    try {
                        return controlApiQualificationResponseSchema.parse(
                            qualificationView(resolveAutoDevelopmentCodexHome(environment), environment)
                        );
                    } catch (handlerError) {
                        if (handlerError instanceof QualificationRunUnavailableError) {
                            throw new AutoDevelopmentDiagnosticsError(
                                "autodev_control_qualification_unavailable",
                                "The recorded qualification run is unreadable."
                            );
                        }
                        throw handlerError;
                    }
                })
        })
        .command(CONTROL_API_CONTRACT_OPERATION_NAME, {
            description: "Read the current Control API contract identifier and version.",
            options: z.object({}).strict(),
            output: controlApiContractResponseSchema,
            mcp: { title: "Get AutoDev API contract", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    return controlApiContractResponseSchema.parse(CONTROL_API_CONTRACT);
                })
        })
        .command("get-model-catalog", {
            description: [
                "Read operator-assigned and currently discovered provider models with catalog display names,",
                "enablement, and convergence status."
            ].join(" "),
            options: z.object({}).strict(),
            output: controlApiModelsResponseSchema,
            mcp: { title: "Get AutoDev model catalog", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return controlApiModelsResponseSchema.parse(
                        await callRouter(scope, "provider.model-catalog", {
                            coordinatorSession: scope.coordinatorSession
                        })
                    );
                })
        })
        .command(CONTROL_API_PROVIDERS_OPERATION_NAME, {
            description: "Read the Runtime provider catalog with routing, health, quota, and reconciliation observations.",
            options: z.object({}).strict(),
            output: controlApiProvidersResponseSchema,
            mcp: { title: "Get AutoDev providers", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const catalog = await readProviderCatalog(scope);
                    return controlApiProvidersResponseSchema.parse(catalog.providers);
                })
        })
        .command(CONTROL_API_PROVIDER_MODELS_OPERATION_NAME, {
            description: "Read the Runtime's current provider model discovery snapshots without starting discovery.",
            options: z.object({}).strict(),
            output: controlApiProviderModelsResponseSchema,
            mcp: { title: "Get provider model discovery", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const catalog = await readProviderCatalog(scope);
                    return controlApiProviderModelsResponseSchema.parse(catalog.models);
                })
        })
        .command(CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME, {
            description: "Read the Runtime's latest provider CLI version observations without starting CLI reads.",
            options: z.object({}).strict(),
            output: controlApiProviderVersionsResponseSchema,
            mcp: { title: "Get provider CLI versions", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const catalog = await readProviderCatalog(scope);
                    return controlApiProviderVersionsResponseSchema.parse(catalog.versions);
                })
        })
        .command(CONTROL_API_PERMISSIONS_OPERATION_NAME, {
            description: "Read the canonical permission policy and effective role capability matrix.",
            options: z.object({}).strict(),
            output: controlApiPermissionsResponseSchema,
            mcp: { title: "Get AutoDev permissions", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readControlApiPermissionsView(scope.workspace, defaultCodexHomeForReconciliation(environment));
                })
        })
        .command(CONTROL_API_ROUTING_OPERATION_NAME, {
            description: "Read the current router policy, active routes, cooldowns, and allocation verdicts.",
            options: z.object({}).strict(),
            output: controlApiRoutingResponseSchema,
            mcp: { title: "Get AutoDev routing", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    return readControlApiRoutingView(Date.now());
                })
        })
        .command(CONTROL_API_MCP_CATALOG_OPERATION_NAME, {
            description: "Read the canonical MCP declarations and workspace-scoped gateway trust state.",
            options: z.object({}).strict(),
            output: controlApiMcpsResponseSchema,
            mcp: { title: "Get AutoDev MCP catalog", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readMcpCatalog(scope.workspace, environment);
                })
        })
        .command(CONTROL_API_MCP_RUNTIME_OPERATION_NAME, {
            description: "Read gateway observations of MCP calls, health, in-flight work and native task scopes.",
            options: z.object({}).strict(),
            output: controlApiMcpRuntimeResponseSchema,
            mcp: { title: "Get MCP runtime observations", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) => execute({ error }, () => mcpRuntimeView(resolveAutoDevelopmentCodexHome(environment)))
        })
        .command(CONTROL_API_MCP_APPLIED_OPERATION_NAME, {
            description: "Read the MCP launch configuration the Runtime applied, with its reconciliation against the canonical declaration.",
            options: z.object({}).strict(),
            output: controlApiMcpAppliedResponseSchema,
            mcp: { title: "Get applied MCP configuration", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return mcpAppliedView(scope.workspace, resolveAutoDevelopmentCodexHome(environment));
                })
        })
        .command(CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME, {
            description: [
                "Update one MCP server's launch configuration in the canonical declaration using a compare-and-swap on its revision.",
                "The Runtime applies the projection and reconciles the shared gateway before returning the resulting state. Requires an operator."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(controlApiMcpServerPatchOperationOptionsSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 4096
            }),
            output: controlApiMcpServerPatchResponseSchema,
            mcp: operatorActor ? { title: "Update an MCP server", annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Updating the canonical MCP declaration requires an operator.");
                    try {
                        return await updateMcpServer({
                            repositoryRoot: scope.workspace,
                            codexHome: defaultMcpCodexHome(environment),
                            ...(environment.HOME !== undefined && { home: environment.HOME.trim() }),
                            actor,
                            request: options
                        });
                    } catch (handlerError) {
                        if (handlerError instanceof McpServerMutationError) {
                            throw new AutoDevelopmentDiagnosticsError(handlerError.code, handlerError.message);
                        }
                        throw handlerError;
                    }
                })
        })
        .command(CONTROL_API_TOOLS_OPERATION_NAME, {
            description: "Read the canonical tool catalog with source authority, role exposure, and source-observation status.",
            options: controlApiToolsRequestSchema,
            output: controlApiToolsResponseSchema,
            mcp: { title: "Get AutoDev tools catalog", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readToolsCatalog(scope.workspace);
                })
        })
        .command(CONTROL_API_AGENTS_OPERATION_NAME, {
            description: "Read configured agent roles, prompt availability, provider eligibility, and Runtime enablement state.",
            options: z.object({}).strict(),
            output: controlApiAgentsResponseSchema,
            mcp: { title: "Get AutoDev agents", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readAgentsCatalog(scope.workspace);
                })
        })
        .command(CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME, {
            description: [
                "Update one Agent's Runtime-owned enablement state using a compare-and-swap on its revision.",
                "The Router persists the mutation before returning its reconciliation state. Requires an operator."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(controlApiAgentEnablementUpdateOptionsSchema, { requiredRole: "operator" }),
            output: controlApiAgentEnablementPatchResponseSchema,
            mcp: operatorActor ? { title: "Update Agent enablement", annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Updating Agent enablement requires an operator.");
                    try {
                        return await updateAgentEnablement(options, actor);
                    } catch (handlerError) {
                        if (handlerError instanceof AgentEnablementMutationError) {
                            throw new AutoDevelopmentDiagnosticsError(handlerError.code, handlerError.message);
                        }
                        throw handlerError;
                    }
                })
        })
        .command(CONTROL_API_HOOKS_OPERATION_NAME, {
            description: "Read the canonical hook declaration for the Runtime-managed Codex target.",
            options: z.object({}).strict(),
            output: controlApiHooksResponseSchema,
            mcp: { title: "Get AutoDev hooks", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readHooksCatalog(scope.workspace);
                })
        })
        .command(CONTROL_API_HOOKS_APPLIED_OPERATION_NAME, {
            description: "Read the Codex hook projection the Runtime applied alongside its canonical declaration.",
            options: z.object({}).strict(),
            output: controlApiHooksAppliedResponseSchema,
            mcp: { title: "Get applied AutoDev hooks", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return hooksAppliedView(scope.workspace, resolveAutoDevelopmentCodexHome(environment));
                })
        })
        .command(CONTROL_API_PROMPTS_OPERATION_NAME, {
            description: "Read the canonical RuleSync prompt collection.",
            options: z.object({}).strict(),
            output: controlApiPromptsResponseSchema,
            mcp: { title: "Get AutoDev prompts", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readPromptsCatalog(scope.workspace);
                })
        })
        .command(CONTROL_API_PROMPT_DETAIL_OPERATION_NAME, {
            description: "Read one canonical command or role prompt with its current Runtime projection state.",
            options: z
                .object({
                    name: z
                        .string()
                        .regex(/^[A-Za-z0-9._-]{1,128}$/u)
                        .describe("Canonical command or role prompt name.")
                })
                .strict(),
            output: controlApiPromptDetailResponseSchema,
            mcp: { title: "Get an AutoDev prompt", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const result = readPromptDetail(options.name, scope.workspace, environment);
                    if (result.status === "found") return result.detail;
                    if (result.status === "unknown") {
                        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_unknown_prompt", "Unknown prompt.");
                    }
                    throw new AutoDevelopmentDiagnosticsError(result.code, result.message);
                })
        })
        .command(CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME, {
            description: "List a bounded page of committed versions for one canonical RuleSync command.",
            options: z
                .object({
                    name: z
                        .string()
                        .regex(/^[a-z0-9][a-z0-9-]{0,63}$/u)
                        .describe("Canonical RuleSync command name."),
                    offset: z.coerce.number().int().min(0).default(0).describe("Zero-based history offset."),
                    limit: z.coerce
                        .number()
                        .int()
                        .min(1)
                        .max(RULE_SYNC_COMMAND_HISTORY_MAX_PAGE_SIZE)
                        .default(RULE_SYNC_COMMAND_HISTORY_PAGE_SIZE)
                        .describe("Maximum number of versions to return.")
                })
                .strict(),
            output: controlApiPromptVersionsResponseSchema,
            mcp: { title: "List prompt versions", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const result = readPromptVersions(
                        options.name,
                        {
                            offset: options.offset,
                            limit: options.limit
                        },
                        scope.workspace
                    );
                    if (result.status === "found") return result.detail;
                    throw new AutoDevelopmentDiagnosticsError("autodev_control_api_unknown_prompt", "Unknown prompt.");
                })
        })
        .command(CONTROL_API_PROMPT_VERSION_OPERATION_NAME, {
            description: "Read one immutable committed RuleSync prompt version and its diff.",
            options: z
                .object({
                    name: z
                        .string()
                        .regex(/^[a-z0-9][a-z0-9-]{0,63}$/u)
                        .describe("Canonical RuleSync command name."),
                    versionHash: z
                        .string()
                        .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)
                        .describe("Commit revision containing the version.")
                })
                .strict(),
            output: controlApiPromptVersionResponseSchema,
            mcp: { title: "Get a prompt version", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const result = readPromptVersion(options.name, options.versionHash, scope.workspace);
                    if (result.status === "found") return result.detail;
                    if (result.status === "unknown") {
                        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_unknown_prompt_version", "Unknown committed prompt version.");
                    }
                    throw new AutoDevelopmentDiagnosticsError(result.code, result.message);
                })
        })
        .command(CONTROL_API_SKILLS_OPERATION_NAME, {
            description: "Read canonical RuleSync skills, Runtime install scopes and observed usage.",
            options: z.object({}).strict(),
            output: controlApiSkillsResponseSchema,
            mcp: { title: "Get AutoDev skills", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readSkillsCatalog(scope.workspace, environment);
                })
        })
        .command(CONTROL_API_SKILL_CONTENT_OPERATION_NAME, {
            description: "Read one canonical RuleSync skill source with its current installed-source state.",
            options: z
                .object({
                    name: z
                        .string()
                        .regex(/^[a-z0-9-]{1,64}$/u)
                        .describe("Canonical RuleSync skill name.")
                })
                .strict(),
            output: controlApiSkillContentResponseSchema,
            mcp: { title: "Get AutoDev skill content", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const result = readSkillContent(options.name, scope.workspace, environment);
                    if (result.status === "found") return result.content;
                    throw new AutoDevelopmentDiagnosticsError(result.code, result.message);
                })
        })
        .command(CONTROL_API_EVALUATIONS_OPERATION_NAME, {
            description: "Read a bounded window of retained evaluation results from the telemetry store.",
            options: z.object({}).strict(),
            output: controlApiEvaluationsResponseSchema,
            mcp: { title: "Get AutoDev evaluation results", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, async () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    try {
                        const page = await evaluationRepository.listEvaluations();
                        return controlApiEvaluationsResponseSchema.parse({
                            schema: CONTROL_API_EVALUATIONS_SCHEMA_ID,
                            source: "openlit_evaluation",
                            readOnly: true,
                            totalEvaluations: page.total,
                            truncated: page.total > page.results.length,
                            evaluations: page.results
                        });
                    } catch (handlerError) {
                        if (handlerError instanceof EvaluationSourceUnavailableError) {
                            throw new AutoDevelopmentDiagnosticsError(
                                "autodev_control_evaluations_unavailable",
                                "Evaluation history is unavailable from the telemetry store."
                            );
                        }
                        throw handlerError;
                    }
                })
        })
        .command("list-model-providers", {
            description: [
                "Read current AutoDev Router provider enablement, priorities, assigned and effective models and reasoning effort, discovered models,",
                "eligibility, capacity limits, and model-API host readiness for one role."
            ].join(" "),
            options: z.object({ role: z.string().trim().min(1).optional() }).strict(),
            output: providerInventorySchema,
            mcp: { title: "List AutoDev model providers", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return providerInventorySchema.parse(
                        await callRouter(scope, "provider.list", {
                            coordinatorSession: scope.coordinatorSession,
                            role: options.role ?? "default"
                        })
                    );
                })
        });

    const operationsProviders = operations
        .command(PROVIDER_ROUTING_OPERATION_NAME, {
            description: [
                "Change canonical Router settings for one provider: global enablement, orchestrator or subagent priority, assigned model and reasoning effort,",
                "or a named subagent model. To direct a child task, update the routing policy first, then create and manage it with the XACPX tools."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(providerRoutingUpdateSchema, { requiredRole: "operator" }),
            output: providerRoutingUpdateOutputSchema,
            mcp: { title: "Update AutoDev provider routing", annotations: ROUTING_UPDATE_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    await ensureCoordinator(scope);
                    const routingUpdate = {
                        provider: options.provider.trim(),
                        ...(options.enabled !== undefined && { enabled: options.enabled }),
                        ...(options.scope && { scope: options.scope }),
                        ...(options.agentRole && { agentRole: options.agentRole.trim() }),
                        ...(options.priority !== undefined && { priority: options.priority }),
                        ...(options.model !== undefined && { model: options.model === null ? null : options.model.trim() }),
                        ...(options.reasoningEffort !== undefined && {
                            reasoningEffort: options.reasoningEffort === null ? null : options.reasoningEffort.trim()
                        })
                    };
                    try {
                        return providerRoutingUpdateOutputSchema.parse(
                            await callRouter(scope, "provider.update", {
                                coordinatorSession: scope.coordinatorSession,
                                ...(operatorActor?.trim() && { operatorActor: operatorActor.trim() }),
                                ...routingUpdate
                            })
                        );
                    } catch (routingError) {
                        if (routingError instanceof XacpxOrchestrationError && routingError.code.startsWith("autodev_control_api_")) {
                            throw new ProviderRoutingMutationError(routingError.code, routingError.message);
                        }
                        throw routingError;
                    }
                })
        })
        .command("get-session-diagnostics", {
            description: [
                "Read a bounded, redacted diagnostics report for one session or thread from the Runtime diagnostics engine.",
                "Prompt bodies and credentials are not returned."
            ].join(" "),
            options: sessionDiagnosticsOptionsSchema,
            output: sessionDiagnosticsReportSchema,
            mcp: { title: "Get AutoDev session diagnostics", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const { sessionId, ...queryOptions } = options;
                    return readDiagnostics({ kind: "session", sessionId, ...queryOptions }, sessionDiagnosticsReportSchema);
                })
        });

    const operationsSessions = operationsProviders
        .command("list-recent-sessions", {
            description: "List the newest bounded session summaries from the Runtime diagnostics engine.",
            options: recentSessionsOptionsSchema,
            output: sessionRecentListResponseSchema,
            mcp: { title: "List recent AutoDev sessions", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => readDiagnostics({ kind: "recent", limit: options.limit }, sessionRecentListResponseSchema))
        })
        .command("get-recent-session-scan", {
            description: "Read the bounded fleet diagnostics scan from the Runtime diagnostics engine.",
            options: fleetSessionScanOptionsSchema,
            output: sessionFleetScanResponseSchema,
            mcp: { title: "Scan recent AutoDev sessions", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => readDiagnostics({ kind: "scan", limit: options.limit }, sessionFleetScanResponseSchema))
        });

    const operationsRecovery = operationsSessions
        .command("list-hook-denials", {
            description: "Read the Runtime's PreToolUse denial summary for a bounded number of days.",
            options: hookDenialsOptionsSchema,
            output: sessionHookDenialsResponseSchema,
            mcp: { title: "List recent AutoDev hook denials", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => readDiagnostics({ kind: "hooks", sinceDays: options.sinceDays }, sessionHookDenialsResponseSchema))
        })
        .command("get-recovery-diagnostics", {
            description: "Read retained XACPX coordinator, command lease, and specialized turn recovery evidence.",
            options: recoveryDiagnosticsOptionsSchema,
            output: recoveryDiagnosticsReportSchema,
            mcp: { title: "Read XACPX recovery diagnostics", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    return recoveryDiagnosticsReportSchema.parse(
                        collectRecoveryDiagnostics(resolveAutoDevelopmentCodexHome(environment), options.dirtyOnly)
                    );
                })
        });

    const operationsTaskEvidence = operationsRecovery
        .command("get-delegated-task-lookup", {
            description: "Read the retained, bounded lifecycle evidence for one delegated task.",
            options: delegatedTaskLookupOptionsSchema,
            output: delegatedTaskLookupSchema,
            mcp: { title: "Look up delegated task evidence", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    const lookup = lookupAutoDevelopmentTaskEvidence(options.taskId, resolveAutoDevelopmentCodexHome(environment));
                    try {
                        return delegatedTaskLookupSchema.parse(lookup);
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_task_lookup_unavailable",
                            "Retained coordinator task evidence could not be fully read."
                        );
                    }
                })
        })
        .command("get-change-attribution", {
            description: "Read scoped, privacy-filtered file and commit change attribution evidence.",
            options: changeAttributionOptionsSchema,
            output: sessionChangeAttributionReportSchema,
            mcp: { title: "Read change attribution", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    const root = resolveAutoDevelopmentCodexHome(environment);
                    let taskWindow:
                        | {
                              readonly taskId: string;
                              readonly workerSession: string;
                              readonly startedAt: string | null;
                              readonly endedAt: string | null;
                          }
                        | undefined;
                    if (options.taskId !== undefined) {
                        const lookup = lookupAutoDevelopmentTaskEvidence(options.taskId, root);
                        if (lookup.status === "unresolved") {
                            throw new AutoDevelopmentDiagnosticsError(
                                "autodev_control_api_unknown_task",
                                "No retained delegated task matches this ID."
                            );
                        }
                        if (lookup.status === "conflict") {
                            throw new AutoDevelopmentDiagnosticsError(
                                "autodev_control_api_conflicting_task",
                                "Multiple retained tasks match this ID."
                            );
                        }
                        taskWindow = {
                            taskId: lookup.task.taskId,
                            workerSession: lookup.task.workerSession,
                            startedAt: lookup.task.admittedAt ?? lookup.task.createdAt,
                            endedAt: lookup.task.endedAt
                        };
                    }
                    return sessionChangeAttributionReportSchema.parse(
                        queryChangeAttribution({
                            codexHome: root,
                            ...(options.sessionId !== undefined && { sessionId: options.sessionId }),
                            ...(taskWindow !== undefined && { taskWindow }),
                            ...(options.goalId !== undefined && { goalId: options.goalId }),
                            ...(options.workspace !== undefined && { workspace: options.workspace }),
                            ...(options.role !== undefined && { role: options.role }),
                            ...(options.provider !== undefined && { provider: options.provider }),
                            ...(options.model !== undefined && { model: options.model }),
                            ...(options.since !== undefined && { since: options.since }),
                            ...(options.until !== undefined && { until: options.until }),
                            limit: options.limit,
                            offset: options.offset
                        })
                    );
                })
        });

    return operationsTaskEvidence
        .command("list-workspace-catalog", {
            description: "Read the canonical workspace catalog with configuration health, runtime observations and reconciliation history.",
            options: z.object({}).strict(),
            output: controlApiWorkspacesResponseSchema,
            mcp: { title: "List configured workspaces", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readWorkspaceCatalog(scope.workspace);
                })
        })
        .command("update-workspace-catalog-entry", {
            description: "Update one workspace's canonical configuration using the revision returned by the workspace catalog. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(workspaceCatalogUpdateInputSchema, { requiredRole: "operator" }),
            output: controlApiWorkspacePatchResponseSchema,
            mcp: operatorActor ? { title: "Update a workspace configuration", annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = operatorActor?.trim();
                    if (!actor) {
                        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_forbidden", "Workspace catalog updates require an operator.");
                    }
                    let written: ReturnType<typeof applyWorkspaceCatalogUpdate>;
                    try {
                        written = applyWorkspaceCatalogUpdate(scope.workspace, options);
                    } catch (writeError) {
                        if (writeError instanceof WorkspaceCatalogConflictError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_revision_conflict", writeError.message);
                        }
                        if (writeError instanceof WorkspaceCatalogUnknownWorkspaceError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_unknown", writeError.message);
                        }
                        if (writeError instanceof WorkspaceCatalogValidationError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_invalid_update", writeError.message);
                        }
                        throw writeError;
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: "update_workspace_catalog_entry",
                        resource: workspaceCatalogEntryAuditResource(options.workspaceId),
                        outcome: "ok",
                        changes: { id: options.workspaceId, revision: written.revision }
                    });
                    return workspaceCatalogUpdateResponse(scope.workspace, written);
                })
        })
        .command(GITHUB_CONTROL_OPERATION_NAMES.workflows, {
            description: [
                "Read the GitHub Actions workflow catalog, the observed Actions runtime state, the bounded recent run sample,",
                "the operator write capabilities, and the local scheduler policy for AutoDev-managed jobs."
            ].join(" "),
            options: z.object({}).strict(),
            output: controlApiGithubResponseSchema,
            mcp: { title: "Get GitHub workflows", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return controlApiGithubResponseSchema.parse(
                        await githubWorkflowsView(scope.workspace, { actorRole: githubActorRole(operatorActor) })
                    );
                })
        })
        .command(GITHUB_CONTROL_OPERATION_NAMES.workflowEnablement, {
            description: [
                "Enable or disable one GitHub Actions workflow with a compare-and-swap on its observed state,",
                "and an independent re-read that confirms the resulting state. Requires an operator."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(controlApiGithubWorkflowEnablementUpdateOptionsSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 4096
            }),
            output: controlApiGithubWorkflowEnablementPatchResponseSchema,
            mcp: operatorActor ? { title: "Update GitHub workflow enablement", annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireGithubOperator(operatorActor);
                    const result = await updateGithubWorkflowEnablement(
                        scope.workspace,
                        options.workflowId,
                        { enabled: options.enabled, expectedState: options.expectedState },
                        actor
                    );
                    if (!result.ok) {
                        auditMutation({
                            actor,
                            actorVerified: true,
                            role: "operator",
                            action: GITHUB_CONTROL_AUDIT_ACTIONS.workflowEnablement,
                            resource: githubWorkflowAuditResource(options.workflowId),
                            outcome: result.status === 409 ? "denied" : "error",
                            changes: null,
                            reason: result.code
                        });
                        throw new AutoDevelopmentDiagnosticsError(result.code, result.message);
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: GITHUB_CONTROL_AUDIT_ACTIONS.workflowEnablement,
                        resource: githubWorkflowAuditResource(options.workflowId),
                        outcome: "ok",
                        changes: { workflowId: options.workflowId, enabled: options.enabled, observedState: result.data.observedState }
                    });
                    return controlApiGithubWorkflowEnablementPatchResponseSchema.parse(result.data);
                })
        })
        .command(GITHUB_CONTROL_OPERATION_NAMES.managedJobEnablement, {
            description: [
                "Enable or disable one AutoDev-managed GitHub Actions job in .github/workflows/weights.json",
                "with a compare-and-swap on the policy revision and an independent re-read that confirms the result. Requires an operator."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(controlApiGithubManagedJobUpdateOptionsSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 4096
            }),
            output: controlApiGithubManagedJobPatchResponseSchema,
            mcp: operatorActor ? { title: "Update a GitHub managed job", annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireGithubOperator(operatorActor);
                    const result = updateGithubManagedJobPolicy(
                        scope.workspace,
                        options.jobId,
                        { enabled: options.enabled, expectedRevision: options.expectedRevision },
                        actor
                    );
                    if (!result.ok) {
                        auditMutation({
                            actor,
                            actorVerified: true,
                            role: "operator",
                            action: GITHUB_CONTROL_AUDIT_ACTIONS.managedJobEnablement,
                            resource: githubManagedJobAuditResource(options.jobId),
                            outcome: result.status === 409 ? "denied" : "error",
                            changes: null,
                            reason: result.code
                        });
                        throw new AutoDevelopmentDiagnosticsError(result.code, result.message);
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: GITHUB_CONTROL_AUDIT_ACTIONS.managedJobEnablement,
                        resource: githubManagedJobAuditResource(options.jobId),
                        outcome: "ok",
                        changes: { jobId: options.jobId, enabled: options.enabled, revision: result.data.revision }
                    });
                    return controlApiGithubManagedJobPatchResponseSchema.parse(result.data);
                })
        })
        .command("list-chatgpt-conversation-aliases", {
            description: "List verified ChatGPT conversation identities retained for diagnostics lookup.",
            options: registerAutoDevelopmentOperationPolicy(z.object({}).strict(), { requiredRole: "operator" }),
            output: chatgptConversationAliasesOutputSchema,
            mcp: operatorActor ? { title: "List verified ChatGPT conversation identities", annotations: READ_ONLY_MCP_ANNOTATIONS } : false,
            run: ({ error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    requireChatgptConversationOperator(operatorActor);
                    try {
                        const gatewayDirectory = mcpGatewayDirectory(resolveAutoDevelopmentCodexHome(environment));
                        return chatgptConversationAliasesOutputSchema.parse(
                            createChatgptConversationAliasStore(gatewayDirectory)
                                .list()
                                .map((alias) => ({
                                    ...alias,
                                    sessionId: nativeSessionIdentity({ client: "chatgpt", sessionId: alias.conversationKey })
                                }))
                        );
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_chatgpt_aliases_unavailable",
                            "Verified ChatGPT conversation identities are unreadable or invalid."
                        );
                    }
                })
        })
        .command("begin-chatgpt-conversation-verification", {
            description: [
                "Create a single-use, expiring challenge that verifies read-only diagnostics identity for one ChatGPT conversation.",
                "Set submit to true only to send the challenge in the explicitly selected idle browser tab; it does not enroll the tab for /goal continuation."
            ].join(" "),
            options: beginChatgptConversationVerificationOptionsSchema,
            output: chatgptConversationVerificationOutputSchema,
            mcp: operatorActor ? { title: "Begin ChatGPT conversation verification", annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    requireChatgptConversationOperator(operatorActor);
                    const gatewayDirectory = mcpGatewayDirectory(resolveAutoDevelopmentCodexHome(environment));
                    const aliases = createChatgptConversationAliasStore(gatewayDirectory);
                    if (!options.submit) {
                        try {
                            const verification = aliases.beginVerification(options.conversationId);
                            return manualChatgptConversationVerificationSchema.parse({
                                mode: "manual",
                                ...verification,
                                prompt: diagnosticsVerificationPrompt(verification.challenge)
                            });
                        } catch {
                            throw new AutoDevelopmentDiagnosticsError(
                                "autodev_chatgpt_verification_unavailable",
                                "ChatGPT conversation identity verification is unavailable."
                            );
                        }
                    }
                    try {
                        const verification = await verifyChatgptConversation({
                            aliases,
                            driver: chatgptBrowserTabDriver?.() ?? createOpenCliChatgptTabDriver(),
                            expectedUuid: options.conversationId
                        });
                        return explicitTabChatgptConversationVerificationSchema.parse({
                            mode: "explicit_tab",
                            ...verification
                        });
                    } catch (verificationError) {
                        throw new AutoDevelopmentDiagnosticsError("autodev_chatgpt_verification_failed", errorMessage(verificationError));
                    }
                })
        })
        .command("get-chatgpt-conversation-lookup", {
            description: "Resolve a ChatGPT conversation UUID or supported URL using retained, challenge-verified identity evidence.",
            options: chatgptConversationLookupOptionsSchema,
            output: chatgptConversationLookupOutputSchema,
            mcp: { title: "Look up a verified ChatGPT conversation", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    let result: ChatgptConversationLookup;
                    try {
                        result = resolveChatgptConversationAlias(resolveAutoDevelopmentCodexHome(environment), options.conversationId);
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_chatgpt_lookup_store_unavailable",
                            "Verified ChatGPT enrollment history is unreadable or invalid."
                        );
                    }
                    return chatgptConversationLookupOutputSchema.parse(result);
                })
        })
        .command("get-session-investigation-comparison", {
            description: [
                "Compare observed tool-call, token, file-read, search, and code-context metrics for two sessions.",
                "Missing observations remain missing; the comparison is descriptive and does not establish causation."
            ].join(" "),
            options: z
                .object({
                    beforeSessionId: z.string().trim().min(1),
                    afterSessionId: z.string().trim().min(1)
                })
                .strict(),
            output: investigationComparisonSchema,
            mcp: { title: "Compare session investigation metrics", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const beforeOptions = sessionDiagnosticsOptionsSchema.parse({
                        sessionId: options.beforeSessionId,
                        includeEfficiency: true
                    });
                    const afterOptions = sessionDiagnosticsOptionsSchema.parse({
                        sessionId: options.afterSessionId,
                        includeEfficiency: true
                    });
                    const [before, after] = await Promise.all([
                        readDiagnostics({ kind: "session", ...beforeOptions }, sessionDiagnosticsReportSchema),
                        readDiagnostics({ kind: "session", ...afterOptions }, sessionDiagnosticsReportSchema)
                    ]);
                    const beforeReport = sessionDiagnosticsReportSchema.safeParse(before);
                    const afterReport = sessionDiagnosticsReportSchema.safeParse(after);
                    if (!beforeReport.success || !afterReport.success) {
                        throw new Error("The AutoDev diagnostics API returned an invalid session report.");
                    }
                    return compareSessionInvestigations(beforeReport.data as SessionDiagnosticsReport, afterReport.data as SessionDiagnosticsReport);
                })
        })
        .command("list-external-workspace-admissions", {
            description: "Read the current external conversation workspace bindings and pending admission requests.",
            options: z.object({}).strict(),
            output: externalWorkspaceAdmissionsStatusSchema,
            mcp: { title: "List external workspace admissions", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) => execute({ error }, () => externalWorkspaceAdmissionsView(environment))
        })
        .command("admit-external-workspace", {
            description:
                "Admit a verified external conversation digest to an authorized workspace. Requires an operator and the current admission revision.",
            options: registerAutoDevelopmentOperationPolicy(externalWorkspaceAdmissionInputSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 32_768
            }),
            output: externalWorkspaceAdmissionsStatusSchema,
            mcp: operatorActor ? { title: "Admit an external workspace", annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const admittedBy = requireExternalWorkspaceOperator(operatorActor);
                    const codexHome = resolveAutoDevelopmentCodexHome(environment);
                    admitExternalWorkspace({
                        codexHome,
                        conversationKey: options.conversationKey,
                        role: options.role,
                        workspace: options.workspace,
                        admittedBy,
                        expectedRevision: options.expectedRevision,
                        ...(options.rebind !== undefined && { rebind: options.rebind })
                    });
                    return externalWorkspaceAdmissionsView(environment);
                })
        })
        .command("revoke-external-workspace", {
            description: "Revoke an external conversation workspace binding. Requires an operator and the current admission revision.",
            options: registerAutoDevelopmentOperationPolicy(externalWorkspaceRevocationInputSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 32_768
            }),
            output: externalWorkspaceAdmissionsStatusSchema,
            mcp: operatorActor ? { title: "Revoke an external workspace", annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    requireExternalWorkspaceOperator(operatorActor);
                    const codexHome = resolveAutoDevelopmentCodexHome(environment);
                    revokeExternalWorkspace({
                        codexHome,
                        conversationKey: options.conversationKey,
                        role: options.role,
                        expectedRevision: options.expectedRevision
                    });
                    return externalWorkspaceAdmissionsView(environment);
                })
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.status, {
            description: "Read the global ChatGPT goal status and list, including verified workspace bindings and settlement evidence.",
            options: z.object({}).strict(),
            output: chatgptGoalsStatusSchema,
            mcp: { title: "Get global ChatGPT goal status", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) => execute({ error }, () => readChatgptGoalStatus(environment))
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.probes, {
            description: "Read recent ChatGPT goal diagnostic probe evidence.",
            options: z.object({}).strict(),
            output: chatgptGoalProbeListOutputSchema,
            mcp: { title: "List ChatGPT goal probes", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => chatgptGoalProbeListOutputSchema.parse({ probes: readChatgptGoalStatus(environment).diagnosticProbes }))
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.lastClear, {
            description: "Read the last operator clear receipt for one ChatGPT goal record.",
            options: z.strictObject({ recordKey: z.string().regex(CHATGPT_GOAL_RECORD_KEY_PATTERN) }),
            output: chatgptGoalLastClearOutputSchema,
            mcp: { title: "Get ChatGPT goal clear receipt", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    try {
                        return chatgptGoalLastClearOutputSchema.parse({
                            receipt: getGatewayOperatorGoalLastClear(resolveAutoDevelopmentCodexHome(environment), options.recordKey)
                        });
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_chatgpt_goals_unavailable",
                            "ChatGPT goal state is unavailable or invalid."
                        );
                    }
                })
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.pause, {
            description: "Pause a ChatGPT goal at its expected revision. Requires an operator.",
            options: chatgptGoalRecordMutationOptionsSchema,
            output: chatgptGoalsStatusSchema,
            mcp: operatorActor ? { title: "Pause a ChatGPT goal", annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, { action: "pause", ...chatgptGoalOperatorTarget(options) })
                )
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.resume, {
            description: "Resume a ChatGPT goal at its expected revision after verifying settled workspace work. Requires an operator.",
            options: chatgptGoalRecordMutationOptionsSchema,
            output: chatgptGoalsStatusSchema,
            mcp: operatorActor ? { title: "Resume a ChatGPT goal", annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, { action: "resume", ...chatgptGoalOperatorTarget(options) })
                )
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.cancel, {
            description: "Cancel a ChatGPT goal at its expected revision. Requires an operator.",
            options: chatgptGoalRecordMutationOptionsSchema,
            output: chatgptGoalsStatusSchema,
            mcp: operatorActor ? { title: "Cancel a ChatGPT goal", annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, { action: "cancel", ...chatgptGoalOperatorTarget(options) })
                )
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.clear, {
            description: "Clear a settled ChatGPT goal with a settlement note at its expected revision. Requires an operator.",
            options: chatgptGoalRecordMutationOptionsSchema,
            output: chatgptGoalsStatusSchema,
            mcp: operatorActor ? { title: "Clear a ChatGPT goal", annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, { action: "clear", ...chatgptGoalOperatorTarget(options) })
                )
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.reconcile, {
            description: "Reconcile an ambiguous ChatGPT goal continuation dispatch at its expected revision. Requires an operator.",
            options: chatgptGoalReconcileOptionsSchema,
            output: chatgptGoalsStatusSchema,
            mcp: operatorActor ? { title: "Reconcile a ChatGPT goal dispatch", annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, {
                        action: "reconcile_ambiguous",
                        ...chatgptGoalOperatorTarget(options),
                        dispatchId: options.dispatchId,
                        outcome: options.outcome
                    })
                )
        })
        .command(playtestingOperations);
}
