/**
OpenCLI site process runner and authenticated role-turn service.
The upstream Browser Bridge owns the browser and adapter slot lifecycle.
*/

import { type ChildProcess, type ChildProcessByStdio, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type { Readable } from "node:stream";

import { waitForBridgeReady } from "@jackwener/opencli/browser/bridge-readiness";
import * as daemonClient from "@jackwener/opencli/browser/daemon-client";
import { resolveDaemonLaunchSpec } from "@jackwener/opencli/browser/daemon-lifecycle";
import {
    type EndpointHost,
    isRecord,
    type ListenerPort,
    resolveServiceHost,
    resolveServicePort,
    serviceEndpointUrl
} from "@simulatorlife/autodev-core";
import { autodevRunDirectory } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { type OpencliCommand, resolveOpencliCommand } from "@simulatorlife/autodev-runtime/shared/executables";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { sendJson, signInRequiredBody } from "@simulatorlife/autodev-runtime/shared/provider-http";
import {
    OPENCLI_PROVIDER_SITES,
    OPENCLI_PROVIDERS,
    OPENCLI_SITES,
    opencliModelId,
    type OpencliProvider,
    type OpencliSite
} from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import { providerPhasesField, type ProviderPhaseTiming } from "@simulatorlife/autodev-runtime/telemetry/provider-phases";
import { z } from "zod";

import { readProcessStartIdentitySync } from "../mcp/command-process-tree.ts";
import { isLoopbackAddress, isRouterAuthorizationValid } from "../router/auth.ts";
import { type ProviderRoute } from "../router/routing.ts";
import { ROUTES, ROUTING_POLICY } from "../router/routing-state.ts";
import { createChatgptConversationRoleStore } from "../shared/chatgpt-conversation-roles.ts";
import { operatorCodexHome } from "../shared/codex-login.ts";
import { hasRoleContract, providerContract } from "../shared/execution-contract.ts";
import { readHttpRequestBody } from "../shared/http-request-body.ts";
import {
    checkOpencliBrowserBridgeReadiness,
    createOpencliBridgeReadiness,
    type OpencliBrowserBridgeReadiness
} from "../shared/opencli-bridge-readiness.ts";
import {
    LABEL_OPENCLI_PROXY,
    OPENCLI_MAINTENANCE_PREFIX,
    OPENCLI_MAINTENANCE_STATUS_PATH,
    opencliMaintenanceRequestSchema
} from "../shared/opencli-maintenance.ts";
import { OPENCLI_RUNTIME_IDENTITY_PATH, type OpencliRuntimeIdentity, readOpencliRuntimeIdentity } from "../shared/opencli-runtime-identity.ts";
import {
    OPENCLI_SETTLEMENT_REASONS,
    type OpencliExecutionRecord,
    OpencliExecutionStore,
    opencliRequestDigest,
    type OpencliSettlementReason,
    sanitizeOpencliDiagnostic
} from "./opencli-executions.ts";
import { isReleaseSuperseded, OpencliMaintenanceOwner, retireWhenSuperseded } from "./opencli-maintenance-owner.ts";
import { classifyOpencliFailure } from "./opencli-readiness.ts";
import {
    executeOpencliRoleTurn,
    OPENCLI_DEFAULT_PORT,
    OPENCLI_ROLE_TURN_PATH,
    OPENCLI_ROLE_TURNS_PREFIX,
    OPENCLI_ROUTER_AUTH_VARIABLE,
    type OpencliRoleBindings,
    opencliRoleTurnBudgetSeconds,
    opencliRoleTurnSchema
} from "./opencli-role.ts";
import { OPENCLI_SITE_SPECS, OpencliCommandError, opencliOperatorAction, parseOpencliOutput } from "./opencli-turn.ts";

type JsonRecord = Record<string, unknown>;
type OpencliRoleTurnTask = z.infer<typeof opencliRoleTurnSchema>;

/**
The body of a role turn, or null when it is not a readable JSON body.
*/
async function readJsonBody(request: IncomingMessage, response: ServerResponse): Promise<unknown> {
    try {
        const body = await readHttpRequestBody(request, response, { maxBytes: MAX_ROLE_TURN_BYTES });
        return JSON.parse(body.toString("utf8")) as unknown;
    } catch {
        return null;
    }
}

/**
Whether the transport may serve this provider, role and app combination. A
gateway site's new conversation must carry the challenge that binds it to the
role, so no task ever runs in a conversation the gateway cannot place.
*/
function isRoleSurfaceAllowed(task: OpencliRoleTurnTask): boolean {
    const ingress = providerContract(task.provider).mcpIngress;
    return (
        hasRoleContract(task.role) &&
        ROUTING_POLICY.providerReachesRoleMcp(task.provider, task.role) &&
        (ingress === "gateway"
            ? Boolean(task.mcpApp) && (task.conversationId !== null || task.roleBinding !== null)
            : task.mcpApp === null && task.roleBinding === null)
    );
}

/**
The terminal state of a role turn that did not complete, and the reason it
reached that state.
*/
interface OpencliTerminalFailure {
    readonly state: "cancelled" | "failed";
    readonly settled: boolean;
    readonly settlementReason: OpencliSettlementReason;
    readonly error: { readonly message: string; readonly code: string; readonly exitCode: number | null };
}

/**
The terminal state of a turn the provider refused with a command error.
*/
function commandErrorFailure(error: OpencliCommandError, isAborted: boolean, isShuttingDown: boolean): OpencliTerminalFailure {
    const isSettled = error.settled !== false;
    const isCancelled = error.code === "CANCELLED" || isAborted;
    const knownReason = (OPENCLI_SETTLEMENT_REASONS as readonly string[]).includes(error.settlementReason ?? "")
        ? (error.settlementReason as OpencliSettlementReason)
        : null;
    const settlementReason: OpencliSettlementReason = isSettled
        ? isShuttingDown
            ? "service_shutdown_settled"
            : (knownReason ?? (isCancelled ? "cancelled" : "provider_failed"))
        : "cleanup_unverified";
    return {
        state: isCancelled ? "cancelled" : "failed",
        settled: isSettled,
        settlementReason,
        error: {
            message: error.message,
            code: error.code,
            exitCode: error.exitCode
        }
    };
}

/**
The terminal state of a turn that failed for a reason the provider never
reported. The command itself is never exposed: it contains the prompt.
*/
function unexpectedFailure(isChildSpawned: boolean, isAborted: boolean, isShuttingDown: boolean): OpencliTerminalFailure {
    const message = "OpenCLI browser service could not execute the turn; inspect service health.";
    const isSettled = !isChildSpawned;
    const settlementReason: OpencliSettlementReason = isSettled
        ? isShuttingDown
            ? "service_shutdown_settled"
            : isAborted
              ? "cancelled"
              : "provider_failed"
        : "cleanup_unverified";
    return {
        state: isAborted ? "cancelled" : "failed",
        settled: isSettled,
        settlementReason,
        error: { message, code: "COMMAND_EXEC", exitCode: null }
    };
}

export const PROVIDER = "opencli";
const MAX_ROLE_TURN_BYTES = 512 * 1024;
const KILL_GRACE_MS = 2000;
const CANCEL_SETTLE_MS = 5000;
const MODEL_LIST_TTL_MS = 15 * 60 * 1000;
const SITE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u;
const MODEL_LIST_TIMEOUT_MS = 25_000;

const SAFE_CHILD_ENV_KEYS = [
    "PATH",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "TERM",
    "CODEX_HOME",
    "AUTODEV_HOME",
    "OPENCLI_GEMINI_ACCOUNT",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "NO_COLOR",
    "FORCE_COLOR"
] as const;

function sanitizeOpencliChildEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const clean: NodeJS.ProcessEnv = {};
    for (const key of SAFE_CHILD_ENV_KEYS) {
        const value = source[key];
        if (value !== undefined) clean[key] = value;
    }
    return clean;
}

export interface OpencliRunRequest {
    readonly args: readonly string[];
    readonly signal: AbortSignal;
    readonly onProgress?: (record: Record<string, unknown>) => void;
    readonly onSpawned?: (pid: number, startIdentity: string | null) => void;
    /**
  A passive probe must not create, navigate or activate browser tabs.
  Refuse the probe if the native adapter cannot guarantee that property.
  */
    readonly existingPageOnly?: boolean;
}

export type OpencliRunner = (request: OpencliRunRequest) => Promise<Record<string, unknown>[]>;

export class OpencliPassiveDiscoveryUnavailableError extends Error {
    constructor() {
        super("Native Browser Bridge does not expose a passive owned-tab model discovery command.");
        this.name = "OpencliPassiveDiscoveryUnavailableError";
    }
}

function progressRecord(line: string): JsonRecord | null {
    try {
        const record: unknown = JSON.parse(line);
        return isRecord(record) ? record : null;
    } catch {
        return null;
    }
}

export function routedSiteTabs(routes: readonly Pick<ProviderRoute, "provider" | "maxConcurrentRequests">[] = ROUTES): Record<OpencliSite, number> {
    const tabs = Object.fromEntries(OPENCLI_SITES.map((site) => [site, 1])) as Record<OpencliSite, number>;
    for (const provider of OPENCLI_PROVIDERS) {
        const limit = routes.find((route) => route.provider === provider)?.maxConcurrentRequests;
        if (limit !== undefined) tabs[OPENCLI_PROVIDER_SITES[provider]] = limit;
    }
    return tabs;
}

function nativeBridgeReadiness(): (contextId?: string) => Promise<OpencliBrowserBridgeReadiness> {
    return createOpencliBridgeReadiness(
        (contextId) => checkOpencliBrowserBridgeReadiness(daemonClient, contextId),
        async (contextId) => {
            // Recheck before starting; another native client may have started it.
            const health = await daemonClient.getDaemonHealth();
            if (health.state === "stopped") {
                const spec = resolveDaemonLaunchSpec();
                const daemon = spawn(spec.binary, spec.args, {
                    detached: true,
                    stdio: "ignore",
                    env: sanitizeOpencliChildEnvironment(process.env)
                });
                daemon.on("error", () => {});
                daemon.unref();
            }
            await waitForBridgeReady(daemonClient.getDaemonHealth, { timeoutMs: 5000, ...(contextId !== undefined && { contextId }) });
        }
    );
}

export function processRunner(
    resolveCommand: () => OpencliCommand,
    siteTabs: Readonly<Record<OpencliSite, number>>,
    live: Set<ChildProcess> = new Set(),
    bridgeReadiness: (contextId?: string) => Promise<OpencliBrowserBridgeReadiness> = nativeBridgeReadiness(),
    spawnCommand: typeof spawn = spawn
): OpencliRunner & {
    health(): Promise<{ readonly ready: boolean; readonly error: string | null }>;
    close(): void;
} {
    const childEnvironment = sanitizeOpencliChildEnvironment(process.env);
    const slotPolicy = OPENCLI_SITES.map((site) => `${site}:${siteTabs[site]}`).join(",");
    // A connected profile is pinned for the service lifetime; a disconnect
    // must never select another profile implicitly.
    let profileId: string | undefined;
    const spawnOpencli = (
        arguments_: readonly string[],
        environment: NodeJS.ProcessEnv,
        signal: AbortSignal,
        onProgress: OpencliRunRequest["onProgress"],
        onSpawned: OpencliRunRequest["onSpawned"]
    ): Promise<JsonRecord[]> =>
        new Promise((resolve, reject) => {
            if (signal.aborted) {
                reject(
                    new OpencliCommandError("turn cancelled", "CANCELLED", null, {
                        settled: true,
                        settlementReason: "rejected_before_start"
                    })
                );
                return;
            }
            const command = resolveCommand();
            const child = spawnCommand(command.command, [...command.args, ...arguments_], {
                detached: process.platform !== "win32",
                stdio: ["ignore", "pipe", "pipe", "pipe"],
                env: {
                    ...environment,
                    OPENCLI_PROGRESS_FD: onProgress ? "3" : undefined
                }
            }) as ChildProcessByStdio<null, Readable, Readable>;
            live.add(child);
            if (child.pid) {
                let startIdentity: string | null = null;
                try {
                    startIdentity = readProcessStartIdentitySync(child.pid);
                } catch {
                    // Best-effort process start identity for durable observability.
                }
                onSpawned?.(child.pid, startIdentity);
            }
            let stdout = "";
            let stderr = "";
            child.stdout.setEncoding("utf8");
            child.stderr.setEncoding("utf8");
            child.stdout.on("data", (chunk: string) => {
                stdout += chunk;
            });
            child.stderr.on("data", (chunk: string) => {
                stderr = (stderr + chunk).slice(-4000);
            });
            const progress = child.stdio[3] as Readable | null | undefined;
            if (onProgress && progress) {
                progress.setEncoding("utf8");
                let pending = "";
                progress.on("data", (chunk: string) => {
                    pending += chunk;
                    const lines = pending.split("\n");
                    pending = lines.pop() ?? "";
                    for (const line of lines) {
                        if (signal.aborted) return;
                        const record = progressRecord(line);
                        if (record) onProgress(record);
                    }
                });
            }
            let isClosed = false;
            let isSettled = false;
            let killTimer: ReturnType<typeof setTimeout> | null = null;
            let settleTimer: ReturnType<typeof setTimeout> | null = null;
            const signalChild = (name: NodeJS.Signals): void => {
                if (process.platform !== "win32" && child.pid) {
                    try {
                        process.kill(-child.pid, name);
                        return;
                    } catch {
                        // Child process group already exited.
                    }
                }
                try {
                    child.kill(name);
                } catch {
                    // Child already exited.
                }
            };
            const cleanup = (): void => {
                isClosed = true;
                live.delete(child);
                signal.removeEventListener("abort", onAbort);
                if (killTimer) clearTimeout(killTimer);
                if (settleTimer) clearTimeout(settleTimer);
            };
            const onAbort = (): void => {
                if (isClosed) return;
                signalChild("SIGTERM");
                killTimer = setTimeout(() => {
                    if (!isClosed) signalChild("SIGKILL");
                }, KILL_GRACE_MS);
                settleTimer = setTimeout(() => {
                    if (isClosed || isSettled) return;
                    isSettled = true;
                    reject(
                        new OpencliCommandError("turn cancelled: opencli did not exit after SIGKILL", "CANCELLED", null, {
                            settled: false,
                            settlementReason: "cleanup_unverified"
                        })
                    );
                }, CANCEL_SETTLE_MS);
                killTimer.unref?.();
                settleTimer.unref?.();
            };
            signal.addEventListener("abort", onAbort, { once: true });
            child.once("error", (error) => {
                if (isClosed) return;
                cleanup();
                if (isSettled) return;
                isSettled = true;
                const reason = (error as NodeJS.ErrnoException).code ?? "unknown reason";
                reject(
                    new OpencliCommandError(`OpenCLI could not start process: ${reason}`, "COMMAND_EXEC", null, {
                        settled: true,
                        settlementReason: "provider_failed"
                    })
                );
            });
            child.once("close", (code, terminationSignal) => {
                if (isClosed) return;
                cleanup();
                if (isSettled) return;
                isSettled = true;
                if (signal.aborted) {
                    reject(
                        new OpencliCommandError("turn cancelled", "CANCELLED", code, {
                            settled: false,
                            settlementReason: "cleanup_unverified"
                        })
                    );
                    return;
                }
                try {
                    if (code === null) {
                        throw new OpencliCommandError(`OpenCLI process terminated: ${terminationSignal ?? "unknown reason"}`, "COMMAND_EXEC", null, {
                            settled: false,
                            settlementReason: "cleanup_unverified"
                        });
                    }
                    const rows = parseOpencliOutput(stdout, code);
                    if (code !== 0) {
                        throw new OpencliCommandError(`OpenCLI exited with code ${code}`, "COMMAND_EXEC", code, {
                            settled: false,
                            settlementReason: "cleanup_unverified"
                        });
                    }
                    resolve(rows);
                } catch (error) {
                    if (error instanceof OpencliCommandError) {
                        const message = stderr.trim() ? `${error.message}; stderr: ${stderr.trim().slice(-800)}` : error.message;
                        reject(
                            new OpencliCommandError(message, error.code, error.exitCode, {
                                settled: error.settled !== false && error.code !== "INVALID_OUTPUT" && error.code !== "TIMEOUT",
                                settlementReason:
                                    error.settled === false || error.code === "INVALID_OUTPUT" || error.code === "TIMEOUT"
                                        ? "cleanup_unverified"
                                        : (error.settlementReason ?? "provider_failed"),
                                executionId: error.executionId
                            })
                        );
                        return;
                    }
                    reject(error);
                }
            });
        });
    const run: OpencliRunner = async ({ args, signal, onProgress, onSpawned, existingPageOnly }) => {
        const site = args[0] as OpencliSite;
        if (!OPENCLI_SITES.includes(site)) {
            throw new OpencliCommandError("Unsupported OpenCLI site.", "INVALID_OUTPUT", null, {
                settled: true,
                settlementReason: "rejected_before_start"
            });
        }
        // The CLI's slot acquisition may create or activate a tab. A passive
        // catalog refresh must never invoke it merely to discover models.
        if (existingPageOnly) throw new OpencliPassiveDiscoveryUnavailableError();
        const readiness = await bridgeReadiness(profileId);
        if (readiness.state !== "ready" || (profileId !== undefined && profileId !== readiness.contextId)) {
            throw new OpencliCommandError(
                readiness.state === "ready" ? "Browser Bridge profile changed; inspect the operator's selected profile." : readiness.detail,
                "BROWSER_UNAVAILABLE",
                null,
                { settled: true, settlementReason: "rejected_before_start" }
            );
        }
        profileId ??= readiness.contextId;
        return spawnOpencli(
            ["--profile", profileId, ...args, "--site-session", "persistent"],
            {
                ...childEnvironment,
                OPENCLI_SITE_SLOTS: slotPolicy
            },
            signal,
            onProgress,
            onSpawned
        );
    };
    return Object.assign(run, {
        health: async () => {
            try {
                const readiness = await bridgeReadiness(profileId);
                return { ready: readiness.state === "ready", error: readiness.state === "ready" ? null : readiness.detail };
            } catch {
                return { ready: false, error: "Browser Bridge health unavailable." };
            }
        },
        close: () => {
            for (const child of live) {
                if (process.platform !== "win32" && child.pid) {
                    try {
                        process.kill(-child.pid, "SIGKILL");
                        continue;
                    } catch {
                        // Child process group already exited.
                    }
                }
                try {
                    child.kill("SIGKILL");
                } catch {
                    // Child already exited.
                }
            }
        }
    });
}

export interface OpencliHealthServerOptions {
    readonly run: OpencliRunner;
    /**
  Trusted Runtime-to-browser-service credential; absent disables turns.
  */
    readonly roleTurnToken?: string;
    readonly executionStore?: OpencliExecutionStore;
    /**
  Confirms a new conversation bound itself to its role; absent refuses every
  turn that needs a binding.
  */
    readonly roleBindings?: OpencliRoleBindings;
    /**
  Browser commands whose process has not been observed gone. A turn can end
  before its command does, so maintenance counts both.
  */
    readonly liveCommands?: () => number;
    readonly runtimeIdentity?: () => OpencliRuntimeIdentity;
    readonly browserHealth?: () =>
        Promise<{ readonly ready: boolean; readonly error: string | null }> | { readonly ready: boolean; readonly error: string | null };
}

interface ActiveExecution {
    readonly abort: AbortController;
    readonly done: Promise<void>;
    shuttingDown: boolean;
}

const uuidSchema = z.string().uuid();
const SERVICE_DRAINING = "SERVICE_DRAINING";
const DRAINING_MESSAGE = "The OpenCLI browser service is being replaced and accepts no new work.";

export function createOpencliHealthServer(options: OpencliHealthServerOptions): {
    handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
    /**
  Stop accepting work if none is running; false leaves the service open.
  */
    didStopIdle(): boolean;
    close(): Promise<void>;
} {
    const isOwnsStore = !options.executionStore;
    const executionStore = options.executionStore ?? new OpencliExecutionStore(null);
    const activeExecutions = new Map<string, ActiveExecution>();
    type SiteObservation = { readonly at: number | null; readonly models: readonly string[] };
    const modelLists = new Map<OpencliSite, { at: number; models: readonly string[] | null }>();
    const modelRefreshes = new Map<OpencliSite, Promise<SiteObservation>>();
    const discoveryShutdown = new AbortController();
    const maintenance = new OpencliMaintenanceOwner(() => {
        const liveCommands = options.liveCommands?.() ?? 0;
        if (!Number.isSafeInteger(liveCommands) || liveCommands < 0) throw new Error("OpenCLI command ownership observation unavailable.");
        return Math.max(activeExecutions.size + modelRefreshes.size, liveCommands);
    });

    function isAuthorizedRoleRequest(request: IncomingMessage): boolean {
        return (
            Boolean(options.roleTurnToken) &&
            isLoopbackAddress(request.socket.remoteAddress) &&
            isRouterAuthorizationValid(request, options.roleTurnToken!)
        );
    }

    function invalidateSiteModels(site: OpencliSite, at: number): void {
        if ((modelLists.get(site)?.at ?? 0) <= at) modelLists.set(site, { at, models: null });
    }

    function observeSiteModels(site: OpencliSite, value: unknown, at: number): SiteObservation | null {
        if (
            !Array.isArray(value) ||
            value.length === 0 ||
            value.length > 512 ||
            !value.every((model): model is string => typeof model === "string" && SITE_MODEL_ID.test(model))
        )
            return null;
        const models = [...new Set(value)];
        if (models.length !== value.length) return null;
        const previous = modelLists.get(site);
        if (previous && previous.at > at) return previous.models ? { at: previous.at, models: previous.models } : null;
        modelLists.set(site, { at, models });
        return { at, models };
    }

    async function discoverSiteModels(site: OpencliSite, isOperatorRequested: boolean): Promise<SiteObservation> {
        const specModels = OPENCLI_SITE_SPECS[site].models;
        if (typeof specModels !== "function") return { at: null, models: specModels };
        const cached = modelLists.get(site);
        if (!isOperatorRequested) {
            if (cached?.models && Date.now() - cached.at < MODEL_LIST_TTL_MS) return { at: cached.at, models: cached.models };
            throw new OpencliPassiveDiscoveryUnavailableError();
        }
        // Only the authenticated operator check may acquire an adapter slot.
        // A repeated check joins the existing discovery, not a second browser command.
        const pending = modelRefreshes.get(site);
        if (pending) return pending;
        const signal = AbortSignal.any([discoveryShutdown.signal, AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS)]);
        const refresh = (async () => {
            const at = Date.now();
            try {
                const models = await specModels((arguments_) => options.run({ args: arguments_, signal }));
                const confirmed = observeSiteModels(site, models, at);
                if (!confirmed) throw new Error("OpenCLI did not confirm a valid model listing.");
                return confirmed;
            } catch (error) {
                invalidateSiteModels(site, at);
                throw error;
            }
        })();
        modelRefreshes.set(site, refresh);
        try {
            return await refresh;
        } finally {
            if (modelRefreshes.get(site) === refresh) modelRefreshes.delete(site);
        }
    }

    async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        if (url.pathname.startsWith(OPENCLI_ROLE_TURNS_PREFIX)) {
            await handleExecutionRoute(request, response, url);
            return;
        }
        if (
            (url.pathname.startsWith(OPENCLI_MAINTENANCE_PREFIX) && request.method === "POST") ||
            (url.pathname === OPENCLI_MAINTENANCE_STATUS_PATH && request.method === "GET")
        ) {
            await handleMaintenance(request, response, url.pathname.slice(OPENCLI_MAINTENANCE_PREFIX.length));
            return;
        }
        if (url.pathname === OPENCLI_RUNTIME_IDENTITY_PATH && request.method === "GET") {
            if (!isAuthorizedRoleRequest(request)) {
                sendJson(response, 401, { error: { message: "OpenCLI runtime identity is not authorized." } });
            } else if (options.runtimeIdentity) {
                sendJson(response, 200, options.runtimeIdentity());
            } else {
                sendJson(response, 503, { error: { message: "OpenCLI runtime identity is unavailable." } });
            }
            return;
        }
        if (url.pathname === OPENCLI_ROLE_TURN_PATH && request.method === "POST") {
            await handleRoleTurn(request, response);
            return;
        }
        if ((url.pathname === "/health" || url.pathname === "/health/liveliness") && request.method === "GET") {
            await sendHealth(response);
            return;
        }
        if (url.pathname === "/v1/models" && (request.method === "GET" || request.method === "POST")) {
            const isOperatorRequested = request.method === "POST";
            if (isOperatorRequested && !isAuthorizedRoleRequest(request)) {
                sendJson(response, 401, { error: { message: "Model refresh is not authorized." } });
                return;
            }
            if (isOperatorRequested && maintenance.isAdmissionClosed()) {
                sendJson(response, 503, { error: { code: SERVICE_DRAINING, message: DRAINING_MESSAGE } });
                return;
            }
            await sendModelList(response, url, isOperatorRequested);
            return;
        }
        sendJson(response, 404, {
            error: { message: "not found", type: "invalid_request_error" }
        });
    }

    /**
  Authenticate both observations and exact owner mutations. Status does not
  expose another caller's nonce or acquire admission by itself.
  */
    async function handleMaintenance(request: IncomingMessage, response: ServerResponse, action: string): Promise<void> {
        if (!isAuthorizedRoleRequest(request)) {
            sendJson(response, 401, { error: { message: "OpenCLI maintenance is not authorized." } });
            return;
        }
        if (action === "status" && request.method === "GET") {
            const status = maintenance.status();
            if (status) sendJson(response, 200, status);
            else sendJson(response, 503, { error: { message: "OpenCLI maintenance owner evidence is unavailable." } });
            return;
        }
        const parsed = opencliMaintenanceRequestSchema.safeParse(await readJsonBody(request, response));
        if (response.destroyed) return;
        if (!parsed.success || (action !== "drain" && action !== "release")) {
            sendJson(response, 400, { error: { message: "Invalid OpenCLI maintenance request." } });
            return;
        }
        const status = action === "release" ? maintenance.release(parsed.data) : maintenance.drain(parsed.data);
        if (status) sendJson(response, 200, status);
        else sendJson(response, 409, { error: { message: "OpenCLI maintenance claim was refused or owner evidence is unavailable." } });
    }

    /**
  The execution lookup and cancel routes under the role-turns prefix.
  */
    async function handleExecutionRoute(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
        const sendLookupError = (status: number, message: string, code: string): void => {
            if (!response.destroyed) {
                sendJson(response, status, {
                    ok: false,
                    durable: executionStore.durable,
                    error: { message, code, exitCode: null }
                });
            }
        };
        if (!isAuthorizedRoleRequest(request)) {
            sendLookupError(401, "OpenCLI execution lookup is not authorized.", "AUTH_REQUIRED");
            return;
        }
        const suffix = url.pathname.slice(OPENCLI_ROLE_TURNS_PREFIX.length);
        const isCancel = request.method === "POST" && suffix.endsWith("/cancel");
        const rawId = isCancel ? suffix.slice(0, -"/cancel".length) : suffix;
        let executionId: string;
        try {
            executionId = decodeURIComponent(rawId);
        } catch {
            sendLookupError(400, "Invalid OpenCLI execution id.", "INVALID_OUTPUT");
            return;
        }
        if (!uuidSchema.safeParse(executionId).success) {
            sendLookupError(400, "Invalid OpenCLI execution id.", "INVALID_OUTPUT");
            return;
        }
        if (request.method === "GET" && !suffix.includes("/")) {
            const execution = executionStore.get(executionId);
            if (!execution) {
                sendLookupError(404, "OpenCLI execution not found.", "EXECUTION_NOT_FOUND");
                return;
            }
            sendJson(response, 200, {
                ok: true,
                durable: executionStore.durable,
                execution
            });
            return;
        }
        if (isCancel && !rawId.includes("/")) {
            await cancelActiveExecution(executionId);
            const execution = executionStore.get(executionId);
            if (!execution) {
                sendLookupError(404, "OpenCLI execution not found.", "EXECUTION_NOT_FOUND");
                return;
            }
            sendJson(response, 200, {
                ok: true,
                durable: executionStore.durable,
                execution
            });
            return;
        }
        sendLookupError(404, "OpenCLI execution route not found.", "NOT_FOUND");
    }

    /**
  Ask a live execution to stop and wait for it to settle.
  */
    async function cancelActiveExecution(executionId: string): Promise<void> {
        const active = activeExecutions.get(executionId);
        if (!active) return;
        executionStore.markCancelling(executionId);
        active.abort.abort();
        let waitTimer: ReturnType<typeof setTimeout> | null = null;
        await Promise.race([
            active.done,
            new Promise<void>((resolve) => {
                waitTimer = setTimeout(resolve, CANCEL_SETTLE_MS + 1000);
                waitTimer.unref?.();
            })
        ]);
        if (waitTimer) clearTimeout(waitTimer);
    }

    /**
  A refused role turn, and the execution metadata that says whether it settled.
  */
    interface OpencliRoleTurnFailure {
        readonly status: number;
        readonly message: string;
        readonly code: string;
        readonly exitCode?: number | null;
        readonly phases?: ProviderPhaseTiming | null;
        readonly meta?: {
            readonly executionId?: string;
            readonly state?: string;
            readonly settled?: boolean;
            readonly settlementReason?: OpencliSettlementReason | null;
        };
    }

    /**
  Answer a role turn that was refused.
  */
    function sendRoleTurnFailure(response: ServerResponse, failure: OpencliRoleTurnFailure): void {
        if (response.destroyed) return;
        const { status, message, code, exitCode = null, meta, phases = null } = failure;
        sendJson(response, status, {
            ok: false,
            ...(phases && providerPhasesField(phases)),
            ...(meta?.executionId !== undefined && {
                executionId: meta.executionId
            }),
            ...(meta?.state !== undefined && { state: meta.state }),
            ...(meta?.settled !== undefined && { settled: meta.settled }),
            ...(meta?.settlementReason !== undefined && {
                settlementReason: meta.settlementReason
            }),
            error: { message, code, exitCode }
        });
    }

    /**
  The role-turn route: admit the turn, then run it.
  */
    async function handleRoleTurn(request: IncomingMessage, response: ServerResponse): Promise<void> {
        if (!isAuthorizedRoleRequest(request)) {
            sendRoleTurnFailure(response, {
                status: 401,
                message: "OpenCLI role turn is not authorized.",
                code: "AUTH_REQUIRED",
                exitCode: null,
                meta: { settled: true, settlementReason: "rejected_before_start" }
            });
            return;
        }
        const body = await readJsonBody(request, response);
        const parsed = opencliRoleTurnSchema.safeParse(body);
        if (!parsed.success) {
            sendRoleTurnFailure(response, {
                status: 400,
                message: "Invalid OpenCLI role turn body.",
                code: "INVALID_OUTPUT",
                exitCode: null,
                meta: { settled: true, settlementReason: "rejected_before_start" }
            });
            return;
        }
        const task = parsed.data;
        if (!isRoleSurfaceAllowed(task)) {
            sendRoleTurnFailure(response, {
                status: 403,
                message: "OpenCLI transport cannot serve this role surface.",
                code: "AUTH_REQUIRED",
                exitCode: null,
                meta: {
                    ...(task.executionId !== undefined && { executionId: task.executionId }),
                    settled: true,
                    settlementReason: "rejected_before_start"
                }
            });
            return;
        }
        const executionId = task.executionId ?? randomUUID();
        // An execution this service already admitted is still answered.
        if (maintenance.isAdmissionClosed() && !executionStore.get(executionId)) {
            sendRoleTurnFailure(response, {
                status: 503,
                message: DRAINING_MESSAGE,
                code: SERVICE_DRAINING,
                exitCode: null,
                meta: { executionId, settled: true, settlementReason: "rejected_before_start" }
            });
            return;
        }
        const admission = executionStore.admit({
            executionId,
            role: task.role,
            provider: task.provider,
            model: task.model,
            conversationId: task.conversationId,
            requestDigest: opencliRequestDigest(task)
        });
        if (admission.status === "conflict") {
            sendRoleTurnFailure(response, {
                status: 409,
                message: "OpenCLI execution id already exists with different parameters.",
                code: "EXECUTION_CONFLICT",
                exitCode: null,
                meta: { executionId, settled: true, settlementReason: "rejected_before_start" }
            });
            return;
        }
        if (admission.status === "existing") {
            sendExistingExecution(response, executionId, admission.record);
            return;
        }
        // The delegation a role binding authorizes names the execution that
        // ran. This service admitted the execution, so it stamps the issued
        // challenge with that id: a conversation can only ever be bound to the
        // one turn it was issued for, and a challenge that cannot be stamped
        // authorizes no delegated work at all.
        if (task.roleBinding) {
            const stamped = options.roleBindings?.stampExecution(task.roleBinding.id, executionId) ?? false;
            if (!stamped) {
                // The admitted execution settles with the refusal: a turn that
                // never bound its conversation leaves no open execution behind.
                const message = "OpenCLI role binding challenge is not admissible for this execution.";
                const rejectedDiagnostic = sanitizeOpencliDiagnostic("rejected", { code: "EXECUTION_CONFLICT" });
                if (rejectedDiagnostic) executionStore.recordDiagnostic(executionId, rejectedDiagnostic);
                executionStore.markTerminal(executionId, {
                    state: "failed",
                    settled: true,
                    settlementReason: "rejected_before_start",
                    error: { message, code: "EXECUTION_CONFLICT", exitCode: null }
                });
                sendRoleTurnFailure(response, {
                    status: 409,
                    message,
                    code: "EXECUTION_CONFLICT",
                    exitCode: null,
                    meta: {
                        executionId,
                        state: "failed",
                        settled: true,
                        settlementReason: "rejected_before_start"
                    }
                });
                return;
            }
        }
        await runRoleTurn(response, task, executionId);
    }

    /**
  Answer a request for an execution this service already knows about.
  */
    function sendExistingExecution(response: ServerResponse, executionId: string, existing: OpencliExecutionRecord): void {
        if (existing.state === "completed" && existing.result) {
            if (!response.destroyed) {
                sendJson(response, 200, {
                    ok: true,
                    executionId,
                    state: existing.state,
                    settled: existing.settled,
                    settlementReason: existing.settlementReason,
                    result: existing.result
                });
            }
            return;
        }
        if (existing.state === "failed" || existing.state === "cancelled") {
            const prior = existing.error ?? {
                message: "OpenCLI execution previously failed.",
                code: "COMMAND_EXEC",
                exitCode: null
            };
            sendRoleTurnFailure(response, {
                status: 502,
                message: prior.message,
                code: prior.code,
                exitCode: prior.exitCode,
                meta: {
                    executionId,
                    state: existing.state,
                    settled: existing.settled,
                    settlementReason: existing.settlementReason
                }
            });
            return;
        }
        sendRoleTurnFailure(response, {
            status: 409,
            message: "OpenCLI execution is already in progress.",
            code: "EXECUTION_IN_PROGRESS",
            exitCode: null,
            meta: { executionId, state: existing.state, settled: false, settlementReason: null }
        });
    }

    /**
  Run an admitted role turn and answer it when it settles.
  */
    async function runRoleTurn(response: ServerResponse, task: OpencliRoleTurnTask, executionId: string): Promise<void> {
        const disconnected = new AbortController();
        const { promise: done, resolve: resolveDone } = Promise.withResolvers<void>();
        const active: ActiveExecution = {
            abort: disconnected,
            done,
            shuttingDown: false
        };
        activeExecutions.set(executionId, active);
        const onClose = (): void => {
            if (response.writableEnded) {
                return;
            }

            executionStore.markCancelling(executionId);
            disconnected.abort();
        };
        response.once("close", onClose);
        let isChildSpawned = false;
        // The site adapter reports `submitted` once it holds a tab and has
        // sent the prompt: the wait before it is the queue for a free tab,
        // the time after it is the site answering.
        let runStartedAt: number | null = null;
        let submittedAt: number | null = null;
        const turnPhases = (): ProviderPhaseTiming | null =>
            runStartedAt === null || submittedAt === null ? null : { queuedMs: submittedAt - runStartedAt, onSiteMs: Date.now() - submittedAt };
        const trackedRun: OpencliRunner = async (runRequest) => {
            const at = Date.now();
            runStartedAt = at;
            submittedAt = null;
            const site = OPENCLI_PROVIDER_SITES[task.provider];
            try {
                const rows = await options.run({
                    ...runRequest,
                    onProgress: (record) => {
                        if (record.phase === "submitted") submittedAt ??= Date.now();
                        // The phases the site adapter reports are the only
                        // evidence of what the browser did, so they are kept
                        // with the execution and reported to the task.
                        const { phase, ...detail } = record;
                        const diagnostic = sanitizeOpencliDiagnostic(phase, detail);
                        if (diagnostic) executionStore.recordDiagnostic(executionId, diagnostic);
                        runRequest.onProgress?.(record);
                    },
                    onSpawned: (pid, startIdentity) => {
                        isChildSpawned = true;
                        executionStore.markRunning(executionId, pid, startIdentity);
                        runRequest.onSpawned?.(pid, startIdentity);
                    }
                });
                // The native adapter already reads its model picker during
                // authorized turns. Reuse that evidence without another tab action.
                if (site === "gemini" && !runRequest.signal.aborted) {
                    observeSiteModels(site, rows[0]?.models, at);
                }
                return rows;
            } catch (error) {
                if (opencliOperatorAction(error) !== null) invalidateSiteModels(site, at);
                throw error;
            }
        };
        try {
            // The turn's budget covers the coding turn and, when the
            // conversation still has to bind its role first, the bounded
            // handshake that precedes it.
            const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(opencliRoleTurnBudgetSeconds(task) * 1000)]);
            const result = await executeOpencliRoleTurn(task, trackedRun, signal, options.roleBindings);
            const phases = turnPhases();
            const settledDiagnostic = sanitizeOpencliDiagnostic("settled", { conversationId: result.conversationId });
            if (settledDiagnostic) executionStore.recordDiagnostic(executionId, settledDiagnostic);
            const terminal = executionStore.markTerminal(executionId, {
                state: "completed",
                settled: true,
                settlementReason: "completed",
                conversationId: result.conversationId,
                result: {
                    outputText: result.outputText,
                    exitCode: 0,
                    conversationId: result.conversationId
                }
            });
            if (!response.destroyed) {
                sendJson(response, 200, {
                    ok: true,
                    executionId,
                    state: terminal?.state ?? "completed",
                    settled: true,
                    settlementReason: "completed",
                    result,
                    ...(phases && providerPhasesField(phases))
                });
            }
        } catch (error) {
            const failure =
                error instanceof OpencliCommandError
                    ? commandErrorFailure(error, disconnected.signal.aborted, active.shuttingDown)
                    : unexpectedFailure(isChildSpawned, disconnected.signal.aborted, active.shuttingDown);
            // A refusal that names a readiness dimension is kept with the
            // execution: the bridge, the site's own session, the composer, the
            // MCP app and the role's surface fail in different ways, and the
            // operator's next action differs for each of them.
            const readiness = classifyOpencliFailure(error);
            const rejectedDiagnostic = sanitizeOpencliDiagnostic("rejected", {
                code: failure.error.code,
                ...(readiness && { dimension: readiness.dimension, readinessCode: readiness.code })
            });
            if (rejectedDiagnostic) executionStore.recordDiagnostic(executionId, rejectedDiagnostic);
            executionStore.markTerminal(executionId, {
                state: failure.state,
                settled: failure.settled,
                settlementReason: failure.settlementReason,
                error: failure.error
            });
            sendRoleTurnFailure(response, {
                status: 502,
                message: failure.error.message,
                code: failure.error.code,
                exitCode: failure.error.exitCode,
                phases: turnPhases(),
                meta: {
                    executionId,
                    state: failure.state,
                    settled: failure.settled,
                    settlementReason: failure.settlementReason
                }
            });
        } finally {
            response.off("close", onClose);
            activeExecutions.delete(executionId);
            resolveDone();
        }
    }

    /**
  The health route.
  */
    async function sendHealth(response: ServerResponse): Promise<void> {
        const health = (await options.browserHealth?.()) ?? { ready: true, error: null };
        if (!health.ready) {
            sendJson(response, 503, {
                status: "unhealthy",
                provider: PROVIDER,
                error: health.error ?? "opencli browser unavailable"
            });
            return;
        }
        sendJson(response, 200, { status: "ok", provider: PROVIDER });
    }

    /**
  The model-discovery route. Every provider's site is read independently, so
  the reads run together and the answer keeps the provider order.
  */
    async function sendModelList(response: ServerResponse, url: URL, isOperatorRequested: boolean): Promise<void> {
        const providerParameter = url.searchParams.get("provider");
        const isKnown = providerParameter !== null && (OPENCLI_PROVIDERS as readonly string[]).includes(providerParameter);
        if ((providerParameter !== null && !isKnown) || (isOperatorRequested && !isKnown)) {
            sendJson(response, 400, { error: { message: "A known OpenCLI provider is required for model refresh." } });
            return;
        }
        const providers = isKnown ? [providerParameter as OpencliProvider] : OPENCLI_PROVIDERS;
        try {
            const perProvider = await Promise.all(
                providers.map(async (provider) => {
                    try {
                        const observation = await discoverSiteModels(OPENCLI_PROVIDER_SITES[provider], isOperatorRequested);
                        return {
                            at: observation.at,
                            data: observation.models.map((model) => ({
                                id: opencliModelId(provider, model),
                                object: "model" as const,
                                owned_by: provider
                            }))
                        };
                    } catch (error) {
                        // An aggregate read may still return other providers' models.
                        // A scoped read must distinguish unavailable from observed-empty.
                        if (isKnown) throw error;
                        return { at: null, data: [] };
                    }
                })
            );
            const observedAt = isKnown ? perProvider[0]?.at : null;
            sendJson(
                response,
                200,
                { object: "list", data: perProvider.flatMap((entry) => entry.data) },
                observedAt == null ? {} : { "x-autodev-model-observed-at": new Date(observedAt).toISOString() }
            );
        } catch (error) {
            const action = opencliOperatorAction(error);
            if (action !== null) {
                sendJson(response, 401, signInRequiredBody(action));
                return;
            }
            sendJson(response, 503, {
                error: {
                    code: error instanceof OpencliPassiveDiscoveryUnavailableError ? "model_refresh_required" : "model_listing_unavailable",
                    message:
                        error instanceof OpencliPassiveDiscoveryUnavailableError
                            ? "Gemini model availability is not current. Use the operator's provider Check action to refresh it."
                            : "OpenCLI model availability could not be confirmed."
                }
            });
        }
    }

    async function close(): Promise<void> {
        maintenance.stop();
        discoveryShutdown.abort();
        const pending: Promise<void>[] = Array.from(modelRefreshes.values(), async (refresh) => {
            try {
                await refresh;
            } catch {
                // A failed model refresh must not hold the shutdown open.
            }
        });
        for (const [executionId, active] of activeExecutions) {
            active.shuttingDown = true;
            executionStore.markCancelling(executionId);
            active.abort.abort();
            pending.push(active.done);
        }
        if (pending.length > 0) {
            let timer: ReturnType<typeof setTimeout> | null = null;
            await Promise.race([
                Promise.allSettled(pending),
                new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, CANCEL_SETTLE_MS + 1000);
                    timer.unref?.();
                })
            ]);
            if (timer) clearTimeout(timer);
        }
        if (isOwnsStore) executionStore.close();
    }

    return { handle, didStopIdle: () => maintenance.didStopIdle(), close };
}

export function resolveOpencliProxyListener(environment: NodeJS.ProcessEnv = process.env): {
    host: EndpointHost;
    port: ListenerPort;
} {
    return {
        host: resolveServiceHost(environment.OPENCLI_PROXY_HOST, "127.0.0.1", "OPENCLI_PROXY_HOST"),
        port: resolveServicePort(environment.OPENCLI_PROXY_PORT, {
            kind: "listener",
            name: "OPENCLI_PROXY_PORT",
            fallback: OPENCLI_DEFAULT_PORT
        })
    };
}

const IS_MAIN = isEntryPoint(import.meta.url);

if (IS_MAIN) {
    const { host, port } = resolveOpencliProxyListener();
    const live = new Set<ChildProcess>();
    const siteTabs = routedSiteTabs();
    const runner = processRunner(() => resolveOpencliCommand(), siteTabs, live);
    const executionStore = new OpencliExecutionStore(path.join(autodevRunDirectory(), "opencli-executions"));
    const roleTurnToken = process.env[OPENCLI_ROUTER_AUTH_VARIABLE]?.trim();
    const healthServer = createOpencliHealthServer({
        run: runner,
        executionStore,
        ...(roleTurnToken && { roleTurnToken }),
        roleBindings: createChatgptConversationRoleStore(operatorCodexHome()),
        liveCommands: () => live.size,
        browserHealth: runner.health,
        runtimeIdentity: () => readOpencliRuntimeIdentity(import.meta.dirname)
    });
    const server = createServer((request, response) => {
        void healthServer.handle(request, response);
    });
    let isShuttingDown = false;
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
        // Kept until the process ends, for the reason `shared/stop-signal.ts` gives.
        process.on(signal, () => {
            if (isShuttingDown) return;
            isShuttingDown = true;
            if (server.listening) server.close();
            void healthServer
                .close()
                .catch(() => {})
                .finally(() => {
                    executionStore.close();
                    runner.close();
                    process.exit(0);
                });
        });
    }
    // Only launchd starts a successor; a service started any other way would
    // end here with nothing to replace it.
    if (process.env.XPC_SERVICE_NAME === LABEL_OPENCLI_PROXY) {
        const runningFile = import.meta.filename;
        retireWhenSuperseded({
            isSuperseded: () => isReleaseSuperseded(process.argv[1] ?? runningFile, runningFile),
            didStopIdle: () => healthServer.didStopIdle(),
            exit: () => {
                writeErrorLine("opencli service is idle and another release is installed; exiting so launchd starts it");
                process.kill(process.pid, "SIGTERM");
            }
        });
    }
    // The operator owns Chrome and its extension. Starting the service never
    // starts, closes or navigates a browser.
    server.listen(port, host, () => {
        writeErrorLine(`opencli service listening at ${serviceEndpointUrl(host, port, "/")}`);
    });
}
