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

import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
    InitializeResultSchema,
    isInitializeRequest,
    type JSONRPCMessage,
    type JSONRPCRequest,
    type RequestId
} from "@modelcontextprotocol/sdk/types.js";
import { isRecord, safeAutoDevelopmentSessionId } from "@simulatorlife/autodev-core";

import { CODEX_MCP_CLIENT, CODEX_MCP_CLIENT_ENV } from "../shared/codex-host-argument.ts";
import { isEntryPoint } from "../shared/entry-point.ts";
import { errorMessage } from "../shared/error-message.ts";
import { readLocalAdmission } from "../shared/local-admission.ts";
import { writeErrorLine } from "../shared/output.ts";
import { issueLaunchGrant, localSurfaceUrl } from "./gateway-admission.ts";
import { remoteTransportErrorMessage } from "./remote-transport.ts";
import {
    HOST_SKILL_READS_META_KEY,
    MCP_ATTRIBUTION_CONTEXT_META_KEY,
    SESSION_GRANT_META_KEY,
    SESSION_GRANT_TTL_MS,
    verifySessionAttributionContext,
    verifySessionGrant
} from "./session-grant.ts";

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

export interface GatewayClientContext {
    readonly server: string;
    readonly env: NodeJS.ProcessEnv;
    readonly cwd: string;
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
    /**
  The host's own hooks report this client's skill reads. Only a root client
  can say so: a Runtime-launched one hands the gateway its session.
  */
    hostObservesSkillReads: boolean;
} {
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
            url,
            key: admission.key,
            role,
            grant: () => handedOver,
            ...(attributionContext && { attributionContext }),
            hostObservesSkillReads: false
        };
    }

    const threadSession =
        safeAutoDevelopmentSessionId(context.env.AUTODEV_SESSION_ID?.trim()) ??
        safeAutoDevelopmentSessionId(context.env.CODEX_THREAD_ID?.trim()) ??
        undefined;
    const issued = issueLaunchGrant({
        env: context.env,
        launchDirectory: context.env.AUTODEV_MCP_WORKSPACE?.trim() || context.cwd,
        role,
        ...(threadSession && { session: threadSession, runtimeSession: false })
    });
    let grant = issued.grant;
    let expiresAt = Date.now() + SESSION_GRANT_TTL_MS;
    return {
        url,
        key: admission.key,
        role,
        hostObservesSkillReads: context.env[CODEX_MCP_CLIENT_ENV]?.trim() === CODEX_MCP_CLIENT,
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
Attach the grant to tool calls, task requests and cancellation notifications
so the gateway resolves the same scope for execution and cancellation. A
client whose host reports its own skill reads says so on every tool call.
*/
export function withGrant(
    message: JSONRPCMessage,
    grant: string,
    doesHostObserveSkillReads = false,
    attributionContext?: string
): JSONRPCMessage {
    if (!("method" in message)) return message;
    const scopedRequest = "id" in message && (message.method === "tools/call" || message.method.startsWith("tasks/"));
    if (!scopedRequest && message.method !== "notifications/cancelled") {
        return message;
    }
    const parameters = isRecord(message.params) ? message.params : {};
    const meta = isRecord(parameters._meta) ? parameters._meta : {};
    const {
        [HOST_SKILL_READS_META_KEY]: _callerSkillReadHint,
        [MCP_ATTRIBUTION_CONTEXT_META_KEY]: _callerAttributionContext,
        ...forwardedMeta
    } = meta;
    return {
        ...message,
        params: {
            ...parameters,
            _meta: {
                ...forwardedMeta,
                [SESSION_GRANT_META_KEY]: grant,
                ...(doesHostObserveSkillReads && message.method === "tools/call" && { [HOST_SKILL_READS_META_KEY]: true }),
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
    let connection = resolveGatewayClient(context);
    const local = new StdioServerTransport();
    let isStopping = false;
    let initializeRequest: JSONRPCRequest | undefined;
    let initializeId: RequestId | undefined;
    let renewal: Promise<void> | undefined;
    const { promise: closed, resolve: resolveClosed } = Promise.withResolvers<void>();
    const stop = (): void => {
        isStopping = true;
        resolveClosed();
    };
    const sendLocal = (message: JSONRPCMessage): void => {
        if (!isStopping) {
            void Promise.resolve()
                .then(() => {
                    if (!isStopping) return local.send(message);
                })
                .catch(stop);
        }
    };
    /**
  A transport whose events count only while it is the current upstream: a
  replaced one may still report its own closing.
  */
    const openUpstream = (onMessage: (message: JSONRPCMessage) => void): StreamableHTTPClientTransport => {
        const transport = new StreamableHTTPClientTransport(connection.url, {
            requestInit: {
                headers: { Authorization: `Bearer ${connection.key}` }
            }
        });
        // eslint-disable-next-line unicorn/prefer-add-event-listener -- MCP SDK transports expose an onclose callback property, not EventTarget.
        transport.onclose = () => {
            if (transport === upstream) stop();
        };
        transport.onerror = (error) => {
            if (!isStopping && transport === upstream) {
                // The client's own log is what an operator reads when a server
                // never comes up, so it carries the same specific reason the
                // client receives.
                writeErrorLine(
                    `autodev mcp gateway: ${unpublishedSurfaceFailure(context, connection.role, error) ?? remoteTransportErrorMessage(error)}`
                );
            }
        };
        transport.onmessage = onMessage;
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
        connection = resolveGatewayClient(context);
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
            await next.send(withGrant(initialize, connection.grant(), connection.hostObservesSkillReads, connection.attributionContext));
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
        const transport = upstream;
        try {
            await transport.send(withGrant(message, connection.grant(), connection.hostObservesSkillReads, connection.attributionContext));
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
            await upstream.send(withGrant(message, connection.grant(), connection.hostObservesSkillReads, connection.attributionContext));
        }
    };
    // eslint-disable-next-line unicorn/prefer-add-event-listener -- MCP SDK transports expose an onclose callback property, not EventTarget.
    local.onclose = stop;
    local.onerror = stop;
    local.onmessage = (message) => {
        if (isStopping) return;
        if (isInitializeRequest(message) && "id" in message) {
            initializeRequest = message as JSONRPCRequest;
            initializeId = message.id as RequestId;
        }
        // A synchronous grant-renewal failure belongs to the same request error
        // path as an asynchronous SDK send failure. Only a message the gateway
        // refused for an expired session is sent again; never an uncertain call.
        void Promise.resolve()
            .then(() => forward(message))
            .catch((error: unknown) => {
                if (!("id" in message) || !("method" in message)) return;
                const unpublished = unpublishedSurfaceFailure(context, connection.role, error);
                sendLocal({
                    jsonrpc: "2.0",
                    id: message.id,
                    error: {
                        code: -32_603,
                        message: unpublished ?? remoteTransportErrorMessage(error)
                    }
                });
            });
    };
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

const runGatewayClientEntry = async (context: GatewayClientContext): Promise<void> => {
    try {
        await runGatewayClient(context);
    } catch (error: unknown) {
        writeErrorLine(`autodev mcp: ${errorMessage(error)}`);
        process.exitCode = 2;
    }
};

if (isEntryPoint(import.meta.url)) {
    await runGatewayClientEntry({
        server: process.argv[2] ?? "",
        env: process.env,
        cwd: process.cwd()
    });
}
