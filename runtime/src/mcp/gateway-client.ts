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

import { autodevHome } from "../shared/autodev-home.ts";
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
    verifySessionGrant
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
    readonly attributionContext?: string;
    readonly threadSession?: string;
}

interface RenewableWorkspaceGrant {
    readonly workspace: string;
    readonly grant: () => string;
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

class WorkspaceAdmissionError extends Error {
    readonly isRootsRefused: boolean;

    constructor(message: string, isRootsRefused = false) {
        super(message);
        this.isRootsRefused = isRootsRefused;
    }
}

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
    let fixedGrant: (() => string) | undefined;
    let launchRefusal: string | undefined;
    if (surface.handedOver) {
        const handedOver = surface.handedOver;
        fixedGrant = () => handedOver;
    } else {
        const explicitWorkspace = context.env.AUTODEV_MCP_WORKSPACE?.trim();
        if (explicitWorkspace) {
            fixedGrant = createRenewableWorkspaceGrant(context, surface, explicitWorkspace).grant;
        } else {
            try {
                fixedGrant = createRenewableWorkspaceGrant(context, surface, context.cwd).grant;
            } catch (error: unknown) {
                // Desktop/IDE hosts (e.g. Antigravity IDE, Claude Desktop) can
                // launch global MCP servers outside the selected project. Keep
                // discovery available on the catalogue backend; for scoped
                // requests, prefer an admitted MCP Root over this generic launch
                // directory and use the latter only as a pre-binding fallback.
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
    let hasResolvedRoots = false;
    let isRootsGrantStale = true;
    let rootsLookup: Promise<string> | undefined;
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
        rejectPendingLocalRequests("The MCP client connection closed.");
        resolveClosed();
    };
    const sendLocal = (message: JSONRPCMessage): void => {
        if (isStopping) return;
        void Promise.try(() => local.send(message)).catch(stop);
    };
    const requestClientRoots = (): Promise<unknown> => {
        const id: RequestId = `autodev-roots-${String(++nextLocalRequestId)}`;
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
    const resolveRootsGrant = async (): Promise<string> => {
        if (!isRootsGrantStale && hasRootChangeNotifications && rootsGrant) {
            return rootsGrant.grant();
        }
        if (rootsLookup) return rootsLookup;
        const lookup = (async (): Promise<string> => {
            const result = await requestClientRoots();
            const candidates = parseRootWorkspacePaths(result);
            if (candidates.length === 0) {
                rootsGrant = undefined;
                isRootsGrantStale = true;
                throw new WorkspaceAdmissionError(missingWorkspaceHandoffMessage(launchRefusal));
            }
            const protectedRoots = {
                home: surface.home,
                configuration: [surface.codexHome, autodevHome(context.env)]
            };
            let lastRefusal: string | undefined;
            for (const candidate of candidates) {
                const admitted = admitWorkspace(candidate, protectedRoots);
                if ("refused" in admitted) {
                    lastRefusal = admitted.refused;
                    continue;
                }
                if (rootsGrant?.workspace === admitted.workspace) {
                    hasResolvedRoots = true;
                    isRootsGrantStale = false;
                    return rootsGrant.grant();
                }
                rootsGrant = createRenewableWorkspaceGrant(context, surface, admitted.workspace);
                hasResolvedRoots = true;
                isRootsGrantStale = false;
                return rootsGrant.grant();
            }
            rootsGrant = undefined;
            isRootsGrantStale = true;
            throw new WorkspaceAdmissionError(
                lastRefusal
                    ? `AutoDev MCP is unavailable here: ${lastRefusal}`
                    : "AutoDev MCP is unavailable here: no admissible workspace root was provided.",
                lastRefusal !== undefined
            );
        })();
        rootsLookup = lookup;
        try {
            return await lookup;
        } finally {
            if (rootsLookup === lookup) rootsLookup = undefined;
        }
    };
    const resolveMessageGrant = async (message: JSONRPCMessage): Promise<string | null> => {
        if (!isScopedMessage(message)) return null;
        if ("method" in message && message.method === CANCELLED_NOTIFICATION_METHOD) {
            return rootsGrant?.grant() ?? fixedGrant?.() ?? null;
        }
        const isToolListing = "method" in message && message.method === "tools/list";
        if (canQueryRoots && !surface.handedOver && !context.env.AUTODEV_MCP_WORKSPACE?.trim()) {
            try {
                return await resolveRootsGrant();
            } catch (error: unknown) {
                const isRootsRefusal = error instanceof WorkspaceAdmissionError && error.isRootsRefused;
                if (fixedGrant && !hasResolvedRoots && !isRootsRefusal) {
                    return fixedGrant();
                }
                if (isToolListing) return null;
                throw error;
            }
        }
        if (fixedGrant) return fixedGrant();
        if (isToolListing) return null;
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
            if (version) upstream.setProtocolVersion(version);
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
    const forward = async (message: JSONRPCMessage): Promise<void> => {
        await renewal;
        const grant = await resolveMessageGrant(message);
        if (!grant && "method" in message && message.method === CANCELLED_NOTIFICATION_METHOD) {
            return;
        }
        const outbound = grant ? withGrant(message, grant, surface.attributionContext) : message;
        const transport = upstream;
        try {
            await transport.send(outbound);
        } catch (error) {
            if (!initializeRequest || !isExpiredSession(transport, error)) {
                throw error;
            }
            // Concurrent refusals share one renewal of the session they all used.
            if (upstream === transport) {
                renewal ??= renew(transport, initializeRequest);
                await renewal;
            }
            // The refused message never reached a backend, so sending it once
            // on the new session cannot repeat its effect.
            const renewedGrant = await resolveMessageGrant(message);
            if (!renewedGrant && "method" in message && message.method === CANCELLED_NOTIFICATION_METHOD) {
                return;
            }
            await upstream.send(renewedGrant ? withGrant(message, renewedGrant, surface.attributionContext) : message);
        }
    };
    installTransportCallbacks(local, {
        onclose: stop,
        onerror: stop,
        onmessage: (message) => {
            if (isStopping) return;
            if ("id" in message && !("method" in message) && message.id !== undefined) {
                const pending = pendingLocalRequests.get(message.id);
                if (pending) {
                    clearTimeout(pending.timer);
                    pendingLocalRequests.delete(message.id);
                    if ("error" in message) {
                        pending.reject(new WorkspaceAdmissionError(message.error.message || "The MCP client rejected roots/list."));
                    } else {
                        pending.resolve(message.result);
                    }
                    return;
                }
            }
            if (!("id" in message) && "method" in message && message.method === "notifications/roots/list_changed") {
                isRootsGrantStale = true;
                return;
            }
            if (isInitializeRequest(message) && "id" in message) {
                initializeRequest = message as JSONRPCRequest;
                initializeId = message.id as RequestId;
                const capabilities = isRecord(message.params) && isRecord(message.params.capabilities) ? message.params.capabilities : undefined;
                const rootsCapability = capabilities && isRecord(capabilities.roots) ? capabilities.roots : undefined;
                canQueryRoots = rootsCapability !== undefined;
                hasRootChangeNotifications = rootsCapability?.listChanged === true;
            }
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
