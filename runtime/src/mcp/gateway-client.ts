/**
The gateway-facing adapter every local MCP client launches (through
`run-autodev-mcp.sh <server>`): it serves one AutoDev MCP server over stdio
and relays it to that role's surface on the shared MCP gateway.

Clients with only static, global MCP registration (Codex, Claude Code, the
CLIs) cannot say which workspace they run in. The adapter can: the client
starts it in its launch directory, so the Runtime admits that directory as
the workspace (`session-grant.ts`) and signs a grant for it, unless the
Runtime that launched the client already handed it one (an ACP session's
grant, in `AUTODEV_MCP_GRANT`). Every relayed call carries the grant; the
gateway runs it in backends confined to that workspace. Nothing else about
the traffic changes, so the client sees the server's own name and tools.
*/
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
    InitializeResultSchema,
    isInitializeRequest,
    type JSONRPCMessage,
    type JSONRPCRequest,
    type RequestId
} from "@modelcontextprotocol/sdk/types.js";
import { isRecord, safeAutoDevelopmentSessionId } from "@simulatorlife/autodev-core";
import { autodevHome, resolveAutodevConfigDirectory } from "@simulatorlife/autodev-data";
import {
    isUserControlledProjectDirectory,
    MAX_PROJECT_RESOLUTION_PATHS,
    ObservedProjectCatalogBusyError,
    physicalProjectDirectoryIdentity,
    type ProjectDirectoryIdentity,
    type ProjectIdentity,
    recordProjectObservation,
    resolveProjectIdentities
} from "@simulatorlife/autodev-data/workspaces";

import { isEntryPoint } from "../shared/entry-point.ts";
import { errorMessage } from "../shared/error-message.ts";
import { readLocalAdmission } from "../shared/local-admission.ts";
import { writeErrorLine } from "../shared/output.ts";
import { issueLaunchGrant, localSurfaceUrl } from "./gateway-admission.ts";
import { remoteTransportErrorMessage } from "./remote-transport.ts";
import {
    admitWorkspace,
    MCP_ATTRIBUTION_CONTEXT_META_KEY,
    SESSION_GRANT_META_KEY,
    SESSION_GRANT_TTL_MS,
    verifySessionAttributionContext,
    verifySessionGrant,
    workspaceAdmissionBoundaries
} from "./session-grant.ts";
import { discoverManagedMcpToolNames } from "./tool-inventory.ts";

/**
A grant the launching Runtime issued for this session.
*/
export const MCP_GRANT_ENV = "AUTODEV_MCP_GRANT";
export const MCP_ATTRIBUTION_CONTEXT_ENV = "AUTODEV_MCP_ATTRIBUTION_CONTEXT";
// A root client (one no Runtime launched) acts as the orchestrator.
const ROOT_ROLE = "orchestrator";
const RENEW_BEFORE_EXPIRY_MS = 60 * 60 * 1000;
// A gateway that does not answer a renewed initialization in this long is
// reported to the waiting call instead of holding every later one.
const SESSION_RENEWAL_TIMEOUT_MS = 10_000;
const ROOTS_LIST_TIMEOUT_MS = 5000;
const ROOTS_REQUEST_ID_PREFIX = "autodev-roots-";
const MAX_OBSERVATION_ATTEMPTS = 128;
const OBSERVATION_RETRY_DELAYS_MS = [50, 100, 200] as const;
const OBSERVATION_DO_NOT_RETRY = "do-not-retry";
const CANCELLED_NOTIFICATION_METHOD = "notifications/cancelled";

export interface GatewayClientContext {
    readonly server: string;
    readonly env: NodeJS.ProcessEnv;
    readonly cwd: string;
}

/**
The transport callbacks the MCP SDK's Transport contract defines.
*/
interface TransportCallbacks {
    readonly onclose?: () => void;
    readonly onerror?: (error: Error) => void;
    readonly onmessage?: (message: JSONRPCMessage) => void;
}

interface ResolvedGatewaySurface {
    readonly home: string;
    readonly codexHome: string;
    readonly url: URL;
    readonly key: string;
    readonly role: string;
    readonly handedOver?: string;
    readonly handedOverWorkspace?: string;
    readonly attributionContext?: string;
    readonly threadSession?: string;
}

interface RenewableWorkspaceGrant {
    readonly workspace: string;
    readonly identity: ProjectDirectoryIdentity | null;
    readonly grant: () => string;
}

/**
The exact scope resolved for one forwarded request, captured before an await
can let another Roots selection replace it.
*/
interface ScopedGrant {
    readonly token: string | null;
    readonly workspace?: string;
    readonly identity?: ProjectDirectoryIdentity | null;
    readonly rootsGeneration?: number;
    readonly observation?: LocalProjectObservation;
}

/**
The actual Roots response (or genuine no-Roots launch selection). This is
bound to one local admission, not an external nomination or guessed project.
*/
interface LocalObservationRoot {
    readonly reportedPath: string;
    readonly workspace: string;
    readonly identity: ProjectDirectoryIdentity;
    readonly project: ProjectIdentity;
}

interface LocalProjectObservation {
    readonly candidates: readonly LocalObservationRoot[];
}

function currentWorkspaceIdentity(workspace: string): ProjectDirectoryIdentity | null {
    try {
        return realpathSync(workspace) === workspace ? physicalProjectDirectoryIdentity(workspace) : null;
    } catch {
        return null;
    }
}

function isSameWorkspaceIdentity(left: ProjectDirectoryIdentity | null | undefined, right: ProjectDirectoryIdentity | null | undefined): boolean {
    return left != null && right != null && left.device === right.device && left.inode === right.inode;
}

function scopedGrant(grant: RenewableWorkspaceGrant | undefined, rootsGeneration?: number, observation?: LocalProjectObservation): ScopedGrant {
    if (!grant) return { token: null };
    return {
        token: grant.grant(),
        workspace: grant.workspace,
        identity: grant.identity,
        ...(rootsGeneration !== undefined && { rootsGeneration }),
        ...(observation !== undefined && { observation })
    };
}

function resolveGatewaySurface(context: GatewayClientContext): ResolvedGatewaySurface {
    const home = context.env.HOME?.trim() || homedir();
    const codexHome = context.env.CODEX_HOME?.trim() || path.join(home, ".codex");
    const admission = readLocalAdmission(codexHome);
    if (!admission) throw new Error("The AutoDev MCP gateway is not installed; run `pnpm run install:autodev`.");
    const handedOver = context.env[MCP_GRANT_ENV]?.trim();
    const handedOverClaims = handedOver ? verifySessionGrant(admission.secret, handedOver) : null;
    const role = handedOver ? (handedOverClaims?.role ?? null) : context.env.AUTODEV_AGENT_ROLE?.trim() || ROOT_ROLE;
    if (!role) throw new Error(`${MCP_GRANT_ENV} is not a valid session grant.`);
    const url = localSurfaceUrl(codexHome, role, context.server);
    if (!url) throw new Error("The AutoDev MCP gateway has no installed state.");
    if (handedOver) {
        const attributionToken = context.env[MCP_ATTRIBUTION_CONTEXT_ENV]?.trim();
        const attributionContext =
            attributionToken && verifySessionAttributionContext(admission.secret, attributionToken, handedOver) ? attributionToken : undefined;
        return {
            home,
            codexHome,
            url,
            key: admission.key,
            role,
            handedOver,
            handedOverWorkspace: handedOverClaims!.workspace,
            ...(attributionContext && { attributionContext })
        };
    }

    const threadSession =
        safeAutoDevelopmentSessionId(context.env.AUTODEV_SESSION_ID?.trim()) ??
        safeAutoDevelopmentSessionId(context.env.CODEX_THREAD_ID?.trim()) ??
        undefined;
    return {
        home,
        codexHome,
        url,
        key: admission.key,
        role,
        ...(threadSession && { threadSession })
    };
}

function isOrdinaryLocalSelection(context: GatewayClientContext, surface: ResolvedGatewaySurface): boolean {
    return (
        surface.role === ROOT_ROLE &&
        !surface.handedOver &&
        [
            "AUTODEV_AGENT_ROLE",
            "AUTODEV_SESSION_ID",
            "AUTODEV_MCP_WORKSPACE",
            MCP_GRANT_ENV,
            MCP_ATTRIBUTION_CONTEXT_ENV,
            "AUTODEV_XACPX_COORDINATOR_SESSION"
        ].every((name) => !context.env[name]?.trim())
    );
}

function isTrustedObservationConfig(context: GatewayClientContext, surface: ResolvedGatewaySurface): boolean {
    try {
        const runtimeHome = realpathSync(autodevHome(context.env, surface.home));
        const configRoot = realpathSync(resolveAutodevConfigDirectory(context.env, surface.home));
        return (
            configRoot === path.join(runtimeHome, "config") &&
            isUserControlledProjectDirectory(runtimeHome) &&
            isUserControlledProjectDirectory(configRoot)
        );
    } catch {
        return false;
    }
}

/**
Capture the current physical Roots, before forwarding can yield.
*/
function captureObservationRoots(
    candidates: readonly string[],
    protectedRoots: ReturnType<typeof workspaceAdmissionBoundaries>,
    context: GatewayClientContext,
    surface: ResolvedGatewaySurface
): LocalProjectObservation | null {
    if (!isTrustedObservationConfig(context, surface)) return null;
    const roots: Omit<LocalObservationRoot, "project">[] = [];
    try {
        for (const reportedPath of candidates) {
            // Missing/inaccessible candidates are ambiguous, not proof that
            // the selected first root is the only project.
            realpathSync(reportedPath);
            const admitted = admitWorkspace(reportedPath, protectedRoots);
            if ("refused" in admitted) continue;
            const identity = currentWorkspaceIdentity(admitted.workspace);
            if (!identity) return null;
            roots.push({ reportedPath, workspace: admitted.workspace, identity });
        }
        if (roots.length === 0) return null;
        const projects = resolveProjectIdentities(
            roots.map((root) => root.workspace),
            { environment: context.env, home: surface.home }
        );
        if (new Set(projects.map((project) => project.projectId)).size !== 1) return null;
        return { candidates: roots.map((root, index) => ({ ...root, project: projects[index]! })) };
    } catch {
        return null;
    }
}

function isSameObservedProject(left: ProjectIdentity, right: ProjectIdentity): boolean {
    return (
        left.projectId === right.projectId &&
        left.checkoutId === right.checkoutId &&
        left.projectRoot === right.projectRoot &&
        left.checkoutRoot === right.checkoutRoot
    );
}

/**
Best-effort local observation, after actual scoped forwarding. The Data
catalogue owns the only durable write and rechecks expected selection.
*/
function recordLocallySelectedProject(
    context: GatewayClientContext,
    surface: ResolvedGatewaySurface,
    scope: ScopedGrant
): "retry-busy" | "do-not-retry" {
    if (!scope.workspace || !scope.identity || !scope.observation) return OBSERVATION_DO_NOT_RETRY;
    try {
        if (!isOrdinaryLocalSelection(context, surface) || !isSameWorkspaceIdentity(scope.identity, currentWorkspaceIdentity(scope.workspace)))
            return OBSERVATION_DO_NOT_RETRY;
        const admission = readLocalAdmission(surface.codexHome);
        const claims = admission && admission.key === surface.key ? verifySessionGrant(admission.secret, scope.token) : null;
        if (
            !claims ||
            claims.workspace !== scope.workspace ||
            claims.role !== ROOT_ROLE ||
            claims.runtimeSession ||
            claims.parentCoordinator ||
            !isTrustedObservationConfig(context, surface)
        )
            return OBSERVATION_DO_NOT_RETRY;

        const protectedRoots = workspaceAdmissionBoundaries(surface.home, surface.codexHome, context.env);
        const options = { environment: context.env, home: surface.home };
        const selected = scope.observation.candidates.find(
            (candidate) => candidate.workspace === scope.workspace && isSameWorkspaceIdentity(candidate.identity, scope.identity)
        );
        if (!selected) return OBSERVATION_DO_NOT_RETRY;
        const expected = selected.project;
        const isAdmissibleDirectory = (directory: string): boolean => {
            const admitted = admitWorkspace(directory, protectedRoots);
            return "workspace" in admitted && admitted.workspace === directory && isUserControlledProjectDirectory(directory);
        };
        // Every physical and project identity captured before forwarding is
        // still the same. A Git marker can redirect while the checkout's
        // directory inode remains unchanged.
        const currentProjects = resolveProjectIdentities(
            scope.observation.candidates.map((candidate) => candidate.workspace),
            options
        );
        for (const [index, candidate] of scope.observation.candidates.entries()) {
            const admitted = admitWorkspace(candidate.reportedPath, protectedRoots);
            if (
                "refused" in admitted ||
                admitted.workspace !== candidate.workspace ||
                !isSameWorkspaceIdentity(candidate.identity, currentWorkspaceIdentity(candidate.workspace)) ||
                !isAdmissibleDirectory(candidate.workspace) ||
                !isSameObservedProject(candidate.project, currentProjects[index]!)
            )
                return OBSERVATION_DO_NOT_RETRY;
        }
        if (!isAdmissibleDirectory(scope.workspace) || !isAdmissibleDirectory(expected.checkoutRoot) || !isAdmissibleDirectory(expected.projectRoot))
            return OBSERVATION_DO_NOT_RETRY;
        recordProjectObservation(scope.workspace, options, {
            isCanonicalProjectRootAdmissible: isAdmissibleDirectory,
            expectedSelection: { directory: scope.workspace, identity: scope.identity, project: expected }
        });
    } catch (error) {
        if (error instanceof ObservedProjectCatalogBusyError) return "retry-busy";
        // Never leak paths or interfere with the admitted tool result.
        writeErrorLine("autodev mcp: local project observation was not confirmed. Ordinary tools remain available.");
    }
    return OBSERVATION_DO_NOT_RETRY;
}

function createRenewableWorkspaceGrant(
    context: GatewayClientContext,
    surface: ResolvedGatewaySurface,
    launchDirectory: string
): RenewableWorkspaceGrant {
    const issued = issueLaunchGrant({
        env: context.env,
        launchDirectory,
        role: surface.role,
        ...(surface.threadSession && { session: surface.threadSession, runtimeSession: false })
    });
    let grant = issued.grant;
    let expiresAt = Date.now() + SESSION_GRANT_TTL_MS;
    return {
        workspace: issued.workspace,
        identity: currentWorkspaceIdentity(issued.workspace),
        grant: () => {
            if (expiresAt - Date.now() < RENEW_BEFORE_EXPIRY_MS) {
                grant = issued.renew();
                expiresAt = Date.now() + SESSION_GRANT_TTL_MS;
            }
            return grant;
        }
    };
}

/**
Where this client's calls go and the grant they carry. A grant handed over by
the launching Runtime is used as is; otherwise the launch directory is
admitted and a renewable grant is signed for it.
*/
export function resolveGatewayClient(context: GatewayClientContext): {
    url: URL;
    key: string;
    role: string;
    grant: () => string;
    attributionContext?: string;
} {
    const surface = resolveGatewaySurface(context);
    if (surface.handedOver) {
        const handedOver = surface.handedOver;
        return {
            url: surface.url,
            key: surface.key,
            role: surface.role,
            grant: () => handedOver,
            ...(surface.attributionContext && { attributionContext: surface.attributionContext })
        };
    }
    const issued = createRenewableWorkspaceGrant(context, surface, context.env.AUTODEV_MCP_WORKSPACE?.trim() || context.cwd);
    return {
        url: surface.url,
        key: surface.key,
        role: surface.role,
        grant: issued.grant
    };
}

/**
The MCP SDK's Transport contract reports through callback properties rather
than EventTarget events, so the handlers are installed as properties.
*/
function installTransportCallbacks(transport: Transport, callbacks: TransportCallbacks): void {
    Object.assign(transport, callbacks);
}

class WorkspaceAdmissionError extends Error {}

function missingWorkspaceHandoffMessage(launchRefusal?: string): string {
    const refusal = launchRefusal ?? "AutoDev MCP is unavailable here: no admissible workspace root was provided.";
    return `${refusal} The selected project was not provided through MCP Roots; set this server's working directory to the selected project or expose its file root.`;
}

function isScopedMessage(message: JSONRPCMessage): boolean {
    if (!("method" in message)) return false;
    // A tool listing is scoped too: a server's tools may depend on the
    // admitted workspace (Commands lists that workspace's own profile).
    const scopedRequest =
        "id" in message && (message.method === "tools/call" || message.method === "tools/list" || message.method.startsWith("tasks/"));
    return scopedRequest || message.method === CANCELLED_NOTIFICATION_METHOD;
}

function parseRootWorkspacePaths(result: unknown): string[] {
    if (!isRecord(result) || !Array.isArray(result.roots)) return [];
    const paths: string[] = [];
    for (const entry of result.roots) {
        if (!isRecord(entry) || typeof entry.uri !== "string" || !entry.uri.startsWith("file:")) continue;
        try {
            paths.push(fileURLToPath(entry.uri));
        } catch {
            // Ignore malformed file URIs reported by a client.
        }
    }
    return paths;
}

/**
Attach the grant to tool listings, tool calls, task requests and
cancellation notifications so the gateway resolves the same scope for
discovery, execution and cancellation.
*/
export function withGrant(message: JSONRPCMessage, grant: string, attributionContext?: string): JSONRPCMessage {
    if (!isScopedMessage(message) || !("method" in message)) {
        return message;
    }
    const parameters = isRecord(message.params) ? message.params : {};
    const meta = isRecord(parameters._meta) ? parameters._meta : {};
    const { [MCP_ATTRIBUTION_CONTEXT_META_KEY]: _callerAttributionContext, ...forwardedMeta } = meta;
    return {
        ...message,
        params: {
            ...parameters,
            _meta: {
                ...forwardedMeta,
                [SESSION_GRANT_META_KEY]: grant,
                ...(attributionContext && message.method === "tools/call" && { [MCP_ATTRIBUTION_CONTEXT_META_KEY]: attributionContext })
            }
        }
    } as JSONRPCMessage;
}

/**
The gateway no longer knows the session this transport opened: it answers a
request carrying an unknown `Mcp-Session-Id` with HTTP 404 (it restarted, or
reclaimed the session). The request was refused at session lookup, before
any backend saw it.
*/
function isExpiredSession(transport: StreamableHTTPClientTransport, error: unknown): boolean {
    return transport.sessionId !== undefined && error instanceof StreamableHTTPError && error.code === 404;
}

/**
The gateway does not publish this server for this role.

The gateway publishes one surface per role and server, and only for the
servers that role's contract grants. A client that asks for one the role does
not hold is refused at the surface, which is a fact about the role's
contract rather than a transport failure, so it is reported as one. A server
the role does hold can still be unpublished because the gateway cannot serve
it -- a backend whose credential is missing is omitted rather than served
without one -- and the client cannot tell those two cases apart from the
status alone, so the message names both and points at the check that
distinguishes them.
*/
function unpublishedSurfaceFailure(context: GatewayClientContext, role: string, error: unknown): string | null {
    if (!(error instanceof StreamableHTTPError) || error.code !== 404 || !context.server) return null;
    return `The AutoDev MCP gateway does not publish '${context.server}' for role '${role}'. Either the role's contract does not grant this server, or the gateway cannot serve it (for example because a backend credential is missing). Run 'pnpm run install:autodev --check' to see which, and 'pnpm run install:autodev' after changing the MCP declaration or the execution contract.`;
}

/**
The protocol version an initialize result negotiated, if it is one.
*/
function negotiatedVersion(result: unknown): string | undefined {
    const parsed = InitializeResultSchema.safeParse(result);
    return parsed.success ? parsed.data.protocolVersion : undefined;
}

/**
Relay stdio to the gateway until either side closes.

The client initializes once for the life of its process, but the gateway's
session ends whenever the gateway restarts. When the gateway reports the
session expired, the adapter starts a new one as the Streamable HTTP
lifecycle requires: it resolves the gateway afresh, replays the client's own
initialization, and resends the refused message. The client keeps its
connection and never sees the renewal.
*/
export async function runGatewayClient(context: GatewayClientContext): Promise<void> {
    let surface = resolveGatewaySurface(context);
    let fixedGrant: RenewableWorkspaceGrant | undefined;
    let launchObservation: LocalProjectObservation | undefined;
    let launchRefusal: string | undefined;
    if (surface.handedOver) {
        const handedOver = surface.handedOver;
        const workspace = surface.handedOverWorkspace!;
        fixedGrant = { workspace, identity: currentWorkspaceIdentity(workspace), grant: () => handedOver };
    } else {
        const explicitWorkspace = context.env.AUTODEV_MCP_WORKSPACE?.trim();
        if (explicitWorkspace) {
            fixedGrant = createRenewableWorkspaceGrant(context, surface, explicitWorkspace);
        } else {
            try {
                const launchFallback = createRenewableWorkspaceGrant(context, surface, context.cwd);
                fixedGrant = launchFallback;
            } catch (error: unknown) {
                // Desktop/IDE hosts (e.g. Antigravity IDE, Claude Desktop) can
                // launch global MCP servers outside the selected project. Keep
                // discovery available on the catalogue backend; for scoped
                // requests, use an admitted MCP Root when the client advertises
                // Roots and use this launch directory only when Roots is unsupported.
                launchRefusal = errorMessage(error);
            }
        }
    }

    const local = new StdioServerTransport();
    let isStopping = false;
    let initializeRequest: JSONRPCRequest | undefined;
    let initializeId: RequestId | undefined;
    let renewal: Promise<void> | undefined;
    let canQueryRoots = false;
    let hasRootChangeNotifications = false;
    let rootsGrant: RenewableWorkspaceGrant | undefined;
    let isRootsGrantStale = true;
    let rootsLookup: Promise<ScopedGrant> | undefined;
    let rootsGeneration = 0;
    let rootsObservation: LocalProjectObservation | undefined;
    let isGatewayInitialized = false;
    let isClientInitialized = false;
    let pendingObservation: { readonly scope: ScopedGrant; readonly timer: ReturnType<typeof setTimeout> } | undefined;
    const attemptedObservations = new Set<string>();
    const cancelPendingObservation = (): void => {
        if (pendingObservation) clearTimeout(pendingObservation.timer);
        pendingObservation = undefined;
    };
    const isCurrentObservation = (scope: ScopedGrant): boolean => {
        if (isStopping || !isGatewayInitialized || !isClientInitialized || !scope.observation || !isOrdinaryLocalSelection(context, surface))
            return false;
        return scope.rootsGeneration === undefined
            ? !canQueryRoots && scope.observation === launchObservation
            : scope.rootsGeneration === rootsGeneration && scope.observation === rootsObservation && !isRootsGrantStale;
    };
    const observeAfterForward = (scope: ScopedGrant, message: JSONRPCMessage): void => {
        if (
            !("method" in message) ||
            !("id" in message) ||
            (message.method !== "tools/list" && message.method !== "tools/call") ||
            !scope.workspace ||
            !scope.identity ||
            !isCurrentObservation(scope)
        )
            return;
        const key = JSON.stringify([
            scope.workspace,
            scope.identity,
            scope.observation?.candidates.map((candidate) => ({
                workspace: candidate.workspace,
                identity: candidate.identity,
                projectId: candidate.project.projectId,
                checkoutId: candidate.project.checkoutId
            }))
        ]);
        if (
            attemptedObservations.has(key) ||
            pendingObservation?.scope.observation === scope.observation ||
            attemptedObservations.size >= MAX_OBSERVATION_ATTEMPTS
        )
            return;
        cancelPendingObservation();
        const schedule = (attempt: number, delayMs: number): void => {
            const owner = {
                scope,
                timer: setTimeout(() => {
                    if (pendingObservation !== owner) return;
                    pendingObservation = undefined;
                    if (!isCurrentObservation(scope)) return;
                    const isBusy = recordLocallySelectedProject(context, surface, scope);
                    if (isBusy) {
                        const retryDelay = OBSERVATION_RETRY_DELAYS_MS[attempt];
                        if (retryDelay !== undefined && isCurrentObservation(scope)) {
                            if (attempt === 0) writeErrorLine("autodev mcp: local project observation is waiting for another catalog writer.");
                            schedule(attempt + 1, retryDelay);
                            return;
                        }
                        writeErrorLine("autodev mcp: local project observation was not confirmed. Ordinary tools remain available.");
                    }
                    // Only definite prewrite contention can retry. Every
                    // attempt verifies the original scope and signed grant.
                    attemptedObservations.add(key);
                }, delayMs)
            };
            owner.timer.unref();
            pendingObservation = owner;
        };
        schedule(0, 0);
    };
    let nextLocalRequestId = 0;
    const pendingLocalRequests = new Map<
        RequestId,
        {
            readonly resolve: (value: unknown) => void;
            readonly reject: (error: Error) => void;
            readonly timer: ReturnType<typeof setTimeout>;
        }
    >();
    const { promise: closed, resolve: resolveClosed } = Promise.withResolvers<void>();
    const rejectPendingLocalRequests = (reason: string): void => {
        for (const [id, pending] of pendingLocalRequests) {
            clearTimeout(pending.timer);
            pending.reject(new Error(reason));
            pendingLocalRequests.delete(id);
        }
    };
    const stop = (): void => {
        isStopping = true;
        cancelPendingObservation();
        rejectPendingLocalRequests("The MCP client connection closed.");
        resolveClosed();
    };
    const sendLocal = (message: JSONRPCMessage): void => {
        if (isStopping) return;
        void Promise.try(() => local.send(message)).catch(stop);
    };
    const requestClientRoots = (): Promise<unknown> => {
        const id: RequestId = `${ROOTS_REQUEST_ID_PREFIX}${String(++nextLocalRequestId)}`;
        const deferred = Promise.withResolvers<unknown>();
        const timer = setTimeout(() => {
            pendingLocalRequests.delete(id);
            deferred.reject(new WorkspaceAdmissionError("The MCP client did not respond to roots/list in time."));
        }, ROOTS_LIST_TIMEOUT_MS);
        timer.unref();
        pendingLocalRequests.set(id, { resolve: deferred.resolve, reject: deferred.reject, timer });
        sendLocal({ jsonrpc: "2.0", id, method: "roots/list" });
        return deferred.promise;
    };
    const resolveRootsGrant = async (): Promise<ScopedGrant> => {
        if (!isRootsGrantStale && hasRootChangeNotifications && rootsGrant) {
            return scopedGrant(rootsGrant, rootsGeneration, rootsObservation);
        }
        if (rootsLookup) return rootsLookup;
        rootsObservation = undefined;
        cancelPendingObservation();
        const lookup = (async (): Promise<ScopedGrant> => {
            let generation = rootsGeneration;
            let result = await requestClientRoots();
            if (generation !== rootsGeneration) {
                generation = rootsGeneration;
                result = await requestClientRoots();
            }
            if (generation !== rootsGeneration) {
                throw new WorkspaceAdmissionError("The MCP client roots changed repeatedly while AutoDev was resolving its workspace.");
            }
            const candidates = parseRootWorkspacePaths(result);
            if (candidates.length === 0) {
                rootsGrant = undefined;
                isRootsGrantStale = true;
                throw new WorkspaceAdmissionError(missingWorkspaceHandoffMessage(launchRefusal));
            }
            const canObserve =
                isOrdinaryLocalSelection(context, surface) &&
                isRecord(result) &&
                Array.isArray(result.roots) &&
                result.roots.length === candidates.length &&
                candidates.length <= MAX_PROJECT_RESOLUTION_PATHS;
            const protectedRoots = workspaceAdmissionBoundaries(surface.home, surface.codexHome, context.env);
            let lastRefusal: string | undefined;
            for (const candidate of candidates) {
                const admitted = admitWorkspace(candidate, protectedRoots);
                if ("refused" in admitted) {
                    lastRefusal = admitted.refused;
                    continue;
                }
                if (rootsGrant?.workspace === admitted.workspace) {
                    rootsObservation = canObserve ? (captureObservationRoots(candidates, protectedRoots, context, surface) ?? undefined) : undefined;
                    isRootsGrantStale = false;
                    return scopedGrant(rootsGrant, rootsGeneration, rootsObservation);
                }
                const selectedGrant = createRenewableWorkspaceGrant(context, surface, admitted.workspace);
                rootsGrant = selectedGrant;
                rootsObservation = canObserve ? (captureObservationRoots(candidates, protectedRoots, context, surface) ?? undefined) : undefined;
                isRootsGrantStale = false;
                return scopedGrant(rootsGrant, rootsGeneration, rootsObservation);
            }
            rootsGrant = undefined;
            isRootsGrantStale = true;
            throw new WorkspaceAdmissionError(
                lastRefusal
                    ? `AutoDev MCP is unavailable here: ${lastRefusal}`
                    : "AutoDev MCP is unavailable here: no admissible workspace root was provided."
            );
        })();
        rootsLookup = lookup;
        try {
            return await lookup;
        } finally {
            if (rootsLookup === lookup) rootsLookup = undefined;
        }
    };
    const resolveMessageGrant = async (message: JSONRPCMessage): Promise<ScopedGrant> => {
        if (!isScopedMessage(message)) return { token: null };
        if ("method" in message && message.method === CANCELLED_NOTIFICATION_METHOD) {
            return scopedGrant(rootsGrant ?? fixedGrant);
        }
        const isToolListing = "method" in message && message.method === "tools/list";
        if (canQueryRoots && !surface.handedOver && !context.env.AUTODEV_MCP_WORKSPACE?.trim()) {
            if (isToolListing) {
                try {
                    return await resolveRootsGrant();
                } catch {
                    return { token: null };
                }
            }
            return resolveRootsGrant();
        }
        if (fixedGrant) {
            if (!canQueryRoots && !launchObservation && isGatewayInitialized && isClientInitialized && isOrdinaryLocalSelection(context, surface)) {
                launchObservation =
                    captureObservationRoots(
                        [context.cwd],
                        workspaceAdmissionBoundaries(surface.home, surface.codexHome, context.env),
                        context,
                        surface
                    ) ?? undefined;
            }
            return scopedGrant(fixedGrant, undefined, canQueryRoots ? undefined : launchObservation);
        }
        if (isToolListing) return { token: null };
        throw new WorkspaceAdmissionError(missingWorkspaceHandoffMessage(launchRefusal));
    };
    /**
  A transport whose events count only while it is the current upstream: a
  replaced one may still report its own closing.
  */
    const openUpstream = (onMessage: (message: JSONRPCMessage) => void): StreamableHTTPClientTransport => {
        const transport = new StreamableHTTPClientTransport(surface.url, {
            requestInit: {
                headers: { Authorization: `Bearer ${surface.key}` }
            }
        });
        installTransportCallbacks(transport, {
            onclose: () => {
                if (transport === upstream) stop();
            },
            onerror: (error) => {
                if (!isStopping && transport === upstream) {
                    // The client's own log is what an operator reads when a server
                    // never comes up, so it carries the same specific reason the
                    // client receives.
                    writeErrorLine(
                        `autodev mcp gateway: ${unpublishedSurfaceFailure(context, surface.role, error) ?? remoteTransportErrorMessage(error)}`
                    );
                }
            },
            onmessage: onMessage
        });
        return transport;
    };
    const relay = (message: JSONRPCMessage): void => {
        // Only the correlated initialize response can negotiate a version.
        if ("result" in message && message.id === initializeId) {
            const version = negotiatedVersion(message.result);
            if (version) {
                upstream.setProtocolVersion(version);
                isGatewayInitialized = true;
            }
            initializeId = undefined;
        }
        sendLocal(message);
    };
    let upstream = openUpstream(relay);
    const renewSession = async (expired: StreamableHTTPClientTransport, initialize: JSONRPCRequest): Promise<void> => {
        surface = resolveGatewaySurface(context);
        const initialized = Promise.withResolvers<JSONRPCMessage>();
        let isInitializing = true;
        const next = openUpstream((message) => {
            if (isInitializing && "id" in message && message.id === initialize.id) {
                isInitializing = false;
                initialized.resolve(message);
                return;
            }
            relay(message);
        });
        const deadline = setTimeout(() => {
            initialized.reject(new Error("The gateway did not renew the session."));
        }, SESSION_RENEWAL_TIMEOUT_MS);
        try {
            await next.start();
            await next.send(initialize);
            const reply = await initialized.promise;
            const version = "result" in reply ? negotiatedVersion(reply.result) : undefined;
            if (!version) {
                throw new Error("The gateway refused to renew the session.");
            }
            next.setProtocolVersion(version);
            await next.send({ jsonrpc: "2.0", method: "notifications/initialized" });
        } catch (error) {
            await next.close();
            throw error;
        } finally {
            clearTimeout(deadline);
        }
        upstream = next;
        // The gateway already dropped the session: there is nothing to DELETE.
        await expired.close();
    };
    const renew = async (expired: StreamableHTTPClientTransport, initialize: JSONRPCRequest): Promise<void> => {
        try {
            await renewSession(expired, initialize);
        } finally {
            renewal = undefined;
        }
    };
    const assertCurrentScope = (scope: ScopedGrant): void => {
        if (isStopping || (scope.rootsGeneration !== undefined && scope.rootsGeneration !== rootsGeneration)) {
            throw new WorkspaceAdmissionError("MCP Roots changed or the client closed before forwarding this request; retry explicitly.");
        }
    };
    const assertSameRefusedScope = (original: ScopedGrant, renewed: ScopedGrant): void => {
        if (
            (original.token === null) !== (renewed.token === null) ||
            (original.token !== null &&
                (original.workspace === undefined ||
                    original.workspace !== renewed.workspace ||
                    original.rootsGeneration !== renewed.rootsGeneration ||
                    !isSameWorkspaceIdentity(original.identity, renewed.identity) ||
                    !isSameWorkspaceIdentity(original.identity, currentWorkspaceIdentity(original.workspace))))
        )
            throw new WorkspaceAdmissionError(
                "The selected workspace changed or could not be verified while renewing the refused request; retry explicitly."
            );
    };
    const forward = async (message: JSONRPCMessage): Promise<void> => {
        await renewal;
        const scope = await resolveMessageGrant(message);
        const grant = scope.token;
        assertCurrentScope(scope);
        if (!grant && "method" in message && message.method === CANCELLED_NOTIFICATION_METHOD) {
            return;
        }
        const outbound = grant ? withGrant(message, grant, surface.attributionContext) : message;
        const transport = upstream;
        try {
            await transport.send(outbound);
            if (transport === upstream) observeAfterForward(scope, message);
        } catch (error) {
            if (!initializeRequest || !isExpiredSession(transport, error)) {
                throw error;
            }
            // A definitely refused request may not be repeated in another
            // checkout, even if its old transport never reached a backend.
            assertCurrentScope(scope);
            // Concurrent refusals share one renewal of the session they all used.
            if (upstream === transport) {
                renewal ??= renew(transport, initializeRequest);
                await renewal;
            }
            // The refused message never reached a backend, so sending it once
            // on the new session cannot repeat its effect.
            assertCurrentScope(scope);
            const renewed = await resolveMessageGrant(message);
            assertCurrentScope(renewed);
            assertSameRefusedScope(scope, renewed);
            const renewedGrant = renewed.token;
            if (!renewedGrant && "method" in message && message.method === CANCELLED_NOTIFICATION_METHOD) {
                return;
            }
            await upstream.send(renewedGrant ? withGrant(message, renewedGrant, surface.attributionContext) : message);
        }
    };
    const didHandlePrivateRootsResponse = (message: JSONRPCMessage): boolean => {
        if (!("id" in message) || "method" in message || message.id === undefined) return false;
        const pending = pendingLocalRequests.get(message.id);
        if (pending) {
            clearTimeout(pending.timer);
            pendingLocalRequests.delete(message.id);
            if ("error" in message) {
                pending.reject(new WorkspaceAdmissionError(message.error.message || "The MCP client rejected roots/list."));
            } else {
                pending.resolve(message.result);
            }
            return true;
        }
        // A timed-out private Roots response must not become a
        // foreign response on the upstream MCP connection.
        if (typeof message.id === "string" && message.id.startsWith(ROOTS_REQUEST_ID_PREFIX)) {
            const suffix = message.id.slice(ROOTS_REQUEST_ID_PREFIX.length);
            const sequence = Number(suffix);
            if (Number.isSafeInteger(sequence) && String(sequence) === suffix && sequence > 0 && sequence <= nextLocalRequestId) return true;
        }
        return false;
    };
    const invalidateRootsSelection = (): void => {
        rootsGeneration += 1;
        isRootsGrantStale = true;
        rootsObservation = undefined;
        cancelPendingObservation();
    };
    installTransportCallbacks(local, {
        onclose: stop,
        onerror: stop,
        onmessage: (message) => {
            if (isStopping || didHandlePrivateRootsResponse(message)) return;
            if (!("id" in message) && "method" in message && message.method === "notifications/roots/list_changed") {
                invalidateRootsSelection();
                return;
            }
            if (isInitializeRequest(message) && "id" in message) {
                invalidateRootsSelection();
                isGatewayInitialized = false;
                isClientInitialized = false;
                initializeRequest = message as JSONRPCRequest;
                initializeId = message.id as RequestId;
                const capabilities = isRecord(message.params) && isRecord(message.params.capabilities) ? message.params.capabilities : undefined;
                const rootsCapability = capabilities && isRecord(capabilities.roots) ? capabilities.roots : undefined;
                canQueryRoots = rootsCapability !== undefined;
                hasRootChangeNotifications = rootsCapability?.listChanged === true;
            }
            if (isGatewayInitialized && "method" in message && message.method === "notifications/initialized") isClientInitialized = true;
            // A synchronous grant-renewal failure belongs to the same request error
            // path as an asynchronous SDK send failure. Only a message the gateway
            // refused for an expired session is sent again; never an uncertain call.
            void Promise.try(() => forward(message)).catch((error: unknown) => {
                if (!("id" in message) || !("method" in message)) return;
                const unpublished = unpublishedSurfaceFailure(context, surface.role, error);
                sendLocal({
                    jsonrpc: "2.0",
                    id: message.id,
                    error: {
                        code: -32_603,
                        message: error instanceof WorkspaceAdmissionError ? error.message : (unpublished ?? remoteTransportErrorMessage(error))
                    }
                });
            });
        }
    });
    // The pinned SDK's stdio transport listens to data/error, not stdin EOF.
    process.stdin.once("end", stop);
    process.stdin.once("close", stop);
    process.stdout.once("error", stop);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
        await upstream.start();
        await local.start();
        if (process.stdin.readableEnded || process.stdin.destroyed) stop();
        await closed;
    } finally {
        isStopping = true;
        cancelPendingObservation();
        process.stdin.off("end", stop);
        process.stdin.off("close", stop);
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        try {
            await local.close();
        } catch {
            // Best effort: the local stdio transport may already be gone.
        }
        // DELETE is the SDK's native explicit session termination. Bound the
        // cleanup even when a stale or unreachable gateway does not respond.
        const deadline = setTimeout(() => {
            void upstream.close().catch(() => {});
        }, 1000);
        deadline.unref();
        try {
            await upstream.terminateSession();
        } catch {
            // Best effort: the bounded close below still runs.
        } finally {
            clearTimeout(deadline);
            try {
                await upstream.close();
            } catch {
                // Best effort: shutdown has already been reported to the operator.
            }
            process.stdout.off("error", stop);
        }
    }
}

/**
A managed native startup may inspect only its own verified grant's tool names.
*/
async function runManagedToolInventory(context: GatewayClientContext): Promise<void> {
    const surface = resolveGatewaySurface(context);
    if (!surface.handedOver) throw new Error("Managed MCP tool discovery requires a signed session grant.");
    try {
        const names = await discoverManagedMcpToolNames(surface.url, surface.key, surface.handedOver);
        process.stdout.write(JSON.stringify(names) + "\n");
    } catch {
        throw new Error("Managed MCP tool inventory incomplete or unavailable.");
    }
}

const runGatewayClientEntry = async (context: GatewayClientContext, isManagedToolInventory: boolean): Promise<void> => {
    try {
        if (isManagedToolInventory) await runManagedToolInventory(context);
        else await runGatewayClient(context);
    } catch (error: unknown) {
        writeErrorLine(`autodev mcp: ${errorMessage(error)}`);
        process.exitCode = 2;
    }
};

if (isEntryPoint(import.meta.url)) {
    await runGatewayClientEntry(
        {
            server: process.argv[2] ?? "",
            env: process.env,
            cwd: process.cwd()
        },
        process.argv.length === 4 && process.argv[3] === "--list-managed-tools"
    );
}
