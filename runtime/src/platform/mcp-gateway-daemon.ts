/**
MCP gateway daemon execution, child-process signal supervision, and
readiness waiting.
*/
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";

import { chatgptSupergatewayEnvironment } from "../config/render-chatgpt-supergateway.ts";
import {
    CHATGPT_MCP_POOL_PORT_ENV,
    CHATGPT_MCP_POOL_TOKEN_ENV,
    type ChatgptBackendPoolConfig,
    chatgptBackendPoolConfigSchema,
    type ChatgptBackendPoolHandle,
    startChatgptBackendPool
} from "../mcp/chatgpt-backend-pool.ts";
import { createOpenCliChatgptTabDriver } from "../mcp/chatgpt-browser-turns.ts";
import type { externalMcpBackend } from "../mcp/chatgpt-filesystem-sandbox.ts";
import { createChatgptSessionObserver } from "../mcp/chatgpt-session-observation.ts";
import { createGatewayAdmission } from "../mcp/gateway-admission.ts";
import { createGatewayBackendServices } from "../mcp/gateway-backend-services.ts";
import { publishedGatewayCallObservations } from "../mcp/gateway-observations.ts";
import { didWaitForProbe } from "../shared/bounded-wait.ts";
import { mcpGatewayDirectory } from "../shared/local-admission.ts";
import { NATIVE_SESSION_EVENTS_PATH } from "../shared/native-session-observation.ts";
import { privateRead } from "../shared/private-service-files.ts";
import { postRuntimeObservation } from "../shared/runtime-observation.ts";
import { MCP_SERVER_COMMANDS, MCP_SERVER_XACPX } from "../shared/tool-names.ts";
import type { XacpxDiscoveryProbe } from "../shared/xacpx-discovery.ts";
import { type CommandsServiceHostState, readCommandsServiceHostSecret, readCommandsServiceHostState } from "./commands-service-host.ts";
import { httpHealthProbe } from "./health-probe.ts";
import { gatewayReplacementStatusFile, serveGatewayReplacementDrain } from "./mcp-gateway-replacement.ts";
import {
    BACKEND_POOL_CONFIG_FILE,
    gatewayStateSchema,
    generationPath,
    isGatewayAuthValid,
    readMcpGatewayState,
    type ServicePaths,
    SUPERGATEWAY_CONFIG_FILE
} from "./mcp-gateway-service.ts";
import { sleep } from "./sleep.ts";
import { preflightManagedToolchain } from "./toolchain-preflight.ts";

const GATEWAY_RUNTIME_SOURCE = realpathSync(path.resolve(import.meta.dirname, ".."));

/**
Resolve the service connection required by the configured production Commands routes.
*/
export function gatewayCommandsServiceConnection(
    poolConfig: ChatgptBackendPoolConfig,
    state: CommandsServiceHostState | null,
    secret: string | null
): { readonly socketPath: string; readonly secret: string; readonly generation: string } | null {
    const requiresCommandsService = Object.values(poolConfig.servers).some((spec) => spec.kind !== "remote" && spec.server === MCP_SERVER_COMMANDS);
    if (!requiresCommandsService) return null;
    if (!state || !secret) throw new Error("AutoDev Runtime Commands service state or authentication key is missing");
    return { socketPath: state.socketPath, secret, generation: state.generation };
}

/**
Run the gateway: the backend pool in-process and Supergateway as a child,
until Supergateway exits or launchd stops the service.
*/
export async function runMcpGatewayDaemon(
    paths: ServicePaths,
    environment: NodeJS.ProcessEnv | undefined,
    dependencies: {
        spawnProcess?: typeof spawn;
        backend?: typeof externalMcpBackend;
        // The isolated XACPX coordinator the catalogue launches against; the
        // composition root injects it because the platform layer may not
        // depend on the XACPX layer.
        discoveryProbe?: XacpxDiscoveryProbe;
    } = {}
): Promise<number> {
    const daemonEnvironment = environment ?? process.env;
    const directory = mcpGatewayDirectory(paths.codexHome);
    const stagedRaw = privateRead(path.join(directory, "staged.json"));
    const state = stagedRaw ? gatewayStateSchema.parse(JSON.parse(stagedRaw)) : readMcpGatewayState(paths.codexHome);
    if (!state) {
        process.stderr.write("AutoDev MCP gateway is not configured\n");
        return 1;
    }
    const generation = generationPath(directory, state.generation);
    const config = path.join(generation, SUPERGATEWAY_CONFIG_FILE);
    const poolRaw = privateRead(path.join(generation, BACKEND_POOL_CONFIG_FILE));
    if (!poolRaw || !existsSync(config) || !isGatewayAuthValid(paths.codexHome)) {
        process.stderr.write("AutoDev MCP gateway configuration or local auth files are missing\n");
        return 1;
    }
    const commandsServiceState = readCommandsServiceHostState(paths.codexHome);
    const commandsServiceSecret = readCommandsServiceHostSecret(paths.codexHome);
    const gatewayEnvironment = chatgptSupergatewayEnvironment(paths, state.workspace, state.node, state.servicePath, {
        role: state.role,
        environment: daemonEnvironment
    });
    // Commands and every agent executor this gateway serves use the managed
    // toolchain; report a missing or incompatible executable once, here.
    try {
        const { problems } = preflightManagedToolchain(
            paths.repositoryRoot,
            { ...daemonEnvironment, HOME: paths.home, CODEX_HOME: paths.codexHome },
            "prepare"
        );
        for (const problem of problems) process.stderr.write(`AutoDev MCP gateway preflight: managed toolchain: ${problem}\n`);
    } catch (error) {
        process.stderr.write(`AutoDev MCP gateway preflight: managed toolchain could not be inspected: ${errorMessage(error)}\n`);
    }
    const poolConfig = chatgptBackendPoolConfigSchema.parse(JSON.parse(poolRaw));
    let commandsService: ReturnType<typeof gatewayCommandsServiceConnection>;
    try {
        commandsService = gatewayCommandsServiceConnection(poolConfig, commandsServiceState ?? null, commandsServiceSecret);
    } catch {
        process.stderr.write("AutoDev Runtime Commands service state or authentication key is missing\n");
        return 1;
    }
    const serve = async (xacpxCatalogueSocket?: string): Promise<number> => {
        let backendPool: ChatgptBackendPoolHandle | undefined;
        const backendServices = createGatewayBackendServices(gatewayEnvironment);
        const { commandsScheduler } = backendServices;
        const ledger = publishedGatewayCallObservations(paths.codexHome, {
            nativeTasks: () => backendPool?.nativeTaskEvidence() ?? null,
            commandScheduler: () => (backendPool ? commandsScheduler.snapshot() : null)
        });
        const replacement = serveGatewayReplacementDrain({
            file: gatewayReplacementStatusFile(paths.codexHome),
            scheduler: commandsScheduler
        });
        let closing: Promise<void> | undefined;
        const closePool = (): Promise<void> => {
            closing ??= (async () => {
                // Stop publishing live evidence as soon as the gateway stops serving.
                ledger.close();
                replacement.close();
                await Promise.allSettled([commandsScheduler.close(), backendPool?.close()]);
                await backendServices.codeGraph.close();
            })();
            return closing;
        };
        try {
            backendPool = await startChatgptBackendPool(poolConfig, {
                gatewayEnv: gatewayEnvironment,
                ...backendServices,
                ...(xacpxCatalogueSocket && { xacpxCatalogueSocket }),
                secretEnv: daemonEnvironment,
                observations: ledger.observations,
                browserContinuation: { driver: createOpenCliChatgptTabDriver() },
                chatgptSessions: createChatgptSessionObserver((observation) =>
                    postRuntimeObservation(NATIVE_SESSION_EVENTS_PATH, observation, {
                        ...gatewayEnvironment,
                        CODEX_MODEL_ROUTER_PORT: daemonEnvironment.CODEX_MODEL_ROUTER_PORT
                    })
                ),
                admission: createGatewayAdmission({
                    repositoryRoot: paths.repositoryRoot,
                    node: state.node,
                    home: paths.home,
                    codexHome: paths.codexHome,
                    catalogueWorkspace: state.workspace,
                    // Launchd runs this module from a physical source generation.
                    // A failed or concurrent install may already have repointed src;
                    // dynamic backends must use the same generation as this daemon.
                    runtimeSource: GATEWAY_RUNTIME_SOURCE,
                    environment: gatewayEnvironment,
                    ...(commandsService && { commandsService }),
                    ...(dependencies.backend && { backend: dependencies.backend })
                })
            });
            const gateway = (dependencies.spawnProcess ?? spawn)(state.supergateway, ["--config", config, "--exitWithProcess", String(process.pid)], {
                cwd: state.workspace,
                env: {
                    ...gatewayEnvironment,
                    [CHATGPT_MCP_POOL_PORT_ENV]: String(backendPool.port),
                    [CHATGPT_MCP_POOL_TOKEN_ENV]: backendPool.token
                },
                stdio: ["pipe", "inherit", "inherit"]
            });
            // Keep the supervisor's stop handlers installed until command cleanup
            // has settled, including if launchd sends another termination signal.
            return await superviseChild(gateway, "Supergateway", closePool);
        } finally {
            // Also dispose of a pool whose child failed to launch.
            await closePool();
        }
    };
    // Supergateway builds its inventory eagerly. A catalogue launch must not
    // register against a Router that may still be booting or changing generation.
    // Actual tool/task calls still use the live Router socket in gatewayEnv.
    if (Object.values(poolConfig.servers).every((spec) => spec.kind === "remote" || spec.server !== MCP_SERVER_XACPX)) {
        const servedStatus: number = await serve();
        return servedStatus;
    }
    if (!dependencies.discoveryProbe) {
        process.stderr.write("AutoDev MCP gateway catalogue needs the isolated XACPX coordinator probe, which the composition root must supply\n");
        return 1;
    }
    const probedStatus: number = await dependencies.discoveryProbe(state.workspace, paths.repositoryRoot, gatewayEnvironment, (probe) =>
        serve(probe.XACPX_ORCHESTRATION_SOCKET)
    );
    return probedStatus;
}

/**
Forward launchd's stop signals to a service's child and resolve with its
exit code, then release `cleanup`.
*/
export async function superviseChild(child: ChildProcess, name: string, cleanup: () => Promise<void> = async () => {}): Promise<number> {
    let isStopping = false;
    let cleanupPromise: Promise<void> | undefined;
    const beginCleanup = (): Promise<void> => {
        cleanupPromise ??= (async (): Promise<void> => {
            try {
                await cleanup();
            } catch {
                // A cleanup failure must not change the child's exit code.
            }
        })();
        return cleanupPromise;
    };
    const forward = (signal: NodeJS.Signals) => (): void => {
        isStopping = true;
        // Begin stopping admission and settling commands as soon as launchd
        // requests shutdown, not after the transport child eventually exits.
        void beginCleanup();
        if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    };
    const onSigterm = forward("SIGTERM");
    const onSigint = forward("SIGINT");
    process.on("SIGTERM", onSigterm);
    process.on("SIGINT", onSigint);
    try {
        return await new Promise<number>((resolve) => {
            child.once("error", () => {
                process.stderr.write(`${name} failed to start\n`);
                resolve(1);
            });
            child.once("exit", (code) => {
                if (isStopping) {
                    resolve(0);
                    return;
                }
                process.stderr.write(`${name} exited unexpectedly\n`);
                resolve(code || 1);
            });
        });
    } finally {
        try {
            await beginCleanup();
        } finally {
            process.removeListener("SIGTERM", onSigterm);
            process.removeListener("SIGINT", onSigint);
        }
    }
}

/**
Wait until the gateway answers `/readyz`.
*/
export function didWaitForMcpGateway(mcpPort: number, timeoutMs = 30_000): Promise<boolean> {
    const probe = httpHealthProbe(`http://127.0.0.1:${mcpPort}/readyz`);
    return didWaitForProbe({ sleep, probe }, timeoutMs);
}
