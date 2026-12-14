import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
    assertWorkspacePlaytestApproval,
    assertWorkspaceVisualPlaytestTargetApproval,
    CHANGE_ATTRIBUTION_PAGE_DEFAULT,
    CHANGE_ATTRIBUTION_PAGE_LIMIT,
    CHATGPT_GOALS_CONTROL_PATH,
    type ChatgptConversationLookup,
    chatgptGoalOperatorMutationSchema,
    chatgptGoalProbeEvidenceListSchema,
    chatgptGoalsStatusSchema,
    chatgptTunnelMutationSchema,
    chatgptTunnelStatusSchema,
    CONTROL_API_AGENT_DETAIL_OPERATION_NAME,
    CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_AGENTS_OPERATION_NAME,
    CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME,
    CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME,
    CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME,
    CONTROL_API_CONTRACT,
    CONTROL_API_CONTRACT_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_SCHEMA_ID,
    CONTROL_API_HOOKS_APPLIED_OPERATION_NAME,
    CONTROL_API_HOOKS_OPERATION_NAME,
    CONTROL_API_MCP_APPLIED_OPERATION_NAME,
    CONTROL_API_MCP_CATALOG_OPERATION_NAME,
    CONTROL_API_MCP_RUNTIME_OPERATION_NAME,
    CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME,
    CONTROL_API_MCP_TOOL_INVENTORY_OPERATION_NAME,
    CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID,
    CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_PERMISSIONS_OPERATION_NAME,
    CONTROL_API_PROMPT_DETAIL_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSION_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROMPTS_OPERATION_NAME,
    CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_MODELS_OPERATION_NAME,
    CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME,
    CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_RESET_OPERATION_NAME,
    CONTROL_API_ROUTING_OPERATION_NAME,
    CONTROL_API_SEARCH_OPERATION_NAME,
    CONTROL_API_SKILL_CONTENT_OPERATION_NAME,
    CONTROL_API_SKILLS_OPERATION_NAME,
    CONTROL_API_TOOLS_OPERATION_NAME,
    CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_APPROVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_GET_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_REVOKE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_SCHEMA_ID,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_APPROVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_REVOKE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_LIST_OPERATION_NAME,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_SCHEMA_ID,
    CONTROL_API_WORKSPACES_OPERATION_NAME,
    controlApiAgentDetailOptionsSchema,
    controlApiAgentDetailResponseSchema,
    controlApiAgentEnablementPatchResponseSchema,
    controlApiAgentEnablementUpdateOptionsSchema,
    controlApiAgentsResponseSchema,
    controlApiConcurrencyUpdateOptionsSchema,
    controlApiConcurrencyUpdateResponseSchema,
    controlApiContractResponseSchema,
    controlApiEvaluationsResponseSchema,
    controlApiGithubManagedJobPatchResponseSchema,
    controlApiGithubManagedJobUpdateOptionsSchema,
    controlApiGithubResponseSchema,
    controlApiGithubWorkflowEnablementPatchResponseSchema,
    controlApiGithubWorkflowEnablementUpdateOptionsSchema,
    controlApiHooksAppliedResponseSchema,
    controlApiHooksResponseSchema,
    controlApiMcpAppliedResponseSchema,
    controlApiMcpRuntimeResponseSchema,
    controlApiMcpServerPatchOperationOptionsSchema,
    controlApiMcpServerPatchResponseSchema,
    type ControlApiMcpsResponse,
    controlApiMcpsResponseSchema,
    type ControlApiMcpToolInventoryResponse,
    controlApiMcpToolInventoryResponseSchema,
    controlApiModelEnablementUpdateOptionsSchema,
    controlApiModelPatchResponseSchema,
    controlApiModelsResponseSchema,
    controlApiPermissionsResponseSchema,
    controlApiPromptDetailResponseSchema,
    controlApiPromptsResponseSchema,
    controlApiPromptVersionResponseSchema,
    controlApiPromptVersionsResponseSchema,
    controlApiProviderCheckOptionsSchema,
    controlApiProviderCheckResponseSchema,
    controlApiProviderHostPatchResponseSchema,
    controlApiProviderHostUpdateOptionsSchema,
    controlApiProviderLimitsPatchResponseSchema,
    controlApiProviderLimitsUpdateOptionsSchema,
    controlApiProviderModelsResponseSchema,
    controlApiProviderRoutingUpdateResponseSchema,
    controlApiProvidersResetRequestSchema,
    controlApiProvidersResetResponseSchema,
    controlApiProvidersResponseSchema,
    controlApiProviderVersionsResponseSchema,
    controlApiQualificationResponseSchema,
    controlApiRoutingResponseSchema,
    controlApiRuntimeResponseSchema,
    controlApiSearchQuerySchema,
    controlApiSearchResponseSchema,
    controlApiSkillContentResponseSchema,
    controlApiSkillsResponseSchema,
    controlApiToolsRequestSchema,
    controlApiToolsResponseSchema,
    controlApiWorkspaceCatalogRemoveResponseSchema,
    controlApiWorkspaceCatalogUpsertResponseSchema,
    controlApiWorkspacePatchResponseSchema,
    controlApiWorkspacesResponseSchema,
    delegatedTaskLookupSchema,
    exactGoalId,
    exactTaskId,
    EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID,
    externalWorkspaceAdmissionInputSchema,
    externalWorkspaceAdmissionsStatusSchema,
    externalWorkspaceRevocationInputSchema,
    MCP_TOOL_INVENTORY_MAX_ROLES,
    mcpToolInventoryOptionsSchema,
    type McpToolInventoryRole,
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
    WORKSPACE_PLAYTEST_APPROVAL_SCHEMA,
    WORKSPACE_VISUAL_PLAYTEST_TARGET_SCHEMA,
    workspaceCatalogRemoveInputSchema,
    workspaceCatalogUpdateInputSchema,
    workspaceCatalogUpsertInputSchema,
    type WorkspacePlaytestApproval,
    workspacePlaytestApprovalApproveInputSchema,
    workspacePlaytestApprovalGetInputSchema,
    workspacePlaytestApprovalRevokeInputSchema,
    controlApiWorkspacePlaytestApprovalResponseSchema,
    type WorkspaceVisualPlaytestTargetApproval,
    workspaceVisualPlaytestTargetApproveInputSchema,
    workspaceVisualPlaytestTargetRevokeInputSchema,
    workspaceVisualPlaytestTargetsListInputSchema,
    controlApiWorkspaceVisualPlaytestTargetsResponseSchema
} from "@simulatorlife/autodev-core";
import {
    EvaluationRepository,
    EvaluationSourceUnavailableError,
    RULE_SYNC_COMMAND_HISTORY_MAX_PAGE_SIZE,
    RULE_SYNC_COMMAND_HISTORY_PAGE_SIZE,
    WorkspaceCatalogConflictError,
    WorkspaceCatalogUnknownWorkspaceError,
    WorkspaceCatalogValidationError
} from "@simulatorlife/autodev-data";
import { queryChangeAttribution } from "@simulatorlife/autodev-data/diagnostics";
import {
    WorkspacePlaytestApprovalConflictError,
    WorkspacePlaytestApprovalRepository,
    WorkspaceVisualPlaytestTargetConflictError,
    WorkspaceVisualPlaytestTargetRepository
} from "@simulatorlife/autodev-data/workspaces";
import { chatgptTunnelStatus, dependencyEnvironment } from "@simulatorlife/autodev-runtime/platform";
import { Cli, z } from "incur";

import { AgentEnablementMutationError, updateAgentEnablement } from "../control-api/agent-mutations.ts";
import {
    AGENT_ENABLEMENT_AUDIT_ACTION,
    AGENT_ENABLEMENT_AUDIT_RESOURCE,
    agentAuditResource,
    readAgentDetail,
    readAgentsCatalog
} from "../control-api/agents-catalog.ts";
import {
    CONCURRENCY_UPDATE_AUDIT_ACTION,
    CONCURRENCY_UPDATE_AUDIT_RESOURCE,
    ConcurrencyMutationError,
    updateRuntimeConcurrency
} from "../control-api/concurrency-mutations.ts";
import {
    GITHUB_CONTROL_AUDIT_RESOURCE,
    GITHUB_CONTROL_ERROR_STATUS,
    githubManagedJobAuditResource,
    githubWorkflowAuditResource,
    githubWorkflowsView,
    updateGithubManagedJobPolicy,
    updateGithubWorkflowEnablement
} from "../control-api/github.ts";
import { hooksAppliedView, readHooksCatalog } from "../control-api/hooks-applied.ts";
import { mcpAppliedView } from "../control-api/mcp-applied.ts";
import { readMcpCatalog } from "../control-api/mcp-catalog.ts";
import {
    defaultMcpCodexHome,
    MCP_SERVER_MUTATION_AUDIT_ACTION,
    MCP_SERVER_MUTATION_AUDIT_RESOURCE,
    mcpServerMutationAuditResource,
    McpServerMutationError,
    updateMcpServer
} from "../control-api/mcp-mutations.ts";
import { mcpRuntimeView } from "../control-api/mcp-runtime.ts";
import { MODEL_ENABLEMENT_AUDIT_ACTION, MODEL_ENABLEMENT_AUDIT_RESOURCE, modelResource } from "../control-api/model-catalog.ts";
import { ModelEnablementMutationError, updateModelEnablement } from "../control-api/model-mutations.ts";
import { auditMutation } from "../control-api/operation-audit.ts";
import { readControlApiPermissionsView } from "../control-api/permissions-view.ts";
import {
    defaultCodexHomeForReconciliation,
    readPromptDetail,
    readPromptsCatalog,
    readPromptVersion,
    readPromptVersions
} from "../control-api/prompt-catalog.ts";
import {
    PROVIDER_CONTROL_AUDIT_ACTIONS,
    providerControlOperationAuditResource,
    resetProviderSettings,
    runProviderCheck,
    updateProviderHost,
    updateProviderLimits
} from "../control-api/provider-routing-mutations.ts";
import { QualificationRunUnavailableError, qualificationView } from "../control-api/qualification.ts";
import { readControlApiRoutingView } from "../control-api/routing-view.ts";
import { readControlApiRuntimeStatus } from "../control-api/runtime-status.ts";
import { readSkillContent, readSkillsCatalog } from "../control-api/skill-catalog.ts";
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
import { discoverMcpServerTools } from "../mcp/tool-inventory.ts";
import { createAutoDevelopmentPlaytestingOperations } from "../playtesting/mcp-main.ts";
import { collectRecoveryDiagnostics } from "../router/recovery-diagnostics.ts";
import { routerRuntimeStatusSchema } from "../router/status.ts";
import { fetchRouterStatus } from "../router/status-client.ts";
import { errorMessage } from "../shared/error-message.ts";
import { mcpGatewayDirectory } from "../shared/local-admission.ts";
import { nativeSessionIdentity } from "../shared/native-session-observation.ts";
import { PROVIDER_CONTROL_CATALOG_RPC_METHOD, providerControlCatalogRpcResponseSchema } from "../shared/provider-catalog-rpc.ts";
import { ProviderRoutingMutationError, providerRoutingUpdateSchema } from "../shared/provider-routing-contract.ts";
import { runCommand } from "../shared/subprocess.ts";
import { resolveXacpxOrchestrationSocketPath } from "../shared/xacpx-socket-path.ts";
import { requestXacpxOrchestration, XacpxOrchestrationError } from "../xacpx/orchestration-client.ts";
import {
    AutoDevelopmentDiagnosticsError,
    lookupAutoDevelopmentTaskEvidence,
    readAutoDevelopmentDiagnostics,
    resolveAutoDevelopmentCodexHome
} from "./autodev-diagnostics.ts";
import { registerAutoDevelopmentOperationPolicy } from "./policy-metadata.ts";
import { executeAutoDevelopmentSearch, renderAutoDevelopmentSearch } from "./search.ts";
import { readToolsCatalog } from "./tools-catalog.ts";
import {
    applyWorkspaceCatalogRemoval,
    applyWorkspaceCatalogUpdate,
    applyWorkspaceCatalogUpsert,
    readWorkspaceCatalog,
    WORKSPACE_CATALOG_AUDIT_RESOURCE,
    workspaceCatalogEntryAuditResource,
    workspaceCatalogRemovalResponse,
    workspaceCatalogUpdateResponse,
    workspaceCatalogUpsertResponse
} from "./workspace-catalog.ts";
import {
    manageWorkspaceCommandScripts,
    WorkspaceCommandScriptsError,
    workspaceCommandScriptsInputSchema,
    workspaceCommandScriptsOutputSchema
} from "./workspace-command-scripts.ts";
import { createWorkspaceGoalOperations, type WorkspaceGoalOperationsContext } from "./workspace-goals.ts";

const ROLE_ENV = "AUTODEV_AGENT_ROLE";
const WORKSPACE_ENV = "AUTODEV_MCP_WORKSPACE";
const INTERNAL_REPOSITORY_ENV = "AUTODEV_INTERNAL_REPO_ROOT";
const COORDINATOR_ENV = "AUTODEV_XACPX_COORDINATOR_SESSION";
const CHATGPT_GOAL_RECORD_KEY_PATTERN = /^[0-9a-f]{64}$/u;

const CHATGPT_GOAL_OPERATOR_OPERATION_NAMES = {
    status: "get-chatgpt-goal-status",
    probes: "list-chatgpt-goal-probes",
    lastClear: "get-chatgpt-goal-receipt",
    pause: "pause-chatgpt-goal",
    resume: "resume-chatgpt-goal",
    cancel: "cancel-chatgpt-goal",
    clear: "archive-chatgpt-goal",
    reconcile: "reconcile-chatgpt-goal"
} as const;

/**
The canonical GitHub operations. The identifier of the workflow or managed job
travels in the operation body rather than in the URL, so one operation owns one
request contract on every surface.
*/
export const PROVIDER_ROUTING_OPERATION_NAME = "update-provider-routing" as const;

const PROVIDER_CONTROL_ERROR_STATUSES = {
    autodev_control_api_bad_body: 400,
    autodev_control_api_unknown_host: 400,
    autodev_control_api_unknown_provider: 404,
    autodev_control_api_unknown_agent_role: 404,
    autodev_control_api_not_model_api_provider: 409,
    autodev_control_api_provider_disabled: 409,
    autodev_control_api_provider_cannot_delegate: 409,
    autodev_control_api_provider_check_unavailable: 503,
    autodev_control_api_provider_check_failed: 500,
    autodev_control_api_provider_routing_sync_failed: 503,
    autodev_control_api_persistence_failed: 500
};

const CONCURRENCY_CONTROL_ERROR_STATUSES = {
    autodev_control_api_conflict: 409,
    autodev_control_api_persistence_failed: 500
};

const GITHUB_CONTROL_ERROR_STATUSES = Object.fromEntries(GITHUB_CONTROL_ERROR_STATUS);

const GITHUB_CONTROL_OPERATION_NAMES = {
    workflows: "get-github-workflows",
    workflowEnablement: "update-github-workflow-enablement",
    managedJobEnablement: "update-github-managed-job-enablement"
} as const;

/**
The audit identities of the GitHub mutations. They name the same actions the
retired Control API routes recorded, so an operator's audit history keeps its
meaning after the routes are gone.
*/
const GITHUB_CONTROL_AUDIT_ACTIONS = {
    workflowEnablement: "patch_github_workflow_enablement",
    managedJobEnablement: "patch_github_managed_job_enablement"
} as const;

function operationInputString(input: unknown, key: string): string | undefined {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
    const value = (input as Record<string, unknown>)[key];
    return typeof value === "string" ? value : undefined;
}

function operationInputEntryId(input: unknown): string | undefined {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
    return operationInputString((input as Record<string, unknown>).entry, "id");
}

function doesOperationOwnMappedOutcome(status: number, errorCode: string | undefined, errorStatuses: Readonly<Record<string, number>>): boolean {
    return status < 400 || (errorCode !== undefined && Object.hasOwn(errorStatuses, errorCode));
}

const AGENT_ENABLEMENT_ERROR_STATUSES = {
    autodev_control_api_unknown_agent: 404,
    autodev_control_api_agent_alias_unavailable: 409,
    autodev_control_api_agent_enablement_conflict: 409,
    autodev_control_api_persistence_failed: 500
} as const;

const MODEL_ENABLEMENT_ERROR_STATUSES = {
    autodev_control_api_unknown_model: 404,
    autodev_control_api_model_not_currently_routeable: 409,
    autodev_control_api_persistence_failed: 500
} as const;

const MCP_SERVER_MUTATION_ERROR_STATUSES = {
    autodev_control_mcp_revision_conflict: 409,
    autodev_control_mcp_invalid_declaration: 400,
    autodev_control_mcp_apply_failed: 503,
    autodev_control_mcp_gateway_reconcile_failed: 503
} as const;

const CHATGPT_CONVERSATION_VERIFICATION_ERROR_STATUSES = {
    autodev_chatgpt_verification_unavailable: 503,
    autodev_chatgpt_verification_failed: 409
} as const;

const CHATGPT_TUNNEL_STATUS_ERROR_STATUSES = {
    autodev_chatgpt_tunnel_unavailable: 503
} as const;

const CHATGPT_TUNNEL_UPDATE_ERROR_STATUSES = {
    autodev_chatgpt_tunnel_apply_failed: 409
} as const;

const EXTERNAL_WORKSPACE_ERROR_STATUSES = {
    autodev_external_workspace_invalid_input: 400,
    autodev_external_workspace_workspace_refused: 400,
    autodev_external_workspace_already_bound: 409,
    autodev_external_workspace_revision_mismatch: 409,
    autodev_external_workspace_capacity_exceeded: 409,
    autodev_external_workspace_gateway_uninstalled: 503,
    autodev_external_workspace_store_unreadable: 503,
    autodev_external_workspace_admissions_unavailable: 503
} as const;

interface AutoDevelopmentMcpScope {
    readonly workspace: string;
    readonly coordinatorSession: string;
}

/**
The gateway supplies the role, active workspace and AutoDev checkout root.
This operation set has no authority when it is run outside that exact
repository scope.
*/
function resolveAutoDevelopmentMcpScope(environment: NodeJS.ProcessEnv = process.env): AutoDevelopmentMcpScope {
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
    .object({
        limit: z.coerce.number().int().min(1).max(SESSION_RECENT_LIMIT).default(SESSION_RECENT_LIMIT)
    })
    .strict();

const fleetSessionScanOptionsSchema = z
    .object({
        limit: z.coerce.number().int().min(1).max(SESSION_FLEET_SCAN_LIMIT).default(10)
    })
    .strict();

const hookDenialsOptionsSchema = z
    .object({
        sinceDays: z.coerce.number().int().min(1).max(SESSION_HOOK_DENIAL_WINDOW_DAYS).default(7)
    })
    .strict();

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
    {
        requiredRole: "operator",
        maxRequestBodyBytes: 8192,
        audit: {
            action: "begin_chatgpt_conversation_verification",
            resource: () => "/control/operations/begin-chatgpt-conversation-verification",
            changes: null,
            failureReason: (_status, errorCode) =>
                errorCode === "autodev_control_api_forbidden" ? "operator_required" : "verification_apply_failed",
            transportFailureReason: "verification_apply_failed"
        },
        httpErrorStatuses: CHATGPT_CONVERSATION_VERIFICATION_ERROR_STATUSES
    }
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
    readonly chatgptTunnel?: {
        readonly status?: typeof chatgptTunnelStatus;
        readonly runCommand?: typeof runCommand;
    };
    readonly mcpToolInventory?: {
        readonly discoverServerTools?: typeof discoverMcpServerTools;
    };
    readonly workspaceGoals?: WorkspaceGoalOperationsContext;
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
const rolePrioritySchema = z
    .object({
        configured: providerPrioritySchema,
        effectiveGroup: z.number().nullable()
    })
    .strict();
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
const providerEligibilitySchema = z
    .object({
        status: z.string(),
        reason: z.string().nullable(),
        detail: z.string().nullable()
    })
    .strict();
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
    {
        requiredRole: "operator",
        maxRequestBodyBytes: 32_768,
        audit: {
            action: "update_chatgpt_goals",
            resource: () => CHATGPT_GOALS_CONTROL_PATH,
            changes: null
        }
    }
);
const chatgptGoalReconcileOptionsSchema = registerAutoDevelopmentOperationPolicy(
    chatgptGoalOperatorMutationSchema.options[1].omit({ action: true }),
    {
        requiredRole: "operator",
        maxRequestBodyBytes: 32_768,
        audit: {
            action: "update_chatgpt_goals",
            resource: () => CHATGPT_GOALS_CONTROL_PATH,
            changes: null
        }
    }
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

const WORKSPACE_PLAYTESTING_OPERATION_ERROR_STATUSES = {
    autodev_control_api_forbidden: 403,
    autodev_workspace_catalog_unavailable: 503,
    autodev_workspace_not_found: 404,
    autodev_workspace_playtesting_disabled: 409,
    autodev_workspace_playtesting_conflict: 409,
    autodev_workspace_playtesting_invalid_approval: 400,
    autodev_workspace_playtesting_invalid_revocation: 400,
    autodev_workspace_playtesting_store_unavailable: 503,
    autodev_workspace_visual_target_disabled: 409,
    autodev_workspace_visual_target_revision_conflict: 409,
    autodev_workspace_visual_target_invalid_body: 400,
    autodev_workspace_visual_target_store_unavailable: 503
} as const;

const WORKSPACE_COMMAND_SCRIPTS_OPERATION_ERROR_STATUSES = {
    autodev_control_api_forbidden: 403,
    autodev_workspace_command_scripts_checkout_unavailable: 404,
    autodev_workspace_command_scripts_config_invalid: 400,
    autodev_workspace_command_scripts_manifest_invalid: 400,
    autodev_workspace_command_scripts_not_declared: 400,
    autodev_workspace_command_scripts_manifest_mismatch: 400,
    autodev_workspace_command_scripts_store_unavailable: 503
} as const;

function workspacePlaytestingWorkspace(repositoryRoot: string, workspaceId: string) {
    let catalog: ReturnType<typeof readWorkspaceCatalog>;
    try {
        catalog = readWorkspaceCatalog(repositoryRoot);
    } catch {
        throw new AutoDevelopmentDiagnosticsError("autodev_workspace_catalog_unavailable", "The canonical workspace catalog is unavailable.");
    }
    if (catalog.catalogStatus !== "valid") {
        throw new AutoDevelopmentDiagnosticsError("autodev_workspace_catalog_unavailable", "The canonical workspace catalog is unavailable.");
    }
    const workspace = catalog.workspaces.find((entry) => entry.id === workspaceId);
    if (workspace === undefined) {
        throw new AutoDevelopmentDiagnosticsError("autodev_workspace_not_found", "The requested workspace was not found.");
    }
    return workspace;
}

function workspacePlaytestApprovalAuditResource(workspaceId: string): string {
    return `workspace-playtest-approval:${workspaceId}`;
}

function workspaceVisualPlaytestTargetAuditResource(workspaceId: string, targetId?: string): string {
    return targetId === undefined
        ? `workspace-visual-playtest-targets:${workspaceId}`
        : `workspace-visual-playtest-target:${workspaceId}:${targetId}`;
}

function workspacePlaytestApprovalResponse(workspaceId: string, isWorkspaceEnabled: boolean, approval: WorkspacePlaytestApproval | null) {
    return controlApiWorkspacePlaytestApprovalResponseSchema.parse({
        schema: CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_SCHEMA_ID,
        workspaceId,
        workspaceEnabled: isWorkspaceEnabled,
        approval
    });
}

function workspaceVisualPlaytestTargetsResponse(
    workspaceId: string,
    isWorkspaceEnabled: boolean,
    targets: readonly WorkspaceVisualPlaytestTargetApproval[]
) {
    const sortedTargets = [...targets].sort((left, right) => left.targetId.localeCompare(right.targetId));
    return controlApiWorkspaceVisualPlaytestTargetsResponseSchema.parse({
        schema: CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_SCHEMA_ID,
        workspaceId,
        workspaceEnabled: isWorkspaceEnabled,
        targets: sortedTargets
    });
}

function throwWorkspacePlaytestApprovalFailure(error: unknown, action: "approve" | "revoke"): never {
    if (error instanceof WorkspacePlaytestApprovalConflictError) {
        throw new AutoDevelopmentDiagnosticsError("autodev_workspace_playtesting_conflict", error.message);
    }
    if (error instanceof TypeError || error instanceof RangeError) {
        throw new AutoDevelopmentDiagnosticsError(
            action === "approve" ? "autodev_workspace_playtesting_invalid_approval" : "autodev_workspace_playtesting_invalid_revocation",
            error.message
        );
    }
    throw new AutoDevelopmentDiagnosticsError("autodev_workspace_playtesting_store_unavailable", "Workspace approval storage is unavailable.");
}

function throwWorkspaceVisualPlaytestTargetFailure(error: unknown): never {
    if (error instanceof WorkspaceVisualPlaytestTargetConflictError) {
        throw new AutoDevelopmentDiagnosticsError("autodev_workspace_visual_target_revision_conflict", error.message);
    }
    if (error instanceof TypeError || error instanceof RangeError) {
        throw new AutoDevelopmentDiagnosticsError("autodev_workspace_visual_target_invalid_body", error.message);
    }
    throw new AutoDevelopmentDiagnosticsError("autodev_workspace_visual_target_store_unavailable", "Visual target approval storage is unavailable.");
}

function workspaceApprovalFailureReason(_status: number, errorCode: string | undefined): string | null {
    if (errorCode === "autodev_control_api_forbidden") return "operator_required";
    if (errorCode === "autodev_workspace_catalog_unavailable") return "workspace_catalog_unavailable";
    if (errorCode === "autodev_workspace_not_found") return "workspace_not_found";
    if (errorCode === "autodev_workspace_playtesting_disabled") return "workspace_disabled";
    if (errorCode === "autodev_workspace_playtesting_conflict") return "revision_conflict";
    if (errorCode === "autodev_workspace_playtesting_invalid_approval") return "invalid_approval";
    if (errorCode === "autodev_workspace_playtesting_invalid_revocation") return "invalid_revocation";
    if (errorCode === "autodev_workspace_playtesting_store_unavailable") return "store_unavailable";
    return errorCode === "VALIDATION_ERROR" ? "invalid_body" : "workspace_playtesting_failed";
}

function visualTargetFailureReason(_status: number, errorCode: string | undefined): string | null {
    if (errorCode === "autodev_control_api_forbidden") return "operator_required";
    if (errorCode === "autodev_workspace_catalog_unavailable") return "workspace_catalog_unavailable";
    if (errorCode === "autodev_workspace_not_found") return "workspace_not_found";
    if (errorCode === "autodev_workspace_visual_target_disabled") return "workspace_disabled";
    if (errorCode === "autodev_workspace_visual_target_revision_conflict") return "revision_conflict";
    if (errorCode === "autodev_workspace_visual_target_invalid_body" || errorCode === "VALIDATION_ERROR") return "invalid_body";
    if (errorCode === "autodev_workspace_visual_target_store_unavailable") return "store_unavailable";
    return "visual_target_operation_failed";
}

async function runProviderControlOperation<T>(
    environment: NodeJS.ProcessEnv,
    operatorActor: string | null | undefined,
    message: string,
    operation: (actor: string) => Promise<T>
): Promise<T> {
    resolveAutoDevelopmentMcpScope(environment);
    const actor = requireOperatorActor(operatorActor, message);
    try {
        return await operation(actor);
    } catch (error) {
        if (error instanceof ProviderRoutingMutationError) {
            throw new AutoDevelopmentDiagnosticsError(error.code, error.message);
        }
        throw error;
    }
}

async function runConcurrencyControlOperation(
    environment: NodeJS.ProcessEnv,
    operatorActor: string | null | undefined,
    options: z.infer<typeof controlApiConcurrencyUpdateOptionsSchema>
): Promise<z.infer<typeof controlApiConcurrencyUpdateResponseSchema>> {
    resolveAutoDevelopmentMcpScope(environment);
    const actor = requireOperatorActor(operatorActor, "Updating orchestrator concurrency requires an operator.");
    try {
        return await updateRuntimeConcurrency(options, actor);
    } catch (error) {
        if (error instanceof ConcurrencyMutationError) {
            throw new AutoDevelopmentDiagnosticsError(error.code, error.message);
        }
        throw error;
    }
}

function chatgptTunnelServicePaths(environment: NodeJS.ProcessEnv, repositoryRoot: string) {
    const home = environment.HOME?.trim() || homedir();
    return {
        home,
        codexHome: resolveAutoDevelopmentCodexHome(environment),
        repositoryRoot
    };
}

async function readChatgptTunnelStatus(
    paths: ReturnType<typeof chatgptTunnelServicePaths>,
    readStatus: typeof chatgptTunnelStatus
): Promise<z.output<typeof chatgptTunnelStatusSchema>> {
    try {
        return chatgptTunnelStatusSchema.parse(await readStatus(paths));
    } catch {
        throw new AutoDevelopmentDiagnosticsError("autodev_chatgpt_tunnel_unavailable", "Tunnel state is unavailable or invalid.");
    }
}

async function updateChatgptTunnel(
    environment: NodeJS.ProcessEnv,
    operatorActor: string | null | undefined,
    mutation: z.output<typeof chatgptTunnelMutationSchema>,
    readStatus: typeof chatgptTunnelStatus,
    runTunnelCommand: typeof runCommand,
    signal?: AbortSignal
): Promise<z.output<typeof chatgptTunnelStatusSchema>> {
    const scope = resolveAutoDevelopmentMcpScope(environment);
    requireOperatorActor(operatorActor, "Tunnel controls require an operator.");
    const paths = chatgptTunnelServicePaths(environment, scope.workspace);
    try {
        const result = await runTunnelCommand(
            process.execPath,
            [path.join(paths.codexHome, "src/platform/chatgpt-tunnel-install.ts"), "control", paths.repositoryRoot, paths.home, paths.codexHome],
            {
                input: JSON.stringify(mutation),
                env: dependencyEnvironment(environment),
                timeoutMs: 240_000,
                stdio: "ignore",
                ...(signal !== undefined && { signal })
            }
        );
        if (result.status !== 0) throw result.error ?? new Error("Tunnel provisioning failed.");
        return await readChatgptTunnelStatus(paths, readStatus);
    } catch {
        throw new AutoDevelopmentDiagnosticsError(
            "autodev_chatgpt_tunnel_apply_failed",
            "Tunnel mutation was refused or failed. Reload status before retrying."
        );
    }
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
    chatgptTunnel,
    mcpToolInventory,
    workspaceGoals,
    playtestingOptions
}: AutoDevelopmentOperationsOptions = {}) {
    const readTunnelStatus = chatgptTunnel?.status ?? chatgptTunnelStatus;
    const runTunnelCommand = chatgptTunnel?.runCommand ?? runCommand;
    const socketPath = resolveXacpxOrchestrationSocketPath(undefined, environment);
    const playtestingOperations = createAutoDevelopmentPlaytestingOperations({
        environment,
        ...(playtestingOptions !== undefined && {
            overrides: playtestingOptions
        })
    });
    const workspaceGoalOperations = workspaceGoals ? createWorkspaceGoalOperations(workspaceGoals) : undefined;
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
        config: { flag: "config", files: [] },
        mcp: {
            name: "autodev",
            stateless: true,
            tools: { discovery: "direct" }
        }
    })
        .command(CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME, {
            description: "Read the configured ChatGPT tunnel state and health.",
            options: registerAutoDevelopmentOperationPolicy(z.object({}).strict(), {
                readOnly: true,
                httpErrorStatuses: CHATGPT_TUNNEL_STATUS_ERROR_STATUSES
            }),
            output: chatgptTunnelStatusSchema,
            mcp: {
                title: "Get ChatGPT tunnel status",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const paths = chatgptTunnelServicePaths(environment, scope.workspace);
                    return readChatgptTunnelStatus(paths, readTunnelStatus);
                })
        })
        .command(CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME, {
            description:
                "Enable, disable, forget, or rotate the ChatGPT tunnel credential using the current configuration revision. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(chatgptTunnelMutationSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 32_768,
                audit: {
                    action: "update_chatgpt_tunnel",
                    resource: () => "/control/operations/" + CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME,
                    changes: null,
                    failureReason: (_status, errorCode) => (errorCode === "autodev_chatgpt_tunnel_apply_failed" ? "tunnel_apply_failed" : null)
                },
                httpErrorStatuses: CHATGPT_TUNNEL_UPDATE_ERROR_STATUSES
            }),
            output: chatgptTunnelStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Update ChatGPT tunnel",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error, request, mcp }) =>
                execute({ error }, () =>
                    updateChatgptTunnel(environment, operatorActor, options, readTunnelStatus, runTunnelCommand, mcp?.signal ?? request?.signal)
                )
        })
        .command("get-router-status", {
            description: "Read current operational Router status without historical telemetry or routing event bodies.",
            options: z.object({}).strict(),
            output: routerRuntimeStatusSchema,
            mcp: {
                title: "Get AutoDev Router status",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get AutoDev Runtime status",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    return readControlApiRuntimeStatus(Date.now());
                })
        })
        .command(CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME, {
            description:
                "Update the orchestrator child concurrency limit using a compare-and-swap revision. The Router persists the change before reporting the enforced limit and reconciliation state. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(controlApiConcurrencyUpdateOptionsSchema, {
                requiredRole: "operator",
                audit: {
                    action: CONCURRENCY_UPDATE_AUDIT_ACTION,
                    resource: () => CONCURRENCY_UPDATE_AUDIT_RESOURCE,
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, CONCURRENCY_CONTROL_ERROR_STATUSES)
                },
                httpErrorStatuses: CONCURRENCY_CONTROL_ERROR_STATUSES
            }),
            output: controlApiConcurrencyUpdateResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update Runtime concurrency",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) => execute({ error }, () => runConcurrencyControlOperation(environment, operatorActor, options))
        })
        .command("get-qualification-status", {
            description: "Read the last recorded qualification report and whether it is stale for the installed Runtime generation.",
            options: z.object({}).strict(),
            output: controlApiQualificationResponseSchema,
            mcp: {
                title: "Get AutoDev qualification status",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get AutoDev API contract",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    return controlApiContractResponseSchema.parse(CONTROL_API_CONTRACT);
                })
        })
        .command(CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME, {
            description: [
                "Change whether a currently routeable provider model can be selected for routing.",
                "The Router persists the mutation before returning its reconciliation state. Requires an operator."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(controlApiModelEnablementUpdateOptionsSchema, {
                requiredRole: "operator",
                audit: {
                    action: MODEL_ENABLEMENT_AUDIT_ACTION,
                    resource: (input) => {
                        const provider = operationInputString(input, "provider");
                        const model = operationInputString(input, "model");
                        return provider === undefined || model === undefined ? MODEL_ENABLEMENT_AUDIT_RESOURCE : modelResource(provider, model);
                    },
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, MODEL_ENABLEMENT_ERROR_STATUSES)
                },
                httpErrorStatuses: MODEL_ENABLEMENT_ERROR_STATUSES
            }),
            output: controlApiModelPatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update model enablement",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Updating model enablement requires an operator.");
                    try {
                        return await updateModelEnablement(options, actor);
                    } catch (handlerError) {
                        if (handlerError instanceof ModelEnablementMutationError) {
                            throw new AutoDevelopmentDiagnosticsError(handlerError.code, handlerError.message);
                        }
                        throw handlerError;
                    }
                })
        })
        .command("get-model-catalog", {
            description: [
                "Read operator-assigned and currently discovered provider models with catalog display names,",
                "enablement, and convergence status."
            ].join(" "),
            options: z.object({}).strict(),
            output: controlApiModelsResponseSchema,
            mcp: {
                title: "Get AutoDev model catalog",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get AutoDev providers",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get provider model discovery",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get provider CLI versions",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get AutoDev permissions",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get AutoDev routing",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get AutoDev MCP catalog",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get MCP runtime observations",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) => execute({ error }, () => mcpRuntimeView(resolveAutoDevelopmentCodexHome(environment)))
        })
        .command(CONTROL_API_MCP_APPLIED_OPERATION_NAME, {
            description: "Read the MCP launch configuration the Runtime applied, with its reconciliation against the canonical declaration.",
            options: z.object({}).strict(),
            output: controlApiMcpAppliedResponseSchema,
            mcp: {
                title: "Get applied MCP configuration",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return mcpAppliedView(scope.workspace, resolveAutoDevelopmentCodexHome(environment));
                })
        })
        .command(CONTROL_API_MCP_TOOL_INVENTORY_OPERATION_NAME, {
            description: "List native MCP tools for a declared server across its configured role surfaces through the installed role-scoped gateway.",
            options: registerAutoDevelopmentOperationPolicy(mcpToolInventoryOptionsSchema, {
                httpErrorStatuses: {
                    autodev_control_api_mcp_catalogue_unavailable: 503,
                    autodev_control_api_unknown_mcp_server: 404,
                    autodev_control_api_mcp_inventory_limit: 503
                }
            }),
            output: controlApiMcpToolInventoryResponseSchema,
            mcp: {
                title: "Get MCP tool inventory",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    let catalogue: ControlApiMcpsResponse;
                    try {
                        catalogue = await readMcpCatalog(scope.workspace, environment);
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_control_api_mcp_catalogue_unavailable",
                            "The canonical MCP declaration could not be read."
                        );
                    }
                    if (catalogue.valid !== true) {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_control_api_mcp_catalogue_unavailable",
                            "The canonical MCP declaration is not available for tool discovery."
                        );
                    }
                    const server = catalogue.servers.find((entry) => entry.name === options.server && entry.declared);
                    if (!server) {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_control_api_unknown_mcp_server",
                            "The canonical MCP declaration has no backend with that name."
                        );
                    }
                    if (server.roles.length > MCP_TOOL_INVENTORY_MAX_ROLES) {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_control_api_mcp_inventory_limit",
                            "The server has more role surfaces than the inventory read can safely inspect."
                        );
                    }

                    const codexHome = resolveAutoDevelopmentCodexHome(environment);
                    const discover = mcpToolInventory?.discoverServerTools ?? discoverMcpServerTools;
                    const roles = await Promise.all(
                        server.roles.map(async (role): Promise<McpToolInventoryRole> => {
                            try {
                                return {
                                    role,
                                    ...(await discover(codexHome, role, options.server))
                                };
                            } catch {
                                return {
                                    role,
                                    status: "unavailable",
                                    reason: "gateway_unavailable",
                                    tools: []
                                };
                            }
                        })
                    );
                    const observedRoles = roles.filter((role) => role.status !== "unavailable").length;
                    const coverage = roles.every((role) => role.status === "observed") ? "complete" : observedRoles === 0 ? "unavailable" : "partial";
                    return {
                        schema: CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID,
                        server: options.server,
                        observedAt: observedRoles > 0 ? new Date().toISOString() : null,
                        coverage,
                        roles
                    } satisfies ControlApiMcpToolInventoryResponse;
                })
        })
        .command(CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME, {
            description: [
                "Update one MCP server's launch configuration in the canonical declaration using a compare-and-swap on its revision.",
                "The Runtime applies the projection and reconciles the shared gateway before returning the resulting state. Requires an operator."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(controlApiMcpServerPatchOperationOptionsSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 4096,
                audit: {
                    action: MCP_SERVER_MUTATION_AUDIT_ACTION,
                    resource: (input) => {
                        const name = operationInputString(input, "name");
                        return name === undefined ? MCP_SERVER_MUTATION_AUDIT_RESOURCE : mcpServerMutationAuditResource(name);
                    },
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, MCP_SERVER_MUTATION_ERROR_STATUSES),
                    failureReason: (status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        if (errorCode === "VALIDATION_ERROR") return "invalid_body";
                        if (errorCode === "autodev_control_mcp_revision_conflict") return "revision_conflict";
                        if (errorCode === "autodev_control_mcp_invalid_declaration") return "invalid_declaration";
                        if (errorCode === "autodev_control_mcp_apply_failed") return "projection_apply_failed";
                        if (errorCode === "autodev_control_mcp_gateway_reconcile_failed") return "gateway_reconcile_failed";
                        return "mcp_mutation_failed";
                    },
                    transportFailureReason: "mcp_mutation_failed"
                },
                httpErrorStatuses: MCP_SERVER_MUTATION_ERROR_STATUSES
            }),
            output: controlApiMcpServerPatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update an MCP server",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Updating the canonical MCP declaration requires an operator.");
                    try {
                        return await updateMcpServer({
                            repositoryRoot: scope.workspace,
                            codexHome: defaultMcpCodexHome(environment),
                            ...(environment.HOME !== undefined && {
                                home: environment.HOME.trim()
                            }),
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
            mcp: {
                title: "Get AutoDev tools catalog",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get AutoDev agents",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readAgentsCatalog(scope.workspace);
                })
        })
        .command(CONTROL_API_AGENT_DETAIL_OPERATION_NAME, {
            description: "Read one configured agent role with its prompt, provider eligibility, enablement, and reconciliation state.",
            options: registerAutoDevelopmentOperationPolicy(controlApiAgentDetailOptionsSchema, {
                httpErrorStatuses: {
                    autodev_control_api_unknown_agent: 404,
                    autodev_control_api_execution_contract_not_observed: 503
                }
            }),
            output: controlApiAgentDetailResponseSchema,
            mcp: {
                title: "Get AutoDev agent detail",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const result = readAgentDetail(options.role, scope.workspace, environment);
                    if (result.status === "found") return result.detail;
                    if (result.status === "unknown") {
                        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_unknown_agent", "Unknown agent role.");
                    }
                    throw new AutoDevelopmentDiagnosticsError(result.code, result.message);
                })
        })
        .command(CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME, {
            description: [
                "Update one Agent's Runtime-owned enablement state using a compare-and-swap on its revision.",
                "The Router persists the mutation before returning its reconciliation state. Requires an operator."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(controlApiAgentEnablementUpdateOptionsSchema, {
                requiredRole: "operator",
                audit: {
                    action: AGENT_ENABLEMENT_AUDIT_ACTION,
                    resource: (input) => {
                        const role = operationInputString(input, "role");
                        return role === undefined ? AGENT_ENABLEMENT_AUDIT_RESOURCE : agentAuditResource(role);
                    },
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, AGENT_ENABLEMENT_ERROR_STATUSES),
                    failureReason: (status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        if (errorCode === "VALIDATION_ERROR" || status === 400) return "invalid_body";
                        if (errorCode === "autodev_control_api_unknown_agent") return "unknown_agent";
                        if (errorCode === "autodev_control_api_agent_alias_unavailable") return "agent_alias_unavailable";
                        if (errorCode === "autodev_control_api_agent_enablement_conflict") return "revision_conflict";
                        if (errorCode === "autodev_control_api_persistence_failed") return "persistence_failed";
                        return "agent_enablement_failed";
                    },
                    transportFailureReason: "agent_enablement_failed"
                },
                httpErrorStatuses: AGENT_ENABLEMENT_ERROR_STATUSES
            }),
            output: controlApiAgentEnablementPatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update Agent enablement",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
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
            mcp: {
                title: "Get AutoDev hooks",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get applied AutoDev hooks",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get AutoDev prompts",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get an AutoDev prompt",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "List prompt versions",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get a prompt version",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get AutoDev skills",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get AutoDev skill content",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Get AutoDev evaluation results",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "List AutoDev model providers",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
        .command(CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME, {
            description:
                "Run the Router's live provider check and refresh its model listing. A passing probe clears probe-failure cooldown evidence without changing provider-declared quota state. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(controlApiProviderCheckOptionsSchema, {
                requiredRole: "operator",
                audit: {
                    action: PROVIDER_CONTROL_AUDIT_ACTIONS.check,
                    resource: (input) =>
                        providerControlOperationAuditResource(CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME, operationInputString(input, "provider")),
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, PROVIDER_CONTROL_ERROR_STATUSES)
                },
                httpErrorStatuses: PROVIDER_CONTROL_ERROR_STATUSES
            }),
            output: controlApiProviderCheckResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Refresh provider discovery",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    runProviderControlOperation(environment, operatorActor, "Checking a provider requires an operator.", (actor) =>
                        runProviderCheck(options, actor)
                    )
                )
        })
        .command(CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME, {
            description: "Set or clear the per-session and across-session agent limits for a provider. Null means Unlimited. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(controlApiProviderLimitsUpdateOptionsSchema, {
                requiredRole: "operator",
                audit: {
                    action: PROVIDER_CONTROL_AUDIT_ACTIONS.limits,
                    resource: (input) =>
                        providerControlOperationAuditResource(
                            CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME,
                            operationInputString(input, "provider")
                        ),
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, PROVIDER_CONTROL_ERROR_STATUSES)
                },
                httpErrorStatuses: PROVIDER_CONTROL_ERROR_STATUSES
            }),
            output: controlApiProviderLimitsPatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update provider limits",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    runProviderControlOperation(environment, operatorActor, "Changing provider agent limits requires an operator.", (actor) =>
                        updateProviderLimits(options, actor)
                    )
                )
        })
        .command(CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME, {
            description:
                "Choose a registered agent CLI host for a model-API provider, or return it to the protocol default with null. Existing sessions keep their pinned executor. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(controlApiProviderHostUpdateOptionsSchema, {
                requiredRole: "operator",
                audit: {
                    action: PROVIDER_CONTROL_AUDIT_ACTIONS.host,
                    resource: (input) =>
                        providerControlOperationAuditResource(
                            CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME,
                            operationInputString(input, "provider")
                        ),
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, PROVIDER_CONTROL_ERROR_STATUSES)
                },
                httpErrorStatuses: PROVIDER_CONTROL_ERROR_STATUSES
            }),
            output: controlApiProviderHostPatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update provider host",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    runProviderControlOperation(environment, operatorActor, "Changing a provider host requires an operator.", (actor) =>
                        updateProviderHost(options, actor)
                    )
                )
        })
        .command(CONTROL_API_PROVIDERS_RESET_OPERATION_NAME, {
            description: "Reset provider routing overrides to their configured defaults after explicit confirmation. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(controlApiProvidersResetRequestSchema, {
                requiredRole: "operator",
                audit: {
                    action: PROVIDER_CONTROL_AUDIT_ACTIONS.reset,
                    resource: () => providerControlOperationAuditResource(CONTROL_API_PROVIDERS_RESET_OPERATION_NAME),
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, PROVIDER_CONTROL_ERROR_STATUSES)
                },
                httpErrorStatuses: PROVIDER_CONTROL_ERROR_STATUSES
            }),
            output: controlApiProvidersResetResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Reset provider settings",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    runProviderControlOperation(environment, operatorActor, "Resetting provider settings requires an operator.", (actor) =>
                        resetProviderSettings(options, actor)
                    )
                )
        })
        .command(PROVIDER_ROUTING_OPERATION_NAME, {
            description: [
                "Change canonical Router settings for one provider: global enablement, orchestrator or subagent priority, assigned model and reasoning effort,",
                "or a named subagent model. To direct a child task, update the routing policy first, then create and manage it with the XACPX tools."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(providerRoutingUpdateSchema, {
                requiredRole: "operator",
                audit: {
                    action: (input) => {
                        if (operationInputString(input, "agentRole") !== undefined) return PROVIDER_CONTROL_AUDIT_ACTIONS.agentModel;
                        if (operationInputString(input, "scope") !== undefined) return PROVIDER_CONTROL_AUDIT_ACTIONS.role;
                        if (typeof input === "object" && input !== null && !Array.isArray(input) && "enabled" in input) {
                            return PROVIDER_CONTROL_AUDIT_ACTIONS.enabled;
                        }
                        return PROVIDER_CONTROL_AUDIT_ACTIONS.routing;
                    },
                    resource: (input) => {
                        const provider = operationInputString(input, "provider");
                        return provider === undefined
                            ? `/control/operations/${PROVIDER_ROUTING_OPERATION_NAME}`
                            : providerControlOperationAuditResource(PROVIDER_ROUTING_OPERATION_NAME, provider);
                    },
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, PROVIDER_CONTROL_ERROR_STATUSES),
                    failureReason: (status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        if (errorCode === "VALIDATION_ERROR" || status === 400) return "invalid_body";
                        return "provider_routing_update_failed";
                    },
                    transportFailureReason: "provider_routing_update_failed"
                },
                httpErrorStatuses: PROVIDER_CONTROL_ERROR_STATUSES
            }),
            output: providerRoutingUpdateOutputSchema,
            mcp: {
                title: "Update AutoDev provider routing",
                annotations: ROUTING_UPDATE_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    await ensureCoordinator(scope);
                    const routingUpdate = {
                        provider: options.provider.trim(),
                        ...(options.enabled !== undefined && {
                            enabled: options.enabled
                        }),
                        ...(options.scope && { scope: options.scope }),
                        ...(options.agentRole && {
                            agentRole: options.agentRole.trim()
                        }),
                        ...(options.priority !== undefined && {
                            priority: options.priority
                        }),
                        ...(options.model !== undefined && {
                            model: options.model === null ? null : options.model.trim()
                        }),
                        ...(options.reasoningEffort !== undefined && {
                            reasoningEffort: options.reasoningEffort === null ? null : options.reasoningEffort.trim()
                        })
                    };
                    try {
                        return providerRoutingUpdateOutputSchema.parse(
                            await callRouter(scope, "provider.update", {
                                coordinatorSession: scope.coordinatorSession,
                                ...(operatorActor?.trim() && {
                                    operatorActor: operatorActor.trim()
                                }),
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
            mcp: {
                title: "Get AutoDev session diagnostics",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "List recent AutoDev sessions",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => readDiagnostics({ kind: "recent", limit: options.limit }, sessionRecentListResponseSchema))
        })
        .command("get-recent-session-scan", {
            description: "Read the bounded fleet diagnostics scan from the Runtime diagnostics engine.",
            options: fleetSessionScanOptionsSchema,
            output: sessionFleetScanResponseSchema,
            mcp: {
                title: "Scan recent AutoDev sessions",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => readDiagnostics({ kind: "scan", limit: options.limit }, sessionFleetScanResponseSchema))
        });

    const operationsRecovery = operationsSessions
        .command("list-hook-denials", {
            description: "Read the Runtime's PreToolUse denial summary for a bounded number of days.",
            options: hookDenialsOptionsSchema,
            output: sessionHookDenialsResponseSchema,
            mcp: {
                title: "List recent AutoDev hook denials",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => readDiagnostics({ kind: "hooks", sinceDays: options.sinceDays }, sessionHookDenialsResponseSchema))
        })
        .command("get-recovery-diagnostics", {
            description: "Read retained XACPX coordinator, command lease, and specialized turn recovery evidence.",
            options: recoveryDiagnosticsOptionsSchema,
            output: recoveryDiagnosticsReportSchema,
            mcp: {
                title: "Read XACPX recovery diagnostics",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Look up delegated task evidence",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Read change attribution",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
                            ...(options.sessionId !== undefined && {
                                sessionId: options.sessionId
                            }),
                            ...(taskWindow !== undefined && { taskWindow }),
                            ...(options.goalId !== undefined && {
                                goalId: options.goalId
                            }),
                            ...(options.workspace !== undefined && {
                                workspace: options.workspace
                            }),
                            ...(options.role !== undefined && {
                                role: options.role
                            }),
                            ...(options.provider !== undefined && {
                                provider: options.provider
                            }),
                            ...(options.model !== undefined && {
                                model: options.model
                            }),
                            ...(options.since !== undefined && {
                                since: options.since
                            }),
                            ...(options.until !== undefined && {
                                until: options.until
                            }),
                            limit: options.limit,
                            offset: options.offset
                        })
                    );
                })
        })
        .command(CONTROL_API_SEARCH_OPERATION_NAME, {
            description:
                "Search free-form across AutoDev goals, sessions, delegated tasks, workspaces, providers, models, roles, MCP servers, skills, tools, prompts, and hooks without selecting an entity type.",
            options: registerAutoDevelopmentOperationPolicy(controlApiSearchQuerySchema, { readOnly: true }),
            output: controlApiSearchResponseSchema,
            mcp: {
                title: "Search AutoDev resources",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            render: (response) => renderAutoDevelopmentSearch(response),
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return executeAutoDevelopmentSearch({
                        query: options.query,
                        limit: options.limit,
                        repositoryRoot: scope.workspace,
                        environment
                    });
                })
        });

    operationsTaskEvidence
        .command(CONTROL_API_WORKSPACES_OPERATION_NAME, {
            description: "Read the canonical workspace catalog with configuration health, runtime observations and reconciliation history.",
            options: z.object({}).strict(),
            output: controlApiWorkspacesResponseSchema,
            mcp: {
                title: "List configured workspaces",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readWorkspaceCatalog(scope.workspace);
                })
        })
        .command(CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME, {
            description: "Create or replace one workspace catalog entry using the revision returned by the catalog. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(workspaceCatalogUpsertInputSchema, {
                requiredRole: "operator",
                audit: {
                    action: "upsert_workspace_catalog_entry",
                    resource: (input) => {
                        const workspaceId = operationInputEntryId(input);
                        return workspaceId === undefined ? WORKSPACE_CATALOG_AUDIT_RESOURCE : workspaceCatalogEntryAuditResource(workspaceId);
                    },
                    workspaceId: (input) => operationInputEntryId(input),
                    changes: null,
                    recordsOutcome: (status) => status < 400,
                    failureReason: (status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        if (errorCode === "autodev_control_workspace_revision_conflict") return "revision_conflict";
                        if (errorCode === "autodev_control_workspace_invalid_update" || errorCode === "VALIDATION_ERROR") {
                            return "invalid_entry";
                        }
                        return "workspace_upsert_failed";
                    },
                    transportFailureReason: "workspace_upsert_failed"
                },
                httpErrorStatuses: {
                    autodev_control_workspace_revision_conflict: 409,
                    autodev_control_workspace_invalid_update: 400
                }
            }),
            output: controlApiWorkspaceCatalogUpsertResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Upsert a workspace catalog entry",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Workspace catalog writes require an operator.");
                    let written: ReturnType<typeof applyWorkspaceCatalogUpsert>;
                    try {
                        written = applyWorkspaceCatalogUpsert(scope.workspace, options);
                    } catch (writeError) {
                        if (writeError instanceof WorkspaceCatalogConflictError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_revision_conflict", writeError.message);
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
                        action: "upsert_workspace_catalog_entry",
                        resource: workspaceCatalogEntryAuditResource(options.entry.id),
                        outcome: "ok",
                        changes: {
                            id: options.entry.id,
                            revision: written.revision
                        }
                    });
                    return workspaceCatalogUpsertResponse(written);
                })
        })
        .command(CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME, {
            description: "Remove one workspace from the canonical catalog using the revision returned by the catalog. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(workspaceCatalogRemoveInputSchema, {
                requiredRole: "operator",
                audit: {
                    action: "remove_workspace_catalog_entry",
                    resource: (input) => {
                        const workspaceId = operationInputString(input, "workspaceId");
                        return workspaceId === undefined ? WORKSPACE_CATALOG_AUDIT_RESOURCE : workspaceCatalogEntryAuditResource(workspaceId);
                    },
                    workspaceId: (input) => operationInputString(input, "workspaceId"),
                    changes: null,
                    recordsOutcome: (status) => status < 400,
                    failureReason: (status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        if (errorCode === "autodev_control_workspace_revision_conflict") return "revision_conflict";
                        if (errorCode === "autodev_control_workspace_unknown") return "unknown_workspace";
                        if (errorCode === "autodev_control_workspace_invalid_update" || errorCode === "VALIDATION_ERROR") {
                            return "invalid_workspace_id";
                        }
                        return "workspace_remove_failed";
                    },
                    transportFailureReason: "workspace_remove_failed"
                },
                httpErrorStatuses: {
                    autodev_control_workspace_revision_conflict: 409,
                    autodev_control_workspace_unknown: 404,
                    autodev_control_workspace_invalid_update: 400
                }
            }),
            output: controlApiWorkspaceCatalogRemoveResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Remove a workspace catalog entry",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Workspace catalog writes require an operator.");
                    let written: ReturnType<typeof applyWorkspaceCatalogRemoval>;
                    try {
                        written = applyWorkspaceCatalogRemoval(scope.workspace, options);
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
                    if (!written.removed) {
                        throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_unknown", "Workspace is not in the canonical catalog.");
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: "remove_workspace_catalog_entry",
                        resource: workspaceCatalogEntryAuditResource(options.workspaceId),
                        outcome: "ok",
                        changes: {
                            id: options.workspaceId,
                            revision: written.revision,
                            removed: true
                        }
                    });
                    return workspaceCatalogRemovalResponse(options.workspaceId, written);
                })
        })
        .command("update-workspace-catalog-entry", {
            description: "Update one workspace's canonical configuration using the revision returned by the workspace catalog. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(workspaceCatalogUpdateInputSchema, {
                requiredRole: "operator",
                audit: {
                    action: "update_workspace_catalog_entry",
                    resource: (input) => {
                        const workspaceId = operationInputString(input, "workspaceId");
                        return workspaceId === undefined ? WORKSPACE_CATALOG_AUDIT_RESOURCE : workspaceCatalogEntryAuditResource(workspaceId);
                    },
                    workspaceId: (input) => operationInputString(input, "workspaceId"),
                    changes: null,
                    recordsOutcome: (status) => status < 400,
                    failureReason: (status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        if (errorCode === "autodev_control_workspace_revision_conflict") return "revision_conflict";
                        if (errorCode === "autodev_control_workspace_unknown") return "unknown_workspace";
                        if (errorCode === "autodev_control_workspace_invalid_update" || errorCode === "VALIDATION_ERROR") {
                            return "invalid_update";
                        }
                        return "workspace_update_failed";
                    },
                    transportFailureReason: "workspace_update_failed"
                },
                httpErrorStatuses: {
                    autodev_control_workspace_revision_conflict: 409,
                    autodev_control_workspace_unknown: 404,
                    autodev_control_workspace_invalid_update: 400
                }
            }),
            output: controlApiWorkspacePatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update a workspace configuration",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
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
                        changes: {
                            id: options.workspaceId,
                            revision: written.revision
                        }
                    });
                    return workspaceCatalogUpdateResponse(scope.workspace, written);
                })
        })
        .command(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_GET_OPERATION_NAME, {
            description: "Read the current playtesting approval and enablement state for one configured workspace.",
            options: registerAutoDevelopmentOperationPolicy(workspacePlaytestApprovalGetInputSchema, {
                readOnly: true,
                httpErrorStatuses: WORKSPACE_PLAYTESTING_OPERATION_ERROR_STATUSES
            }),
            output: controlApiWorkspacePlaytestApprovalResponseSchema,
            mcp: {
                title: "Get workspace playtesting approval",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const workspace = workspacePlaytestingWorkspace(scope.workspace, options.workspaceId);
                    try {
                        return workspacePlaytestApprovalResponse(
                            options.workspaceId,
                            workspace.enabled,
                            new WorkspacePlaytestApprovalRepository().read(options.workspaceId)
                        );
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_workspace_playtesting_store_unavailable",
                            "Workspace approval storage is unavailable."
                        );
                    }
                })
        })
        .command(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_APPROVE_OPERATION_NAME, {
            description: "Create or replace one workspace's Playtesting approval using the current approval revision. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(workspacePlaytestApprovalApproveInputSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 32_768,
                audit: {
                    action: "approve_workspace_playtest",
                    resource: (input) => {
                        const workspaceId = operationInputString(input, "workspaceId");
                        return workspaceId === undefined ? "workspace-playtest-approval" : workspacePlaytestApprovalAuditResource(workspaceId);
                    },
                    workspaceId: (input) => operationInputString(input, "workspaceId"),
                    changes: null,
                    recordsOutcome: (status) => status < 400,
                    failureReason: workspaceApprovalFailureReason,
                    transportFailureReason: "workspace_playtesting_approval_failed"
                },
                httpErrorStatuses: WORKSPACE_PLAYTESTING_OPERATION_ERROR_STATUSES
            }),
            output: controlApiWorkspacePlaytestApprovalResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Approve workspace Playtesting",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Workspace Playtesting approvals require an operator.");
                    const workspace = workspacePlaytestingWorkspace(scope.workspace, options.workspaceId);
                    if (!workspace.enabled) {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_workspace_playtesting_disabled",
                            "A disabled workspace cannot receive a Playtesting approval."
                        );
                    }
                    let approved: WorkspacePlaytestApproval;
                    try {
                        const candidate: WorkspacePlaytestApproval = {
                            schema: WORKSPACE_PLAYTEST_APPROVAL_SCHEMA,
                            workspaceId: options.workspaceId,
                            revision: 1,
                            approvalId: randomUUID(),
                            checkoutRoot: options.checkoutRoot,
                            adapterImageDigest: options.adapterImageDigest,
                            workingDirectory: options.workingDirectory,
                            adapterCommand: options.adapterCommand,
                            allowedScenarios: options.allowedScenarios,
                            allowedPolicies: options.allowedPolicies,
                            limits: options.limits,
                            retentionDays: options.retentionDays,
                            issueReporting: options.issueReporting,
                            humanStudyAllowed: options.humanStudyAllowed,
                            approvedAt: new Date().toISOString(),
                            approvedBy: actor,
                            revokedAt: null,
                            revokedBy: null,
                            revocationReason: null
                        };
                        assertWorkspacePlaytestApproval(candidate);
                        approved = new WorkspacePlaytestApprovalRepository().approve(candidate, options.expectedRevision);
                    } catch (error_) {
                        throwWorkspacePlaytestApprovalFailure(error_, "approve");
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: "approve_workspace_playtest",
                        resource: workspacePlaytestApprovalAuditResource(options.workspaceId),
                        outcome: "ok",
                        changes: {
                            approvalId: approved.approvalId,
                            revision: approved.revision,
                            checkoutRoot: approved.checkoutRoot,
                            adapterImageDigest: approved.adapterImageDigest
                        }
                    });
                    return controlApiWorkspacePlaytestApprovalResponseSchema.parse(
                        workspacePlaytestApprovalResponse(options.workspaceId, workspace.enabled, approved)
                    );
                })
        })
        .command(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_REVOKE_OPERATION_NAME, {
            description: "Revoke the current workspace Playtesting approval with a revision-fenced reason. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(workspacePlaytestApprovalRevokeInputSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 4096,
                audit: {
                    action: "revoke_workspace_playtest",
                    resource: (input) => {
                        const workspaceId = operationInputString(input, "workspaceId");
                        return workspaceId === undefined ? "workspace-playtest-approval" : workspacePlaytestApprovalAuditResource(workspaceId);
                    },
                    workspaceId: (input) => operationInputString(input, "workspaceId"),
                    changes: null,
                    recordsOutcome: (status) => status < 400,
                    failureReason: workspaceApprovalFailureReason,
                    transportFailureReason: "workspace_playtesting_approval_failed"
                },
                httpErrorStatuses: WORKSPACE_PLAYTESTING_OPERATION_ERROR_STATUSES
            }),
            output: controlApiWorkspacePlaytestApprovalResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Revoke workspace Playtesting",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Workspace Playtesting revocations require an operator.");
                    const workspace = workspacePlaytestingWorkspace(scope.workspace, options.workspaceId);
                    let revoked: WorkspacePlaytestApproval;
                    try {
                        revoked = new WorkspacePlaytestApprovalRepository().revoke(
                            options.workspaceId,
                            options.approvalId,
                            options.expectedRevision,
                            new Date().toISOString(),
                            actor,
                            options.reason.trim()
                        );
                    } catch (error_) {
                        throwWorkspacePlaytestApprovalFailure(error_, "revoke");
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: "revoke_workspace_playtest",
                        resource: workspacePlaytestApprovalAuditResource(options.workspaceId),
                        outcome: "ok",
                        changes: {
                            approvalId: revoked.approvalId,
                            revision: revoked.revision,
                            revokedAt: revoked.revokedAt,
                            reason: options.reason.trim()
                        }
                    });
                    return controlApiWorkspacePlaytestApprovalResponseSchema.parse(
                        workspacePlaytestApprovalResponse(options.workspaceId, workspace.enabled, revoked)
                    );
                })
        })
        .command(CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_LIST_OPERATION_NAME, {
            description: "List approved visual Playtesting targets for one configured workspace.",
            options: registerAutoDevelopmentOperationPolicy(workspaceVisualPlaytestTargetsListInputSchema, {
                readOnly: true,
                httpErrorStatuses: WORKSPACE_PLAYTESTING_OPERATION_ERROR_STATUSES
            }),
            output: controlApiWorkspaceVisualPlaytestTargetsResponseSchema,
            mcp: {
                title: "List workspace visual Playtesting targets",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const workspace = workspacePlaytestingWorkspace(scope.workspace, options.workspaceId);
                    try {
                        return workspaceVisualPlaytestTargetsResponse(
                            options.workspaceId,
                            workspace.enabled,
                            new WorkspaceVisualPlaytestTargetRepository().list(options.workspaceId)
                        );
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_workspace_visual_target_store_unavailable",
                            "Visual target approval storage is unavailable."
                        );
                    }
                })
        })
        .command(CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_APPROVE_OPERATION_NAME, {
            description: "Create or replace one visual Playtesting target using its current target revision. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(workspaceVisualPlaytestTargetApproveInputSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 32_768,
                audit: {
                    action: "approve_visual_playtest_target",
                    resource: (input) => {
                        const workspaceId = operationInputString(input, "workspaceId");
                        const targetId = operationInputString(input, "targetId");
                        return workspaceId === undefined
                            ? "workspace-visual-playtest-targets"
                            : workspaceVisualPlaytestTargetAuditResource(workspaceId, targetId);
                    },
                    workspaceId: (input) => operationInputString(input, "workspaceId"),
                    changes: null,
                    recordsOutcome: (status) => status < 400,
                    failureReason: visualTargetFailureReason,
                    transportFailureReason: "workspace_visual_target_approval_failed"
                },
                httpErrorStatuses: WORKSPACE_PLAYTESTING_OPERATION_ERROR_STATUSES
            }),
            output: controlApiWorkspaceVisualPlaytestTargetsResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Approve workspace visual Playtesting target",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Visual Playtesting target approvals require an operator.");
                    const workspace = workspacePlaytestingWorkspace(scope.workspace, options.workspaceId);
                    if (!workspace.enabled) {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_workspace_visual_target_disabled",
                            "A disabled workspace cannot receive a visual target approval."
                        );
                    }
                    let saved: WorkspaceVisualPlaytestTargetApproval;
                    let previousTargets: readonly WorkspaceVisualPlaytestTargetApproval[];
                    try {
                        const repository = new WorkspaceVisualPlaytestTargetRepository();
                        previousTargets = repository.list(options.workspaceId);
                        const now = new Date().toISOString();
                        const candidate: WorkspaceVisualPlaytestTargetApproval = {
                            schema: WORKSPACE_VISUAL_PLAYTEST_TARGET_SCHEMA,
                            workspaceId: options.workspaceId,
                            targetId: options.targetId,
                            revision: options.expectedRevision === null ? 1 : options.expectedRevision + 1,
                            approvalId: randomUUID(),
                            name: options.name,
                            entryUrl: options.entryUrl,
                            allowedOrigins: options.allowedOrigins,
                            inputCapabilities: options.inputCapabilities,
                            controlTimingClass: options.controlTimingClass,
                            entryRequirements: options.entryRequirements,
                            sandboxProfile: "transient-browser-profile",
                            capturePolicy: "screenshots-only-redact-or-refuse",
                            limits: options.limits,
                            ...(options.progressPolicy !== undefined && {
                                progressPolicy: options.progressPolicy
                            }),
                            approvedAt: now,
                            approvedBy: actor,
                            revokedAt: null,
                            revokedBy: null,
                            revocationReason: null
                        };
                        assertWorkspaceVisualPlaytestTargetApproval(candidate);
                        saved = repository.approve(candidate, options.expectedRevision);
                    } catch (error_) {
                        throwWorkspaceVisualPlaytestTargetFailure(error_);
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: "approve_visual_playtest_target",
                        resource: workspaceVisualPlaytestTargetAuditResource(options.workspaceId, saved.targetId),
                        outcome: "ok",
                        changes: {
                            origin: new URL(saved.entryUrl).origin,
                            allowedOrigins: saved.allowedOrigins,
                            inputCapabilities: saved.inputCapabilities,
                            controlTimingClass: saved.controlTimingClass,
                            entryRequirements: saved.entryRequirements,
                            limits: saved.limits,
                            progressPolicy: saved.progressPolicy ?? null,
                            revision: saved.revision
                        }
                    });
                    return controlApiWorkspaceVisualPlaytestTargetsResponseSchema.parse(
                        workspaceVisualPlaytestTargetsResponse(options.workspaceId, workspace.enabled, [
                            ...previousTargets.filter((target) => target.targetId !== saved.targetId),
                            saved
                        ])
                    );
                })
        })
        .command(CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_REVOKE_OPERATION_NAME, {
            description: "Revoke one visual Playtesting target with a revision-fenced reason. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(workspaceVisualPlaytestTargetRevokeInputSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 4096,
                audit: {
                    action: "revoke_visual_playtest_target",
                    resource: (input) => {
                        const workspaceId = operationInputString(input, "workspaceId");
                        const targetId = operationInputString(input, "targetId");
                        return workspaceId === undefined
                            ? "workspace-visual-playtest-targets"
                            : workspaceVisualPlaytestTargetAuditResource(workspaceId, targetId);
                    },
                    workspaceId: (input) => operationInputString(input, "workspaceId"),
                    changes: null,
                    recordsOutcome: (status) => status < 400,
                    failureReason: visualTargetFailureReason,
                    transportFailureReason: "workspace_visual_target_approval_failed"
                },
                httpErrorStatuses: WORKSPACE_PLAYTESTING_OPERATION_ERROR_STATUSES
            }),
            output: controlApiWorkspaceVisualPlaytestTargetsResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Revoke workspace visual Playtesting target",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Visual Playtesting target revocations require an operator.");
                    const workspace = workspacePlaytestingWorkspace(scope.workspace, options.workspaceId);
                    let revoked: WorkspaceVisualPlaytestTargetApproval;
                    let previousTargets: readonly WorkspaceVisualPlaytestTargetApproval[];
                    try {
                        const repository = new WorkspaceVisualPlaytestTargetRepository();
                        previousTargets = repository.list(options.workspaceId);
                        revoked = repository.revoke(
                            options.workspaceId,
                            options.targetId,
                            options.approvalId,
                            options.expectedRevision,
                            new Date().toISOString(),
                            actor,
                            options.reason.trim()
                        );
                    } catch (error_) {
                        throwWorkspaceVisualPlaytestTargetFailure(error_);
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: "revoke_visual_playtest_target",
                        resource: workspaceVisualPlaytestTargetAuditResource(options.workspaceId, options.targetId),
                        outcome: "ok",
                        changes: {
                            approvalId: revoked.approvalId,
                            revision: revoked.revision
                        }
                    });
                    return controlApiWorkspaceVisualPlaytestTargetsResponseSchema.parse(
                        workspaceVisualPlaytestTargetsResponse(
                            options.workspaceId,
                            workspace.enabled,
                            previousTargets.map((target) => (target.targetId === revoked.targetId ? revoked : target))
                        )
                    );
                })
        })
        .command("manage-workspace-command-scripts", {
            description: "Approve or revoke exactly the scripts declared by one workspace. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(workspaceCommandScriptsInputSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 8192,
                audit: {
                    action: (input) =>
                        operationInputString(input, "action") === "revoke" ? "revoke_workspace_command_scripts" : "approve_workspace_command_scripts",
                    resource: (input) => {
                        const workspaceId = operationInputString(input, "workspaceId");
                        return workspaceId ? `workspace-command-scripts:${workspaceId}` : "workspace-command-scripts";
                    },
                    workspaceId: (input) => operationInputString(input, "workspaceId"),
                    changes: (input) => ({
                        action: operationInputString(input, "action")
                    }),
                    recordsOutcome: (status, errorCode) =>
                        status < 400 || (errorCode !== undefined && Object.hasOwn(WORKSPACE_COMMAND_SCRIPTS_OPERATION_ERROR_STATUSES, errorCode)),
                    failureReason: (_status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        return errorCode === "VALIDATION_ERROR" ? "invalid_input" : "workspace_command_scripts_failed";
                    },
                    transportFailureReason: "workspace_command_scripts_failed"
                },
                httpErrorStatuses: WORKSPACE_COMMAND_SCRIPTS_OPERATION_ERROR_STATUSES
            }),
            output: workspaceCommandScriptsOutputSchema,
            mcp: operatorActor
                ? {
                      title: "Manage workspace command script approval",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Workspace command script approvals require an operator.");
                    try {
                        const result = manageWorkspaceCommandScripts(scope.workspace, environment, options);
                        auditMutation({
                            actor,
                            actorVerified: true,
                            role: "operator",
                            action: options.action === "approve" ? "approve_workspace_command_scripts" : "revoke_workspace_command_scripts",
                            resource: `workspace-command-scripts:${options.workspaceId}`,
                            outcome: "ok",
                            changes:
                                result.action === "approve"
                                    ? {
                                          scripts: result.scripts,
                                          approvedAt: result.approvedAt
                                      }
                                    : { revoked: result.revoked }
                        });
                        return result;
                    } catch (error_) {
                        if (error_ instanceof WorkspaceCommandScriptsError) {
                            throw new AutoDevelopmentDiagnosticsError(error_.code, error_.message);
                        }
                        throw error_;
                    }
                })
        })
        .command(GITHUB_CONTROL_OPERATION_NAMES.workflows, {
            description: [
                "Read the GitHub Actions workflow catalog, the observed Actions runtime state, the bounded recent run sample,",
                "the operator write capabilities, and the local scheduler policy for AutoDev-managed jobs."
            ].join(" "),
            options: z.object({}).strict(),
            output: controlApiGithubResponseSchema,
            mcp: {
                title: "Get GitHub workflows",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return controlApiGithubResponseSchema.parse(
                        await githubWorkflowsView(scope.workspace, {
                            actorRole: githubActorRole(operatorActor)
                        })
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
                maxRequestBodyBytes: 4096,
                audit: {
                    action: GITHUB_CONTROL_AUDIT_ACTIONS.workflowEnablement,
                    resource: (input) => {
                        const workflowId = operationInputString(input, "workflowId");
                        return workflowId === undefined ? GITHUB_CONTROL_AUDIT_RESOURCE : githubWorkflowAuditResource(workflowId);
                    },
                    changes: null,
                    recordsOutcome: (status, errorCode) => status < 400 || (errorCode !== undefined && GITHUB_CONTROL_ERROR_STATUS.has(errorCode)),
                    failureReason: (_status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        return errorCode === "VALIDATION_ERROR" ? "invalid_body" : "github_mutation_failed";
                    },
                    transportFailureReason: "github_mutation_failed"
                },
                httpErrorStatuses: GITHUB_CONTROL_ERROR_STATUSES
            }),
            output: controlApiGithubWorkflowEnablementPatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update GitHub workflow enablement",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireGithubOperator(operatorActor);
                    const result = await updateGithubWorkflowEnablement(
                        scope.workspace,
                        options.workflowId,
                        {
                            enabled: options.enabled,
                            expectedState: options.expectedState
                        },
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
                        changes: {
                            workflowId: options.workflowId,
                            enabled: options.enabled,
                            observedState: result.data.observedState
                        }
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
                maxRequestBodyBytes: 4096,
                audit: {
                    action: GITHUB_CONTROL_AUDIT_ACTIONS.managedJobEnablement,
                    resource: (input) => {
                        const jobId = operationInputString(input, "jobId");
                        return jobId === undefined ? GITHUB_CONTROL_AUDIT_RESOURCE : githubManagedJobAuditResource(jobId);
                    },
                    changes: null,
                    recordsOutcome: (status, errorCode) => status < 400 || (errorCode !== undefined && GITHUB_CONTROL_ERROR_STATUS.has(errorCode)),
                    failureReason: (_status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        return errorCode === "VALIDATION_ERROR" ? "invalid_body" : "github_mutation_failed";
                    },
                    transportFailureReason: "github_mutation_failed"
                },
                httpErrorStatuses: GITHUB_CONTROL_ERROR_STATUSES
            }),
            output: controlApiGithubManagedJobPatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update a GitHub managed job",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireGithubOperator(operatorActor);
                    const result = updateGithubManagedJobPolicy(
                        scope.workspace,
                        options.jobId,
                        {
                            enabled: options.enabled,
                            expectedRevision: options.expectedRevision
                        },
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
                        changes: {
                            jobId: options.jobId,
                            enabled: options.enabled,
                            revision: result.data.revision
                        }
                    });
                    return controlApiGithubManagedJobPatchResponseSchema.parse(result.data);
                })
        })
        .command("list-chatgpt-conversation-aliases", {
            description: "List verified ChatGPT conversation identities retained for diagnostics lookup.",
            options: registerAutoDevelopmentOperationPolicy(z.object({}).strict(), { requiredRole: "operator" }),
            output: chatgptConversationAliasesOutputSchema,
            mcp: operatorActor
                ? {
                      title: "List verified ChatGPT conversation identities",
                      annotations: READ_ONLY_MCP_ANNOTATIONS
                  }
                : false,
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
                                    sessionId: nativeSessionIdentity({
                                        client: "chatgpt",
                                        sessionId: alias.conversationKey
                                    })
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
            mcp: operatorActor
                ? {
                      title: "Begin ChatGPT conversation verification",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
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
            mcp: {
                title: "Look up a verified ChatGPT conversation",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "Compare session investigation metrics",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: {
                title: "List external workspace admissions",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) => execute({ error }, () => externalWorkspaceAdmissionsView(environment))
        })
        .command("admit-external-workspace", {
            description:
                "Admit a verified external conversation digest to an authorized workspace. Requires an operator and the current admission revision.",
            options: registerAutoDevelopmentOperationPolicy(externalWorkspaceAdmissionInputSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 32_768,
                audit: {
                    action: "update_external_workspace_admissions",
                    resource: () => "/control/mcp-gateway/external-workspaces",
                    changes: null,
                    failureReason: (status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        if (errorCode?.startsWith("autodev_external_workspace_")) {
                            return errorCode.slice("autodev_external_workspace_".length);
                        }
                        return status === 400 ? "invalid_body" : "admission_apply_failed";
                    },
                    transportFailureReason: "admission_apply_failed"
                },
                httpErrorStatuses: EXTERNAL_WORKSPACE_ERROR_STATUSES
            }),
            output: externalWorkspaceAdmissionsStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Admit an external workspace",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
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
                        ...(options.rebind !== undefined && {
                            rebind: options.rebind
                        })
                    });
                    return externalWorkspaceAdmissionsView(environment);
                })
        })
        .command("revoke-external-workspace", {
            description: "Revoke an external conversation workspace binding. Requires an operator and the current admission revision.",
            options: registerAutoDevelopmentOperationPolicy(externalWorkspaceRevocationInputSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 32_768,
                audit: {
                    action: "update_external_workspace_admissions",
                    resource: () => "/control/mcp-gateway/external-workspaces",
                    changes: null,
                    failureReason: (status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        if (errorCode?.startsWith("autodev_external_workspace_")) {
                            return errorCode.slice("autodev_external_workspace_".length);
                        }
                        return status === 400 ? "invalid_body" : "admission_apply_failed";
                    },
                    transportFailureReason: "admission_apply_failed"
                },
                httpErrorStatuses: EXTERNAL_WORKSPACE_ERROR_STATUSES
            }),
            output: externalWorkspaceAdmissionsStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Revoke an external workspace",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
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
            mcp: {
                title: "Get global ChatGPT goal status",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) => execute({ error }, () => readChatgptGoalStatus(environment))
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.probes, {
            description: "Read recent ChatGPT goal diagnostic probe evidence.",
            options: z.object({}).strict(),
            output: chatgptGoalProbeListOutputSchema,
            mcp: {
                title: "List ChatGPT goal probes",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () =>
                    chatgptGoalProbeListOutputSchema.parse({
                        probes: readChatgptGoalStatus(environment).diagnosticProbes
                    })
                )
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.lastClear, {
            description: "Read the last operator clear receipt for one ChatGPT goal record.",
            options: z.strictObject({
                recordKey: z.string().regex(CHATGPT_GOAL_RECORD_KEY_PATTERN)
            }),
            output: chatgptGoalLastClearOutputSchema,
            mcp: {
                title: "Get ChatGPT goal clear receipt",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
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
            mcp: operatorActor
                ? {
                      title: "Pause a ChatGPT goal",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, {
                        action: "pause",
                        ...chatgptGoalOperatorTarget(options)
                    })
                )
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.resume, {
            description: "Resume a ChatGPT goal at its expected revision after verifying settled workspace work. Requires an operator.",
            options: chatgptGoalRecordMutationOptionsSchema,
            output: chatgptGoalsStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Resume a ChatGPT goal",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, {
                        action: "resume",
                        ...chatgptGoalOperatorTarget(options)
                    })
                )
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.cancel, {
            description: "Cancel a ChatGPT goal at its expected revision. Requires an operator.",
            options: chatgptGoalRecordMutationOptionsSchema,
            output: chatgptGoalsStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Cancel a ChatGPT goal",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, {
                        action: "cancel",
                        ...chatgptGoalOperatorTarget(options)
                    })
                )
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.clear, {
            description: "Clear a settled ChatGPT goal with a settlement note at its expected revision. Requires an operator.",
            options: chatgptGoalRecordMutationOptionsSchema,
            output: chatgptGoalsStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Clear a ChatGPT goal",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, {
                        action: "clear",
                        ...chatgptGoalOperatorTarget(options)
                    })
                )
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.reconcile, {
            description: "Reconcile an ambiguous ChatGPT goal continuation dispatch at its expected revision. Requires an operator.",
            options: chatgptGoalReconcileOptionsSchema,
            output: chatgptGoalsStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Reconcile a ChatGPT goal dispatch",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, {
                        action: "reconcile_ambiguous",
                        ...chatgptGoalOperatorTarget(options),
                        dispatchId: options.dispatchId,
                        outcome: options.outcome
                    })
                )
        });
    if (!workspaceGoalOperations) return operations.command(playtestingOperations);
    return operations.command(workspaceGoalOperations!).command(playtestingOperations);
}
