import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, realpathSync, rmSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";

import { hasModeBits, type HostPressureReading, isClientAddressPort, isRecord } from "@simulatorlife/autodev-core";
import { atomicWriteSync, tryAcquireDirectoryLease } from "@simulatorlife/autodev-data/files";
import { ConstantBackoff, ExponentialBackoff, handleWhen, retry } from "cockatiel";
import { z } from "zod";

import { isExactBearerHeader, readExactAuthorizationHeader } from "../shared/bearer-credential.ts";
import { didStopChild } from "../shared/bounded-wait.ts";
import { errorMessage } from "../shared/error-message.ts";
import { readHttpRequestBody } from "../shared/http-request-body.ts";
import { writeErrorLine } from "../shared/output.ts";
import { controlTokenFileForSocket, privateRead, readControlTokenFile, replaceControlTokenFile } from "../shared/private-service-files.ts";
import {
    INGRESS_MAINTENANCE_PATH,
    type IngressMaintenanceBlocker,
    type IngressMaintenanceStatus,
    ROUTER_INGRESS_CONTRACT_VERSION,
    ROUTER_WORKER_SHUTDOWN_TIMEOUT_MS,
    ROUTER_WORKER_STARTUP_CLEANUP_TIMEOUT_MS,
    ROUTER_WORKER_STARTUP_TIMEOUT_MS,
    routerSharedStateSocketPath,
    SHARED_ROUTER_STATE_CONTRACT_VERSION,
    SHARED_ROUTER_STATE_RPC_ACTIONS,
    TURN_RECOVERY_PATH
} from "../shared/router-ingress-client.ts";
import {
    isRuntimeSourceGenerationName,
    resolveRuntimeWorkerRelease,
    RUNTIME_WORKER_ENTRY,
    RuntimeQuotaAuthorityError,
    RuntimeReleaseIntegrityError,
    type RuntimeWorkerRelease,
    verifyRuntimeWorkerRelease
} from "../shared/runtime-source-release.ts";
import { createSerialQueue } from "../shared/serial-queue.ts";
import { compareStrings } from "../shared/sorting.ts";
import { type TurnInspection, turnRecoveryRequestSchema } from "../shared/turn-recovery-contract.ts";
import { isIpcEndpointListening, listenOnOwnedIpcEndpoint } from "../shared/unix-socket-ownership.ts";
import { operatorRecoveryRequestSchema, type XacpxOperatorRecoveryRequest } from "../shared/xacpx-recovery-contract.ts";
import { isWindowsNamedPipePath, resolveXacpxWorkerSocketPath } from "../shared/xacpx-socket-path.ts";
import {
    findCoordinatorForPeerRequest,
    hasXacpxCoordinatorJournal,
    lastOperatorExecutorReconciliationAt,
    listCoordinatorJournals,
    readXacpxCheckpointSuccession,
    XACPX_COORDINATOR_JOURNAL_ENV,
    xacpxCheckpointRequiredVersion,
    xacpxCoordinatorJournalDirectory
} from "../xacpx/coordinator-journal.ts";
import { type RetirementProof, type RouterGenerationEndpoint, type RouterIngress, WORKER_EXECUTIONS_MESSAGE } from "./ingress.ts";
import {
    IngressMaintenance,
    type IngressMaintenanceOwners,
    MaintenanceRefusedError,
    MAXIMUM_MAINTENANCE_LEASE_MS,
    MINIMUM_MAINTENANCE_LEASE_MS
} from "./ingress-maintenance.ts";
import type { ManagedTransportReadiness } from "./managed-transport-readiness.ts";
import type { QuotaReader } from "./quota-periodic-read.ts";
import { SharedRouterStateServer } from "./shared-state-ipc.ts";
import {
    WORKER_RETIREMENT_PROBE,
    WORKER_RETIREMENT_PROTOCOL,
    WORKER_RETIREMENT_RELEASE,
    WORKER_RETIREMENT_RELEASE_RESULT,
    WORKER_RETIREMENT_RESULT,
    WORKER_SETTLE_IDLE_COORDINATORS
} from "./worker-retirement.ts";
import { XacpxOrchestrationSocketRouter } from "./xacpx-ipc-proxy.ts";

// A worker that served this long before crashing was healthy; its crash
// starts a fresh restart streak instead of extending a crash loop.
const WORKER_STABLE_MS = 60_000;
const MAX_CONSECUTIVE_CRASH_RESTARTS = 3;
const RESTART_ACTIVATION_RETRIES = 3;
const INITIAL_RESUME_ATTEMPTS = 2;
const RECOVERY_BACKOFF_MS = [2000, 5000, 15_000, 30_000, 60_000] as const;
// Only unattended recovery of an already unavailable Router may wait longer
// for a repeatedly CPU-starved worker. Normal activation keeps its own
// deadline; a phase announcement is never a deadline extension.
const MAX_BACKGROUND_STARTUP_MULTIPLIER = 4;
/**
The ceiling of the background startup ladder, in milliseconds.

The extension is bounded by a fixed number of milliseconds rather than by
the length of the outage: a starved worker waits at most this long, and
the ladder saturates here however many attempts have already failed.
*/
export const BACKGROUND_STARTUP_DEADLINE_CAP_MS = 120_000;
const DEFAULT_HEALTH_CHECK_INTERVAL_MS = 20_000;
const HEALTH_CHECK_FAILURE_THRESHOLD = 3;
const MAX_GENERATION_ID_LENGTH = 128;
const RESTART_SUFFIX_PATTERN = /\.restart-\d+$/u;

const GENERATION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const STATUS_PATH = "/v1/status";
const GENERATIONS_PATH = "/v1/generations";
const ROLLBACK_PATH = "/v1/rollback";
const ROTATE_SECRET_PATH = "/v1/control-secret/rotate";
const MAINTENANCE_ACTION_PATH_PATTERN = /^\/v1\/maintenance\/(prepare|commit|release)$/u;
const GENERATION_RETIREMENT_PATH_PATTERN = /^\/v1\/generations\/([a-zA-Z0-9._-]+)\/retirement$/u;

export interface RouterIngressSupervisorOptions {
    ingress: RouterIngress;
    controlSocket: string;
    releasesDirectory: string;
    /**
    Loaded immutable ingress directory; embedded fixtures may supply it explicitly.
    */
    loadedIngressDirectory?: string;
    workerStartupTimeoutMs?: number;
    // The bounded physical child stop owner; defaults to the Runtime helper.
    stopStartingChild?: typeof didStopChild;
    workerShutdownTimeoutMs?: number;
    workerHealthCheckIntervalMs?: number | null;
    recoveryBackoffMs?: readonly number[];
    sharedStateSocket?: string | null;
    quotaReader?: QuotaReader;
    xacpxSocketPath?: string | null;
    managedTransportReadiness?: ManagedTransportReadiness;
    readHostPressure?: () => HostPressureReading | null;
}

export interface RouterIngressRecoveryStatus {
    readonly recovering: boolean;
    readonly attempts: number;
    readonly nextRetryAt: string | null;
    readonly lastFailure: {
        readonly generationId: string;
        readonly releaseName: string | null;
        readonly message: string;
        readonly at: string;
    } | null;
}

interface ActivationResult {
    activeGenerationId: string;
    retiringGenerationId: string | null;
}

class NoRollbackTargetError extends Error {}

class WorkerListenerDeadlineError extends Error {}

class WorkerStartupCleanupUnknownError extends Error {}

class MaintenanceHoldError extends Error {
    constructor() {
        super("Planned Router maintenance is in progress; no worker may start until it is released or expires.");
    }
}

const maintenanceRequestSchema = z.strictObject({
    incarnation: z.uuid(),
    challenge: z.uuid(),
    nonce: z.uuid(),
    leaseMs: z.number().int().min(MINIMUM_MAINTENANCE_LEASE_MS).max(MAXIMUM_MAINTENANCE_LEASE_MS).optional()
});

/**
The conditional admission fence of one live worker.
*/
interface WorkerAdmissionFence {
    /**
    Ask the worker and the shared authority to close; only `confirmed` is proof.
    */
    readonly close: () => Promise<RetirementProof>;
    /**
    Reopen whatever `close` may have fenced; false until the worker acknowledges.
    */
    readonly reopen: () => Promise<boolean>;
}

interface WorkerActivationOptions {
    expectedReleaseName?: string;
    isRollback?: boolean;
    startupTimeoutMs?: number;
    startupSignal?: AbortSignal;
    /**
    A same-release successor: the generation it displaces is not a rollback target.
    */
    isReplacement?: boolean;
}

interface GenerationSelection {
    readonly id: string;
    readonly releaseName: string;
}

class InvalidWorkerGenerationError extends Error {}

function isNonRetryableActivationError(error: unknown): boolean {
    return (
        error instanceof RuntimeReleaseIntegrityError || error instanceof RuntimeQuotaAuthorityError || error instanceof InvalidWorkerGenerationError
    );
}

function readSelection(value: unknown): GenerationSelection | null {
    if (value === undefined || value === null) return null;
    if (
        !isRecord(value) ||
        typeof value.id !== "string" ||
        !GENERATION_ID_PATTERN.test(value.id) ||
        typeof value.releaseName !== "string" ||
        !isRuntimeSourceGenerationName(value.releaseName)
    ) {
        throw new Error("Invalid saved Router generation selection");
    }
    return { id: value.id, releaseName: value.releaseName };
}

/**
A candidate's startup failure, as the background ladder reads it.

`isListenerDeadline` says the candidate never announced its listener before
its deadline expired. `hasActiveGeneration` says a healthy generation kept
serving while the candidate failed.
*/
export interface BackgroundStartupFailure {
    readonly isListenerDeadline: boolean;
    readonly hasActiveGeneration: boolean;
}

/**
The consecutive unattended listener-deadline streak.

Only an unattended listener deadline extends the ladder. A candidate that
failed for any other reason, and a failure that happened while a healthy
generation kept serving, both reset the extension, so the next unattended
attempt starts again from the normal deadline.
*/
export function nextBackgroundListenerDeadlineStreak(currentStreak: number, failure: BackgroundStartupFailure): number {
    if (!failure.isListenerDeadline || failure.hasActiveGeneration) return 0;
    return Math.min(Math.max(0, currentStreak) + 1, MAX_BACKGROUND_STARTUP_MULTIPLIER);
}

/**
The startup deadline an unattended background attempt may use.

The normal activation deadline is the floor: only repeated unattended
listener deadlines raise it, the ladder never grows past the fixed ceiling,
and it saturates there however long the outage lasts.
*/
export function backgroundStartupDeadlineMs(baseStartupTimeoutMs: number, consecutiveListenerDeadlines: number): number {
    const streak = Math.max(0, consecutiveListenerDeadlines);
    const multiplier = streak < 2 ? 1 : streak === 2 ? 2 : MAX_BACKGROUND_STARTUP_MULTIPLIER;
    return Math.min(Math.max(baseStartupTimeoutMs, baseStartupTimeoutMs * multiplier), BACKGROUND_STARTUP_DEADLINE_CAP_MS);
}

/**
Private management server; never shares the public TCP listener.

It owns each worker process for its whole life: an active worker that exits
on its own is detected, the ingress stops routing to it, and its release is
restarted under a new generation ID (bounded, so a crash loop ends in an
explicit unavailable state rather than spinning). The generation that was
active before the current one stays retained as the rollback target.
*/
export class RouterIngressSupervisor {
    private readonly ingress: RouterIngress;
    private readonly controlSocket: string;
    private readonly generationsStateFile: string;
    private closeControlSocket: (() => Promise<void>) | null = null;
    private acceptingControlRequests = false;
    private readonly controlTokenFile: string;
    private readonly releasesDirectory: string;
    private readonly xacpxJournalDirectory: string;
    private readonly ingressReleaseName: string | null;
    private ingressLease: number | null = null;
    private readonly startupTimeoutMs: number;
    private readonly stopStartingChild: typeof didStopChild;
    private readonly readHostPressure: (() => HostPressureReading | null) | undefined;
    private readonly shutdownTimeoutMs: number;
    private readonly healthCheckIntervalMs: number | null;
    private readonly recoveryBackoffMs: readonly number[];
    private readonly workers = new Map<string, ChildProcess>();
    private readonly workerXacpxSockets = new Map<string, string>();
    private readonly workerFences = new Map<string, WorkerAdmissionFence>();
    private readonly maintenance = new IngressMaintenance(this.maintenanceOwners());
    private startingWorkers = 0;
    private readonly stoppingWorkers = new WeakMap<ChildProcess, Promise<void>>();
    // Verified releases for all live workers and the retained rollback
    // target. A retiring process still resolves modules from its own release.
    private readonly releases = new Map<string, RuntimeWorkerRelease & { readonly lease: number }>();
    private readonly recoveringReleases = new Set<string>();
    private readonly lifetime = new AbortController();
    private readonly serialized = createSerialQueue();
    private selected: GenerationSelection | null = null;
    private rollbackGenerationId: string | null = null;
    private crashStreak = 0;
    private restartCount = 0;
    private consecutiveListenerDeadlines = 0;
    // Replacements for a still running worker that could not start in time.
    private replacementDeadlineStreak = 0;
    private backgroundRecovery: AbortController | null = null;
    private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
    private recoveryAttempts = 0;
    private nextRecoveryAt: string | null = null;
    // Definitive integrity refusal blocks unattended retries of these selected bytes;
    // an explicit verified activation can still repair the selection.
    private blockedRecoveryRelease: string | null = null;
    private lastActivationFailure: RouterIngressRecoveryStatus["lastFailure"] = null;
    private healthCheckTimer: ReturnType<typeof setInterval> | null = null;
    private isHealthProbeInFlight = false;
    private consecutiveHealthFailures = 0;

    readonly controlServer: Server;

    readonly sharedStateServer: SharedRouterStateServer | null;

    readonly xacpxSocketRouter: XacpxOrchestrationSocketRouter | null;

    constructor(options: RouterIngressSupervisorOptions) {
        if (!path.isAbsolute(options.controlSocket) || !path.isAbsolute(options.releasesDirectory)) {
            throw new Error("Ingress control socket and releases directory must be absolute");
        }
        this.ingress = options.ingress;
        this.readHostPressure = options.readHostPressure;
        this.controlSocket = options.controlSocket;
        this.generationsStateFile = path.join(path.dirname(options.controlSocket), "generations-state.json");
        this.controlTokenFile = controlTokenFileForSocket(this.controlSocket);
        this.releasesDirectory = options.releasesDirectory;
        this.xacpxJournalDirectory = xacpxCoordinatorJournalDirectory(this.releasesDirectory);
        // The loaded module identifies the ingress release independently of
        // the worker generations it supervises.
        const releaseDirectory = realpathSync(options.loadedIngressDirectory ?? path.dirname(import.meta.dirname));
        const releaseName = path.basename(releaseDirectory);
        this.ingressReleaseName = isRuntimeSourceGenerationName(releaseName) ? releaseName : null;
        if (this.ingressReleaseName && path.dirname(releaseDirectory) !== realpathSync(this.releasesDirectory)) {
            throw new Error("Installed ingress must run from the configured releases directory");
        }
        // Cold-loading a fresh `.src-<hash>` TypeScript worker graph during an
        // install that is concurrently reconciling OpenLIT/Docker and Next.js can
        // exceed 10 seconds under CPU contention. The shared startup deadline
        // remains bounded; phase messages only diagnose where it expired
        // (crash/syntax errors exit immediately via the child exit listener).
        this.startupTimeoutMs = options.workerStartupTimeoutMs ?? ROUTER_WORKER_STARTUP_TIMEOUT_MS;
        this.stopStartingChild = options.stopStartingChild ?? didStopChild;
        if (!Number.isSafeInteger(this.startupTimeoutMs) || this.startupTimeoutMs < 1 || this.startupTimeoutMs > BACKGROUND_STARTUP_DEADLINE_CAP_MS) {
            throw new Error("Invalid ingress worker startup timeout");
        }
        this.shutdownTimeoutMs = options.workerShutdownTimeoutMs ?? ROUTER_WORKER_SHUTDOWN_TIMEOUT_MS;
        this.healthCheckIntervalMs =
            options.workerHealthCheckIntervalMs === undefined ? DEFAULT_HEALTH_CHECK_INTERVAL_MS : options.workerHealthCheckIntervalMs;
        this.recoveryBackoffMs = options.recoveryBackoffMs && options.recoveryBackoffMs.length > 0 ? options.recoveryBackoffMs : RECOVERY_BACKOFF_MS;
        if (!Number.isSafeInteger(this.shutdownTimeoutMs) || this.shutdownTimeoutMs < 1 || this.shutdownTimeoutMs > 2_147_483_647) {
            throw new Error("Invalid ingress worker shutdown timeout");
        }
        this.sharedStateServer =
            options.sharedStateSocket === null
                ? null
                : new SharedRouterStateServer({
                      socketPath: options.sharedStateSocket ?? routerSharedStateSocketPath(options.controlSocket),
                      ...(options.quotaReader && { quotaReader: options.quotaReader }),
                      isActiveGeneration: (id) => this.ingress.getStatus().activeGenerationId === id,
                      isGenerationRetired: (id) => this.ingress.isGenerationRetired(id),
                      reconciledAt: (query) => lastOperatorExecutorReconciliationAt(this.xacpxJournalDirectory, query),
                      coordinatorCheckpoint: (session) => this.coordinatorCheckpoint(session),
                      ...(options.managedTransportReadiness && { managedTransportReadiness: options.managedTransportReadiness })
                  });
        this.xacpxSocketRouter = options.xacpxSocketPath
            ? new XacpxOrchestrationSocketRouter(
                  options.xacpxSocketPath,
                  (coordinatorSession, isClosingSession, request) => {
                      let checkpointVersion: 1 | 2 | null = null;
                      let isJournalExists = false;
                      if (coordinatorSession) {
                          try {
                              isJournalExists = hasXacpxCoordinatorJournal(this.xacpxJournalDirectory, coordinatorSession);
                          } catch {
                              isJournalExists = true; // an inaccessible journal is not absent
                          }
                      }
                      if (coordinatorSession && request.registrationWorkspace) {
                          try {
                              checkpointVersion = xacpxCheckpointRequiredVersion(
                                  this.xacpxJournalDirectory,
                                  coordinatorSession,
                                  request.registrationWorkspace
                              );
                          } catch {
                              // Corrupt, inaccessible or still-owned checkpoints never grant recovery.
                          }
                      }
                      return this.ingress.admitXacpxRequest(coordinatorSession, isClosingSession, {
                          ...request,
                          checkpointAvailable: checkpointVersion !== null,
                          journalExists: isJournalExists,
                          ...(checkpointVersion !== null && { checkpointVersion })
                      });
                  },
                  (coordinatorSession, generationId) => this.ingress.releaseXacpxCoordinator(coordinatorSession, generationId),
                  (requestId) => findCoordinatorForPeerRequest(this.xacpxJournalDirectory, requestId)
              )
            : null;
        this.controlServer = createServer((request, response) => {
            void this.handle(request, response).catch(() => {
                if (response.headersSent) {
                    response.destroy();
                } else {
                    this.json(response, 500, { error: "internal_error" });
                }
            });
        });
    }

    private selectionEntry(selection: GenerationSelection): string {
        return path.join(this.releasesDirectory, selection.releaseName, RUNTIME_WORKER_ENTRY);
    }

    private async restoreSelection(): Promise<void> {
        const content = privateRead(this.generationsStateFile);
        if (!content) return;
        const state: unknown = JSON.parse(content);
        if (!isRecord(state)) throw new Error("Invalid Router generation state");
        this.selected = readSelection(state.selected);
        const rollback = readSelection(state.rollback);
        if (!rollback) return;
        if (!this.selected || rollback.id === this.selected.id) {
            throw new Error("Invalid saved Router rollback target");
        }
        try {
            const release = await resolveRuntimeWorkerRelease(this.releasesDirectory, this.selectionEntry(rollback));
            if (release.name !== rollback.releaseName) {
                throw new Error("Saved rollback release resolves to a different publication");
            }
            const lease = tryAcquireDirectoryLease(release.directory, "shared");
            if (lease === null) throw new Error("Saved rollback release is unavailable");
            try {
                await verifyRuntimeWorkerRelease(release);
            } catch (error) {
                closeSync(lease);
                throw error;
            }
            this.releases.set(rollback.id, { ...release, lease });
            this.rollbackGenerationId = rollback.id;
        } catch (error) {
            writeErrorLine(`Router could not retain rollback generation ${rollback.id}: ${String(error)}`);
        }
    }

    private async assertPrivateSocketDirectory(): Promise<void> {
        const directory = await lstat(path.dirname(this.controlSocket));
        if (!directory.isDirectory() || hasModeBits(directory.mode, 0o077, process.platform) || directory.uid !== process.getuid?.()) {
            throw new Error("Ingress control socket directory must be a private (0700) directory owned by this user");
        }
    }

    private authorized(request: IncomingMessage): boolean {
        const authorization = readExactAuthorizationHeader(request, { headerPolicy: "raw-headers-only" });
        if (authorization === null) return false;
        const token = readControlTokenFile(this.controlTokenFile);
        return token !== null && isExactBearerHeader(authorization, token);
    }

    private json(response: ServerResponse, status: number, body: unknown): void {
        response.writeHead(status, {
            "content-type": "application/json",
            "cache-control": "no-store"
        });
        response.end(JSON.stringify(body));
    }

    private async readBody(request: IncomingMessage, response: ServerResponse): Promise<unknown> {
        const body = await readHttpRequestBody(request, response, { maxBytes: 4096 });
        return JSON.parse(body.toString("utf8")) as unknown;
    }

    private async readBodyOrNull(request: IncomingMessage, response: ServerResponse): Promise<unknown> {
        try {
            return await this.readBody(request, response);
        } catch {
            return null;
        }
    }

    private handleRetirementStatus(retirement: RegExpExecArray, response: ServerResponse): void {
        const generation = this.ingress.getStatus().generations.find((candidate) => candidate.id === retirement[1]);
        if (generation) {
            this.json(response, generation.state === "retired" && !this.workers.has(generation.id) ? 200 : 202, generation);
        } else {
            this.json(response, 404, { error: "unknown_generation" });
        }
    }

    private spawnWorker(
        id: string,
        entry: string,
        lease: number,
        startupTimeoutMs: number,
        startupSignal: AbortSignal
    ): Promise<{
        child: ChildProcess;
        endpoint: RouterGenerationEndpoint;
        xacpxSocket: string | null;
        hasRetirementProtocol: boolean;
    }> {
        return new Promise((resolve, reject) => {
            const workerXacpxSocket = this.xacpxSocketRouter ? resolveXacpxWorkerSocketPath(this.controlSocket, id) : null;
            const environment: NodeJS.ProcessEnv = {
                ...process.env,
                CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
                CODEX_MODEL_ROUTER_PORT: "0",
                AUTODEV_CONTROL_API_DISABLED: "1",
                AUTODEV_ROUTER_WORKER_GENERATION: id,
                [XACPX_COORDINATOR_JOURNAL_ENV]: this.xacpxJournalDirectory,
                AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
                ...(this.sharedStateServer && {
                    AUTODEV_ROUTER_SHARED_STATE_SOCKET: this.sharedStateServer.socketPath
                }),
                // Do not inherit another generation's private worker endpoint.
                AUTODEV_WORKER_XACPX_SOCKET: workerXacpxSocket ?? ""
            };
            const child = spawn(process.execPath, [entry], {
                env: environment,
                // The inherited lease keeps the release alive even if ingress exits first.
                stdio: ["ignore", "inherit", "inherit", "ipc", lease]
            });
            this.workers.set(id, child);
            let isSettled = false;
            let lastStage = "before_worker_bootstrap";
            let lastStageStartedAt = process.hrtime.bigint();
            const finish = async (
                error?: Error,
                port?: number,
                reportedXacpxSocket?: string | null,
                xacpxJournalVersion?: number,
                hasRetirementProtocol = false
            ) => {
                if (isSettled) return;
                isSettled = true;
                clearTimeout(timer);
                child.off("error", onError);
                child.off("exit", onExit);
                child.off("message", onMessage);
                startupSignal.removeEventListener("abort", onAbort);
                // HTTP readiness alone is insufficient when this ingress owns
                // XACPX. Accept only the exact assigned socket and a live listener.
                // A candidate must not cut over to a missing or unrelated endpoint.
                if (!error && reportedXacpxSocket !== workerXacpxSocket) {
                    error = new Error("Worker did not announce its assigned XACPX socket");
                }
                if (!error && workerXacpxSocket && !(await isIpcEndpointListening(workerXacpxSocket, 1000))) {
                    error = new Error("Worker XACPX socket is not listening");
                }
                if (!error && (child.exitCode !== null || child.signalCode !== null)) {
                    error = new Error("Worker exited before readiness");
                }
                if (!error && startupSignal.aborted) error = new Error("Worker startup cancelled");
                if (error || port === undefined) {
                    try {
                        await this.stopStartingWorker(id, child);
                        reject(error ?? new Error("Worker did not announce its listener"));
                    } catch (cleanupError) {
                        reject(cleanupError);
                    }
                } else {
                    resolve({
                        child,
                        endpoint: {
                            id,
                            host: "127.0.0.1",
                            port,
                            ...((xacpxJournalVersion === 1 || xacpxJournalVersion === 2) && {
                                xacpxJournalVersion
                            })
                        },
                        xacpxSocket: reportedXacpxSocket ?? null,
                        hasRetirementProtocol
                    });
                }
            };
            const onError = (error: Error) => void finish(error);
            const onAbort = () => void finish(new Error("Worker startup cancelled"));
            const onExit = () => void finish(new Error("Worker exited before announcing its listener"));
            const announceListener = (port: number, xacpxSocket: unknown, xacpxJournalVersion: unknown, retirementProtocol: unknown): void => {
                lastStage = "listening";
                const announcedXacpx = typeof xacpxSocket === "string" && xacpxSocket.trim().length > 0 ? xacpxSocket.trim() : null;
                void finish(
                    undefined,
                    port,
                    announcedXacpx,
                    xacpxJournalVersion === 1 || xacpxJournalVersion === 2 ? xacpxJournalVersion : undefined,
                    retirementProtocol === WORKER_RETIREMENT_PROTOCOL
                );
            };
            const onMessage = (message: unknown) => {
                if (!message || typeof message !== "object") return;
                const payload = message as Record<string, unknown>;
                if (payload.type === "autodev-router-worker-stage" && payload.generationId === id && typeof payload.stage === "string") {
                    if (payload.stage !== lastStage) {
                        lastStage = payload.stage;
                        lastStageStartedAt = process.hrtime.bigint();
                    }
                    return;
                }
                if (payload.type === "autodev-router-worker-listening" && payload.generationId === id && isClientAddressPort(payload.port)) {
                    announceListener(payload.port, payload.xacpxSocket, payload.xacpxJournalVersion, payload.retirementProtocol);
                }
            };
            const timer = setTimeout(() => {
                const stageDurationMs = Math.round(Number(process.hrtime.bigint() - lastStageStartedAt) / 1_000_000);
                void finish(
                    new WorkerListenerDeadlineError(
                        `Worker listener announcement timed out (last stage: ${lastStage}; stage duration: ${stageDurationMs} ms)`
                    )
                );
            }, startupTimeoutMs);
            child.once("error", onError);
            child.once("exit", onExit);
            child.on("message", onMessage);
            startupSignal.addEventListener("abort", onAbort, { once: true });
            if (startupSignal.aborted) onAbort();
        });
    }

    private async activateNow(id: string, entry: string, options: WorkerActivationOptions = {}): Promise<ActivationResult> {
        if (this.maintenance.isHolding()) throw new MaintenanceHoldError();
        this.startingWorkers += 1;
        try {
            return await this.startAndActivate(id, entry, options);
        } finally {
            this.startingWorkers -= 1;
        }
    }

    private async startAndActivate(
        id: string,
        entry: string,
        {
            expectedReleaseName,
            isRollback = false,
            isReplacement = false,
            startupTimeoutMs = this.startupTimeoutMs,
            startupSignal = this.lifetime.signal
        }: WorkerActivationOptions
    ): Promise<ActivationResult> {
        startupSignal.throwIfAborted();
        const knownGenerations = new Set(this.ingress.getStatus().generations.map((generation) => generation.id));
        if (this.workers.keys().some((ownedId) => !knownGenerations.has(ownedId))) {
            throw new WorkerStartupCleanupUnknownError("Previous worker startup cleanup is unverified; refusing another candidate.");
        }
        if (
            !GENERATION_ID_PATTERN.test(id) ||
            this.releases.has(id) ||
            this.ingress.getStatus().generations.some((generation) => generation.id === id)
        ) {
            throw new InvalidWorkerGenerationError("Invalid or duplicate generation ID");
        }
        const release = await resolveRuntimeWorkerRelease(this.releasesDirectory, entry);
        if (expectedReleaseName && release.name !== expectedReleaseName) {
            throw new RuntimeReleaseIntegrityError("Saved Router selection resolves to a different publication");
        }
        const lease = tryAcquireDirectoryLease(release.directory, "shared");
        if (lease === null) {
            throw new Error("Runtime release is unavailable for activation");
        }

        let isRetained = false;
        try {
            await verifyRuntimeWorkerRelease(release);
            startupSignal.throwIfAborted();
            const { child, endpoint, xacpxSocket, hasRetirementProtocol } = await this.spawnWorker(
                id,
                release.entry,
                lease,
                startupTimeoutMs,
                startupSignal
            );
            if (xacpxSocket && this.xacpxSocketRouter) {
                this.workerXacpxSockets.set(id, xacpxSocket);
                this.xacpxSocketRouter.registerGeneration(id, xacpxSocket);
            }
            const fence = hasRetirementProtocol ? this.createWorkerAdmissionFence(id, child) : null;
            const selected = { id, releaseName: release.name };
            let previous: string | null;
            let rollbackId = this.rollbackGenerationId;
            try {
                previous = await this.ingress.activateGeneration(
                    endpoint,
                    (previousId) => {
                        startupSignal.throwIfAborted();
                        if (child.exitCode !== null || child.signalCode !== null) {
                            throw new Error("Worker exited before generation activation");
                        }
                        rollbackId = isReplacement ? this.rollbackGenerationId : (previousId ?? (isRollback ? null : this.rollbackGenerationId));
                        this.persistGenerationsState({
                            required: true,
                            cutover: { selected, previousId, rollbackId }
                        });
                    },
                    fence?.close
                );
            } catch (error) {
                await this.stopStartingWorker(id, child);
                throw error;
            }
            if (fence) this.workerFences.set(id, fence);
            this.releases.set(id, { ...release, lease });
            isRetained = true;
            this.selected = selected;
            this.rollbackGenerationId = rollbackId;
            // The active worker won the serial cutover. A recovery timer
            // could have enqueued another candidate while a normal operator
            // startup was in flight; cancel that queued owner, not this
            // successful background attempt.
            if (startupSignal === this.lifetime.signal) this.backgroundRecovery?.abort();
            this.clearRecoveryState();
            this.startHealthMonitor();
            this.superviseWorker(id, child);
            if (previous) void this.retire(previous);
            this.pruneReleasedGenerations();
            this.persistGenerationsState();
            if (this.ingress.getStatus().activeGenerationId !== id) {
                throw new Error("Worker exited during generation activation");
            }
            return { activeGenerationId: id, retiringGenerationId: previous };
        } finally {
            if (!isRetained) closeSync(lease);
        }
    }

    private pruneReleasedGenerations(): void {
        const activeId = this.ingress.getStatus().activeGenerationId;
        for (const [generationId, release] of this.releases) {
            if (
                generationId === activeId ||
                generationId === this.selected?.id ||
                generationId === this.rollbackGenerationId ||
                this.workers.has(generationId) ||
                this.recoveringReleases.has(generationId)
            ) {
                continue;
            }

            this.releases.delete(generationId);
            closeSync(release.lease);
        }
    }

    private persistGenerationsState({
        required = false,
        cutover
    }: {
        required?: boolean;
        cutover?: {
            selected: GenerationSelection;
            previousId: string | null;
            rollbackId: string | null;
        };
    } = {}): void {
        if (this.lifetime.signal.aborted) return;
        const status = this.ingress.getStatus();
        const selected = cutover?.selected ?? this.selected;
        const rollbackId = cutover ? cutover.rollbackId : this.rollbackGenerationId;
        const rollbackRelease = rollbackId ? this.releases.get(rollbackId) : undefined;
        const retiringGenerationIds = status.generations.filter((item) => item.state === "retiring").map((item) => item.id);
        if (cutover?.previousId) retiringGenerationIds.push(cutover.previousId);
        const protectedReleases = new Set<string>();
        if (selected) protectedReleases.add(selected.releaseName);
        if (this.ingressReleaseName) protectedReleases.add(this.ingressReleaseName);
        for (const release of this.releases.values()) {
            protectedReleases.add(release.name);
        }
        try {
            atomicWriteSync(
                this.generationsStateFile,
                `${JSON.stringify(
                    {
                        activeGenerationId: cutover?.selected.id ?? status.activeGenerationId,
                        selected,
                        rollback: rollbackId && rollbackRelease ? { id: rollbackId, releaseName: rollbackRelease.name } : null,
                        retiringGenerationIds,
                        protectedReleases: [...protectedReleases].sort(compareStrings),
                        updatedAt: new Date().toISOString()
                    },
                    null,
                    2
                )}\n`,
                { mode: 0o600 }
            );
        } catch (error) {
            if (required) throw error;
            // A failed atomic write leaves the previously published protection in place.
        }
    }

    private cleanupGenerationResources(id: string): void {
        this.workerFences.delete(id);
        this.sharedStateServer?.purgeGeneration(id);
        this.xacpxSocketRouter?.unregisterGeneration(id);
        const workerXacpxSocket = this.workerXacpxSockets.get(id);
        if (!workerXacpxSocket) {
            return;
        }

        this.workerXacpxSockets.delete(id);
        if (!isWindowsNamedPipePath(workerXacpxSocket)) rmSync(workerXacpxSocket, { force: true });
    }

    /**
    One tentative worker fence belongs to this generation, on this exact
    child channel. If the shared authority cannot close, release that same
    nonce before restoring old-affinity admission. Never replay a request
    or allow an unacknowledged release to masquerade as an open worker.
    */
    private createWorkerAdmissionFence(id: string, child: ChildProcess): WorkerAdmissionFence {
        let pendingRelease: string | null = null;
        let confirmedNonce: string | null = null;
        const didReplacePendingRelease = (expected: string | null, next: string | null): boolean => {
            if (pendingRelease !== expected) return false;
            pendingRelease = next;
            return true;
        };
        const release = async (): Promise<RetirementProof> => {
            const current = pendingRelease;
            if (!current) return "unknown";
            const outcome = await this.requestWorkerRetirementControl(id, child, current, "release");
            if (outcome === true && didReplacePendingRelease(current, null)) {
                return "open";
            }
            // Even a lost positive probe reply may have closed the worker.
            // Hold the predecessor affinity until the exact reopen is acknowledged.
            return "worker_fenced";
        };
        const didReopen = async (): Promise<boolean> => {
            if (confirmedNonce) {
                this.sharedStateServer?.reopenGenerationAdmission(id);
                pendingRelease = confirmedNonce;
                confirmedNonce = null;
            }
            return pendingRelease === null || (await release()) === "open";
        };
        const close = async (): Promise<RetirementProof> => {
            if (pendingRelease) return release();
            if (!child.connected || this.workers.get(id) !== child || this.sharedStateServer?.canCloseGenerationAdmission(id) !== true)
                return "unknown";
            const nonce = randomUUID();
            const workerReply = await this.requestWorkerRetirementControl(id, child, nonce, "probe");
            if (workerReply === false) return "open";
            if (workerReply === true && this.workers.get(id) === child && child.exitCode === null && child.signalCode === null) {
                try {
                    if (this.sharedStateServer.tryCloseGenerationAdmission(id)) {
                        confirmedNonce = nonce;
                        return "confirmed";
                    }
                } catch {
                    // Unavailable authority evidence cannot certify retirement.
                }
            }
            // A timeout may also have lost a positive response. A correlated
            // release is idempotent even if the probe did not reach the child.
            if (!didReplacePendingRelease(null, nonce)) return "worker_fenced";
            return release();
        };
        return { close, reopen: didReopen };
    }

    /**
    The owners planned maintenance closes together: public and private
    admission, the one live worker, and the shared allocation authority.
    Retiring workers are not fenced here. Each already settles under its own
    retirement protocol, so maintenance waits for its process to be gone.
    */
    private maintenanceOwners(): IngressMaintenanceOwners {
        return {
            setAdmission: (admission) => {
                this.ingress.setAdmission(admission);
                this.sharedStateServer?.setAdmission(admission);
                if (admission === "owned_only") this.suspendRecovery();
            },
            blockers: () => this.maintenanceBlockers(),
            settleIdle: () => {
                const activeId = this.ingress.getStatus().activeGenerationId;
                const worker = activeId ? this.workers.get(activeId) : undefined;
                // The coordinator's own checkpoint is the answer; a message
                // that is lost is sent again by the next commit.
                if (worker?.connected) worker.send({ type: WORKER_SETTLE_IDLE_COORDINATORS, generationId: activeId }, () => {});
            },
            close: async () => {
                this.ingress.endObservations();
                const activeId = this.ingress.getStatus().activeGenerationId;
                if (activeId && (await this.workerFences.get(activeId)?.close()) !== "confirmed") return false;
                return (await this.sharedStateServer?.persistNow()) === true;
            },
            reopen: async () => {
                const activeId = this.ingress.getStatus().activeGenerationId;
                // A fence on a worker that is gone, or that a successor has
                // displaced, belongs to that worker's exit or retirement.
                return activeId ? ((await this.workerFences.get(activeId)?.reopen()) ?? true) : true;
            },
            onReopened: () => {
                if (this.selected) this.scheduleRecovery(this.selected.id);
            }
        };
    }

    /**
    A pending unattended start would only be refused while maintenance holds.
    `onReopened` schedules it again.
    */
    private suspendRecovery(): void {
        if (this.recoveryTimer !== null) clearTimeout(this.recoveryTimer);
        this.recoveryTimer = null;
        this.nextRecoveryAt = null;
        this.backgroundRecovery?.abort();
    }

    private maintenanceBlockers(): IngressMaintenanceBlocker[] {
        const blockers: IngressMaintenanceBlocker[] = [];
        const add = (kind: IngressMaintenanceBlocker["kind"], count: number, detail?: string, isSettling = true): void => {
            if (count > 0) blockers.push({ kind, count, isSettling, ...(detail && { detail }) });
        };
        const { activeGenerationId: activeId, generations } = this.ingress.getStatus();
        const known = new Set(generations.map((generation) => generation.id));
        add(
            "worker_starting",
            Math.max(
                this.startingWorkers,
                this.workers
                    .keys()
                    .filter((id) => !known.has(id))
                    .toArray().length
            )
        );
        add("worker_recovering", this.recoveringReleases.size);
        for (const id of this.workers.keys()) if (id !== activeId && known.has(id)) add("generation_retiring", 1, id);

        const owned = this.ingress.activeOwnership((session) =>
            hasXacpxCoordinatorJournal(this.xacpxJournalDirectory, session)
                ? readXacpxCheckpointSuccession(this.xacpxJournalDirectory, session)
                : null
        );
        add("http_requests", owned.requests);
        add("delegated_executions", owned.activeExecutions);
        for (const [kind, count] of owned.unrestorableSessions) add("session_affinity", count, kind, false);
        for (const [session, { isSettling }] of owned.heldCoordinators) add("xacpx_coordinator", 1, session, isSettling);
        if (activeId && !this.workerFences.has(activeId)) add("worker_protocol_unsupported", 1, activeId, false);

        const allocations = this.sharedStateServer?.outstandingAllocations() ?? null;
        if (!allocations) {
            add("shared_state_unavailable", 1, undefined, false);
            return blockers;
        }
        add("managed_turns", allocations.managedTurns);
        add("provider_requests", allocations.providerRequests);
        add("subagent_slots", allocations.subagentSlots);
        return blockers;
    }

    /**
    A reply is accepted only on the exact generation's private child-process
    channel and for this nonce. Count notifications, another child's replies,
    malformed messages and expired acknowledgements cannot certify anything.
    */
    private requestWorkerRetirementControl(id: string, child: ChildProcess, nonce: string, kind: "probe" | "release"): Promise<boolean | null> {
        if (!child.connected || this.workers.get(id) !== child) return Promise.resolve(null);
        const requestType = kind === "probe" ? WORKER_RETIREMENT_PROBE : WORKER_RETIREMENT_RELEASE;
        const resultType = kind === "probe" ? WORKER_RETIREMENT_RESULT : WORKER_RETIREMENT_RELEASE_RESULT;
        const resultKey = kind === "probe" ? "quiescent" : "reopened";
        return new Promise<boolean | null>((resolve) => {
            const finish = (result: boolean | null): void => {
                clearTimeout(timer);
                child.off("message", onMessage);
                child.off("exit", onExit);
                child.off("disconnect", onExit);
                resolve(result);
            };
            const onMessage = (message: unknown): void => {
                if (
                    isRecord(message) &&
                    message.type === resultType &&
                    message.generationId === id &&
                    message.nonce === nonce &&
                    typeof message[resultKey] === "boolean"
                ) {
                    finish(message[resultKey]);
                }
            };
            const onExit = (): void => finish(null);
            const timer = setTimeout(() => finish(null), 1000);
            timer.unref();
            child.on("message", onMessage);
            child.once("exit", onExit);
            child.once("disconnect", onExit);
            try {
                child.send({ type: requestType, generationId: id, nonce }, (error) => {
                    if (error) finish(null);
                });
            } catch {
                finish(null);
            }
        });
    }

    /**
  An exit the supervisor did not ask for. The ingress stops routing to the
  generation at once; an active generation is then restarted from its own
  release. Exits caused by stopWorker are retirement, not failure.
  */
    private superviseWorker(id: string, child: ChildProcess): void {
        const startedAt = performance.now();
        const onActivity = (message: unknown): void => {
            if (
                isRecord(message) &&
                message.type === WORKER_EXECUTIONS_MESSAGE &&
                message.generationId === id &&
                typeof message.activeExecutions === "number"
            ) {
                this.ingress.setGenerationActiveExecutions(id, message.activeExecutions);
            }
        };
        child.on("message", onActivity);
        let isExited = false;
        const onExit = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
            if (isExited) return;
            isExited = true;
            child.off("message", onActivity);
            if (this.stoppingWorkers.has(child)) return;
            this.workers.delete(id);
            this.cleanupGenerationResources(id);
            const wasActive = this.ingress.getStatus().activeGenerationId === id;
            this.ingress.report({
                phase: "generation_worker_exited",
                generationId: id,
                exitCode,
                signal
            });
            this.ingress.failGeneration(id);
            if (wasActive) this.maintenance.onWorkerLost();
            if (wasActive) {
                // Keep the crashed active release protected while its restart is
                // pending. A successful activation prunes it when no longer needed.
                void this.restart(id, performance.now() - startedAt);
            } else {
                this.pruneReleasedGenerations();
                this.persistGenerationsState();
            }
        };
        child.once("exit", onExit);
        // Listener readiness and ingress cutover both await asynchronous work.
        // A child may already have emitted exit before the final owner adopts
        // it; do not leave a selected generation with an unobserved dead PID.
        if (child.exitCode === null && child.signalCode === null) return;
        child.off("exit", onExit);
        onExit(child.exitCode, child.signalCode);
    }

    private async restart(failedId: string, uptimeMs: number): Promise<void> {
        const release = this.releases.get(failedId);
        // A maintenance hold starts no worker; its release schedules recovery.
        if (release === undefined || release.name === this.blockedRecoveryRelease || this.lifetime.signal.aborted || this.maintenance.isHolding())
            return;
        this.crashStreak = uptimeMs >= WORKER_STABLE_MS ? 1 : this.crashStreak + 1;
        if (this.crashStreak > MAX_CONSECUTIVE_CRASH_RESTARTS) {
            this.ingress.report({
                phase: "generation_restart_exhausted",
                generationId: failedId
            });
            return;
        }
        this.recoveringReleases.add(failedId);
        const policy = retry(
            handleWhen((error) => !isNonRetryableActivationError(error)),
            {
                maxAttempts: RESTART_ACTIVATION_RETRIES,
                backoff: new ExponentialBackoff()
            }
        );
        try {
            await policy.execute(
                () =>
                    this.serialized(async () => {
                        // An operator activation or rollback during the backoff wins.
                        if (this.ingress.getStatus().activeGenerationId !== null) return;
                        const id = this.restartGenerationId(failedId);
                        try {
                            await this.activateNow(id, release.entry, {
                                expectedReleaseName: release.name
                            });
                        } catch (error) {
                            if (!this.lifetime.signal.aborted) this.recordActivationFailure(failedId, release.name, error);
                            throw error;
                        }
                        this.ingress.report({
                            phase: "generation_restarted",
                            generationId: id,
                            sourceGenerationId: failedId
                        });
                    }),
                this.lifetime.signal
            );
        } catch (error) {
            if (!this.lifetime.signal.aborted) {
                this.ingress.report({
                    phase: "generation_restart_exhausted",
                    generationId: failedId
                });
                // Activation failed (for example, startup timeout under host load);
                // keep trying in the background with capped backoff so the Router
                // self-heals instead of remaining permanently without a worker.
                if (!isNonRetryableActivationError(error)) this.scheduleRecovery(failedId);
            }
        } finally {
            this.recoveringReleases.delete(failedId);
            this.pruneReleasedGenerations();
            this.persistGenerationsState();
        }
    }

    private clearRecoveryState(): void {
        if (this.recoveryTimer !== null) {
            clearTimeout(this.recoveryTimer);
            this.recoveryTimer = null;
        }
        this.recoveryAttempts = 0;
        this.consecutiveListenerDeadlines = 0;
        this.nextRecoveryAt = null;
        this.lastActivationFailure = null;
        this.blockedRecoveryRelease = null;
    }

    private recordActivationFailure(generationId: string, releaseName: string | null, error: unknown): void {
        if (releaseName !== null && (error instanceof RuntimeReleaseIntegrityError || error instanceof RuntimeQuotaAuthorityError)) {
            this.blockedRecoveryRelease = releaseName;
        }
        this.consecutiveListenerDeadlines = nextBackgroundListenerDeadlineStreak(this.consecutiveListenerDeadlines, {
            isListenerDeadline: error instanceof WorkerListenerDeadlineError,
            hasActiveGeneration: this.ingress.getStatus().activeGenerationId !== null
        });
        this.lastActivationFailure = {
            generationId,
            releaseName,
            message: errorMessage(error),
            at: new Date().toISOString()
        };
    }

    private scheduleRecovery(sourceGenerationId: string): void {
        if (this.lifetime.signal.aborted || this.maintenance.isHolding() || this.recoveryTimer !== null || this.backgroundRecovery !== null) return;
        if (!this.selected && this.rollbackGenerationId === null) return;
        if (this.blockedRecoveryRelease !== null && this.selected?.releaseName === this.blockedRecoveryRelease) return;
        if (this.ingress.getStatus().activeGenerationId !== null) return;
        const index = Math.min(this.recoveryAttempts, this.recoveryBackoffMs.length - 1);
        const delayMs = this.recoveryBackoffMs[index] ?? 60_000;
        this.recoveryAttempts += 1;
        this.nextRecoveryAt = new Date(Date.now() + delayMs).toISOString();
        this.ingress.report({
            phase: "generation_recovery_scheduled",
            generationId: sourceGenerationId
        });
        this.recoveryTimer = setTimeout(() => {
            this.recoveryTimer = null;
            this.nextRecoveryAt = null;
            void this.runScheduledRecovery(sourceGenerationId);
        }, delayMs);
        this.recoveryTimer.unref();
    }

    private async runScheduledRecovery(sourceGenerationId: string): Promise<void> {
        if (this.lifetime.signal.aborted || this.backgroundRecovery !== null) return;
        // Own the queued recovery as well as the spawned candidate. An
        // explicit operator request arriving while the serial queue is busy
        // must be able to preempt it before it starts a child.
        const owner = new AbortController();
        this.backgroundRecovery = owner;
        const startupSignal = AbortSignal.any([owner.signal, this.lifetime.signal]);
        let isStopRetrying = false;
        try {
            await this.serialized(async () => {
                if (startupSignal.aborted || this.ingress.getStatus().activeGenerationId !== null) return;
                const selected = this.selected;
                if (!selected) {
                    isStopRetrying = true;
                    return;
                }
                const id = selected.releaseName.slice(1) + ".recover-" + randomBytes(6).toString("hex");
                const startupTimeoutMs = backgroundStartupDeadlineMs(this.startupTimeoutMs, this.consecutiveListenerDeadlines);
                try {
                    await this.activateNow(id, this.selectionEntry(selected), {
                        expectedReleaseName: selected.releaseName,
                        startupSignal,
                        startupTimeoutMs
                    });
                    this.ingress.report({
                        phase: "generation_restarted",
                        generationId: id,
                        sourceGenerationId
                    });
                } catch (error) {
                    if (!startupSignal.aborted || error instanceof WorkerStartupCleanupUnknownError) {
                        this.recordActivationFailure(selected.id, selected.releaseName, error);
                        writeErrorLine(`Router background recovery for ${selected.id} failed: ${String(error)}`);
                        if (isNonRetryableActivationError(error)) isStopRetrying = true;
                    }
                }
            });
        } finally {
            if (this.backgroundRecovery === owner) this.backgroundRecovery = null;
            if (!isStopRetrying && !this.lifetime.signal.aborted && this.ingress.getStatus().activeGenerationId === null) {
                this.scheduleRecovery(sourceGenerationId);
            }
        }
    }

    private stopHealthMonitor(): void {
        if (this.healthCheckTimer !== null) {
            clearInterval(this.healthCheckTimer);
            this.healthCheckTimer = null;
        }
        this.consecutiveHealthFailures = 0;
        this.isHealthProbeInFlight = false;
    }

    private startHealthMonitor(): void {
        this.consecutiveHealthFailures = 0;
        if (this.healthCheckIntervalMs === null || this.healthCheckIntervalMs <= 0 || this.healthCheckTimer !== null) return;
        this.healthCheckTimer = setInterval(() => {
            void this.checkActiveWorkerHealth();
        }, this.healthCheckIntervalMs);
        this.healthCheckTimer.unref();
    }

    private async checkActiveWorkerHealth(): Promise<void> {
        // A fenced worker answers its readiness probe with a refusal, which
        // is maintenance and not ill health.
        if (this.lifetime.signal.aborted || this.isHealthProbeInFlight || this.maintenance.isHolding()) return;
        const activeId = this.ingress.getStatus().activeGenerationId;
        if (!activeId) {
            this.consecutiveHealthFailures = 0;
            return;
        }
        const worker = this.workers.get(activeId);
        if (!worker || this.stoppingWorkers.has(worker)) return;
        this.isHealthProbeInFlight = true;
        try {
            const healthy = await this.ingress.probeGenerationReadiness(activeId);
            if (this.ingress.getStatus().activeGenerationId !== activeId) {
                this.consecutiveHealthFailures = 0;
                return;
            }
            if (healthy) {
                this.consecutiveHealthFailures = 0;
                this.replacementDeadlineStreak = 0;
                return;
            }
            this.consecutiveHealthFailures += 1;
            if (this.consecutiveHealthFailures < HEALTH_CHECK_FAILURE_THRESHOLD) return;
            this.consecutiveHealthFailures = 0;
            if (await this.shouldKeepUnansweringWorker(activeId)) return;
            this.ingress.report({
                phase: "generation_worker_unhealthy",
                generationId: activeId
            });
            writeErrorLine(
                `Router worker generation ${activeId} failed ${HEALTH_CHECK_FAILURE_THRESHOLD} consecutive readiness checks; replacing it and draining its in-flight work.`
            );
            await this.replaceUnhealthyWorker(activeId);
        } finally {
            this.isHealthProbeInFlight = false;
        }
    }

    /**
  Whether a worker that missed its checks should keep serving. On a starved
  host a healthy worker can take minutes to answer, and a replacement needs
  the same memory and CPU, so it only adds to the load. The worker therefore
  gets as long as its replacement would be given to start, and longer after
  each replacement that could not start in time. A worker that answers that
  it is not ready ends the wait at once.
  */
    private async shouldKeepUnansweringWorker(activeId: string): Promise<boolean> {
        const patienceMs = backgroundStartupDeadlineMs(this.startupTimeoutMs, this.replacementDeadlineStreak);
        const isAnswering = await this.ingress.probeGenerationReadiness(activeId, patienceMs);
        if (isAnswering) this.replacementDeadlineStreak = 0;
        return (
            isAnswering || this.lifetime.signal.aborted || this.maintenance.isHolding() || this.ingress.getStatus().activeGenerationId !== activeId
        );
    }

    /**
  A worker that misses readiness is unresponsive, not gone: its process
  still owns delegated executions, pinned coordinator sessions and admitted
  requests, which resume when its event loop does. A successor from the same
  release takes new traffic, and the unresponsive generation retires through
  the ordinary drain, which holds it while its executions run. A worker that
  really exits is handled by superviseWorker; one that never recovers is
  stopped at the drain's execution ceiling. When the successor cannot start,
  the current worker keeps serving and the next failed checks try again.
  */
    private async replaceUnhealthyWorker(unhealthyId: string): Promise<void> {
        const release = this.releases.get(unhealthyId);
        if (release === undefined || release.name === this.blockedRecoveryRelease) return;
        try {
            await this.serialized(async () => {
                // An operator activation or rollback while this check ran wins.
                if (this.ingress.getStatus().activeGenerationId !== unhealthyId) return;
                const id = this.restartGenerationId(unhealthyId);
                await this.activateNow(id, release.entry, {
                    expectedReleaseName: release.name,
                    isReplacement: true
                });
                this.ingress.report({
                    phase: "generation_restarted",
                    generationId: id,
                    sourceGenerationId: unhealthyId
                });
            });
        } catch (error) {
            if (this.lifetime.signal.aborted) return;
            this.replacementDeadlineStreak = error instanceof WorkerListenerDeadlineError ? this.replacementDeadlineStreak + 1 : 0;
            this.recordActivationFailure(unhealthyId, release.name, error);
            writeErrorLine(`Router replacement for unresponsive generation ${unhealthyId} failed: ${String(error)}`);
        }
    }

    private restartGenerationId(failedId: string): string {
        const suffix = `.restart-${++this.restartCount}`;
        return failedId.replace(RESTART_SUFFIX_PATTERN, "").slice(0, MAX_GENERATION_ID_LENGTH - suffix.length) + suffix;
    }

    /**
  Retire a candidate that never crossed the ingress cutover. Keep its exact
  process in the existing worker owner map until the OS exit is observed.
  Its inherited release lease survives an uncertain parent-side cleanup.
  */
    private async stopStartingWorker(id: string, child: ChildProcess): Promise<void> {
        const forget = (): void => {
            if (this.workers.get(id) !== child) return;
            this.workers.delete(id);
            this.cleanupGenerationResources(id);
        };
        if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
            forget();
            return;
        }
        child.once("exit", forget);
        const budget = Math.min(this.shutdownTimeoutMs, ROUTER_WORKER_STARTUP_CLEANUP_TIMEOUT_MS);
        const termGraceMs = Math.floor(budget / 2);
        try {
            await this.stopStartingChild(child, { termGraceMs, killGraceMs: budget - termGraceMs });
        } catch {
            // The physical exit evidence below is authoritative, not a helper's
            // returned boolean, exception or requested signal.
        }
        if (child.exitCode === null && child.signalCode === null) {
            throw new WorkerStartupCleanupUnknownError("Worker startup cleanup is unverified; refusing another candidate until exit.");
        }
        child.off("exit", forget);
        forget();
    }

    private stopWorker(child: ChildProcess, timeoutMs = this.shutdownTimeoutMs): Promise<void> {
        const existing = this.stoppingWorkers.get(child);
        if (existing) return existing;
        if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
            return Promise.resolve();
        }

        const stopped = new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
                child.kill("SIGKILL");
            }, timeoutMs);
            timer.unref();
            child.once("exit", () => {
                clearTimeout(timer);
                resolve();
            });
            // Give the worker its normal graceful shutdown before escalation.
            child.kill("SIGTERM");
        });
        this.stoppingWorkers.set(child, stopped);
        return stopped;
    }

    private coordinatorCheckpoint(session: string): TurnInspection["coordinator"] {
        try {
            const journal = listCoordinatorJournals(this.xacpxJournalDirectory).find(({ coordinatorSession }) => coordinatorSession === session);
            return journal ? { workspace: journal.workspace, checkpointDigest: journal.checkpointDigest } : null;
        } catch {
            return null;
        }
    }

    private async retire(id: string): Promise<void> {
        await this.ingress.waitForRetirement(id);
        const worker = this.workers.get(id);
        if (worker) await this.stopWorker(worker);
        this.workers.delete(id);
        this.cleanupGenerationResources(id);
        this.pruneReleasedGenerations();
        this.persistGenerationsState();
    }

    private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        if (!this.authorized(request)) {
            this.json(response, 401, { error: "unauthorized" });
            return;
        }
        if (!this.acceptingControlRequests) {
            this.json(response, 503, { error: "ingress_unavailable" });
            return;
        }
        const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
        if (pathname === "/v1/xacpx/recovery" && request.method === "POST") {
            await this.handleXacpxOperatorRecovery(request, response);
            return;
        }
        if (pathname === TURN_RECOVERY_PATH && request.method === "POST") {
            await this.handleTurnRecovery(request, response);
            return;
        }
        if (pathname === STATUS_PATH && request.method === "GET") {
            this.json(response, 200, this.getStatus());
            return;
        }
        if (pathname === INGRESS_MAINTENANCE_PATH && request.method === "GET") {
            this.json(response, 200, this.maintenance.getStatus());
            return;
        }
        const maintenanceAction = MAINTENANCE_ACTION_PATH_PATTERN.exec(pathname)?.[1];
        if (maintenanceAction && request.method === "POST") {
            await this.handleMaintenance(maintenanceAction, request, response);
            return;
        }
        const retirement = GENERATION_RETIREMENT_PATH_PATTERN.exec(pathname);
        if (retirement && request.method === "GET") {
            this.handleRetirementStatus(retirement, response);
            return;
        }
        if (request.method === "POST" && (pathname === GENERATIONS_PATH || pathname === ROLLBACK_PATH)) {
            await this.handleActivation(pathname === ROLLBACK_PATH, request, response);
            return;
        }
        if (pathname === ROTATE_SECRET_PATH && request.method === "POST") {
            this.handleSecretRotation(request, response);
            return;
        }
        this.json(response, 404, { error: "not_found" });
    }

    private handleSecretRotation(request: IncomingMessage, response: ServerResponse): void {
        const length = request.headers["content-length"];
        if ((length && length !== "0") || request.headers["transfer-encoding"]) {
            this.json(response, 400, { error: "unexpected_request_body" });
            return;
        }
        // Authorization and the atomic write run in the same event-loop turn.
        replaceControlTokenFile(this.controlTokenFile);
        this.json(response, 200, { rotated: true });
    }

    private async handleMaintenance(action: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
        const input = maintenanceRequestSchema.safeParse(await this.readBodyOrNull(request, response));
        if (!input.success) {
            this.json(response, 400, { error: "invalid_maintenance_request" });
            return;
        }
        try {
            let status: IngressMaintenanceStatus;
            if (action === "prepare") status = this.maintenance.prepare(input.data, input.data.leaseMs);
            else if (action === "commit") status = await this.maintenance.commit(input.data, input.data.leaseMs);
            else status = await this.maintenance.release(input.data);
            this.json(response, 200, status);
        } catch (error) {
            if (!(error instanceof MaintenanceRefusedError)) throw error;
            this.json(response, 409, { error: error.code });
        }
    }

    private async handleTurnRecovery(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const input = turnRecoveryRequestSchema.safeParse(await this.readBodyOrNull(request, response));
        if (!input.success) {
            this.json(response, 400, { error: "invalid_turn_recovery_request" });
            return;
        }
        if (!this.sharedStateServer) {
            this.json(response, 409, { error: "recovery_refused", message: "This ingress owns no turn reservations." });
            return;
        }
        try {
            this.json(response, 200, this.sharedStateServer.recoverTurn(input.data));
        } catch (error) {
            this.json(response, 409, { error: "recovery_refused", message: errorMessage(error) });
        }
    }

    private async handleXacpxOperatorRecovery(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const input = operatorRecoveryRequestSchema.safeParse(await this.readBodyOrNull(request, response));
        if (!input.success) {
            this.json(response, 400, { error: "invalid_xacpx_recovery_request" });
            return;
        }
        if (this.maintenance.isHolding()) {
            this.json(response, 409, { error: "maintenance_in_progress", message: new MaintenanceHoldError().message });
            return;
        }
        const admission = this.ingress.admitXacpxOwnerControl(input.data.coordinatorSession);
        if (!admission) {
            this.json(response, 409, {
                error: "no_live_owner",
                message: "No live coordinator owner; use the offline recovery command."
            });
            return;
        }
        try {
            const worker = this.workers.get(admission.generationId);
            if (!worker?.connected) throw new Error("Coordinator worker is no longer connected.");
            const reply = await this.requestXacpxOwnerRecovery(worker, input.data, admission.signal);
            this.json(response, reply.ok ? 200 : 409, reply.ok ? reply.result : { error: "recovery_refused", message: reply.message });
        } catch (error) {
            this.json(response, 503, {
                error: "recovery_outcome_unknown",
                message: error instanceof Error ? error.message : "Owner recovery outcome unknown; inspect again before retrying."
            });
        } finally {
            admission.finish();
        }
    }

    private requestXacpxOwnerRecovery(
        worker: ChildProcess,
        request: XacpxOperatorRecoveryRequest,
        signal: AbortSignal
    ): Promise<{ ok: boolean; result?: unknown; message?: string }> {
        const id = randomUUID();
        return new Promise((resolve, reject) => {
            const cleanup = () => {
                clearTimeout(timer);
                worker.off("message", onMessage);
                worker.off("disconnect", onDisconnect);
                worker.off("exit", onDisconnect);
                signal.removeEventListener("abort", onDisconnect);
            };
            const onDisconnect = () => {
                cleanup();
                reject(new Error("Coordinator owner disconnected; inspect again before retrying."));
            };
            const onMessage = (message: unknown) => {
                if (
                    !isRecord(message) ||
                    message.type !== "autodev-xacpx-operator-recovery-result" ||
                    message.id !== id ||
                    typeof message.ok !== "boolean"
                )
                    return;
                cleanup();
                resolve({
                    ok: message.ok,
                    result: message.result,
                    ...(typeof message.message === "string" && {
                        message: message.message
                    })
                });
            };
            const timer = setTimeout(onDisconnect, 5000);
            worker.on("message", onMessage);
            worker.once("disconnect", onDisconnect);
            worker.once("exit", onDisconnect);
            signal.addEventListener("abort", onDisconnect, { once: true });
            if (signal.aborted || !worker.connected) {
                onDisconnect();
                return;
            }
            // Only the authenticated control ingress can send this message on
            // the private parent-child channel; no gateway RPC exposes it.
            try {
                worker.send({ type: "autodev-xacpx-operator-recovery", id, request }, (error) => {
                    if (error) onDisconnect();
                });
            } catch {
                onDisconnect();
            }
        });
    }

    private async handleActivation(isRollback: boolean, request: IncomingMessage, response: ServerResponse): Promise<void> {
        let input: unknown;
        try {
            input = await this.readBody(request, response);
        } catch {
            input = null;
        }
        const { id, entry } = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
        if (typeof id !== "string" || (!isRollback && typeof entry !== "string")) {
            this.json(response, 400, { error: "invalid_generation" });
            return;
        }
        try {
            const activated = isRollback ? await this.rollback(id) : await this.activate(id, entry as string);
            this.json(response, 200, activated);
        } catch (error) {
            if (error instanceof NoRollbackTargetError) {
                this.json(response, 409, { error: "no_rollback_target" });
                return;
            }
            if (error instanceof MaintenanceHoldError) {
                this.json(response, 409, { error: "maintenance_in_progress", message: error.message });
                return;
            }
            this.json(response, 422, {
                error: "activation_failed",
                message: error instanceof Error ? error.message : "Unknown activation error"
            });
        }
    }

    async listen(): Promise<void> {
        // The private control socket owns the supervisor's lifecycle and is
        // acquired before starting either shared-state listener.
        await this.assertPrivateSocketDirectory();
        this.closeControlSocket = await listenOnOwnedIpcEndpoint(this.controlServer, this.controlSocket);
        try {
            if (!readControlTokenFile(this.controlTokenFile)) {
                throw new Error("The installer-provisioned Router control secret is missing or invalid; run the AutoDev installer");
            }
            if (this.ingressReleaseName) {
                this.ingressLease = tryAcquireDirectoryLease(path.join(this.releasesDirectory, this.ingressReleaseName), "shared");
                if (this.ingressLease === null) {
                    throw new Error("Unable to hold the installed ingress release");
                }
            }
            this.ingress.openSessionHistory(path.join(this.releasesDirectory, "run", "router-session-affinity"));
            await this.sharedStateServer?.listen();
            await this.xacpxSocketRouter?.listen();
            await this.restoreSelection();
            if (this.ingressReleaseName) this.persistGenerationsState({ required: true });
        } catch (error) {
            try {
                await this.close();
            } catch {
                // Preserve the startup failure.
            }
            throw error;
        }
    }

    async startInitialWorker(initial: { id: string; entry: string } | null): Promise<void> {
        await this.serialized(async () => {
            if (this.ingress.getStatus().activeGenerationId) return;
            const selected = this.selected;
            if (!selected) {
                if (initial) await this.activateNow(initial.id, initial.entry);
                return;
            }
            if (this.lifetime.signal.aborted) return;
            // Cockatiel counts retries after the initial attempt; integrity errors
            // abort immediately without retries or background recovery scheduling.
            let attempt = 0;
            let isNonRetryableFailure = false;
            const resumePolicy = retry(
                handleWhen((error) => !isNonRetryableActivationError(error)),
                {
                    maxAttempts: Math.max(0, INITIAL_RESUME_ATTEMPTS - 1),
                    backoff: new ConstantBackoff(0)
                }
            );
            try {
                await resumePolicy.execute(async () => {
                    attempt += 1;
                    const id = selected.releaseName.slice(1) + ".resume-" + randomBytes(6).toString("hex");
                    try {
                        await this.activateNow(id, this.selectionEntry(selected), {
                            expectedReleaseName: selected.releaseName
                        });
                    } catch (error) {
                        this.recordActivationFailure(selected.id, selected.releaseName, error);
                        writeErrorLine(
                            `Router could not resume generation ${selected.id} (attempt ${attempt}/${INITIAL_RESUME_ATTEMPTS}): ${String(error)}`
                        );
                        if (isNonRetryableActivationError(error)) {
                            // A corrupted or mismatched release must fail closed until an operator
                            // explicitly rolls back or activates a verified release.
                            isNonRetryableFailure = true;
                        }
                        throw error;
                    }
                }, this.lifetime.signal);
            } catch (error) {
                // An intentional ingress upgrade can supersede a verified
                // legacy worker, but only with its own exact publication.
                // Integrity errors and unknown/transient startup errors never
                // authorize this automatic change in selected release.
                if (
                    initial &&
                    this.ingressReleaseName !== null &&
                    error instanceof RuntimeQuotaAuthorityError &&
                    error.isLegacy &&
                    !this.lifetime.signal.aborted
                ) {
                    try {
                        await this.activateNow(initial.id, initial.entry, { expectedReleaseName: this.ingressReleaseName });
                    } catch (migrationError) {
                        this.recordActivationFailure(initial.id, this.ingressReleaseName, migrationError);
                        writeErrorLine("Router could not activate its ingress-owned quota release: " + errorMessage(migrationError));
                    }
                } else if (!isNonRetryableFailure && !this.lifetime.signal.aborted) {
                    this.scheduleRecovery(selected.id);
                }
            }
        });
        if (!this.lifetime.signal.aborted && this.closeControlSocket !== null) {
            this.acceptingControlRequests = true;
        }
    }

    /**
    State what stopping now means, before any listener closes. Only a proof
    that is still held makes this a completed drain; every other stop cuts
    off whatever is owned and leaves its outcome unknown.
    */
    reportStop(): void {
        if (this.maintenance.isCommitted()) {
            writeErrorLine("Router ingress stopping after verified planned maintenance; no owned work remained.");
            return;
        }
        this.ingress.reportInterruption();
        const { generations } = this.ingress.getStatus();
        const requests = generations.reduce((total, generation) => total + generation.inFlight, 0);
        const executions = generations.reduce((total, generation) => total + generation.activeExecutions, 0);
        const scope =
            requests + executions === 0
                ? "no owned work was observed, but none was proved settled"
                : `${requests} HTTP or orchestration requests and ${executions} reported delegated executions are cut off with unknown outcomes`;
        writeErrorLine(`Router ingress stopping without a maintenance commit: ${scope}.`);
    }

    /**
  Explicit process teardown for tests and ingress shutdown. This is not
  called during generation cutover: retiring workers retain their admitted
  HTTP/SSE and XACPX requests until completion or the ingress drain deadline.
  */
    async close(): Promise<void> {
        const closeControlSocket = this.closeControlSocket;
        if (!closeControlSocket) return;
        this.closeControlSocket = null;
        this.acceptingControlRequests = false;
        this.maintenance.stop();
        this.stopHealthMonitor();
        this.clearRecoveryState();
        this.lifetime.abort();
        const workersClosed = await Promise.allSettled([
            this.serialized(async () => {
                const knownGenerations = new Set(this.ingress.getStatus().generations.map((generation) => generation.id));
                await Promise.all(
                    Array.from(this.workers, ([id, child]) =>
                        knownGenerations.has(id) ? this.stopWorker(child) : this.stopStartingWorker(id, child)
                    )
                );
                this.workers.clear();
                for (const generation of this.workerXacpxSockets.keys()) {
                    this.cleanupGenerationResources(generation);
                }
                for (const release of this.releases.values()) closeSync(release.lease);
                this.releases.clear();
            })
        ]);
        const workersSocketsClosed = await Promise.allSettled([
            this.xacpxSocketRouter?.close(),
            this.sharedStateServer?.close(),
            Promise.try(() => this.ingress.closeSessionHistory())
        ]);
        // Release the primary lock only after all subordinate owners finish.
        const controlClosed = await Promise.allSettled([closeControlSocket()]);
        if (this.ingressLease !== null) {
            closeSync(this.ingressLease);
            this.ingressLease = null;
        }
        const failures = [...workersClosed, ...workersSocketsClosed, ...controlClosed].filter((result) => result.status === "rejected");
        if (failures.length > 0) {
            throw new AggregateError(
                failures.map((failure) => failure.reason),
                "Could not close Router ingress"
            );
        }
    }

    /**
  Spawn + readiness check + atomic cutover; old streams retain their worker.
  */
    activate(id: string, entry: string): Promise<ActivationResult> {
        // A valid explicit operator request must not wait behind the extended
        // unattended deadline. The existing serial owner waits only for the
        // cancelled candidate's bounded cleanup before starting this request.
        this.backgroundRecovery?.abort();
        return this.serialized(async () => {
            const active = this.releases.get(id);
            if (active && this.ingress.getStatus().activeGenerationId === id) {
                const requested = await resolveRuntimeWorkerRelease(this.releasesDirectory, entry);
                if (requested.entry === active.entry) {
                    await verifyRuntimeWorkerRelease(requested);
                    if (this.ingress.getStatus().activeGenerationId === id) {
                        // An operator explicitly verified the selected release again.
                        // Permit recovery of these bytes if the existing worker later exits.
                        if (this.blockedRecoveryRelease === active.name) this.clearRecoveryState();
                        return { activeGenerationId: id, retiringGenerationId: null };
                    }
                }
            }
            this.crashStreak = 0;
            this.consecutiveListenerDeadlines = 0;
            return this.activateNow(id, entry);
        });
    }

    /**
  Reactivate the retained prior release under a new generation ID, through
  the same verification and readiness gate as a forward activation.
  */
    rollback(id: string): Promise<ActivationResult> {
        this.backgroundRecovery?.abort();
        return this.serialized(async () => {
            const source = this.rollbackGenerationId;
            const release = source === null ? undefined : this.releases.get(source);
            if (source === null || release === undefined) throw new NoRollbackTargetError("No retained generation to roll back to");
            this.crashStreak = 0;
            this.consecutiveListenerDeadlines = 0;
            const result = await this.activateNow(id, release.entry, {
                expectedReleaseName: release.name,
                isRollback: true
            });
            this.ingress.report({
                phase: "generation_rolled_back",
                generationId: id,
                sourceGenerationId: source
            });
            return result;
        });
    }

    getStatus(): ReturnType<RouterIngress["getStatus"]> & {
        activeReleaseName: string | null;
        rollbackGenerationId: string | null;
        ingressContractVersion: number;
        ingressReleaseName: string | null;
        xacpxSocketPath: string | null;
        sharedStateSocketPath: string | null;
        sharedStateContractVersion: number | null;
        sharedStateCapabilities: readonly string[] | null;
        recovery: RouterIngressRecoveryStatus;
        hostPressure?: HostPressureReading | null;
    } {
        const status = this.ingress.getStatus();
        return {
            ...status,
            ingressContractVersion: ROUTER_INGRESS_CONTRACT_VERSION,
            ingressReleaseName: this.ingressReleaseName,
            xacpxSocketPath: this.xacpxSocketRouter?.socketPath ?? null,
            sharedStateSocketPath: this.sharedStateServer?.socketPath ?? null,
            sharedStateContractVersion: this.sharedStateServer ? SHARED_ROUTER_STATE_CONTRACT_VERSION : null,
            sharedStateCapabilities: this.sharedStateServer ? [...SHARED_ROUTER_STATE_RPC_ACTIONS] : null,
            activeReleaseName: status.activeGenerationId ? (this.releases.get(status.activeGenerationId)?.name ?? null) : null,
            rollbackGenerationId: this.rollbackGenerationId,
            ...(this.readHostPressure && { hostPressure: this.readHostPressure() }),
            recovery: {
                recovering: status.activeGenerationId === null && (this.recoveryTimer !== null || this.backgroundRecovery !== null),
                attempts: this.recoveryAttempts,
                nextRetryAt: this.nextRecoveryAt,
                lastFailure: this.lastActivationFailure
            }
        };
    }
}
