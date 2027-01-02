import { createHash } from "node:crypto";
import { chmodSync, lstatSync, realpathSync, type Stats, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";

import { Server as McpProtocolServer } from "@modelcontextprotocol/sdk/server/index.js";
import { type Task } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { assertPrivateDirectory } from "../shared/private-service-files.ts";
import { issueSignedToken, verifySignedToken } from "../shared/signed-token.ts";
import { isWindowsNamedPipePath } from "../shared/xacpx-socket-path.ts";
import { CommandScheduler } from "./command-scheduler.ts";
import { DurableCommandTaskStore, observeCurrentOwnerStart } from "./command-task-store.ts";
import { type ResolvedCommandsScope, startCommandsServer } from "./commands-main.ts";
import {
    type CommandsServiceOriginAuthority,
    type CommandsServiceOriginContext,
    commandsServiceOriginSchema,
    createCommandsServiceOriginAuthority
} from "./commands-service-origin.ts";
import { executeCommandsServiceRecovery } from "./commands-service-recovery.ts";
import {
    answerCommandsServiceReadiness,
    COMMANDS_SERVICE_AUTH_TOKEN_MAX_LENGTH,
    COMMANDS_SERVICE_HANDSHAKE_TIMEOUT_MS,
    type CommandsServiceAuthenticationFrame,
    CommandsServiceServerTransport,
    readCommandsServiceOpeningFrame
} from "./commands-service-transport.ts";
import { createGatewayGoalStore } from "./gateway-goal-store.ts";

const COMMANDS_SERVICE_TOKEN_VERSION = "autodev-commands-service-v1";
const COMMANDS_SERVICE_AUDIENCE = "autodev-runtime-commands";
const MAX_GRANT_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_ACTIVE_CONNECTIONS = 64;
const MAX_RETAINED_SESSIONS = 256;
const MAX_RETAINED_FRONTENDS = 256;
const GRANT_RECHECK_INTERVAL_MS = 1000;
const TOKEN_SECRET_PATTERN = /^[0-9a-f]{64}$/u;

const commandsServiceGrantSchema = z
    .object({
        audience: z.literal(COMMANDS_SERVICE_AUDIENCE),
        role: z.string().regex(/^[a-z0-9-]{1,64}$/u),
        workspace: z.string().min(1).max(4096).refine(path.isAbsolute),
        workspaceId: z.string().min(1).max(256).nullable(),
        commandProfile: z
            .string()
            .regex(/^[A-Za-z0-9._-]{1,128}$/u)
            .nullable(),
        catalogueRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
        origin: commandsServiceOriginSchema,
        sessionId: z.string().regex(/^[a-f0-9]{64}$/u),
        generation: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u),
        hostedRecovery: z.literal(true).optional(),
        taskLifecycleOnly: z.literal(true).optional(),
        expiresAt: z.number().int().positive()
    })
    .strict()
    .refine((grant) => grant.origin.kind !== "discovery" || (grant.hostedRecovery === undefined && grant.taskLifecycleOnly === undefined))
    .refine((grant) => grant.taskLifecycleOnly !== true || grant.hostedRecovery === undefined);

type CommandsServiceGrant = z.infer<typeof commandsServiceGrantSchema>;
export type CommandsServiceGrantInput = Omit<CommandsServiceGrant, "audience" | "sessionId">;

interface GrantLease {
    readonly claims: CommandsServiceGrant;
    readonly scope: ResolvedCommandsScope;
    active: boolean;
    isCurrent(): boolean;
}

interface SessionState {
    readonly serviceSessionId: string;
    readonly generation: string;
    readonly catalogueRevision: string;
    readonly taskDirectory: string;
    readonly grants: Set<GrantLease>;
    readonly cancellations: Map<string, () => Promise<void>>;
    readonly owners: Set<SessionOwner>;
    readonly taskStore: DurableCommandTaskStore;
    /**
  Connections whose handshake still holds this session open. A session
  with an opening handshake is never retired, even before it has an owner.
  */
    openingConnections: number;
    notify: ((task: Task) => void) | undefined;
}

interface SessionOwner {
    readonly socket: Socket;
    readonly state: SessionState;
    readonly lease: GrantLease;
    detached: boolean;
    readonly close: () => Promise<void>;
}

interface CommandsServiceScopeResolver {
    (grant: CommandsServiceGrant): ResolvedCommandsScope;
}

export interface RuntimeCommandsService {
    readonly socketPath: string;
    readonly scheduler: CommandScheduler;
    snapshot(): {
        readonly activeConnections: number;
        readonly retainedSessions: number;
        readonly retainedFrontends: number;
        readonly activeTasks: number;
        readonly scheduler: ReturnType<CommandScheduler["snapshot"]>;
    };
    close(): Promise<void>;
}

export interface RuntimeCommandsServiceOptions {
    /**
    Trusted Runtime Codex home shared with the gateway's durable goal store.
    */
    readonly codexHome: string;
    readonly originContext: Omit<CommandsServiceOriginContext, "codexHome">;
    /**
  Private local socket or Windows named pipe served only to trusted Runtime
  frontends.
  */
    readonly socketPath: string;
    /**
  The Runtime's private 32-byte HMAC key, read from its protected service
  directory by the service composition root.
  */
    readonly secret: string;
    /**
    Exact installed host generation, absent for unsupervised protocol fixtures.
    */
    readonly generation?: string;
    /**
  Resolve the signed role/workspace grant against the installed Runtime
  catalogue and canonical authorization state.
  */
    readonly resolveScope: CommandsServiceScopeResolver;
    /**
  Re-check whether this exact grant generation remains authorized. This
  lookup must remain independent of the frontend connection.
  */
    readonly isGrantCurrent: (grant: CommandsServiceGrant) => boolean;
    /**
  The service owns one scheduler. Injection is reserved for the Runtime
  composition root and deterministic service tests.
  */
    readonly scheduler?: CommandScheduler;
    /**
    Trusted native projection composition seam; defaults to startCommandsServer.
    */
    readonly startProjection?: typeof startCommandsServer;
}

/**
Issue the scoped capability the trusted gateway presents on the local
Commands transport. The secret must stay in the protected Runtime service
directory and never enter an MCP request.
*/
export function issueCommandsServiceGrantToken(
    secret: string,
    input: CommandsServiceGrantInput,
    authority: CommandsServiceOriginAuthority,
    now = Date.now()
): string {
    assertSecret(secret);
    const sessionId = authority.sessionFor(input, now);
    if (!sessionId) throw new Error("Commands service origin is unavailable or unauthorized.");
    const claims = commandsServiceGrantSchema.parse({
        audience: COMMANDS_SERVICE_AUDIENCE,
        ...input,
        sessionId
    });
    if (claims.expiresAt <= now || claims.expiresAt - now > MAX_GRANT_LIFETIME_MS) {
        throw new Error("Commands service grant lifetime is outside its bound.");
    }
    const token = issueSignedToken(secret, COMMANDS_SERVICE_TOKEN_VERSION, commandsServiceGrantSchema, claims);
    if (token.length > COMMANDS_SERVICE_AUTH_TOKEN_MAX_LENGTH) throw new Error("Commands service authentication token exceeds capacity.");
    return token;
}

/**
Verify a signed, audience-bound, bounded-lifetime Runtime Commands grant.
*/
function verifyCommandsServiceGrantToken(
    secret: string,
    token: unknown,
    authority: CommandsServiceOriginAuthority,
    now = Date.now()
): CommandsServiceGrant | null {
    if (typeof token !== "string" || token.length > COMMANDS_SERVICE_AUTH_TOKEN_MAX_LENGTH || !TOKEN_SECRET_PATTERN.test(secret)) return null;
    const claims = verifySignedToken(secret, COMMANDS_SERVICE_TOKEN_VERSION, commandsServiceGrantSchema, token, now);
    if (!claims || claims.expiresAt - now > MAX_GRANT_LIFETIME_MS || authority.sessionFor(claims, now) !== claims.sessionId) return null;
    return claims;
}

function assertSecret(secret: string): void {
    if (!TOKEN_SECRET_PATTERN.test(secret)) throw new Error("Commands service requires a private 32-byte HMAC key.");
}

function assertScopeMatchesGrant(grant: CommandsServiceGrant, scope: ResolvedCommandsScope): void {
    let canonicalWorkspace: string;
    try {
        canonicalWorkspace = realpathSync(grant.workspace);
    } catch {
        throw new Error("Commands service workspace grant is unavailable.");
    }
    if (
        scope.role !== grant.role ||
        scope.workspace !== canonicalWorkspace ||
        scope.workspaceId !== grant.workspaceId ||
        scope.commandProfile !== grant.commandProfile ||
        scope.digest !== grant.catalogueRevision
    ) {
        throw new Error("Commands service grant does not match the resolved Runtime scope.");
    }
}

/**
Durable ownership is the verified origin and stable scope entitlement, not
the currently installed generation or command catalogue. Older experimental
owner hashes intentionally do not identify these records.
*/
function serviceSessionIdentity(grant: CommandsServiceGrant, scope: ResolvedCommandsScope): string {
    return createHash("sha256")
        .update(JSON.stringify(["autodev.commands-owner.v2", grant.sessionId, scope.role, scope.workspace, scope.workspaceId, scope.commandProfile]))
        .digest("hex");
}

function isGrantCurrent(options: RuntimeCommandsServiceOptions, authority: CommandsServiceOriginAuthority, grant: CommandsServiceGrant): boolean {
    try {
        return authority.sessionFor(grant, Date.now()) === grant.sessionId && options.isGrantCurrent(grant) === true;
    } catch {
        return false;
    }
}

function isScopeAuthorized(scope: ResolvedCommandsScope): boolean {
    try {
        return scope.isAuthorized() === true;
    } catch {
        return false;
    }
}

interface AuthorizedServiceConnection {
    readonly claims: CommandsServiceGrant;
    readonly resolved: ResolvedCommandsScope;
    readonly serviceSessionId: string;
}

function resolveAuthorizedServiceConnection(
    authentication: CommandsServiceAuthenticationFrame,
    options: RuntimeCommandsServiceOptions,
    authority: CommandsServiceOriginAuthority,
    isClosing: () => boolean
): AuthorizedServiceConnection {
    if (isClosing()) throw new Error("Commands service is shutting down.");
    const claims = verifyCommandsServiceGrantToken(options.secret, authentication.token, authority);
    if (!claims || !isGrantCurrent(options, authority, claims)) throw new Error("Commands service authentication failed.");
    const resolved = options.resolveScope(claims);
    assertScopeMatchesGrant(claims, resolved);
    if (!isScopeAuthorized(resolved)) throw new Error("Commands service grant is unavailable or revoked.");

    return { claims, resolved, serviceSessionId: serviceSessionIdentity(claims, resolved) };
}

function countActiveTasks(sessions: ReadonlyMap<string, SessionState>): number {
    let activeTasks = 0;
    for (const state of sessions.values()) activeTasks += state.cancellations.size;
    return activeTasks;
}

interface SessionRunningProjection {
    readonly server?: Awaited<ReturnType<typeof startCommandsServer>>["server"];
    close(): Promise<void>;
}

/**
Minimal task-only native MCP server attached to an existing session's durable
task store. Exposes only native Tasks methods (`tasks/get`, `tasks/result`,
`tasks/list`, `tasks/cancel`) without launching a second Commands executor or
registering any tool handlers.
*/
async function startTaskLifecycleProjection(
    transport: CommandsServiceServerTransport,
    taskStore: DurableCommandTaskStore
): Promise<SessionRunningProjection> {
    const server = new McpProtocolServer(
        {
            name: "autodev-commands-task-lifecycle",
            version: "1.0.0"
        },
        {
            capabilities: {
                tasks: { list: {}, cancel: {} }
            },
            taskStore
        }
    );
    await server.connect(transport);
    return {
        close: async () => {
            await server.close();
        }
    };
}

function createSessionState(serviceSessionId: string, taskDirectory: string, claims: CommandsServiceGrant, ownerStart: string | null): SessionState {
    const state = {} as SessionState;
    const taskStore = new DurableCommandTaskStore({
        directory: taskDirectory,
        hostedRecoverySessionId: serviceSessionId,
        ownerStart,
        authorize() {
            if ([...state.grants].every((grant) => !grant.isCurrent())) {
                throw new Error("Command execution grant is unavailable or revoked.");
            }
        },
        cancel: async (taskId) => {
            const cancel = state.cancellations.get(taskId);
            if (!cancel) throw new Error("Command task is no longer active in the Runtime Commands service.");
            await cancel();
        },
        onStatusChange(task) {
            state.notify?.(task);
        }
    });
    Object.assign(state, {
        serviceSessionId,
        generation: claims.generation,
        catalogueRevision: claims.catalogueRevision,
        taskDirectory,
        grants: new Set<GrantLease>(),
        cancellations: new Map<string, () => Promise<void>>(),
        owners: new Set<SessionOwner>(),
        taskStore,
        openingConnections: 0,
        notify: undefined
    });
    return state;
}

function closeDisconnectedOwners(state: SessionState): void {
    if (state.cancellations.size > 0) return;
    // Let the native task store finish publishing cancellation before closing
    // the projection, whose shutdown reconciles outstanding tasks as failed.
    setImmediate(() => {
        if (state.cancellations.size > 0) return;
        for (const owner of state.owners) {
            if (owner.detached) void owner.close().catch(() => {});
        }
    });
}

function registerTaskCancellation(state: SessionState, taskId: string, cancel: () => Promise<void>, onSettled?: () => void): () => void {
    if (state.cancellations.has(taskId)) {
        throw new Error("Command task cancellation identity is already registered.");
    }
    state.cancellations.set(taskId, cancel);
    return () => {
        if (state.cancellations.get(taskId) !== cancel) {
            return;
        }

        state.cancellations.delete(taskId);
        closeDisconnectedOwners(state);
        // The session's active work has settled, so it may now be released.
        onSettled?.();
    };
}

function isValidSocketPath(socketPath: string): boolean {
    const isNamedPipe = isWindowsNamedPipePath(socketPath);
    if (process.platform === "win32") {
        if (!isNamedPipe) throw new Error("Commands service requires a Windows named-pipe endpoint.");
        return true;
    }
    if (isNamedPipe || !path.isAbsolute(socketPath) || Buffer.byteLength(socketPath, "utf8") > 96) {
        throw new Error("Commands service requires a short absolute local socket path.");
    }
    return false;
}

async function listen(server: Server, socketPath: string, isNamedPipe: boolean, onSocketBound: (identity: Stats | undefined) => void): Promise<void> {
    if (!isNamedPipe) {
        const socketDirectory = path.dirname(socketPath);
        assertPrivateDirectory(socketDirectory);
        if (lstatSync(socketPath, { throwIfNoEntry: false })) {
            throw new Error("Commands service socket path already exists.");
        }
    }
    await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
            server.off("listening", onListening);
            reject(error);
        };
        const onListening = (): void => {
            server.off("error", onError);
            try {
                if (isNamedPipe) {
                    onSocketBound(undefined);
                } else {
                    const identity = lstatSync(socketPath);
                    if (!identity.isSocket() || (process.getuid && identity.uid !== process.getuid())) {
                        throw new Error("Commands service socket is not privately owned.");
                    }
                    onSocketBound(identity);
                    chmodSync(socketPath, 0o600);
                    const securedIdentity = lstatSync(socketPath);
                    if (
                        !securedIdentity.isSocket() ||
                        securedIdentity.dev !== identity.dev ||
                        securedIdentity.ino !== identity.ino ||
                        (process.getuid && securedIdentity.uid !== process.getuid())
                    ) {
                        throw new Error("Commands service socket changed while it was secured.");
                    }
                }
                resolve();
            } catch (error) {
                reject(error);
            }
        };
        server.once("error", onError);
        server.once("listening", onListening);
        if (isNamedPipe) server.listen(socketPath);
        else server.listen({ path: socketPath, readableAll: false, writableAll: false });
    });
}

function removeOwnedSocket(socketPath: string, isNamedPipe: boolean, identity: Stats | undefined): void {
    if (isNamedPipe || !identity) return;
    const current = lstatSync(socketPath, { throwIfNoEntry: false });
    if (current?.isSocket() && current.dev === identity.dev && current.ino === identity.ino) {
        unlinkSync(socketPath);
    }
}

/**
Start the independently supervised Runtime Commands owner. Every authenticated
frontend shares this process's scheduler and its session's durable native task
store; the gateway never launches a second command runner.
*/
export async function startRuntimeCommandsService(options: RuntimeCommandsServiceOptions): Promise<RuntimeCommandsService> {
    assertSecret(options.secret);
    const isNamedPipe = isValidSocketPath(options.socketPath);
    // Process start identity is immutable for this service lifetime. Observe it
    // once before listening, outside the authenticated connection deadline.
    const ownerStart = observeCurrentOwnerStart();
    const scheduler = options.scheduler ?? new CommandScheduler();
    const workspaceGoals = createGatewayGoalStore(options.codexHome);
    const originAuthority = createCommandsServiceOriginAuthority({ ...options.originContext, codexHome: options.codexHome });
    interface ConnectionLifetime {
        opening: Promise<void> | undefined;
        closed: boolean;
    }
    const sockets = new Map<Socket, ConnectionLifetime>();
    const sessions = new Map<string, SessionState>();
    const activeSessionSockets = new Map<string, Socket>();
    const owners = new Set<SessionOwner>();
    let isClosing = false;
    let closePromise: Promise<void> | undefined;
    let socketIdentity: Stats | undefined;

    /**
    A session may be released only while nothing of it is still in use. An
    active cancellation is running work, an owner is a connected or
    detaching frontend, an opening handshake is a connection that has not
    published readiness yet, and pending hosted recovery work still owns
    this session's durable receipts.
    */
    function isQuiescentSession(state: SessionState): boolean {
        if (
            state.owners.size > 0 ||
            state.grants.size > 0 ||
            state.cancellations.size > 0 ||
            state.openingConnections > 0 ||
            activeSessionSockets.has(state.serviceSessionId)
        )
            return false;
        try {
            return !state.taskStore.hasPendingHostedRecovery();
        } catch {
            // An unreadable durable store cannot prove that its recovery
            // work has settled, so the session stays retained.
            return false;
        }
    }

    /**
    Release one quiescent session. Its durable task receipts and fences
    stay on disk; only the in-memory session state is dropped, and a later
    connection rebuilds that state from the same durable evidence.
    */
    function retireSession(state: SessionState): void {
        if (isQuiescentSession(state) && sessions.get(state.serviceSessionId) === state) sessions.delete(state.serviceSessionId);
    }

    /**
    Release every session that has nothing left to serve, so a long-lived
    service never refuses a new session while idle ones are retained.
    */
    function retireQuiescentSessions(): void {
        for (const state of sessions.values()) retireSession(state);
    }

    const server = createServer((socket) => {
        if (isClosing || sockets.size >= MAX_ACTIVE_CONNECTIONS) {
            socket.destroy();
            return;
        }
        const lifetime: ConnectionLifetime = { opening: undefined, closed: false };
        sockets.set(socket, lifetime);
        socket.once("close", () => {
            lifetime.closed = true;
            if (!lifetime.opening) sockets.delete(socket);
        });
        lifetime.opening = (async () => {
            try {
                await accept(socket);
            } catch {
                socket.destroy();
            } finally {
                lifetime.opening = undefined;
                if (lifetime.closed) sockets.delete(socket);
            }
        })();
    });

    interface ConnectionProgress {
        state?: SessionState;
        lease?: GrantLease;
        serviceSessionId?: string;
        isTaskLifecycleOnly: boolean;
        owner?: SessionOwner;
        running?: SessionRunningProjection;
        transport?: CommandsServiceServerTransport;
        openingSession: SessionState | undefined;
        readyPublished: boolean;
    }

    /**
    Give up this handshake's hold on its session. The hold is released
    exactly once, whether the connection became an owner or failed.
    */
    function releaseOpeningSession(progress: ConnectionProgress): void {
        const state = progress.openingSession;
        if (!state) return;
        progress.openingSession = undefined;
        state.openingConnections = Math.max(0, state.openingConnections - 1);
    }

    function resolveOrCreateSession(serviceSessionId: string, claims: CommandsServiceGrant, resolved: ResolvedCommandsScope): SessionState {
        let state = sessions.get(serviceSessionId);
        if (
            state &&
            (state.generation !== claims.generation ||
                state.catalogueRevision !== claims.catalogueRevision ||
                state.taskDirectory !== resolved.taskDirectory)
        ) {
            // A new execution fence may read the same owner's durable
            // receipts, but must not reauthorize an old live projection
            // through the shared store's grant set.
            if (state.owners.size > 0 || state.grants.size > 0 || state.cancellations.size > 0)
                throw new Error("Commands service previous execution fence is unsettled.");
            state = undefined;
        }
        if (!state) {
            if (!sessions.has(serviceSessionId) && sessions.size >= MAX_RETAINED_SESSIONS) {
                // An idle session is released before capacity is refused.
                retireQuiescentSessions();
                if (sessions.size >= MAX_RETAINED_SESSIONS) throw new Error("Commands service session capacity reached.");
            }
            state = createSessionState(serviceSessionId, resolved.taskDirectory, claims, ownerStart);
            sessions.set(serviceSessionId, state);
        }
        return state;
    }

    async function startConnection(
        socket: Socket,
        authentication: CommandsServiceAuthenticationFrame,
        progress: ConnectionProgress,
        startupSignal: AbortSignal
    ): Promise<void> {
        const { claims, resolved, serviceSessionId } = resolveAuthorizedServiceConnection(authentication, options, originAuthority, () => isClosing);
        // Reading the authentication frame is not a reservation.
        // Recheck current authorization and claim this exact stable owner
        // synchronously, before another frontend can reserve the same session.
        if (
            isClosing ||
            startupSignal.aborted ||
            socket.destroyed ||
            !isGrantCurrent(options, originAuthority, claims) ||
            !isScopeAuthorized(resolved)
        )
            throw new Error("Commands service grant is unavailable or revoked.");
        const isTaskLifecycleOnly = claims.taskLifecycleOnly === true;
        progress.isTaskLifecycleOnly = isTaskLifecycleOnly;
        if (!isTaskLifecycleOnly && activeSessionSockets.has(serviceSessionId)) throw new Error("Commands service session is already connected.");
        let frontendCount = activeSessionSockets.size;
        for (const owner of owners) {
            if (activeSessionSockets.get(owner.state.serviceSessionId) !== owner.socket) frontendCount += 1;
        }
        if (frontendCount >= MAX_RETAINED_FRONTENDS) throw new Error("Commands service frontend capacity reached.");
        progress.serviceSessionId = serviceSessionId;

        const state = resolveOrCreateSession(serviceSessionId, claims, resolved);
        progress.state = state;
        // This handshake holds the session open until its owner is attached.
        progress.openingSession = state;
        state.openingConnections += 1;

        const lease: GrantLease = {
            claims,
            scope: resolved,
            active: true,
            isCurrent: () =>
                lease.active &&
                !startupSignal.aborted &&
                Date.now() < claims.expiresAt &&
                isGrantCurrent(options, originAuthority, claims) &&
                isScopeAuthorized(resolved)
        };
        progress.lease = lease;
        state.grants.add(lease);
        if (!isTaskLifecycleOnly) activeSessionSockets.set(serviceSessionId, socket);

        const authorizedScope: ResolvedCommandsScope = {
            ...resolved,
            isAuthorized: () => lease.isCurrent()
        };
        const transport = new CommandsServiceServerTransport(
            socket,
            serviceSessionId,
            () => lease.isCurrent(),
            claims.origin.kind === "discovery"
                ? { kind: "discovery" }
                : {
                      kind: "execution",
                      ...(claims.hostedRecovery === true && {
                          recoverHosted: (request) => {
                              if (!lease.isCurrent()) throw new Error("Commands service recovery grant is unavailable.");
                              return executeCommandsServiceRecovery(state.taskStore, request);
                          }
                      })
                  }
        );
        progress.transport = transport;
        progress.running = isTaskLifecycleOnly
            ? await startTaskLifecycleProjection(transport, state.taskStore)
            : await (options.startProjection ?? startCommandsServer)(authorizedScope, transport, {
                  scheduler,
                  workspaceGoals,
                  startupSignal,
                  taskStore: state.taskStore,
                  registerTaskCancellation: (taskId, cancel) =>
                      registerTaskCancellation(state, taskId, cancel, () => {
                          // The session's active work has settled.
                          retireSession(state);
                      })
              });
        if (
            isClosing ||
            startupSignal.aborted ||
            socket.destroyed ||
            (!isTaskLifecycleOnly && activeSessionSockets.get(serviceSessionId) !== socket) ||
            !lease.isCurrent()
        )
            throw new Error("Commands service projection ended before readiness.");
    }

    function attachSessionOwner(socket: Socket, progress: ConnectionProgress): void {
        const state = progress.state!;
        releaseOpeningSession(progress);
        const lease = progress.lease!;
        const serviceSessionId = progress.serviceSessionId!;
        const activeServer = progress.running!;
        const isTaskLifecycleOnly = progress.isTaskLifecycleOnly;
        let ownerClosePromise: Promise<void> | undefined;
        const notify =
            !isTaskLifecycleOnly && activeServer.server
                ? (task: Task): void => {
                      if (!lease.isCurrent()) return;
                      void activeServer
                          .server!.server.server.notification({
                              method: "notifications/tasks/status",
                              params: task
                          })
                          .catch(() => {});
                  }
                : undefined;
        function releaseActiveConnection(): void {
            if (isTaskLifecycleOnly || activeSessionSockets.get(serviceSessionId) !== socket) return;
            try {
                state.taskStore.rejectPendingHostedSubmissions();
            } catch {
                // The durable preparation remains uncertain and cannot be
                // admitted by a subsequent connection; its request IDs were
                // discarded by the store even if rejection could not settle.
            }
            activeSessionSockets.delete(serviceSessionId);
        }
        const owner: SessionOwner = {
            socket,
            state,
            lease,
            detached: false,
            close() {
                ownerClosePromise ??= (async () => {
                    clearInterval(monitor);
                    lease.active = false;
                    state.grants.delete(lease);
                    releaseActiveConnection();
                    if (notify && state.notify === notify) state.notify = undefined;
                    try {
                        await activeServer.close();
                    } finally {
                        state.owners.delete(owner);
                        owners.delete(owner);
                        // A session with no owner, no work and no pending
                        // recovery is released; its durable receipts stay.
                        retireSession(state);
                    }
                })();
                return ownerClosePromise;
            }
        };
        progress.owner = owner;
        state.owners.add(owner);
        owners.add(owner);
        if (notify) state.notify = notify;
        const monitor = setInterval(() => {
            if (!lease.isCurrent()) void owner.close();
        }, GRANT_RECHECK_INTERVAL_MS);
        monitor.unref?.();

        socket.once("close", () => {
            if (isTaskLifecycleOnly) {
                void owner.close();
                return;
            }
            releaseActiveConnection();
            if (notify && state.notify === notify) state.notify = undefined;
            owner.detached = true;
            closeDisconnectedOwners(state);
        });
    }

    async function cleanupFailedConnection(socket: Socket, progress: ConnectionProgress): Promise<void> {
        releaseOpeningSession(progress);
        if (progress.owner) {
            try {
                await progress.owner.close();
            } catch {
                // Connection teardown continues even if task shutdown fails.
            }
        } else if (progress.running) {
            try {
                await progress.running.close();
            } catch {
                // The socket and grant still need to be released.
            }
        }
        if (!progress.owner && progress.lease && progress.state) {
            progress.lease.active = false;
            progress.state.grants.delete(progress.lease);
            const serviceSessionId = progress.serviceSessionId;
            if (serviceSessionId && activeSessionSockets.get(serviceSessionId) === socket) activeSessionSockets.delete(serviceSessionId);
        }
        if (progress.state) retireSession(progress.state);
        socket.destroy();
    }

    async function accept(socket: Socket): Promise<void> {
        const progress: ConnectionProgress = { readyPublished: false, openingSession: undefined, isTaskLifecycleOnly: false };
        const startup = new AbortController();
        const abandon = (): void => {
            if (!progress.readyPublished) startup.abort(new Error("Commands service startup was abandoned."));
        };
        const timeout = setTimeout(() => {
            abandon();
            socket.destroy();
        }, COMMANDS_SERVICE_HANDSHAKE_TIMEOUT_MS);
        timeout.unref();
        socket.once("close", abandon);
        try {
            const opening = await readCommandsServiceOpeningFrame(socket);
            if (isClosing || startup.signal.aborted) throw new Error("Commands service is shutting down.");
            if (opening.type === "autodev.commands.probe") {
                if (options.generation === undefined) throw new Error("Commands service owner generation is unavailable.");
                await answerCommandsServiceReadiness(socket, options.secret, opening.nonce, options.generation, options.socketPath);
                return;
            }
            await startConnection(socket, opening, progress, startup.signal);
            // Owner attachment and publication are one synchronous boundary:
            // the transport rejects early frames until the exact owner exists.
            attachSessionOwner(socket, progress);
            const ready = progress.transport!.publishReady();
            progress.readyPublished = true;
            socket.off("close", abandon);
            await ready;
        } catch {
            if (progress.readyPublished) {
                // Readiness was published under the valid owner. Ordinary
                // socket loss must preserve its admitted detached work.
                socket.destroy();
            } else {
                abandon();
                await cleanupFailedConnection(socket, progress);
            }
        } finally {
            clearTimeout(timeout);
            socket.off("close", abandon);
        }
    }

    try {
        await listen(server, options.socketPath, isNamedPipe, (identity) => {
            socketIdentity = identity;
        });
    } catch (error) {
        if (server.listening) {
            await new Promise<void>((resolve) => {
                server.close(() => {
                    resolve();
                });
            });
        }
        removeOwnedSocket(options.socketPath, isNamedPipe, socketIdentity);
        throw error;
    }

    return {
        socketPath: options.socketPath,
        scheduler,
        snapshot() {
            return {
                activeConnections: activeSessionSockets.size,
                retainedSessions: sessions.size,
                retainedFrontends: owners.size,
                activeTasks: countActiveTasks(sessions),
                scheduler: scheduler.snapshot()
            };
        },
        close() {
            closePromise ??= (async () => {
                isClosing = true;
                const listenerClosed = server.listening
                    ? new Promise<void>((resolve, reject) => {
                          server.close((error) => (error ? reject(error) : resolve()));
                      })
                    : Promise.resolve();
                for (const socket of sockets.keys()) socket.destroy();
                const openings = sockets
                    .values()
                    .flatMap((lifetime) => (lifetime.opening ? [lifetime.opening] : []))
                    .toArray();
                const outcomes = await Promise.allSettled([...Array.from(owners, (owner) => owner.close()), ...openings]);
                const schedulerOutcome = await Promise.allSettled([scheduler.close()]);
                await listenerClosed;
                removeOwnedSocket(options.socketPath, isNamedPipe, socketIdentity);
                const failure = [...outcomes, ...schedulerOutcome].find((outcome) => outcome.status === "rejected");
                if (failure?.status === "rejected") throw failure.reason;
            })();
            return closePromise;
        }
    };
}
