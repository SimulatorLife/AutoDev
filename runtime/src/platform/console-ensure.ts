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
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import { didWaitForProbe } from "../shared/bounded-wait.ts";
import { httpHealthProbe } from "./health-probe.ts";
import { LaunchdClient } from "./macos/launchd.ts";
import { startServiceFallback } from "./service-fallback.ts";
import { sleep } from "./sleep.ts";

export const LABEL_AUTODEV_CONSOLE = "com.codex.autodev-console";
export const DEFAULT_CONSOLE_PORT = 3300;
const DEFAULT_READY_TIMEOUT_MS = 5000;
const MAX_READY_TIMEOUT_MS = 2_147_483_647;

export interface ConsoleEnsureOptions {
    readonly host: EndpointHost;
    readonly port: ListenerPort;
    readonly label: string;
    readonly plist: string;
    readonly launcher: string;
    readonly nodeBin: string;
    readonly readyTimeoutMs: DurationMs;
    readonly logPath: string;
}

export interface ConsoleEnsureDependencies {
    readonly launchd: Pick<LaunchdClient, "isLoaded" | "kickstart" | "bootstrap">;
    readonly launchdAvailable: () => boolean;
    readonly probe: () => Promise<boolean>;
    readonly sleep: (ms: number) => Promise<void>;
    readonly plistExists: () => boolean;
    readonly launcherExists: () => boolean;
    readonly startFallback: (launcher: string, logPath: string) => void;
}

export function resolveConsolePort(value = process.env.AUTODEV_CONSOLE_PORT): ListenerPort {
    return resolveServicePort(value ?? "", {
        kind: "listener",
        name: "AUTODEV_CONSOLE_PORT",
        fallback: DEFAULT_CONSOLE_PORT,
        minimum: 1,
        maximum: 65_535
    });
}

export function resolveConsoleEnsureOptions(environment: NodeJS.ProcessEnv = process.env): ConsoleEnsureOptions {
    const home = environment.HOME?.trim() || homedir();
    const codexHome = environment.CODEX_HOME?.trim() || path.join(home, ".codex");
    const host = resolveServiceHost("127.0.0.1", "127.0.0.1", "Console host");
    const port = resolveConsolePort(environment.AUTODEV_CONSOLE_PORT ?? "");
    const readyTimeoutMs = resolveDurationMs(environment.AUTODEV_CONSOLE_READY_TIMEOUT_MS, {
        name: "AUTODEV_CONSOLE_READY_TIMEOUT_MS",
        fallback: DEFAULT_READY_TIMEOUT_MS,
        minimum: 0,
        maximum: MAX_READY_TIMEOUT_MS
    });
    return {
        host,
        port,
        label: LABEL_AUTODEV_CONSOLE,
        plist: path.join(home, "Library", "LaunchAgents", `${LABEL_AUTODEV_CONSOLE}.plist`),
        launcher: path.join(codexHome, "hooks", "run-autodev-console.sh"),
        nodeBin: process.execPath,
        readyTimeoutMs,
        logPath: path.join(codexHome, "run", "autodev-console.fallback.log")
    };
}

function defaultDependencies(options: ConsoleEnsureOptions): ConsoleEnsureDependencies {
    const endpoint = serviceEndpointUrl(options.host, options.port, "/api/health");
    return {
        launchd: new LaunchdClient(),
        launchdAvailable: () => existsSync("/bin/launchctl") || existsSync("/usr/bin/launchctl"),
        probe: httpHealthProbe(endpoint, { cache: "no-store" }),
        sleep,
        plistExists: () => existsSync(options.plist),
        launcherExists: () => existsSync(options.launcher),
        startFallback: (launcher, logPath) => {
            startServiceFallback(launcher, logPath, {
                ...process.env,
                AUTODEV_NODE_BIN: options.nodeBin,
                AUTODEV_CONSOLE_PORT: String(options.port)
            });
        }
    };
}

async function startFallback(options: ConsoleEnsureOptions, dependencies: ConsoleEnsureDependencies): Promise<number> {
    if (!dependencies.launcherExists()) {
        writeErrorLine(`Console launcher is missing: ${options.launcher}`);
        return 1;
    }
    dependencies.startFallback(options.launcher, options.logPath);
    if (await didWaitForProbe(dependencies, options.readyTimeoutMs)) return 0;
    writeErrorLine(`Console did not become ready at ${serviceEndpointUrl(options.host, options.port, "/api/health")}.`);
    return 1;
}

/**
Ensure the production Console is reachable, preferring its managed LaunchAgent.
*/
export async function ensureConsole(
    options: ConsoleEnsureOptions = resolveConsoleEnsureOptions(),
    dependencies: ConsoleEnsureDependencies = defaultDependencies(options)
): Promise<number> {
    if (await dependencies.probe()) return 0;
    if (!dependencies.launchdAvailable()) return startFallback(options, dependencies);

    if (dependencies.launchd.isLoaded(options.label)) {
        try {
            dependencies.launchd.kickstart(options.label);
        } catch {
            /*
      report after readiness
      */
        }
        if (await didWaitForProbe(dependencies, options.readyTimeoutMs)) return 0;
        writeErrorLine(`Console LaunchAgent ${options.label} did not become ready.`);
        return 1;
    }

    if (dependencies.plistExists()) {
        try {
            dependencies.launchd.bootstrap(options.plist);
            if (await didWaitForProbe(dependencies, options.readyTimeoutMs)) return 0;
        } catch {
            /*
      launchd may be unavailable inside a sandbox
      */
        }
        writeErrorLine(`Console LaunchAgent ${options.label} did not become ready.`);
        return 1;
    }

    return startFallback(options, dependencies);
}

function reportConsoleEnsureFailure(error: unknown): void {
    writeErrorLine(`console-ensure: ${errorMessage(error)}`);
    process.exitCode = 1;
}

async function runEntryPoint(): Promise<void> {
    try {
        process.exitCode = await ensureConsole();
    } catch (error) {
        reportConsoleEnsureFailure(error);
    }
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint();
}
