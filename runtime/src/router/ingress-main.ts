#!/usr/bin/env node

/**
Stable launchd entrypoint. Install this file and its local ingress modules
in an immutable release; never run it from a mutable checkout in production.
Worker code is loaded only in independently spawned child processes.
*/
import { createServer, type Server } from "node:http";

import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import { resolveXacpxOrchestrationSocketPath } from "../shared/xacpx-socket-path.ts";
import { configuredControlApiListener } from "./control-plane-config.ts";
import { RouterIngress } from "./ingress.ts";
import { RouterIngressSupervisor } from "./ingress-control.ts";
import { recordRouterIngressEvent } from "./telemetry.ts";

export interface RouterIngressProcessHandle {
    ingress: RouterIngress;
    supervisor: RouterIngressSupervisor;
    controlApiServer: Server | null;
    close(): Promise<void>;
}

export async function startRouterIngressProcess(environment: NodeJS.ProcessEnv = process.env): Promise<RouterIngressProcessHandle> {
    const controlSocket = environment.AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET;
    const releasesDirectory = environment.AUTODEV_ROUTER_RELEASES_DIRECTORY;
    if (!controlSocket || !releasesDirectory) {
        throw new Error("Ingress requires CONTROL_SOCKET and RELEASES_DIRECTORY");
    }
    const port = Number(environment.CODEX_MODEL_ROUTER_PORT ?? "4100");
    const host = environment.CODEX_MODEL_ROUTER_HOST ?? "127.0.0.1";
    if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
        throw new Error("Invalid ingress public port");
    }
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
            retirementDrainTimeoutMs: Number(drainTimeout)
        }),
        ...(executionDrainCeiling !== undefined && {
            executionDrainCeilingMs: Number(executionDrainCeiling)
        })
    });
    const supervisor = new RouterIngressSupervisor({
        ingress,
        controlSocket,
        releasesDirectory,
        xacpxSocketPath,
        ...(workerShutdownTimeout !== undefined && {
            workerShutdownTimeoutMs: Number(workerShutdownTimeout)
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
            writeErrorLine(`AutoDev Control API ingress listening at http://${controlListener.host}:${controlListener.port}`);
        }
    } catch (error) {
        if (controlApiServer?.listening) {
            controlApiServer.closeAllConnections();
            await new Promise<void>((resolve) => controlApiServer!.close(() => resolve()));
        }
        if (ingress.server.listening) {
            ingress.server.closeAllConnections();
            await new Promise<void>((resolve) => ingress.server.close(() => resolve()));
        }
        try {
            await supervisor.close();
        } catch {
            // Preserve the original startup failure; cleanup is best effort.
        }
        throw error;
    }

    let isClosed = false;
    const close = async (): Promise<void> => {
        if (isClosed) return;
        isClosed = true;
        if (controlApiServer?.listening) {
            controlApiServer.closeAllConnections();
            await new Promise<void>((resolve) => controlApiServer!.close(() => resolve()));
        }
        if (ingress.server.listening) {
            ingress.server.closeAllConnections();
            await new Promise<void>((resolve) => ingress.server.close(() => resolve()));
        }
        await supervisor.close();
    };

    if (isEntryPoint(import.meta.url)) {
        const shutdown = () => {
            void close().finally(() => process.exit(0));
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
    }

    const initialGenerationId = environment.AUTODEV_ROUTER_INITIAL_GENERATION_ID?.trim();
    const initialWorkerEntry = environment.AUTODEV_ROUTER_INITIAL_WORKER_ENTRY?.trim();
    try {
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
    }

    return { ingress, supervisor, controlApiServer, close };
}

if (isEntryPoint(import.meta.url)) {
    void startRouterIngressProcess().catch((error: unknown) => {
        process.stderr.write("Ingress startup failed: " + errorMessage(error) + "\n");
        process.exitCode = 1;
    });
}
