import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import path from "node:path";

import {
    buildReconciliationView,
    CHATGPT_GOALS_CONTROL_PATH,
    CHATGPT_TUNNEL_CONTROL_PATH,
    CONTROL_API_MCP_RUNTIME_SCHEMA_ID,
    CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME,
    CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID,
    MCP_TOOL_INVENTORY_MAX_ROLES,
    CONTROL_API_MODEL_PATCH_SCHEMA_ID,
    CONTROL_API_PROVIDER_HOST_PATCH_SCHEMA_ID,
    CONTROL_API_PROVIDER_MODEL_DISCOVERY_SCHEMA_ID,
    type ControlApiAgentDetailResponse,
    type ControlApiAgentRecord,
    type ControlApiAllocation,
    controlApiConcurrencyPatchRequestSchema,
    type ControlApiHookDeclaration,
    type ControlApiHookEvent,
    type ControlApiMcpAppliedServer,
    type ControlApiMcpDeclaredServer,
    type ControlApiMcpRuntimeHealth,
    type ControlApiMcpRuntimeHealthCounts,
    type ControlApiMcpToolInventoryResponse,
    type McpToolInventoryRole,
    controlApiMcpToolInventoryResponseSchema,
    type ControlApiMcpsResponse,
    controlApiModelEnablementPatchRequestSchema,
    type ControlApiModelPatchResponse,
    type ControlApiPermissionPolicy,
    type ControlApiPermissionsResponse,
    type ControlApiProviderCheckResponse,
    controlApiProviderHostPatchRequestSchema,
    type ControlApiProviderHostPatchResponse,
    type ControlApiProviderLimitsPatchResponse,
    type ControlApiProviderModelApi,
    type ControlApiProviderModelDiscovery,
    type ControlApiProviderModelsResponse,
    type ControlApiProviderRecord,
    type ControlApiProviderRoleAssignment,
    type ControlApiProvidersResetRequest,
    type ControlApiProvidersResetResponse,
    type ControlApiProvidersResponse,
    type ControlApiProviderVersionsResponse,
    type ControlApiRoutingResponse,
    type HookAction,
    type HookEvent,
    isAntigravityProvider,
    isSelectableProviderModelDiscovery,
    LOCAL_CONTROL_API_ACTOR,
    type OperationHistoryEntry,
    PROVIDER_ROLES,
    type ProviderRole,
    type ProviderRoleAssignment,
    type QuotaAxiReport,
    type ReconciliationDiff,
    type ReconciliationEvidence,
    type ReconciliationStatus,
    type ReconciliationView
} from "@simulatorlife/autodev-core";
import {
    auditEnvelopesToHistory,
    boundReconciliationError,
    ConfigRepository,
    type EvaluationRepository,
    getDefaultRestrictedHumanResponseRepository,
    PlaytestRepository,
    readAppliedPermissionPolicyFile,
    readPermissionPolicySource,
    type RestrictedHumanResponseRepository,
    RuleSyncRepository,
    WorkspacePlaytestApprovalRepository,
    type WorkspaceVisualPlaytestTargetRepository
} from "@simulatorlife/autodev-data";
import { parseRuleSyncFrontmatter } from "@simulatorlife/autodev-data/rulesync-parser";
import { parseRuleSyncSubagent, SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import {
    chatgptTunnelStatus,
    dependencyEnvironment,
    readInstalledMcpGatewayConfig,
    readMcpGatewayRuntimeEvidence
} from "@simulatorlife/autodev-runtime/platform";
import { getDefaultConcurrencyManager } from "@simulatorlife/autodev-runtime/router/concurrency";
import { COOLDOWNS } from "@simulatorlife/autodev-runtime/router/cooldown";
import { HOOK_APPLIED_TARGET } from "./hooks-catalog.ts";
import { isPlainRecord, mcpAppliedView, UNKNOWN_READ_ERROR } from "./mcp-applied.ts";
import { readMcpCatalog } from "./mcp-catalog.ts";
import { MCP_SERVER_MUTATION_AUDIT_ACTION, MCP_SERVER_MUTATION_AUDIT_RESOURCE } from "./mcp-mutations.ts";
import {
    AGENT_ENABLEMENT_AUDIT_ACTION,
    AGENT_ENABLEMENT_AUDIT_RESOURCE,
    agentConvergence,
    agentEnablementView,
    agentStatus
} from "./agents-catalog.ts";
import { controlApiProviderHealth } from "./provider-health.ts";
import { CONTROL_API_PROVIDERS_PATH } from "./provider-path.ts";
import { persistRoutingPolicy, serializeRouterStateMutation } from "../router/state-mutation.ts";
import { NO_EXCLUDED_CANDIDATES, providerModelKey } from "@simulatorlife/autodev-runtime/router/routing";
import { ROUTES, ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";
import { findAcpExecutor } from "@simulatorlife/autodev-runtime/shared/acp-executors";
import { codexProjectedHookCommand } from "@simulatorlife/autodev-runtime/shared/codex-host-argument";
import { modelApiHostsFor } from "@simulatorlife/autodev-runtime/shared/model-api-providers";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { claudeModelAlias } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import { readRuntimeSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { runCommand } from "@simulatorlife/autodev-runtime/shared/subprocess";
import { MCP_SERVER_COMMANDS, WEB_FETCH_TOOL, WEB_SEARCH_TOOL } from "@simulatorlife/autodev-runtime/shared/tool-names";

import { discoverMcpServerTools, type McpServerToolDiscoveryResult } from "../mcp/tool-inventory.ts";
import { PlaytestSessionContextError, type PlaytestRunControl } from "../playtesting/run-control.ts";
import { createPlaytestingOperationOptions } from "../playtesting/mcp-main.ts";
import { getDefaultPlaytestRunControl } from "../playtesting/run-control-service.ts";
import { errorBody, sendJson } from "../router/proxy.ts";
import { chatgptTunnelMutationSchema } from "../shared/core-contract.ts";
import {
    declaredDelegatedRoleNames,
    getDefaultExecutionContract,
    hasRoleContract,
    isExecutionContractObserved
} from "../shared/execution-contract.ts";
import { mcpGatewayDirectory } from "../shared/local-admission.ts";
import { compareStrings } from "../shared/sorting.ts";
import { readControlApiJsonObject } from "./json-request-body.ts";
import { didHandlePlaytestingControlApiRequest, doesWorkspaceExist, type PlaytestingControlRepository } from "./playtesting.ts";
import { didHandlePlaytestingHumanStudyControlApiRequest, type PlaytestingHumanStudyRepository } from "./playtesting-human-studies.ts";
import {
    didHandlePlaytestingRunControlRequest,
    isPlaytestingRunControlPath,
    PLAYTEST_PROCESS_SESSION_HEADER,
    resolvePlaytestingSessionContext
} from "./playtesting-run-control.ts";
import { CONTROL_API_OPERATIONS_PATH, didHandleAutoDevelopmentOperationsRequest } from "./operations.ts";
import {
    catalogReasoning,
    getControlApiProviderModelDiscoverySnapshot,
    CONTROL_API_MODELS_RESOURCE_PATH,
    modelEffort,
    modelAuditEnvelopes,
    modelResource,
    providerCatalogPath,
    providerReasoningLevels
} from "./model-catalog.ts";
import {
    CHATGPT_GOAL_OPERATOR_MUTATION_OPERATIONS,
    createAutoDevelopmentCli,
    GITHUB_CONTROL_AUDIT_ACTIONS,
    GITHUB_CONTROL_OPERATION_NAMES
} from "../operations/autodev.ts";
import { providerMutationReconciliation } from "./provider-reconciliation.ts";
import { defaultCodexHomeForReconciliation, promptReconciliationView, rolePromptProjection } from "./prompt-catalog.ts";
import { didHandleWorkspacePlaytestingApprovalRequest } from "./workspace-playtesting.ts";
import { didHandleWorkspaceVisualPlaytestTargetRequest } from "./workspace-visual-playtesting.ts";
import {
    auditMutation,
    findLatestAuditFor,
    getOperationHistory,
    historyForResource,
    latestAuditEvidence,
    type ControlApiRole
} from "./operation-audit.ts";
import { workspaceCatalogEntryAuditResource } from "../operations/workspace-catalog.ts";

export const CONTROL_API_BASE = "/control";
const CONTROL_API_AGENTS_PATH = `${CONTROL_API_BASE}/agents`;
export const CONTROL_API_PATHS = {
    providers: CONTROL_API_PROVIDERS_PATH,
    providersReset: "/control/providers/reset",
    providerModels: "/control/provider-models",
    providerVersions: "/control/provider-versions",
    models: CONTROL_API_MODELS_RESOURCE_PATH,
    agents: CONTROL_API_AGENTS_PATH,
    mcps: "/control/mcps",
    mcpToolInventory: "/control/mcp-tool-inventory",
    mcpRuntime: "/control/mcp-runtime",
    mcpApplied: "/control/mcp-applied",
    hooksApplied: "/control/hooks-applied",
    permissions: "/control/permissions",
    workspaces: "/control/workspaces",
    routing: "/control/routing",
    playtesting: "/control/playtesting",
    playtestingReadiness: "/control/playtesting/readiness",
    playtestingInitialization: "/control/playtesting/initialize",
    concurrency: "/control/runtime/concurrency",
    operations: CONTROL_API_OPERATIONS_PATH
} as const;

const PLAYTESTING_CAPABILITIES_PATH = `${CONTROL_API_PATHS.playtesting}/capabilities`;
const PLAYTESTING_RUNS_PATH = `${CONTROL_API_PATHS.playtesting}/runs`;
const PLAYTEST_SERVICE_NOT_MATCHED = { kind: "not-matched" } as const;

const PROVIDER_LIMITS_PATH = /^\/control\/providers\/([a-zA-Z0-9._-]+)\/limits$/u;
const PROVIDER_HOST_PATH = /^\/control\/providers\/([a-zA-Z0-9._-]+)\/host$/u;
const UNKNOWN_PROVIDER_ERROR = "autodev_control_api_unknown_provider";
const UNKNOWN_PROVIDER_MESSAGE = "Unknown provider.";
const PROVIDER_CHECK_PATH = /^\/control\/providers\/([a-zA-Z0-9._-]+)\/check$/u;
const DEFAULT_REPO_ROOT = resolveRuntimeSourceRoot(import.meta.dirname, process.env.AUTODEV_REPO_ROOT);

/**
Whether a submitted agent limit is usable. `null` is Unlimited; any other
value must be an integer of at least one, so a zero, a fraction, a string or
a non-finite number cannot become an active limit.
*/
function isAgentLimitBody(value: unknown): boolean {
    return value === null || (typeof value === "number" && Number.isFinite(value) && Number.isSafeInteger(value) && value >= 1);
}
const MODEL_PATH = /^\/control\/models\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/u;
const AGENT_DETAIL_PATH = new RegExp(`^${CONTROL_API_AGENTS_PATH}/([a-zA-Z0-9._-]+)$`, "u");

const MCP_TOOL_INVENTORY_PATH = /^\/control\/mcp-tool-inventory\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/u;




const ACTOR_ID_PATTERN = /^[A-Za-z0-9@._:+-]{1,128}$/u;
const CONTROL_API_COLLATOR = new Intl.Collator();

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
    readonly evaluationRepository?: Pick<EvaluationRepository, "listEvaluations">;
    readonly playtestingHumanStudyRepository?: PlaytestingHumanStudyRepository;
    readonly restrictedHumanResponseRepository?: RestrictedHumanResponseRepository;
    /**
  Must be the same Runtime run-control instance exposed by the MCP facade.
  */
    readonly playtestingRunControl?: PlaytestRunControl;
    readonly workspacePlaytestApprovalRepository?: WorkspacePlaytestApprovalRepository;
    readonly workspaceVisualPlaytestTargetRepository?: WorkspaceVisualPlaytestTargetRepository;
    /**
  Test seam for the installed gateway's native MCP tools/list read. Requests
  cannot provide or override this reader.
  */
    readonly discoverMcpServerTools?: typeof discoverMcpServerTools;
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

function sendControlError(response: ServerResponse, status: number, code: string, message: string): void {
    sendJson(response, status, errorBody(message, "autodev_control_api_error", { code }), {
        "cache-control": "no-store",
        vary: CONTROL_VARY_HEADER
    });
}

/**
Live router evidence keyed by provider id.
*/
/**
Runs an operator-requested check of one provider and answers with what it
found. The router registers it; without one there is nothing to check with.
*/
export type ControlApiProviderCheckSource = (provider: string) => Promise<ControlApiProviderCheckResponse>;

const controlApiSources = {
    providerCheckSource: null as ControlApiProviderCheckSource | null,
    providerQuotaAxiSource: null as (() => QuotaAxiReport | null) | null,
    providerCliVersionSource: null as (() => ControlApiProviderVersionsResponse) | null
};

/**
The router registers its provider check here; a standalone Control API has none.
*/
export function setControlApiProviderCheckSource(source: ControlApiProviderCheckSource | null): void {
    controlApiSources.providerCheckSource = source;
}

/**
Publish quota-axi's report without reshaping its provider-owned fields.
*/
export function setControlApiProviderQuotaAxiSource(source: (() => QuotaAxiReport | null) | null): void {
    controlApiSources.providerQuotaAxiSource = source;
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
            // The router serves this role's admission live, so it is observed now.
            lastObservationAt: new Date().toISOString(),
            lastError: boundReconciliationError(latest?.reason ?? null)
        },
        history: historyForResource(resource),
        hasObservation: true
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
generation is the provider's configured routing state, and the observed
generation is the state the router is serving, read now -- so the view is
observed on every read, whether or not anything was ever written through the
Control API. The last apply is the last Control API write, when there was
one, and a provider whose last write failed reports that error.
*/
function providerReconciliationView(provider: string): ReconciliationView {
    const desiredGeneration = providerConfigGeneration(provider);
    const latest = latestAuditEvidence(providerAuditEnvelopes(provider));
    return buildReconciliationView({
        evidence: {
            desiredGeneration,
            observedGeneration: desiredGeneration,
            lastApplyAt: latest?.timestamp ?? null,
            lastObservationAt: new Date().toISOString(),
            lastError: boundReconciliationError(latest?.reason ?? null)
        },
        history: historyForProvider(provider),
        hasObservation: true
    });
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
    const health = controlApiProviderHealth(now);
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
    const discovery = getControlApiProviderModelDiscoverySnapshot();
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
    return getControlApiProviderModelDiscoverySnapshot()?.providers.find((entry) => entry.provider === provider)?.discovery ?? null;
}

function hasSelectableProviderModel(provider: string, model: string): boolean {
    const discovery = providerDiscoveryFor(provider);
    return (
        isSelectableProviderModelDiscovery(discovery) &&
        discovery.models.some((candidate) => candidate.id === model && candidate.routeability.status === "supported")
    );
}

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
type EnablementPatchResult = Omit<ControlApiModelPatchResponse, "actor">;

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

/**
Whether an operator may choose `model` for a provider: the model it already
has, or a routeable model with a current listing or declaration. Provider-role
and agent-role assignments both choose a model this way.
*/
function isProviderModelChoice(provider: string, model: string, current: string | null): boolean {
    return model === current || (ROUTING_POLICY.isModelAvailableForProvider(provider, model) && hasSelectableProviderModel(provider, model));
}

/**
Whether the runtime currently serves this provider at all. Used by both
provider-wide mutations to decide whether an applied change really landed.
*/
function isProviderIsKnown(provider: string): boolean {
    return Object.hasOwn(ROUTING_POLICY.config.providers ?? {}, provider) || ROUTES.some((route) => route.provider === provider);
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
    [CONTROL_API_PATHS.providers, () => providersView(Date.now())],
    [CONTROL_API_PATHS.providerModels, () => providerModelsView()],
    [CONTROL_API_PATHS.providerVersions, () => providerVersionsView()],
    [CONTROL_API_PATHS.mcpRuntime, (_actor, _root, codexHome) => mcpRuntimeView(codexHome ?? defaultCodexHomeForReconciliation())],
    [
        CONTROL_API_PATHS.mcpApplied,
        (_actor, root, codexHome) => mcpAppliedView(root ?? DEFAULT_REPO_ROOT, codexHome ?? defaultCodexHomeForReconciliation())
    ],
    [CONTROL_API_PATHS.hooksApplied, (_actor, root, codexHome) => hooksAppliedView(root, codexHome)],
    [CONTROL_API_PATHS.permissions, (_actor, root, codexHome) => permissionsView(root, codexHome)],
    [CONTROL_API_PATHS.routing, () => routingView(Date.now())]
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
    const body = await renderCollection(actor, options.repositoryRoot, options.codexHome);
    sendJson(response, 200, body, {
        "cache-control": "no-store",
        vary: CONTROL_VARY_HEADER
    });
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

async function isMcpToolInventoryRoute(
    request: IncomingMessage,
    response: ServerResponse,
    actor: ControlApiActor,
    method: string,
    pathname: string,
    serverName: string,
    options: ControlApiRequestOptions
): Promise<boolean> {
    if (method !== "GET") {
        auditRejectedRequest(request, method, pathname, AUDIT_REASON_METHOD_NOT_ALLOWED, actor);
        response.setHeader("allow", "GET");
        sendControlError(response, 405, "autodev_control_api_method_not_allowed", "MCP tool inventory is read-only via GET.");
        return true;
    }

    const repositoryRoot = options.repositoryRoot ?? DEFAULT_REPO_ROOT;
    const codexHome = options.codexHome?.trim() || defaultCodexHomeForReconciliation();
    const environment = options.codexHome?.trim() ? { ...process.env, CODEX_HOME: codexHome } : process.env;
    let catalogue: ControlApiMcpsResponse;
    try {
        catalogue = await readMcpCatalog(repositoryRoot, environment);
    } catch {
        sendControlError(response, 503, "autodev_control_api_mcp_catalogue_unavailable", "The canonical MCP declaration could not be read.");
        return true;
    }
    if (catalogue.valid !== true) {
        sendControlError(
            response,
            503,
            "autodev_control_api_mcp_catalogue_unavailable",
            "The canonical MCP declaration is not available for tool discovery."
        );
        return true;
    }

    const server = catalogue.servers.find((entry) => entry.name === serverName && entry.declared);
    if (!server) {
        sendControlError(response, 404, "autodev_control_api_unknown_mcp_server", "The canonical MCP declaration has no backend with that name.");
        return true;
    }
    if (server.roles.length > MCP_TOOL_INVENTORY_MAX_ROLES) {
        sendControlError(
            response,
            503,
            "autodev_control_api_mcp_inventory_limit",
            "The server has more role surfaces than the inventory read can safely inspect."
        );
        return true;
    }

    const discover = options.discoverMcpServerTools ?? discoverMcpServerTools;
    const roles = await Promise.all(
        server.roles.map(async (role): Promise<McpToolInventoryRole> => {
            let result: McpServerToolDiscoveryResult;
            try {
                result = await discover(codexHome, role, serverName);
            } catch {
                result = { status: "unavailable", reason: "gateway_unavailable", tools: [] };
            }
            return { role, ...result };
        })
    );
    const observedRoles = roles.filter((role) => role.status !== "unavailable").length;
    const coverage = roles.every((role) => role.status === "observed") ? "complete" : observedRoles === 0 ? "unavailable" : "partial";
    const body: ControlApiMcpToolInventoryResponse = controlApiMcpToolInventoryResponseSchema.parse({
        schema: CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID,
        server: serverName,
        observedAt: observedRoles > 0 ? new Date().toISOString() : null,
        coverage,
        roles
    });
    sendJson(response, 200, body, {
        "cache-control": "no-store",
        vary: CONTROL_VARY_HEADER
    });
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
    response.setHeader("allow", "GET");
    sendControlError(
        response,
        405,
        "autodev_control_api_method_not_allowed",
        "Agent details support GET reads only. Enablement changes use the canonical Incur operation."
    );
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
    return false;
}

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
    const mutation = chatgptTunnelMutationSchema.safeParse(parsed.body);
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

type CachedAutoDevelopmentCli = {
    readonly configuration: string;
    readonly cli: ReturnType<typeof createAutoDevelopmentCli>;
};

const autoDevelopmentCliByCoordinator = new Map<string, CachedAutoDevelopmentCli>();

function controlApiOperationsCli(
    environment: NodeJS.ProcessEnv,
    actor: ControlApiActor,
    requestOptions: ControlApiRequestOptions
): ReturnType<typeof createAutoDevelopmentCli> {
    const coordinatorSession = environment.AUTODEV_XACPX_COORDINATOR_SESSION;
    const operatorActor = actor.role === "operator" ? actor.actor : null;
    const repositoryRoot = requestOptions.repositoryRoot ?? DEFAULT_REPO_ROOT;
    const workspaceConfig = new ConfigRepository(repositoryRoot);
    const sessionProvider = {
        current(request?: Request, workspaceId?: string) {
            if (!request) {
                throw new PlaytestSessionContextError(
                    401,
                    "autodev_control_playtesting_session_required",
                    "An authenticated Control API request context is required."
                );
            }
            const session = resolvePlaytestingSessionContext({
                rawHeader: request.headers.get(PLAYTEST_PROCESS_SESSION_HEADER),
                actor,
                ...(workspaceId !== undefined && { workspaceId }),
                requiresSessionHeader: false
            });
            const targetWorkspaceId = workspaceId ?? session.workspaceId;
            const catalog = workspaceConfig.readWorkspaceCatalog();
            if (catalog.status !== "valid") {
                throw new PlaytestSessionContextError(
                    503,
                    "autodev_control_playtesting_workspace_catalog_unavailable",
                    "The canonical workspace catalog is unavailable."
                );
            }
            if (!doesWorkspaceExist(targetWorkspaceId, catalog)) {
                throw new PlaytestSessionContextError(
                    404,
                    "autodev_control_playtesting_workspace_not_found",
                    "The requested workspace was not found."
                );
            }
            return session;
        }
    };
    const playtestingOptions = createPlaytestingOperationOptions(environment, {
        sessionProvider,
        playtestRunControl: requestOptions.playtestingRunControl ?? null,
        ...(requestOptions.workspacePlaytestApprovalRepository !== undefined && {
            approvalRepository: requestOptions.workspacePlaytestApprovalRepository
        }),
        readWorkspaceCatalog: () => workspaceConfig.readWorkspaceCatalog()
    });
    const options = {
        environment,
        operatorActor,
        ...(requestOptions.evaluationRepository !== undefined && { evaluationRepository: requestOptions.evaluationRepository }),
        playtestingOptions
    };
    if (!coordinatorSession || requestOptions.evaluationRepository !== undefined) return createAutoDevelopmentCli(options);

    const configuration = createHash("sha256")
        .update(
            JSON.stringify([
                environment.AUTODEV_AGENT_ROLE ?? "",
                environment.AUTODEV_MCP_WORKSPACE ?? "",
                environment.AUTODEV_INTERNAL_REPO_ROOT ?? "",
                environment.CODEX_HOME ?? "",
                environment.HOME ?? "",
                environment.XACPX_ORCHESTRATION_SOCKET ?? "",
                environment.AUTODEV_XACPX_ORCHESTRATION_SOCKET ?? "",
                actor.role,
                actor.actor
            ])
        )
        .digest("hex");
    const cached = autoDevelopmentCliByCoordinator.get(coordinatorSession);
    if (cached?.configuration === configuration) return cached.cli;

    const cli = createAutoDevelopmentCli(options);
    autoDevelopmentCliByCoordinator.set(coordinatorSession, { configuration, cli });
    return cli;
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
        const coordinatorSession = `control-api-${createHash("sha256").update(actor.actor).digest("hex").slice(0, 32)}`;
        const environment: NodeJS.ProcessEnv = {
            ...process.env,
            ...(options.codexHome !== undefined && { CODEX_HOME: options.codexHome }),
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: repositoryRoot,
            AUTODEV_INTERNAL_REPO_ROOT: repositoryRoot,
            AUTODEV_XACPX_COORDINATOR_SESSION: coordinatorSession
        };
        const operations = controlApiOperationsCli(environment, actor, options);
        return didHandleAutoDevelopmentOperationsRequest(request, response, pathname, actor, {
            cli: operations,
            fetch: (forwardedRequest) => operations.fetch(forwardedRequest),
            audit: (record) => {
                const isAdmissionsMutation = record.operation === "admit-external-workspace" || record.operation === "revoke-external-workspace";
                const isChatgptGoalMutation = CHATGPT_GOAL_OPERATOR_MUTATION_OPERATIONS.has(record.operation);
                const isConversationVerification = record.operation === "begin-chatgpt-conversation-verification";
                const isWorkspaceCatalogMutation = record.operation === "update-workspace-catalog-entry";
                const isGithubWorkflowMutation = record.operation === GITHUB_CONTROL_OPERATION_NAMES.workflowEnablement;
                const isGithubManagedJobMutation = record.operation === GITHUB_CONTROL_OPERATION_NAMES.managedJobEnablement;
                const isGithubMutation = isGithubWorkflowMutation || isGithubManagedJobMutation;
                const isMcpServerMutation = record.operation === CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME;
                const isAgentEnablementMutation = record.operation === CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME;
                // The mutation operation records its own outcome, because only it
                // knows whether the declaration was written and the projection/gateway reconciled.
                if (isWorkspaceCatalogMutation && record.outcome === "ok") return;
                if (isGithubMutation && record.outcome === "ok") return;
                if (isMcpServerMutation && record.outcome === "ok") return;
                if (isAgentEnablementMutation && record.outcome === "ok") return;

                const workspaceId = typeof record.workspaceId === "string" ? record.workspaceId : null;
                const reason =
                    record.reason ??
                    (isAdmissionsMutation
                        ? record.outcome === "denied"
                            ? "operator_required"
                            : record.outcome === "error"
                              ? "admission_apply_failed"
                              : undefined
                        : isConversationVerification
                          ? record.outcome === "denied"
                              ? "operator_required"
                              : record.outcome === "error"
                                ? "verification_apply_failed"
                                : undefined
                          : isWorkspaceCatalogMutation
                            ? record.outcome === "denied"
                                ? "operator_required"
                                : record.outcome === "error"
                                  ? "workspace_update_failed"
                                  : undefined
                            : record.outcome !== "ok"
                              ? record.outcome
                              : undefined);
                auditMutation({
                    actor: record.actor.actor,
                    actorVerified: true,
                    role: record.actor.role,
                    action: isChatgptGoalMutation
                        ? "update_chatgpt_goals"
                        : isAdmissionsMutation
                          ? "update_external_workspace_admissions"
                          : isConversationVerification
                            ? "begin_chatgpt_conversation_verification"
                            : isWorkspaceCatalogMutation
                              ? "update_workspace_catalog_entry"
                              : isGithubWorkflowMutation
                                ? GITHUB_CONTROL_AUDIT_ACTIONS.workflowEnablement
                                : isGithubManagedJobMutation
                                  ? GITHUB_CONTROL_AUDIT_ACTIONS.managedJobEnablement
                                  : isMcpServerMutation
                                    ? MCP_SERVER_MUTATION_AUDIT_ACTION
                                    : isAgentEnablementMutation
                                      ? AGENT_ENABLEMENT_AUDIT_ACTION
                                      : "autodev_operation",
                    resource: isChatgptGoalMutation
                        ? CHATGPT_GOALS_CONTROL_PATH
                        : isAdmissionsMutation
                          ? "/control/mcp-gateway/external-workspaces"
                          : isConversationVerification
                            ? "/control/operations/begin-chatgpt-conversation-verification"
                            : isWorkspaceCatalogMutation
                              ? workspaceId
                                  ? workspaceCatalogEntryAuditResource(workspaceId)
                                  : "/control/operations/update-workspace-catalog-entry"
                              : isGithubMutation || isMcpServerMutation || isAgentEnablementMutation
                                ? (record.resource ??
                                  (isMcpServerMutation
                                      ? MCP_SERVER_MUTATION_AUDIT_RESOURCE
                                      : isAgentEnablementMutation
                                        ? AGENT_ENABLEMENT_AUDIT_RESOURCE
                                        : `/control/operations/${record.operation}`))
                                : record.operation,
                    outcome: record.outcome,
                    changes:
                        isChatgptGoalMutation ||
                        isAdmissionsMutation ||
                        isConversationVerification ||
                        isWorkspaceCatalogMutation ||
                        isGithubMutation ||
                        isMcpServerMutation ||
                        isAgentEnablementMutation
                            ? null
                            : record.outcome === "ok"
                              ? { operation: record.operation }
                              : null,
                    ...(reason !== undefined && { reason })
                });
            }
        });
    }
    const mcpToolInventoryMatch = MCP_TOOL_INVENTORY_PATH.exec(pathname);
    if (mcpToolInventoryMatch) return isMcpToolInventoryRoute(request, response, actor, method, pathname, mcpToolInventoryMatch[1]!, options);
    if (pathname === CHATGPT_TUNNEL_CONTROL_PATH) return isChatgptTunnelRoute(request, response, actor, method, options);
    if (
        (await isWorkspaceVisualPlaytestTargetsRoute(request, response, pathname, actor, options)) ||
        (await isWorkspacePlaytestingApprovalRoute(request, response, pathname, actor, options)) ||
        (await isPlaytestingHumanStudyRoute(request, response, pathname, actor, options)) ||
        (await isPlaytestingRunControlRoute(request, response, pathname, actor, options)) ||
        (await isPlaytestingRoute(request, response, pathname, actor, options))
    )
        return true;
    if (await isHandleMutationOnlyRoute(request, response, method, pathname, actor)) {
        return true;
    }
    const modelMatch = MODEL_PATH.exec(pathname);
    if (modelMatch) return isModelRoute(request, response, actor, method, pathname, modelMatch[1]!.toLowerCase(), modelMatch[2]!);
    const agentMatch = AGENT_DETAIL_PATH.exec(pathname);
    if (agentMatch) return isAgentDetailRoute(request, response, actor, method, pathname, agentMatch[1]!.toLowerCase(), options);
    if (await isReadOnlyCollection(pathname, method, response, actor, options)) return true;
    auditRejectedRequest(request, method, pathname, "unknown_control_resource", actor);
    sendControlError(response, 404, "autodev_control_api_unknown_path", "Unknown Control API path.");
    return true;
}
export { warmupDefaultPlaytestingRepository } from "./playtesting.ts";
