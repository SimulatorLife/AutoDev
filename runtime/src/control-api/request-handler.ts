import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import path from "node:path";

import {
    buildReconciliationView,
    type ControlApiMcpAppliedServer,
    type ControlApiMcpDeclaredServer,
    CONTROL_API_OPERATIONS_PATH,
    type ControlApiProviderModelDiscovery,
    isAntigravityProvider,
    isSelectableProviderModelDiscovery,
    LOCAL_CONTROL_API_ACTOR,
    PROVIDER_ROLES,
    type ProviderRole,
    type ProviderRoleAssignment,
    type ReconciliationDiff,
    type ReconciliationEvidence,
    type ReconciliationView
} from "@simulatorlife/autodev-core";
import {
    auditEnvelopesToHistory,
    ConfigRepository,
    type EvaluationRepository,
    getDefaultRestrictedHumanResponseRepository,
    PlaytestRepository,
    type RestrictedHumanResponseRepository,
    RuleSyncRepository,
    WorkspacePlaytestApprovalRepository,
    type WorkspaceVisualPlaytestTargetRepository
} from "@simulatorlife/autodev-data";
import { parseRuleSyncFrontmatter } from "@simulatorlife/autodev-data/rulesync-parser";
import { readInstalledMcpGatewayConfig } from "@simulatorlife/autodev-runtime/platform";
import { isPlainRecord } from "./mcp-applied.ts";
import { controlApiProviderHealth } from "./provider-health.ts";
import { CONTROL_API_PROVIDERS_PATH } from "./provider-path.ts";
import { persistRoutingPolicy, serializeRouterStateMutation } from "../router/state-mutation.ts";
import { ROUTES, ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { claudeModelAlias } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import { readRuntimeSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { MCP_SERVER_COMMANDS, WEB_FETCH_TOOL, WEB_SEARCH_TOOL } from "@simulatorlife/autodev-runtime/shared/tool-names";

import { PlaytestSessionContextError, type PlaytestRunControl } from "../playtesting/run-control.ts";
import { createPlaytestingOperationOptions } from "../playtesting/mcp-main.ts";
import { getDefaultPlaytestRunControl } from "../playtesting/run-control-service.ts";
import { errorBody, sendJson } from "../router/proxy.ts";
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
import { didHandleAutoDevelopmentOperationsRequest } from "./operations.ts";
import { getControlApiProviderModelDiscoverySnapshot, providerCatalogPath } from "./model-catalog.ts";
import { createAutoDevelopmentCli } from "../operations/autodev.ts";
import { providerMutationReconciliation } from "./provider-reconciliation.ts";
import {
    auditMutation,
    findLatestAuditFor,
    getOperationHistory,
    historyForResource,
    latestAuditEvidence,
    type ControlApiRole
} from "./operation-audit.ts";

export const CONTROL_API_BASE = "/control";
export const CONTROL_API_PATHS = {
    providers: CONTROL_API_PROVIDERS_PATH,
    mcps: "/control/mcps",
    workspaces: "/control/workspaces",
    playtesting: "/control/playtesting",
    playtestingReadiness: "/control/playtesting/readiness",
    playtestingInitialization: "/control/playtesting/initialize",
    operations: CONTROL_API_OPERATIONS_PATH
} as const;

const PLAYTESTING_CAPABILITIES_PATH = `${CONTROL_API_PATHS.playtesting}/capabilities`;
const PLAYTESTING_RUNS_PATH = `${CONTROL_API_PATHS.playtesting}/runs`;
const PLAYTEST_SERVICE_NOT_MATCHED = { kind: "not-matched" } as const;

const DEFAULT_REPO_ROOT = resolveRuntimeSourceRoot(import.meta.dirname, process.env.AUTODEV_REPO_ROOT);

const ACTOR_ID_PATTERN = /^[A-Za-z0-9@._:+-]{1,128}$/u;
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
  In-process seam for authenticated dispatcher tests; requests cannot provide
  or override this factory.
  */
    readonly operationsCliFactory?: (environment: NodeJS.ProcessEnv, actor: ControlApiActor) => ReturnType<typeof createAutoDevelopmentCli>;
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
    const playtestingOptions = createPlaytestingOperationOptions({
        environment,
        overrides: {
            sessionProvider,
            playtestRunControl: requestOptions.playtestingRunControl ?? null,
            capabilityActor: { actor: actor.actor, role: actor.role },
            ...(requestOptions.workspacePlaytestApprovalRepository !== undefined && {
                approvalRepository: requestOptions.workspacePlaytestApprovalRepository
            }),
            ...(requestOptions.workspaceVisualPlaytestTargetRepository !== undefined && {
                capabilityVisualTargetRepository: requestOptions.workspaceVisualPlaytestTargetRepository
            }),
            readWorkspaceCatalog: () => workspaceConfig.readWorkspaceCatalog()
        }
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
        const operations = options.operationsCliFactory
            ? options.operationsCliFactory(environment, actor)
            : controlApiOperationsCli(environment, actor, options);
        return didHandleAutoDevelopmentOperationsRequest(request, response, pathname, actor, {
            cli: operations,
            fetch: (forwardedRequest) => operations.fetch(forwardedRequest),
            audit: (record) => {
                auditMutation({
                    actor: record.actor.actor,
                    actorVerified: true,
                    role: record.actor.role,
                    action: record.action ?? "autodev_operation",
                    resource: record.resource ?? record.operation,
                    ...(record.workspaceId !== undefined && { workspaceId: record.workspaceId }),
                    outcome: record.outcome,
                    changes: record.changes !== undefined ? record.changes : record.outcome === "ok" ? { operation: record.operation } : null,
                    ...((record.reason ?? (record.outcome === "ok" ? undefined : record.outcome)) !== undefined && {
                        reason: record.reason ?? record.outcome
                    })
                });
            }
        });
    }
    if (
        (await isPlaytestingHumanStudyRoute(request, response, pathname, actor, options)) ||
        (await isPlaytestingRunControlRoute(request, response, pathname, actor, options)) ||
        (await isPlaytestingRoute(request, response, pathname, actor, options))
    )
        return true;
    auditRejectedRequest(request, method, pathname, "unknown_control_resource", actor);
    sendControlError(response, 404, "autodev_control_api_unknown_path", "Unknown Control API path.");
    return true;
}
export { warmupDefaultPlaytestingRepository } from "./playtesting.ts";
