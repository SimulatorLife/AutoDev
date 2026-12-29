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
    readonly launchd: Pick<LaunchdClient, "isLoaded" | "kickstart" | "bootstrap">;
    readonly probe: () => Promise<boolean>;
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
        sleep,
        startFallback: startServiceFallback
    };
}

/**
Best-effort: opencli serves `github-worker` web automation tasks.
*/
export async function didEnsureOpencliProxy(
    options: OpencliEnsureOptions = resolveOpencliEnsureOptions(),
    dependencies: OpencliEnsureDependencies = defaultOpencliEnsureDependencies(options)
): Promise<boolean> {
    if ((await dependencies.probe()) || !options.available) return true;

    if (dependencies.launchd.isLoaded(options.label)) {
        try {
            dependencies.launchd.kickstart(options.label);
        } catch {
            /*
      best effort
      */
        }
        return didWaitForProbe(dependencies, options.readyTimeoutMs);
    }

    if (existsSync(options.plist)) {
        try {
            dependencies.launchd.bootstrap(options.plist);
            if (await didWaitForProbe(dependencies, options.readyTimeoutMs)) return true;
        } catch {
            /*
      fall through to the sandbox fallback
      */
        }
    }

    if (existsSync(options.launcher)) {
        dependencies.startFallback(options.launcher, options.logPath);
        return didWaitForProbe(dependencies, options.readyTimeoutMs);
    }
    return false;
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
