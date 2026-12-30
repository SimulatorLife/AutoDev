import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
    type DurationMs,
    type EndpointHost,
    type ListenerPort,
    resolveDurationMs,
    resolveServiceHost,
    resolveServicePort,
    serviceEndpointUrl
} from "@simulatorlife/autodev-core";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { findOpencliCommand } from "@simulatorlife/autodev-runtime/shared/executables";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import { didWaitForProbe } from "../shared/bounded-wait.ts";
import { type Observation, observeTcpListeners } from "../shared/os-observation.ts";
import { httpHealthProbe } from "./health-probe.ts";
import { LaunchdClient } from "./macos/launchd.ts";
import { startServiceFallback } from "./service-fallback.ts";
import { sleep } from "./sleep.ts";

export const OPENCLI_PROXY_LABEL = "com.codex.opencli-proxy";
export const OPENCLI_PROXY_PORT = 4004;
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_READY_TIMEOUT_MS = 2_147_483_647;

export interface OpencliEnsureOptions {
    readonly host: EndpointHost;
    readonly port: ListenerPort;
    readonly label: string;
    readonly domain: string;
    readonly plist: string;
    readonly launcher: string;
    readonly available: boolean;
    readonly readyTimeoutMs: DurationMs;
    readonly logPath: string;
}

export interface OpencliEnsureDependencies {
    readonly launchd: Pick<LaunchdClient, "isLoaded" | "start" | "bootstrap">;
    readonly probe: () => Promise<boolean>;
    readonly observeListeners: (port: number) => Observation<readonly number[]>;
    readonly sleep: (ms: number) => Promise<void>;
    readonly startFallback: (launcher: string, logPath: string) => void;
}

export function resolveOpencliEnsureOptions(environment: NodeJS.ProcessEnv = process.env): OpencliEnsureOptions {
    const home = environment.HOME?.trim() || homedir();
    const codexHome = environment.CODEX_HOME?.trim() || path.join(home, ".codex");
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    return {
        host: resolveServiceHost(environment.CODEX_OPENCLI_PROXY_HOST, "127.0.0.1", "CODEX_OPENCLI_PROXY_HOST"),
        port: resolveServicePort(environment.CODEX_OPENCLI_PROXY_PORT, {
            kind: "listener",
            name: "CODEX_OPENCLI_PROXY_PORT",
            fallback: OPENCLI_PROXY_PORT,
            minimum: 1,
            maximum: 65_535
        }),
        label: OPENCLI_PROXY_LABEL,
        domain: `gui/${uid}`,
        plist: path.join(home, "Library", "LaunchAgents", `${OPENCLI_PROXY_LABEL}.plist`),
        launcher: path.join(codexHome, "hooks", "run-autodev-opencli-proxy.sh"),
        available: findOpencliCommand(environment) !== null,
        readyTimeoutMs: resolveDurationMs(environment.CODEX_OPENCLI_READY_TIMEOUT_MS, {
            name: "CODEX_OPENCLI_READY_TIMEOUT_MS",
            fallback: DEFAULT_TIMEOUT_MS,
            minimum: 0,
            maximum: MAX_READY_TIMEOUT_MS
        }),
        logPath: path.join(codexHome, "run", "codex-opencli-proxy.fallback.log")
    };
}

export function defaultOpencliEnsureDependencies(options: Pick<OpencliEnsureOptions, "host" | "port">): OpencliEnsureDependencies {
    const endpoint = serviceEndpointUrl(options.host, options.port, "/health/liveliness");
    return {
        launchd: new LaunchdClient(),
        probe: httpHealthProbe(endpoint),
        observeListeners: observeTcpListeners,
        sleep,
        startFallback: startServiceFallback
    };
}

/**
Best-effort: opencli serves `github-worker` web automation tasks.

This only ever starts a service that is not running. An unhealthy answer does
not prove the running one holds no browser turn, so a live or unobservable
listener is left alone rather than replaced or joined by a second copy.
*/
export async function didEnsureOpencliProxy(
    options: OpencliEnsureOptions = resolveOpencliEnsureOptions(),
    dependencies: OpencliEnsureDependencies = defaultOpencliEnsureDependencies(options)
): Promise<boolean> {
    if (!options.available || (await dependencies.probe())) return true;

    const { launchd } = dependencies;
    if (launchd.isLoaded(options.label)) {
        try {
            launchd.start(options.label);
        } catch {
            return false;
        }
        return didWaitForProbe(dependencies, options.readyTimeoutMs);
    }

    const isPortFree = (): boolean => {
        const listeners = dependencies.observeListeners(options.port);
        return listeners.status === "observed" && listeners.value.length === 0;
    };
    if (!isPortFree()) return false;
    if (existsSync(options.plist)) {
        try {
            launchd.bootstrap(options.plist);
            return await didWaitForProbe(dependencies, options.readyTimeoutMs);
        } catch {
            // A sandbox may refuse launchd. Fall through only when the refused
            // bootstrap left no job and no listener behind.
            if (launchd.isLoaded(options.label) || !isPortFree()) return false;
        }
    }

    if (!existsSync(options.launcher)) return false;
    dependencies.startFallback(options.launcher, options.logPath);
    return didWaitForProbe(dependencies, options.readyTimeoutMs);
}

function reportOpencliEnsureOutcome(isReady: boolean): void {
    if (!isReady) writeErrorLine("opencli runner did not become ready; router will route around it.");
    process.exitCode = isReady ? 0 : 1;
}

function reportOpencliEnsureFailure(error: unknown): void {
    writeErrorLine(`opencli-ensure: ${errorMessage(error)}`);
    process.exitCode = 1;
}

async function runEntryPoint(): Promise<void> {
    try {
        reportOpencliEnsureOutcome(await didEnsureOpencliProxy());
    } catch (error) {
        reportOpencliEnsureFailure(error);
    }
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint();
}
