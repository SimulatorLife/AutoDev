import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { CONTROL_API_OPERATIONS_PATH, CONTROL_API_PLAYTESTING_SERVICE_ROLES, type ControlApiActor } from "@simulatorlife/autodev-core";
import { ConfigRepository, type EvaluationRepository } from "@simulatorlife/autodev-data";
import { readRuntimeSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { createAutoDevelopmentControlCli } from "../operations/control-api.ts";
import { PLAYTEST_EPISODE_TOOLS_PATH, type PlaytestEpisodeToolRegistry } from "../playtesting/episode-tools/episode-tool-registry.ts";
import { createPlaytestingOperationOptions } from "../playtesting/mcp-main.ts";
import { type PlaytestRunControl, PlaytestSessionContextError } from "../playtesting/run-control.ts";
import { getDefaultPlaytestEpisodeToolRegistry, getDefaultPlaytestRunControl } from "../playtesting/run-control-service.ts";
import { errorBody, sendJson } from "../router/proxy.ts";
import { isExactBearerHeader, readExactAuthorizationHeader } from "../shared/bearer-credential.ts";
import {
    authorizeControlApiRequest,
    CONTROL_API_BEARER_HEADER_POLICY,
    controlApiActorClaim,
    getControlApiAvailability,
    isControlApiActorId
} from "../shared/control-api-authorization.ts";
import { auditMutation } from "./operation-audit.ts";
import { didHandleAutoDevelopmentOperationsRequest } from "./operations.ts";
import { didHandlePlaytestingControlApiRequest, doesWorkspaceExist, type PlaytestingControlRepository } from "./playtesting.ts";
import { handlePlaytestEpisodeToolRequest } from "./playtesting-episode-tools.ts";
import { PLAYTEST_PROCESS_SESSION_HEADER, resolvePlaytestingSessionContext } from "./playtesting-session-context.ts";
import { readControlApiRoutingView } from "./routing-view.ts";
import { readRouterRuntimeStatus } from "./runtime-status.ts";

export type { ControlApiActor, ControlApiAuthorization, ControlApiAvailability, ControlApiConfig } from "@simulatorlife/autodev-core";

const CONTROL_API_BASE = "/control";
export const CONTROL_API_PATHS = {
    playtesting: "/control/playtesting",
    operations: CONTROL_API_OPERATIONS_PATH
} as const;

const PLAYTESTING_OPERATIONS_PATH = `${CONTROL_API_OPERATIONS_PATH}/playtesting/`;
const PLAYTEST_SERVICE_NOT_MATCHED = { kind: "not-matched" } as const;

const DEFAULT_REPO_ROOT = resolveRuntimeSourceRoot(import.meta.dirname, process.env.AUTODEV_REPO_ROOT);

const CONTROL_VARY_HEADER = "Authorization, X-AutoDev-Actor";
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
    /**
  Must be the same Runtime run-control instance exposed by the MCP facade.
  */
    readonly playtestingRunControl?: PlaytestRunControl;
    /**
  Must be the same registry the run owner opens episodes in.
  */
    readonly playtestEpisodeTools?: PlaytestEpisodeToolRegistry;
    /**
  In-process seam for authenticated dispatcher tests; requests cannot provide
  or override this factory.
  */
    readonly operationsCliFactory?: (environment: NodeJS.ProcessEnv, actor: ControlApiActor) => ReturnType<typeof createAutoDevelopmentControlCli>;
}

function sendControlError(response: ServerResponse, status: number, code: string, message: string): void {
    sendJson(response, status, errorBody(message, "autodev_control_api_error", { code }), {
        "cache-control": "no-store",
        vary: CONTROL_VARY_HEADER
    });
}

function isMethodChangesState(method: string): boolean {
    return ["PATCH", "POST", "PUT", "DELETE"].includes(method);
}

function auditRejectedRequest(request: IncomingMessage, method: string, pathname: string, reason: string, actor?: ControlApiActor): void {
    if (!isMethodChangesState(method)) return;
    auditMutation({
        actor: actor?.actor ?? controlApiActorClaim(request),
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

function authorizePlaytestingService(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string
): { readonly kind: "not-matched" } | { readonly kind: "denied" } | { readonly kind: "authorized"; readonly actor: ControlApiActor } {
    if (!pathname.startsWith(PLAYTESTING_OPERATIONS_PATH)) return PLAYTEST_SERVICE_NOT_MATCHED;

    const authorization = readExactAuthorizationHeader(request, { headerPolicy: CONTROL_API_BEARER_HEADER_POLICY });
    if (authorization === null) return PLAYTEST_SERVICE_NOT_MATCHED;
    const configuredRole = process.env.AUTODEV_PLAYTEST_CONTROL_API_ROLE?.trim();
    const playtestingServiceRole = CONTROL_API_PLAYTESTING_SERVICE_ROLES.find((role) => role === configuredRole);
    const configuredToken =
        process.env.AUTODEV_PLAYTEST_CONTROL_API_TOKEN?.trim() || readRuntimeSecret("AUTODEV_PLAYTEST_CONTROL_API_TOKEN", process.env) || "";
    if (!configuredToken || !playtestingServiceRole || !isExactBearerHeader(authorization, configuredToken)) {
        return PLAYTEST_SERVICE_NOT_MATCHED;
    }
    const actor = process.env.AUTODEV_PLAYTEST_CONTROL_API_ACTOR?.trim() || "autodev-playtesting-runtime";
    if (!isControlApiActorId(actor)) {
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
            playtestingServiceRole
        }
    };
}

function actorForControlRequest(request: IncomingMessage, response: ServerResponse, method: string, pathname: string): ControlApiActor | null {
    const scoped = authorizePlaytestingService(request, response, pathname);
    if (scoped.kind === "denied") return null;
    if (scoped.kind === "authorized") return scoped.actor;
    return authorizeRequest(request, response, method, pathname);
}

/**
Everything about an actor that decides what it may do. A cached CLI is bound
to one actor, so two actors that differ in any of this never share one: a
scoped service credential can carry the same name and role as a person.
*/
function actorAuthority(actor: ControlApiActor): readonly unknown[] {
    return [actor.actor, actor.role, actor.hostAdmin === true, actor.playtestingService === true, actor.playtestingServiceRole ?? null];
}

type CachedAutoDevelopmentCli = {
    readonly configuration: string;
    readonly cli: ReturnType<typeof createAutoDevelopmentControlCli>;
};

const autoDevelopmentCliByCoordinator = new Map<string, CachedAutoDevelopmentCli>();

function controlApiOperationsCli(
    environment: NodeJS.ProcessEnv,
    actor: ControlApiActor,
    requestOptions: ControlApiRequestOptions
): ReturnType<typeof createAutoDevelopmentControlCli> {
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
                requiresSessionHeader: actor.playtestingService === true,
                ...(actor.playtestingService && { trustedSessionRole: actor.playtestingServiceRole ?? "" })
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
            playtestRunControl: requestOptions.playtestingRunControl ?? getDefaultPlaytestRunControl(),
            readWorkspaceCatalog: () => workspaceConfig.readWorkspaceCatalog()
        }
    });
    const options = {
        environment,
        operatorActor,
        fullDiagnosticsAccess: actor.playtestingService !== true,
        readRoutingView: () => readControlApiRoutingView(Date.now()),
        readRuntimeStatus: () => readRouterRuntimeStatus(environment),
        ...(requestOptions.evaluationRepository !== undefined && { evaluationRepository: requestOptions.evaluationRepository }),
        playtestingOptions,
        hostAdminMcp: actor.hostAdmin === true
    };
    if (!coordinatorSession || requestOptions.evaluationRepository !== undefined) return createAutoDevelopmentControlCli(options);

    const config = createHash("sha256")
        .update(
            JSON.stringify([
                environment.AUTODEV_AGENT_ROLE ?? "",
                environment.AUTODEV_MCP_WORKSPACE ?? "",
                environment.AUTODEV_INTERNAL_REPO_ROOT ?? "",
                environment.CODEX_HOME ?? "",
                environment.HOME ?? "",
                environment.XACPX_ORCHESTRATION_SOCKET ?? "",
                environment.AUTODEV_XACPX_ORCHESTRATION_SOCKET ?? "",
                actorAuthority(actor)
            ])
        )
        .digest("hex");
    const cached = autoDevelopmentCliByCoordinator.get(coordinatorSession);
    if (cached?.configuration === config) return cached.cli;

    const cli = createAutoDevelopmentControlCli(options);
    autoDevelopmentCliByCoordinator.set(coordinatorSession, { configuration: config, cli });
    return cli;
}

export async function didHandleControlApiRequest(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    options: ControlApiRequestOptions = {}
): Promise<boolean> {
    if (!pathname.startsWith(CONTROL_API_BASE + "/")) return false;
    if (pathname === PLAYTEST_EPISODE_TOOLS_PATH) {
        // An episode capability is the only credential this route takes, and
        // it opens no other route.
        await handlePlaytestEpisodeToolRequest(request, response, options.playtestEpisodeTools ?? getDefaultPlaytestEpisodeToolRegistry());
        return true;
    }
    const method = request.method ?? "GET";
    const actor = actorForControlRequest(request, response, method, pathname);
    if (!actor) return true;
    if (pathname === CONTROL_API_OPERATIONS_PATH || pathname.startsWith(CONTROL_API_OPERATIONS_PATH + "/")) {
        const repositoryRoot = options.repositoryRoot ?? DEFAULT_REPO_ROOT;
        // Each Router worker answers from its own XACPX server, and a replaced
        // worker keeps its coordinators' journals until it retires. The worker
        // is therefore part of this coordinator's identity.
        const coordinatorSession = `control-api-${createHash("sha256")
            .update(JSON.stringify([process.env.AUTODEV_ROUTER_WORKER_GENERATION ?? "", actorAuthority(actor)]))
            .digest("hex")
            .slice(0, 32)}`;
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
            forwardTrustedPlaytestingSession: actor.playtestingService === true,
            audit: (record) => {
                auditMutation({
                    actor: record.actor.actor,
                    actorVerified: true,
                    role: record.actor.role,
                    hostAdmin: record.actor.hostAdmin === true,
                    action: record.action ?? "autodev_operation",
                    resource: record.resource ?? record.operation,
                    ...(record.workspaceId !== undefined && { workspaceId: record.workspaceId }),
                    outcome: record.outcome,
                    changes: record.changes === undefined ? (record.outcome === "ok" ? { operation: record.operation } : null) : record.changes,
                    ...((record.reason ?? (record.outcome === "ok" ? undefined : record.outcome)) !== undefined && {
                        reason: record.reason ?? record.outcome
                    })
                });
            }
        });
    }
    if (await isPlaytestingRoute(request, response, pathname, actor, options)) return true;
    auditRejectedRequest(request, method, pathname, "unknown_control_resource", actor);
    sendControlError(response, 404, "autodev_control_api_unknown_path", "Unknown Control API path.");
    return true;
}
export { warmupDefaultPlaytestingRepository } from "./playtesting.ts";
