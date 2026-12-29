import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { type ListenerPort, resolveServicePort } from "@simulatorlife/autodev-core";
import { type CommandOutcome, runCommandSync, type RunningCommand, startCommand } from "@simulatorlife/autodev-data/subprocess";
import { ensureUsageStack, isPortListening, openlitHttpReady, sleep } from "@simulatorlife/autodev-runtime/platform";
import { didWaitForProbe } from "@simulatorlife/autodev-runtime/shared/bounded-wait";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { readEnvironmentFileValue } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { readControlApiConfig, verifyControlApiCompatibility } from "../control-api/preflight.ts";

export const IS_MAIN = isEntryPoint(import.meta.url);

export const repositoryRoot = path.resolve(resolveRuntimeSourceRoot(import.meta.dirname));

/**
A Playtesting runner token is a 64-character lowercase hex digest.
*/
const PLAYTEST_RUNNER_TOKEN_PATTERN = /^[0-9a-f]{64}$/u;

export function ensureConsoleSecrets(root = repositoryRoot): void {
    const consoleEnvironment = path.join(root, "console", ".env.local");
    const codexHome = process.env.CODEX_HOME?.trim() || path.join(process.env.HOME || homedir(), ".codex");
    const canonicalSecrets = process.env.AUTODEV_OPENLIT_SECRET_FILE?.trim() || path.join(codexHome, "openlit-secrets.env");

    const script = path.join(root, "scripts", "openlit", "bootstrap-secrets.sh");
    if (!existsSync(script)) return;

    if (!existsSync(canonicalSecrets) || !existsSync(consoleEnvironment)) {
        writeLine("[dev] Initializing console secrets (console/.env.local)...");
        const result = runCommandSync("bash", [script], {
            stdio: "inherit",
            cwd: root
        });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(`Console secret initialization failed with exit status ${String(result.status)}.`);
        return;
    }

    // Canonical secrets and console/.env.local both exist; verify they stay synchronized.

    const canonicalControlToken = readEnvironmentFileValue(canonicalSecrets, "AUTODEV_CONTROL_API_TOKEN");
    const canonicalUsageToken = readEnvironmentFileValue(canonicalSecrets, "AUTODEV_OPENLIT_USAGE_TOKEN");
    const canonicalPlaytestRunnerToken = readEnvironmentFileValue(canonicalSecrets, "AUTODEV_PLAYTEST_CONTROL_API_TOKEN");
    const consoleControlToken = readEnvironmentFileValue(consoleEnvironment, "AUTODEV_CONTROL_API_TOKEN");
    const consoleUsageToken = readEnvironmentFileValue(consoleEnvironment, "AUTODEV_OPENLIT_USAGE_TOKEN");
    const consolePlaytestRunnerToken = readEnvironmentFileValue(consoleEnvironment, "AUTODEV_PLAYTEST_CONTROL_API_TOKEN");

    const isSecretsInSync =
        consoleControlToken === canonicalControlToken &&
        consoleUsageToken === canonicalUsageToken &&
        consolePlaytestRunnerToken === null &&
        consoleControlToken !== null &&
        consoleUsageToken !== null &&
        canonicalPlaytestRunnerToken !== null &&
        PLAYTEST_RUNNER_TOKEN_PATTERN.test(canonicalPlaytestRunnerToken);
    if (isSecretsInSync) return;

    writeLine("[dev] Synchronizing console/.env.local with active OpenLIT secrets...");
    const result = runCommandSync("bash", [script], {
        stdio: "inherit",
        cwd: root
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Console secret synchronization failed with exit status ${String(result.status)}.`);
}

const OPENLIT_USAGE_BASE_URL_DEFAULT_PATTERN = /^\$\{AUTODEV_OPENLIT_USAGE_URL:-([^{}]+)\}$/u;
const TRAILING_SLASHES = /\/+$/u;
const DEFAULT_OPENLIT_USAGE_BASE_URL = "http://127.0.0.1:3000";

export interface DevelopmentOpenLITUsageConfig {
    readonly baseUrl: string;
    readonly serviceToken: string;
}

/**
Read the same server-only Usage credential and URL used by the Console.
*/
export function readDevelopmentOpenLITUsageConfig(
    root = repositoryRoot,
    environment: NodeJS.ProcessEnv = process.env
): DevelopmentOpenLITUsageConfig {
    const consoleEnvironment = path.join(root, "console", ".env.local");
    const serviceToken =
        environment.AUTODEV_OPENLIT_USAGE_TOKEN?.trim() || readEnvironmentFileValue(consoleEnvironment, "AUTODEV_OPENLIT_USAGE_TOKEN");
    if (!serviceToken) {
        throw new Error("OpenLIT Usage credentials are missing. Run the Console secret bootstrap before starting the dev server.");
    }

    const configuredBaseUrl =
        environment.AUTODEV_OPENLIT_USAGE_URL?.trim() || readEnvironmentFileValue(consoleEnvironment, "AUTODEV_OPENLIT_USAGE_URL");
    const defaultExpression = configuredBaseUrl ? OPENLIT_USAGE_BASE_URL_DEFAULT_PATTERN.exec(configuredBaseUrl) : null;
    const baseUrl = defaultExpression?.[1] ?? configuredBaseUrl ?? DEFAULT_OPENLIT_USAGE_BASE_URL;
    return { baseUrl: baseUrl.replace(TRAILING_SLASHES, ""), serviceToken };
}

export interface DevelopmentCommandOptions {
    readonly cwd: string;
    readonly stdio: "ignore" | "inherit";
    readonly timeoutMs?: number;
    readonly env?: NodeJS.ProcessEnv;
}

export interface DevelopmentCommandResult {
    readonly status: number | null;
    readonly error?: Error | undefined;
}

/**
Injectable process/readiness boundary for the root development lifecycle.
*/
export interface DevelopmentBackendDependencies {
    readonly platform: NodeJS.Platform;
    readonly repoRoot: string;
    readonly runCommand: (command: string, arguments_: readonly string[], options: DevelopmentCommandOptions) => DevelopmentCommandResult;
    readonly isPortListening: (port: number) => Promise<boolean>;
    readonly isOpenlitHttpReady: () => Promise<boolean>;
    readonly openlitUsageConfig: () => DevelopmentOpenLITUsageConfig;
    readonly sleep: (milliseconds: number) => Promise<void>;
    readonly writeLine: (message: string) => void;
}

function runDevelopmentCommand(command: string, arguments_: readonly string[], options: DevelopmentCommandOptions): DevelopmentCommandResult {
    const result = runCommandSync(command, [...arguments_], {
        cwd: options.cwd,
        stdio: options.stdio,
        timeoutMs: options.timeoutMs,
        env: options.env
    });
    return { status: result.status, error: result.error };
}

function defaultBackendDependencies(): DevelopmentBackendDependencies {
    return {
        platform: process.platform,
        repoRoot: repositoryRoot,
        runCommand: runDevelopmentCommand,
        isPortListening: (port) => isPortListening(port),
        isOpenlitHttpReady: openlitHttpReady,
        openlitUsageConfig: () => readDevelopmentOpenLITUsageConfig(),
        sleep,
        writeLine
    };
}

/**
Ensure the dependencies the Console's server-side Usage adapter requires.
A known-unreachable Usage service is a startup failure, not an optional
backend warning followed by a broken Console.
*/
export async function ensureBackends(
    overrides: Partial<DevelopmentBackendDependencies> = {}
): Promise<{ telemetryActive: true; routerActive: boolean }> {
    const dependencies = { ...defaultBackendDependencies(), ...overrides };
    const usageConfig = dependencies.openlitUsageConfig();
    await ensureUsageStack(
        {
            repositoryRoot: dependencies.repoRoot,
            platform: dependencies.platform,
            label: "dev"
        },
        {
            runCommand: dependencies.runCommand,
            isPortListening: dependencies.isPortListening,
            isOpenlitHttpReady: dependencies.isOpenlitHttpReady,
            sleep: dependencies.sleep,
            writeLine: dependencies.writeLine,
            runnerEnv: {
                ...process.env,
                AUTODEV_OPENLIT_USAGE_URL: usageConfig.baseUrl,
                AUTODEV_OPENLIT_USAGE_TOKEN: usageConfig.serviceToken
            }
        }
    );

    const routerActive = await dependencies.isPortListening(4100);
    if (routerActive) {
        dependencies.writeLine("[dev] ✔ AutoDev Model Router is active (port 4100).");
    } else {
        dependencies.writeLine("[dev] ℹ AutoDev Model Router is not listening on port 4100. Reconcile it with bash scripts/install.sh.");
    }

    return { telemetryActive: true, routerActive };
}

export interface DevelopmentRouterDependencies {
    readonly repoRoot: string;
    readonly isPortListening: (port: number) => Promise<boolean>;
    readonly runCommand: (command: string, arguments_: readonly string[], options: DevelopmentCommandOptions) => DevelopmentCommandResult;
    readonly sleep: (ms: number) => Promise<void>;
    readonly writeLine: (message: string) => void;
    readonly platform: NodeJS.Platform;
    readonly forceRestart?: boolean;
}

export async function didEnsureModelRouter(overrides: Partial<DevelopmentRouterDependencies> = {}): Promise<boolean> {
    const dependencies: DevelopmentRouterDependencies = {
        repoRoot: repositoryRoot,
        isPortListening: (port) => isPortListening(port),
        runCommand: runDevelopmentCommand,
        sleep,
        writeLine,
        platform: process.platform,
        ...overrides
    };

    if (dependencies.forceRestart) {
        dependencies.writeLine("[dev] Reconciling AutoDev Model Router integration and restarting...");
    } else {
        const isListening = (await dependencies.isPortListening(4100)) && (await dependencies.isPortListening(4101));
        if (isListening) {
            dependencies.writeLine("[dev] ✔ AutoDev Model Router is active (ports 4100, 4101).");
            return true;
        }

        dependencies.writeLine("[dev] AutoDev Model Router is not listening; preparing runtime integration...");
    }

    const materializeScript = path.join(dependencies.repoRoot, "runtime", "src", "cli", "install.ts");
    dependencies.runCommand("node", [materializeScript, "--materialize-only"], {
        cwd: dependencies.repoRoot,
        stdio: "inherit"
    });

    if (dependencies.platform === "darwin") {
        const uid = typeof process.getuid === "function" ? process.getuid() : 0;
        const printResult = dependencies.runCommand("launchctl", ["print", `gui/${uid}/com.codex.model-router`], {
            cwd: dependencies.repoRoot,
            stdio: "ignore"
        });
        if (printResult.status === 0) {
            dependencies.writeLine("[dev] Restarting com.codex.model-router via launchctl kickstart...");
            dependencies.runCommand("launchctl", ["kickstart", "-k", `gui/${uid}/com.codex.model-router`], {
                cwd: dependencies.repoRoot,
                stdio: "ignore"
            });
        } else {
            dependencies.writeLine("[dev] Starting AutoDev Model Router via router-ensure...");
            const ensureScript = path.join(dependencies.repoRoot, "runtime", "src", "platform", "router-ensure.ts");
            dependencies.runCommand("node", [ensureScript], {
                cwd: dependencies.repoRoot,
                stdio: "inherit"
            });
        }
    } else {
        dependencies.writeLine("[dev] Starting AutoDev Model Router via router-ensure...");
        const ensureScript = path.join(dependencies.repoRoot, "runtime", "src", "platform", "router-ensure.ts");
        dependencies.runCommand("node", [ensureScript], {
            cwd: dependencies.repoRoot,
            stdio: "inherit"
        });
    }

    const ready = await didWaitForProbe(
        {
            probe: async () => {
                const [p4100, p4101] = await Promise.all([dependencies.isPortListening(4100), dependencies.isPortListening(4101)]);
                return p4100 && p4101;
            },
            sleep: dependencies.sleep
        },
        15_000
    );
    if (ready) {
        dependencies.writeLine("[dev] ✔ AutoDev Model Router is ready (ports 4100, 4101).");
        return true;
    }

    dependencies.writeLine("[dev] ⚠️ AutoDev Model Router did not answer on ports 4100/4101 within 15 seconds.");
    return false;
}

export interface DevelopmentConsolePortDependencies {
    readonly isPortListening: (port: number) => Promise<boolean>;
    readonly runCommand: (command: string, arguments_: readonly string[], options: DevelopmentCommandOptions) => DevelopmentCommandResult;
    readonly sleep: (ms: number) => Promise<void>;
    readonly writeLine: (message: string) => void;
    readonly platform: NodeJS.Platform;
    readonly repoRoot: string;
}

export interface EnsureConsolePortAvailableOptions {
    /**
    The port the Console dev server will bind.
    */
    readonly port?: number;
    /**
    The collaborators to use instead of the real ones.
    */
    readonly overrides?: Partial<DevelopmentConsolePortDependencies>;
}

export async function ensureConsolePortAvailable(options: EnsureConsolePortAvailableOptions = {}): Promise<void> {
    const port = options.port ?? 3300;
    const dependencies: DevelopmentConsolePortDependencies = {
        isPortListening: (p) => isPortListening(p),
        runCommand: runDevelopmentCommand,
        sleep,
        writeLine,
        platform: process.platform,
        repoRoot: repositoryRoot,
        ...options.overrides
    };

    const listening = await dependencies.isPortListening(port);
    if (!listening) return;

    if (dependencies.platform === "darwin") {
        const uid = typeof process.getuid === "function" ? process.getuid() : 0;
        const printResult = dependencies.runCommand("launchctl", ["print", `gui/${uid}/com.codex.autodev-console`], {
            cwd: dependencies.repoRoot,
            stdio: "ignore"
        });
        if (printResult.status === 0) {
            dependencies.writeLine(`[dev] Stopping conflicting LaunchAgent com.codex.autodev-console on port ${port}...`);
            dependencies.runCommand("launchctl", ["bootout", `gui/${uid}/com.codex.autodev-console`], {
                cwd: dependencies.repoRoot,
                stdio: "ignore"
            });
            const cleared = await didWaitForProbe(
                {
                    probe: async () => {
                        const isListening = await dependencies.isPortListening(port);
                        return !isListening;
                    },
                    sleep: dependencies.sleep
                },
                3000
            );
            if (cleared) {
                dependencies.writeLine(`[dev] ✔ Port ${port} is now available.`);
                return;
            }
        }
    }

    if (await dependencies.isPortListening(port)) {
        dependencies.writeLine(
            `[dev] ⚠️ Port ${port} is currently in use. If starting the dev server fails, stop the conflicting process or set AUTODEV_CONSOLE_PORT.`
        );
    }
}

function setProcessExitCode(code: number): void {
    process.exitCode = code;
}

export type DevelopmentConsoleRunner = (
    file: string,
    arguments_: readonly string[],
    options: {
        readonly cwd: string;
        readonly stdio: "inherit";
        readonly env: NodeJS.ProcessEnv;
    }
) => RunningCommand;

export interface DevelopmentConsoleDependencies {
    readonly repoRoot: string;
    readonly startCommand: DevelopmentConsoleRunner;
    readonly writeLine: (message: string) => void;
    readonly writeErrorLine: (message: string) => void;
    readonly setExitCode: (code: number) => void;
    readonly forwardProcessSignal: (signal: NodeJS.Signals) => void;
}

export interface LaunchDevelopmentConsoleOptions {
    readonly consolePort: number;
    readonly extraArguments?: readonly string[] | undefined;
    readonly overrides?: Partial<DevelopmentConsoleDependencies> | undefined;
}

/**
Launch the Console Next.js dev server and propagate its exit status or
terminating signal to the parent process.
*/
export async function launchDevelopmentConsole(options: LaunchDevelopmentConsoleOptions): Promise<void> {
    const dependencies: DevelopmentConsoleDependencies = {
        repoRoot: repositoryRoot,
        startCommand,
        writeLine,
        writeErrorLine,
        setExitCode: setProcessExitCode,
        forwardProcessSignal: (signal) => {
            process.kill(process.pid, signal);
        },
        ...options.overrides
    };
    const extraArguments = options.extraArguments ?? [];
    const consoleDirectory = path.join(dependencies.repoRoot, "console");
    const nextBin = path.join(consoleDirectory, "node_modules", "next", "dist", "bin", "next");
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        AUTODEV_CONSOLE_PORT: String(options.consolePort),
        PATH: [path.join(consoleDirectory, "node_modules", ".bin"), path.join(dependencies.repoRoot, "node_modules", ".bin"), process.env.PATH ?? ""]
            .filter(Boolean)
            .join(path.delimiter)
    };
    dependencies.writeLine(`[dev] 🚀 Starting AutoDev Console dev server on http://localhost:${options.consolePort}...\n`);

    let subprocess: RunningCommand;
    try {
        subprocess = dependencies.startCommand(
            process.execPath,
            [nextBin, "dev", "-p", String(options.consolePort), "-H", "127.0.0.1", ...extraArguments],
            {
                cwd: consoleDirectory,
                stdio: "inherit",
                env: environment
            }
        );
    } catch (error) {
        dependencies.writeErrorLine(`[dev] Failed to launch console: ${errorMessage(error)}`);
        dependencies.setExitCode(1);
        return;
    }

    const onSigint = () => {
        subprocess.kill("SIGINT");
    };
    const onSigterm = () => {
        subprocess.kill("SIGTERM");
    };
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);

    let result: CommandOutcome;
    try {
        result = await subprocess.wait();
    } catch (error) {
        result = {
            status: null,
            failure: "start",
            error: error instanceof Error ? error : new Error(errorMessage(error), { cause: error }),
            stdout: "",
            stderr: ""
        };
    } finally {
        process.off("SIGINT", onSigint);
        process.off("SIGTERM", onSigterm);
    }

    if (result.signal !== undefined) {
        dependencies.forwardProcessSignal(result.signal);
        return;
    }

    if (result.status === null) {
        dependencies.writeErrorLine(
            `[dev] Failed to launch console: ${errorMessage(result.error ?? new Error("Console process exited without a status or signal"))}`
        );
        dependencies.setExitCode(1);
        return;
    }

    dependencies.setExitCode(result.status);
}

export function resolveDevelopmentConsolePort(value: string | undefined = process.env.AUTODEV_CONSOLE_PORT): ListenerPort {
    return resolveServicePort(value, {
        kind: "listener",
        name: "AUTODEV_CONSOLE_PORT",
        fallback: 3300
    });
}

export async function startDevelopment(): Promise<void> {
    const consolePort = resolveDevelopmentConsolePort();
    try {
        ensureConsoleSecrets();
        await ensureBackends();
        await didEnsureModelRouter();
        try {
            await verifyControlApiCompatibility(readControlApiConfig(repositoryRoot), undefined, {
                timeoutMs: 15_000,
                retryDelayMs: 250
            });
        } catch (probeError) {
            const probeMessage = errorMessage(probeError);
            if (
                probeMessage.includes("is not compatible with this Console checkout") ||
                probeMessage.includes("Control API contract revision is missing or stale")
            ) {
                writeLine("[dev] Incompatible Control API contract detected; refreshing runtime integration and restarting router...");
                await didEnsureModelRouter({ forceRestart: true });
                await verifyControlApiCompatibility(readControlApiConfig(repositoryRoot), undefined, {
                    timeoutMs: 15_000,
                    retryDelayMs: 250
                });
            } else {
                throw probeError;
            }
        }
        writeLine("[dev] ✔ AutoDev Control API matches the Console contracts.");
        await ensureConsolePortAvailable({ port: consolePort });
    } catch (error) {
        const message = errorMessage(error);
        writeErrorLine(`[dev] Startup failed: ${message}`);
        setProcessExitCode(1);
        return;
    }

    await launchDevelopmentConsole({
        consolePort,
        extraArguments: process.argv.slice(2)
    });
}

if (IS_MAIN) {
    void startDevelopment();
}
