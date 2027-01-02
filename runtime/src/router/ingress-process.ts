/**
The long-lived ingress process: the public listener, the supervisor that owns
the worker releases, and the Control API listener the supervisor front.

The launchd entrypoint (`ingress-main.ts`) is a script that starts this
process; the process itself owns the lifecycle so tests can start and stop it
in-process.
*/
import { createServer, type Server } from "node:http";

import { resolveDurationMs, resolveServiceHost, resolveServicePort, serviceEndpointUrl } from "@simulatorlife/autodev-core";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import type { HostPressureObservationOwner } from "../shared/host-pressure/host-pressure-monitor.ts";
import { ROUTER_WORKER_SHUTDOWN_TIMEOUT_MS } from "../shared/router-ingress-client.ts";
import { resolveXacpxOrchestrationSocketPath } from "../shared/xacpx-socket-path.ts";
import { configuredControlApiListener } from "./control-plane-config.ts";
import { DEFAULT_EXECUTION_DRAIN_CEILING_MS, DEFAULT_RETIREMENT_DRAIN_TIMEOUT_MS, RouterIngress } from "./ingress.ts";
import { RouterIngressSupervisor } from "./ingress-control.ts";
import type { ManagedTransportReadiness } from "./managed-transport-readiness.ts";
import type { QuotaReader } from "./quota-periodic-read.ts";
import { recordRouterIngressEvent } from "./telemetry.ts";

export interface RouterIngressProcessHandle {
    ingress: RouterIngress;
    supervisor: RouterIngressSupervisor;
    controlApiServer: Server | null;
    close(): Promise<void>;
}

async function closeListeningServer(server: Server | null): Promise<void> {
    if (!server?.listening) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
        server.close(() => resolve());
    });
}

export async function startRouterIngressProcess(
    environment: NodeJS.ProcessEnv = process.env,
    managedTransportReadiness?: ManagedTransportReadiness,
    hostPressure?: HostPressureObservationOwner,
    stop?: AbortSignal,
    quotaReader?: QuotaReader
): Promise<RouterIngressProcessHandle> {
    const controlSocket = environment.AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET;
    const releasesDirectory = environment.AUTODEV_ROUTER_RELEASES_DIRECTORY;
    if (!controlSocket || !releasesDirectory) {
        throw new Error("Ingress requires CONTROL_SOCKET and RELEASES_DIRECTORY");
    }
    const port = resolveServicePort(environment.CODEX_MODEL_ROUTER_PORT, {
        kind: "listener",
        name: "CODEX_MODEL_ROUTER_PORT",
        fallback: 4100,
        allowEphemeral: true
    });
    const host = resolveServiceHost(environment.CODEX_MODEL_ROUTER_HOST, "127.0.0.1", "CODEX_MODEL_ROUTER_HOST");
    // Every configuration error is raised before anything listens, so a bad
    // setting cannot leave the supervisor's control socket open behind it.
    const controlListener = configuredControlApiListener(port, environment);
    const drainTimeout = environment.AUTODEV_ROUTER_INGRESS_DRAIN_MS;
    const executionDrainCeiling = environment.AUTODEV_ROUTER_INGRESS_EXECUTION_DRAIN_MS;
    const workerShutdownTimeout = environment.AUTODEV_ROUTER_INGRESS_WORKER_SHUTDOWN_MS;
    const configuredXacpx = environment.AUTODEV_XACPX_ORCHESTRATION_SOCKET?.trim();
    const xacpxSocketPath = configuredXacpx === "none" ? null : resolveXacpxOrchestrationSocketPath(undefined, environment);
    const ingress = new RouterIngress({
        onEvent: recordRouterIngressEvent,
        ...(drainTimeout !== undefined && {
            retirementDrainTimeoutMs: resolveDurationMs(drainTimeout, {
                name: "AUTODEV_ROUTER_INGRESS_DRAIN_MS",
                fallback: DEFAULT_RETIREMENT_DRAIN_TIMEOUT_MS,
                minimum: 1,
                maximum: 2_147_483_647
            })
        }),
        ...(executionDrainCeiling !== undefined && {
            executionDrainCeilingMs: resolveDurationMs(executionDrainCeiling, {
                name: "AUTODEV_ROUTER_INGRESS_EXECUTION_DRAIN_MS",
                fallback: DEFAULT_EXECUTION_DRAIN_CEILING_MS,
                minimum: 1,
                maximum: 2_147_483_647
            })
        })
    });
    const supervisor = new RouterIngressSupervisor({
        ingress,
        controlSocket,
        releasesDirectory,
        xacpxSocketPath,
        ...(quotaReader && { quotaReader }),
        ...(managedTransportReadiness && { managedTransportReadiness }),
        ...(hostPressure && { readHostPressure: () => hostPressure.read() }),
        ...(workerShutdownTimeout !== undefined && {
            workerShutdownTimeoutMs: resolveDurationMs(workerShutdownTimeout, {
                name: "AUTODEV_ROUTER_INGRESS_WORKER_SHUTDOWN_MS",
                fallback: ROUTER_WORKER_SHUTDOWN_TIMEOUT_MS,
                minimum: 1,
                maximum: 2_147_483_647
            })
        })
    });
    await supervisor.listen();

    let controlApiServer: Server | null = null;
    try {
        await ingress.listen(port, host);
        if (controlListener) {
            const boundControlApiServer = createServer((request, response) => ingress.forwardControlRequest(request, response));
            boundControlApiServer.keepAliveTimeout = 65_000;
            boundControlApiServer.headersTimeout = 66_000;
            await new Promise<void>((resolve, reject) => {
                boundControlApiServer.once("error", reject);
                boundControlApiServer.listen(controlListener.port, controlListener.host, () => {
                    boundControlApiServer.off("error", reject);
                    resolve();
                });
            });
            controlApiServer = boundControlApiServer;
            writeErrorLine(`AutoDev Control API ingress listening at ${serviceEndpointUrl(controlListener.host, controlListener.port, "/")}`);
        }
    } catch (error) {
        await closeListeningServer(controlApiServer);
        await closeListeningServer(ingress.server);
        try {
            await supervisor.close();
        } catch {
            // Preserve the original startup failure; cleanup is best effort.
        }
        throw error;
    }

    let closing: Promise<void> | null = null;
    const closeOnce = async (): Promise<void> => {
        supervisor.reportStop();
        const observationStopped = hostPressure?.stop();
        try {
            await closeListeningServer(controlApiServer);
            await closeListeningServer(ingress.server);
            await supervisor.close();
        } finally {
            await observationStopped;
        }
    };
    const close = (): Promise<void> => {
        closing ??= closeOnce();
        return closing;
    };
    // Closing is what cancels a first worker that is still starting. Whoever
    // holds the handle, or the failed startup, awaits this same close.
    const closeEarly = () => {
        void Promise.allSettled([close()]);
    };

    const initialGenerationId = environment.AUTODEV_ROUTER_INITIAL_GENERATION_ID?.trim();
    const initialWorkerEntry = environment.AUTODEV_ROUTER_INITIAL_WORKER_ENTRY?.trim();
    try {
        // Observe the host even while the first worker starts, without waiting
        // on a sample or making observation a condition of ingress readiness.
        hostPressure?.start();
        stop?.addEventListener("abort", closeEarly, { once: true });
        if (stop?.aborted) closeEarly();
        await supervisor.startInitialWorker(
            initialGenerationId && initialWorkerEntry ? { id: initialGenerationId, entry: initialWorkerEntry } : null
        );
    } catch (error) {
        try {
            await close();
        } catch {
            // Preserve the startup error if cleanup also fails.
        }
        throw error;
    } finally {
        stop?.removeEventListener("abort", closeEarly);
    }

    return { ingress, supervisor, controlApiServer, close };
}
