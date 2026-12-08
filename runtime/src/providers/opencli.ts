/**
`opencli` site process runner, dedicated Chrome for Testing lifecycle, and
health/model-discovery daemon used for site-backed role turns and model
discovery.
*/

import { type ChildProcess, type ChildProcessByStdio, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type { Readable } from "node:stream";

import { isRecord } from "@simulatorlife/autodev-core";
import { autodevRunDirectory } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { parseNonNegativeInteger } from "@simulatorlife/autodev-runtime/shared/environment";
import { type OpencliCommand, resolveOpencliCommand } from "@simulatorlife/autodev-runtime/shared/executables";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { sendJson } from "@simulatorlife/autodev-runtime/shared/provider-http";
import {
    OPENCLI_PROVIDER_SITES,
    OPENCLI_PROVIDERS,
    OPENCLI_SITES,
    opencliModelId,
    type OpencliProvider,
    type OpencliSite
} from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import { z } from "zod";

import { readProcessStartIdentitySync } from "../mcp/command-process-tree.ts";
import { isLoopbackAddress, isRouterAuthorizationValid } from "../router/auth.ts";
import { type ProviderRoute } from "../router/routing.ts";
import { ROUTES, ROUTING_POLICY } from "../router/routing-state.ts";
import { hasRoleContract, providerContract } from "../shared/execution-contract.ts";
import { OpencliBrowser, OpencliSitePageNotOpenError, resolveOpencliBrowserExecutable } from "./opencli-browser.ts";
import {
    OPENCLI_SETTLEMENT_REASONS,
    type OpencliExecutionRecord,
    OpencliExecutionStore,
    opencliRequestDigest,
    type OpencliSettlementReason
} from "./opencli-executions.ts";
import {
    executeOpencliRoleTurn,
    OPENCLI_DEFAULT_PORT,
    OPENCLI_ROLE_TURN_PATH,
    OPENCLI_ROLE_TURNS_PREFIX,
    OPENCLI_ROUTER_AUTH_VARIABLE,
    opencliRoleTurnSchema
} from "./opencli-role.ts";
import { doesOpencliCommandRequireForeground, OPENCLI_SITE_SPECS, OpencliCommandError, parseOpencliOutput } from "./opencli-turn.ts";

type JsonRecord = Record<string, unknown>;
type OpencliRoleTurnTask = z.infer<typeof opencliRoleTurnSchema>;

/**
The body of a role turn, or null when it is not a readable JSON body.
*/
async function readRoleTurnBody(request: IncomingMessage): Promise<unknown> {
    try {
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of request) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytes += buffer.length;
            if (bytes > MAX_ROLE_TURN_BYTES) throw new Error("body exceeds limit");
            chunks.push(buffer);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
        return null;
    }
}

/**
Whether the transport may serve this provider, role and app combination.
*/
function isRoleSurfaceAllowed(task: OpencliRoleTurnTask): boolean {
    const ingress = providerContract(task.provider).mcpIngress;
    return (
        hasRoleContract(task.role) &&
        ROUTING_POLICY.providerReachesRoleMcp(task.provider, task.role) &&
        (ingress === "gateway" ? Boolean(task.mcpApp) : task.mcpApp === null)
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
const MODEL_LIST_TTL_MS = 5 * 60 * 1000;
const MODEL_LIST_TIMEOUT_MS = 60_000;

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
    "PLAYWRIGHT_BROWSERS_PATH",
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
  Run only on a site page that is already open: never start the dedicated
  browser or open a page. Background probes set it, and get
  `OpencliSitePageNotOpenError` when no such page exists.
  */
    readonly existingPageOnly?: boolean;
}

export type OpencliRunner = (request: OpencliRunRequest) => Promise<Record<string, unknown>[]>;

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

export function processRunner(
    resolveCommand: () => OpencliCommand,
    siteTabs: Readonly<Record<OpencliSite, number>>,
    live: Set<ChildProcess> = new Set(),
    browser = new OpencliBrowser({
        executable: resolveOpencliBrowserExecutable(process.env) ?? "",
        siteTabs
    }),
    spawnCommand: typeof spawn = spawn
): OpencliRunner & {
    readonly browser: OpencliBrowser;
    close(): Promise<void>;
} {
    const childEnvironment = sanitizeOpencliChildEnvironment(process.env);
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
            const dedicatedEndpoint = environment.OPENCLI_CDP_ENDPOINT || null;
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
            let isQuarantined = false;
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
                if (isQuarantined && dedicatedEndpoint) {
                    browser.releaseQuarantine(dedicatedEndpoint);
                }
            };
            const onAbort = (): void => {
                if (isClosed) return;
                signalChild("SIGTERM");
                killTimer = setTimeout(() => {
                    if (!isClosed) signalChild("SIGKILL");
                }, KILL_GRACE_MS);
                settleTimer = setTimeout(() => {
                    if (isClosed || isSettled) return;
                    if (dedicatedEndpoint) {
                        browser.quarantine(dedicatedEndpoint);
                        isQuarantined = true;
                    }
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
                            settled: true,
                            settlementReason: "cancelled"
                        })
                    );
                    return;
                }
                try {
                    if (code === null) {
                        throw new OpencliCommandError(`OpenCLI process terminated: ${terminationSignal ?? "unknown reason"}`, "COMMAND_EXEC", null, {
                            settled: true,
                            settlementReason: "provider_failed"
                        });
                    }
                    const rows = parseOpencliOutput(stdout, code);
                    if (code !== 0) {
                        throw new OpencliCommandError(`OpenCLI exited with code ${code}`, "COMMAND_EXEC", code, {
                            settled: true,
                            settlementReason: "provider_failed"
                        });
                    }
                    resolve(rows);
                } catch (error) {
                    if (error instanceof OpencliCommandError) {
                        const message = stderr.trim() ? `${error.message}; stderr: ${stderr.trim().slice(-800)}` : error.message;
                        reject(
                            new OpencliCommandError(message, error.code, error.exitCode, {
                                settled: true,
                                settlementReason: error.settlementReason ?? "provider_failed",
                                executionId: error.executionId
                            })
                        );
                        return;
                    }
                    reject(error);
                }
            });
        });
    const run: OpencliRunner = ({ args, signal, onProgress, onSpawned, existingPageOnly }) => {
        const site = args[0] as OpencliSite;
        if (!OPENCLI_SITES.includes(site)) {
            return spawnOpencli(args, childEnvironment, signal, onProgress, onSpawned);
        }
        return browser.run(
            site,
            signal,
            (endpoint, releaseForeground) =>
                spawnOpencli(
                    [...args, "--site-session", "ephemeral"],
                    {
                        ...childEnvironment,
                        OPENCLI_CDP_ENDPOINT: endpoint,
                        OPENCLI_SITE_SLOTS: undefined
                    },
                    signal,
                    (record) => {
                        if (record.phase === "submitted" || typeof record.text === "string") {
                            releaseForeground();
                        }
                        onProgress?.(record);
                    },
                    onSpawned
                ),
            {
                // Only the operations that open a menu with a native click need the
                // browser's foreground; the rest run without it and stay concurrent.
                requiresVisiblePage: doesOpencliCommandRequireForeground(args),
                shouldOpenPage: existingPageOnly !== true
            }
        );
    };
    return Object.assign(run, {
        browser,
        close: async () => {
            try {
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
            } finally {
                await browser.close();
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
    readonly browserHealth?: () => {
        readonly ready: boolean;
        readonly error: string | null;
    };
}

interface ActiveExecution {
    readonly abort: AbortController;
    readonly done: Promise<void>;
    shuttingDown: boolean;
}

const uuidSchema = z.string().uuid();

export function createOpencliHealthServer(options: OpencliHealthServerOptions): {
    handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
    close(): Promise<void>;
} {
    const isOwnsStore = !options.executionStore;
    const executionStore = options.executionStore ?? new OpencliExecutionStore(null);
    const activeExecutions = new Map<string, ActiveExecution>();
    const modelLists = new Map<OpencliSite, { at: number; models: readonly string[] }>();

    function isAuthorizedRoleRequest(request: IncomingMessage): boolean {
        return (
            Boolean(options.roleTurnToken) &&
            isLoopbackAddress(request.socket.remoteAddress) &&
            isRouterAuthorizationValid(request, options.roleTurnToken!)
        );
    }

    async function discoverSiteModels(site: OpencliSite): Promise<readonly string[]> {
        const cached = modelLists.get(site);
        if (cached && Date.now() - cached.at < MODEL_LIST_TTL_MS) {
            return cached.models;
        }
        const specModels = OPENCLI_SITE_SPECS[site].models;
        if (typeof specModels !== "function") return specModels;
        let models: readonly string[];
        try {
            // Discovery is a background probe: it reads a site page only when a
            // turn already opened one, and never opens a browser window itself.
            models = await specModels((arguments_) =>
                options.run({
                    args: arguments_,
                    signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS),
                    existingPageOnly: true
                })
            );
        } catch (error) {
            if (error instanceof OpencliSitePageNotOpenError) {
                return cached?.models ?? [];
            }
            throw error;
        }
        modelLists.set(site, { at: Date.now(), models });
        return models;
    }

    async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        if (url.pathname.startsWith(OPENCLI_ROLE_TURNS_PREFIX)) {
            await handleExecutionRoute(request, response, url);
            return;
        }
        if (url.pathname === OPENCLI_ROLE_TURN_PATH && request.method === "POST") {
            await handleRoleTurn(request, response);
            return;
        }
        if ((url.pathname === "/health" || url.pathname === "/health/liveliness") && request.method === "GET") {
            sendHealth(response);
            return;
        }
        if (url.pathname === "/v1/models" && request.method === "GET") {
            await sendModelList(response, url);
            return;
        }
        sendJson(response, 404, {
            error: { message: "not found", type: "invalid_request_error" }
        });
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
        const { status, message, code, exitCode = null, meta } = failure;
        sendJson(response, status, {
            ok: false,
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
        const body = await readRoleTurnBody(request);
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
        const trackedRun: OpencliRunner = (runRequest) =>
            options.run({
                ...runRequest,
                onSpawned: (pid, startIdentity) => {
                    isChildSpawned = true;
                    executionStore.markRunning(executionId, pid, startIdentity);
                    runRequest.onSpawned?.(pid, startIdentity);
                }
            });
        try {
            const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(task.timeoutSeconds * 1000)]);
            const result = await executeOpencliRoleTurn(task, trackedRun, signal);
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
                    result
                });
            }
        } catch (error) {
            const failure =
                error instanceof OpencliCommandError
                    ? commandErrorFailure(error, disconnected.signal.aborted, active.shuttingDown)
                    : unexpectedFailure(isChildSpawned, disconnected.signal.aborted, active.shuttingDown);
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
    function sendHealth(response: ServerResponse): void {
        const health = options.browserHealth?.() ?? { ready: true, error: null };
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
    async function sendModelList(response: ServerResponse, url: URL): Promise<void> {
        const providerParameter = url.searchParams.get("provider");
        const providers =
            providerParameter && (OPENCLI_PROVIDERS as readonly string[]).includes(providerParameter)
                ? [providerParameter as OpencliProvider]
                : OPENCLI_PROVIDERS;
        const perProvider = await Promise.all(
            providers.map(async (provider) => {
                const site = OPENCLI_PROVIDER_SITES[provider];
                try {
                    const models = await discoverSiteModels(site);
                    return models.map((model) => ({
                        id: opencliModelId(provider, model),
                        object: "model" as const,
                        owned_by: provider
                    }));
                } catch {
                    // Leave unreachable site empty in discovery response.
                    return [];
                }
            })
        );
        const data = perProvider.flat();
        sendJson(response, 200, { object: "list", data });
    }

    async function close(): Promise<void> {
        const pending: Promise<void>[] = [];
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

    return { handle, close };
}

const IS_MAIN = isEntryPoint(import.meta.url);

if (IS_MAIN) {
    const host = process.env.OPENCLI_PROXY_HOST?.trim() || "127.0.0.1";
    const port = parseNonNegativeInteger(process.env.OPENCLI_PROXY_PORT, OPENCLI_DEFAULT_PORT);
    const live = new Set<ChildProcess>();
    const siteTabs = routedSiteTabs();
    const browser = new OpencliBrowser({
        executable: resolveOpencliBrowserExecutable(process.env) ?? "",
        siteTabs
    });
    const runner = processRunner(() => resolveOpencliCommand(), siteTabs, live, browser);
    const executionStore = new OpencliExecutionStore(path.join(autodevRunDirectory(), "opencli-executions"));
    const roleTurnToken = process.env[OPENCLI_ROUTER_AUTH_VARIABLE]?.trim();
    const healthServer = createOpencliHealthServer({
        run: runner,
        executionStore,
        ...(roleTurnToken && { roleTurnToken }),
        browserHealth: () => {
            const error = browser.unavailableReason;
            return { ready: error === null, error };
        }
    });
    const server = createServer((request, response) => {
        void healthServer.handle(request, response);
    });
    let isShuttingDown = false;
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
        process.once(signal, () => {
            if (isShuttingDown) return;
            isShuttingDown = true;
            if (server.listening) server.close();
            void healthServer
                .close()
                .catch(() => {})
                .finally(() => {
                    executionStore.close();
                    void runner.close().finally(() => process.exit(0));
                });
        });
    }
    // The browser starts on the first turn that needs a site page, not here:
    // a service (re)start opens no window.
    server.listen(port, host, () => {
        writeErrorLine(`opencli service listening at http://${host}:${port}`);
    });
}
