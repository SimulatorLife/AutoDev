/**
Owner-scoped client adapter for explicit durable Commands native Tasks access.

Each operation binds exclusively to the trusted `(role, workspace, actor)`
supplied by the caller's own boundary, mints a short-lived signed `operator`
grant for the Runtime Commands service, invokes the native MCP Tasks protocol
(`tasks/get`, `tasks/result`, `tasks/list`, `tasks/cancel`) over
`CommandsServiceClientTransport`, and closes the connection on completion.

Execution IDs and cursors are treated strictly as opaque protocol parameters;
neither they nor execution operation inputs can supply or widen authority.
*/
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { isTerminal } from "@modelcontextprotocol/sdk/experimental/tasks/interfaces.js";
import {
    type CallToolResult,
    CallToolResultSchema,
    CancelTaskResultSchema,
    GetTaskResultSchema,
    ListTasksResultSchema,
    type Task,
    TaskSchema
} from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";

import { resolveCommandsScope } from "../mcp/commands-main.ts";
import { type CommandsServiceGrantInput, issueCommandsServiceGrantToken } from "../mcp/commands-service.ts";
import {
    type CommandsServiceOrigin,
    type CommandsServiceOriginAuthority,
    type CommandsServiceOriginContext,
    createCommandsServiceOriginAuthority,
    OPERATOR_ORIGIN_MAX_LIFETIME_MS,
    operatorOriginActorSchema
} from "../mcp/commands-service-origin.ts";
import { CommandsServiceClientTransport } from "../mcp/commands-service-transport.ts";
import { createExternalProjectPolicy } from "../mcp/external-project-policy.ts";
import { resolveCurrentExternalWorkspace } from "../mcp/external-workspace-state.ts";
import { SESSION_GRANT_META_KEY, verifySessionGrant } from "../mcp/session-grant.ts";
import { isRecord } from "../shared/core-contract.ts";
import { hasRoleContract } from "../shared/execution-contract.ts";
import { readLocalAdmission } from "../shared/local-admission.ts";
import { chatgptConversationDigest } from "../shared/native-session-observation.ts";
import { type CommandsServiceHostState, readCommandsServiceHostSecret, readCommandsServiceHostState } from "./commands-service-host.ts";

export const DEFAULT_OPERATOR_GRANT_TTL_MS = 30_000;
const MAX_OPAQUE_PARAMETER_LENGTH = 128;
const CHATGPT_CONVERSATION_META_KEY = "openai/session";
const MAX_CONVERSATION_IDENTITY_LENGTH = 512;

export interface CommandsServiceTaskScopeBinding {
    /**
    Trusted Runtime role resolved by the caller's own boundary.
    */
    readonly role: string;
    /**
    Trusted physical workspace path resolved by the caller's own boundary.
    */
    readonly workspace: string;
    /**
    Trusted authenticated operator actor identity.
    */
    readonly actor: string;
    /**
    Optional trusted MCP request `_meta` supplied by the transport, never
    operation inputs.
    */
    readonly metadata?: unknown;
    /**
    Optional cancellation signal from the caller's transport.
    */
    readonly signal?: AbortSignal | undefined;
}

export interface CommandsServiceTaskTransportBinding {
    /**
    Trusted Runtime role resolved by the caller's own boundary.
    */
    readonly role: string;
    /**
    Trusted physical workspace path resolved by the caller's own boundary.
    */
    readonly workspace: string;
    /**
    Trusted authenticated operator actor identity, used only when the
    transport carries neither a local session grant nor an external ChatGPT
    conversation identity.
    */
    readonly actor?: string | null | undefined;
    /**
    Trusted MCP request `_meta` supplied by the transport, never operation
    inputs.
    */
    readonly metadata?: unknown;
    /**
    Optional cancellation signal from the caller's transport.
    */
    readonly signal?: AbortSignal | undefined;
}

export interface CommandsServiceTaskAdapterContext {
    readonly repositoryRoot: string;
    readonly home: string;
    readonly codexHome: string;
    readonly catalogueWorkspace: string;
    readonly moduleDirectory?: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly grantTtlMs?: number;
    readonly requestTimeoutMs?: number;
}

export interface CommandsServiceTaskClient {
    request<T extends z.ZodType>(
        request: { readonly method: string; readonly params?: Record<string, unknown> },
        resultSchema: T,
        options?: { readonly signal?: AbortSignal; readonly timeout?: number }
    ): Promise<z.infer<T>>;
    close?(): Promise<void>;
}

export interface CommandsServiceTaskSessionOptions {
    readonly signal?: AbortSignal | undefined;
    readonly requestTimeoutMs?: number | undefined;
}

export interface CommandsServiceTaskAdapterDependencies {
    readonly readHostState?: (codexHome: string) => CommandsServiceHostState | undefined;
    readonly readHostSecret?: (codexHome: string) => string | null;
    readonly readLocalAdmission?: typeof readLocalAdmission;
    readonly resolveExternalWorkspace?: typeof resolveCurrentExternalWorkspace;
    readonly createOriginAuthority?: (context: CommandsServiceOriginContext) => CommandsServiceOriginAuthority;
    readonly resolveScope?: typeof resolveCommandsScope;
    readonly realpath?: (target: string) => string;
    readonly now?: () => number;
    readonly connectClient?: (connection: {
        readonly socketPath: string;
        readonly token: string;
        readonly signal?: AbortSignal;
    }) => Promise<CommandsServiceTaskClient>;
}

export interface CommandsServiceTaskPage {
    readonly tasks: readonly Task[];
    readonly nextCursor?: string;
}

export interface CommandsServiceTaskSession {
    get(taskId: string): Promise<Task>;
    result(taskId: string): Promise<CallToolResult>;
    list(cursor?: string): Promise<CommandsServiceTaskPage>;
    cancel(taskId: string): Promise<Task>;
}

export interface CommandsServiceTaskAdapter {
    forScope(binding: CommandsServiceTaskScopeBinding): CommandsServiceTaskSession;
    forTransportContext?(binding: CommandsServiceTaskTransportBinding): CommandsServiceTaskSession;
}

export interface CommandsServiceTaskTransportAdapter extends CommandsServiceTaskAdapter {
    forTransportContext(binding: CommandsServiceTaskTransportBinding): CommandsServiceTaskSession;
}

async function closeQuietly(close: () => Promise<void>): Promise<void> {
    try {
        await close();
    } catch {
        // Best-effort cleanup of a short-lived client transport.
    }
}

async function defaultConnectClient(connection: { readonly socketPath: string; readonly token: string }): Promise<CommandsServiceTaskClient> {
    const transport = new CommandsServiceClientTransport({
        socketPath: connection.socketPath,
        token: connection.token
    });
    const client = new Client({
        name: "autodev-commands-service-task-adapter",
        version: "1.0.0"
    });
    try {
        await client.connect(transport);
    } catch (error) {
        await closeQuietly(() => transport.close());
        throw error;
    }
    return {
        request: (request, resultSchema, options) => client.request(request, resultSchema, options),
        close: async () => {
            try {
                await client.close();
            } finally {
                await closeQuietly(() => transport.close());
            }
        }
    };
}

function assertOpaqueParameter(value: string, label: string): string {
    if (typeof value !== "string" || value.trim().length === 0 || value.length > MAX_OPAQUE_PARAMETER_LENGTH) {
        throw new Error(`Invalid Commands task ${label}.`);
    }
    return value;
}

interface ValidatedTaskBinding {
    readonly role: string;
    readonly workspace: string;
    readonly actor: string | undefined;
    readonly metadata: unknown;
    readonly signal: AbortSignal | undefined;
}

function validateScopeBinding(binding: CommandsServiceTaskScopeBinding): ValidatedTaskBinding {
    if (!hasRoleContract(binding.role)) throw new Error("Commands service task binding requires an admitted role.");
    if (!path.isAbsolute(binding.workspace)) throw new Error("Commands service task binding requires an absolute workspace path.");
    const parsedActor = operatorOriginActorSchema.safeParse(binding.actor);
    if (!parsedActor.success) throw new Error("Commands service task binding requires a valid operator actor identity.");
    return {
        role: binding.role,
        workspace: binding.workspace,
        actor: parsedActor.data,
        metadata: binding.metadata,
        signal: binding.signal
    };
}

function validateTransportBinding(binding: CommandsServiceTaskTransportBinding): ValidatedTaskBinding {
    if (!hasRoleContract(binding.role)) throw new Error("Commands service task binding requires an admitted role.");
    if (!path.isAbsolute(binding.workspace)) throw new Error("Commands service task binding requires an absolute workspace path.");
    let actor: string | undefined;
    if (binding.actor !== undefined && binding.actor !== null) {
        const parsedActor = operatorOriginActorSchema.safeParse(binding.actor);
        if (!parsedActor.success) throw new Error("Commands service task binding requires a valid operator actor identity.");
        actor = parsedActor.data;
    }
    return {
        role: binding.role,
        workspace: binding.workspace,
        actor,
        metadata: binding.metadata,
        signal: binding.signal
    };
}

function hasDefinedMetadataKey(metadata: Record<string, unknown>, key: string): boolean {
    return Object.hasOwn(metadata, key) && metadata[key] !== undefined;
}

function extractChatgptConversationKey(raw: unknown): string {
    if (typeof raw !== "string" || raw.trim().length === 0 || raw.length > MAX_CONVERSATION_IDENTITY_LENGTH) {
        throw new Error(`Commands service task transport carries an invalid "${CHATGPT_CONVERSATION_META_KEY}" identity.`);
    }
    return chatgptConversationDigest(raw.trim());
}

interface VerifiedTransportOrigin {
    readonly origin: Exclude<CommandsServiceOrigin, { kind: "discovery" }>;
    readonly expiresAt: number;
    readonly scopeKey: string;
}

function verifyTransportOrigin(options: {
    readonly binding: ValidatedTaskBinding;
    readonly canonicalWorkspace: string;
    readonly currentTime: number;
    readonly grantTtlMs: number;
    readonly codexHome: string;
    readonly externalContext: {
        readonly repositoryRoot: string;
        readonly home: string;
        readonly codexHome: string;
    };
    readonly readAdmission: typeof readLocalAdmission;
    readonly resolveExternal: typeof resolveCurrentExternalWorkspace;
}): VerifiedTransportOrigin {
    const { binding, canonicalWorkspace, currentTime, grantTtlMs, codexHome, externalContext, readAdmission, resolveExternal } = options;
    const metadata = isRecord(binding.metadata) ? binding.metadata : undefined;
    const hasLocalGrant = metadata !== undefined && hasDefinedMetadataKey(metadata, SESSION_GRANT_META_KEY);
    const hasExternalConversation = metadata !== undefined && hasDefinedMetadataKey(metadata, CHATGPT_CONVERSATION_META_KEY);

    if (hasLocalGrant && hasExternalConversation) {
        throw new Error("Commands service task transport cannot carry both local and external owner credentials.");
    }

    if (hasLocalGrant) {
        const admission = readAdmission(codexHome);
        if (!admission) throw new Error("Local gateway admission is unavailable.");
        const rawGrant = metadata[SESSION_GRANT_META_KEY];
        const claims = verifySessionGrant(admission.secret, rawGrant, currentTime);
        if (!claims || typeof rawGrant !== "string") {
            throw new Error(`Commands service task transport requires a valid "${SESSION_GRANT_META_KEY}" session grant.`);
        }
        if (claims.role !== binding.role || claims.workspace !== canonicalWorkspace) {
            throw new Error("Session grant scope does not match the trusted caller binding.");
        }
        return {
            origin: { kind: "local", grant: rawGrant },
            expiresAt: Math.min(currentTime + grantTtlMs, claims.expiresAt),
            scopeKey: JSON.stringify([binding.role, canonicalWorkspace, "local", claims.session])
        };
    }

    if (hasExternalConversation) {
        const conversationKey = extractChatgptConversationKey(metadata[CHATGPT_CONVERSATION_META_KEY]);
        const admission = readAdmission(codexHome);
        if (!admission) throw new Error("Local gateway admission is unavailable.");
        const selection = { ...externalContext, policy: createExternalProjectPolicy(externalContext) };
        const resolved = resolveExternal(selection, admission.secret, {
            conversationKey,
            role: binding.role,
            now: currentTime
        });
        if (!resolved) {
            throw new Error("External conversation workspace binding is unavailable, expired, or revoked.");
        }
        if (resolved.claims.role !== binding.role || resolved.claims.workspace !== canonicalWorkspace) {
            throw new Error("External conversation workspace binding does not match the trusted caller binding.");
        }
        return {
            origin: { kind: "external", conversationKey, session: resolved.claims.session },
            expiresAt: Math.min(currentTime + grantTtlMs, resolved.claims.expiresAt),
            scopeKey: JSON.stringify([binding.role, canonicalWorkspace, "external", conversationKey, resolved.claims.session])
        };
    }

    if (!binding.actor) {
        throw new Error("Commands service task binding requires an operator actor or verified transport owner.");
    }
    return {
        origin: { kind: "operator", actor: binding.actor },
        expiresAt: currentTime + grantTtlMs,
        scopeKey: JSON.stringify([binding.role, canonicalWorkspace, "operator", binding.actor])
    };
}

function abortError(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error("Commands service task request was aborted.");
}

function buildRequestOptions(
    signal: AbortSignal | undefined,
    requestTimeoutMs: number | undefined
): { readonly signal?: AbortSignal; readonly timeout?: number } {
    return {
        ...(signal !== undefined && { signal }),
        ...(requestTimeoutMs !== undefined && { timeout: requestTimeoutMs })
    };
}

async function getNativeTask(
    client: CommandsServiceTaskClient,
    taskId: string,
    requestOptions: { readonly signal?: AbortSignal; readonly timeout?: number }
): Promise<Task> {
    const response = await client.request({ method: "tasks/get", params: { taskId } }, GetTaskResultSchema, requestOptions);
    return TaskSchema.parse(response);
}

/**
Cancel one native task, physically at most once, and report its terminal
state even when another caller settled it first.

The SDK's `tasks/cancel` handler refuses an already-terminal task before it
reaches the durable store, so a repeated cancellation of a settled task is a
protocol refusal rather than an idempotent store answer. The adapter reads
the task it owns first and returns that terminal task without cancelling
again. When another caller settles the task between that read and the
cancellation, the cancellation fails and the adapter re-reads the task: the
observed state decides the outcome, not the failure text, because the SDK's
own refusal and the durable store's transition guard word that refusal
differently. A cancellation that fails and leaves the task unproven rethrows
the original failure.
*/
async function cancelNativeTaskIdempotently(
    client: CommandsServiceTaskClient,
    taskId: string,
    requestOptions: { readonly signal?: AbortSignal; readonly timeout?: number }
): Promise<Task> {
    const current = await getNativeTask(client, taskId, requestOptions);
    if (isTerminal(current.status)) return current;
    try {
        const response = await client.request({ method: "tasks/cancel", params: { taskId } }, CancelTaskResultSchema, requestOptions);
        return TaskSchema.parse(response);
    } catch (error) {
        try {
            const observed = await getNativeTask(client, taskId, requestOptions);
            if (isTerminal(observed.status)) return observed;
        } catch {
            // The re-read could not prove that the task settled.
        }
        throw error;
    }
}

/**
Bind native Tasks lifecycle methods to an already-open owner `Client` without
opening a second Commands service connection or closing the owner's client.

Because `startRuntimeCommandsService` enforces a single active socket per
`serviceSessionId`, callers that already hold the live MCP owner connection
should use this session wrapper instead of opening a competing transport.
*/
export function createCommandsServiceTaskSessionFromClient(
    client: CommandsServiceTaskClient,
    options: CommandsServiceTaskSessionOptions = {}
): CommandsServiceTaskSession {
    const requestTimeoutMs = options.requestTimeoutMs;
    if (requestTimeoutMs !== undefined && (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0)) {
        throw new Error("Commands service task request timeout must be a positive integer.");
    }
    const signal = options.signal;
    const requestOptions = buildRequestOptions(signal, requestTimeoutMs);
    const guardAbort = (): void => {
        if (signal?.aborted) throw abortError(signal);
    };

    return {
        get: (taskId: string) => {
            try {
                guardAbort();
                const opaqueId = assertOpaqueParameter(taskId, "identifier");
                return getNativeTask(client, opaqueId, requestOptions);
            } catch (error) {
                return Promise.reject(error);
            }
        },
        result: async (taskId: string) => {
            guardAbort();
            const opaqueId = assertOpaqueParameter(taskId, "identifier");
            const response = await client.request({ method: "tasks/result", params: { taskId: opaqueId } }, CallToolResultSchema, requestOptions);
            return CallToolResultSchema.parse(response);
        },
        list: async (cursor?: string) => {
            guardAbort();
            const parameters = cursor === undefined ? {} : { cursor: assertOpaqueParameter(cursor, "cursor") };
            const response = await client.request({ method: "tasks/list", params: parameters }, ListTasksResultSchema, requestOptions);
            return {
                tasks: response.tasks.map((task) => TaskSchema.parse(task)),
                ...(response.nextCursor !== undefined && { nextCursor: response.nextCursor })
            };
        },
        cancel: (taskId: string) => {
            try {
                guardAbort();
                const opaqueId = assertOpaqueParameter(taskId, "identifier");
                return cancelNativeTaskIdempotently(client, opaqueId, requestOptions);
            } catch (error) {
                return Promise.reject(error);
            }
        }
    };
}

/**
Create an owner-scoped adapter that talks to the Runtime Commands service's
native MCP Tasks endpoints (`tasks/get`, `tasks/result`, `tasks/list`,
`tasks/cancel`) using short-lived actor-bound `operator` grants with
`taskLifecycleOnly: true`.

Auxiliary task-lifecycle connections attach to the owner's shared
`SessionState` without claiming or replacing `activeSessionSockets` and expose
only native Tasks methods (never launching a second Commands executor).
Connections for the same `(role, workspace, actor)` are serialized within this
adapter, and `operator` origins remain strictly actor-scoped with no visibility
into `local` or `external` agent sessions.
*/
export function createCommandsServiceTaskAdapter(
    context: CommandsServiceTaskAdapterContext,
    dependencies: CommandsServiceTaskAdapterDependencies = {}
): CommandsServiceTaskTransportAdapter {
    if (![context.repositoryRoot, context.home, context.codexHome, context.catalogueWorkspace].every(path.isAbsolute)) {
        throw new Error("Commands service task adapter requires trusted absolute Runtime paths.");
    }
    const grantTtlMs = context.grantTtlMs ?? DEFAULT_OPERATOR_GRANT_TTL_MS;
    if (!Number.isSafeInteger(grantTtlMs) || grantTtlMs <= 0 || grantTtlMs > OPERATOR_ORIGIN_MAX_LIFETIME_MS) {
        throw new Error("Commands service operator grant lifetime is outside its bound.");
    }
    const requestTimeoutMs = context.requestTimeoutMs;
    if (requestTimeoutMs !== undefined && (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0)) {
        throw new Error("Commands service task request timeout must be a positive integer.");
    }

    const moduleDirectory = context.moduleDirectory ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "mcp");
    const readHostState = dependencies.readHostState ?? readCommandsServiceHostState;
    const readHostSecret = dependencies.readHostSecret ?? readCommandsServiceHostSecret;
    const readAdmission = dependencies.readLocalAdmission ?? readLocalAdmission;
    const resolveExternal = dependencies.resolveExternalWorkspace ?? resolveCurrentExternalWorkspace;
    const createOriginAuthority = dependencies.createOriginAuthority ?? createCommandsServiceOriginAuthority;
    const resolveScope = dependencies.resolveScope ?? resolveCommandsScope;
    const realpath = dependencies.realpath ?? realpathSync;
    const now = dependencies.now ?? Date.now;
    const connectClient = dependencies.connectClient ?? defaultConnectClient;
    const scopeQueues = new Map<string, Promise<void>>();

    const originContext: CommandsServiceOriginContext = {
        repositoryRoot: context.repositoryRoot,
        home: context.home,
        codexHome: context.codexHome,
        catalogueWorkspace: context.catalogueWorkspace
    };
    const externalContext = {
        repositoryRoot: context.repositoryRoot,
        home: context.home,
        codexHome: context.codexHome
    };

    const serializeScope = async <T>(scopeKey: string, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> => {
        const previous = scopeQueues.get(scopeKey);
        const turn = Promise.withResolvers<void>();
        const tail = turn.promise;
        scopeQueues.set(scopeKey, tail);
        try {
            if (previous) await previous;
            if (signal?.aborted) throw abortError(signal);
            return await work();
        } finally {
            turn.resolve();
            if (scopeQueues.get(scopeKey) === tail) scopeQueues.delete(scopeKey);
        }
    };

    const withBoundSession = <T>(binding: ValidatedTaskBinding, operation: (session: CommandsServiceTaskSession) => Promise<T>): Promise<T> => {
        let hostState: CommandsServiceHostState | undefined;
        let secret: string | null;
        let canonicalWorkspace: string;
        let initialOrigin: VerifiedTransportOrigin;
        try {
            if (binding.signal?.aborted) throw abortError(binding.signal);
            hostState = readHostState(context.codexHome);
            if (!hostState) throw new Error("The Runtime Commands service is unavailable.");
            secret = readHostSecret(context.codexHome);
            if (!secret) throw new Error("The Runtime Commands service key is unavailable.");
            canonicalWorkspace = realpath(binding.workspace);
            initialOrigin = verifyTransportOrigin({
                binding,
                canonicalWorkspace,
                currentTime: now(),
                grantTtlMs,
                codexHome: context.codexHome,
                externalContext,
                readAdmission,
                resolveExternal
            });
        } catch (error) {
            return Promise.reject(error);
        }
        const resolvedHostState = hostState;
        const resolvedSecret = secret;
        return serializeScope(initialOrigin.scopeKey, binding.signal, async () => {
            const currentTime = now();
            const verifiedOrigin = verifyTransportOrigin({
                binding,
                canonicalWorkspace,
                currentTime,
                grantTtlMs,
                codexHome: context.codexHome,
                externalContext,
                readAdmission,
                resolveExternal
            });
            const environment: NodeJS.ProcessEnv = {
                ...process.env,
                ...context.environment,
                HOME: context.home,
                CODEX_HOME: context.codexHome,
                AUTODEV_REPO_ROOT: context.repositoryRoot,
                AUTODEV_AGENT_ROLE: binding.role,
                AUTODEV_MCP_WORKSPACE: canonicalWorkspace,
                AUTODEV_XACPX_WORKSPACE: canonicalWorkspace
            };
            const resolved = resolveScope({
                moduleDirectory,
                env: environment,
                args: ["--role", binding.role, "--workspace", canonicalWorkspace],
                home: context.home
            });
            if (resolved.role !== binding.role || resolved.workspace !== canonicalWorkspace) {
                throw new Error("Commands service task scope does not match the trusted caller binding.");
            }
            if (resolved.isAuthorized() !== true) {
                throw new Error("Commands service task grant is unavailable or revoked.");
            }

            const authority = createOriginAuthority(originContext);
            const grant: CommandsServiceGrantInput = {
                role: resolved.role,
                workspace: resolved.workspace,
                workspaceId: resolved.workspaceId,
                commandProfile: resolved.commandProfile,
                catalogueRevision: resolved.digest,
                origin: verifiedOrigin.origin,
                generation: resolvedHostState.generation,
                taskLifecycleOnly: true,
                expiresAt: verifiedOrigin.expiresAt
            };
            const token = issueCommandsServiceGrantToken(resolvedSecret, grant, authority, currentTime);

            const client = await connectClient({
                socketPath: resolvedHostState.socketPath,
                token,
                ...(binding.signal !== undefined && { signal: binding.signal })
            });
            try {
                const session = createCommandsServiceTaskSessionFromClient(client, {
                    signal: binding.signal,
                    requestTimeoutMs
                });
                return await operation(session);
            } finally {
                if (client.close) await closeQuietly(() => client.close!());
            }
        });
    };

    const bindSession = (binding: ValidatedTaskBinding): CommandsServiceTaskSession => ({
        get: (taskId: string) => withBoundSession(binding, (session) => session.get(taskId)),
        result: (taskId: string) => withBoundSession(binding, (session) => session.result(taskId)),
        list: (cursor?: string) => withBoundSession(binding, (session) => session.list(cursor)),
        cancel: (taskId: string) => withBoundSession(binding, (session) => session.cancel(taskId))
    });

    return {
        forScope(rawBinding: CommandsServiceTaskScopeBinding): CommandsServiceTaskSession {
            return bindSession(validateScopeBinding(rawBinding));
        },
        forTransportContext(rawBinding: CommandsServiceTaskTransportBinding): CommandsServiceTaskSession {
            return bindSession(validateTransportBinding(rawBinding));
        }
    };
}
