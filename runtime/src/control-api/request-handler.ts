import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import path from "node:path";

import { SpanStatusCode } from "@opentelemetry/api";
import {
    buildReconciliationView,
    CHATGPT_CONVERSATION_VERIFICATION_CONTROL_PATH,
    CHATGPT_CONVERSATION_VERIFICATION_SCHEMA_ID,
    CHATGPT_GOALS_CONTROL_PATH,
    CHATGPT_GOALS_SCHEMA_ID,
    CHATGPT_TUNNEL_CONTROL_PATH,
    chatgptConversationVerificationRequestSchema,
    chatgptGoalOperatorMutationSchema,
    type ChatgptGoalsStatus,
    CONTROL_API_CONTRACT,
    CONTROL_API_EVALUATIONS_SCHEMA_ID,
    CONTROL_API_MCP_RUNTIME_SCHEMA_ID,
    CONTROL_API_MODEL_PATCH_SCHEMA_ID,
    CONTROL_API_PROVIDER_HOST_PATCH_SCHEMA_ID,
    CONTROL_API_PROVIDER_MODEL_DISCOVERY_SCHEMA_ID,
    CONTROL_API_RUNTIME_SCHEMA_ID,
    CONTROL_API_TOOLS_SCHEMA_ID,
    type ControlApiAgentDetailResponse,
    controlApiAgentEnablementPatchRequestSchema,
    type ControlApiAgentEnablementPatchResponse,
    type ControlApiAgentRecord,
    type ControlApiAgentsResponse,
    type ControlApiAllocation,
    controlApiConcurrencyPatchRequestSchema,
    type ControlApiContractResponse,
    type ControlApiEvaluationsResponse,
    controlApiGithubManagedJobPatchRequestSchema,
    controlApiGithubWorkflowEnablementPatchRequestSchema,
    type ControlApiHookDeclaration,
    type ControlApiHookEvent,
    type ControlApiHooksResponse,
    type ControlApiLiveAgentCounts,
    type ControlApiLiveSessions,
    type ControlApiMcpAppliedServer,
    type ControlApiMcpDeclaredServer,
    type ControlApiMcpGateway,
    type ControlApiMcpRuntimeHealth,
    type ControlApiMcpRuntimeHealthCounts,
    controlApiMcpServerPatchRequestSchema,
    type ControlApiMcpServerPatchResponse,
    type ControlApiMcpsResponse,
    controlApiModelEnablementPatchRequestSchema,
    type ControlApiModelPatchResponse,
    type ControlApiModelsResponse,
    type ControlApiPermissionPolicy,
    type ControlApiPermissionsResponse,
    type ControlApiPromptDetailResponse,
    type ControlApiPromptsResponse,
    type ControlApiPromptVersionResponse,
    type ControlApiPromptVersionsResponse,
    type ControlApiProviderAgentModelPatchResponse,
    type ControlApiProviderCheckResponse,
    type ControlApiProviderEnabledPatchResponse,
    type ControlApiProviderHealth,
    controlApiProviderHostPatchRequestSchema,
    type ControlApiProviderHostPatchResponse,
    type ControlApiProviderLimitsPatchResponse,
    type ControlApiProviderModelApi,
    type ControlApiProviderModelDiscovery,
    type ControlApiProviderModelsResponse,
    type ControlApiProviderRecord,
    type ControlApiProviderRoleAssignment,
    type ControlApiProviderRolePatchResponse,
    type ControlApiProvidersResetRequest,
    type ControlApiProvidersResetResponse,
    type ControlApiProvidersResponse,
    type ControlApiProviderVersionsResponse,
    type ControlApiRoutingResponse,
    type ControlApiRuntimeResponse,
    type ControlApiSkillContentResponse,
    type ControlApiSkillsResponse,
    type ControlApiToolsResponse,
    controlApiWorkspacePatchRequestSchema,
    type ControlApiWorkspacePatchResponse,
    type ControlApiWorkspacesResponse,
    EXTERNAL_WORKSPACE_ADMISSION_CONTROL_PATH,
    EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID,
    externalWorkspaceAdmissionMutationSchema,
    type ExternalWorkspaceAdmissionsStatus,
    type HookAction,
    type HookEvent,
    isAntigravityProvider,
    isSelectableProviderModelDiscovery,
    LOCAL_CONTROL_API_ACTOR,
    type McpServerApprovedCatalogue,
    type McpServerResource,
    type OperationHistoryEntry,
    PROVIDER_ROLES,
    providerHealthReadiness,
    type ProviderRole,
    type ProviderRoleAssignment,
    QUALIFICATION_CONTROL_PATH,
    type QuotaAxiReport,
    type ReconciliationDiff,
    type ReconciliationEvidence,
    type ReconciliationStatus,
    type ReconciliationView,
    RUNTIME_OBSERVATION_SIGNAL_INVENTORY,
    type SkillScopeFacts,
    type ToolCatalogItem,
    workspaceConfigHealth,
    type WorkspaceRuntimeAvailability
} from "@simulatorlife/autodev-core";
import {
    auditEnvelopesToHistory,
    boundReconciliationError,
    ConfigRepository,
    contractSkillRoles,
    EvaluationRepository,
    EvaluationSourceUnavailableError,
    executionContractRevision,
    getDefaultRestrictedHumanResponseRepository,
    PlaytestRepository,
    readAppliedPermissionPolicyFile,
    readPermissionPolicySource,
    reconcileDiffSummary,
    reconcileDiffWithIdentifier,
    resolveSkillScopes,
    type RestrictedHumanResponseRepository,
    RULE_SYNC_COMMAND_HISTORY_MAX_PAGE_SIZE,
    RULE_SYNC_COMMAND_HISTORY_PAGE_SIZE,
    type RuleSyncCommandHistoryPage,
    RuleSyncMcpConflictError,
    RuleSyncMcpValidationError,
    RuleSyncRepository,
    RuleSyncSkillConflictError,
    RuleSyncSkillSourceUnavailableError,
    RuleSyncSkillValidationError,
    ToolCatalogAdapter,
    updateWorkspaceCatalogEntry,
    WorkspaceCatalogConflictError,
    type WorkspaceCatalogField,
    WorkspaceCatalogUnknownWorkspaceError,
    WorkspaceCatalogValidationError,
    type WorkspaceCatalogWrite,
    WorkspacePlaytestApprovalRepository,
    type WorkspaceVisualPlaytestTargetRepository
} from "@simulatorlife/autodev-data";
import { parseRuleSyncFrontmatter } from "@simulatorlife/autodev-data/rulesync-parser";
import { parseRuleSyncSubagent, SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import {
    chatgptTunnelStatus,
    commandCatalogueHomes,
    dependencyEnvironment,
    doesInstalledSkillMatch,
    ensureMcpGateway,
    isMcpGatewayReady,
    materializeCurrentMcpConfig,
    MCP_GATEWAY_LABEL,
    mcpGatewayRoleSurfaceUrl,
    type McpGatewayState,
    mcpGatewaySurfaceStatus,
    publishedCommandCatalogueApproval,
    readInstalledMcpGatewayConfig,
    readMcpGatewayRuntimeEvidence,
    readMcpGatewayState,
    RUNTIME_SOURCE_LINK,
    tunnelMutationSchema
} from "@simulatorlife/autodev-runtime/platform";
import { getDefaultConcurrencyManager } from "@simulatorlife/autodev-runtime/router/concurrency";
import { COOLDOWNS } from "@simulatorlife/autodev-runtime/router/cooldown";
import { getDefaultRouterLifecycle } from "@simulatorlife/autodev-runtime/router/lifecycle";
import { getDefaultPersistenceManager } from "@simulatorlife/autodev-runtime/router/persistence";
import { NO_EXCLUDED_CANDIDATES, providerModelKey } from "@simulatorlife/autodev-runtime/router/routing";
import { ROUTES, ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";
import { getDefaultUsageTracker } from "@simulatorlife/autodev-runtime/router/usage";
import { findAcpExecutor } from "@simulatorlife/autodev-runtime/shared/acp-executors";
import { codexProjectedHookCommand } from "@simulatorlife/autodev-runtime/shared/codex-host-argument";
import { modelApiHostsFor } from "@simulatorlife/autodev-runtime/shared/model-api-providers";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { claudeModelAlias } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import { readRuntimeSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { runCommand } from "@simulatorlife/autodev-runtime/shared/subprocess";
import { MCP_SERVER_COMMANDS, WEB_FETCH_TOOL, WEB_SEARCH_TOOL } from "@simulatorlife/autodev-runtime/shared/tool-names";

import { createChatgptConversationAliasStore, diagnosticsVerificationPrompt } from "../mcp/chatgpt-conversation-aliases.ts";
import {
    applyGatewayOperatorGoalAction,
    GoalWorkSettlementError,
    listGatewayBrowserTabs,
    listGatewayOperatorGoalProbes,
    listGatewayOperatorGoals
} from "../mcp/chatgpt-goal-operator.ts";
import { hasGoalContinuationWidget } from "../mcp/chatgpt-goal-ui.ts";
import { summarizeGoalProgressEvidence } from "../mcp/chatgpt-goals.ts";
import { admitExternalWorkspace, revokeExternalWorkspace } from "../mcp/external-workspace-admission.ts";
import { ExternalWorkspaceAdmissionError, readExternalWorkspaceState, toBindingView } from "../mcp/external-workspace-state.ts";
import { WORKSPACE_CONTROL_SERVER } from "../mcp/workspace-control.ts";
import type { PlaytestRunControl } from "../playtesting/run-control.ts";
import { getDefaultPlaytestRunControl } from "../playtesting/run-control-service.ts";
import { errorBody, ROUTER_INSTANCE_ID, sendJson } from "../router/proxy.ts";
import { routerTelemetryTracer } from "../router/telemetry.ts";
import {
    declaredDelegatedRoleNames,
    executionContractFile,
    getDefaultExecutionContract,
    hasRoleContract,
    isExecutionContractObserved
} from "../shared/execution-contract.ts";
import { mcpGatewayDirectory } from "../shared/local-admission.ts";
import { createSerialQueue } from "../shared/serial-queue.ts";
import { compareStrings } from "../shared/sorting.ts";
import { githubWorkflowsView, updateGithubManagedJobPolicy, updateGithubWorkflowEnablement } from "./github.ts";
import { readControlApiJsonObject } from "./json-request-body.ts";
import { didHandlePlaytestingControlApiRequest, type PlaytestingControlRepository } from "./playtesting.ts";
import { didHandlePlaytestingHumanStudyControlApiRequest, type PlaytestingHumanStudyRepository } from "./playtesting-human-studies.ts";
import { didHandlePlaytestingRunControlRequest, isPlaytestingRunControlPath } from "./playtesting-run-control.ts";
import { CONTROL_API_OPERATIONS_PATH, didHandleAutoDevelopmentOperationsRequest } from "./operations.ts";
import { QualificationRunUnavailableError, qualificationView } from "./qualification.ts";
import { createAutoDevelopmentCli } from "../operations/autodev.ts";
import { didHandleWorkspacePlaytestingApprovalRequest } from "./workspace-playtesting.ts";
import { didHandleWorkspaceVisualPlaytestTargetRequest } from "./workspace-visual-playtesting.ts";

export type { GithubWorkflowsViewOptions } from "./github.ts";

const EMPTY_REASONING_EFFORTS: ReadonlySet<unknown> = new Set([undefined, null, ""]);
const PROVIDER_ROLE_PRIORITIES: ReadonlySet<unknown> = new Set([1, 2, 3, "auto", "disabled"]);

function isProviderRolePriority(value: unknown): value is ProviderRoleAssignment["priority"] {
    return PROVIDER_ROLE_PRIORITIES.has(value);
}

/**
The session-diagnostics routes, as the dispatcher calls them.

The diagnostics family owns its own routes; the dispatcher owns the routing
table. The registration is how a family joins that table without the
dispatcher importing every family -- the dispatcher's own dependency
ceiling is what forces the arrangement.
*/
export type ControlApiDiagnosticsHandler = (
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    codexHome: string | undefined,
    repositoryRoot: string | undefined
) => Promise<boolean>;

/**
Register the Control API's session-diagnostics routes.
*/
export function setControlApiDiagnosticsHandler(handler: ControlApiDiagnosticsHandler | null): void {
    controlApiSources.diagnosticsHandler = handler;
}

/**
Answer a diagnostics request, when the family is registered.
*/
function isRespondDiagnosticsRoute(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    options: ControlApiRequestOptions
): Promise<boolean> {
    const handler = controlApiSources.diagnosticsHandler;
    if (handler === null) return Promise.resolve(false);
    return handler(request, response, pathname, options.codexHome, options.repositoryRoot);
}

export const CONTROL_API_BASE = "/control";
export const CONTROL_API_PATHS = {
    contracts: CONTROL_API_CONTRACT.path,
    agents: "/control/agents",
    providers: "/control/providers",
    providersReset: "/control/providers/reset",
    providerModels: "/control/provider-models",
    providerVersions: "/control/provider-versions",
    models: "/control/models",
    mcps: "/control/mcps",
    mcpRuntime: "/control/mcp-runtime",
    mcpApplied: "/control/mcp-applied",
    tools: "/control/tools",
    skills: "/control/skills",
    hooks: "/control/hooks",
    hooksApplied: "/control/hooks-applied",
    permissions: "/control/permissions",
    prompts: "/control/prompts",
    workspaces: "/control/workspaces",
    routing: "/control/routing",
    runtime: "/control/runtime",
    evaluations: "/control/evaluations",
    github: "/control/github",
    playtesting: "/control/playtesting",
    playtestingReadiness: "/control/playtesting/readiness",
    playtestingInitialization: "/control/playtesting/initialize",
    concurrency: "/control/runtime/concurrency",
    diagnostics: "/control/diagnostics",
    operations: CONTROL_API_OPERATIONS_PATH,
    qualification: QUALIFICATION_CONTROL_PATH
} as const;

const PLAYTESTING_CAPABILITIES_PATH = `${CONTROL_API_PATHS.playtesting}/capabilities`;
const PLAYTESTING_RUNS_PATH = `${CONTROL_API_PATHS.playtesting}/runs`;
const PLAYTEST_SERVICE_NOT_MATCHED = { kind: "not-matched" } as const;

const PROVIDER_ROLE_PATH = new RegExp(`^/control/providers/([a-zA-Z0-9._-]+)/roles/(${PROVIDER_ROLES.join("|")})$`, "u");
const PROVIDER_AGENT_MODEL_PATH = /^\/control\/providers\/([a-zA-Z0-9._-]+)\/agents\/([a-z0-9-]+)$/u;
const PROVIDER_LIMITS_PATH = /^\/control\/providers\/([a-zA-Z0-9._-]+)\/limits$/u;
const PROVIDER_HOST_PATH = /^\/control\/providers\/([a-zA-Z0-9._-]+)\/host$/u;
const PROVIDER_PATH = /^\/control\/providers\/([a-zA-Z0-9._-]+)$/u;
const UNKNOWN_PROVIDER_ERROR = "autodev_control_api_unknown_provider";
const UNKNOWN_PROVIDER_MESSAGE = "Unknown provider.";
const PROVIDER_CHECK_PATH = /^\/control\/providers\/([a-zA-Z0-9._-]+)\/check$/u;
const GITHUB_WORKFLOW_ENABLEMENT_PATH = /^\/control\/github\/workflows\/([^/]+)$/u;
const GITHUB_MANAGED_JOB_PATH = /^\/control\/github\/jobs\/([^/]+)$/u;
const DEFAULT_REPO_ROOT = resolveRuntimeSourceRoot(import.meta.dirname, process.env.AUTODEV_REPO_ROOT);

const MODEL_EFFORT_SUFFIX = /-(low|medium|high)$/;
function modelEffort(model: unknown): string | null {
    return typeof model === "string" ? (MODEL_EFFORT_SUFFIX.exec(model)?.[1] ?? null) : null;
}

interface ModelCatalogReasoningInfo {
    readonly defaultLevel: string | null;
    readonly supportedLevels: readonly string[];
}

interface CachedModelCatalog {
    readonly mtimeMs: number;
    readonly reasoningLevels: Map<string, ModelCatalogReasoningInfo>;
    readonly displayNames: Map<string, string>;
}
const MODEL_CATALOG_CACHE = new Map<string, CachedModelCatalog>();

/**
The reasoning level a catalog entry defaults to, or `null` when it declares
none. A catalog is untrusted JSON, so every field is read as `unknown`.
*/
function catalogDefaultReasoningLevel(entry: object): string | null {
    const raw = (entry as { default_reasoning_level?: unknown }).default_reasoning_level;
    return typeof raw === "string" ? raw : null;
}

/**
The reasoning levels a catalog entry supports, in the order it lists them.
*/
function catalogSupportedReasoningLevels(entry: object): readonly string[] {
    const raw = (entry as { supported_reasoning_levels?: unknown }).supported_reasoning_levels;
    if (!Array.isArray(raw)) return [];
    const levels: string[] = [];
    for (const item of raw) {
        if (item && typeof item === "object" && typeof (item as { effort?: unknown }).effort === "string") {
            levels.push((item as { effort: string }).effort);
        }
    }
    return levels;
}

/**
The display name a catalog entry declares, or `null` when it declares none.
*/
function catalogDisplayName(entry: object): string | null {
    const raw = (entry as { display_name?: unknown }).display_name;
    return typeof raw === "string" ? raw : null;
}

function loadModelCatalogData(catalogPath: string): CachedModelCatalog {
    const stat = statSync(catalogPath);
    const cached = MODEL_CATALOG_CACHE.get(catalogPath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
        return cached;
    }
    const levels = new Map<string, ModelCatalogReasoningInfo>();
    const names = new Map<string, string>();
    try {
        const parsed = JSON.parse(readFileSync(catalogPath, "utf8")) as {
            models?: unknown;
        };
        if (Array.isArray(parsed.models)) {
            for (const entry of parsed.models as unknown[]) {
                if (!entry || typeof entry !== "object") continue;
                const slug = (entry as { slug?: unknown }).slug;
                if (typeof slug !== "string") continue;
                levels.set(slug, {
                    defaultLevel: catalogDefaultReasoningLevel(entry),
                    supportedLevels: catalogSupportedReasoningLevels(entry)
                });
                const displayName = catalogDisplayName(entry);
                if (displayName !== null) names.set(slug, displayName);
            }
        }
    } catch {
        // An unreadable catalog leaves reasoning levels and display names unobserved.
    }
    const result: CachedModelCatalog = {
        mtimeMs: stat.mtimeMs,
        reasoningLevels: levels,
        displayNames: names
    };
    MODEL_CATALOG_CACHE.set(catalogPath, result);
    return result;
}

/**
The reasoning levels one catalog declares, or an empty map when the catalog
is absent or unreadable. An absent catalog leaves the levels unobserved,
which is not the same statement as "this model supports no effort".
*/
function catalogReasoningLevels(catalogPath: string): Map<string, ModelCatalogReasoningInfo> {
    if (!existsSync(catalogPath)) return new Map();
    try {
        return loadModelCatalogData(catalogPath).reasoningLevels;
    } catch {
        return new Map();
    }
}

/**
The catalog that owns a provider's models:
`config/catalogs/<provider>-model-catalog.json`.
*/
function providerCatalogPath(provider: string, repositoryRoot: string = DEFAULT_REPO_ROOT): string {
    return path.join(repositoryRoot, "config", "catalogs", `${provider}-model-catalog.json`);
}

/**
The reasoning levels a provider's models declare, read from the provider's
own catalog.

A model the catalog does not declare is absent from the map. That is the
difference this distinction buys: an absent model has *unobserved* levels, so
the Runtime cannot say it supports no effort, only that no catalog states
which efforts it supports.
*/
function providerReasoningLevels(provider: string): Map<string, ModelCatalogReasoningInfo> {
    return catalogReasoningLevels(providerCatalogPath(provider));
}

/**
A model's catalog entry. The Claude subscription catalog names a family by
the alias Claude serves it under (`sonnet`), so a versioned id the operator
assigned (`claude-sonnet-5-5`) is looked up under its alias when the catalog
does not name it exactly.
*/
function catalogReasoning(catalog: ReadonlyMap<string, ModelCatalogReasoningInfo>, provider: string, model: string): ModelCatalogReasoningInfo | undefined {
    const exact = catalog.get(model);
    if (exact !== undefined || provider !== "claude") return exact;
    const alias = claudeModelAlias(model);
    return alias === null ? undefined : catalog.get(alias);
}

/**
Whether a submitted agent limit is usable. `null` is Unlimited; any other
value must be an integer of at least one, so a zero, a fraction, a string or
a non-finite number cannot become an active limit.
*/
function isAgentLimitBody(value: unknown): boolean {
    return value === null || (typeof value === "number" && Number.isFinite(value) && Number.isSafeInteger(value) && value >= 1);
}
const MODEL_PATH = /^\/control\/models\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/u;
const AGENT_DETAIL_PATH = /^\/control\/agents\/([a-zA-Z0-9._-]+)$/u;
const PROMPT_DETAIL_PATH = /^\/control\/prompts\/([a-zA-Z0-9._-]+)$/u;
const MCP_SERVER_PATH = /^\/control\/mcps\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/u;
/**
One workspace's own configuration route.

The owner and the repository are separate segments, because a workspace is
an `owner/repository` pair and the route has to name it the way the Console
names it. A percent-encoded slash inside one segment would be a different
key from the pair the catalog is indexed by.
*/
const WORKSPACE_DETAIL_PATH = /^\/control\/workspaces\/([^/\s]+)\/([^/\s]+)$/u;
const SKILL_CONTENT_PATH = /^\/control\/skills\/([a-z0-9-]{1,64})\/content$/u;

/**
The one serial queue for every Control API mutation that persists the
Runtime's shared router state (provider role, provider enabled, provider
limits, model enabled, agent enablement, runtime concurrency, and the
providers reset). One queue rather than one per resource, because reset
spans multiple provider settings and must not interleave with a mutation
whose failure rollback could otherwise overwrite part of that state.
*/
const serializeRouterStateMutation = createSerialQueue();

/**
The contract's digest, read without throwing.

A contract that cannot be read is reported as `null` rather than as a
revision: the assignment view must still render, and it has to be able to say
that the revision is unavailable instead of refusing to draw.
*/
function readContract(file: string): string {
    try {
        return readFileSync(file, "utf8");
    } catch {
        return "";
    }
}
const PROMPT_COMMAND_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const GIT_REVISION_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const ACTOR_ID_PATTERN = /^[A-Za-z0-9@._:+-]{1,128}$/u;
const CONTROL_API_COLLATOR = new Intl.Collator();
const EXECUTION_CONTRACT_SOURCE = "execution-contract" as const;
const MD_EXTENSION_PATTERN = /\.md$/u;
const CONTROL_VARY_HEADER = "Authorization, X-AutoDev-Actor";
/**
The audit reason for a request whose method the route does not accept.

Named because it is one reason and it is written in one place: a reason
spelled out at every call site is a reason the audit log can spell two
ways.
*/
const AUDIT_REASON_METHOD_NOT_ALLOWED = "method_not_allowed";
/**
The methods a route that is read and written allows.

Named because it is one answer -- what a route allows -- and it is written
in four places.
*/
const ALLOWED_METHODS_READ_AND_PATCH = "GET, PATCH";
/**
Where the MCP runtime observations come from.

Named so the reader can tell an observation apart from a declaration: the
MCP catalog's source is `.rulesync/mcp.jsonc`, and this is the Runtime's own
telemetry of the servers it has seen.
*/
const MCP_RUNTIME_EVIDENCE_SOURCE = "mcp-gateway";

export type ControlApiRole = "viewer" | "operator";

/**
Trusted host options for isolated Control API integration tests.
*/
export interface ControlApiRequestOptions {
    readonly repositoryRoot?: string;
    readonly codexHome?: string;
    /**
  The user's home directory, which is where the runtime's skills are
  installed. The host owns it; a request never chooses it.
  */
    readonly home?: string;
    /**
  Test seams for Data-owned readers; never supplied by a request.
  */
    readonly playtestingRepository?: PlaytestingControlRepository;
    readonly playtestingHumanStudyRepository?: PlaytestingHumanStudyRepository;
    readonly restrictedHumanResponseRepository?: RestrictedHumanResponseRepository;
    /**
  Must be the same Runtime run-control instance exposed by the MCP facade.
  */
    readonly playtestingRunControl?: PlaytestRunControl;
    readonly workspacePlaytestApprovalRepository?: WorkspacePlaytestApprovalRepository;
    readonly workspaceVisualPlaytestTargetRepository?: WorkspaceVisualPlaytestTargetRepository;
}

export interface ControlApiActor {
    actor: string;
    role: ControlApiRole;
    /**
  Private Playtesting credential; its route and bound role are enforced.
  */
    readonly playtestingService?: true;
    readonly playtestingServiceRole?: "playtester" | "validator" | "root" | "operator";
}
export interface ControlApiConfig {
    serviceToken: string;
    viewers: ReadonlySet<string>;
    operators: ReadonlySet<string>;
}
export type ControlApiAvailability = { enabled: false; reason: string } | { enabled: true; config: ControlApiConfig };
export type ControlApiAuthorization =
    | ({ authorized: true } & ControlApiActor)
    | {
          authorized: false;
          status: number;
          code: string;
          message: string;
      };

function actorSet(value: string | undefined): Set<string> {
    return new Set(
        (value ?? "")
            .split(",")
            .map((actor) => actor.trim())
            .filter((actor) => actor.length > 0 && ACTOR_ID_PATTERN.test(actor))
    );
}

export function getControlApiAvailability(environment: NodeJS.ProcessEnv = process.env): ControlApiAvailability {
    const serviceToken = environment.AUTODEV_CONTROL_API_TOKEN?.trim() ?? "";
    if (!serviceToken) {
        return {
            enabled: false,
            reason: "Configure AUTODEV_CONTROL_API_TOKEN."
        };
    }
    const viewers = actorSet(environment.AUTODEV_CONTROL_VIEWERS);
    const operators = actorSet(environment.AUTODEV_CONTROL_OPERATORS);
    // A private, service-authenticated request from the Console is the local
    // single-user identity. Explicit actor allowlists replace this local mode.
    if (viewers.size === 0 && operators.size === 0) operators.add(LOCAL_CONTROL_API_ACTOR);
    return { enabled: true, config: { serviceToken, viewers, operators } };
}

function header(request: IncomingMessage, name: string): string | null {
    const raw = request.headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function actorClaim(request: IncomingMessage): string | null {
    const actor = header(request, "x-autodev-actor");
    return actor && ACTOR_ID_PATTERN.test(actor) ? actor : null;
}

function isSecretMatches(actual: string, expected: string): boolean {
    const a = Buffer.from(actual);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
}

export function authorizeControlApiRequest(
    request: IncomingMessage,
    availability: ControlApiAvailability = getControlApiAvailability()
): ControlApiAuthorization {
    if (!availability.enabled) {
        return {
            authorized: false,
            status: 503,
            code: "autodev_control_api_disabled",
            message: availability.reason
        };
    }
    const authorization = header(request, "authorization");
    if (!authorization || !isSecretMatches(authorization, "Bearer " + availability.config.serviceToken)) {
        return {
            authorized: false,
            status: 401,
            code: "autodev_control_api_unauthorized",
            message: "Control API requires the AutoDev server-side service credential."
        };
    }
    const actor = actorClaim(request);
    if (!actor) {
        return {
            authorized: false,
            status: 401,
            code: "autodev_control_api_actor_missing",
            message: "Control API requires a verified AutoDev user identity."
        };
    }
    if (availability.config.operators.has(actor)) return { authorized: true, actor, role: "operator" };
    if (availability.config.viewers.has(actor)) return { authorized: true, actor, role: "viewer" };
    return {
        authorized: false,
        status: 403,
        code: "autodev_control_api_actor_forbidden",
        message: "The AutoDev user is not authorized for AutoDev control."
    };
}

function recordMutationTelemetry(record: {
    actorVerified: boolean;
    role: ControlApiRole | null;
    action: string;
    resource: string;
    outcome: "ok" | "denied" | "error";
    reason?: string;
}): void {
    const attributes: Record<string, string | boolean> = {
        "autodev.control.action": record.action,
        "autodev.control.resource": record.resource.slice(0, 200),
        "autodev.control.outcome": record.outcome,
        "autodev.control.actor_verified": record.actorVerified
    };
    if (record.role) attributes["autodev.control.actor_role"] = record.role;
    if (record.reason) attributes["error.type"] = record.reason;
    try {
        const span = routerTelemetryTracer().startSpan("autodev.control.mutation", {
            attributes
        });
        span.setStatus(
            record.outcome === "ok"
                ? { code: SpanStatusCode.OK }
                : {
                      code: SpanStatusCode.ERROR,
                      message: "control mutation did not succeed"
                  }
        );
        span.end();
    } catch {
        // Telemetry failure must never change the outcome of a control operation.
    }
}

function auditMutation(record: {
    actor: string | null;
    actorVerified: boolean;
    role: ControlApiRole | null;
    action: string;
    resource: string;
    outcome: "ok" | "denied" | "error";
    changes: Record<string, unknown> | null;
    reason?: string;
    desiredGeneration?: string | null;
    observedGeneration?: string | null;
    restartRequired?: boolean;
}): void {
    const isRestartRequired = record.restartRequired === true;
    const event: Record<string, unknown> = {
        schema: "autodev-control-api-audit-v1",
        timestamp: new Date().toISOString(),
        routerInstanceId: ROUTER_INSTANCE_ID,
        actor: record.actor,
        actorVerified: record.actorVerified,
        actorRole: record.role,
        action: record.action,
        resource: record.resource.slice(0, 200),
        outcome: record.outcome,
        changes: record.changes,
        desiredGeneration: record.desiredGeneration ?? null,
        observedGeneration: record.observedGeneration ?? null,
        restartRequired: isRestartRequired
    };
    if (record.reason) event.reason = record.reason;
    writeErrorLine(JSON.stringify(event));
    recordAuditEnvelope(event);
    recordMutationTelemetry(record);
}

/**
Bounded, in-memory ring of recent audit envelopes. The Runtime keeps the
most recent 32 entries so the Control API GET responses can surface a
bounded operation history on the Console without touching the stderr
audit sink or duplicating the audit storage. Newest entries come first.
*/
const OPERATION_HISTORY_BUFFER = 32;
const auditHistory: Record<string, unknown>[] = [];

function recordAuditEnvelope(event: Record<string, unknown>): void {
    auditHistory.unshift(event);
    if (auditHistory.length > OPERATION_HISTORY_BUFFER) {
        auditHistory.length = OPERATION_HISTORY_BUFFER;
    }
}

/**
Returns the bounded operation history filtered by the supplied resource
prefix. Callers pass the canonical resource path (`/control/...` or the
resource id) and the runtime returns only envelopes whose `resource`
field matches.
*/
export function getOperationHistory(resourceFilter?: string | null): readonly Record<string, unknown>[] {
    if (!resourceFilter) return [...auditHistory];
    const filter = resourceFilter.trim();
    if (!filter) return [...auditHistory];
    return auditHistory.filter((entry) => typeof entry.resource === "string" && entry.resource.startsWith(filter));
}

/**
Test-only escape hatch: clears the in-memory audit ring.
*/
export function resetOperationHistoryForTests(): void {
    auditHistory.length = 0;
}

function sendControlError(response: ServerResponse, status: number, code: string, message: string): void {
    sendJson(response, status, errorBody(message, "autodev_control_api_error", { code }), {
        "cache-control": "no-store",
        vary: CONTROL_VARY_HEADER
    });
}

/**
Live router evidence keyed by provider id.
*/
export type ControlApiProviderHealthSource = (now: number) => Readonly<Record<string, ControlApiProviderHealth>>;

/**
Runs an operator-requested check of one provider and answers with what it
found. The router registers it; without one there is nothing to check with.
*/
export type ControlApiProviderCheckSource = (provider: string) => Promise<ControlApiProviderCheckResponse>;

/**
Canonical Runtime activity source for the read-only live-count projection.
*/
export type ControlApiLiveAgentCountsSource = (now: number) => ControlApiLiveAgentCounts;

/**
Canonical session identities derived from the same live activity source.
*/
export type ControlApiLiveSessionsSource = (now: number) => ControlApiLiveSessions;

const controlApiSources = {
    diagnosticsHandler: null as ControlApiDiagnosticsHandler | null,
    providerHealthSource: null as ControlApiProviderHealthSource | null,
    providerCheckSource: null as ControlApiProviderCheckSource | null,
    providerQuotaAxiSource: null as (() => QuotaAxiReport | null) | null,
    liveAgentCountsSource: null as ControlApiLiveAgentCountsSource | null,
    liveSessionsSource: null as ControlApiLiveSessionsSource | null,
    providerModelDiscoverySource: null as (() => ControlApiProviderModelsResponse) | null,
    providerCliVersionSource: null as (() => ControlApiProviderVersionsResponse) | null
};

/**
The router registers its provider check here; a standalone Control API has none.
*/
export function setControlApiProviderCheckSource(source: ControlApiProviderCheckSource | null): void {
    controlApiSources.providerCheckSource = source;
}

/**
The router registers its live per-provider evidence here. Without a
registered source (for example a standalone Control API in tests) provider
health is reported as unobserved rather than healthy.
*/
export function setControlApiProviderHealthSource(source: ControlApiProviderHealthSource | null): void {
    controlApiSources.providerHealthSource = source;
}

/**
Publish quota-axi's report without reshaping its provider-owned fields.
*/
export function setControlApiProviderQuotaAxiSource(source: (() => QuotaAxiReport | null) | null): void {
    controlApiSources.providerQuotaAxiSource = source;
}

/**
The router registers its live activity projection here. A standalone Control
API has no live evidence and reports `null` rather than an observed zero.
*/
export function setControlApiLiveAgentCountsSource(source: ControlApiLiveAgentCountsSource | null): void {
    controlApiSources.liveAgentCountsSource = source;
}

/**
Register the source-confirmed, bounded live-session projection.
*/
export function setControlApiLiveSessionsSource(source: ControlApiLiveSessionsSource | null): void {
    controlApiSources.liveSessionsSource = source;
}

/**
Register the Runtime-owned provider model discovery snapshot.
*/
export function setControlApiProviderModelDiscoverySource(source: (() => ControlApiProviderModelsResponse) | null): void {
    controlApiSources.providerModelDiscoverySource = source;
}

/**
Register the Runtime-owned provider CLI version snapshot.

A Control API that runs without a router has no versions to publish, and
it says so for every provider rather than reporting a version it did not
read.
*/
export function setControlApiProviderCliVersionSource(source: (() => ControlApiProviderVersionsResponse) | null): void {
    controlApiSources.providerCliVersionSource = source;
}

function providerRoleConvergence(provider: string, role: ProviderRole): ReconciliationStatus {
    const resource = `${CONTROL_API_PATHS.providers}/${provider}/roles/${role}`;
    const latest = findLatestAuditFor(resource);
    const isObserved = ROUTING_POLICY.isProviderEnabledForRole(provider, role) === true;
    const desiredGeneration = `${role}:enabled=${isObserved ? "true" : "false"}`;
    const observedGeneration = desiredGeneration;
    return buildReconciliationView({
        evidence: {
            desiredGeneration,
            observedGeneration,
            lastApplyAt: latest?.timestamp ?? null,
            lastObservationAt: latest?.timestamp ?? null,
            lastError: boundReconciliationError(latest?.reason ?? null)
        },
        history: historyForResource(resource),
        hasObservation: latest !== null
    }).status;
}

/**
The provider's own audit resources: the provider path itself (its global
enablement), its agent limits, and its role assignments.

`getOperationHistory` matches by prefix, so the provider path `claude` would
also match the history of a provider named `claude-code`. A provider's
resources are therefore matched exactly here: the provider path itself, or
anything under it.
*/
function isProviderResource(provider: string, resource: string): boolean {
    const base = `${CONTROL_API_PATHS.providers}/${provider}`.toLowerCase();
    const candidate = resource.toLowerCase();
    return candidate === base || candidate.startsWith(`${base}/`);
}

/**
The audit envelopes recorded for one provider's own resources.

The provider path is recorded with the id as it was typed, so the comparison
ignores case.
*/
function providerAuditEnvelopes(provider: string): readonly Record<string, unknown>[] {
    return getOperationHistory().filter((entry) => typeof entry.resource === "string" && isProviderResource(provider, entry.resource));
}

function historyForProvider(provider: string): readonly OperationHistoryEntry[] {
    return auditEnvelopesToHistory(providerAuditEnvelopes(provider));
}

/**
The identity of one provider's configured routing state.

The state covered here is the part of the routing policy the operator can
change through the Control API: whether the provider is disabled, its agent
limits, and its assignment in each provider role. The digest is taken over a
canonical serialization of that state, so it changes exactly when the
provider's configuration changes and is the same for two providers in the
same state.

The role assignments are recorded as the operator set them. An assignment
that was never made reads as `unset` rather than as the default priority,
because "the operator chose this" and "nobody has touched this" are
different histories for the same served configuration.
*/
function providerConfigGeneration(provider: string): string {
    const limits = ROUTING_POLICY.limitsFor(provider);
    const roles = PROVIDER_ROLES.map((role) => {
        const assignment = ROUTING_POLICY.assignmentFor(provider, role);
        return [role, assignment?.priority ?? "unset", assignment?.model ?? "unset", assignment?.reasoningEffort ?? "unset"].join(":");
    }).join(",");
    const serialized = [
        `enabled=${ROUTING_POLICY.isProviderEnabled(provider) ? "true" : "false"}`,
        `limits=${limits ? `${limits.perSession ?? "unlimited"}/${limits.acrossSessions ?? "unlimited"}` : "unlimited"}`,
        `roles=${roles}`
    ].join(";");
    return createHash("sha256").update(serialized, "utf8").digest("hex");
}

/**
The reconciliation view for one provider.

A provider's routing configuration is Runtime-owned: the router consults the
live routing policy for every request, so there is no separate projection to
refresh and nothing to restart between an apply and its effect. The desired
generation is therefore the provider's configured routing state, and the
observed generation is that same state read back from the policy the router
serves.

The two cannot drift apart on their own, so what the view really reports is
*whether an apply has been observed*: a provider nobody has written through
the Control API stays `not-observed`, and a provider whose last write failed
reports that error. Both generations are still reported, because "what the
operator asked for" and "what the runtime has observed" are two separate
statements and the panel shows both.
*/
function providerReconciliationView(provider: string): ReconciliationView {
    const desiredGeneration = providerConfigGeneration(provider);
    const latest = latestAuditEvidence(providerAuditEnvelopes(provider));
    const isObserved = latest !== null;
    return buildReconciliationView({
        evidence: {
            desiredGeneration,
            observedGeneration: isObserved ? desiredGeneration : null,
            lastApplyAt: latest?.timestamp ?? null,
            lastObservationAt: latest?.timestamp ?? null,
            lastError: boundReconciliationError(latest?.reason ?? null)
        },
        history: historyForProvider(provider),
        hasObservation: isObserved
    });
}

function modelResource(provider: string, model: string): string {
    return `${CONTROL_API_PATHS.models}/${providerModelKey(provider, model)}`;
}

function modelAuditEnvelopes(resource: string): readonly Record<string, unknown>[] {
    return getOperationHistory(resource).filter((entry) => entry.resource === resource && entry.action === "patch_model");
}

/**
Desired-vs-actual verdict for one provider's model enablement.

Model enablement is the same kind of mutable resource as a provider role: the
live routing policy *is* the applied state, so the two generations cannot drift
apart on their own. What is genuinely unknown is whether anything has been
applied yet, so convergence stays `not-observed` until a write is recorded for
this model. Deriving the verdict here rather than from the toggle's on/off
keeps "the model is enabled" and "we have observed that enablement converge"
as two separate, separately-evidenced statements.
*/
function modelConvergence(resource: string, isEnabled: boolean): ReconciliationStatus {
    const envelopes = modelAuditEnvelopes(resource);
    const latest = latestAuditEvidence(envelopes);
    const desiredGeneration = `enabled=${isEnabled}`;
    const observedGeneration = desiredGeneration;
    return buildReconciliationView({
        evidence: {
            desiredGeneration,
            observedGeneration,
            lastApplyAt: latest?.timestamp ?? null,
            lastObservationAt: latest?.timestamp ?? null,
            lastError: boundReconciliationError(latest?.reason ?? null)
        },
        history: auditEnvelopesToHistory(envelopes),
        hasObservation: latest !== null
    }).status;
}

/**
One entry per provider role, keyed by role.

`Object.fromEntries` over `PROVIDER_ROLES` produces exactly this at runtime,
but its result type is an index signature, so the compiler saw a record that
might be missing every role and rejected it against `Record<ProviderRole, …>`.
The cast is confined here, and it is safe precisely because the loop runs over
the same `PROVIDER_ROLES` the record type enumerates -- adding a role to Core
adds it to the loop, so the two cannot fall out of step.
*/
function rolesForEveryProviderRole(
    build: (role: ProviderRole) => ControlApiProviderRoleAssignment
): Record<ProviderRole, ControlApiProviderRoleAssignment> {
    const assigned = {} as Record<ProviderRole, ControlApiProviderRoleAssignment>;
    for (const role of PROVIDER_ROLES) assigned[role] = build(role);
    return assigned;
}

/**
Every declared delegated agent role this provider can serve, with its model choice.
*/
function agentModelsView(provider: string, priorities: ControlApiProviderRecord["priorities"]): ControlApiProviderRecord["agentModels"] {
    const servesSubagents = priorities.some(({ tier }) => tier === "subagent");
    if (!servesSubagents) return [];
    return declaredDelegatedRoleNames().map((role) => ({
        role,
        tier: "subagent",
        model: ROUTING_POLICY.agentModelFor(provider, role) ?? null,
        tierModel: ROUTING_POLICY.scopeModel(provider, "subagent") ?? null
    }));
}

/**
A model-API provider's protocol, the host its turns run in, the operator's
choice, and every registered host that speaks the protocol; null for a
provider that runs in its own agent harness.
*/
function modelApiView(provider: string): ControlApiProviderModelApi | null {
    const modelApi = ROUTING_POLICY.modelApiFor(provider);
    if (!modelApi) return null;
    return {
        api: modelApi.api,
        host: ROUTING_POLICY.modelApiHostFor(provider)?.id ?? null,
        chosenHost: ROUTING_POLICY.chosenModelApiHost(provider),
        hosts: modelApiHostsFor(modelApi.api).map((host) => ({ id: host.id, label: host.label, installed: findAcpExecutor(host.executor) !== null }))
    };
}

function modelApiField(provider: string): { readonly modelApi?: ControlApiProviderModelApi } {
    const view = modelApiView(provider);
    return view ? { modelApi: view } : {};
}

function providersView(now: number): Record<string, unknown> {
    const names = ROUTING_POLICY.providerIds();
    const health = controlApiSources.providerHealthSource?.(now) ?? null;
    const providers = names.map((provider) => {
        const route = ROUTES.find((entry) => entry.provider === provider) ?? null;
        const isDisabled = !ROUTING_POLICY.isProviderEnabled(provider);
        const agentLimits = ROUTING_POLICY.limitsFor(provider) ?? null;
        // The catalog that owns this provider's models decides which reasoning
        // levels its assigned models declare.
        const reasoningCatalog = providerReasoningLevels(provider);
        const assignments = Object.fromEntries(PROVIDER_ROLES.map((role) => [role, ROUTING_POLICY.assignmentFor(provider, role)]));
        const links = ROUTING_POLICY.config.providers[provider]?.links;
        const priorities = ROUTING_POLICY.providerScopePriorities(provider);
        const assignedModels: Array<{ tier: ProviderRole; model: string }> = [];
        for (const role of PROVIDER_ROLES) {
            const model = assignments[role]?.model;
            if (model) assignedModels.push({ tier: role, model: model.trim() });
        }
        return {
            id: provider,
            links: {
                usage: links?.usage ?? null,
                documentation: links?.documentation ?? null
            },
            route: route
                ? {
                      baseUrl: route.baseUrl,
                      healthUrl: route.healthUrl ?? null
                  }
                : null,
            credential: {
                envKey: route?.envKey ?? null,
                configured: ROUTING_POLICY.routeCredentialAvailable(route)
            },
            disabled: isDisabled,
            // Derived from PROVIDER_ROLES so a role added to Core cannot be missing
            // from this response.
            roles: rolesForEveryProviderRole((role) => {
                const assignment = assignments[role];
                const assignedModel = assignment?.model ?? null;
                const configuredEffort = assignment?.reasoningEffort ?? null;
                const modelInfo = assignedModel ? catalogReasoning(reasoningCatalog, provider, assignedModel) : undefined;
                const supportedReasoningLevels = modelInfo?.supportedLevels ?? [];
                const isAgyFixed = isAntigravityProvider(provider) && Boolean(modelEffort(assignedModel ?? ""));
                const effectiveReasoningEffort = isAgyFixed
                    ? modelEffort(assignedModel ?? "")
                    : (configuredEffort ?? modelInfo?.defaultLevel ?? null);
                const isReasoningEffortInForce = !isAgyFixed || configuredEffort === null || configuredEffort === effectiveReasoningEffort;

                return {
                    // An unobserved assignment is reported as "auto" (unset/neutral)
                    // rather than falsely claiming P1 or disabled: the provider still
                    // competes neutrally until the operator assigns an explicit band.
                    priority: isDisabled ? "disabled" : (assignment?.priority ?? "auto"),
                    model: assignedModel,
                    reasoningEffort: configuredEffort,
                    effectiveReasoningEffort,
                    reasoningEffortInForce: isReasoningEffortInForce,
                    supportedReasoningLevels,
                    // A globally disabled provider's roles cannot be edited until it
                    // is enabled again, but their values are preserved.
                    mutable: !isDisabled,
                    // The provider's capability for this role, which the priority alone
                    // does not show: a provider with no delegation path is enabled and
                    // ranked for the orchestrator and still cannot serve it. Reporting
                    // the priority without this is what let an operator disable every
                    // other provider on the strength of a promise the router never kept.
                    canServe: ROUTING_POLICY.providerRoleCapabilityReason(provider, role) === null,
                    cannotServeReason: ROUTING_POLICY.providerRoleCapabilityExplanation(provider, role),
                    convergence: providerRoleConvergence(provider, role)
                };
            }),
            agentLimits,
            ...modelApiField(provider),
            agentModels: agentModelsView(provider, priorities),
            models: assignedModels,
            priorities,
            orchestratorReasoningEffort: assignments.orchestrator?.reasoningEffort ?? null,
            health: health?.[provider] ?? null,
            routingQuota: ROUTING_POLICY.routingQuota(provider, now),
            reconciliation: providerReconciliationView(provider)
        };
    });
    return {
        schema: "autodev-control-providers-v5",
        orchestratorTier: "orchestrator",
        quotaAxi: controlApiSources.providerQuotaAxiSource?.() ?? null,
        tiers: Object.entries(ROUTING_POLICY.effectiveScopeGroups()).map(([tier, groups]) => ({ tier, groups })),
        providers
    } satisfies ControlApiProvidersResponse;
}

function configuredRoleExposure(field: "mcp" | "skills"): Array<{ name: string; roles: string[] }> {
    const exposure = new Map<string, Set<string>>();
    const roles = getDefaultExecutionContract().roles ?? {};
    for (const [role, raw] of Object.entries(roles)) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const values = (raw as Record<string, unknown>)[field];
        if (!Array.isArray(values)) continue;
        for (const value of values) {
            if (typeof value !== "string" || value.trim().length === 0) continue;
            const name = value.trim();
            const exposedRoles = exposure.get(name) ?? new Set<string>();
            exposedRoles.add(role);
            exposure.set(name, exposedRoles);
        }
    }
    return Array.from(exposure, ([name, exposedRoles]) => ({
        name,
        roles: Array.from(exposedRoles).sort(compareStrings)
    })).sort((left, right) => CONTROL_API_COLLATOR.compare(left.name, right.name));
}

/**
Roles the execution contract defines, and therefore the only roles an
assignment can name.

Enumerated from the contract rather than from `/control/agents`: the write
edits the contract, so a role absent from it would be refused. Offering one
anyway turns a correct answer into a failed submission.
*/
function assignableRoles(): string[] {
    const roles = getDefaultExecutionContract().roles ?? {};
    return Object.keys(roles).sort((left, right) => CONTROL_API_COLLATOR.compare(left, right));
}

/**
The Runtime's observation of the MCP servers its agents have reached.

This is published on its own path rather than folded into the MCP catalog.
The catalog answers "what is declared"; this answers "what has the Runtime
actually reached". A page composes the two, and the contract keeps them
apart so that a server's presence in the catalog never reads as evidence
that the server was reached.

Every agent's MCP calls pass through the shared gateway, so the evidence is
the ledger the gateway publishes (`gateway-observations.ts`): what it served
since it started. No published ledger means no gateway has reported, which
is reported as unavailable rather than as an observation of nothing.
*/
function mcpRuntimeView(codexHome: string): Record<string, unknown> {
    const evidence = readMcpGatewayRuntimeEvidence(codexHome);
    const observed = evidence?.servers ?? null;
    const servers = observed ?? [];
    // Accumulated in a mutable local and frozen into the published shape: the
    // contract's counts are readonly, so they are built rather than incremented
    // in place.
    const counts: Record<ControlApiMcpRuntimeHealth, number> = {
        ready: 0,
        error: 0,
        stale: 0,
        configured: 0,
        observed: 0
    };
    for (const server of servers) {
        counts[server.health] += 1;
    }
    const health: ControlApiMcpRuntimeHealthCounts | null =
        observed === null
            ? null
            : {
                  ready: counts.ready,
                  error: counts.error,
                  stale: counts.stale,
                  configured: counts.configured,
                  observed: counts.observed
              };
    return {
        schema: CONTROL_API_MCP_RUNTIME_SCHEMA_ID,
        source: MCP_RUNTIME_EVIDENCE_SOURCE,
        publishedAt: evidence?.publishedAt ?? null,
        inFlight: evidence?.inFlight ?? null,
        nativeTasks: evidence?.nativeTasks ?? null,
        nativeTaskScopes: evidence?.nativeTaskScopes ?? null,
        commandScheduler: evidence?.commandScheduler ?? null,
        observedServers: observed === null ? null : servers.length,
        health,
        servers
    };
}

/**
The target whose MCP configuration the applied catalogue holds.

The bridge catalogue is rendered from the Codex target's projection, so it
carries that target's launch configuration rather than a merge of every
target's.
*/
const MCP_APPLIED_TARGET = "codexcli";

/**
The applied MCP configuration the Runtime published, in the shape the
contract publishes.
*/
interface McpLaunchEntry {
    readonly name: string;
    readonly command: string | null;
    readonly args: readonly string[];
    readonly cwd: string | null;
    readonly url: string | null;
    readonly bearerTokenEnvVar: string | null;
    readonly httpHeaders: Readonly<Record<string, string>>;
}

/**
The digest of one side of the MCP configuration.

Both sides are serialized through this one function, so the two digests are
comparable: the desired side is the canonical declaration's launch
configuration and the observed side is the applied projection's, and a
difference in any launch key changes the digest.
*/
function mcpLaunchGeneration(entries: readonly McpLaunchEntry[]): string {
    const serialized = JSON.stringify(
        entries.map((entry) => ({
            name: entry.name,
            command: entry.command,
            args: entry.args,
            cwd: entry.cwd,
            url: entry.url,
            bearerTokenEnvVar: entry.bearerTokenEnvVar,
            httpHeaders: Object.fromEntries(Object.entries(entry.httpHeaders).sort(([left], [right]) => compareStrings(left, right)))
        }))
    );
    return createHash("sha256").update(serialized, "utf8").digest("hex");
}

/**
The message a read failure carries when it has no better one.

One spelling of it, so a failure that cannot say more reads the same way
wherever it happened.
*/
const UNKNOWN_READ_ERROR = "unknown error";

/**
Whether a value is a plain object rather than an array or null.

The applied catalogue is untrusted input: it is a file on disk that
anything can write, and every field the reconciliation reads comes out of
it.
*/
function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
A launch key's value, or `null` when the key is absent or is not a string.

The applied catalogue is untrusted input, so a key that is present but is
not the type the configuration uses is treated as absent rather than
guessed at.
*/
function launchString(candidate: unknown): string | null {
    return typeof candidate === "string" ? candidate : null;
}

/**
The launch configuration of one applied catalogue entry.

A catalogue entry that is not an object, or whose launch keys are not the
types the configuration uses, is refused rather than guessed at: a half-read
entry would compare as a difference the operator cannot act on.
*/
function mcpAppliedEntry(name: string, value: unknown): McpLaunchEntry | null {
    if (!isPlainRecord(value)) return null;
    const arguments_ = value.args;
    if (arguments_ !== undefined && (!Array.isArray(arguments_) || arguments_.some((argument) => typeof argument !== "string"))) return null;
    const headers = value.http_headers;
    if (headers !== undefined && (!isPlainRecord(headers) || Object.values(headers).some((entry) => typeof entry !== "string"))) return null;
    return {
        name,
        command: launchString(value.command),
        args: (arguments_ as string[] | undefined) ?? [],
        cwd: launchString(value.cwd),
        url: launchString(value.url),
        bearerTokenEnvVar: launchString(value.bearer_token_env_var),
        httpHeaders: (headers as Record<string, string> | undefined) ?? {}
    };
}

/**
The MCP launch configuration the Runtime published.

Read from the bridge catalogue the installer renders from the canonical
declaration's projection. A catalogue that is not there means the Runtime
has published no MCP configuration, which is a finding and not a failure;
a catalogue that cannot be read is a failure and is reported as one.
*/
function readAppliedMcpCatalogue(codexHome: string): {
    readonly available: boolean;
    readonly servers: readonly McpLaunchEntry[];
    readonly observedAt: string | null;
    readonly error: string | null;
} {
    const cataloguePath = path.join(codexHome, "provider-runtime", "mcp-servers.json");
    if (!existsSync(cataloguePath))
        return {
            available: false,
            servers: [],
            observedAt: null,
            error: null
        };
    let content: string;
    try {
        content = readFileSync(cataloguePath, "utf8");
    } catch {
        // Fixed diagnostics only: exception text can quote catalogue content,
        // which holds raw header credentials.
        return {
            available: false,
            servers: [],
            observedAt: null,
            error: "The applied MCP catalogue could not be read."
        };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch {
        return {
            available: false,
            servers: [],
            observedAt: null,
            error: "The applied MCP catalogue is not valid JSON."
        };
    }
    if (!isPlainRecord(parsed)) {
        return {
            available: false,
            servers: [],
            observedAt: null,
            error: "The applied MCP catalogue is not an object."
        };
    }
    const servers: McpLaunchEntry[] = [];
    for (const name of Object.keys(parsed).sort(CONTROL_API_COLLATOR.compare)) {
        const entry = mcpAppliedEntry(name, parsed[name]);
        if (entry === null) {
            return {
                available: false,
                servers: [],
                observedAt: null,
                error: `The applied MCP catalogue entry "${name}" is not a usable launch configuration.`
            };
        }
        servers.push(entry);
    }
    let observedAt: string | null = null;
    try {
        observedAt = statSync(cataloguePath).mtime.toISOString();
    } catch {
        // The catalogue was read; the moment it was written is a nicety, and its
        // absence does not change what the configuration is.
    }
    return { available: true, servers, observedAt, error: null };
}

/**
The MCP configuration the Runtime applied, against the canonical
declaration.

The two sides are compared through the shared reconciliation contract: the
desired generation is the declaration's launch configuration and the
observed generation is the applied projection's. A Control API with no
applied catalogue has not observed anything, and says so rather than
reporting a converged empty configuration.
*/
function mcpAppliedState(
    repositoryRoot: string = DEFAULT_REPO_ROOT,
    codexHome: string | undefined = defaultCodexHomeForReconciliation()
): {
    readonly available: boolean;
    readonly declaredServers: readonly McpLaunchEntry[];
    readonly servers: readonly McpLaunchEntry[];
    readonly desiredGeneration: string | null;
    readonly observedGeneration: string | null;
    readonly reconciliation: ReconciliationView;
} {
    const declaration = new RuleSyncRepository(repositoryRoot).loadMcpLaunchState(MCP_APPLIED_TARGET);
    const applied = readAppliedMcpCatalogue(codexHome);
    const declaredServers: McpLaunchEntry[] = declaration.servers.map((server) => ({
        name: server.name,
        command: server.command ?? null,
        args: server.args ?? [],
        cwd: server.cwd ?? null,
        url: server.url ?? null,
        bearerTokenEnvVar: server.bearerTokenEnvVar ?? null,
        httpHeaders: server.httpHeaders ?? {}
    }));
    const desiredGeneration = declaration.valid === true && declaredServers.length > 0 ? mcpLaunchGeneration(declaredServers) : null;
    const observedGeneration = applied.available && applied.servers.length > 0 ? mcpLaunchGeneration(applied.servers) : null;
    const evidence: ReconciliationEvidence = {
        desiredGeneration,
        observedGeneration,
        // No Control API operation applies an MCP configuration, so there is no
        // apply to date. The observation is the applied catalogue's own moment.
        lastApplyAt: null,
        lastObservationAt: applied.observedAt,
        lastError: applied.error
    };
    return {
        available: applied.available,
        declaredServers,
        servers: applied.servers,
        desiredGeneration,
        observedGeneration,
        reconciliation: buildReconciliationView({
            evidence,
            history: [],
            hasObservation: applied.available
        })
    };
}

/**
The public shape of one launch configuration: the header names, never the
values, which are credentials the browser must not see.
*/
function publicMcpLaunch(entry: McpLaunchEntry): ControlApiMcpDeclaredServer & ControlApiMcpAppliedServer {
    const { httpHeaders, ...launch } = entry;
    return {
        ...launch,
        httpHeaderNames: Object.keys(httpHeaders).sort(compareStrings)
    };
}

function mcpAppliedView(
    repositoryRoot: string = DEFAULT_REPO_ROOT,
    codexHome: string | undefined = defaultCodexHomeForReconciliation()
): Record<string, unknown> {
    const state = mcpAppliedState(repositoryRoot, codexHome);
    return {
        schema: "autodev-control-mcp-applied-v3",
        source: path.join(codexHome, "provider-runtime", "mcp-servers.json"),
        declarationSource: ".rulesync/mcp.jsonc",
        target: MCP_APPLIED_TARGET,
        available: state.available,
        declaredServers: state.declaredServers.map(publicMcpLaunch),
        servers: state.servers.map(publicMcpLaunch),
        reconciliation: state.reconciliation
    };
}

/**
The approval state of the catalogues the Commands backend serves, one per
Runtime home.

A home whose approved copy is missing is unavailable rather than pending: the
backend there serves no catalogue at all, and the operator has to approve one
before it serves anything.
*/
function commandCatalogueApprovals(repositoryRoot: string): readonly McpServerApprovedCatalogue[] {
    return commandCatalogueHomes().map((home) => {
        const publication = publishedCommandCatalogueApproval(repositoryRoot, home);
        return {
            home,
            state: publication.state,
            approvedDigest: publication.approvedDigest,
            proposedDigest: publication.proposedDigest,
            approvedPath: publication.approvedPath
        };
    });
}

/**
The shared MCP gateway as the installer projected it and the Runtime
observes it.

Every fact is read through the gateway service's own accessors: the
installed state, the published role surfaces with their reviewed and
effective grants, and the service check that proves the LaunchAgent owns a
listener that answers `/readyz`. An unreadable state is reported with a
fixed reason rather than as an absent gateway, because "not installed" and
"installed but unreadable" call for different operator actions.
*/
async function mcpGatewayView(repositoryRoot: string, codexHome: string): Promise<ControlApiMcpGateway> {
    const paths = {
        home: defaultHomeForReconciliation(),
        codexHome,
        repositoryRoot
    };
    let state: McpGatewayState | undefined;
    let error: string | null = null;
    try {
        state = readMcpGatewayState(codexHome);
    } catch {
        // Fixed diagnostics only: the state sits beside the gateway credential.
        error = "The MCP gateway state could not be read.";
    }
    let surfaces: ReturnType<typeof mcpGatewaySurfaceStatus> | null = null;
    try {
        surfaces = mcpGatewaySurfaceStatus(paths, state);
    } catch {
        error ??= "The MCP gateway role policy could not be read.";
    }
    const port = state?.mcpPort ?? null;
    const roles = surfaces?.roles ?? state?.roles ?? [];
    return {
        label: MCP_GATEWAY_LABEL,
        installed: state !== undefined,
        ready: state !== undefined && (await isMcpGatewayReady(paths)),
        port,
        readinessUrl: port === null ? null : `http://127.0.0.1:${port}/readyz`,
        generation: state?.generation ?? null,
        workspace: surfaces?.workspace ?? state?.workspace ?? null,
        role: surfaces?.role ?? state?.role ?? "",
        roles,
        surfaces:
            port === null
                ? []
                : roles.map((role) => ({
                      role,
                      url: mcpGatewayRoleSurfaceUrl(port, role)
                  })),
        reviewed: surfaces?.reviewed ?? {},
        grants: surfaces?.grants ?? {},
        error
    };
}

async function mcpsView(
    repositoryRoot: string = DEFAULT_REPO_ROOT,
    codexHome: string = defaultCodexHomeForReconciliation()
): Promise<ControlApiMcpsResponse> {
    const gateway = await mcpGatewayView(repositoryRoot, codexHome);
    const repository = new RuleSyncRepository(repositoryRoot);
    const state = repository.loadMcpState();
    // The revision is the handle a write compares against, so it is read with
    // the declaration it belongs to rather than on its own.
    const revision = repository.loadMcpRevision().revision;
    if (state.valid !== true) {
        return {
            schema: "autodev-control-mcps-v3",
            source: state.source,
            revision,
            readOnly: false,
            valid: state.valid,
            // Carried on the failure branch too: "no servers" and "these servers
            // could not be applied" are different states, and the second one is only
            // actionable with the reasons.
            issues: state.issues,
            servers: [],
            gateway
        } satisfies ControlApiMcpsResponse;
    }

    const exposures = configuredRoleExposure("mcp");
    const rolesByServer = new Map(exposures.map(({ name, roles }) => [name, roles]));
    const declaredNames = new Set(state.servers.map((server) => server.name));
    // The Commands backend serves an operator-approved catalogue, and the
    // approval is the operator's answer to "which revision is live?". It is
    // published on the backend's own entry rather than as a second resource
    // family, because the backend is the thing the approval is about.
    const approvedCatalogues = commandCatalogueApprovals(repositoryRoot);
    const declared = state.servers.map((server) => ({
        ...server,
        declared: true,
        roles: rolesByServer.get(server.name) ?? [],
        ...(server.name === MCP_SERVER_COMMANDS && { approvedCatalogues })
    }));
    // Typed rather than left to inference: `transport: "unknown"` in an inferred
    // array widens to `string`, which quietly stopped satisfying the declared
    // `McpServerTransport` union and let this projection drift from the contract
    // it is supposed to publish.
    const unbackedRoleExposures: McpServerResource[] = exposures
        .filter(({ name }) => !declaredNames.has(name))
        .map(({ name, roles }) => ({
            name,
            enabled: null,
            transport: "unknown",
            targetOverrides: [],
            declared: false,
            roles
        }));
    return {
        schema: "autodev-control-mcps-v3",
        source: state.source,
        revision,
        readOnly: false,
        valid: state.valid,
        // A valid source has none. Carried explicitly rather than omitted so the
        // field means the same thing on both branches of the projection.
        issues: state.issues,
        servers: [...declared, ...unbackedRoleExposures].sort((left, right) => CONTROL_API_COLLATOR.compare(left.name, right.name)),
        gateway
    } satisfies ControlApiMcpsResponse;
}

interface ToolCatalogExecutionContractSummary {
    readonly mcp?: readonly string[];
    readonly mcpTools?: Readonly<Record<string, readonly string[]>>;
    readonly webResearch?: {
        readonly search?: boolean;
        readonly fetch?: boolean;
    };
}

interface ToolCatalogSource {
    readonly name: string;
    readonly source: ToolCatalogItem["source"];
    readonly sourceAuthority: ToolCatalogItem["sourceAuthority"];
    readonly server?: string;
    readonly availability: ToolCatalogItem["availability"];
    readonly exposedRoles: Set<string>;
}

function addToolToCatalog(
    catalog: Map<string, ToolCatalogSource>,
    input: {
        name: string;
        source: ToolCatalogItem["source"];
        sourceAuthority: ToolCatalogItem["sourceAuthority"];
        role: string;
        server?: string;
        availability: ToolCatalogItem["availability"];
    }
): void {
    if (!input.name.trim()) return;
    const key = `${input.source}\0${input.server ?? ""}\0${input.name}`;
    let item = catalog.get(key);
    if (!item) {
        item = {
            name: input.name,
            source: input.source,
            sourceAuthority: input.sourceAuthority,
            availability: input.availability,
            ...(input.server && { server: input.server }),
            exposedRoles: new Set<string>()
        };
        catalog.set(key, item);
    }
    item.exposedRoles.add(input.role);
}

function addNativeResearchTools(
    catalog: Map<string, ToolCatalogSource>,
    role: string,
    contract: { webResearch?: { search?: boolean; fetch?: boolean } }
): void {
    if (contract.webResearch?.search === true) {
        addToolToCatalog(catalog, {
            name: WEB_SEARCH_TOOL,
            source: "native",
            sourceAuthority: "codex-native",
            availability: "configured",
            role
        });
    }
    if (contract.webResearch?.fetch === true) {
        addToolToCatalog(catalog, {
            name: WEB_FETCH_TOOL,
            source: "native",
            sourceAuthority: "codex-native",
            availability: "configured",
            role
        });
    }
}

function addExecutionContractMcpTools(
    catalog: Map<string, ToolCatalogSource>,
    role: string,
    contract: { mcpTools?: unknown; mcp?: readonly string[] }
): void {
    const mcpTools = readMcpToolsRecord(contract.mcpTools);
    if (!mcpTools) return;
    for (const [server, names] of Object.entries(mcpTools)) {
        addServerAllowlistTools(catalog, server, names, role);
    }
}

function readMcpToolsRecord(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
}

function addServerAllowlistTools(catalog: Map<string, ToolCatalogSource>, server: string, names: unknown, role: string): void {
    if (!Array.isArray(names)) return;
    const source: ToolCatalogItem["source"] = server === "codex_app" ? "plugin" : "mcp";
    const sourceAuthority: ToolCatalogItem["sourceAuthority"] = server === "codex_app" ? "rulesync-plugin" : "execution-contract";
    for (const name of names) {
        if (typeof name !== "string") continue;
        addToolToCatalog(catalog, {
            name,
            source,
            sourceAuthority,
            availability: "configured",
            role,
            server
        });
    }
}

function mergeRuleSyncDeclaredTools(catalog: Map<string, ToolCatalogSource>, rulesyncTools: readonly ToolCatalogItem[]): void {
    // The RuleSync adapter is the canonical authority for declared
    // `enabled_tools` lists on every MCP target projection; merge those
    // entries so the catalog never loses a declared tool just because the
    // execution-contract role projection did not enumerate it for the current
    // role. Roles remain empty when no execution-contract role exposed the
    // tool; the entry is still presented so the operator can see the declared
    // surface.
    for (const tool of rulesyncTools) {
        if (tool.exposedRoles.length > 0) continue;
        const key = `${tool.source}\0${tool.server ?? ""}\0${tool.name}`;
        if (catalog.has(key)) continue;
        catalog.set(key, {
            name: tool.name,
            source: tool.source,
            sourceAuthority: tool.sourceAuthority,
            ...(tool.server && { server: tool.server }),
            availability: tool.availability,
            exposedRoles: new Set<string>()
        });
    }
}

function toolCatalogItems(catalog: Map<string, ToolCatalogSource>): ToolCatalogItem[] {
    return Array.from(catalog.values(), (item) => {
        const exposedRoles = Array.from(item.exposedRoles).sort(CONTROL_API_COLLATOR.compare);
        const canonicalEditSurface =
            item.sourceAuthority === "codex-native"
                ? {
                      section: "agents" as const,
                      identifier: "any",
                      label: "Provider role exposure"
                  }
                : item.server
                  ? {
                        section: "mcps" as const,
                        identifier: item.server,
                        label: `MCP ${item.server}`
                    }
                  : undefined;
        return {
            name: item.name,
            source: item.source,
            sourceAuthority: item.sourceAuthority,
            ...(item.server && { server: item.server }),
            exposedRoles,
            availability: item.availability,
            ...(canonicalEditSurface && { canonicalEditSurface })
        };
    }).sort((left, right) =>
        CONTROL_API_COLLATOR.compare(`${left.source}:${left.server ?? ""}:${left.name}`, `${right.source}:${right.server ?? ""}:${right.name}`)
    );
}

function deriveCoverage(
    catalog: Map<string, ToolCatalogSource>,
    rulesyncValidity: "valid" | "invalid" | "not-observed"
): ControlApiToolsResponse["coverage"] {
    if (catalog.size === 0) {
        return rulesyncValidity === "valid" ? "unavailable" : "unknown";
    }
    const hasRulesyncBacked = catalog
        .values()
        .some((entry) => entry.sourceAuthority === "rulesync-mcp" || entry.sourceAuthority === "rulesync-plugin");
    if (hasRulesyncBacked) return "complete";
    return "partial";
}

function toolsView(repositoryRoot: string = DEFAULT_REPO_ROOT): ControlApiToolsResponse {
    const adapter = new ToolCatalogAdapter({ repositoryRoot });
    const rulesyncCatalog = adapter.load();
    const catalog = new Map<string, ToolCatalogSource>();
    const executionContract = getDefaultExecutionContract();
    const roles = Object.entries((executionContract.roles ?? {}) as Readonly<Record<string, ToolCatalogExecutionContractSummary>>);

    // The catalogue is built from two independent reads: the execution
    // contract's roles and the RuleSync tool catalogue. A count over a scope
    // that was only partly read is not a count -- the number is exactly right
    // for the half that was read and merely incomplete for the half that was
    // not -- so the count is a number only when both reads were observed. One
    // unread read never turns the other's count into a zero.
    const contractObserved = isExecutionContractObserved();
    const catalogueObserved = rulesyncCatalog.validity === "valid" && contractObserved;

    if (roles.length === 0 && rulesyncCatalog.tools.length === 0) {
        return {
            schema: CONTROL_API_TOOLS_SCHEMA_ID,
            source: rulesyncCatalog.source,
            readOnly: true,
            coverage: rulesyncCatalog.validity === "valid" ? "unavailable" : "unknown",
            validity: rulesyncCatalog.validity,
            // Whether the contract was read is a fact about the read, and the
            // catalogue's own claims depend on it: the entries that arrived are the
            // ones the RuleSync source alone declared, and every statement about a
            // tool's role exposure is unobserved when the contract was not read.
            executionContractObserved: contractObserved,
            // A catalogue that was read and holds no tools is a measured zero and
            // stays a number. A catalogue that was not read is not observed, and
            // `coverage` beside it already says so.
            totalTools: catalogueObserved ? 0 : null,
            tools: [],
            usageLink: "/usage"
        };
    }

    for (const [role, contract] of roles) {
        addNativeResearchTools(catalog, role, contract);
        addExecutionContractMcpTools(catalog, role, contract);
    }
    // Always pull in declared RuleSync tool entries so an MCP server's
    // `enabled_tools` projection is visible to the console without needing a
    // role projection to enumerate it. Already-enumerated entries keep the
    // role attribution from the execution-contract pass.
    mergeRuleSyncDeclaredTools(catalog, rulesyncCatalog.tools);

    const tools = toolCatalogItems(catalog);
    return {
        schema: CONTROL_API_TOOLS_SCHEMA_ID,
        source: rulesyncCatalog.source,
        readOnly: true,
        coverage: deriveCoverage(catalog, rulesyncCatalog.validity),
        validity: rulesyncCatalog.validity,
        // The contract's read is a fact about the read. The coverage beside it
        // says what the catalogue holds, and the count below is a number only
        // when both reads were observed; this says which read was the one that
        // was not.
        executionContractObserved: contractObserved,
        totalTools: catalogueObserved ? tools.length : null,
        tools,
        usageLink: "/usage"
    };
}

/**
The workspace ids this installation serves.

A repository's remote names a project, but a remote is not a workspace: the
catalogue is what says which projects are workspaces here. When the
catalogue cannot be read, no ids are declared and the repository's own
remote decides alone -- a skill in a repository nobody configured still
belongs to the project that repository is.
*/
function configuredWorkspaceIds(repositoryRoot: string): readonly string[] | undefined {
    const catalog = new ConfigRepository(repositoryRoot).readWorkspaceCatalog();
    return catalog.status === "valid" ? catalog.workspaces.map((workspace) => workspace.id) : undefined;
}

/**
Where a skill is installed, read live from the machine.

The catalogue says a skill exists; the scope says whether any agent can
reach it and which workspace it belongs to. Both are read at the moment the
Console asks, so a skill that has just been installed or removed shows what
is true now rather than what was true when the page was written.
*/
function liveSkillScopes(names: readonly string[], repositoryRoot: string): ReadonlyMap<string, SkillScopeFacts> {
    const home = process.env.HOME ?? homedir();
    return resolveSkillScopes(names, {
        roots: {
            home,
            codexHome: process.env.CODEX_HOME ?? path.join(home, ".codex"),
            repositoryRoot
        },
        workspaces: configuredWorkspaceIds(repositoryRoot)
    });
}

/**
The roles a skill is assigned to, in the place that skill belongs to.

A repo-scoped skill belongs to one workspace, so its roles are that
workspace's roles; every other skill's roles are the global ones. A
repo-scoped skill whose repository is not a configured workspace has no
roles at all, because there is nowhere to assign it.
*/
function assignedSkillRoles(skill: string, workspace: string | null): string[] {
    const contract = getDefaultExecutionContract() as unknown as Record<string, unknown>;
    const roles = contractSkillRoles(contract, workspace === null ? undefined : workspace);
    return Object.entries(roles)
        .filter(([, skills]) => skills.includes(skill))
        .map(([role]) => role)
        .sort((left, right) => CONTROL_API_COLLATOR.compare(left, right));
}

/**
The skill uses and read errors the Runtime has observed.

The Runtime's usage telemetry counts both per workspace, because that is the
dimension it attributes by, and the Console asks for a total across the
workspaces it is showing. Exposure is not reported: providers discover the
skills they are granted natively, so no AutoDev boundary observes a skill
being put in front of an agent.

A skill the Runtime has never seen is absent from the map, which is not the
same as a skill it saw and never read: `null` means "not observed", and a
number means "observed, and this is how often".
*/
function observedSkillUsage(): {
    readonly observed: boolean;
    readonly bySkill: ReadonlyMap<string, { use: number; error: number }>;
} {
    const bySkill = new Map<string, { use: number; error: number }>();
    const telemetry = getDefaultUsageTracker().usageTelemetry;
    for (const bucket of Object.values(telemetry.byWorkspace)) {
        // Observed skill reads (`recordSkillRead`, from native hooks and the
        // shared MCP gateway) are the Runtime's producer: a delivered read is a
        // use, a failed one an error.
        for (const skill of bucket.skills.values()) {
            const entry = bySkill.get(skill.skill) ?? { use: 0, error: 0 };
            entry.use += skill.uses;
            entry.error += skill.errors;
            bySkill.set(skill.skill, entry);
        }
    }
    return { observed: bySkill.size > 0, bySkill };
}

function skillsView(repositoryRoot: string = DEFAULT_REPO_ROOT): Record<string, unknown> {
    const repository = new RuleSyncRepository(repositoryRoot);
    const catalog = repository.loadSkills();
    // Curated external skills are declared in the tracked `rulesync.jsonc` and
    // materialized only by an install, so they are not canonical rows; a role
    // assignment naming one still resolves, on any checkout. A declaration that
    // cannot be read leaves the catalogue's names incomplete, which makes the
    // response as invalid as a broken canonical source would.
    const curated = repository.loadCuratedSkills();
    const valid = catalog.valid === true ? curated.valid : catalog.valid;
    const assignments = configuredRoleExposure("skills");
    const rolesBySkill = new Map(assignments.map(({ name, roles }) => [name, roles]));
    const catalogNames = new Set([...catalog.skills.map((skill) => skill.name), ...curated.names]);
    // The Console renders an assignment form per row, and that form has to post
    // the revision it was drawn from or it cannot detect a concurrent write. The
    // contract is one file shared by every row, so it is read once here rather
    // than once per skill.
    const contractFile = executionContractFile();
    const scopes = liveSkillScopes(
        catalog.skills.map((skill) => skill.name),
        repositoryRoot
    );
    const usage = observedSkillUsage();
    return {
        schema: "autodev-control-skills-v2",
        source: `${catalog.source}+${EXECUTION_CONTRACT_SOURCE}`,
        // The skill catalogue is repository-owned. Its role assignments live in
        // the execution contract and its canonical source lives in the RuleSync
        // catalogue; both are changed in the repository and reconciled by the
        // standard workflow, so this collection is read-only.
        readOnly: true,
        valid,
        issues: [...catalog.issues, ...curated.issues],
        // The role assignments come from the execution contract, and the accessor
        // that reads it falls back to an empty contract when the read fails: an
        // empty contract and a contract nobody read look the same to a caller
        // that only sees the roles. The eligibility a card counts, and the
        // assignment form's roles, both depend on which one it was.
        executionContractObserved: isExecutionContractObserved(),
        executionContractRevision: contractFile === null ? null : executionContractRevision(readContract(contractFile)),
        assignmentRoles: assignableRoles(),
        // Whether the Runtime has seen any skill telemetry at all. Without it a
        // page cannot tell "not observed" from "observed nothing", which are
        // different facts about a different subject.
        telemetryObserved: usage.observed,
        skills: catalog.skills.map((skill) => {
            const facts = scopes.get(skill.name);
            // Only a repo-scoped skill belongs to a workspace; every other scope
            // belongs to the machine and is assigned globally.
            const workspace = facts?.scope === "repo" ? facts.workspace : null;
            // While skill-read telemetry is observed, a skill it holds no
            // entry for was read zero times in that window: a measured zero.
            // Only an unobserved tracker leaves the counts unknown.
            const observed = usage.observed ? (usage.bySkill.get(skill.name) ?? { use: 0, error: 0 }) : undefined;
            return {
                ...skill,
                scope: facts?.scope ?? null,
                scopeLocation: facts?.location ?? null,
                workspace,
                roles: workspace === null ? (rolesBySkill.get(skill.name) ?? []) : assignedSkillRoles(skill.name, workspace),
                observedUse: observed?.use ?? null,
                observedError: observed?.error ?? null
            };
        }),
        // The unresolved assignments are a join between the contract's assignments
        // and the catalogue's names. A catalogue that was not read leaves the join
        // unperformed, and an empty list there would say every assignment
        // resolves -- a claim the catalogue did not make.
        unresolvedAssignments: valid === true ? assignments.filter(({ name }) => !catalogNames.has(name)) : null
    } satisfies ControlApiSkillsResponse;
}

function runtimeView(now: number): Record<string, unknown> {
    const runtime = getDefaultRouterLifecycle();
    return {
        schema: CONTROL_API_RUNTIME_SCHEMA_ID,
        routerInstanceId: ROUTER_INSTANCE_ID,
        lifecycle: runtime.getLifecycleStatus(),
        concurrency: getDefaultConcurrencyManager().concurrencyStatus(now),
        inFlightRequestCount: runtime.activeRequestCount,
        liveAgents: controlApiSources.liveAgentCountsSource?.(now) ?? null,
        liveSessions: controlApiSources.liveSessionsSource?.(now) ?? null,
        // What the Runtime's telemetry observes, and what it cannot. A panel
        // that counts a signal this Runtime does not publish cannot answer
        // with a number, and the empty aggregate it would report would be a
        // fabrication: it says "none happened" where the truth is "nobody
        // looked".
        telemetry: RUNTIME_OBSERVATION_SIGNAL_INVENTORY
    } satisfies ControlApiRuntimeResponse;
}

/**
One workspace's live-agent availability, as the runtime reports it.

The live projection is the only authority on whether the runtime is
currently serving a workspace, and it may be absent: a standalone Control
API has no live evidence and says so rather than reporting a zero that
would read as an idle workspace.
*/
function workspaceRuntimeAvailability(workspaceId: string, liveAgents: ControlApiLiveAgentCounts | null): WorkspaceRuntimeAvailability {
    if (liveAgents === null) return { status: "not-observed" };
    return {
        status: "observed",
        liveAgents: liveAgents.byWorkspace[workspaceId] ?? 0
    };
}

/**
The role names the execution contract defines.

A workspace's role scope is a list of these, and a scope that names
something else excludes every agent that could work in the workspace.
*/
function configuredAgentRoleNames(): readonly string[] {
    return Object.keys(getDefaultExecutionContract().roles ?? {});
}

/**
The canonical catalog's desired-vs-actual view.

The catalog is the desired state, and the Runtime reads that same file on
every request rather than a copy of it, so the observation is a live fact:
the catalog the Runtime reads is the catalog that was written, or it is not.

The observed generation is therefore a second read of the canonical source
and never a copy of the generation a write produced. A catalog that moved
again between the write and the observation is reported as pending, and a
catalog that cannot be read at all is reported as not observed -- neither is
dressed up as convergence, because the operator would be reading a verdict
the Runtime never reached.
*/
function workspaceCatalogReconciliation(arguments_: {
    readonly repositoryRoot: string;
    readonly desiredGeneration: string | null;
}): ReconciliationView {
    const resource = CONTROL_API_PATHS.workspaces;
    const latest = findLatestAuditFor(resource);
    const observed = new ConfigRepository(arguments_.repositoryRoot).readWorkspaceCatalog();
    const observedGeneration = observed.status === "valid" ? (observed.revision ?? null) : null;
    const evidence: ReconciliationEvidence = {
        desiredGeneration: arguments_.desiredGeneration,
        observedGeneration,
        lastApplyAt: latest?.timestamp ?? null,
        // The observation is the read, so the time of the observation is the time
        // of this read rather than the time of an apply that refreshed a copy.
        lastObservationAt: observedGeneration === null ? null : new Date().toISOString(),
        lastError: boundReconciliationError(latest?.reason ?? null)
    };
    return buildReconciliationView({
        evidence,
        history: historyForResource(resource),
        hasObservation: observedGeneration !== null,
        restartRequired: false
    });
}

/**
What a workspace configuration write changed, in the catalog's vocabulary.

The fields are the catalog's own names, so the summary says "base branch"
rather than a second word for it, and the identifier is the generation the
write produced.
*/
function workspaceConfigDiff(arguments_: {
    readonly changedFields: readonly WorkspaceCatalogField[];
    readonly revision: string;
}): ReconciliationDiff {
    if (arguments_.changedFields.length === 0) {
        return reconcileDiffSummary({
            summary: "Canonical workspace configuration unchanged; the catalog already held these values."
        });
    }
    const labels = arguments_.changedFields.map((field) =>
        field === "enabled" ? "enablement" : field === "baseBranch" ? "base branch" : "role scope"
    );
    return reconcileDiffWithIdentifier({
        summary: `Canonical workspace configuration changed: ${labels.join(", ")}.`,
        identifier: arguments_.revision
    });
}

function workspacesView(repositoryRoot?: string): Record<string, unknown> {
    const catalog = new ConfigRepository(repositoryRoot).readWorkspaceCatalog();
    const liveAgents = controlApiSources.liveAgentCountsSource?.(Date.now()) ?? null;
    const knownRoles = configuredAgentRoleNames();
    return {
        schema: "autodev-control-workspaces-v3",
        source: "config/workspaces.json",
        readOnly: false,
        catalogStatus: catalog.status,
        // The revision a write is compared against. It is published here because
        // this read is the only place the catalog's exact bytes are named.
        revision: catalog.revision ?? null,
        totalWorkspaces: catalog.status === "valid" ? catalog.workspaces.length : null,
        reconciliation: workspaceCatalogReconciliation({
            repositoryRoot: repositoryRoot ?? DEFAULT_REPO_ROOT,
            desiredGeneration: catalog.revision ?? null
        }),
        workspaces:
            catalog.status === "valid"
                ? catalog.workspaces.map((workspace) => ({
                      ...workspace,
                      configuration: workspaceConfigHealth(workspace, knownRoles),
                      runtime: workspaceRuntimeAvailability(workspace.id, liveAgents)
                  }))
                : []
    } satisfies ControlApiWorkspacesResponse;
}

/**
The refusal a write to the canonical catalog answers with.

A conflict, an unknown workspace and a write that could not be expressed are
three different facts, and the caller is told which one happened.
*/
function sendWorkspaceWriteFailure(response: ServerResponse, actor: ControlApiActor, resource: string, error: unknown): void {
    const isConflict = error instanceof WorkspaceCatalogConflictError;
    const isUnknownWorkspace = error instanceof WorkspaceCatalogUnknownWorkspaceError;
    const isValidation = error instanceof WorkspaceCatalogValidationError;
    if (!isConflict && !isUnknownWorkspace && !isValidation) throw error;
    let status = 400;
    let code = "autodev_control_workspace_invalid_update";
    let reason = "invalid_update";
    if (isConflict) {
        status = 409;
        code = "autodev_control_workspace_revision_conflict";
        reason = "revision_conflict";
    } else if (isUnknownWorkspace) {
        status = 404;
        code = "autodev_control_workspace_unknown";
        reason = "unknown_workspace";
    }
    const message = error instanceof Error ? error.message : "The workspace catalog could not be written.";
    auditMutation({
        actor: actor.actor,
        actorVerified: true,
        role: actor.role,
        action: "update_workspace_catalog_entry",
        resource,
        outcome: "error",
        changes: null,
        reason
    });
    sendControlError(response, status, code, message);
}

/**
Write one workspace's configuration to the canonical catalog.

The catalog's rules and its write live in the module that owns them, so this
route decides only what a Control API request is: who may write, what the
body has to say, and which refusal the caller is told about.
*/
async function patchWorkspace(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    owner: string,
    repository: string,
    repositoryRoot: string
): Promise<void> {
    const workspaceId = `${owner}/${repository}`;
    const resource = `${CONTROL_API_PATHS.workspaces}/${owner}/${repository}`;
    if (actor.role !== "operator") {
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "update_workspace_catalog_entry",
            resource,
            outcome: "denied",
            changes: null,
            reason: "operator_required"
        });
        sendControlError(response, 403, "autodev_control_api_forbidden", "Updating a workspace's canonical configuration requires an operator.");
        return;
    }
    const parsed = await readControlApiJsonObject(request);
    if (!parsed.ok) {
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "update_workspace_catalog_entry",
            resource,
            outcome: "error",
            changes: null,
            reason: parsed.code
        });
        sendControlError(response, parsed.status, parsed.code, parsed.message);
        return;
    }
    const update = controlApiWorkspacePatchRequestSchema.safeParse(parsed.body);
    if (!update.success) {
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "update_workspace_catalog_entry",
            resource,
            outcome: "error",
            changes: null,
            reason: "invalid_update"
        });
        sendControlError(
            response,
            400,
            "autodev_control_workspace_invalid_update",
            "A workspace update requires the expected revision and at least one of enablement, base branch or role scope."
        );
        return;
    }

    let written: WorkspaceCatalogWrite;
    try {
        const { expectedRevision, ...change } = update.data;
        written = updateWorkspaceCatalogEntry(new ConfigRepository(repositoryRoot).workspaceCatalogPath(), workspaceId, expectedRevision, change);
    } catch (error) {
        sendWorkspaceWriteFailure(response, actor, resource, error);
        return;
    }

    const knownRoles = configuredAgentRoleNames();
    const liveAgents = controlApiSources.liveAgentCountsSource?.(Date.now()) ?? null;
    auditMutation({
        actor: actor.actor,
        actorVerified: true,
        role: actor.role,
        action: "update_workspace_catalog_entry",
        resource,
        outcome: "ok",
        changes: { id: workspaceId, revision: written.revision }
    });
    sendJson(
        response,
        200,
        {
            schema: "autodev-control-workspace-patch-v2",
            id: workspaceId,
            revision: written.revision,
            changed: written.changed,
            workspace: {
                ...written.workspace,
                configuration: workspaceConfigHealth(written.workspace, knownRoles),
                runtime: workspaceRuntimeAvailability(written.workspace.id, liveAgents)
            },
            // The observation is a second read of the canonical catalog, so a
            // catalog that moved again between the write and the observation is
            // reported as pending rather than as the write having landed.
            reconciliation: workspaceCatalogReconciliation({
                repositoryRoot,
                desiredGeneration: written.revision
            }),
            diff: workspaceConfigDiff({
                changedFields: written.changedFields,
                revision: written.revision
            })
        } satisfies ControlApiWorkspacePatchResponse,
        { "cache-control": "no-store", vary: CONTROL_VARY_HEADER }
    );
}

async function evaluationsView(): Promise<ControlApiEvaluationsResponse> {
    const repository = new EvaluationRepository();
    const page = await repository.listEvaluations();
    return {
        schema: CONTROL_API_EVALUATIONS_SCHEMA_ID,
        source: "openlit_evaluation",
        readOnly: true,
        // The table's own size, not the size of the window. This used to be
        // `evaluations.length`, so a table holding more rows than the read's cap
        // reported the cap as the total and the Console had no way to tell.
        totalEvaluations: page.total,
        truncated: page.total > page.results.length,
        evaluations: page.results
    } satisfies ControlApiEvaluationsResponse;
}

function agentEnablementRevision(role: string, alias: string, isEnabled: boolean, generation: number): string {
    return createHash("sha256")
        .update(
            JSON.stringify({
                kind: "agent-enable-v1",
                role,
                alias,
                isEnabled,
                generation
            })
        )
        .digest("hex");
}

function agentEnablementView(role: string): ControlApiAgentRecord["enablement"] {
    const alias = ROUTING_POLICY.agentModelAlias(role);
    if (alias === null) {
        return {
            kind: "unavailable",
            enabled: null,
            mutable: false,
            reason: "This configured Agent has no matching AutoDev model-router alias, so Runtime cannot enforce its enablement."
        };
    }
    const enabled = ROUTING_POLICY.isAgentEnabled(role);
    const generation = ROUTING_POLICY.agentEnablementGeneration(role);
    if (enabled === null || generation === null) {
        return {
            kind: "unavailable",
            enabled: null,
            mutable: false,
            reason: "Runtime could not observe enablement for this AutoDev model-router alias."
        };
    }
    return {
        kind: "observed",
        enabled,
        mutable: true,
        revision: agentEnablementRevision(role, alias, enabled, generation)
    };
}

function agentStatus(role: string, hasPrompt: boolean, allowedProviders: readonly string[]): ControlApiAgentRecord["status"] {
    if (!hasPrompt || allowedProviders.length === 0) {
        return "unavailable";
    }
    const enablement = agentEnablementView(role);
    if (enablement.kind === "unavailable" || !enablement.enabled) {
        return "unavailable";
    }
    const health = controlApiSources.providerHealthSource?.(Date.now()) ?? null;
    const eligibleProviders = allowedProviders.filter((provider) => {
        if (!ROUTING_POLICY.isProviderEnabled(provider)) return false;
        const route = ROUTES.find((entry) => entry.provider === provider);
        return route !== undefined && ROUTING_POLICY.routeCredentialAvailable(route);
    });
    if (eligibleProviders.length === 0) return "unavailable";

    const readiness = eligibleProviders.map((provider) => providerHealthReadiness(health?.[provider] ?? null));
    if (readiness.includes("ready")) return "ready";
    if (readiness.every((state) => state === "unavailable")) {
        return "unavailable";
    }
    return "configured";
}

function agentConvergence(role: string, hasPrompt: boolean): ControlApiAgentRecord["convergence"] {
    const resource = CONTROL_API_PATHS.agents + "/" + role;
    const latest = findLatestAuditFor(resource);
    const alias = ROUTING_POLICY.agentModelAlias(role);
    if (!hasPrompt || alias === null) {
        return "error";
    }
    const enabled = ROUTING_POLICY.isAgentEnabled(role);
    if (enabled === null) {
        return "not-observed";
    }
    if (latest === null) {
        // No enablement change was ever applied, so the desired state is the
        // declared default -- every configured Agent is admitted unless it is
        // disabled -- and the router's live admission is read now to compare.
        // A router that disabled the role without a recorded change reads as
        // pending drift, never as converged.
        return buildReconciliationView({
            evidence: {
                desiredGeneration: "enabled=true",
                observedGeneration: `enabled=${enabled ? "true" : "false"}`,
                lastApplyAt: null,
                lastObservationAt: new Date().toISOString(),
                lastError: null
            },
            history: [],
            hasObservation: true
        }).status.convergence;
    }
    const observedGeneration = latest.observedGeneration === null ? null : `enabled=${enabled ? "true" : "false"}`;
    return buildReconciliationView({
        evidence: {
            desiredGeneration: latest.desiredGeneration,
            observedGeneration,
            lastApplyAt: latest?.timestamp ?? null,
            lastObservationAt: observedGeneration === null ? null : latest.timestamp,
            lastError: boundReconciliationError(latest?.reason ?? null)
        },
        history: historyForResource(resource),
        hasObservation: observedGeneration !== null
    }).status.convergence;
}

function agentsView(repositoryRoot: string = DEFAULT_REPO_ROOT): Record<string, unknown> {
    const roles = getDefaultExecutionContract().roles ?? {};
    const names = Object.keys(roles).sort(CONTROL_API_COLLATOR.compare);
    const agents = names.map(
        (
            role
        ): ControlApiAgentRecord & {
            readonly hasPrompt: boolean;
        } => {
            const raw = roles[role] as Record<string, unknown> | undefined;
            const isOrchestrator = role === "orchestrator";
            // Normalised rather than passed through. `kind` comes out of a hand-editable
            // JSON contract, and the contract declares two words; a typo there used to
            // reach the Console as a third, and the Console could only either show it or
            // reject the whole page. The role name is validated, so the derived value is
            // the safe answer whenever the file's own is not one of the two.
            const declaredKind = raw?.kind;
            const kind: ControlApiAgentRecord["kind"] =
                declaredKind === "orchestrator" || declaredKind === "leaf" ? declaredKind : isOrchestrator ? "orchestrator" : "leaf";
            const isReadOnly = raw?.readOnly === true;
            const mcps = Array.isArray(raw?.mcp) ? raw.mcp : [];
            const skills = Array.isArray(raw?.skills) ? raw.skills : [];
            const roleType = isOrchestrator ? "orchestrator" : "subagent";
            const allowedProviders = ROUTING_POLICY.providerIds().filter((provider) => ROUTING_POLICY.canProviderServeRole(provider, roleType));
            const promptPath = path.join(repositoryRoot, SUBAGENTS_SOURCE, `${role}.md`);
            const hasPrompt = existsSync(promptPath);
            const status = agentStatus(role, hasPrompt, allowedProviders);
            const convergence = agentConvergence(role, hasPrompt);
            const valid = hasPrompt && allowedProviders.length > 0;
            return {
                id: role,
                role,
                kind,
                readOnly: isReadOnly,
                configured: true,
                valid,
                status,
                convergence,
                enablement: agentEnablementView(role),
                primaryModel: isOrchestrator ? "autodev/orchestrator" : "autodev/subagent",
                allowedProviders,
                hasPrompt: existsSync(promptPath),
                mcps,
                skills
            };
        }
    );
    const contractObserved = isExecutionContractObserved();
    return {
        schema: "autodev-control-agents-v2",
        source: EXECUTION_CONTRACT_SOURCE,
        readOnly: false,
        // The catalogue is the execution contract's roles. The accessor that reads
        // the contract falls back to an empty contract when the read fails, so an
        // empty contract and a contract nobody read look the same to every caller
        // -- and the count over the catalogue depends on which one it was.
        executionContractObserved: contractObserved,
        totalAgents: contractObserved ? agents.length : null,
        agents
    } satisfies ControlApiAgentsResponse;
}

/**
One role prompt, read.

Three outcomes, and the third is not the second: the prompt was read, the
role has no prompt file, or the prompt is there and could not be read. Only
the second is an empty prompt. The third is no observation at all, and an
empty string there would claim the prompt was read and held nothing -- and
it would hand the reconciliation a digest of nothing to compare against,
which is an identity that names no prompt.
*/
interface RolePromptRead {
    /**
  Whether a prompt file is there at all.
  */
    readonly present: boolean;
    /**
  The prompt's content, or null when it could not be read.
  */
    readonly content: string | null;
    /**
  The prompt's canonical revision, or null when it could not be read.
  */
    readonly revision: string | null;
}

/**
Read a role's system prompt: the body of its RuleSync subagent declaration.
A declaration that does not parse is there and has no readable prompt.
*/
function readRolePrompt(role: string, promptPath: string): RolePromptRead {
    if (!existsSync(promptPath)) {
        // A role with no prompt file has an empty prompt. That was observed.
        return { present: false, content: "", revision: null };
    }
    // A path that is there and is not a regular file cannot be read as a
    // prompt. The canonical command catalogue refuses a non-regular entry the
    // same way, and the reason is the same: the path exists, the prompt does
    // not.
    let isRegularFile = false;
    try {
        isRegularFile = statSync(promptPath).isFile();
    } catch {
        // The path could not be inspected, so it cannot be a readable prompt.
    }
    if (!isRegularFile) {
        return { present: true, content: null, revision: null };
    }
    try {
        const content = parseRuleSyncSubagent(role, readFileSync(promptPath, "utf8")).prompt;
        return {
            present: true,
            content,
            revision: createHash("sha256").update(content, "utf8").digest("hex")
        };
    } catch {
        // The file is there and could not be read or is not a valid declaration.
        return { present: true, content: null, revision: null };
    }
}

function agentDetailView(role: string, repositoryRoot: string = DEFAULT_REPO_ROOT): ReadOnlyDetailResult {
    const roles = getDefaultExecutionContract().roles ?? {};
    const raw = roles[role] as Record<string, unknown> | undefined;
    if (!raw) {
        // The roles are the execution contract's, and the accessor that reads the
        // contract falls back to an empty contract when the read fails: an empty
        // contract and a contract nobody read look the same to a caller that only
        // sees the roles. A 404 here would say the role does not exist, which is
        // a claim the contract never made.
        if (!isExecutionContractObserved()) {
            return {
                status: "unreadable",
                code: "autodev_control_api_execution_contract_not_observed",
                message: "The execution contract was not read, so the agent roles are not known."
            };
        }
        return { status: "unknown" };
    }
    const isOrchestrator = role === "orchestrator";
    // Normalised for the same reason as in `agentsView`, and the two must agree:
    // a role whose `kind` is a typo has to read one way on the list and the same way
    // on its own detail page, or the Console rejects the detail as unrecognised
    // while the list rendered it without complaint.
    const declaredKind = raw.kind;
    const kind: ControlApiAgentRecord["kind"] =
        declaredKind === "orchestrator" || declaredKind === "leaf" ? declaredKind : isOrchestrator ? "orchestrator" : "leaf";
    const isReadOnly = raw?.readOnly === true;
    const mcps = Array.isArray(raw?.mcp) ? raw.mcp : [];
    const skills = Array.isArray(raw?.skills) ? raw.skills : [];
    const promptPath = path.join(repositoryRoot, SUBAGENTS_SOURCE, `${role}.md`);
    // The prompt is read as an observation, not as a string: a prompt that is
    // there and cannot be read is not an empty prompt, and an empty prompt would
    // also give the reconciliation a digest of nothing to compare against.
    const rolePrompt = readRolePrompt(role, promptPath);
    const roleType = isOrchestrator ? "orchestrator" : "subagent";
    const allowedProviders = ROUTING_POLICY.providerIds().filter((provider) => ROUTING_POLICY.canProviderServeRole(provider, roleType));

    const hasPrompt = rolePrompt.present;
    const status = agentStatus(role, hasPrompt, allowedProviders);
    const convergence = agentConvergence(role, hasPrompt);
    const valid = hasPrompt && allowedProviders.length > 0;

    return {
        status: "found",
        detail: {
            schema: "autodev-control-agent-detail-v3",
            id: role,
            role,
            kind,
            readOnly: isReadOnly,
            configured: true,
            valid,
            status,
            convergence,
            enablement: agentEnablementView(role),
            primaryModel: isOrchestrator ? "autodev/orchestrator" : "autodev/subagent",
            allowedProviders,
            mcps,
            skills,
            promptPath: rolePrompt.present ? `${SUBAGENTS_SOURCE}/${role}.md` : null,
            systemPrompt: rolePrompt.content,
            reconciliation: promptReconciliationView({
                name: role,
                projectedPath: rolePromptProjection(role, defaultCodexHomeForReconciliation()),
                // The canonical revision of a prompt nobody could read is not known,
                // and a digest of nothing is not a revision of anything.
                expectedRevision: rolePrompt.revision,
                canonicalBody: rolePrompt.content
            })
        } satisfies ControlApiAgentDetailResponse
    };
}

function providerModelsView(): ControlApiProviderModelsResponse {
    const discovery = controlApiSources.providerModelDiscoverySource?.();
    if (discovery) return discovery;
    const providers = ROUTING_POLICY.providerIds().map((provider) => ({
        provider,
        discovery: {
            status: "unavailable" as const,
            source: null,
            lastAttemptAt: null,
            reason: "Runtime has not started provider model discovery."
        }
    }));
    return {
        schema: CONTROL_API_PROVIDER_MODEL_DISCOVERY_SCHEMA_ID,
        source: "runtime-provider-discovery",
        providers
    } satisfies ControlApiProviderModelsResponse;
}

function providerVersionsView(): ControlApiProviderVersionsResponse {
    const versions = controlApiSources.providerCliVersionSource?.();
    if (versions) return versions;
    const providers = ROUTING_POLICY.providerIds().map((provider) => ({
        provider,
        cli: {
            status: "unavailable" as const,
            kind: "not-readable" as const,
            command: null,
            reason: "Runtime has not started provider CLI version discovery.",
            lastAttemptAt: null
        }
    }));
    return {
        schema: "autodev-control-provider-versions-v1",
        source: "runtime-provider-cli-versions",
        providers
    } satisfies ControlApiProviderVersionsResponse;
}

function providerDiscoveryFor(provider: string): ControlApiProviderModelDiscovery | null {
    return controlApiSources.providerModelDiscoverySource?.().providers.find((entry) => entry.provider === provider)?.discovery ?? null;
}

function hasSelectableProviderModel(provider: string, model: string): boolean {
    const discovery = providerDiscoveryFor(provider);
    return (
        isSelectableProviderModelDiscovery(discovery) &&
        discovery.models.some((candidate) => candidate.id === model && candidate.routeability.status === "supported")
    );
}

/**
Display names from every provider's catalog; absent names stay null.
*/
function modelCatalogDisplayNames(repositoryRoot: string): Map<string, string> {
    const names = new Map<string, string>();
    for (const provider of ROUTING_POLICY.providerIds()) {
        const catalogPath = providerCatalogPath(provider, repositoryRoot);
        if (!existsSync(catalogPath)) continue;
        try {
            for (const [slug, name] of loadModelCatalogData(catalogPath).displayNames) names.set(providerModelKey(provider, slug), name);
        } catch {
            // An unreadable catalog leaves its display names unobserved.
        }
    }
    return names;
}

function modelsView(repositoryRoot: string = DEFAULT_REPO_ROOT): Record<string, unknown> {
    const displayNames = modelCatalogDisplayNames(repositoryRoot);
    const byModel = new Map<string, { readonly id: string; readonly provider: string; readonly tiers: string[] }>();
    // Include any operator-assigned models on orchestrator/subagent scopes so
    // existing selections stay visible even while discovery is stale or unavailable.
    for (const provider of ROUTING_POLICY.providerIds()) {
        for (const role of PROVIDER_ROLES) {
            const assigned = ROUTING_POLICY.assignmentFor(provider, role)?.model;
            if (!assigned) continue;
            const key = providerModelKey(provider, assigned);
            const entry = byModel.get(key) ?? { id: assigned, provider, tiers: [] };
            if (!entry.tiers.includes(role)) entry.tiers.push(role);
            byModel.set(key, entry);
        }
    }
    const discovery = controlApiSources.providerModelDiscoverySource?.();
    const discoveryStatus = new Map((discovery?.providers ?? []).map((entry) => [entry.provider, entry.discovery.status]));
    const currentlyRouteableModels = new Set(
        (discovery?.providers ?? []).flatMap((entry) =>
            isSelectableProviderModelDiscovery(entry.discovery)
                ? entry.discovery.models
                      .filter((model) => model.routeability.status === "supported")
                      .map((model) => providerModelKey(entry.provider, model.id))
                : []
        )
    );
    for (const discovered of ROUTING_POLICY.discoveredModels()) {
        const status = discoveryStatus.get(discovered.provider);
        if (!status || status === "unavailable" || discovered.routeability.status !== "supported") {
            continue;
        }
        const key = providerModelKey(discovered.provider, discovered.id);
        if (!byModel.has(key)) {
            byModel.set(key, {
                id: discovered.id,
                provider: discovered.provider,
                tiers: []
            });
        }
        if (!displayNames.has(key) && discovered.displayName !== null) {
            displayNames.set(key, discovered.displayName);
        }
    }
    const models = Array.from(byModel, ([key, entry]) => {
        const enabled = ROUTING_POLICY.isModelEnabled(entry.provider, entry.id);
        return {
            ...entry,
            displayName: displayNames.get(key) ?? null,
            enablement: {
                enabled,
                mutable: currentlyRouteableModels.has(key) && ROUTING_POLICY.isModelAvailableForProvider(entry.provider, entry.id),
                convergence: modelConvergence(modelResource(entry.provider, entry.id), enabled)
            }
        };
    }).sort((left, right) => CONTROL_API_COLLATOR.compare(left.provider, right.provider) || CONTROL_API_COLLATOR.compare(left.id, right.id));
    return {
        schema: "autodev-control-models-v2",
        source: path.basename(ROUTING_POLICY.configFile),
        models
    } satisfies ControlApiModelsResponse;
}

/**
The target whose hook declaration the Runtime applies.

The AutoDev runtime installs one hook projection, the Codex one, so the
declaration it manages is the Codex target's effective declaration. The
other targets RuleSync can project to are not the Runtime's to install.
*/
const HOOK_APPLIED_TARGET = "codexcli";

/**
The canonical hook events, under the names Codex gives them.

RuleSync projects the canonical event names into the target's own names, so
the applied projection is read in Codex's names. This is the map between
them, and it is what lets the applied read answer in the canonical
vocabulary the declaration and the Console both use.
*/
const CODEX_HOOK_EVENT_NAMES: Readonly<Record<HookEvent, string>> = {
    sessionStart: "SessionStart",
    sessionEnd: "SessionEnd",
    preToolUse: "PreToolUse",
    postToolUse: "PostToolUse",
    beforeSubmitPrompt: "UserPromptSubmit",
    stop: "Stop",
    stopCancelled: "Interrupt",
    permissionRequest: "PermissionRequest",
    subagentStart: "SubagentStart",
    subagentStop: "SubagentStop",
    preCompact: "PreCompact",
    postCompact: "PostCompact"
};

const CODEX_HOOK_EVENT_BY_NAME: ReadonlyMap<string, HookEvent> = new Map(
    Object.entries(CODEX_HOOK_EVENT_NAMES).map(([event, name]) => [name, event as HookEvent])
);

/**
The canonical hook declaration, as the target the Runtime applies receives
it.

The events are the target's effective declaration: the shared declaration
with the target's own merged over it, one event at a time, which is how
RuleSync merges them. The revision identifies the canonical declaration.
*/
function hooksView(repositoryRoot: string = DEFAULT_REPO_ROOT): Record<string, unknown> {
    const repository = new RuleSyncRepository(repositoryRoot);
    // One read carries the events, the source text and the revision that names
    // the bytes both came from, so the rendered declaration and the source the
    // operator inspects cannot describe different declarations.
    const state = repository.loadHooksState(HOOK_APPLIED_TARGET);
    return {
        schema: "autodev-control-hooks-v2",
        source: state.source,
        readOnly: true,
        valid: state.valid,
        issues: state.issues,
        revision: state.revision,
        sourceText: state.content,
        target: state.target,
        events: state.events
    } satisfies ControlApiHooksResponse;
}

/**
The action one projected hook runs.

The projection groups the actions by matcher, so an action's matcher is the
group's matcher rather than its own. A group without a matcher gives its
actions none.
*/
function appliedHookAction(value: unknown, matcher: unknown): HookAction | null {
    if (!isPlainRecord(value) || value.type !== "command" || typeof value.command !== "string" || value.command.trim().length === 0) return null;
    const actionMatcher = typeof matcher === "string" ? matcher : typeof value.matcher === "string" ? value.matcher : undefined;
    const statusMessage = typeof value.statusMessage === "string" ? value.statusMessage : undefined;
    return {
        type: "command",
        command: value.command,
        ...(actionMatcher !== undefined && { matcher: actionMatcher }),
        ...(statusMessage !== undefined && { statusMessage })
    };
}

/**
The events one applied hook projection holds.

`null` means the projection could not be read as a hook configuration, which
is a different fact from a projection that holds no events.
*/
function appliedHookEvents(parsed: unknown): readonly ControlApiHookEvent[] | null {
    if (!isPlainRecord(parsed)) return null;
    const hooks = parsed.hooks;
    if (!isPlainRecord(hooks)) return null;
    const events: ControlApiHookEvent[] = [];
    for (const [name, value] of Object.entries(hooks)) {
        const event = CODEX_HOOK_EVENT_BY_NAME.get(name);
        // An event Codex runs that this contract does not name is not projected
        // into the canonical vocabulary, and an event the contract does name but
        // Codex does not run cannot appear in the projection at all.
        if (event === undefined) continue;
        if (!Array.isArray(value)) return null;
        const actions = appliedHookActions(value);
        if (actions === null) return null;
        events.push({ event, actions });
    }
    return events;
}

/**
The actions one projected hook event runs.

The projection groups the actions by matcher, so an event's actions are the
groups' actions flattened. `null` means the groups could not be read as
groups, which is a different fact from a group that holds no actions.
*/
function appliedHookActions(groups: readonly unknown[]): HookAction[] | null {
    const actions: HookAction[] = [];
    for (const group of groups) {
        if (!isPlainRecord(group)) return null;
        const groupHooks = group.hooks;
        if (!Array.isArray(groupHooks)) return null;
        for (const entry of groupHooks) {
            const action = appliedHookAction(entry, group.matcher);
            if (action === null) return null;
            actions.push(action);
        }
    }
    return actions;
}

/**
The hook projection the Runtime published.

The projection is a file in the Codex home, so it is read the way any file
on disk is read: it may be absent, unreadable, or not a hook configuration,
and those are three different facts from a projection that holds no hooks.
*/
function readAppliedHookProjection(codexHome: string): {
    readonly available: boolean;
    readonly events: readonly ControlApiHookEvent[];
    readonly observedAt: string | null;
    readonly error: string | null;
} {
    const projectionPath = path.join(codexHome, "hooks.json");
    if (!existsSync(projectionPath))
        return {
            available: false,
            events: [],
            observedAt: null,
            error: null
        };
    let content: string;
    try {
        content = readFileSync(projectionPath, "utf8");
    } catch (error) {
        return {
            available: false,
            events: [],
            observedAt: null,
            error: `The applied hook projection could not be read: ${error instanceof Error ? error.message : UNKNOWN_READ_ERROR}`
        };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch (error) {
        return {
            available: false,
            events: [],
            observedAt: null,
            error: `The applied hook projection is not valid JSON: ${error instanceof Error ? error.message : UNKNOWN_READ_ERROR}`
        };
    }
    const events = appliedHookEvents(parsed);
    if (events === null) {
        return {
            available: false,
            events: [],
            observedAt: null,
            error: "The applied hook projection is not a usable hook configuration."
        };
    }
    let observedAt: string | null;
    try {
        observedAt = statSync(projectionPath).mtime.toISOString();
    } catch {
        observedAt = null;
    }
    return { available: true, events, observedAt, error: null };
}

/**
The generation one side of the hook comparison holds.

The actions are compared as a set rather than as a list: the projection
groups the actions by matcher, so two actions that share a matcher are
emitted together and the order across matchers follows the grouping rather
than the declaration. Comparing the lists in order would report drift
where there is none.
*/
function hookGeneration(events: readonly ControlApiHookEvent[]): string {
    const serialized = JSON.stringify(
        events
            .map((event) => ({
                event: event.event,
                actions: event.actions.map((action) => ({
                    type: action.type,
                    command: action.command,
                    matcher: action.matcher ?? null,
                    statusMessage: action.statusMessage ?? null
                }))
            }))
            .sort((left, right) => CONTROL_API_COLLATOR.compare(left.event, right.event))
            .map((event) => ({
                event: event.event,
                actions: event.actions.sort((left, right) =>
                    CONTROL_API_COLLATOR.compare(
                        `${left.matcher ?? ""}\0${left.command}\0${left.statusMessage ?? ""}`,
                        `${right.matcher ?? ""}\0${right.command}\0${right.statusMessage ?? ""}`
                    )
                )
            }))
    );
    return createHash("sha256").update(serialized, "utf8").digest("hex");
}

/**
The hook configuration the Runtime applied, against the canonical
declaration.

The two sides are compared through the shared reconciliation contract: the
desired generation is the declaration's effective events and the observed
generation is the projection's. A Codex home with no applied projection has
not observed anything, and says so rather than reporting a converged empty
configuration.
*/
function hooksAppliedState(
    repositoryRoot: string = DEFAULT_REPO_ROOT,
    codexHome: string = defaultCodexHomeForReconciliation()
): {
    readonly available: boolean;
    readonly declaredEvents: readonly ControlApiHookDeclaration[];
    readonly events: readonly ControlApiHookEvent[];
    readonly desiredGeneration: string | null;
    readonly observedGeneration: string | null;
    readonly reconciliation: ReconciliationView;
} {
    const declaration = new RuleSyncRepository(repositoryRoot).loadHooksState(HOOK_APPLIED_TARGET);
    const applied = readAppliedHookProjection(codexHome);
    const declaredEvents: ControlApiHookDeclaration[] = declaration.events.map((event) => ({
        event: event.event,
        origin: event.origin,
        actions: event.actions
    }));
    // The applied projection runs each declared command with the Codex host
    // argument appended, so the desired generation is taken over the commands
    // as projected; comparing the bare declaration would report drift forever.
    const desiredGeneration =
        declaration.valid === true && declaredEvents.length > 0
            ? hookGeneration(
                  declaredEvents.map((event) => ({
                      ...event,
                      actions: event.actions.map((action) => ({ ...action, command: codexProjectedHookCommand(action.command) }))
                  }))
              )
            : null;
    const observedGeneration = applied.available && applied.events.length > 0 ? hookGeneration(applied.events) : null;
    const evidence: ReconciliationEvidence = {
        desiredGeneration,
        observedGeneration,
        // The installer applies the hook configuration by writing the
        // projection, and rewrites it only when its content changes, so the
        // projection's modification time is the last apply. The observation is
        // this read of it.
        lastApplyAt: applied.observedAt,
        lastObservationAt: applied.available ? new Date().toISOString() : null,
        lastError: applied.error
    };
    return {
        available: applied.available,
        declaredEvents,
        events: applied.events,
        desiredGeneration,
        observedGeneration,
        reconciliation: buildReconciliationView({
            evidence,
            history: [],
            hasObservation: applied.available
        })
    };
}

function hooksAppliedView(
    repositoryRoot: string = DEFAULT_REPO_ROOT,
    codexHome: string = defaultCodexHomeForReconciliation()
): Record<string, unknown> {
    const state = hooksAppliedState(repositoryRoot, codexHome);
    return {
        schema: "autodev-control-hooks-applied-v1",
        source: path.join(codexHome, "hooks.json"),
        declarationSource: ".rulesync/hooks.jsonc",
        target: HOOK_APPLIED_TARGET,
        available: state.available,
        declaredEvents: state.declaredEvents,
        events: state.events,
        reconciliation: state.reconciliation
    };
}

/**
The per-server tool grants of one role, narrowed to what can be projected.

A server whose value is not an array of strings is dropped rather than
reported as an empty list. An empty list would say "this role may call no
tools on this server", which is a permission claim; dropping it says the
grant could not be read, which is what actually happened. Same distinction the
servers column makes, where an absent entry is not "all servers".
*/
function contractMcpTools(value: unknown): Record<string, readonly string[]> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return {};
    }
    const tools: Record<string, readonly string[]> = {};
    for (const [server, names] of Object.entries(value)) {
        if (Array.isArray(names) && names.every((name): name is string => typeof name === "string")) {
            tools[server] = names;
        }
    }
    return tools;
}

/**
Where the Runtime applies the permission policy.

The portable source is composed into the user configuration Codex reads, so
the applied policy is read from the composed file rather than from the
source: a source that was written but never composed is a policy the product
is not running.
*/
const CODEX_USER_CONFIG_FILE = "config.toml";

/**
The permission policy, as the canonical source states it and as the Runtime
applied it.

The two are separate facts. The canonical source is what the operator
declared; the composed configuration is what Codex reads. A policy that was
written and never applied is a pending change, not a failure and not a
converged one.
*/
function permissionPolicyState(
    repositoryRoot: string,
    codexHome: string
): {
    readonly source: string;
    readonly revision: string | null;
    readonly sourceText: string | null;
    readonly policy: ControlApiPermissionPolicy | null;
    readonly policyStatus: "valid" | "invalid" | "unavailable";
    readonly policyReason: string | null;
    readonly appliedSource: string;
    readonly applied: ControlApiPermissionPolicy | null;
    readonly appliedRevision: string | null;
} {
    const repository = new ConfigRepository(repositoryRoot);
    const source = ".rulesync/permissions.jsonc";
    // One read of the canonical source, so the source text and the policy
    // beside it are parsed from the same bytes. The applied configuration is a
    // separate read and is published as the policy it states, never as text.
    const canonical = readPermissionPolicySource(repository.permissionPolicyPath());
    const read = canonical.read;
    const appliedSource = path.join(codexHome, CODEX_USER_CONFIG_FILE);
    const appliedRead = readAppliedPermissionPolicyFile(appliedSource);
    return {
        source,
        revision: read.status === "unavailable" ? null : read.revision,
        sourceText: canonical.content,
        policy: read.status === "valid" ? read.policy : null,
        policyStatus: read.status,
        policyReason: read.status === "valid" ? null : read.reason,
        appliedSource,
        applied: appliedRead.status === "valid" ? appliedRead.policy : null,
        appliedRevision: appliedRead.status === "unavailable" ? null : appliedRead.revision
    };
}

/**
The effective capability matrix, with each role's real sandbox.

The matrix used to name every role's sandbox by way of a boolean the
execution contract keeps: a role declared `danger-full-access` came back as
`workspace-write`, so the Console named the orchestrator, the smart agent
and the worker as sandboxed roles when they are the product's three
unsandboxed ones. The mode is read from the role's own declaration now, and
a role whose declaration cannot be read is reported as not observed rather
than as the nearest mode the product knows.
*/
function permissionsView(
    repositoryRoot: string = DEFAULT_REPO_ROOT,
    codexHome: string = defaultCodexHomeForReconciliation()
): Record<string, unknown> {
    const roles = getDefaultExecutionContract().roles ?? {};
    const state = permissionPolicyState(repositoryRoot, codexHome);
    // The session's own sandbox is the policy the portable source declares, and
    // it is the ceiling every role runs under: a role may narrow the sandbox it
    // runs in, never widen it. A role that declares no sandbox runs in the
    // session's; a role that declares a wider one runs in the session's too.
    const rolePermissions: Record<string, ControlApiPermissionsResponse["rolePermissions"][string]> = {};
    for (const [role, raw] of Object.entries(roles)) {
        const entry = (raw ?? {}) as Record<string, unknown>;
        rolePermissions[role] = {
            readOnly: entry.readOnly === true,
            // Same execution-contract join `/control/agents` uses, so the effective
            // capability matrix never contradicts the Agents surface.
            mcp: Array.isArray(entry.mcp) ? entry.mcp : [],
            // The per-server tool grants are projected too. Server exposure without
            // them answers "may this role reach lsp?" and not "may it call
            // lsp_goto_definition", which is the question the matrix exists to answer.
            mcpTools: contractMcpTools(entry.mcpTools),
            skills: Array.isArray(entry.skills) ? entry.skills : []
        };
    }
    const contractObserved = isExecutionContractObserved();
    return {
        schema: "autodev-control-permissions-v2",
        source: state.source,
        readOnly: true,
        revision: state.revision,
        sourceText: state.sourceText,
        policy: state.policy,
        policyStatus: state.policyStatus,
        policyReason: state.policyReason,
        applied: state.applied,
        appliedSource: state.appliedSource,
        // The role matrices are the execution contract's roles, and the accessor
        // that reads the contract falls back to an empty contract when the read
        // fails: an empty contract and a contract nobody read look the same to a
        // caller that only sees the matrices. The policy's own read is a separate
        // fact, and a policy that was read says nothing about the contract.
        executionContractObserved: contractObserved,
        rolePermissions
    } satisfies ControlApiPermissionsResponse;
}

/**
Read the canonical role prompts, or report that they were not observed.

The directory's absence is an observation: no role prompt is configured
there, and that is a measured zero. A read that failed for any other reason
is not an observation, and the list of role prompts is then not known -- an
empty list there would claim the repository holds none, which is a claim
about the read rather than about the repository.
*/
function readRolePrompts(rolePromptsDirectory: string): Array<{ role: string; path: string }> | null {
    try {
        return readdirSync(rolePromptsDirectory)
            .filter((file) => file.endsWith(".md"))
            .sort(CONTROL_API_COLLATOR.compare)
            .map((file) => ({
                role: file.replace(MD_EXTENSION_PATTERN, ""),
                path: `${SUBAGENTS_SOURCE}/${file}`
            }));
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
    }
}

function promptsView(repositoryRoot: string = DEFAULT_REPO_ROOT): Record<string, unknown> {
    const commandState = new RuleSyncRepository(repositoryRoot).loadCommands();
    const commands =
        commandState.valid === true
            ? commandState.commands.map((command) => ({
                  name: command.name,
                  path: command.path,
                  ...(command.description !== undefined && {
                      description: command.description
                  })
              }))
            : [];
    const rolePromptsDirectory = path.join(repositoryRoot, SUBAGENTS_SOURCE);
    const rolePrompts = readRolePrompts(rolePromptsDirectory);
    return {
        schema: "autodev-control-prompts-v2",
        source: commandState.source,
        // The commands are repository-owned: a canonical command is changed in its
        // repository source and reconciled by the standard workflow, so this
        // collection is read-only.
        readOnly: true,
        valid: commandState.valid,
        issues: commandState.issues,
        totalCommands: commandState.valid === true ? commands.length : null,
        commands,
        rolePrompts
    } satisfies ControlApiPromptsResponse;
}

/**
What the runtime was given for a prompt: the body of the file the installer
wrote for it, and when that file was written. RuleSync rewrites the
frontmatter of every projection, so the body is the part that has to agree
with the canonical source. Returns `null` when no projection is there.
*/
function observeProjectedBody(projectedPath: string): { readonly body: string | null; readonly writtenAt: string } | null {
    try {
        const content = readFileSync(projectedPath, "utf8");
        const writtenAt = statSync(projectedPath).mtime.toISOString();
        const frontmatter = parseRuleSyncFrontmatter(content);
        return { body: frontmatter.kind === "valid" ? frontmatter.body.trim() : null, writtenAt };
    } catch {
        return null;
    }
}

/**
Where the runtime reads each kind of prompt from: a RuleSync command is
projected into Codex's prompt directory, and a role prompt is read from the
role subagent in the runtime's installed source generation.
*/
function commandPromptProjection(name: string, codexHome: string): string {
    return path.join(codexHome, "prompts", `${name}.md`);
}

function rolePromptProjection(role: string, codexHome: string): string {
    return path.join(codexHome, RUNTIME_SOURCE_LINK, SUBAGENTS_SOURCE, `${role}.md`);
}

function hashString(value: string | null | undefined): string | null {
    if (typeof value !== "string" || value.length === 0) return null;
    return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
Look up the most recent audit envelope for a resource identifier and
extract its bounded fields. Returns `null` when no audit entry exists
yet, so callers can render `not-observed` rather than fabricating a
last-apply timestamp.
*/
function findLatestAuditFor(resourceFilter: string): {
    readonly timestamp: string;
    readonly desiredGeneration: string | null;
    readonly observedGeneration: string | null;
    readonly restartRequired: boolean;
    readonly reason: string | null;
} | null {
    return latestAuditEvidence(getOperationHistory(resourceFilter));
}

/**
The most recent non-denied apply recorded in a list of audit envelopes.

A `denied` envelope is skipped. A refusal is not an apply: nothing was
attempted and nothing changed, so treating it as the latest evidence would
stamp the resource with a last-apply time and a `lastError` describing a
request that was correctly rejected — reporting a failed apply for a resource
that is still perfectly converged. Validation and persistence failures are
`error`, not `denied`, and remain evidence.
*/
function latestAuditEvidence(envelopes: readonly Record<string, unknown>[]): {
    readonly timestamp: string;
    readonly desiredGeneration: string | null;
    readonly observedGeneration: string | null;
    readonly restartRequired: boolean;
    readonly reason: string | null;
} | null {
    for (const envelope of envelopes) {
        if (typeof envelope.timestamp === "string" && typeof envelope.outcome === "string" && envelope.outcome !== "denied") {
            return {
                timestamp: envelope.timestamp,
                desiredGeneration: typeof envelope.desiredGeneration === "string" ? envelope.desiredGeneration : null,
                observedGeneration: typeof envelope.observedGeneration === "string" ? envelope.observedGeneration : null,
                restartRequired: envelope.restartRequired === true,
                reason: typeof envelope.reason === "string" ? envelope.reason : null
            };
        }
    }
    return null;
}

function historyForResource(resource: string): readonly OperationHistoryEntry[] {
    return auditEnvelopesToHistory(getOperationHistory(resource));
}

/**
Generation identity for one canonical prompt.

Both sides of the comparison must be expressed in the same domain or they
can never be equal. The canonical revision is the only stable identity the
Runtime holds, so the desired generation is the current canonical revision
and the observed generation is the canonical revision that the projection
on disk was generated from (recorded by the apply that wrote it). Hashing
the projected file bytes here instead would compare a revision against a
rendering of it, which can never converge.
*/
function promptGeneration(revision: string | null | undefined): string | null {
    return typeof revision === "string" && revision.length > 0 ? revision : null;
}

function promptReconciliationView(arguments_: {
    readonly name: string;
    readonly projectedPath: string;
    readonly expectedRevision: string | null;
    readonly canonicalBody: string | null;
}): {
    readonly status: ReconciliationStatus;
    readonly history: readonly OperationHistoryEntry[];
} {
    const resource = `${CONTROL_API_PATHS.prompts}/${arguments_.name}`;
    const desiredGeneration = promptGeneration(arguments_.expectedRevision);
    const latest = findLatestAuditFor(resource);
    // The projection is read now, so the observation is live: the runtime holds
    // the current canonical prompt when its projection carries the canonical
    // body, whichever apply wrote it (the installer or the Console). A stale
    // projection stays pending instead of being reported as converged.
    const projection = observeProjectedBody(arguments_.projectedPath);
    const observedGeneration =
        projection !== null && projection.body !== null && arguments_.canonicalBody !== null && projection.body === arguments_.canonicalBody.trim()
            ? desiredGeneration
            : null;
    const evidence: ReconciliationEvidence = {
        desiredGeneration,
        observedGeneration,
        // The projection's write is the apply that reached the runtime.
        lastApplyAt: projection?.writtenAt ?? latest?.timestamp ?? null,
        lastObservationAt: projection === null ? null : new Date().toISOString(),
        lastError: boundReconciliationError(latest?.reason ?? null)
    };
    return buildReconciliationView({
        evidence,
        history: historyForResource(resource),
        hasObservation: projection !== null,
        restartRequired: false
    });
}

/**
The reconciliation view for one canonical RuleSync skill.

A skill reaches the runtime differently from a command: the installer links
the canonical source into the user's skills directory, so the runtime reads
the canonical source itself rather than a copy of it. The observation is
therefore a live fact -- the runtime's installed skill is this source, or it
is not -- and not an apply that has to be refreshed.

So the observed generation is the canonical revision whenever the installed
link holds this source, and `null` when it does not. A skill that was never
written through the Console is still observed, because the runtime reads the
same file the operator is editing; a skill whose link is missing or points
somewhere else is not observed at all, and the Console says so rather than
claiming the two agree.
*/
function skillReconciliationView(arguments_: {
    readonly name: string;
    readonly repositoryRoot: string;
    readonly home: string;
    readonly desiredRevision: string;
}): {
    readonly status: ReconciliationStatus;
    readonly history: readonly OperationHistoryEntry[];
} {
    const resource = `${CONTROL_API_PATHS.skills}/${arguments_.name}/content`;
    const desiredGeneration = promptGeneration(arguments_.desiredRevision);
    const latest = findLatestAuditFor(resource);
    const installed = doesInstalledSkillMatch({
        repositoryRoot: arguments_.repositoryRoot,
        home: arguments_.home,
        name: arguments_.name
    });
    const observedGeneration = installed ? desiredGeneration : null;
    const evidence: ReconciliationEvidence = {
        desiredGeneration,
        observedGeneration,
        lastApplyAt: latest?.timestamp ?? null,
        // The observation is the link, and the link is read now, so the time of
        // the observation is the time of this read rather than the time of an
        // apply that refreshed a copy.
        lastObservationAt: observedGeneration === null ? null : new Date().toISOString(),
        lastError: boundReconciliationError(latest?.reason ?? null)
    };
    return buildReconciliationView({
        evidence,
        history: historyForResource(resource),
        hasObservation: installed,
        restartRequired: false
    });
}

function defaultHomeForReconciliation(): string {
    return process.env.HOME?.trim() || homedir();
}

function defaultCodexHomeForReconciliation(): string {
    const home = defaultHomeForReconciliation();
    return process.env.CODEX_HOME?.trim() || path.join(home, ".codex");
}

/**
The prompt's own read.

A prompt has two canonical sources -- the RuleSync command catalogue and the
role-prompt directory -- and the detail is served from whichever holds it.
Each read says which of the three things happened: the prompt was read, the
prompt is not there, or the source could not be read. The third is not the
second: "this prompt does not exist" and "the file that holds this prompt
could not be parsed" are different claims, and only the first is a 404.
*/
function promptDetailView(name: string, repositoryRoot: string = DEFAULT_REPO_ROOT): ReadOnlyDetailResult {
    const repository = new RuleSyncRepository(repositoryRoot);
    const command = repository.loadCommand(name);
    if (command.status === "unreadable") {
        return {
            status: "unreadable",
            code: "autodev_control_api_prompt_command_source_not_read",
            message: `The canonical command "${name}" could not be read: ${command.reason}`
        };
    }
    if (command.status === "found") {
        const reconciliation = promptReconciliationView({
            name,
            projectedPath: commandPromptProjection(name, defaultCodexHomeForReconciliation()),
            expectedRevision: command.command.revision,
            canonicalBody: command.command.prompt
        });
        return {
            status: "found",
            detail: {
                schema: "autodev-control-prompt-detail-v4",
                name,
                type: "command",
                source: command.command.path,
                content: command.command.content,
                preview: command.command.prompt,
                revision: command.command.revision,
                diff: reconcileDiffWithIdentifier({
                    summary: "Canonical RuleSync command; Rulesync projection observed via Codex home.",
                    identifier: hashString(command.command.revision) ?? ""
                }),
                reconciliation
            } satisfies ControlApiPromptDetailResponse
        };
    }
    const rolePath = path.join(repositoryRoot, SUBAGENTS_SOURCE, `${name}.md`);
    if (existsSync(rolePath)) {
        try {
            const content = readFileSync(rolePath, "utf8");
            const { prompt } = parseRuleSyncSubagent(name, content);
            const revision = createHash("sha256").update(content, "utf8").digest("hex");
            return {
                status: "found",
                detail: {
                    schema: "autodev-control-prompt-detail-v4",
                    name,
                    type: "role",
                    source: `${SUBAGENTS_SOURCE}/${name}.md`,
                    content,
                    preview: prompt,
                    revision,
                    diff: reconcileDiffSummary({
                        summary: `Role prompt is read-only; its canonical source is the role subagent under ${SUBAGENTS_SOURCE}/.`
                    }),
                    reconciliation: promptReconciliationView({
                        name,
                        projectedPath: rolePromptProjection(name, defaultCodexHomeForReconciliation()),
                        expectedRevision: revision,
                        canonicalBody: prompt
                    })
                } satisfies ControlApiPromptDetailResponse
            };
        } catch (error) {
            return {
                status: "unreadable",
                code: "autodev_control_api_prompt_role_source_not_read",
                message: `The role prompt "${name}" could not be read: ${error instanceof Error ? error.message : "unknown error"}`
            };
        }
    }
    return { status: "unknown" };
}

function promptVersionsView(name: string, page: RuleSyncCommandHistoryPage, repositoryRoot: string = DEFAULT_REPO_ROOT): ReadOnlyDetailResult {
    const history = new RuleSyncRepository(repositoryRoot).loadCommandHistory(name, page);
    if (!history) return { status: "unknown" };
    return {
        status: "found",
        detail: {
            schema: "autodev-control-prompt-versions-v2",
            name,
            status: history.status,
            versions: history.versions,
            hasMore: history.hasMore,
            offset: page.offset,
            limit: page.limit
        } satisfies ControlApiPromptVersionsResponse
    };
}

function promptVersionView(name: string, versionHash: string, repositoryRoot: string = DEFAULT_REPO_ROOT): ReadOnlyDetailResult {
    const version = new RuleSyncRepository(repositoryRoot).loadCommandVersion(name, versionHash);
    if (version.status === "unreadable") {
        return {
            status: "unreadable",
            code: "autodev_control_api_prompt_version_source_not_read",
            message: version.reason
        };
    }
    if (version.status === "not-found") return { status: "unknown" };
    return {
        status: "found",
        detail: {
            schema: "autodev-control-prompt-version-v1",
            name: version.version.name,
            versionHash: version.version.versionHash,
            updatedAt: version.version.updatedAt,
            content: version.version.content,
            diff: version.version.diff
        } satisfies ControlApiPromptVersionResponse
    };
}

/**
The effective allocation verdict for every role the Runtime knows.

An operator asking "which provider would serve the smart role, and why not
the others" gets one answer per candidate from the policy itself, rather
than a refusal message that only appears when a request fails. The read
records nothing, so asking does not report an allocation.
*/
function allocationVerdicts(now: number): ControlApiAllocation[] {
    const roles = ["orchestrator", ...declaredDelegatedRoleNames()];
    return roles.map((role) => {
        const verdict = ROUTING_POLICY.allocationRoleVerdict(role, {}, NO_EXCLUDED_CANDIDATES, now);
        return {
            role: verdict.role,
            tier: verdict.tier,
            candidates: verdict.candidates.map((candidate) => ({
                provider: candidate.provider,
                model: candidate.model,
                status: candidate.status,
                reason: candidate.reason,
                detail: candidate.detail
            }))
        };
    });
}

function routingView(now: number): Record<string, unknown> {
    const activeCooldowns: Record<string, unknown> = {};
    for (const route of ROUTES) {
        const entry = COOLDOWNS.get(route.provider, now);
        if (entry) {
            activeCooldowns[route.provider] = entry;
        }
    }
    return {
        schema: "autodev-control-routing-v1",
        runtime: ROUTING_POLICY.runtimeState(),
        routes: ROUTES.map((r) => ({
            provider: r.provider,
            baseUrl: r.baseUrl
        })),
        cooldowns: activeCooldowns,
        concurrency: getDefaultConcurrencyManager().concurrencyStatus(now),
        allocation: allocationVerdicts(now)
    } satisfies ControlApiRoutingResponse;
}

async function persistRoutingPolicy(): Promise<void> {
    const persisted = await getDefaultPersistenceManager().persistNow();
    if (!persisted) throw new Error("Routing policy persistence failed.");
}

/**
Reconciliation fields an enablement result can carry back into the audit
envelope, so the operation history records the same generations the
response reports.
*/
interface EnablementReconciliation {
    /**
  The generation the operator asked for, or `null` when it is unknown.
  
  `null` is not the same as a missing generation: a write whose desired
  state cannot be stated -- a reset to a config file nobody could read --
  has a desired state, and it is that nobody knows what it is.
  */
    readonly desiredGeneration: string | null;
    readonly observedGeneration: string | null;
    readonly restartRequired: boolean;
}

/**
Spread helper so a `null` reconciliation contributes no audit fields.
*/
function auditReconciliationFields(reconciliation: EnablementReconciliation | null): Partial<{
    desiredGeneration: string | null;
    observedGeneration: string | null;
    restartRequired: boolean;
}> {
    return reconciliation === null ? {} : reconciliation;
}

/**
The generation of a session concurrency limit.

The limit is a number or "unlimited", and both are facts about the
deployment rather than about a read: `null` is how this Runtime says
"unlimited", and the status CLI prints it the same way. The generation
carries both, so a change from `limit:8` to `limit:unlimited` is a change
of generation rather than a change of type.
*/
function concurrencyLimitGeneration(limit: number | null): string {
    return limit === null ? "limit:unlimited" : `limit:${String(limit)}`;
}

/**
The generation a concurrency write asked for.

A write names its own limit, or asks for the config file's limit on a
reset. A config file nobody could read declares no known limit, so a reset
then has no generation to ask for -- and the write says so rather than
claiming the limit in force is the one that was configured.
*/
function concurrencyDesiredGeneration(nextLimit: number | null | undefined, configuredLimit: number | null | undefined): string | null {
    if (nextLimit === undefined) {
        if (configuredLimit === undefined) return null;
        return concurrencyLimitGeneration(configuredLimit);
    }
    return concurrencyLimitGeneration(nextLimit);
}

/**
Read the reconciliation evidence out of a mutation response body. Returns
`null` for a mutation that publishes no reconciliation, which leaves the audit
generations null rather than inventing them. Every enablement mutation
(provider role and model alike) publishes it.
*/
function reconciliationOf(body: unknown): EnablementReconciliation | null {
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    const reconciliation = (body as Record<string, unknown>).reconciliation;
    if (!reconciliation || typeof reconciliation !== "object") return null;
    const status = (reconciliation as { readonly status?: unknown }).status;
    if (!status || typeof status !== "object") return null;
    const { desiredGeneration, observedGeneration } = status as {
        readonly desiredGeneration?: unknown;
        readonly observedGeneration?: unknown;
    };
    if (typeof desiredGeneration !== "string") return null;
    return {
        desiredGeneration,
        observedGeneration: typeof observedGeneration === "string" ? observedGeneration : null,
        restartRequired: false
    };
}

/**
One operator-only `{ "enabled": boolean }` toggle over Runtime routing
policy state. Provider-role and model enablement share this flow so every
toggle validates, persists, rolls back, and audits identically.
*/
type EnablementPatchResult = Omit<ControlApiModelPatchResponse, "actor"> | Omit<ControlApiAgentEnablementPatchResponse, "actor">;

interface EnablementRejection {
    readonly status: number;
    readonly reason: string;
    readonly code: string;
    readonly message: string;
}

interface EnablementMutation {
    readonly action: string;
    readonly resource: string;
    readonly subject: string;
    readonly rejection: () => EnablementRejection | null;
    readonly current: () => boolean;
    readonly currentRevision?: () => string | null;
    /**
  The wire contract this resource's enablement body must satisfy. A resource
  whose enablement is a compare-and-swap names the revision it was decided on;
  one that is not carries the flag alone.
  */
    readonly parseRequest: (body: Record<string, unknown>) => {
        readonly enabled: boolean;
        readonly expectedRevision?: string | undefined;
    } | null;
    readonly revisionConflictCode?: string;
    /**
  Run inside the shared router-state queue, because this enablement persists
  the Runtime's shared router state.
  */
    readonly serializesRouterState?: boolean;
    readonly apply: (isEnabled: boolean) => (() => void) | void;
    /**
  The body minus `actor`, which `patchEnablement` stamps from the verified
  caller. Modelled as an explicit response union rather than a bare record so
  each resource mutation still satisfies its own wire contract.
  */
    readonly result: (isEnabled: boolean, isPrevious: boolean) => EnablementPatchResult;
}

async function patchEnablement(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    mutation: EnablementMutation
): Promise<void> {
    const audit = (
        outcome: "ok" | "denied" | "error",
        changes: Record<string, unknown> | null,
        reason?: string,
        reconciliation: EnablementReconciliation | null = null
    ): void =>
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: mutation.action,
            resource: mutation.resource,
            outcome,
            changes,
            ...(reason && { reason }),
            ...auditReconciliationFields(reconciliation)
        });

    if (actor.role !== "operator") {
        audit("denied", null, "viewer_cannot_mutate");
        sendControlError(response, 403, "autodev_control_api_viewer_forbidden", `Operator access is required to change ${mutation.subject} state.`);
        return;
    }

    const parsedBody = await readControlApiJsonObject(request);
    if (!parsedBody.ok) {
        audit("error", null, "invalid_body");
        sendControlError(response, parsedBody.status, parsedBody.code, parsedBody.message);
        return;
    }
    const body = parsedBody.body;
    const isRevisionAware = mutation.currentRevision !== undefined;
    const enablement = mutation.parseRequest(body);
    if (enablement === null) {
        audit("error", null, "invalid_body");
        sendControlError(
            response,
            400,
            "autodev_control_api_bad_body",
            isRevisionAware
                ? `${mutation.subject.charAt(0).toUpperCase()}${mutation.subject.slice(1)} body must contain only boolean enabled and a valid expectedRevision.`
                : `${mutation.subject.charAt(0).toUpperCase()}${mutation.subject.slice(1)} body must contain a boolean enabled field.`
        );
        return;
    }
    const enabled = enablement.enabled;

    const applyMutation = async (): Promise<void> => {
        const rejection = mutation.rejection();
        if (rejection) {
            audit("error", { enabled }, rejection.reason);
            sendControlError(response, rejection.status, rejection.code, rejection.message);
            return;
        }

        if (mutation.currentRevision) {
            const currentRevision = mutation.currentRevision();
            if (currentRevision === null || enablement.expectedRevision !== currentRevision) {
                audit("error", { enabled }, "revision_conflict");
                sendControlError(
                    response,
                    409,
                    mutation.revisionConflictCode ?? "autodev_control_api_revision_conflict",
                    `${mutation.subject.charAt(0).toUpperCase()}${mutation.subject.slice(1)} state changed after it was read; reload and retry.`
                );
                return;
            }
        }

        const previous = mutation.current();
        let result: EnablementPatchResult;
        let reconciliation: EnablementReconciliation | null;
        let undo: (() => void) | void = undefined;
        try {
            undo = mutation.apply(enabled);
            result = mutation.result(enabled, previous);
            reconciliation = reconciliationOf(result);
            await persistRoutingPolicy();
        } catch {
            try {
                if (undo) undo();
                else mutation.apply(previous);
            } catch {
                // Preserve the original failure; the audit record below captures it.
            }
            audit("error", { enabled, previous }, "persistence_failed");
            sendControlError(
                response,
                500,
                "autodev_control_api_persistence_failed",
                `${mutation.subject.charAt(0).toUpperCase()}${mutation.subject.slice(1)} change could not be persisted.`
            );
            return;
        }

        // The response and audit evidence are derived before persistence commits.
        // If deriving either throws, the same catch path restores the policy.
        audit("ok", { enabled, previous }, undefined, reconciliation);
        sendJson(
            response,
            200,
            { ...result, actor: actor.actor },
            {
                "cache-control": "no-store",
                vary: CONTROL_VARY_HEADER
            }
        );
    };

    if (mutation.serializesRouterState === true) await serializeRouterStateMutation(applyMutation);
    else await applyMutation();
}

async function patchProviderRole(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    providerInput: string,
    role: ProviderRole
): Promise<void> {
    const provider = providerInput.toLowerCase();
    const resource = `${CONTROL_API_PATHS.providers}/${providerInput}/roles/${role}`;
    const audit = (
        outcome: "ok" | "denied" | "error",
        changes: Record<string, unknown> | null,
        reason?: string,
        reconciliation: EnablementReconciliation | null = null
    ): void =>
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "patch_provider_role",
            resource,
            outcome,
            changes,
            ...(reason && { reason }),
            ...auditReconciliationFields(reconciliation)
        });

    if (actor.role !== "operator") {
        audit("denied", null, "viewer_cannot_mutate");
        sendControlError(response, 403, "autodev_control_api_viewer_forbidden", "Operator access is required to change provider role state.");
        return;
    }

    const known = Object.hasOwn(ROUTING_POLICY.config.providers ?? {}, provider) || ROUTES.some((route) => route.provider === provider);

    const parsed = await readControlApiJsonObject(request);
    if (!parsed.ok) {
        audit("error", null, "invalid_body");
        sendControlError(response, parsed.status, parsed.code, parsed.message);
        return;
    }
    const body = parsed.body;
    const priority = body.priority;
    const model = body.model ?? null;
    const rawEffort = body.reasoningEffort;
    const reasoningEffort = EMPTY_REASONING_EFFORTS.has(rawEffort) ? null : typeof rawEffort === "string" ? rawEffort.trim() : rawEffort;

    const reasoningCatalog = providerReasoningLevels(provider);
    const assignedModel = typeof model === "string" ? model : null;
    const modelInfo = assignedModel ? catalogReasoning(reasoningCatalog, provider, assignedModel) : undefined;
    const supportedReasoningLevels = modelInfo?.supportedLevels ?? [];

    const isPriorityIsValid = isProviderRolePriority(priority);
    // Model routeability depends on mutable assignments and discovery state. It
    // is checked inside the serialized mutation turn below, not against a value
    // that may be cleared or disabled while this request waits in the queue.
    const isModelTypeIsValid = model === null || typeof model === "string";
    // The effort is checked against the levels the assigned model's catalog entry
    // declares. A model no catalog declares has *unobserved* levels: the Runtime
    // cannot show that such a model refuses the effort, only that no catalog
    // states which efforts it supports, so the operator's value is kept and the
    // levels are reported as unobserved. Refusing the write there would make
    // every model a provider offers but no catalog declares unassignable, which
    // is what left the Claude provider's orchestrator role without a model.
    const reasoningEffortIsValid =
        reasoningEffort === null ||
        (typeof reasoningEffort === "string" && model !== null && (modelInfo === undefined || supportedReasoningLevels.includes(reasoningEffort)));

    if (
        !isPriorityIsValid ||
        !isModelTypeIsValid ||
        !reasoningEffortIsValid ||
        Object.keys(body).some((key) => !["priority", "model", "reasoningEffort"].includes(key))
    ) {
        audit("error", null, "invalid_body");
        sendControlError(
            response,
            400,
            "autodev_control_api_bad_body",
            'Provider role body must carry a priority of 1, 2, 3, "auto" or "disabled", an optional reasoningEffort that the assigned model supports, and a model that is null, unchanged from the current assignment, or routeable with a current provider listing or documented declaration.'
        );
        return;
    }
    if (!known) {
        audit(
            "error",
            {
                priority,
                model,
                ...(body.reasoningEffort !== undefined && { reasoningEffort })
            },
            "unknown_provider"
        );
        sendControlError(response, 404, UNKNOWN_PROVIDER_ERROR, UNKNOWN_PROVIDER_MESSAGE);
        return;
    }

    const isAgyFixed = isAntigravityProvider(provider) && Boolean(modelEffort(assignedModel ?? ""));
    const effectiveReasoningEffort = isAgyFixed ? modelEffort(assignedModel ?? "") : (reasoningEffort ?? modelInfo?.defaultLevel ?? null);
    const isReasoningEffortInForce = !isAgyFixed || reasoningEffort === null || reasoningEffort === effectiveReasoningEffort;

    await serializeRouterStateMutation(async () => {
        // State-dependent checks belong inside the same serialized turn as the
        // write. Otherwise a role request accepted as "unchanged" can wait behind
        // Reset to defaults, then reintroduce a model that is no longer configured
        // or currently observed after the reset clears its prior assignment.
        if (ROUTING_POLICY.isProviderDisabled(provider)) {
            audit(
                "denied",
                {
                    priority,
                    model,
                    ...(body.reasoningEffort !== undefined && { reasoningEffort })
                },
                "provider_disabled"
            );
            sendControlError(
                response,
                409,
                "autodev_control_api_provider_disabled",
                "This provider is disabled. Enable it before changing its roles."
            );
            return;
        }

        // A provider with no delegation path cannot serve the orchestrator tier,
        // whatever the operator switches on: an orchestrator creates child agents,
        // and the router refuses that traffic to a provider that cannot. Accepting
        // the assignment would persist a setting no request would ever route to,
        // and the Console would report it as the orchestrator's provider.
        const capabilityReason = ROUTING_POLICY.providerRoleCapabilityExplanation(provider, role);
        if (capabilityReason !== null && priority !== "disabled") {
            audit(
                "denied",
                {
                    priority,
                    model,
                    ...(body.reasoningEffort !== undefined && { reasoningEffort })
                },
                "provider_cannot_delegate"
            );
            sendControlError(
                response,
                409,
                "autodev_control_api_provider_cannot_delegate",
                `${capabilityReason} Enable a provider with a delegation path for the ${role} role instead.`
            );
            return;
        }

        const previous = ROUTING_POLICY.assignmentFor(provider, role) ?? null;
        const isModelIsValid = model === null || (typeof model === "string" && isProviderModelChoice(provider, model, previous?.model ?? null));
        if (!isModelIsValid) {
            audit("error", null, "invalid_body");
            sendControlError(
                response,
                400,
                "autodev_control_api_bad_body",
                'Provider role body must carry a priority of 1, 2, 3, "auto" or "disabled", an optional reasoningEffort that the assigned model supports, and a model that is null, unchanged from the current assignment, or routeable with a current provider listing or documented declaration.'
            );
            return;
        }

        const next: ProviderRoleAssignment = {
            priority,
            model,
            reasoningEffort
        };
        // An unobserved assignment is reported as null on the wire: JSON carries no
        // undefined, and "there was no assignment" must not be reported as an empty
        // object, which would read as a role whose model was cleared.
        const auditChanges: Record<string, unknown> = {
            priority,
            model,
            ...(body.reasoningEffort !== undefined && { reasoningEffort })
        };
        try {
            if (priority === "auto" && model === null && reasoningEffort === null) {
                ROUTING_POLICY.clearProviderAssignment(provider, role);
            } else {
                ROUTING_POLICY.setProviderAssignment(provider, role, next);
            }
            await persistRoutingPolicy();
        } catch {
            try {
                // Restoring the prior state means clearing the assignment when there was
                // none, not only writing back the one this change replaced. A rejected
                // change must never keep steering routing just because it had nothing to
                // overwrite.
                if (previous) ROUTING_POLICY.setProviderAssignment(provider, role, previous);
                else ROUTING_POLICY.clearProviderAssignment(provider, role);
            } catch {
                // Preserve the original failure; the audit record captures it.
            }
            audit("error", { ...auditChanges, previous }, "persistence_failed");
            sendControlError(response, 500, "autodev_control_api_persistence_failed", "Provider role change could not be persisted.");
            return;
        }

        const observed = ROUTING_POLICY.assignmentFor(provider, role) ?? null;
        const desiredGeneration = `${role}:${priority}/${model ?? "none"}`;
        const observedGeneration =
            (observed?.priority ?? "auto") === priority &&
            (observed?.model ?? null) === model &&
            (observed?.reasoningEffort ?? null) === reasoningEffort
                ? desiredGeneration
                : null;
        const appliedAt = new Date().toISOString();
        // The audit record and the response body must carry the same generations the
        // operator sees, so both are derived from these two values rather than
        // computed twice.
        const auditReconciliation: EnablementReconciliation = {
            desiredGeneration,
            observedGeneration,
            restartRequired: false
        };
        const reconciliation = buildReconciliationView({
            evidence: {
                desiredGeneration,
                observedGeneration,
                lastApplyAt: appliedAt,
                lastObservationAt: observedGeneration === null ? null : appliedAt,
                lastError: null
            },
            history: historyForResource(resource),
            hasObservation: observedGeneration !== null
        });
        audit("ok", { ...auditChanges, previous }, undefined, auditReconciliation);
        sendJson(
            response,
            200,
            {
                schema: "autodev-control-provider-role-v3",
                provider,
                role,
                priority,
                model,
                reasoningEffort,
                effectiveReasoningEffort,
                reasoningEffortInForce: isReasoningEffortInForce,
                supportedReasoningLevels,
                previous,
                actor: actor.actor,
                reconciliation
            } satisfies ControlApiProviderRolePatchResponse,
            { "cache-control": "no-store", vary: CONTROL_VARY_HEADER }
        );
    });
}
/**
Whether an operator may choose `model` for a provider: the model it already
has, or a routeable model with a current listing or declaration. Provider-role
and agent-role assignments both choose a model this way.
*/
function isProviderModelChoice(provider: string, model: string, current: string | null): boolean {
    return model === current || (ROUTING_POLICY.isModelAvailableForProvider(provider, model) && hasSelectableProviderModel(provider, model));
}

/**
`PATCH /control/providers/:provider/agents/:role` -- set (`{model}`) or
clear (`{model: null}`) one agent role's model preference on a provider.
*/
async function patchProviderAgentModel(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    providerInput: string,
    role: string
): Promise<void> {
    const provider = providerInput.toLowerCase();
    const resource = `${CONTROL_API_PATHS.providers}/${providerInput}/agents/${role}`;
    const audit = (
        outcome: "ok" | "denied" | "error",
        changes: Record<string, unknown> | null,
        reason?: string,
        reconciliation: EnablementReconciliation | null = null
    ): void =>
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "patch_provider_agent_model",
            resource,
            outcome,
            changes,
            ...(reason && { reason }),
            ...auditReconciliationFields(reconciliation)
        });

    if (actor.role !== "operator") {
        audit("denied", null, "viewer_cannot_mutate");
        sendControlError(response, 403, "autodev_control_api_viewer_forbidden", "Operator access is required to change agent models.");
        return;
    }
    if (!isProviderIsKnown(provider)) {
        audit("error", null, "unknown_provider");
        sendControlError(response, 404, UNKNOWN_PROVIDER_ERROR, UNKNOWN_PROVIDER_MESSAGE);
        return;
    }
    if (role === "orchestrator" || !hasRoleContract(role)) {
        audit("error", null, "unknown_role");
        sendControlError(response, 404, "autodev_control_api_unknown_agent_role", "Unknown agent role.");
        return;
    }
    if (ROUTING_POLICY.isProviderDisabled(provider)) {
        audit("error", null, "provider_disabled");
        sendControlError(response, 409, "autodev_control_api_provider_disabled", "Enable the provider before changing its agent models.");
        return;
    }

    const parsed = await readControlApiJsonObject(request);
    if (!parsed.ok) {
        audit("error", null, "invalid_body");
        sendControlError(response, parsed.status, parsed.code, parsed.message);
        return;
    }
    const { body } = parsed;
    const model = body.model;
    await serializeRouterStateMutation(async () => {
        const previous = ROUTING_POLICY.agentModelFor(provider, role) ?? null;
        if (Object.keys(body).length !== 1 || (model !== null && (typeof model !== "string" || !isProviderModelChoice(provider, model, previous)))) {
            audit("error", null, "invalid_body");
            sendControlError(
                response,
                400,
                "autodev_control_api_bad_body",
                "Agent model body must carry only a model that is null (use the tier's model), unchanged, or routeable with a current provider listing or documented declaration."
            );
            return;
        }
        try {
            ROUTING_POLICY.setAgentModel(provider, role, model);
            await persistRoutingPolicy();
        } catch {
            try {
                ROUTING_POLICY.setAgentModel(provider, role, previous);
            } catch {
                // Preserve the original failure; the audit record captures it.
            }
            audit("error", { model, previous }, "persistence_failed");
            sendControlError(response, 500, "autodev_control_api_persistence_failed", "Agent model change could not be persisted.");
            return;
        }

        const applied = ROUTING_POLICY.agentModelFor(provider, role) ?? null;
        const reconciliation = providerMutationReconciliation(resource, `${role}=${model ?? "tier"}`, applied === model);
        audit("ok", { model, previous }, undefined, reconciliation.audit);
        sendJson(
            response,
            200,
            {
                schema: "autodev-control-provider-agent-model-v1",
                provider,
                role,
                model: applied,
                previous,
                actor: actor.actor,
                reconciliation: reconciliation.view
            } satisfies ControlApiProviderAgentModelPatchResponse,
            { "cache-control": "no-store", vary: CONTROL_VARY_HEADER }
        );
    });
}

/**
Whether the runtime currently serves this provider at all. Used by both
provider-wide mutations to decide whether an applied change really landed.
*/
function isProviderIsKnown(provider: string): boolean {
    return Object.hasOwn(ROUTING_POLICY.config.providers ?? {}, provider) || ROUTES.some((route) => route.provider === provider);
}

/**
Build the reconciliation block and audit/response envelope shared by the
provider-wide mutations. The audit record and the response body are derived
from the same two generations so they cannot drift apart.
*/
function providerMutationReconciliation(
    resource: string,
    desiredGeneration: string,
    isObserved: boolean
): {
    audit: EnablementReconciliation;
    view: ReturnType<typeof buildReconciliationView>;
} {
    const evidence = {
        desiredGeneration,
        observedGeneration: isObserved ? desiredGeneration : null,
        lastApplyAt: new Date().toISOString(),
        lastObservationAt: isObserved ? new Date().toISOString() : null,
        lastError: null
    };
    return {
        audit: {
            desiredGeneration,
            observedGeneration: evidence.observedGeneration,
            restartRequired: false
        },
        view: buildReconciliationView({
            evidence,
            history: historyForResource(resource),
            hasObservation: isObserved
        })
    };
}

/**
`POST /control/providers/reset` -- the Providers page header's
confirmation-bound "Reset to defaults" operation.

Clears only provider Runtime overrides -- role assignments, provider
disables, model disables, and provider agent limits -- returning routing to
unset operator preferences and neutral automatic allocation without editing
the static `config/providers.jsonc` registry. Agent enablement,
provider discovery snapshots, cooldown/health state, and concurrency
limits are untouched: none of them are provider routing overrides.

Runs inside `serializeRouterStateMutation`'s queue alongside
every other mutation that persists the shared router state, so the
snapshot taken for rollback and the reset itself can never interleave with
a concurrent provider/model/agent/concurrency mutation. The body must be
exactly `{ confirm: true }`: there is no implicit or partial reset.
*/
function isProvidersResetRequest(value: Record<string, unknown>): value is Record<string, unknown> & ControlApiProvidersResetRequest {
    const keys = Object.keys(value);
    return keys.length === 1 && keys[0] === "confirm" && value.confirm === true;
}

async function resetProviders(request: IncomingMessage, response: ServerResponse, actor: ControlApiActor): Promise<void> {
    const resource = CONTROL_API_PATHS.providersReset;
    const audit = (
        outcome: "ok" | "denied" | "error",
        changes: Record<string, unknown> | null,
        reason?: string,
        reconciliation: EnablementReconciliation | null = null
    ): void =>
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "reset_providers",
            resource,
            outcome,
            changes,
            ...(reason && { reason }),
            ...auditReconciliationFields(reconciliation)
        });

    if (actor.role !== "operator") {
        audit("denied", null, "viewer_cannot_mutate");
        sendControlError(response, 403, "autodev_control_api_viewer_forbidden", "Operator access is required to reset providers to defaults.");
        return;
    }

    const parsed = await readControlApiJsonObject(request);
    if (!parsed.ok) {
        audit("error", null, "invalid_body");
        sendControlError(response, parsed.status, parsed.code, parsed.message);
        return;
    }
    const body = parsed.body;
    if (!isProvidersResetRequest(body)) {
        audit("error", null, "invalid_body");
        sendControlError(response, 400, "autodev_control_api_bad_body", "Provider reset requires a body of exactly { confirm: true }.");
        return;
    }

    await serializeRouterStateMutation(async () => {
        const snapshot = ROUTING_POLICY.runtimeState();
        const cleared = ROUTING_POLICY.resetProviderOverrides();
        try {
            await persistRoutingPolicy();
        } catch {
            // The snapshot was taken, and the reset applied, inside this same
            // serialized turn, so no other mutation could have run in between: the
            // restore below cannot erase a concurrent change.
            ROUTING_POLICY.restoreRuntimeState(snapshot);
            audit("error", { cleared }, "persistence_failed");
            sendControlError(response, 500, "autodev_control_api_persistence_failed", "Provider reset could not be persisted.");
            return;
        }

        const reconciliation = providerMutationReconciliation(resource, `cleared=${JSON.stringify(cleared)}`, true);
        audit("ok", { cleared }, undefined, reconciliation.audit);
        sendJson(
            response,
            200,
            {
                schema: "autodev-control-providers-reset-v1",
                actor: actor.actor,
                cleared,
                reconciliation: reconciliation.view
            } satisfies ControlApiProvidersResetResponse,
            { "cache-control": "no-store", vary: CONTROL_VARY_HEADER }
        );
    });
}

/**
`PATCH /control/providers/:provider` -- enable or disable a provider globally.

Disabling preserves every role assignment and agent limit, so re-enabling
restores the configuration the operator had rather than requiring it to be
re-entered. `disabled` is the only accepted key.
*/
/**
Re-check one provider now: its live probe and model listing.

Operator-only and audited like every other provider write, because it can
change routing state -- a passing probe clears a probe-failure cooldown, a
failing one starts one. It takes no body.
*/
async function postProviderCheck(response: ServerResponse, actor: ControlApiActor, providerInput: string): Promise<void> {
    const provider = providerInput.toLowerCase();
    const resource = `${CONTROL_API_PATHS.providers}/${providerInput}/check`;
    const audit = (outcome: "ok" | "denied" | "error", changes: Record<string, unknown> | null, reason?: string): void =>
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "check_provider",
            resource,
            outcome,
            changes,
            ...(reason && { reason })
        });
    if (actor.role !== "operator") {
        audit("denied", null, "viewer_cannot_mutate");
        sendControlError(response, 403, "autodev_control_api_viewer_forbidden", "Operator access is required to check a provider.");
        return;
    }
    if (!isProviderIsKnown(provider)) {
        audit("error", null, "unknown_provider");
        sendControlError(response, 404, UNKNOWN_PROVIDER_ERROR, UNKNOWN_PROVIDER_MESSAGE);
        return;
    }
    const source = controlApiSources.providerCheckSource;
    if (source === null) {
        audit("error", null, "check_unavailable");
        sendControlError(response, 503, "autodev_control_api_provider_check_unavailable", "No router is running to check this provider with.");
        return;
    }
    try {
        const result = await source(provider);
        audit("ok", {
            ok: result.check.ok,
            failureClass: result.check.failureClass
        });
        sendJson(response, 200, result);
    } catch {
        audit("error", null, "check_failed");
        sendControlError(response, 500, "autodev_control_api_provider_check_failed", "The provider check could not be run.");
    }
}

async function patchProviderEnabled(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    providerInput: string
): Promise<void> {
    const provider = providerInput.toLowerCase();
    const resource = `${CONTROL_API_PATHS.providers}/${providerInput}`;
    const audit = (
        outcome: "ok" | "denied" | "error",
        changes: Record<string, unknown> | null,
        reason?: string,
        reconciliation: EnablementReconciliation | null = null
    ): void =>
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "patch_provider_enabled",
            resource,
            outcome,
            changes,
            ...(reason && { reason }),
            ...auditReconciliationFields(reconciliation)
        });

    if (actor.role !== "operator") {
        audit("denied", null, "viewer_cannot_mutate");
        sendControlError(response, 403, "autodev_control_api_viewer_forbidden", "Operator access is required to enable or disable a provider.");
        return;
    }
    if (!isProviderIsKnown(provider)) {
        audit("error", null, "unknown_provider");
        sendControlError(response, 404, UNKNOWN_PROVIDER_ERROR, UNKNOWN_PROVIDER_MESSAGE);
        return;
    }

    const parsed = await readControlApiJsonObject(request);
    if (!parsed.ok) {
        audit("error", null, "invalid_body");
        sendControlError(response, parsed.status, parsed.code, parsed.message);
        return;
    }
    const body = parsed.body;
    if (Object.keys(body).length !== 1 || typeof body.disabled !== "boolean") {
        audit("error", null, "invalid_body");
        sendControlError(response, 400, "autodev_control_api_bad_body", "Provider enablement body must contain only a boolean disabled field.");
        return;
    }
    const disabled = body.disabled;

    await serializeRouterStateMutation(async () => {
        const previous = ROUTING_POLICY.isProviderDisabled(provider);
        try {
            ROUTING_POLICY.setProviderEnabled(provider, !disabled);
            await persistRoutingPolicy();
        } catch {
            try {
                ROUTING_POLICY.setProviderEnabled(provider, !previous);
            } catch {
                // Preserve the original failure; the audit record captures it.
            }
            audit("error", { disabled, previous }, "persistence_failed");
            sendControlError(response, 500, "autodev_control_api_persistence_failed", "Provider enablement change could not be persisted.");
            return;
        }

        const isObserved = ROUTING_POLICY.isProviderDisabled(provider) === disabled;
        const reconciliation = providerMutationReconciliation(resource, `disabled=${disabled ? "true" : "false"}`, isObserved);
        audit("ok", { disabled, previous }, undefined, reconciliation.audit);
        sendJson(
            response,
            200,
            {
                schema: "autodev-control-provider-enabled-v1",
                provider,
                disabled,
                previous,
                actor: actor.actor,
                reconciliation: reconciliation.view
            } satisfies ControlApiProviderEnabledPatchResponse,
            { "cache-control": "no-store", vary: CONTROL_VARY_HEADER }
        );
    });
}

/**
`PATCH /control/providers/:provider/limits` -- the provider-wide concurrent
agent limits. `null` means Unlimited. Values are normalised rather than
trusted: a non-integer, negative or non-finite number becomes Unlimited, so
an unrecognised value can never become an active limit.
*/
async function patchProviderLimits(request: IncomingMessage, response: ServerResponse, actor: ControlApiActor, providerInput: string): Promise<void> {
    const provider = providerInput.toLowerCase();
    const resource = `${CONTROL_API_PATHS.providers}/${providerInput}/limits`;
    const audit = (
        outcome: "ok" | "denied" | "error",
        changes: Record<string, unknown> | null,
        reason?: string,
        reconciliation: EnablementReconciliation | null = null
    ): void =>
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "patch_provider_limits",
            resource,
            outcome,
            changes,
            ...(reason && { reason }),
            ...auditReconciliationFields(reconciliation)
        });

    if (actor.role !== "operator") {
        audit("denied", null, "viewer_cannot_mutate");
        sendControlError(response, 403, "autodev_control_api_viewer_forbidden", "Operator access is required to change provider agent limits.");
        return;
    }
    if (!isProviderIsKnown(provider)) {
        audit("error", null, "unknown_provider");
        sendControlError(response, 404, UNKNOWN_PROVIDER_ERROR, UNKNOWN_PROVIDER_MESSAGE);
        return;
    }

    const parsed = await readControlApiJsonObject(request);
    if (!parsed.ok) {
        audit("error", null, "invalid_body");
        sendControlError(response, parsed.status, parsed.code, parsed.message);
        return;
    }
    const body = parsed.body;
    const keys = Object.keys(body).sort(compareStrings);
    if (
        keys.length !== 2 ||
        keys[0] !== "acrossSessions" ||
        keys[1] !== "perSession" ||
        !isAgentLimitBody(body.perSession) ||
        !isAgentLimitBody(body.acrossSessions)
    ) {
        audit("error", null, "invalid_body");
        sendControlError(
            response,
            400,
            "autodev_control_api_bad_body",
            "Provider limits body must carry perSession and acrossSessions, each either null for Unlimited or an integer of at least 1."
        );
        return;
    }

    await serializeRouterStateMutation(async () => {
        const previous = ROUTING_POLICY.limitsFor(provider) ?? null;
        const next = {
            perSession: body.perSession as number | null,
            acrossSessions: body.acrossSessions as number | null
        };
        try {
            ROUTING_POLICY.setProviderLimits(provider, next);
            await persistRoutingPolicy();
        } catch {
            try {
                if (previous) ROUTING_POLICY.setProviderLimits(provider, previous);
                else ROUTING_POLICY.clearProviderLimits(provider);
            } catch {
                // Preserve the original failure; the audit record captures it.
            }
            audit("error", { ...next, previous }, "persistence_failed");
            sendControlError(response, 500, "autodev_control_api_persistence_failed", "Provider agent limits change could not be persisted.");
            return;
        }

        const applied = ROUTING_POLICY.limitsFor(provider) ?? null;
        const isObserved = applied?.perSession === next.perSession && applied?.acrossSessions === next.acrossSessions;
        const reconciliation = providerMutationReconciliation(resource, `limits=${JSON.stringify(next)}`, isObserved);
        audit("ok", { ...next, previous }, undefined, reconciliation.audit);
        sendJson(
            response,
            200,
            {
                schema: "autodev-control-provider-limits-v1",
                provider,
                // `applied` alone is `null` once the policy holds no record, which is what
                // clearing every limit produces -- and `null` says "no idea" where the
                // truth is "no limit on either axis". Reporting `next` in that case keeps
                // a cleared provider distinguishable from one whose limits were never
                // read, and it is the state the write just put there.
                agentLimits: applied ?? next,
                previous,
                actor: actor.actor,
                reconciliation: reconciliation.view
            } satisfies ControlApiProviderLimitsPatchResponse,
            { "cache-control": "no-store", vary: CONTROL_VARY_HEADER }
        );
    });
}

/**
`PATCH /control/providers/:provider/host` -- choose the agent CLI a model-API
provider's turns run in, or return it to the protocol's default host with
`null`. Only a registered host that speaks the provider's protocol is
accepted. A session already pinned to the provider keeps the executor it
started on; the choice governs sessions started after it.
*/
async function patchProviderHost(request: IncomingMessage, response: ServerResponse, actor: ControlApiActor, providerInput: string): Promise<void> {
    const provider = providerInput.toLowerCase();
    const resource = `${CONTROL_API_PATHS.providers}/${providerInput}/host`;
    const audit = (
        outcome: "ok" | "denied" | "error",
        changes: Record<string, unknown> | null,
        reason?: string,
        reconciliation: EnablementReconciliation | null = null
    ): void =>
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "patch_provider_host",
            resource,
            outcome,
            changes,
            ...(reason && { reason }),
            ...auditReconciliationFields(reconciliation)
        });

    if (actor.role !== "operator") {
        audit("denied", null, "viewer_cannot_mutate");
        sendControlError(response, 403, "autodev_control_api_viewer_forbidden", "Operator access is required to change a provider's host.");
        return;
    }
    if (!isProviderIsKnown(provider)) {
        audit("error", null, "unknown_provider");
        sendControlError(response, 404, UNKNOWN_PROVIDER_ERROR, UNKNOWN_PROVIDER_MESSAGE);
        return;
    }
    const modelApi = ROUTING_POLICY.modelApiFor(provider);
    if (!modelApi) {
        audit("error", null, "not_model_api_provider");
        sendControlError(
            response,
            409,
            "autodev_control_api_not_model_api_provider",
            "This provider runs in its own agent harness; only a model-API provider has a host."
        );
        return;
    }
    const parsed = await readControlApiJsonObject(request);
    const body = parsed.ok ? controlApiProviderHostPatchRequestSchema.safeParse(parsed.body) : null;
    if (!parsed.ok || !body?.success) {
        audit("error", null, "invalid_body");
        sendControlError(
            response,
            400,
            "autodev_control_api_bad_body",
            "Provider host body must carry host: a registered host id, or null for the default host."
        );
        return;
    }
    const host = body.data.host;
    if (host !== null && modelApiHostsFor(modelApi.api).every((candidate) => candidate.id !== host)) {
        audit("error", { host }, "unknown_host");
        sendControlError(response, 400, "autodev_control_api_unknown_host", `'${host}' is not a registered ${modelApi.api} host.`);
        return;
    }

    await serializeRouterStateMutation(async () => {
        const previous = ROUTING_POLICY.chosenModelApiHost(provider);
        try {
            ROUTING_POLICY.setModelApiHost(provider, host);
            await persistRoutingPolicy();
        } catch {
            try {
                ROUTING_POLICY.setModelApiHost(provider, previous);
            } catch {
                // Preserve the original failure; the audit record captures it.
            }
            audit("error", { host, previous }, "persistence_failed");
            sendControlError(response, 500, "autodev_control_api_persistence_failed", "Provider host change could not be persisted.");
            return;
        }
        const view = modelApiView(provider)!;
        const reconciliation = providerMutationReconciliation(resource, `host=${String(host)}`, view.chosenHost === host);
        audit("ok", { host, previous }, undefined, reconciliation.audit);
        sendJson(
            response,
            200,
            {
                schema: CONTROL_API_PROVIDER_HOST_PATCH_SCHEMA_ID,
                provider,
                modelApi: view,
                previous,
                actor: actor.actor,
                reconciliation: reconciliation.view
            } satisfies ControlApiProviderHostPatchResponse,
            { "cache-control": "no-store", vary: CONTROL_VARY_HEADER }
        );
    });
}

/**
`PATCH /control/runtime/concurrency` -- mutate orchestrator child-concurrency limit.
Supports explicit Unlimited (`null`), integers 0-999, and resetToConfigFile: true.
Revision checked and persisted across restart.
*/
async function patchConcurrencyLimit(request: IncomingMessage, response: ServerResponse, actor: ControlApiActor): Promise<void> {
    const resource = CONTROL_API_PATHS.concurrency;
    const audit = (
        outcome: "ok" | "denied" | "error",
        changes: Record<string, unknown> | null,
        reason?: string,
        reconciliation: EnablementReconciliation | null = null
    ): void =>
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "patch_runtime_concurrency",
            resource,
            outcome,
            changes,
            ...(reason && { reason }),
            ...auditReconciliationFields(reconciliation)
        });

    if (actor.role !== "operator") {
        audit("denied", null, "viewer_cannot_mutate");
        sendControlError(
            response,
            403,
            "autodev_control_api_viewer_forbidden",
            "Operator access is required to change orchestrator concurrency limits."
        );
        return;
    }

    const parsed = await readControlApiJsonObject(request);
    if (!parsed.ok) {
        audit("error", null, "invalid_body");
        sendControlError(response, parsed.status, parsed.code, parsed.message);
        return;
    }
    const body = parsed.body;
    const manager = getDefaultConcurrencyManager();

    const patch = controlApiConcurrencyPatchRequestSchema.safeParse(body);
    if (!patch.success) {
        audit("error", null, "invalid_body");
        sendControlError(
            response,
            400,
            "autodev_control_api_bad_body",
            "Body must specify maxConcurrentThreadsPerSession (null for Unlimited, or an integer between 0 and 999) or resetToConfigFile: true."
        );
        return;
    }
    const { maxConcurrentThreadsPerSession, resetToConfigFile, revision } = patch.data;
    // A reset returns the limit to the configuration file, which the manager
    // spells as the absence of a stored limit.
    const nextLimit = resetToConfigFile === true ? undefined : (maxConcurrentThreadsPerSession ?? null);
    const expectedRevision = revision;

    await serializeRouterStateMutation(async () => {
        const previousLimit = manager.effectivePerSessionLimit();
        const isRemote = manager.hasSharedMutator;
        const mutationResult =
            nextLimit === undefined
                ? await manager.clearStoredLimitShared(expectedRevision)
                : await manager.setMaxConcurrentThreadsPerSessionShared(nextLimit, expectedRevision);

        if (!mutationResult.ok) {
            if ("conflict" in mutationResult && mutationResult.conflict) {
                audit("error", { expectedRevision, currentRevision: mutationResult.currentRevision }, "conflict");
                sendControlError(
                    response,
                    409,
                    "autodev_control_api_conflict",
                    "Concurrency limit configuration was changed by another operator. Reload to see current state."
                );
                return;
            }
            audit("error", { nextLimit, previousLimit }, "persistence_failed");
            sendControlError(response, 500, "autodev_control_api_persistence_failed", "Concurrency limit change could not be persisted.");
            return;
        }

        if (!isRemote) {
            try {
                await persistRoutingPolicy();
            } catch {
                if (previousLimit === undefined) {
                    manager.clearStoredLimit();
                } else {
                    manager.setMaxConcurrentThreadsPerSession(previousLimit);
                }
                audit("error", { nextLimit, previousLimit }, "persistence_failed");
                sendControlError(response, 500, "autodev_control_api_persistence_failed", "Concurrency limit change could not be persisted.");
                return;
            }
        }

        const updatedStatus = manager.concurrencyStatus(Date.now());
        // The limit is enforced by the router's own concurrency manager, in the
        // process that serves this write, so the observation is immediate. It is
        // still stated: "the write was accepted" and "the Runtime is enforcing
        // this limit" are two claims, and only the second one says what the
        // operator will actually get. A reset asks for the config file's limit,
        // so that is the generation the operator asked for -- not "no change".
        const configuredLimit = updatedStatus.maxConcurrentThreadsPerSession;
        const desiredGeneration = concurrencyDesiredGeneration(nextLimit, configuredLimit);
        const observedGeneration = concurrencyLimitGeneration(updatedStatus.effectivePerSessionLimit);
        const appliedAt = new Date().toISOString();
        const auditReconciliation: EnablementReconciliation = {
            desiredGeneration,
            observedGeneration,
            restartRequired: false
        };
        const reconciliation = buildReconciliationView({
            evidence: {
                desiredGeneration,
                observedGeneration,
                lastApplyAt: appliedAt,
                lastObservationAt: observedGeneration === null ? null : appliedAt,
                lastError: null
            },
            history: historyForResource(resource),
            hasObservation: observedGeneration !== null
        });
        audit(
            "ok",
            {
                limit: nextLimit,
                previous: previousLimit,
                revision: updatedStatus.revision
            },
            undefined,
            auditReconciliation
        );
        sendJson(
            response,
            200,
            {
                schema: "autodev-control-concurrency-v2",
                concurrency: updatedStatus,
                reconciliation
            },
            { "cache-control": "no-store", vary: CONTROL_VARY_HEADER }
        );
    });
}

function patchAgentEnablement(request: IncomingMessage, response: ServerResponse, actor: ControlApiActor, inputRole: string): Promise<void> {
    const role = inputRole.trim().toLowerCase();
    const roles = getDefaultExecutionContract().roles ?? {};
    const isContractRoleKnown = Object.hasOwn(roles, role);
    const alias = ROUTING_POLICY.agentModelAlias(role);
    const enabled = ROUTING_POLICY.isAgentEnabled(role);
    const isKnown = isContractRoleKnown && alias !== null && enabled !== null;
    const isUnavailableAlias = isContractRoleKnown && alias === null;
    const resource = `${CONTROL_API_PATHS.agents}/${role}`;

    return patchEnablement(request, response, actor, {
        action: "patch_agent_enablement",
        resource,
        subject: "Agent",
        rejection: () =>
            isKnown
                ? null
                : {
                      status: isUnavailableAlias ? 409 : 404,
                      reason: isUnavailableAlias ? "agent_alias_unavailable" : "unknown_agent",
                      code: isUnavailableAlias ? "autodev_control_api_agent_alias_unavailable" : "autodev_control_api_unknown_agent",
                      message: isUnavailableAlias
                          ? "This Agent has no configured AutoDev routing alias, so Runtime cannot enforce enablement."
                          : "Unknown agent role."
                  },
        current: () => ROUTING_POLICY.isAgentEnabled(role) === true,
        parseRequest: (body) => {
            const parsed = controlApiAgentEnablementPatchRequestSchema.safeParse(body);
            return parsed.success ? parsed.data : null;
        },
        currentRevision: () => {
            const current = agentEnablementView(role);
            return current.kind === "observed" ? current.revision : null;
        },
        revisionConflictCode: "autodev_control_api_agent_enablement_conflict",
        serializesRouterState: true,
        apply: (next) => {
            if (!ROUTING_POLICY.setAgentEnabled(role, next)) throw new Error("Agent has no configured router alias.");
        },
        result: (next, previous) => {
            const current = ROUTING_POLICY.isAgentEnabled(role);
            const currentAlias = ROUTING_POLICY.agentModelAlias(role);
            const generation = ROUTING_POLICY.agentEnablementGeneration(role);
            if (current === null || currentAlias === null || generation === null)
                throw new Error("Agent enablement became unavailable after persistence.");
            const revision = agentEnablementRevision(role, currentAlias, current, generation);
            const desiredGeneration = `enabled=${next ? "true" : "false"}`;
            const observedGeneration = current === next ? desiredGeneration : null;
            const appliedAt = new Date().toISOString();
            return {
                schema: "autodev-control-agent-enablement-v1",
                role,
                enabled: next,
                previous,
                revision,
                reconciliation: buildReconciliationView({
                    evidence: {
                        desiredGeneration,
                        observedGeneration,
                        lastApplyAt: appliedAt,
                        lastObservationAt: observedGeneration === null ? null : appliedAt,
                        lastError: null
                    },
                    history: historyForResource(resource),
                    hasObservation: observedGeneration !== null
                })
            } satisfies Omit<ControlApiAgentEnablementPatchResponse, "actor">;
        }
    });
}

function patchModel(request: IncomingMessage, response: ServerResponse, actor: ControlApiActor, provider: string, model: string): Promise<void> {
    const resource = modelResource(provider, model);
    return patchEnablement(request, response, actor, {
        action: "patch_model",
        resource,
        subject: "model",
        rejection: () => {
            const discovery = providerDiscoveryFor(provider);
            const reported =
                discovery && discovery.status !== "unavailable" ? discovery.models.find((candidate) => candidate.id === model) : undefined;
            const isAvailable = ROUTING_POLICY.isModelAvailableForProvider(provider, model);
            if (isAvailable && isSelectableProviderModelDiscovery(discovery) && reported?.routeability.status === "supported") return null;
            const isRouteableId = ROUTING_POLICY.modelRouteability(provider, model).status === "supported";
            if (isAvailable || reported || (isRouteableId && discovery !== null && !isSelectableProviderModelDiscovery(discovery)))
                return {
                    status: 409,
                    reason: "model_not_currently_routeable",
                    code: "autodev_control_api_model_not_currently_routeable",
                    message: "Model enablement requires a routeable model with a current provider listing or documented declaration."
                };
            return {
                status: 404,
                reason: "unknown_model",
                code: "autodev_control_api_unknown_model",
                message: "Unknown model for this provider."
            };
        },
        current: () => ROUTING_POLICY.isModelEnabled(provider, model),
        parseRequest: (body) => {
            const parsed = controlApiModelEnablementPatchRequestSchema.safeParse(body);
            return parsed.success ? parsed.data : null;
        },
        serializesRouterState: true,
        apply: (enabled) => {
            const undo = ROUTING_POLICY.setModelEnabled(provider, model, enabled);
            if (!undo) throw new Error("Provider model is unavailable.");
            return undo;
        },
        result: (enabled, previous) => {
            const observed = ROUTING_POLICY.isModelEnabled(provider, model);
            const desiredGeneration = `enabled=${enabled}`;
            const observedGeneration = observed === enabled ? desiredGeneration : null;
            return {
                schema: CONTROL_API_MODEL_PATCH_SCHEMA_ID,
                provider,
                model,
                enabled,
                previous,
                reconciliation: buildReconciliationView({
                    evidence: {
                        desiredGeneration,
                        observedGeneration,
                        lastApplyAt: new Date().toISOString(),
                        lastObservationAt: observedGeneration === null ? null : new Date().toISOString(),
                        lastError: null
                    },
                    history: auditEnvelopesToHistory(modelAuditEnvelopes(resource)),
                    hasObservation: observed === enabled
                })
            };
        }
    });
}

function isMethodChangesState(method: string): boolean {
    return ["PATCH", "POST", "PUT", "DELETE"].includes(method);
}

function auditRejectedRequest(request: IncomingMessage, method: string, pathname: string, reason: string, actor?: ControlApiActor): void {
    if (!isMethodChangesState(method)) return;
    auditMutation({
        actor: actor?.actor ?? actorClaim(request),
        actorVerified: actor !== undefined,
        role: actor?.role ?? null,
        action: method.toLowerCase(),
        resource: pathname,
        outcome: "denied",
        changes: null,
        reason
    });
}

function authorizeRequest(request: IncomingMessage, response: ServerResponse, method: string, pathname: string): ControlApiActor | null {
    const availability = getControlApiAvailability();
    const authorization = authorizeControlApiRequest(request, availability);
    if (authorization.authorized) return authorization;
    auditRejectedRequest(request, method, pathname, authorization.code);
    sendControlError(response, authorization.status, authorization.code, authorization.message);
    return null;
}

/**
One read-only collection.

The renderer is handed the configured repository root, not just the actor,
because the detail routes already read `options.repositoryRoot` while these
fell back to the default. A caller that pointed the Control API at another
repository therefore got a collection from one root and a detail from
another -- and the test that reads a collection to check a write against that
same root was quietly reading the wrong repository.
*/
type ReadOnlyCollectionRenderer = (
    actor: ControlApiActor,
    repositoryRoot: string | undefined,
    codexHome: string | undefined
) => object | Promise<object>;

const READ_ONLY_COLLECTIONS: ReadonlyMap<string, ReadOnlyCollectionRenderer> = new Map<string, ReadOnlyCollectionRenderer>([
    [
        CONTROL_API_PATHS.contracts,
        () =>
            ({
                schema: CONTROL_API_CONTRACT.schema,
                version: CONTROL_API_CONTRACT.version
            }) satisfies ControlApiContractResponse
    ],
    [CONTROL_API_PATHS.agents, (_actor, root) => agentsView(root)],
    [CONTROL_API_PATHS.providers, () => providersView(Date.now())],
    [CONTROL_API_PATHS.providerModels, () => providerModelsView()],
    [CONTROL_API_PATHS.providerVersions, () => providerVersionsView()],
    [CONTROL_API_PATHS.models, () => modelsView()],
    [CONTROL_API_PATHS.mcps, (_actor, root, codexHome) => mcpsView(root, codexHome)],
    [CONTROL_API_PATHS.mcpRuntime, (_actor, _root, codexHome) => mcpRuntimeView(codexHome ?? defaultCodexHomeForReconciliation())],
    [CONTROL_API_PATHS.mcpApplied, (_actor, root, codexHome) => mcpAppliedView(root, codexHome)],
    [CONTROL_API_PATHS.tools, (_actor, root) => toolsView(root)],
    [CONTROL_API_PATHS.skills, (_actor, root) => skillsView(root)],
    [CONTROL_API_PATHS.hooks, (_actor, root) => hooksView(root)],
    [CONTROL_API_PATHS.hooksApplied, (_actor, root, codexHome) => hooksAppliedView(root, codexHome)],
    [CONTROL_API_PATHS.prompts, (_actor, root) => promptsView(root)],
    [CONTROL_API_PATHS.permissions, (_actor, root, codexHome) => permissionsView(root, codexHome)],
    [CONTROL_API_PATHS.workspaces, (_actor, root) => workspacesView(root)],
    [CONTROL_API_PATHS.routing, () => routingView(Date.now())],
    [CONTROL_API_PATHS.runtime, () => runtimeView(Date.now())],
    [CONTROL_API_PATHS.evaluations, () => evaluationsView()],
    [CONTROL_API_PATHS.qualification, (_actor, _root, codexHome) => qualificationView(codexHome ?? defaultCodexHomeForReconciliation())],
    [CONTROL_API_PATHS.github, (actor, root) => githubWorkflowsView(root, { actorRole: actor.role })]
]);

async function isReadOnlyCollection(
    pathname: string,
    method: string,
    response: ServerResponse,
    actor: ControlApiActor,
    options: ControlApiRequestOptions
): Promise<boolean> {
    const renderCollection = READ_ONLY_COLLECTIONS.get(pathname);
    if (!renderCollection) return false;
    if (method !== "GET") {
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: method.toLowerCase(),
            resource: pathname,
            outcome: "denied",
            changes: null,
            reason: "read_only_resource"
        });
        response.setHeader("allow", "GET");
        sendControlError(response, 405, "autodev_control_api_method_not_allowed", "Control API collections are read-only via GET.");
        return true;
    }
    let body: object;
    try {
        body = await renderCollection(actor, options.repositoryRoot, options.codexHome);
    } catch (error) {
        if (error instanceof EvaluationSourceUnavailableError) {
            sendControlError(response, 503, "autodev_control_evaluations_unavailable", "Evaluation history is unavailable from the telemetry store.");
            return true;
        }
        if (error instanceof QualificationRunUnavailableError) {
            sendControlError(response, 503, "autodev_control_qualification_unavailable", "The recorded qualification run is unreadable.");
            return true;
        }
        throw error;
    }
    sendJson(response, 200, body, {
        "cache-control": "no-store",
        vary: CONTROL_VARY_HEADER
    });
    return true;
}

async function isProviderRoleRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    pathname: string,
    match: RegExpMatchArray
): Promise<boolean> {
    if (method !== "PATCH") {
        auditRejectedRequest(request, method, pathname, AUDIT_REASON_METHOD_NOT_ALLOWED, actor);
        response.setHeader("allow", "PATCH");
        sendControlError(response, 405, "autodev_control_api_method_not_allowed", "Provider role state is mutated via PATCH only.");
        return true;
    }
    await patchProviderRole(request, response, actor, match[1]!, match[2] as ProviderRole);
    return true;
}

async function isModelRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    pathname: string,
    provider: string,
    model: string
): Promise<boolean> {
    if (method !== "PATCH") {
        auditRejectedRequest(request, method, pathname, AUDIT_REASON_METHOD_NOT_ALLOWED, actor);
        response.setHeader("allow", "PATCH");
        sendControlError(response, 405, "autodev_control_api_method_not_allowed", "Model enablement is mutated via PATCH only.");
        return true;
    }
    await patchModel(request, response, actor, provider, model);
    return true;
}

/**
The outcome of reading one detail.

The read owns its own failure. A detail that cannot be produced because its
source was never read is not an unknown resource -- nobody looked -- and only
the read knows which of the two happened and why, so the reason travels with
the answer instead of in a second probe of the same source.
*/
type ReadOnlyDetailResult =
    | {
          readonly status: "found";
          readonly detail: Record<string, unknown>;
      }
    | {
          readonly status: "unknown";
      }
    | {
          readonly status: "unreadable";
          readonly code: string;
          readonly message: string;
      };

interface ReadOnlyDetailRoute {
    readonly action: string;
    readonly unknownReason: string;
    readonly unknownCode: string;
    readonly unknownMessage: string;
    readonly read: (identifier: string) => ReadOnlyDetailResult;
}

function isReadOnlyDetailRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    pathname: string,
    identifier: string,
    route: ReadOnlyDetailRoute
): boolean {
    if (method !== "GET") {
        auditRejectedRequest(request, method, pathname, AUDIT_REASON_METHOD_NOT_ALLOWED, actor);
        response.setHeader("allow", "GET");
        sendControlError(response, 405, "autodev_control_api_method_not_allowed", `${route.action} detail is read-only via GET.`);
        return true;
    }

    const result = route.read(identifier);
    if (result.status === "found") {
        sendJson(response, 200, result.detail, {
            "cache-control": "no-store",
            vary: CONTROL_VARY_HEADER
        });
        return true;
    }
    if (result.status === "unreadable") {
        auditRejectedRequest(request, method, pathname, `${route.unknownReason}_source_not_observed`, actor);
        sendControlError(response, 503, result.code, result.message);
        return true;
    }
    auditRejectedRequest(request, method, pathname, route.unknownReason, actor);
    sendControlError(response, 404, route.unknownCode, route.unknownMessage);
    return true;
}

const AGENT_DETAIL_ROUTE: ReadOnlyDetailRoute = {
    action: "Agent",
    unknownReason: "unknown_agent",
    unknownCode: "autodev_control_api_unknown_agent",
    unknownMessage: "Unknown agent role.",
    read: agentDetailView
};

const PROMPT_DETAIL_ROUTE: ReadOnlyDetailRoute = {
    action: "Prompt",
    unknownReason: "unknown_prompt",
    unknownCode: "autodev_control_api_unknown_prompt",
    unknownMessage: "Unknown prompt.",
    read: promptDetailView
};

/**
The refusal of a canonical MCP declaration write.

A conflict and a refused declaration are different facts: the first says
the declaration moved under the write, the second says the write could not
be expressed. They get different codes, and the reason is the Runtime's.
*/
function sendMcpWriteFailure(response: ServerResponse, actor: ControlApiActor, resource: string, error: unknown): void {
    const isConflict = error instanceof RuleSyncMcpConflictError;
    const isValidation = error instanceof RuleSyncMcpValidationError;
    if (!isConflict && !isValidation) throw error;
    const status = isConflict ? 409 : 400;
    const code = isConflict ? "autodev_control_mcp_revision_conflict" : "autodev_control_mcp_invalid_declaration";
    const message = error instanceof Error ? error.message : "The canonical MCP declaration is invalid.";
    auditMutation({
        actor: actor.actor,
        actorVerified: true,
        role: actor.role,
        action: "update_rule_sync_mcp_declaration",
        resource,
        outcome: "error",
        changes: null,
        reason: isConflict ? "revision_conflict" : "invalid_declaration"
    });
    sendControlError(response, status, code, message);
}

/**
Write one MCP server's launch configuration to the canonical declaration.

The write is a compare-and-swap on the declaration's revision, so a write
decided on an older declaration is refused rather than applied over a newer
one. The projection is applied afterwards and the applied state is read
again, so the response says what the Runtime published rather than what the
write asked for.
*/
async function patchMcpServer(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    name: string,
    repositoryRoot: string,
    codexHome: string
): Promise<void> {
    const resource = `${CONTROL_API_PATHS.mcps}/${name}`;
    if (actor.role !== "operator") {
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "update_rule_sync_mcp_declaration",
            resource,
            outcome: "denied",
            changes: null,
            reason: "operator_required"
        });
        sendControlError(response, 403, "autodev_control_api_forbidden", "Updating the canonical MCP declaration requires an operator.");
        return;
    }
    const parsed = await readControlApiJsonObject(request);
    if (!parsed.ok) {
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "update_rule_sync_mcp_declaration",
            resource,
            outcome: "error",
            changes: null,
            reason: parsed.code
        });
        sendControlError(response, parsed.status, parsed.code, parsed.message);
        return;
    }
    const { body } = parsed;
    const patch = controlApiMcpServerPatchRequestSchema.safeParse(body);
    if (!patch.success) {
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "update_rule_sync_mcp_declaration",
            resource,
            outcome: "error",
            changes: null,
            reason: "invalid_body"
        });
        sendControlError(
            response,
            400,
            "autodev_control_api_invalid_body",
            "MCP declaration updates require exactly the expected revision and a launch configuration."
        );
        return;
    }
    const { expectedRevision, launch } = patch.data;

    let updated;
    try {
        updated = await new RuleSyncRepository(repositoryRoot).updateMcpLaunch({
            name,
            target: MCP_APPLIED_TARGET,
            launch,
            expectedRevision
        });
    } catch (error) {
        sendMcpWriteFailure(response, actor, resource, error);
        return;
    }

    try {
        materializeCurrentMcpConfig({ repositoryRoot, codexHome });
    } catch {
        // The declaration was written, so this is not a failed write: the
        // applied state is older than the declaration, and the response says so.
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "update_rule_sync_mcp_declaration",
            resource,
            outcome: "error",
            changes: { name, revision: updated.revision },
            reason: "projection_apply_failed"
        });
        sendControlError(
            response,
            503,
            "autodev_control_mcp_apply_failed",
            "Canonical declaration was updated, but the MCP projection could not be applied. Reload the MCP server before retrying."
        );
        return;
    }

    const applied = mcpAppliedState(repositoryRoot, codexHome);
    const reconciliation = applied.reconciliation;
    const desiredGeneration = applied.desiredGeneration;
    const observedGeneration = applied.observedGeneration;
    // The gateway serves the backends the declaration names, so a write that
    // changes a backend has to reach the running service. The reconciliation
    // restarts it only when the rendered configuration changed, and leaves the
    // previous service running when the new one cannot be verified.
    const gateway = await reconcileGatewayAfterMcpWrite({ repositoryRoot, codexHome });
    if (gateway.error !== null) {
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "update_rule_sync_mcp_declaration",
            resource,
            outcome: "error",
            changes: { name, revision: updated.revision },
            reason: "gateway_reconcile_failed"
        });
        sendControlError(
            response,
            503,
            "autodev_control_mcp_gateway_reconcile_failed",
            "Canonical declaration was updated, but the shared MCP gateway could not be reconciled. The previous gateway keeps serving; reconcile it from the installer."
        );
        return;
    }
    auditMutation({
        actor: actor.actor,
        actorVerified: true,
        role: actor.role,
        action: "update_rule_sync_mcp_declaration",
        resource,
        outcome: "ok",
        changes: {
            name,
            revision: updated.revision,
            target: MCP_APPLIED_TARGET
        },
        desiredGeneration,
        observedGeneration
    });
    sendJson(
        response,
        200,
        {
            schema: "autodev-control-mcp-server-patch-v2",
            name,
            target: MCP_APPLIED_TARGET,
            revision: updated.revision,
            changed: updated.revision !== expectedRevision,
            launch: publicMcpLaunch({
                name,
                command: updated.launch.command ?? null,
                args: updated.launch.args ?? [],
                cwd: updated.launch.cwd ?? null,
                url: updated.launch.url ?? null,
                bearerTokenEnvVar: updated.launch.bearerTokenEnvVar ?? null,
                httpHeaders: updated.launch.httpHeaders ?? {}
            }),
            reconciliation
        } satisfies ControlApiMcpServerPatchResponse,
        { "cache-control": "no-store", vary: CONTROL_VARY_HEADER }
    );
}

/**
Reconcile the running gateway with the declaration that was just written.

The gateway owns the backends, so a write that changes one has to reach the
running service. A machine with no gateway installed has nothing to
reconcile, and a gateway that cannot be reconciled leaves the previous one
serving: the declaration is newer than the service, and the response says so.
*/
async function reconcileGatewayAfterMcpWrite(options: {
    readonly repositoryRoot: string;
    readonly codexHome: string;
}): Promise<{ readonly error: string | null }> {
    if (!readMcpGatewayState(options.codexHome)) return { error: null };
    try {
        await ensureMcpGateway({
            repositoryRoot: options.repositoryRoot,
            home: process.env.HOME?.trim() || homedir(),
            codexHome: options.codexHome
        });
        return { error: null };
    } catch (error) {
        return { error: error instanceof Error ? error.message : "The shared MCP gateway could not be reconciled." };
    }
}

function promptVersionsPath(pathname: string): { readonly name: string; readonly versionHash?: string } | null {
    const segments = pathname.split("/");
    if (
        (segments.length !== 5 && segments.length !== 6) ||
        segments[1] !== "control" ||
        segments[2] !== "prompts" ||
        !PROMPT_COMMAND_NAME_PATTERN.test(segments[3] ?? "") ||
        segments[4] !== "versions"
    ) {
        return null;
    }
    if (segments.length === 5) return { name: segments[3]! };
    const versionHash = segments[5] ?? "";
    return GIT_REVISION_PATTERN.test(versionHash) ? { name: segments[3]!, versionHash } : null;
}

/**
A whole number, with no sign and no fraction.
*/
const WHOLE_NUMBER_PATTERN = /^\d+$/u;

/**
The page of a command's committed history a request asks for.

The page is a transport-level window onto one ordered history, so a request
that names a page the repository cannot answer is refused rather than
clamped: a clamped page would answer a different question than the one that
was asked, and the caller would not know it.
*/
function promptHistoryPageFromQuery(request: IncomingMessage, pathname: string): RuleSyncCommandHistoryPage | null {
    const url = new URL(request.url ?? pathname, "http://127.0.0.1");
    for (const key of url.searchParams.keys()) {
        if (key !== "offset" && key !== "limit") return null;
    }
    const offset = promptHistoryPageNumber(url.searchParams.get("offset"), 0);
    const limit = promptHistoryPageNumber(url.searchParams.get("limit"), RULE_SYNC_COMMAND_HISTORY_PAGE_SIZE);
    if (offset === null || limit === null || limit < 1 || limit > RULE_SYNC_COMMAND_HISTORY_MAX_PAGE_SIZE) {
        return null;
    }
    return { offset, limit };
}

/**
A whole number from a query parameter, or the default when it is absent.
*/
function promptHistoryPageNumber(raw: string | null, fallback: number): number | null {
    if (raw === null) return fallback;
    if (!WHOLE_NUMBER_PATTERN.test(raw)) return null;
    return Number(raw);
}

function isPromptVersionsRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    pathname: string,
    name: string,
    versionHash: string | undefined,
    options: ControlApiRequestOptions
): boolean {
    let page: RuleSyncCommandHistoryPage = {
        offset: 0,
        limit: RULE_SYNC_COMMAND_HISTORY_PAGE_SIZE
    };
    // The page belongs to the list route: a single revision is addressed by its
    // hash, so there is nothing for a page to say there.
    if (versionHash === undefined && method === "GET") {
        const requested = promptHistoryPageFromQuery(request, pathname);
        if (requested === null) {
            auditRejectedRequest(request, method, pathname, "invalid_history_page", actor);
            sendControlError(
                response,
                400,
                "autodev_control_api_prompt_history_page_invalid",
                `Prompt history page must be a whole offset of zero or more and a limit between 1 and ${RULE_SYNC_COMMAND_HISTORY_MAX_PAGE_SIZE}.`
            );
            return true;
        }
        page = requested;
    }
    const route: ReadOnlyDetailRoute = {
        action: versionHash ? "Prompt version" : "Prompt versions",
        unknownReason: versionHash ? "unknown_prompt_version" : "unknown_prompt",
        unknownCode: versionHash ? "autodev_control_api_unknown_prompt_version" : "autodev_control_api_unknown_prompt",
        unknownMessage: versionHash ? "Unknown committed prompt version." : "Unknown prompt.",
        read: () =>
            versionHash
                ? promptVersionView(name, versionHash, options.repositoryRoot ?? DEFAULT_REPO_ROOT)
                : promptVersionsView(name, page, options.repositoryRoot ?? DEFAULT_REPO_ROOT)
    };
    return isReadOnlyDetailRoute(request, response, actor, method, pathname, name, route);
}

/**
The one answer to a canonical skill source that could not be read.

A skill the catalogue does not hold is a wrong answer, not an empty one:
the caller would render a panel for a skill that does not exist. A catalogue
that was read and found broken is a different claim, and it answers with the
catalogue's own reason.
*/
interface SkillContentError {
    readonly status: number;
    readonly code: string;
    readonly message: string;
    readonly reason: string;
}

function skillContentReadError(error: unknown): SkillContentError | null {
    if (error instanceof RuleSyncSkillConflictError) {
        return {
            status: 404,
            code: "autodev_control_skill_not_found",
            message: error.message,
            reason: "unknown_skill"
        };
    }
    if (error instanceof RuleSyncSkillValidationError) {
        return {
            status: 409,
            code: "autodev_control_skill_source_invalid",
            message: error.message,
            reason: "invalid_source"
        };
    }
    if (error instanceof RuleSyncSkillSourceUnavailableError) {
        return {
            status: 503,
            code: "autodev_control_skill_source_unavailable",
            message: error.message,
            reason: "source_unavailable"
        };
    }
    return null;
}

function readSkillContent(response: ServerResponse, name: string, repository: RuleSyncRepository, repositoryRoot: string, home: string): void {
    try {
        const source = repository.readSkillSource(name);
        sendJson(
            response,
            200,
            {
                schema: "autodev-control-skill-content-v2",
                name: source.name,
                path: source.path,
                content: source.content,
                revision: source.revision,
                reconciliation: skillReconciliationView({
                    name,
                    repositoryRoot,
                    home,
                    desiredRevision: source.revision
                })
            } satisfies ControlApiSkillContentResponse,
            { "cache-control": "no-store", vary: CONTROL_VARY_HEADER }
        );
    } catch (error) {
        const failure = skillContentReadError(error);
        if (failure === null) throw error;
        sendControlError(response, failure.status, failure.code, failure.message);
    }
}

function rejectSkillContentMethod(request: IncomingMessage, response: ServerResponse, actor: ControlApiActor, pathname: string): void {
    auditRejectedRequest(request, request.method ?? "GET", pathname, AUDIT_REASON_METHOD_NOT_ALLOWED, actor);
    response.setHeader("allow", "GET");
    sendControlError(
        response,
        405,
        "autodev_control_api_method_not_allowed",
        "Canonical skill content is read-only; a skill is changed in its repository source and reconciled by the standard workflow."
    );
}

/** Read one canonical RuleSync `SKILL.md`.

The canonical source is repository-owned, so this route reads it and nothing
else: a skill is changed in its repository source and reconciled by the
standard workflow.
*/
function isSkillContentRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    pathname: string,
    name: string,
    options: ControlApiRequestOptions
): boolean {
    const repositoryRoot = options.repositoryRoot ?? DEFAULT_REPO_ROOT;
    const repository = new RuleSyncRepository(repositoryRoot);
    const home = options.home ?? defaultHomeForReconciliation();
    if (method === "GET") {
        readSkillContent(response, name, repository, repositoryRoot, home);
        return true;
    }
    rejectSkillContentMethod(request, response, actor, pathname);
    return true;
}

function isSkillControlApiRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    pathname: string,
    options: ControlApiRequestOptions
): boolean {
    const contentMatch = SKILL_CONTENT_PATH.exec(pathname);
    if (contentMatch) {
        isSkillContentRoute(request, response, actor, method, pathname, contentMatch[1]!, options);
        return true;
    }
    return false;
}

function isPromptDetailRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    pathname: string,
    name: string,
    options: ControlApiRequestOptions
): boolean {
    if (method === "GET") {
        const route: ReadOnlyDetailRoute = {
            ...PROMPT_DETAIL_ROUTE,
            read: (identifier) => promptDetailView(identifier, options.repositoryRoot ?? DEFAULT_REPO_ROOT)
        };
        return isReadOnlyDetailRoute(request, response, actor, method, pathname, name, route);
    }
    auditRejectedRequest(request, method, pathname, AUDIT_REASON_METHOD_NOT_ALLOWED, actor);
    response.setHeader("allow", "GET");
    sendControlError(
        response,
        405,
        "autodev_control_api_method_not_allowed",
        "Prompt details are read-only; a canonical command is changed in its repository source and reconciled by the standard workflow."
    );
    return true;
}

async function isMcpServerRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    pathname: string,
    name: string,
    options: ControlApiRequestOptions
): Promise<boolean> {
    if (method === "PATCH") {
        const home = process.env.HOME?.trim() || homedir();
        const codexHome = options.codexHome?.trim() || process.env.CODEX_HOME?.trim() || path.join(home, ".codex");
        await patchMcpServer(request, response, actor, name, options.repositoryRoot ?? DEFAULT_REPO_ROOT, codexHome);
        return true;
    }

    auditRejectedRequest(request, method, pathname, AUDIT_REASON_METHOD_NOT_ALLOWED, actor);
    response.setHeader("allow", "PATCH");
    sendControlError(
        response,
        405,
        "autodev_control_api_method_not_allowed",
        "MCP servers are read through the MCP catalog, and the canonical declaration is written via PATCH."
    );
    return true;
}

function isWorkspacePlaytestingApprovalRoute(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    actor: ControlApiActor,
    options: ControlApiRequestOptions
): Promise<boolean> {
    return didHandleWorkspacePlaytestingApprovalRequest(request, response, pathname, actor, {
        ...(options.repositoryRoot !== undefined && {
            repositoryRoot: options.repositoryRoot
        }),
        ...(options.workspacePlaytestApprovalRepository !== undefined && {
            repository: options.workspacePlaytestApprovalRepository
        }),
        audit: (event) =>
            auditMutation({
                actor: actor.actor,
                actorVerified: true,
                role: actor.role,
                action: event.action,
                resource: `/control/workspaces/${event.workspaceId}/playtesting-approval`,
                outcome: event.outcome,
                changes: event.changes,
                ...(event.reason && { reason: event.reason })
            })
    });
}

function isWorkspaceVisualPlaytestTargetsRoute(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    actor: ControlApiActor,
    options: ControlApiRequestOptions
): Promise<boolean> {
    return didHandleWorkspaceVisualPlaytestTargetRequest(request, response, pathname, actor, {
        ...(options.repositoryRoot !== undefined && {
            repositoryRoot: options.repositoryRoot
        }),
        ...(options.workspaceVisualPlaytestTargetRepository !== undefined && {
            repository: options.workspaceVisualPlaytestTargetRepository
        }),
        audit: (event) =>
            auditMutation({
                actor: actor.actor,
                actorVerified: true,
                role: actor.role,
                action: event.action,
                resource: `/control/workspaces/${event.workspaceId}/playtesting-visual-targets${event.targetId === null ? "" : `/${event.targetId}`}`,
                outcome: event.outcome,
                changes: event.changes,
                ...(event.reason && { reason: event.reason })
            })
    });
}

function isPlaytestingHumanStudyRoute(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    actor: ControlApiActor,
    options: ControlApiRequestOptions
): Promise<boolean> {
    if (!pathname.startsWith(CONTROL_API_PATHS.playtesting + "/human-studies/")) {
        return Promise.resolve(false);
    }
    const configRepository = new ConfigRepository(options.repositoryRoot);
    return didHandlePlaytestingHumanStudyControlApiRequest(request, response, pathname, actor, {
        repository: options.playtestingHumanStudyRepository ?? new PlaytestRepository(),
        responses: options.restrictedHumanResponseRepository ?? getDefaultRestrictedHumanResponseRepository(),
        workspaceApprovals: options.workspacePlaytestApprovalRepository ?? new WorkspacePlaytestApprovalRepository(),
        readWorkspaceCatalog: () => configRepository.readWorkspaceCatalog(),
        audit: (event) =>
            auditMutation({
                actor: actor.actor,
                actorVerified: true,
                role: actor.role,
                action: event.action,
                resource: `/control/playtesting/human-studies/${event.workspaceId}`,
                outcome: event.outcome,
                changes: event.changes,
                ...(event.reason && { reason: event.reason })
            })
    });
}

function isPlaytestingRunControlRoute(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    actor: ControlApiActor,
    options: ControlApiRequestOptions
): Promise<boolean> {
    if (!isPlaytestingRunControlPath(pathname)) return Promise.resolve(false);
    return didHandlePlaytestingRunControlRequest(request, response, pathname, actor, {
        ...(options.repositoryRoot !== undefined && {
            repositoryRoot: options.repositoryRoot
        }),
        runControl: options.playtestingRunControl ?? getDefaultPlaytestRunControl(),
        ...(options.workspaceVisualPlaytestTargetRepository !== undefined && {
            visualTargetRepository: options.workspaceVisualPlaytestTargetRepository
        }),
        requireSessionHeader: actor.playtestingService === true,
        ...(actor.playtestingService && {
            trustedSessionRole: actor.playtestingServiceRole ?? ""
        }),
        audit: (event) =>
            auditMutation({
                actor: actor.actor,
                actorVerified: true,
                role: actor.role,
                action: event.action,
                resource: `/control/playtesting/runs/${event.workspaceId}`,
                outcome: event.outcome,
                changes: event.changes,
                ...(event.reason && { reason: event.reason })
            })
    });
}

async function isPlaytestingRoute(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    actor: ControlApiActor,
    options: ControlApiRequestOptions
): Promise<boolean> {
    if (!pathname.startsWith(CONTROL_API_PATHS.playtesting + "/")) return false;
    await didHandlePlaytestingControlApiRequest(request, response, pathname, actor, {
        ...(options.repositoryRoot !== undefined && {
            repositoryRoot: options.repositoryRoot
        }),
        ...(options.playtestingRepository !== undefined && {
            repository: options.playtestingRepository
        })
    });
    return true;
}

function authorizePlaytestingRunService(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string
): { readonly kind: "not-matched" } | { readonly kind: "denied" } | { readonly kind: "authorized"; readonly actor: ControlApiActor } {
    const isRunControl =
        pathname === PLAYTESTING_CAPABILITIES_PATH || pathname === PLAYTESTING_RUNS_PATH || pathname.startsWith(PLAYTESTING_RUNS_PATH + "/");
    if (!isRunControl) return PLAYTEST_SERVICE_NOT_MATCHED;

    const authorization = header(request, "authorization");
    if (!authorization) return PLAYTEST_SERVICE_NOT_MATCHED;
    const configuredRole = process.env.AUTODEV_PLAYTEST_CONTROL_API_ROLE?.trim() || "playtester";
    const configuredToken = process.env.AUTODEV_PLAYTEST_CONTROL_API_TOKEN?.trim() || readRuntimeSecret("AUTODEV_PLAYTEST_CONTROL_API_TOKEN") || "";
    if (
        !configuredToken ||
        !["playtester", "validator", "root", "operator"].includes(configuredRole) ||
        !isSecretMatches(authorization, "Bearer " + configuredToken)
    ) {
        return PLAYTEST_SERVICE_NOT_MATCHED;
    }
    const actor = process.env.AUTODEV_PLAYTEST_CONTROL_API_ACTOR?.trim() || "autodev-playtester-runtime";
    if (!ACTOR_ID_PATTERN.test(actor)) {
        sendControlError(
            response,
            503,
            "autodev_control_playtesting_actor_unconfigured",
            "The trusted Playtesting Control API actor is not configured."
        );
        return { kind: "denied" };
    }
    return {
        kind: "authorized",
        actor: {
            actor,
            role: "operator",
            playtestingService: true,
            playtestingServiceRole: configuredRole as NonNullable<ControlApiActor["playtestingServiceRole"]>
        }
    };
}

function actorForControlRequest(request: IncomingMessage, response: ServerResponse, method: string, pathname: string): ControlApiActor | null {
    const scoped = authorizePlaytestingRunService(request, response, pathname);
    if (scoped.kind === "denied") return null;
    if (scoped.kind === "authorized") return scoped.actor;
    return authorizeRequest(request, response, method, pathname);
}

async function isAgentDetailRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    pathname: string,
    role: string,
    options: ControlApiRequestOptions
): Promise<boolean> {
    if (method === "PATCH") {
        await patchAgentEnablement(request, response, actor, role);
        return true;
    }
    if (method === "GET") {
        // The role's prompt is read from the same repository the collection is
        // read from, so a caller pointed at another repository gets one answer
        // about one repository rather than two answers about two.
        const route: ReadOnlyDetailRoute = {
            ...AGENT_DETAIL_ROUTE,
            read: (identifier) => agentDetailView(identifier, options.repositoryRoot ?? DEFAULT_REPO_ROOT)
        };
        return isReadOnlyDetailRoute(request, response, actor, method, pathname, role, route);
    }

    auditRejectedRequest(request, method, pathname, AUDIT_REASON_METHOD_NOT_ALLOWED, actor);
    response.setHeader("allow", ALLOWED_METHODS_READ_AND_PATCH);
    sendControlError(response, 405, "autodev_control_api_method_not_allowed", "Agent details support GET reads and PATCH enablement changes.");
    return true;
}

/**
The one answer to a request that used the wrong verb for a mutation route.

Each mutation-only route repeated the same guard, and the copies had drifted:
two of them only audited the rejection without answering it, so a GET
against the provider limits or the provider enablement route left the caller
with no response at all and no way to learn why. One rejection, so every
mutation-only route audits the attempt, advertises the verb it accepts, and
answers 405.
*/
function rejectUnsupportedMethod(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    pathname: string,
    actor: ControlApiActor,
    allowed: "PATCH" | "POST",
    message: string
): void {
    auditRejectedRequest(request, method, pathname, AUDIT_REASON_METHOD_NOT_ALLOWED, actor);
    response.setHeader("allow", allowed);
    sendControlError(response, 405, "autodev_control_api_method_not_allowed", message);
}

/**
Provider sub-resources an operator changes with PATCH alone, each owned by
one handler that receives the provider id the path names.
*/
const PROVIDER_PATCH_ROUTES: readonly {
    readonly path: RegExp;
    readonly refusal: string;
    readonly patch: (request: IncomingMessage, response: ServerResponse, actor: ControlApiActor, provider: string) => Promise<void>;
}[] = [
    { path: PROVIDER_LIMITS_PATH, refusal: "Provider limits are mutated via PATCH only.", patch: patchProviderLimits },
    { path: PROVIDER_HOST_PATH, refusal: "A model-API provider's host is mutated via PATCH only.", patch: patchProviderHost }
];

type ProviderPatchRoute = (typeof PROVIDER_PATCH_ROUTES)[number];

/**
The provider PATCH route a path names, matched synchronously: an `await` on a
path that is not one would delay every later route's entry into the
serialized mutation queue, letting a later request overtake a queued one.
*/
function matchProviderPatchRoute(pathname: string): { readonly route: ProviderPatchRoute; readonly provider: string } | null {
    for (const route of PROVIDER_PATCH_ROUTES) {
        const provider = route.path.exec(pathname)?.[1];
        if (provider !== undefined) return { route, provider };
    }
    return null;
}

async function handleProviderPatchRoute(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    pathname: string,
    actor: ControlApiActor,
    matched: { readonly route: ProviderPatchRoute; readonly provider: string }
): Promise<void> {
    if (method === "PATCH") await matched.route.patch(request, response, actor, matched.provider);
    else rejectUnsupportedMethod(request, response, method, pathname, actor, "PATCH", matched.route.refusal);
}

/**
The routes that only ever mutate.

They live together so the verb guard is written once, and so a request that
used the wrong verb is answered the same way whichever route it called.
*/
async function isHandleMutationOnlyRoute(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    pathname: string,
    actor: ControlApiActor
): Promise<boolean> {
    if (pathname === CONTROL_API_PATHS.concurrency) {
        if (method !== "PATCH") {
            rejectUnsupportedMethod(
                request,
                response,
                method,
                pathname,
                actor,
                "PATCH",
                "Orchestrator concurrency limits are mutated via PATCH only."
            );
            return true;
        }
        await patchConcurrencyLimit(request, response, actor);
        return true;
    }
    const agentModelMatch = PROVIDER_AGENT_MODEL_PATH.exec(pathname);
    if (agentModelMatch) {
        if (method !== "PATCH") {
            rejectUnsupportedMethod(request, response, method, pathname, actor, "PATCH", "Agent models are mutated via PATCH only.");
            return true;
        }
        await patchProviderAgentModel(request, response, actor, agentModelMatch[1]!, agentModelMatch[2]!);
        return true;
    }
    const providerPatch = matchProviderPatchRoute(pathname);
    if (providerPatch) {
        await handleProviderPatchRoute(request, response, method, pathname, actor, providerPatch);
        return true;
    }
    if (pathname === CONTROL_API_PATHS.providersReset) {
        if (method !== "POST") {
            rejectUnsupportedMethod(request, response, method, pathname, actor, "POST", "Provider reset is mutated via POST only.");
            return true;
        }
        await resetProviders(request, response, actor);
        return true;
    }
    const providerCheckMatch = PROVIDER_CHECK_PATH.exec(pathname);
    if (providerCheckMatch) {
        if (method !== "POST") {
            rejectUnsupportedMethod(request, response, method, pathname, actor, "POST", "A provider check is run via POST only.");
            return true;
        }
        await postProviderCheck(response, actor, providerCheckMatch[1]!);
        return true;
    }
    const providerOnlyMatch = PROVIDER_PATH.exec(pathname);
    if (providerOnlyMatch) {
        if (method !== "PATCH") {
            rejectUnsupportedMethod(request, response, method, pathname, actor, "PATCH", "Provider enablement is mutated via PATCH only.");
            return true;
        }
        await patchProviderEnabled(request, response, actor, providerOnlyMatch[1]!);
        return true;
    }
    return false;
}

/**
One workspace's own configuration route.

The catalog is read through the collection route and written through this
one, so a write names the workspace it changes rather than a collection the
caller would have to search.
*/
async function isWorkspaceRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    pathname: string,
    owner: string,
    repository: string,
    options: ControlApiRequestOptions
): Promise<boolean> {
    if (method === "PATCH") {
        await patchWorkspace(request, response, actor, owner, repository, options.repositoryRoot ?? DEFAULT_REPO_ROOT);
        return true;
    }
    auditRejectedRequest(request, method, pathname, AUDIT_REASON_METHOD_NOT_ALLOWED, actor);
    response.setHeader("allow", "PATCH");
    sendControlError(response, 405, "autodev_control_api_method_not_allowed", "A workspace's canonical configuration is written via PATCH.");
    return true;
}

/**
Only authenticated operators can change the local external MCP service.
*/
async function isChatgptTunnelRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    options: ControlApiRequestOptions
): Promise<boolean> {
    const home = process.env.HOME?.trim() || homedir();
    const codexHome = options.codexHome ?? process.env.CODEX_HOME ?? path.join(home, ".codex");
    const paths = {
        home,
        codexHome,
        repositoryRoot: options.repositoryRoot ?? DEFAULT_REPO_ROOT
    };
    if (method === "GET") {
        try {
            sendJson(response, 200, await chatgptTunnelStatus(paths), {
                "cache-control": "no-store",
                vary: CONTROL_VARY_HEADER
            });
        } catch {
            sendControlError(response, 503, "autodev_chatgpt_tunnel_unavailable", "Tunnel state is unavailable or invalid.");
        }
        return true;
    }
    if (method !== "POST") {
        response.setHeader("allow", "GET, POST");
        sendControlError(response, 405, "autodev_control_api_method_not_allowed", "Tunnel controls require POST.");
        return true;
    }
    const audit = (outcome: "ok" | "denied" | "error", reason?: string): void =>
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "update_chatgpt_tunnel",
            resource: CHATGPT_TUNNEL_CONTROL_PATH,
            outcome,
            changes: null,
            ...(reason && { reason })
        });
    if (actor.role !== "operator") {
        audit("denied", "operator_required");
        sendControlError(response, 403, "autodev_control_api_forbidden", "Tunnel controls require an operator.");
        return true;
    }
    const parsed = await readControlApiJsonObject(request, 32_768);
    if (!parsed.ok) {
        audit("error", parsed.code);
        sendControlError(response, parsed.status, parsed.code, parsed.message);
        return true;
    }
    const mutation = tunnelMutationSchema.safeParse(parsed.body);
    if (!mutation.success) {
        audit("error", "invalid_body");
        sendControlError(response, 400, "autodev_control_api_invalid_body", "Invalid tunnel mutation.");
        return true;
    }
    try {
        // Never use a browser-supplied command, path to executable, or admin key.
        // Run in a child so provisioning cannot block the router event loop.
        const provisioning = await runCommand(
            process.execPath,
            [path.join(paths.codexHome, "src/platform/chatgpt-tunnel-install.ts"), "control", paths.repositoryRoot, paths.home, paths.codexHome],
            {
                input: JSON.stringify(mutation.data),
                env: dependencyEnvironment(process.env),
                timeoutMs: 240_000,
                stdio: "ignore"
            }
        );
        if (provisioning.status !== 0) throw provisioning.error ?? new Error("tunnel provisioning failed");
        audit("ok");
        sendJson(response, 200, await chatgptTunnelStatus(paths), {
            "cache-control": "no-store",
            vary: CONTROL_VARY_HEADER
        });
    } catch {
        audit("error", "tunnel_apply_failed");
        sendControlError(
            response,
            409,
            "autodev_chatgpt_tunnel_apply_failed",
            "Tunnel mutation was refused or failed. Reload status before retrying."
        );
    }
    return true;
}

function externalWorkspaceAdmissionsView(codexHome: string): ExternalWorkspaceAdmissionsStatus {
    const state = readExternalWorkspaceState(codexHome);
    return {
        schema: EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID,
        revision: state.revision,
        bindings: state.bindings.map(toBindingView),
        pending: state.pending
    };
}

async function isExternalWorkspaceAdmissionsRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    options: ControlApiRequestOptions
): Promise<boolean> {
    const home = process.env.HOME?.trim() || homedir();
    const codexHome = options.codexHome ?? process.env.CODEX_HOME ?? path.join(home, ".codex");
    if (method === "GET") {
        try {
            sendJson(response, 200, externalWorkspaceAdmissionsView(codexHome), {
                "cache-control": "no-store",
                vary: CONTROL_VARY_HEADER
            });
        } catch {
            sendControlError(
                response,
                503,
                "autodev_external_workspace_admissions_unavailable",
                "External workspace admission state is unavailable or invalid."
            );
        }
        return true;
    }
    if (method !== "POST") {
        response.setHeader("allow", "GET, POST");
        sendControlError(response, 405, "autodev_control_api_method_not_allowed", "External workspace admission controls require POST.");
        return true;
    }
    const audit = (outcome: "ok" | "denied" | "error", reason?: string): void =>
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "update_external_workspace_admissions",
            resource: EXTERNAL_WORKSPACE_ADMISSION_CONTROL_PATH,
            outcome,
            changes: null,
            ...(reason && { reason })
        });
    if (actor.role !== "operator") {
        audit("denied", "operator_required");
        sendControlError(response, 403, "autodev_control_api_forbidden", "External workspace admission controls require an operator.");
        return true;
    }
    const parsed = await readControlApiJsonObject(request, 32_768);
    if (!parsed.ok) {
        audit("error", parsed.code);
        sendControlError(response, parsed.status, parsed.code, parsed.message);
        return true;
    }
    const mutation = externalWorkspaceAdmissionMutationSchema.safeParse(parsed.body);
    if (!mutation.success) {
        audit("error", "invalid_body");
        sendControlError(response, 400, "autodev_control_api_invalid_body", "Invalid external workspace admission mutation.");
        return true;
    }
    try {
        if (mutation.data.action === "admit") {
            admitExternalWorkspace({
                codexHome,
                conversationKey: mutation.data.conversationKey,
                role: mutation.data.role,
                workspace: mutation.data.workspace,
                admittedBy: actor.actor,
                ...(mutation.data.rebind !== undefined && {
                    rebind: mutation.data.rebind
                }),
                expectedRevision: mutation.data.expectedRevision
            });
        } else {
            revokeExternalWorkspace({
                codexHome,
                conversationKey: mutation.data.conversationKey,
                role: mutation.data.role,
                expectedRevision: mutation.data.expectedRevision
            });
        }
        audit("ok");
        sendJson(response, 200, externalWorkspaceAdmissionsView(codexHome), {
            "cache-control": "no-store",
            vary: CONTROL_VARY_HEADER
        });
    } catch (error) {
        if (error instanceof ExternalWorkspaceAdmissionError) {
            audit("error", error.code);
            const status = ["invalid_input", "workspace_refused"].includes(error.code)
                ? 400
                : ["already_bound", "revision_mismatch", "capacity_exceeded"].includes(error.code)
                  ? 409
                  : 503;
            sendControlError(response, status, `autodev_external_workspace_${error.code}`, error.message);
            return true;
        }
        audit("error", "admission_apply_failed");
        sendControlError(response, 500, "autodev_external_workspace_admission_failed", "External workspace admission update failed.");
    }
    return true;
}

function installedGoalWidgetRoles(codexHome: string): string[] | null {
    try {
        const state = readMcpGatewayState(codexHome);
        if (!state) return [];
        const config = readInstalledMcpGatewayConfig(codexHome, state);
        return state.roles.filter((role) => {
            const surface = config.mcpServers[role];
            const tools = surface && "mcpServers" in surface ? surface.mcpServers[WORKSPACE_CONTROL_SERVER]?.tools : undefined;
            return tools !== undefined && hasGoalContinuationWidget(new Set(tools));
        });
    } catch {
        return null;
    }
}

function observedDiagnosticProbes(codexHome: string): ChatgptGoalsStatus["diagnosticProbes"] {
    try {
        return listGatewayOperatorGoalProbes(codexHome);
    } catch {
        return null;
    }
}

function observedBrowserTabs(codexHome: string): ChatgptGoalsStatus["browserTabs"] {
    try {
        return listGatewayBrowserTabs(codexHome);
    } catch {
        return null;
    }
}

function chatgptGoalsView(codexHome: string): ChatgptGoalsStatus {
    const records = listGatewayOperatorGoals(codexHome);
    const widgetRoles = installedGoalWidgetRoles(codexHome);
    const browserTabs = observedBrowserTabs(codexHome);
    return {
        schema: CHATGPT_GOALS_SCHEMA_ID,
        observedAt: new Date().toISOString(),
        // Qualified only per verified enrolled tab; never a global capability.
        automaticContinuationTransport: browserTabs?.some((tab) => tab.status === "verified") ? "qualified" : "unqualified",
        browserTabs,
        userConfirmedContinuationTransport: widgetRoles === null ? "unknown" : widgetRoles.length > 0 ? "configured" : "unavailable",
        userConfirmedContinuationRoles: widgetRoles ?? [],
        diagnosticProbes: observedDiagnosticProbes(codexHome),
        goals: records.map((entry) => ({
            recordKey: entry.recordKey,
            recordVersion: entry.recordVersion,
            orphaned: entry.orphaned,
            conversationKey: entry.conversationKey,
            role: entry.role,
            workspace: entry.workspace,
            workspaceLabel: entry.workspaceLabel,
            revision: entry.revision,
            id: entry.goal.id,
            title: entry.goal.title,
            objective: entry.goal.objective ?? null,
            description: entry.goal.description,
            status: entry.goal.status,
            acceptanceCriteria: entry.goal.acceptanceCriteria,
            userRequirements: entry.goal.userRequirements,
            remainingWork: entry.goal.remainingWork,
            progressPercent: entry.goal.progressPercent,
            progressSummary: entry.goal.progressSummary,
            reportedEvidence: entry.goal.evidence,
            observedChecks: entry.goal.observedChecks,
            evidence: entry.evidence,
            completion: entry.goal.completion,
            checkpoints: entry.goal.checkpoints,
            delegatedWork: entry.delegatedWork,
            commandsRecovery: entry.commandsRecovery,
            clearBlockedReason: entry.clearBlockedReason,
            budget: entry.goal.budget,
            observedUsage: {
                continuationsDispatched: entry.goal.observedUsage.continuationsDispatched,
                consecutiveNoProgress: entry.goal.observedUsage.consecutiveNoProgress,
                activeElapsedMs: entry.goal.observedUsage.activeElapsedMs,
                lastResumedAt: entry.goal.observedUsage.lastResumedAt,
                lastDispatchAt: entry.goal.observedUsage.lastDispatchAt
            },
            remainingBudget: entry.remainingBudget,
            stopReason: entry.goal.stopReason,
            liveness: entry.goal.liveness ?? null,
            providerWait: entry.goal.providerWait ?? null,
            progressEvidence: summarizeGoalProgressEvidence(entry.goal),
            inFlightDispatch: entry.goal.inFlightDispatch,
            recentDispatches: entry.goal.recentDispatches,
            createdAt: entry.goal.createdAt,
            updatedAt: entry.goal.updatedAt
        }))
    };
}

async function isChatgptGoalsRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    options: ControlApiRequestOptions
): Promise<boolean> {
    const home = process.env.HOME?.trim() || homedir();
    const codexHome = options.codexHome ?? process.env.CODEX_HOME ?? path.join(home, ".codex");
    if (method === "GET") {
        try {
            sendJson(response, 200, chatgptGoalsView(codexHome), {
                "cache-control": "no-store",
                vary: CONTROL_VARY_HEADER
            });
        } catch {
            sendControlError(response, 503, "autodev_chatgpt_goals_unavailable", "ChatGPT goal state is unavailable or invalid.");
        }
        return true;
    }
    if (method !== "POST") {
        response.setHeader("allow", "GET, POST");
        sendControlError(response, 405, "autodev_control_api_method_not_allowed", "ChatGPT goal controls require POST.");
        return true;
    }
    const audit = (outcome: "ok" | "denied" | "error", reason?: string): void =>
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "update_chatgpt_goals",
            resource: CHATGPT_GOALS_CONTROL_PATH,
            outcome,
            changes: null,
            ...(reason && { reason })
        });
    if (actor.role !== "operator") {
        audit("denied", "operator_required");
        sendControlError(response, 403, "autodev_control_api_forbidden", "ChatGPT goal controls require an operator.");
        return true;
    }
    const parsed = await readControlApiJsonObject(request, 32_768);
    if (!parsed.ok) {
        audit("error", parsed.code);
        sendControlError(response, parsed.status, parsed.code, parsed.message);
        return true;
    }
    const mutation = chatgptGoalOperatorMutationSchema.safeParse(parsed.body);
    if (!mutation.success) {
        audit("error", "invalid_body");
        sendControlError(response, 400, "autodev_control_api_invalid_body", "Invalid ChatGPT goal mutation.");
        return true;
    }
    try {
        const { reason, ...action } = mutation.data;
        applyGatewayOperatorGoalAction(codexHome, {
            ...action,
            ...(reason !== undefined && { reason })
        });
        audit("ok");
        sendJson(response, 200, chatgptGoalsView(codexHome), {
            "cache-control": "no-store",
            vary: CONTROL_VARY_HEADER
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : "ChatGPT goal update failed.";
        const isConflict = error instanceof GoalWorkSettlementError || message.includes("revision changed") || message.includes("busy");
        const status = isConflict ? 409 : message.includes("not found") ? 404 : 400;
        audit("error", "goal_action_failed");
        sendControlError(response, status, "autodev_chatgpt_goal_action_failed", message);
    }
    return true;
}

async function isChatgptConversationVerificationRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    options: ControlApiRequestOptions
): Promise<boolean> {
    if (method !== "POST") {
        response.setHeader("allow", "POST");
        sendControlError(response, 405, "autodev_control_api_method_not_allowed", "ChatGPT conversation identity verification requires POST.");
        return true;
    }
    const audit = (outcome: "ok" | "denied" | "error", reason?: string): void =>
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "begin_chatgpt_conversation_verification",
            resource: CHATGPT_CONVERSATION_VERIFICATION_CONTROL_PATH,
            outcome,
            changes: null,
            ...(reason && { reason })
        });
    if (actor.role !== "operator") {
        audit("denied", "operator_required");
        sendControlError(response, 403, "autodev_control_api_forbidden", "ChatGPT conversation identity verification requires an operator.");
        return true;
    }
    const parsed = await readControlApiJsonObject(request, 8192);
    if (!parsed.ok) {
        audit("error", parsed.code);
        sendControlError(response, parsed.status, parsed.code, parsed.message);
        return true;
    }
    const input = chatgptConversationVerificationRequestSchema.safeParse(parsed.body);
    if (!input.success) {
        audit("error", "invalid_body");
        sendControlError(response, 400, "autodev_control_api_invalid_body", "A valid ChatGPT conversation UUID is required.");
        return true;
    }
    const home = process.env.HOME?.trim() || homedir();
    const codexHome = options.codexHome ?? process.env.CODEX_HOME ?? path.join(home, ".codex");
    try {
        const verification = createChatgptConversationAliasStore(mcpGatewayDirectory(codexHome)).beginVerification(input.data.conversationId);
        audit("ok");
        sendJson(
            response,
            200,
            {
                schema: CHATGPT_CONVERSATION_VERIFICATION_SCHEMA_ID,
                verificationId: verification.verificationId,
                browserConversationId: verification.browserConversationId,
                challenge: verification.challenge,
                expiresAt: verification.expiresAt,
                prompt: diagnosticsVerificationPrompt(verification.challenge)
            },
            { "cache-control": "no-store", vary: CONTROL_VARY_HEADER }
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : "ChatGPT conversation identity verification store is unavailable.";
        audit("error", "verification_store_unavailable");
        sendControlError(response, 503, "autodev_chatgpt_verification_unavailable", message);
    }
    return true;
}

async function isGithubMutationRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    pathname: string,
    options: ControlApiRequestOptions
): Promise<boolean> {
    const workflowMatch = GITHUB_WORKFLOW_ENABLEMENT_PATH.exec(pathname);
    if (workflowMatch) {
        if (method !== "PATCH") {
            rejectUnsupportedMethod(request, response, method, pathname, actor, "PATCH", "GitHub workflow enablement is mutated via PATCH only.");
            return true;
        }
        if (actor.role !== "operator") {
            auditMutation({
                actor: actor.actor,
                actorVerified: true,
                role: actor.role,
                action: "patch_github_workflow_enablement",
                resource: pathname,
                outcome: "denied",
                changes: null,
                reason: "operator_role_required"
            });
            sendControlError(response, 403, "autodev_control_api_forbidden", "Changing GitHub workflow enablement requires an operator.");
            return true;
        }
        let workflowId: string;
        try {
            workflowId = decodeURIComponent(workflowMatch[1]!);
        } catch {
            sendControlError(response, 400, "autodev_control_api_invalid_path", "Invalid workflow identifier encoding.");
            return true;
        }
        const bodyResult = await readControlApiJsonObject(request);
        if (!bodyResult.ok) {
            auditMutation({
                actor: actor.actor,
                actorVerified: true,
                role: actor.role,
                action: "patch_github_workflow_enablement",
                resource: pathname,
                outcome: "denied",
                changes: null,
                reason: bodyResult.code
            });
            sendControlError(response, bodyResult.status, bodyResult.code, bodyResult.message);
            return true;
        }
        const parsed = controlApiGithubWorkflowEnablementPatchRequestSchema.safeParse(bodyResult.body);
        if (!parsed.success) {
            auditMutation({
                actor: actor.actor,
                actorVerified: true,
                role: actor.role,
                action: "patch_github_workflow_enablement",
                resource: pathname,
                outcome: "denied",
                changes: null,
                reason: "invalid_body"
            });
            sendControlError(response, 400, "autodev_control_api_invalid_body", "Workflow enablement requires boolean enabled and expectedState.");
            return true;
        }
        const result = await updateGithubWorkflowEnablement(options.repositoryRoot, workflowId, parsed.data, actor.actor);
        if (!result.ok) {
            auditMutation({
                actor: actor.actor,
                actorVerified: true,
                role: actor.role,
                action: "patch_github_workflow_enablement",
                resource: pathname,
                outcome: result.status === 409 ? "denied" : "error",
                changes: null,
                reason: result.code
            });
            sendControlError(response, result.status, result.code, result.message);
            return true;
        }
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "patch_github_workflow_enablement",
            resource: pathname,
            outcome: "ok",
            changes: { workflowId, enabled: parsed.data.enabled, observedState: result.data.observedState }
        });
        sendJson(response, 200, result.data, {
            "cache-control": "no-store",
            vary: CONTROL_VARY_HEADER
        });
        return true;
    }

    const jobMatch = GITHUB_MANAGED_JOB_PATH.exec(pathname);
    if (jobMatch) {
        if (method !== "PATCH") {
            rejectUnsupportedMethod(request, response, method, pathname, actor, "PATCH", "Managed job enablement is mutated via PATCH only.");
            return true;
        }
        if (actor.role !== "operator") {
            auditMutation({
                actor: actor.actor,
                actorVerified: true,
                role: actor.role,
                action: "patch_github_managed_job_enablement",
                resource: pathname,
                outcome: "denied",
                changes: null,
                reason: "operator_role_required"
            });
            sendControlError(response, 403, "autodev_control_api_forbidden", "Changing managed job enablement requires an operator.");
            return true;
        }
        let jobId: string;
        try {
            jobId = decodeURIComponent(jobMatch[1]!);
        } catch {
            sendControlError(response, 400, "autodev_control_api_invalid_path", "Invalid managed job identifier encoding.");
            return true;
        }
        const bodyResult = await readControlApiJsonObject(request);
        if (!bodyResult.ok) {
            auditMutation({
                actor: actor.actor,
                actorVerified: true,
                role: actor.role,
                action: "patch_github_managed_job_enablement",
                resource: pathname,
                outcome: "denied",
                changes: null,
                reason: bodyResult.code
            });
            sendControlError(response, bodyResult.status, bodyResult.code, bodyResult.message);
            return true;
        }
        const parsed = controlApiGithubManagedJobPatchRequestSchema.safeParse(bodyResult.body);
        if (!parsed.success) {
            auditMutation({
                actor: actor.actor,
                actorVerified: true,
                role: actor.role,
                action: "patch_github_managed_job_enablement",
                resource: pathname,
                outcome: "denied",
                changes: null,
                reason: "invalid_body"
            });
            sendControlError(
                response,
                400,
                "autodev_control_api_invalid_body",
                "Managed job enablement requires boolean enabled and sha256 expectedRevision."
            );
            return true;
        }
        const result = updateGithubManagedJobPolicy(options.repositoryRoot, jobId, parsed.data, actor.actor);
        if (!result.ok) {
            auditMutation({
                actor: actor.actor,
                actorVerified: true,
                role: actor.role,
                action: "patch_github_managed_job_enablement",
                resource: pathname,
                outcome: result.status === 409 ? "denied" : "error",
                changes: null,
                reason: result.code
            });
            sendControlError(response, result.status, result.code, result.message);
            return true;
        }
        auditMutation({
            actor: actor.actor,
            actorVerified: true,
            role: actor.role,
            action: "patch_github_managed_job_enablement",
            resource: pathname,
            outcome: "ok",
            changes: { jobId, enabled: parsed.data.enabled, revision: result.data.revision }
        });
        sendJson(response, 200, result.data, {
            "cache-control": "no-store",
            vary: CONTROL_VARY_HEADER
        });
        return true;
    }

    return false;
}

export async function didHandleControlApiRequest(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    options: ControlApiRequestOptions = {}
): Promise<boolean> {
    if (!pathname.startsWith(CONTROL_API_BASE + "/")) return false;
    const method = request.method ?? "GET";
    const actor = actorForControlRequest(request, response, method, pathname);
    if (!actor) return true;
    if (pathname === CONTROL_API_OPERATIONS_PATH || pathname.startsWith(CONTROL_API_OPERATIONS_PATH + "/")) {
        const repositoryRoot = options.repositoryRoot ?? DEFAULT_REPO_ROOT;
        const coordinatorSession =
            "control-api-" + createHash("sha256").update(actor.actor).digest("hex").slice(0, 32);
        const environment: NodeJS.ProcessEnv = {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: repositoryRoot,
            AUTODEV_INTERNAL_REPO_ROOT: repositoryRoot,
            AUTODEV_XACPX_COORDINATOR_SESSION: coordinatorSession
        };
        const operations = createAutoDevelopmentCli({ environment });
        return didHandleAutoDevelopmentOperationsRequest(request, response, pathname, actor, {
            fetch: (forwardedRequest) => operations.fetch(forwardedRequest),
            audit: (record) =>
                auditMutation({
                    actor: record.actor.actor,
                    actorVerified: true,
                    role: record.actor.role,
                    action: "autodev_operation",
                    resource: record.operation,
                    outcome: record.outcome,
                    changes: record.outcome === "ok" ? { operation: record.operation } : null,
                    ...(record.outcome !== "ok" && { reason: record.outcome })
                })
        });
    }
    if (pathname === CHATGPT_TUNNEL_CONTROL_PATH) return isChatgptTunnelRoute(request, response, actor, method, options);
    if (pathname === EXTERNAL_WORKSPACE_ADMISSION_CONTROL_PATH) return isExternalWorkspaceAdmissionsRoute(request, response, actor, method, options);
    if (pathname === CHATGPT_GOALS_CONTROL_PATH) return isChatgptGoalsRoute(request, response, actor, method, options);
    if (pathname === CHATGPT_CONVERSATION_VERIFICATION_CONTROL_PATH) {
        return isChatgptConversationVerificationRoute(request, response, actor, method, options);
    }
    if (
        (await isWorkspaceVisualPlaytestTargetsRoute(request, response, pathname, actor, options)) ||
        (await isWorkspacePlaytestingApprovalRoute(request, response, pathname, actor, options)) ||
        (await isPlaytestingHumanStudyRoute(request, response, pathname, actor, options)) ||
        (await isPlaytestingRunControlRoute(request, response, pathname, actor, options)) ||
        (await isPlaytestingRoute(request, response, pathname, actor, options))
    )
        return true;
    const providerMatch = pathname.match(PROVIDER_ROLE_PATH);
    if (providerMatch) {
        await isProviderRoleRoute(request, response, actor, method, pathname, providerMatch);
        return true;
    }
    if (
        (await isHandleMutationOnlyRoute(request, response, method, pathname, actor)) ||
        (await isGithubMutationRoute(request, response, actor, method, pathname, options))
    ) {
        return true;
    }
    const modelMatch = MODEL_PATH.exec(pathname);
    if (modelMatch) return isModelRoute(request, response, actor, method, pathname, modelMatch[1]!.toLowerCase(), modelMatch[2]!);
    const agentMatch = AGENT_DETAIL_PATH.exec(pathname);
    if (agentMatch) return isAgentDetailRoute(request, response, actor, method, pathname, agentMatch[1]!.toLowerCase(), options);
    const promptVersionsMatch = promptVersionsPath(pathname);
    if (promptVersionsMatch)
        return isPromptVersionsRoute(request, response, actor, method, pathname, promptVersionsMatch.name, promptVersionsMatch.versionHash, options);
    if (isSkillControlApiRoute(request, response, actor, method, pathname, options)) {
        return true;
    }
    const promptMatch = PROMPT_DETAIL_PATH.exec(pathname);
    if (promptMatch) return isPromptDetailRoute(request, response, actor, method, pathname, promptMatch[1]!, options);
    const mcpServerMatch = MCP_SERVER_PATH.exec(pathname);
    if (mcpServerMatch) return isMcpServerRoute(request, response, actor, method, pathname, mcpServerMatch[1]!, options);
    const workspaceMatch = WORKSPACE_DETAIL_PATH.exec(pathname);
    if (workspaceMatch) return isWorkspaceRoute(request, response, actor, method, pathname, workspaceMatch[1]!, workspaceMatch[2]!, options);
    if (
        (await isRespondDiagnosticsRoute(request, response, pathname, options)) ||
        (await isReadOnlyCollection(pathname, method, response, actor, options))
    )
        return true;
    auditRejectedRequest(request, method, pathname, "unknown_control_resource", actor);
    sendControlError(response, 404, "autodev_control_api_unknown_path", "Unknown Control API path.");
    return true;
}
export { clearGithubSnapshotCacheForTests, githubWorkflowsView, setGithubActionsAdapterForTests } from "./github.ts";
export { warmupDefaultPlaytestingRepository } from "./playtesting.ts";
