import { createHash } from "node:crypto";
import { chmodSync, lstatSync, realpathSync, type Stats, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";

import { type Task } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { assertPrivateDirectory } from "../shared/private-service-files.ts";
import { issueSignedToken, verifySignedToken } from "../shared/signed-token.ts";
import { isWindowsNamedPipePath } from "../shared/xacpx-socket-path.ts";
import { CommandScheduler } from "./command-scheduler.ts";
import { DurableCommandTaskStore } from "./command-task-store.ts";
import { type CommandsServerOptions, resolveCommandsScope, type ResolvedCommandsScope, startCommandsServer } from "./commands-main.ts";
import { CommandsServiceServerTransport, readCommandsServiceAuthenticationFrame, sendCommandsServiceReady } from "./commands-service-transport.ts";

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
        catalogueRevision: z.string().regex(/^[a-f0-9]{64}$/u),
        sessionId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/u),
        generation: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u),
        expiresAt: z.number().int().positive()
    })
    .strict();

export type CommandsServiceGrant = z.infer<typeof commandsServiceGrantSchema>;
export type CommandsServiceGrantInput = Omit<CommandsServiceGrant, "audience">;

interface GrantLease {
    readonly claims: CommandsServiceGrant;
    readonly scope: ResolvedCommandsScope;
    active: boolean;
    isCurrent(): boolean;
}

interface SessionState {
    readonly serviceSessionId: string;
    readonly grants: Set<GrantLease>;
    readonly cancellations: Map<string, () => Promise<void>>;
    readonly owners: Set<SessionOwner>;
    readonly taskStore: DurableCommandTaskStore;
    notify: ((task: Task) => void) | undefined;
}

interface SessionOwner {
    readonly socket: Socket;
    readonly state: SessionState;
    readonly lease: GrantLease;
    detached: boolean;
    readonly close: () => Promise<void>;
}

export interface CommandsServiceScopeResolver {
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
}

/**
Issue the scoped capability the trusted gateway presents on the local
Commands transport. The secret must stay in the protected Runtime service
directory and never enter an MCP request.
*/
export function issueCommandsServiceGrantToken(secret: string, input: CommandsServiceGrantInput, now = Date.now()): string {
    assertSecret(secret);
    const claims = commandsServiceGrantSchema.parse({
        audience: COMMANDS_SERVICE_AUDIENCE,
        ...input
    });
    if (claims.expiresAt <= now || claims.expiresAt - now > MAX_GRANT_LIFETIME_MS) {
        throw new Error("Commands service grant lifetime is outside its bound.");
    }
    return issueSignedToken(secret, COMMANDS_SERVICE_TOKEN_VERSION, commandsServiceGrantSchema, claims);
}

/**
Verify a signed, audience-bound, bounded-lifetime Runtime Commands grant.
*/
export function verifyCommandsServiceGrantToken(secret: string, token: unknown, now = Date.now()): CommandsServiceGrant | null {
    if (!TOKEN_SECRET_PATTERN.test(secret)) return null;
    const claims = verifySignedToken(secret, COMMANDS_SERVICE_TOKEN_VERSION, commandsServiceGrantSchema, token, now);
    if (!claims || claims.expiresAt - now > MAX_GRANT_LIFETIME_MS) return null;
    return claims;
}

function assertSecret(secret: string): void {
    if (!TOKEN_SECRET_PATTERN.test(secret)) throw new Error("Commands service requires a private 32-byte HMAC key.");
}

/**
Resolve the grant's role and workspace through the existing trusted Commands
scope resolver. Scope values come from the signed internal capability, while
the catalogue, executable paths, private roots and approvals come from the
serving Runtime generation.
*/
export function resolveCommandsServiceScope(
    moduleDirectory: string,
    grant: CommandsServiceGrant,
    environment: NodeJS.ProcessEnv = process.env,
    home?: string
): ResolvedCommandsScope {
    const arguments_ = ["--role", grant.role, "--workspace", grant.workspace];
    if (grant.workspaceId !== null) arguments_.push("--workspace-id", grant.workspaceId);
    if (grant.commandProfile !== null) arguments_.push("--command-profile", grant.commandProfile);
    const scopedEnvironment = { ...environment };
    for (const variable of ["AUTODEV_MCP_ROLE", "AUTODEV_MCP_WORKSPACE_ID", "AUTODEV_MCP_WORKSPACE", "AUTODEV_MCP_COMMAND_PROFILE"]) {
        delete scopedEnvironment[variable];
    }
    const options: CommandsServerOptions = {
        moduleDirectory,
        env: scopedEnvironment,
        ...(home && { home }),
        args: arguments_
    };
    return resolveCommandsScope(options);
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

function serviceSessionIdentity(grant: CommandsServiceGrant, scope: ResolvedCommandsScope): string {
    return createHash("sha256")
        .update(
            JSON.stringify([grant.sessionId, scope.role, scope.workspace, scope.workspaceId, scope.commandProfile, scope.digest, scope.taskDirectory])
        )
        .digest("hex");
}

function isGrantCurrent(options: RuntimeCommandsServiceOptions, grant: CommandsServiceGrant): boolean {
    try {
        return options.isGrantCurrent(grant) === true;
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

async function resolveAuthorizedServiceConnection(
    socket: Socket,
    options: RuntimeCommandsServiceOptions,
    isClosing: () => boolean,
    owners: ReadonlySet<SessionOwner>,
    activeSessionSockets: ReadonlyMap<string, Socket>
): Promise<AuthorizedServiceConnection> {
    const authentication = await readCommandsServiceAuthenticationFrame(socket);
    if (isClosing()) throw new Error("Commands service is shutting down.");
    const claims = verifyCommandsServiceGrantToken(options.secret, authentication.token);
    if (!claims || !isGrantCurrent(options, claims)) throw new Error("Commands service authentication failed.");
    if (owners.size >= MAX_RETAINED_FRONTENDS) throw new Error("Commands service frontend capacity reached.");

    const resolved = options.resolveScope(claims);
    assertScopeMatchesGrant(claims, resolved);
    if (!isScopeAuthorized(resolved)) throw new Error("Commands service grant is unavailable or revoked.");

    const serviceSessionId = serviceSessionIdentity(claims, resolved);
    if (activeSessionSockets.has(serviceSessionId)) {
        throw new Error("Commands service session is already connected.");
    }
    return { claims, resolved, serviceSessionId };
}

function countActiveTasks(sessions: ReadonlyMap<string, SessionState>): number {
    let activeTasks = 0;
    for (const state of sessions.values()) activeTasks += state.cancellations.size;
    return activeTasks;
}

function createSessionState(serviceSessionId: string, taskDirectory: string): SessionState {
    const state = {} as SessionState;
    const taskStore = new DurableCommandTaskStore({
        directory: taskDirectory,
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
        grants: new Set<GrantLease>(),
        cancellations: new Map<string, () => Promise<void>>(),
        owners: new Set<SessionOwner>(),
        taskStore,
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

function registerTaskCancellation(state: SessionState, taskId: string, cancel: () => Promise<void>): () => void {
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
    const scheduler = options.scheduler ?? new CommandScheduler();
    const sockets = new Set<Socket>();
    const sessions = new Map<string, SessionState>();
    const activeSessionSockets = new Map<string, Socket>();
    const owners = new Set<SessionOwner>();
    let isClosing = false;
    let closePromise: Promise<void> | undefined;
    let socketIdentity: Stats | undefined;

    const server = createServer((socket) => {
        if (isClosing || sockets.size >= MAX_ACTIVE_CONNECTIONS) {
            socket.destroy();
            return;
        }
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        void accept(socket).catch(() => socket.destroy());
    });

    interface ConnectionProgress {
        state?: SessionState;
        lease?: GrantLease;
        serviceSessionId?: string;
        owner?: SessionOwner;
        running?: Awaited<ReturnType<typeof startCommandsServer>>;
    }

    async function startConnection(socket: Socket, progress: ConnectionProgress): Promise<void> {
        const { claims, resolved, serviceSessionId } = await resolveAuthorizedServiceConnection(
            socket,
            options,
            () => isClosing,
            owners,
            activeSessionSockets
        );
        progress.serviceSessionId = serviceSessionId;

        let state = sessions.get(serviceSessionId);
        if (!state) {
            if (sessions.size >= MAX_RETAINED_SESSIONS) throw new Error("Commands service session capacity reached.");
            state = createSessionState(serviceSessionId, resolved.taskDirectory);
            sessions.set(serviceSessionId, state);
        }
        progress.state = state;

        const lease: GrantLease = {
            claims,
            scope: resolved,
            active: true,
            isCurrent: () => lease.active && Date.now() < claims.expiresAt && isGrantCurrent(options, claims) && isScopeAuthorized(resolved)
        };
        progress.lease = lease;
        state.grants.add(lease);
        activeSessionSockets.set(serviceSessionId, socket);

        const authorizedScope: ResolvedCommandsScope = {
            ...resolved,
            isAuthorized: () => lease.isCurrent()
        };
        const transport = new CommandsServiceServerTransport(socket, serviceSessionId, () => lease.isCurrent());
        progress.running = await startCommandsServer(authorizedScope, transport, {
            scheduler,
            taskStore: state.taskStore,
            registerTaskCancellation: (taskId, cancel) => registerTaskCancellation(state, taskId, cancel)
        });
        if (isClosing) throw new Error("Commands service is shutting down.");
    }

    function attachSessionOwner(socket: Socket, progress: ConnectionProgress): void {
        const state = progress.state!;
        const lease = progress.lease!;
        const serviceSessionId = progress.serviceSessionId!;
        const activeServer = progress.running!;
        let ownerClosePromise: Promise<void> | undefined;
        const notify = (task: Task): void => {
            if (!lease.isCurrent()) return;
            void activeServer.server.server.server
                .notification({
                    method: "notifications/tasks/status",
                    params: task
                })
                .catch(() => {});
        };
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
                    if (activeSessionSockets.get(serviceSessionId) === socket) activeSessionSockets.delete(serviceSessionId);
                    if (state.notify === notify) state.notify = undefined;
                    try {
                        await activeServer.close();
                    } finally {
                        state.owners.delete(owner);
                        owners.delete(owner);
                    }
                })();
                return ownerClosePromise;
            }
        };
        progress.owner = owner;
        state.owners.add(owner);
        owners.add(owner);
        state.notify = notify;
        const monitor = setInterval(() => {
            if (!lease.isCurrent()) void owner.close();
        }, GRANT_RECHECK_INTERVAL_MS);
        monitor.unref?.();

        socket.once("close", () => {
            if (activeSessionSockets.get(serviceSessionId) === socket) activeSessionSockets.delete(serviceSessionId);
            if (state.notify === notify) state.notify = undefined;
            owner.detached = true;
            closeDisconnectedOwners(state);
        });
    }

    async function cleanupFailedConnection(socket: Socket, progress: ConnectionProgress): Promise<void> {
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
        socket.destroy();
    }

    async function accept(socket: Socket): Promise<void> {
        const progress: ConnectionProgress = {};
        try {
            await startConnection(socket, progress);
            attachSessionOwner(socket, progress);
            await sendCommandsServiceReady(socket);
        } catch {
            await cleanupFailedConnection(socket, progress);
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
                for (const socket of sockets) socket.destroy();
                const outcomes = await Promise.allSettled(Array.from(owners, (owner) => owner.close()));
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
