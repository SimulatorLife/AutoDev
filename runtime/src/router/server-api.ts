/**
The router worker: the public HTTP listener, the Control API listener, the
provider probes, and the XACPX orchestration IPC a worker generation owns.

The launchd entrypoint (server.ts) is a script that starts this worker; the
worker itself owns the lifecycle so a caller can start it in-process.
*/

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";

import { isRecord, type QuotaAxiReport } from "@simulatorlife/autodev-core";
import { getDefaultRouterLifecycle } from "@simulatorlife/autodev-runtime/router/lifecycle";
import { didLoadRouterState, persistRouterStateNow, scheduleRouterStatePersist } from "@simulatorlife/autodev-runtime/router/persistence";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { runCommand } from "@simulatorlife/autodev-runtime/shared/subprocess";

import { readControlApiModelCatalog } from "../control-api/model-catalog.ts";
import { readControlApiProviderCatalogSnapshot } from "../control-api/provider-catalog.ts";
import { createProviderRoutingRpcHandler } from "../control-api/provider-routing-mutations.ts";
import { didHandleControlApiRequest, getControlApiAvailability, warmupDefaultPlaytestingRepository } from "../control-api/request-handler.ts";
import { claudeQuotaAxiEnvironment } from "../providers/claude-credential.ts";
import { createProviderCliVersionService } from "../providers/cli-versions.ts";
import { createProviderModelDiscoveryService } from "../providers/model-discovery.ts";
import { didSettleWithin } from "../shared/bounded-wait.ts";
import { findAgyBinary, findClaudeBinary } from "../shared/executables.ts";
import { resolveRuntimePackageManifest } from "../shared/runtime-source-root.ts";
import { operatorRecoveryRequestSchema } from "../shared/xacpx-recovery-contract.ts";
import { resolveXacpxPublicSocketPath } from "../shared/xacpx-socket-path.ts";
import { SHARED_XACPX_SESSION_MANAGER } from "../xacpx/http.ts";
import { startXacpxOrchestrationIpcServer, type XacpxOrchestrationIpcHandle } from "../xacpx/orchestration-ipc.ts";
import { installControlApiSources, removeControlApiSources } from "./control-api-sources.ts";
import { configuredControlApiListener, isControlApiPath } from "./control-plane-config.ts";
import { handle, HOST, initializeWorkerSharedState, PORT, recordProviderSignIn } from "./http.ts";
import { WORKER_EXECUTIONS_MESSAGE } from "./ingress.ts";
import { closePlaytesting } from "./playtesting-shutdown.ts";
import { isClientDisconnectError, ROUTER_INSTANCE_ID, transportErrorInfo } from "./proxy.ts";
import { QUOTA_POLL, quotaAxiArguments } from "./quota-poll.ts";
import { ROUTING_POLICY } from "./routing-state.ts";
import type { SharedRouterStateClient } from "./shared-state-ipc.ts";

const IS_WORKER_ENTRY = isEntryPoint(new URL("server.ts", import.meta.url));
const updateProviderRouting = createProviderRoutingRpcHandler((role) => SHARED_XACPX_SESSION_MANAGER.providerInventory(role));

async function closeRetiredXacpxIpcHandle(ipcHandle: XacpxOrchestrationIpcHandle): Promise<void> {
    try {
        await ipcHandle.close();
    } catch {
        // The handle is already gone; there is nothing left to release.
    }
}

/**
How long the router waits for a cancelled quota read to settle before it
stops waiting and exits anyway.
*/
const QUOTA_READ_SETTLE_MS = 2000;

/**
The fatal error path runs once: a second fatal error must not start a second
exit, and the exit persists the router state before it leaves.
*/
function createFatalErrorHandler(exit: (code: number) => void): (phase: string, reason: unknown) => void {
    let pendingExit: Promise<void> | null = null;
    return (phase: string, reason: unknown): void => {
        if (pendingExit) return;
        const info = transportErrorInfo(reason);
        if (phase === "uncaught_exception" && isClientDisconnectError(reason)) {
            writeErrorLine(
                JSON.stringify({
                    schema: "autodev-router-event-v1",
                    timestamp: new Date().toISOString(),
                    routerInstanceId: ROUTER_INSTANCE_ID,
                    requestId: null,
                    phase: "client_disconnect_ignored",
                    errorName: info.name,
                    errorCode: info.code,
                    syscall: info.syscall
                })
            );
            return;
        }
        writeErrorLine(
            JSON.stringify({
                schema: "autodev-router-event-v1",
                timestamp: new Date().toISOString(),
                routerInstanceId: ROUTER_INSTANCE_ID,
                requestId: null,
                phase,
                errorName: info.name,
                errorCode: info.code,
                syscall: info.syscall
            })
        );
        pendingExit = (async () => {
            try {
                await persistRouterStateNow();
            } catch {
                // The process is exiting either way; a failed persist cannot change that.
            }
            exit(1);
        })();
    };
}

/**
The exit an in-process worker takes: the code becomes the process exit code
and the process leaves once its remaining handles are released.
*/
function setExitCode(code: number): void {
    process.exitCode = code;
}

export function createControlApiServer(): Server {
    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
        let pathname: string;
        try {
            pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        } catch {
            response.writeHead(400, { "cache-control": "no-store" });
            response.end();
            return;
        }
        if (!isControlApiPath(pathname)) {
            response.writeHead(404, { "cache-control": "no-store" });
            response.end();
            return;
        }
        void (async () => {
            try {
                const handled = await didHandleControlApiRequest(request, response, pathname);
                if (handled) return;
                response.writeHead(404, { "cache-control": "no-store" });
                response.end();
            } catch {
                if (response.headersSent) {
                    response.destroy();
                    return;
                }
                response.writeHead(500, { "cache-control": "no-store" });
                response.end();
            }
        })();
    });
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
    return server;
}

export interface RouterWorkerOptions {
    readonly port?: number;
    readonly host?: string;
    /**
    The worker's exit path. The script that starts the worker owns the process
    exit; a caller that starts the worker in-process owns its own lifetime.
    */
    readonly exit?: (code: number) => void;
}

export function startRouterServer(options: RouterWorkerOptions = {}): Server {
    const port = options.port ?? PORT;
    const host = options.host ?? HOST;
    const requestExit = options.exit ?? setExitCode;
    const handleFatalProcessError = createFatalErrorHandler(requestExit);
    const isManagedWorker = Boolean(process.env.AUTODEV_ROUTER_WORKER_GENERATION);
    if (!isManagedWorker || !process.env.AUTODEV_ROUTER_SHARED_STATE_SOCKET?.trim()) {
        didLoadRouterState();
    }
    const server = createServer((request, response) => {
        void handle(request, response);
    });
    let quotaPollInterval: ReturnType<typeof setInterval> | null = null;
    let backgroundWarmupTimer: ReturnType<typeof setTimeout> | null = null;
    let quotaAxiRefresh: Promise<void> | null = null;
    // A quota-axi read still running when the router stops is killed with it,
    // not orphaned to finish a read nobody will publish and write its cache.
    const quotaAxiAbort = new AbortController();
    let controlServer: Server | null = null;
    let xacpxIpcServer: XacpxOrchestrationIpcHandle | null = null;
    let sharedStateClient: SharedRouterStateClient | null = null;
    let isCleanedUp = false;
    let playtestingShutdown: Promise<void> | null = null;
    let xacpxIpcShutdown: Promise<void> | null = null;
    let xacpxShutdown: Promise<void> | null = null;
    let processShutdown: Promise<void> | null = null;
    const modelDiscovery = IS_WORKER_ENTRY
        ? createProviderModelDiscoveryService({
              onSnapshotChanged: scheduleRouterStatePersist,
              onSignIn: recordProviderSignIn
          })
        : null;
    // The CLI versions are read in the background for the same reason the model
    // listings are: reading a version starts a process, and a Control API
    // request must not wait on six CLIs to answer a question about six numbers.
    const cliVersions = IS_WORKER_ENTRY
        ? createProviderCliVersionService({
              providerIds: () => ROUTING_POLICY.providerIds()
          })
        : null;
    const runtimePackageRoot = path.dirname(resolveRuntimePackageManifest(import.meta.dirname));
    const runtimeBinDirectory = path.join(runtimePackageRoot, "node_modules", ".bin");
    const quotaAxiExecutable = path.join(runtimeBinDirectory, "quota-axi");
    const refreshQuotaAxi = (): Promise<void> => {
        if (quotaAxiRefresh) return quotaAxiRefresh;
        // quota-axi finds `agy` and `claude` on PATH; a launchd PATH names neither
        // install, so the Runtime adds the directories of the very files its
        // bridges run.
        const cliDirectories = [findAgyBinary(process.env), findClaudeBinary(process.env)]
            .filter((executable) => executable !== null)
            .map((executable) => path.dirname(executable));
        const refresh = new Promise<void>((resolve, reject) => {
            // A provider whose vendor named a retry moment, or whose last read is
            // younger than its read interval, is not asked on this tick; it keeps
            // its entry meanwhile. The poll owns the read: it captures the
            // credential each bound provider's evidence must be attributed to
            // before the read runs.
            // Snapshot the exact environment before binding the collector's
            // credential. Re-resolving the token after this capture could bind
            // the response to a different Keychain generation.
            const collectorEnvironment = claudeQuotaAxiEnvironment({
                ...process.env,
                PATH: [runtimeBinDirectory, path.dirname(process.execPath), ...cliDirectories, process.env.PATH].filter(Boolean).join(path.delimiter)
            });
            const read = QUOTA_POLL.beginRead(Date.now(), collectorEnvironment);
            if (read === null) {
                // Every provider is waiting. Reading anyway is the request the vendors
                // asked us not to make.
                resolve();
                return;
            }
            void (async () => {
                // quota-axi returns 1 when every provider failed, but still emits its
                // authoritative report. Preserve that report instead of interpreting
                // the exit status as a replacement availability model.
                const outcome = await runCommand(quotaAxiExecutable, quotaAxiArguments(read.plan), {
                    cwd: runtimePackageRoot,
                    env: collectorEnvironment,
                    signal: quotaAxiAbort.signal
                });
                // A read the shutdown aborted is not a read that failed. The process is
                // leaving, nobody would publish the report, and a failure line here
                // would blame the vendor for the Router's own retirement.
                if (outcome.status === null) {
                    if (quotaAxiAbort.signal.aborted) {
                        resolve();
                        return;
                    }
                    throw new Error("quota-axi could not be read.");
                }
                if (outcome.status !== 0 && outcome.status !== 1) throw new Error(`quota-axi exited with status ${outcome.status}.`);
                let report: QuotaAxiReport;
                try {
                    report = JSON.parse(outcome.stdout) as QuotaAxiReport;
                } catch {
                    // A parse error can quote unredacted audit output.
                    throw new Error("quota-axi produced invalid JSON.");
                }
                read.accept(report, Date.now());
                scheduleRouterStatePersist();
            })()
                .then(() => resolve())
                .catch((error: unknown) => {
                    // A read that failed leaves the poll without a report. Say so: the
                    // Console shows no quota, and only this line says why.
                    writeErrorLine(`AutoDev quota-axi read failed: ${errorMessage(error)}`);
                    reject(error);
                });
        });
        quotaAxiRefresh = (async () => {
            try {
                await refresh;
            } finally {
                quotaAxiRefresh = null;
            }
        })();
        return quotaAxiRefresh;
    };
    installControlApiSources({
        modelDiscovery: modelDiscovery ? () => modelDiscovery.snapshot() : null,
        modelDiscoveryRefresh: modelDiscovery ? (name) => modelDiscovery.refreshProvider(name) : null,
        cliVersions: cliVersions ? () => cliVersions.snapshot() : null,
        quotaReport: IS_WORKER_ENTRY ? () => QUOTA_POLL.report : null
    });
    const closePlaytestingSafely = (): Promise<void> => {
        if (playtestingShutdown !== null) return playtestingShutdown;
        playtestingShutdown = (async () => {
            try {
                await closePlaytesting();
            } catch {
                writeErrorLine("playtest-run-control: shutdown cancellation failed.");
            }
        })();
        return playtestingShutdown;
    };

    const closeXacpxIpcSafely = (): Promise<void> => {
        if (!xacpxIpcShutdown) {
            const ipc = xacpxIpcServer;
            xacpxIpcServer = null;
            xacpxIpcShutdown = (async () => {
                try {
                    await ipc?.close();
                } catch {
                    writeErrorLine("XACPX shutdown could not verify all coordinator cleanup.");
                }
            })();
        }
        return xacpxIpcShutdown;
    };

    const closeXacpxSafely = (): Promise<void> => {
        xacpxShutdown ??= (async () => {
            try {
                await closeXacpxIpcSafely();
                await SHARED_XACPX_SESSION_MANAGER.closeAllSessions();
            } catch {
                writeErrorLine("XACPX shutdown could not verify all executor cleanup.");
            }
        })();
        return xacpxShutdown;
    };

    /**
   *Wait for the quota read that is still running to settle.

   The read is cancelled on the way out, but a cancelled read is only settled
   once its process is gone. Waiting for it keeps the quota-axi process from
   outliving the router and still writing its cache into the home the router
   was reading.
   */
    const settleQuotaRead = async (): Promise<void> => {
        const inFlight = quotaAxiRefresh;
        if (!inFlight) return;
        await didSettleWithin(inFlight, QUOTA_READ_SETTLE_MS);
    };

    const sigtermHandler = (signal: string) => {
        if (processShutdown) return;
        processShutdown = (async () => {
            // Close XACPX admission and begin its cleanup at the same time as
            // HTTP draining. Do not spend the executor cleanup budget waiting
            // for unrelated HTTP requests to finish.
            await Promise.all([getDefaultRouterLifecycle().beginShutdown(signal, server, persistRouterStateNow), closeXacpxIpcSafely()]);
            cleanup();
            // The quota read was cancelled by the cleanup; wait for it to settle so
            // its process is gone before this process exits. The provider CLI probes
            // were cancelled the same way, and a CLI that is still installing itself
            // must not outlive the Runtime that asked it for a version.
            await Promise.all([settleQuotaRead(), cliVersions?.settled() ?? Promise.resolve()]);
            // Direct HTTP ACP sessions may be part of the HTTP drain. Close them
            // only after that drain and coordinator-owned cleanup have settled.
            await Promise.all([closePlaytestingSafely(), closeXacpxSafely()]);
            requestExit(0);
        })();
    };
    const onSigint = () => sigtermHandler("SIGINT");
    const onSigterm = () => sigtermHandler("SIGTERM");
    // The worker owns its journal lease and executor transports even if the
    // ingress dies. Loss of its private parent IPC triggers the same cleanup
    // path as graceful retirement, rather than leaving an orphan generation.
    const onParentDisconnect = () => sigtermHandler("parent_disconnect");
    const finishFatalProcessError = async (phase: string, reason: unknown): Promise<void> => {
        cleanup();
        await Promise.all([closePlaytestingSafely(), closeXacpxSafely()]);
        handleFatalProcessError(phase, reason);
    };
    const onUncaughtException = (error: Error): void => {
        // Client disconnects are intentionally ignored; keep the live server resources.
        if (isClientDisconnectError(error)) {
            handleFatalProcessError("uncaught_exception", error);
            return;
        }
        void finishFatalProcessError("uncaught_exception", error);
    };
    const onUnhandledRejection = (reason: unknown): void => {
        void finishFatalProcessError("unhandled_rejection", reason);
    };
    // This handler is reachable only from the ingress's private parent IPC,
    // not the public Router listener or the XACPX orchestration socket.
    const onOperatorRecovery = (message: unknown): void => {
        if (
            !isRecord(message) ||
            message.type !== "autodev-xacpx-operator-recovery" ||
            typeof message.id !== "string" ||
            !process.connected ||
            !process.send
        )
            return;
        const request = operatorRecoveryRequestSchema.safeParse(message.request);
        let reply: { ok: boolean; result?: unknown; message?: string };
        try {
            if (!xacpxIpcServer || processShutdown || !request.success) throw new Error("Coordinator recovery is unavailable in this worker.");
            reply = {
                ok: true,
                result: xacpxIpcServer.operatorRecovery(request.data)
            };
        } catch (error) {
            reply = {
                ok: false,
                message: error instanceof Error ? error.message : "Coordinator recovery refused."
            };
        }
        process.send(
            {
                type: "autodev-xacpx-operator-recovery-result",
                id: message.id,
                ...reply
            },
            () => {}
        );
    };

    const cleanup = () => {
        if (isCleanedUp) return;
        isCleanedUp = true;
        if (backgroundWarmupTimer !== null) {
            clearTimeout(backgroundWarmupTimer);
            backgroundWarmupTimer = null;
        }
        void closeXacpxSafely();
        if (sharedStateClient) {
            sharedStateClient.close();
            sharedStateClient = null;
        }
        if (quotaPollInterval !== null) {
            clearInterval(quotaPollInterval);
            quotaPollInterval = null;
        }
        quotaAxiAbort.abort();
        if (controlServer?.listening) controlServer.close();
        modelDiscovery?.stop();
        cliVersions?.stop();
        removeControlApiSources();
        void closePlaytestingSafely();
        process.off("message", onOperatorRecovery);
        process.off("uncaughtException", onUncaughtException);
        process.off("unhandledRejection", onUnhandledRejection);
        if (!processShutdown) {
            process.off("SIGINT", onSigint);
            process.off("SIGTERM", onSigterm);
            process.off("disconnect", onParentDisconnect);
        }
        server.off("close", cleanup);
    };

    server.once("close", cleanup);
    process.on("uncaughtException", onUncaughtException);
    process.on("unhandledRejection", onUnhandledRejection);
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    if (isManagedWorker) {
        process.on("disconnect", onParentDisconnect);
        process.on("message", onOperatorRecovery);
    }
    try {
        server.listen(port, host, () => {
            if (isCleanedUp) return;
            void (async () => {
                try {
                    const workerGenerationId = process.env.AUTODEV_ROUTER_WORKER_GENERATION?.trim();
                    const workerXacpxSocket = process.env.AUTODEV_WORKER_XACPX_SOCKET?.trim();
                    const reportWorkerStage = (stage: string) => {
                        if (!workerGenerationId || !process.connected || !process.send) return;
                        process.send(
                            {
                                type: "autodev-router-worker-stage",
                                generationId: workerGenerationId,
                                stage
                            },
                            () => {}
                        );
                    };
                    if (workerGenerationId) {
                        reportWorkerStage("shared_state");
                        sharedStateClient = await initializeWorkerSharedState();
                    }
                    const bound = server.address();
                    if (!bound || typeof bound === "string") {
                        throw new Error("Router server did not bind a TCP listener");
                    }

                    const configuredXacpxSocket = process.env.AUTODEV_XACPX_ORCHESTRATION_SOCKET?.trim();
                    let startedXacpxSocket: string | null = null;
                    if (workerXacpxSocket) {
                        reportWorkerStage("xacpx_ipc");
                        const ipcHandle = await startXacpxOrchestrationIpcServer({
                            socketPath: workerXacpxSocket,
                            manager: SHARED_XACPX_SESSION_MANAGER,
                            readProviderCatalogSnapshot: readControlApiProviderCatalogSnapshot,
                            readModelCatalog: readControlApiModelCatalog,
                            updateProviderRouting,
                            ...(workerGenerationId && {
                                onActiveOperationsChanged: (activeExecutions: number) => {
                                    if (!process.connected || !process.send) return;
                                    process.send(
                                        {
                                            type: WORKER_EXECUTIONS_MESSAGE,
                                            generationId: workerGenerationId,
                                            activeExecutions
                                        },
                                        () => {}
                                    );
                                }
                            })
                        });
                        if (isCleanedUp || processShutdown) {
                            await ipcHandle.close();
                            return;
                        }
                        xacpxIpcServer = ipcHandle;
                        startedXacpxSocket = ipcHandle.socketPath;
                        writeErrorLine(`AutoDev worker XACPX orchestration IPC listening at ${ipcHandle.socketPath}`);
                    } else if (configuredXacpxSocket !== "none" && (IS_WORKER_ENTRY || Boolean(configuredXacpxSocket))) {
                        const socketPath = resolveXacpxPublicSocketPath(undefined, process.env);
                        void (async () => {
                            try {
                                const ipcHandle = await startXacpxOrchestrationIpcServer({
                                    socketPath,
                                    manager: SHARED_XACPX_SESSION_MANAGER,
                                    readProviderCatalogSnapshot: readControlApiProviderCatalogSnapshot,
                                    readModelCatalog: readControlApiModelCatalog,
                                    updateProviderRouting
                                });
                                if (isCleanedUp || processShutdown) {
                                    await closeRetiredXacpxIpcHandle(ipcHandle);
                                    return;
                                }
                                xacpxIpcServer = ipcHandle;
                                writeErrorLine(`AutoDev XACPX orchestration IPC listening at ${ipcHandle.socketPath}`);
                            } catch {
                                writeErrorLine("AutoDev XACPX orchestration IPC startup failed.");
                            }
                        })();
                    }

                    const controlListener = configuredControlApiListener(port);
                    if (controlListener) {
                        controlServer = createControlApiServer();
                        controlServer.once("error", (error) => {
                            cleanup();
                            server.close();
                            handleFatalProcessError("control_api_listener_error", error);
                        });
                        controlServer.listen(controlListener.port, controlListener.host, () => {
                            writeErrorLine(`AutoDev Control API listening at http://${controlListener.host}:${controlListener.port}`);
                        });
                    }

                    if (workerGenerationId && process.connected && process.send) {
                        process.send({
                            type: "autodev-router-worker-listening",
                            generationId: workerGenerationId,
                            port: bound.port,
                            ...(startedXacpxSocket !== null && {
                                xacpxSocket: startedXacpxSocket,
                                xacpxJournalVersion: 2
                            })
                        });
                    }

                    if (getControlApiAvailability().enabled) {
                        try {
                            void warmupDefaultPlaytestingRepository().catch(() => {
                                writeErrorLine("Playtesting schema startup warmup failed.");
                            });
                        } catch {
                            writeErrorLine("Playtesting schema startup warmup failed.");
                        }
                    }
                    // Defer heavy external provider probes until after both HTTP listeners
                    // have bound and can service readiness probes.
                    backgroundWarmupTimer = setTimeout(() => {
                        backgroundWarmupTimer = null;
                        if (isCleanedUp) return;
                        cliVersions?.start();
                        modelDiscovery?.start();
                        if (!IS_WORKER_ENTRY) {
                            return;
                        }

                        void refreshQuotaAxi().catch(() => undefined);
                        quotaPollInterval = setInterval(() => {
                            void refreshQuotaAxi().catch(() => undefined);
                        }, 60_000);
                        quotaPollInterval.unref();
                    }, 50);
                    backgroundWarmupTimer.unref();
                    writeErrorLine(`Codex model router listening at http://${host}:${port}`);
                } catch (error) {
                    cleanup();
                    server.close();
                    handleFatalProcessError("router_startup_error", error);
                }
            })();
        });
    } catch (error) {
        cleanup();
        throw error;
    }
    if (isManagedWorker && !process.connected) onParentDisconnect();
    return server;
}
