import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { parseNonNegativeInteger } from "@simulatorlife/autodev-runtime/shared/environment";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { resolveCommandOnPath } from "@simulatorlife/autodev-runtime/shared/executables";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import {
    activateIngressGeneration,
    generationIdForRelease,
    type IngressStatusResponse,
    queryIngressStatus,
    ROUTER_INGRESS_CONTRACT_VERSION,
    routerSharedStateSocketPath,
    SHARED_ROUTER_STATE_CONTRACT_VERSION,
    SHARED_ROUTER_STATE_RPC_ACTIONS
} from "@simulatorlife/autodev-runtime/shared/router-ingress-client";
import { SERVICE_TEMPORARY_FAILURE_EXIT_CODE } from "@simulatorlife/autodev-runtime/shared/service-lifecycle";

import { ControlApiUnavailableError, readControlApiConfig, verifyControlApiCompatibility } from "../shared/control-api-preflight.ts";
import {
    isRuntimeSourceGenerationName,
    readVerifiedRuntimeRelease,
    resolveRuntimeWorkerRelease,
    RUNTIME_WORKER_ENTRY,
    type RuntimeSourceTree,
    type RuntimeWorkerRelease
} from "../shared/runtime-source-release.ts";
import { isIpcEndpointListening } from "../shared/unix-socket-ownership.ts";
import { resolveXacpxOrchestrationSocketPath } from "../shared/xacpx-socket-path.ts";
import { buildConsole } from "./console-build.ts";
import { LABEL_AUTODEV_CONSOLE as CONSOLE_SERVICE_LABEL, resolveConsolePort } from "./console-ensure.ts";
import { ingressControlSocketPath, readIngressControlSecret } from "./install-state.ts";
import { LaunchdClient } from "./macos/launchd.ts";
import { ingressRuntimeFingerprint } from "./runtime-module-closure.ts";
import { RUNTIME_SOURCE_LINK } from "./runtime-source-generation.ts";
import { sleep } from "./sleep.ts";
import { ensureUsageStack } from "./usage-stack.ts";

const WHITESPACE_SPLIT_PATTERN = /\s+/u;
const PID_NUMERIC_PATTERN = /^\d+$/u;
const AUTH_TOKEN_PATTERN = /<key>CODEX_HOME<\/key>\s*<string>([^<]+)<\/string>/u;
const JOB_PID_PATTERN = /^\tpid = (\d+)$/mu;
const JOB_LAST_EXIT_PATTERN = /^\tlast exit code = (\d+)/mu;
const JOB_STDERR_PATTERN = /^\tstderr path = (.+)$/mu;
const LINE_SPLIT_PATTERN = /\r?\n/u;
const CONTROL_API_UNAVAILABLE_REASON_PATTERN = /^The configured AutoDev Control API could not be reached \((.+)\)\./u;
/**
`lsof -Fn` prefixes each field's value with its field name.
*/
const LSOF_NAME_PREFIX = "n";

export const LABEL_MODEL_ROUTER = "com.codex.model-router";
export const LABEL_OPENCLI_PROXY = "com.codex.opencli-proxy";
export const MANAGED_SERVICE_LABELS = [LABEL_MODEL_ROUTER, LABEL_OPENCLI_PROXY, CONSOLE_SERVICE_LABEL] as const;
export type ManagedServiceLabel = (typeof MANAGED_SERVICE_LABELS)[number];
export type KillSignal = "SIGTERM" | "SIGKILL";

interface ManagedServicePaths {
    readonly launcher: string;
    readonly root: "repository" | "codex";
    readonly executable: readonly string[];
    readonly legacyExecutable?: readonly string[];
}

const SERVICE_PATHS = {
    [CONSOLE_SERVICE_LABEL]: {
        launcher: "run-autodev-console.sh",
        root: "repository",
        executable: ["console", "node_modules", "next", "dist", "bin", "next"]
    },
    [LABEL_MODEL_ROUTER]: {
        launcher: "run-autodev-model-router.sh",
        root: "codex",
        executable: ["src", "router", "ingress-main.ts"],
        legacyExecutable: ["src", "router", "server.ts"]
    },
    [LABEL_OPENCLI_PROXY]: {
        launcher: "run-autodev-opencli-proxy.sh",
        root: "codex",
        executable: ["src", "providers", "opencli.ts"]
    }
} satisfies Readonly<Record<ManagedServiceLabel, ManagedServicePaths>>;

export interface ServiceRestartOptions {
    readonly repositoryRoot: string;
    readonly home: string;
    readonly codexHome: string;
    readonly consolePort: number;
    readonly readyAttempts: number;
    readonly readyDelayMs: number;
}

export type RouterControlApiReadiness =
    | { readonly kind: "ready" }
    | { readonly kind: "unavailable"; readonly reason: string }
    | { readonly kind: "incompatible"; readonly reason: string };

export interface ServiceRestartDependencies {
    readonly launchd: Pick<LaunchdClient, "isLoaded" | "print" | "bootout" | "bootstrap" | "enable">;
    readonly fileExists: (filePath: string) => boolean;
    readonly readFile: (filePath: string) => string;
    readonly fileSize?: ((filePath: string) => number | null) | undefined;
    readonly logTail: (filePath: string, lines: number, afterByte?: number) => readonly string[];
    readonly commandAvailable: (command: string) => boolean;
    readonly buildConsole: () => void;
    /**
  GET the URL, or POST `jsonBody` as JSON when one is given.
  */
    readonly probe: (url: string, jsonBody?: string) => Promise<boolean>;
    readonly sleep: (ms: number) => Promise<void>;
    readonly run: (command: string, arguments_: readonly string[], input?: string, environment?: NodeJS.ProcessEnv) => number;
    readonly listeningPids: (port: number) => readonly number[] | null;
    readonly commandLine: (pid: number) => string | null;
    /**
  The process's current working directory, when it can be read.
  */
    readonly workingDirectory: (pid: number) => string | null;
    readonly kill: (pid: number, signal: KillSignal) => void;
    /**
  Bring the Usage stack up and prove it is serving.
  
  The Console's launcher refuses to serve a Usage backend that cannot
  satisfy the checked-out contract, so the stack has to be serving before
  the Console's job is bootstrapped -- otherwise the launcher exits before
  it ever execs Next.js and the job crash-loops on a backend that was
  merely starting.
  */
    readonly ensureUsageStack: () => Promise<boolean>;
    /**
  Verify the authenticated Control API operations that the Console requires.
  Temporary backend failures are retried before the Console is bootstrapped.
  */
    readonly verifyControlApi: () => Promise<RouterControlApiReadiness>;
    /**
  Attempt zero-downtime generation activation against an already-running Router ingress.
  Returns `"activated"` (generation cut over or already active), `"unavailable"`
  (control endpoint unavailable), `"restart-required"` (verified publication
  needs ingress repair), or `"failed"` (unsafe or failed activation).
  */
    readonly tryActivateRouterGeneration?: (options: ServiceRestartOptions) => Promise<"activated" | "unavailable" | "restart-required" | "failed">;
}

/**
The supervised Console answers only after Next.js has booted, which takes
tens of seconds on a loaded machine, and it starts booting only once the
Model Router's Control API answers. The readiness budget therefore has to
cover the slowest supervised service's own startup: a shorter budget makes
the installer report a failed restart for a service that is about to come
up, while the service itself keeps starting.
*/
const DEFAULT_ATTEMPTS = 400;
const DEFAULT_DELAY_MS = 250;
// An unmanaged process gets the same graceful budget launchd gives the router
// (ExitTimeOut 45s) before it is killed outright.
const REAP_TERM_ATTEMPTS = 180;
const REAP_KILL_ATTEMPTS = 20;
const REAP_DELAY_MS = 250;
const FAILURE_LOG_LINES = 8;
const LOG_TAIL_BYTES = 16_384;

interface ServiceSpec {
    readonly label: ManagedServiceLabel;
    readonly probe: string;
    readonly jsonBody?: string;
    /**
  Only set where the launcher execs the server, so the job pid is the listener.
  */
    readonly ownedPort: number | null;
    readonly required: boolean;
}

const SERVICE_PORTS = {
    [LABEL_MODEL_ROUTER]: 4100,
    [LABEL_OPENCLI_PROXY]: 4004
} as const satisfies Record<Exclude<ManagedServiceLabel, typeof CONSOLE_SERVICE_LABEL>, number>;

function servicePort(options: ServiceRestartOptions, label: ManagedServiceLabel): number {
    return label === CONSOLE_SERVICE_LABEL ? options.consolePort : SERVICE_PORTS[label];
}

function serviceSpecs(options: ServiceRestartOptions): readonly ServiceSpec[] {
    return [
        {
            label: CONSOLE_SERVICE_LABEL,
            probe: `http://127.0.0.1:${options.consolePort}/api/health`,
            ownedPort: options.consolePort,
            required: true
        },
        {
            label: LABEL_MODEL_ROUTER,
            probe: "http://127.0.0.1:4100/health/readiness",
            ownedPort: SERVICE_PORTS[LABEL_MODEL_ROUTER],
            required: true
        },
        {
            label: LABEL_OPENCLI_PROXY,
            probe: "http://127.0.0.1:4004/health/liveliness",
            ownedPort: SERVICE_PORTS[LABEL_OPENCLI_PROXY],
            required: false
        }
    ];
}

/**
Which service has to be serving before another one may be reloaded.

The Console reads the Model Router's private Control API when it starts and
refuses to serve traffic without it, so the Router's authenticated operations
must be compatible before the Console's job is bootstrapped. HTTP readiness
alone does not prove that the Control API can serve the operations the Console
reads. Reloading the two back to back races that dependency: the Console starts
against an incomplete API, spends its own startup budget retrying, exits, and
only comes back after launchd's throttle interval.
*/
const SERVICE_DEPENDENCIES: Partial<Record<ManagedServiceLabel, ManagedServiceLabel>> = {
    [CONSOLE_SERVICE_LABEL]: LABEL_MODEL_ROUTER
};

export function resolveServiceRestartOptions(environment: NodeJS.ProcessEnv = process.env): ServiceRestartOptions {
    const home = environment.HOME?.trim() || homedir();
    return {
        repositoryRoot: environment.AUTODEV_REPO_ROOT?.trim() || process.cwd(),
        home,
        codexHome: environment.CODEX_HOME?.trim() || path.join(home, ".codex"),
        consolePort: resolveConsolePort(environment.AUTODEV_CONSOLE_PORT),
        readyAttempts: parseNonNegativeInteger(environment.AUTODEV_SERVICE_READY_ATTEMPTS, DEFAULT_ATTEMPTS),
        readyDelayMs: parseNonNegativeInteger(environment.AUTODEV_SERVICE_READY_DELAY_MS, DEFAULT_DELAY_MS)
    };
}

const PLIST_STDERR_PATTERN = /<key>StandardErrorPath<\/key>\s*<string>([^<]+)<\/string>/u;

function readPlistStderrPath(dependencies: ServiceRestartDependencies, plistFilePath: string): string | null {
    const content = dependencies.readFile(plistFilePath);
    const match = PLIST_STDERR_PATTERN.exec(content);
    return match?.[1]?.trim() || null;
}

function readLogTail(filePath: string, lines: number, afterByte?: number): string[] {
    let fd: number | null = null;
    try {
        const size = statSync(filePath).size;
        const minOffset = afterByte !== undefined && afterByte >= 0 && afterByte <= size ? afterByte : 0;
        const startOffset = Math.max(minOffset, size - LOG_TAIL_BYTES);
        const length = size - startOffset;
        if (length <= 0) return [];
        const buffer = Buffer.alloc(length);
        fd = openSync(filePath, "r");
        readSync(fd, buffer, 0, length, startOffset);
        return buffer
            .toString("utf8")
            .split(LINE_SPLIT_PATTERN)
            .filter((line) => line.trim().length > 0)
            .slice(-lines);
    } catch {
        return [];
    } finally {
        if (fd !== null) closeSync(fd);
    }
}

function defaultDependencies(options: ServiceRestartOptions): ServiceRestartDependencies {
    return {
        launchd: new LaunchdClient(),
        fileExists: existsSync,
        readFile: (filePath) => {
            try {
                return readFileSync(filePath, "utf8");
            } catch {
                return "";
            }
        },
        fileSize: (filePath) => {
            try {
                return statSync(filePath).size;
            } catch {
                return null;
            }
        },
        logTail: readLogTail,
        commandAvailable: (command) => resolveCommandOnPath(command) !== null,
        buildConsole: () => buildConsole({ repositoryRoot: options.repositoryRoot }),
        probe: async (url, jsonBody) => {
            try {
                const response = await fetch(url, {
                    ...(jsonBody !== undefined && {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: jsonBody
                    }),
                    signal: AbortSignal.timeout(1000)
                });
                return response.ok;
            } catch {
                return false;
            }
        },
        sleep,
        run: (command, arguments_, input, environment) => {
            const stdio: "inherit" | ["pipe", "inherit", "inherit"] = input === undefined ? "inherit" : ["pipe", "inherit", "inherit"];
            return (
                runCommandSync(command, arguments_, {
                    input,
                    env: { ...process.env, ...environment },
                    stdio
                }).status ?? 1
            );
        },
        listeningPids: (port) => {
            const result = runCommandSync("lsof", ["-nP", "-tiTCP:" + port, "-sTCP:LISTEN"], { stdio: ["ignore", "pipe", "ignore"] });
            if (result.status === 0)
                return result.stdout
                    .split(WHITESPACE_SPLIT_PATTERN)
                    .filter((pid) => PID_NUMERIC_PATTERN.test(pid))
                    .map(Number);
            // lsof exits 1 with no output when nothing listens on the port.
            return result.status === 1 && !result.stdout.trim() ? [] : null;
        },
        commandLine: (pid) => {
            const result = runCommandSync("ps", ["-o", "command=", "-p", String(pid)], { stdio: ["ignore", "pipe", "ignore"] });
            return result.status === 0 ? result.stdout.trim() : null;
        },
        workingDirectory: (pid) => {
            const result = runCommandSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { stdio: ["ignore", "pipe", "ignore"] });
            if (result.status !== 0) return null;
            const name = result.stdout.split(LINE_SPLIT_PATTERN).find((line) => line.startsWith(LSOF_NAME_PREFIX));
            return name ? name.slice(LSOF_NAME_PREFIX.length) : null;
        },
        kill: (pid, signal) => {
            try {
                process.kill(pid, signal);
            } catch {
                /*
        process exited
        */
            }
        },
        ensureUsageStack: async () => {
            try {
                await ensureUsageStack({
                    repositoryRoot: options.repositoryRoot,
                    platform: process.platform,
                    label: "install"
                });
                return true;
            } catch (error) {
                writeErrorLine(`the OpenLIT and ClickHouse Usage services are not serving: ${errorText(error)}`);
                return false;
            }
        },
        verifyControlApi: async () => {
            try {
                await verifyControlApiCompatibility(readControlApiConfig(options.repositoryRoot), undefined, {
                    timeoutMs: 1000,
                    retryDelayMs: 1
                });
                return { kind: "ready" };
            } catch (error) {
                if (error instanceof ControlApiUnavailableError) {
                    const reason = CONTROL_API_UNAVAILABLE_REASON_PATTERN.exec(error.message)?.[1] ?? error.message;
                    return { kind: "unavailable", reason };
                }
                return { kind: "incompatible", reason: errorMessage(error) };
            }
        },
        tryActivateRouterGeneration: async (restartOptions) => {
            const controlSocket = ingressControlSocketPath(restartOptions.codexHome);
            const token = readIngressControlSecret(restartOptions.codexHome);
            if (!token) return "unavailable";
            const status = await queryIngressStatus(controlSocket, token);
            if (!status) return "unavailable";
            const workerEntryLink = path.join(restartOptions.codexHome, RUNTIME_SOURCE_LINK, RUNTIME_WORKER_ENTRY);
            let release: RuntimeWorkerRelease;
            let tree: RuntimeSourceTree;
            try {
                release = await resolveRuntimeWorkerRelease(restartOptions.codexHome, workerEntryLink);
                tree = await readVerifiedRuntimeRelease(release);
            } catch (error) {
                writeErrorLine(`Invalid published Router release; keeping the running ingress: ${errorText(error)}`);
                return "failed";
            }
            // Check the stable ingress independently from its active worker.
            // An HTTP-ready old ingress must not suppress required IPC repair.
            const expectedSocket = resolveXacpxOrchestrationSocketPath(restartOptions.codexHome, {});
            const maintenance = await assessRouterIngress(status, expectedSocket, routerSharedStateSocketPath(controlSocket), isIpcEndpointListening);
            if (maintenance !== "compatible") {
                writeErrorLine(
                    maintenance === "newer-contract"
                        ? "Running Router ingress uses a newer contract; refusing an implicit downgrade."
                        : `Router ingress maintenance required: ${maintenance}.`
                );
                return maintenance === "newer-contract" ? "failed" : RESTART_REQUIRED;
            }
            // A matching wire contract does not establish that the ingress runs
            // the published admission policy. Compare its own protected release,
            // never the active worker's release, before accepting a cutover.
            try {
                if (await doesIngressReleaseNeedReplacement(status, release, tree)) {
                    writeErrorLine("Router ingress maintenance required: supervisor executable closure changed.");
                    return RESTART_REQUIRED;
                }
            } catch (error) {
                writeErrorLine(`Cannot verify the serving Router release; restarting from the verified publication: ${errorText(error)}`);
                return RESTART_REQUIRED;
            }
            if (status.ready && status.activeReleaseName === release.name) {
                writeErrorLine(`Router generation ${status.activeGenerationId} already active on zero-downtime ingress.`);
                return "activated";
            }
            return activateRouterGeneration(controlSocket, token, release, status);
        }
    };
}

/**
Activate a Router generation through the zero-downtime ingress.

A cold start can time out while the worker announces its listener; that is
retried once against a freshly observed ingress status.
*/
function activateRouterGeneration(
    controlSocket: string,
    token: string,
    release: RuntimeWorkerRelease,
    status: IngressStatusResponse
): Promise<"activated" | "failed"> {
    // The retry observes the same ingress, so the attempts are sequential.
    const activate = async (attempt: number, currentStatus: IngressStatusResponse): Promise<"activated" | "failed"> => {
        const nextGenerationId = generationIdForRelease(release.entry, currentStatus);
        try {
            const result = await activateIngressGeneration(controlSocket, token, nextGenerationId, release.entry);
            writeErrorLine(
                `Activated Router generation ${result.activeGenerationId} via zero-downtime ingress (retiring: ${result.retiringGenerationId ?? "none"}).`
            );
            return "activated";
        } catch (error) {
            const reason = errorText(error);
            if (attempt === 0 && reason.includes("Worker listener announcement timed out")) {
                writeErrorLine(`Router generation ${nextGenerationId} announcement timed out during cold start; retrying once...`);
                const refreshed = await queryIngressStatus(controlSocket, token);
                if (refreshed) return activate(attempt + 1, refreshed);
            }
            writeErrorLine(
                `Router zero-downtime generation activation failed; keeping active generation ${currentStatus.activeGenerationId ?? "none"}: ${reason}`
            );
            return "failed";
        }
    };
    return activate(0, status);
}

/**
Build the Console artifact, letting the Usage stack reconciliation finish
first so the build failure stays the primary error.
*/
async function didBuildConsoleArtifact(dependencies: ServiceRestartDependencies, usageStackPromise?: Promise<boolean>): Promise<boolean> {
    try {
        dependencies.buildConsole();
        return true;
    } catch (error) {
        if (usageStackPromise) {
            try {
                await usageStackPromise;
            } catch {
                // Preserve the Console build failure as the primary error.
            }
        }
        writeErrorLine(`Console production build failed; the currently served build was preserved: ${errorText(error)}`);
        return false;
    }
}

/**
The outcome that asks the caller to restart the Router ingress.
*/
const RESTART_REQUIRED = "restart-required";

/**
Compare verified immutable ingress code, not worker generation IDs.
*/
export async function doesIngressReleaseNeedReplacement(
    status: IngressStatusResponse,
    publication: RuntimeWorkerRelease,
    publishedTree: RuntimeSourceTree
): Promise<boolean> {
    const running = status.ingressReleaseName;
    if (!running) return true; // migrate an owned ingress with no release identity
    if (running === publication.name) return false;
    if (!isRuntimeSourceGenerationName(running)) throw new Error("Invalid serving ingress release identity.");
    const root = path.dirname(publication.directory);
    const release = await resolveRuntimeWorkerRelease(root, path.join(root, running, RUNTIME_WORKER_ENTRY));
    if (release.name !== running) throw new Error("Serving ingress release identity changed.");
    const runningTree = await readVerifiedRuntimeRelease(release);
    return ingressRuntimeFingerprint(runningTree) !== ingressRuntimeFingerprint(publishedTree);
}

/**
Only the installer of a verified publication may request stable ingress
maintenance. Worker release differences alone are not a restart criterion.
*/
export async function assessRouterIngress(
    status: IngressStatusResponse,
    expectedSocket: string,
    expectedSharedStateSocket: string,
    isListening: (socket: string, timeoutMs: number) => Promise<boolean>
): Promise<"compatible" | "older-contract" | "newer-contract" | "socket-mismatch" | "socket-unavailable"> {
    const version = status.ingressContractVersion;
    const sharedVersion = status.sharedStateContractVersion;
    if (
        (typeof version === "number" && version > ROUTER_INGRESS_CONTRACT_VERSION) ||
        (typeof sharedVersion === "number" && sharedVersion > SHARED_ROUTER_STATE_CONTRACT_VERSION)
    )
        return "newer-contract";
    if (version !== ROUTER_INGRESS_CONTRACT_VERSION || sharedVersion !== SHARED_ROUTER_STATE_CONTRACT_VERSION) return "older-contract";
    const advertisedCapabilities = Array.isArray(status.sharedStateCapabilities) ? new Set(status.sharedStateCapabilities) : null;
    if (!advertisedCapabilities || SHARED_ROUTER_STATE_RPC_ACTIONS.some((action) => !advertisedCapabilities.has(action))) {
        return "older-contract";
    }
    if (status.xacpxSocketPath !== expectedSocket || status.sharedStateSocketPath !== expectedSharedStateSocket) return "socket-mismatch";
    const probes = await Promise.all([isListening(expectedSocket, 1000), isListening(expectedSharedStateSocket, 1000)]);
    return probes.every(Boolean) ? "compatible" : "socket-unavailable";
}

function plistPath(options: ServiceRestartOptions, label: ManagedServiceLabel): string {
    return path.join(options.home, "Library", "LaunchAgents", `${label}.plist`);
}

function servicePaths(
    options: ServiceRestartOptions,
    label: ManagedServiceLabel
): {
    readonly launcher: string;
    readonly hook: string;
    readonly legacyHook?: string;
} {
    const service = SERVICE_PATHS[label] as ManagedServicePaths & {
        readonly legacyExecutable?: readonly string[];
    };
    if (!service) throw new Error(`unknown managed service label: ${label}`);
    const root = service.root === "repository" ? options.repositoryRoot : options.codexHome;
    return {
        launcher: path.join(options.codexHome, "hooks", service.launcher),
        hook: path.join(root, ...service.executable),
        ...(service.legacyExecutable && {
            legacyHook: path.join(root, ...service.legacyExecutable)
        })
    };
}

interface ServiceOwnership {
    /**
  Path fragments that identify the process in its command line.
  */
    readonly commandLinePaths: readonly string[];
    /**
  Matchers for content-addressed release paths (`$CODEX_HOME/.src-<hash>/...`)
  that `run-autodev-model-router.sh` resolves via `realpath` before `exec`.
  */
    readonly commandLinePatterns: readonly RegExp[];
    /**
  The directory the service runs in, when it pins one.
  */
    readonly workingDirectory: string | null;
}

function escapeRegExp(value: string): string {
    return value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
}

function releasePathPatterns(codexHome: string, executables: readonly (readonly string[])[]): RegExp[] {
    const roots = new Set<string>([codexHome]);
    try {
        roots.add(realpathSync(codexHome));
    } catch {
        // Tests and unmaterialized homes may not exist on disk.
    }
    const patterns: RegExp[] = [];
    for (const executable of executables) {
        if (executable[0] !== RUNTIME_SOURCE_LINK || executable.length < 2) continue;
        const relative = executable.slice(1).join(path.sep);
        for (const root of roots) {
            const prefix = escapeRegExp(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
            patterns.push(new RegExp(String.raw`${prefix}\.src-[0-9a-f]{16}${escapeRegExp(`${path.sep}${relative}`)}(?:\s|$)`, "u"));
        }
    }
    return patterns;
}

/**
How a port holder is recognized as a process this runtime runs for a
label.

The Console matches its whole installation root rather than the launcher's
entry script alone: a dev session reaches Next.js through pnpm's bin shim
(`console/node_modules/.bin/../..`), so the launcher's exact path never
appears in its command line, and the Console would then look foreign to
every reaper and refuse to converge.
*/
function serviceOwnership(options: ServiceRestartOptions, label: ManagedServiceLabel): ServiceOwnership {
    if (label === CONSOLE_SERVICE_LABEL)
        return {
            commandLinePaths: [path.join(options.repositoryRoot, "console", "node_modules") + path.sep],
            commandLinePatterns: [],
            // The Console runs from the repository's console directory whether its
            // launchd job started it or a dev session did.
            workingDirectory: path.join(options.repositoryRoot, "console")
        };
    const service = SERVICE_PATHS[label] as ManagedServicePaths;
    const resolvedPaths = servicePaths(options, label);
    const executables = [service.executable, ...(service.legacyExecutable ? [service.legacyExecutable] : [])];
    return {
        commandLinePaths: [resolvedPaths.hook, ...(resolvedPaths.legacyHook ? [resolvedPaths.legacyHook] : [])],
        commandLinePatterns: service.root === "codex" ? releasePathPatterns(options.codexHome, executables) : [],
        workingDirectory: null
    };
}

/**
Whether a port holder is a process this runtime runs for the label.

The command line is the primary signal, but the process list is not
readable in every environment (sandboxes deny `ps`), so a service that
pins a working directory is recognized by that too. A holder that matches
neither signal belongs to someone else and is never stopped.
*/
function isOwnedServiceProcess(
    options: ServiceRestartOptions,
    label: ManagedServiceLabel,
    pid: number,
    dependencies: ServiceRestartDependencies
): boolean {
    const ownership = serviceOwnership(options, label);
    const commandLine = dependencies.commandLine(pid);
    if (
        commandLine &&
        (ownership.commandLinePaths.some((ownedPath) => commandLine.includes(ownedPath)) ||
            ownership.commandLinePatterns.some((pattern) => pattern.test(commandLine)))
    )
        return true;
    if (ownership.workingDirectory === null) return false;
    return dependencies.workingDirectory(pid) === ownership.workingDirectory;
}

function plistOwner(options: ServiceRestartOptions, dependencies: ServiceRestartDependencies): string | null {
    const filePath = plistPath(options, LABEL_MODEL_ROUTER);
    if (!dependencies.fileExists(filePath)) return null;
    const match = AUTH_TOKEN_PATTERN.exec(dependencies.readFile(filePath));
    return match?.[1] ?? null;
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message.trim() : String(error);
}

function didWaitForPortRelease(dependencies: ServiceRestartDependencies, port: number, pid: number, attempts: number): Promise<boolean> {
    // Each wait observes the same port, so the attempts are sequential.
    const didRelease = async (remaining: number): Promise<boolean> => {
        if (!(dependencies.listeningPids(port) ?? []).includes(pid)) return true;
        if (remaining <= 0) return false;
        await dependencies.sleep(REAP_DELAY_MS);
        return didRelease(remaining - 1);
    };
    return didRelease(attempts);
}

/**
Stop a process this CODEX_HOME's hook runs outside launchd, and wait until
it has let go of the port: bootstrapping while it still listens starts a
KeepAlive EADDRINUSE crash loop.
*/
function didReapUnmanaged(
    options: ServiceRestartOptions,
    label: ManagedServiceLabel,
    dependencies: ServiceRestartDependencies,
    pids: readonly number[] = dependencies.listeningPids(servicePort(options, label)) ?? []
): Promise<boolean> {
    // Each port holder is reaped in turn, and the next one is only reaped
    // after the previous one has let the port go.
    const didReapNext = async (remaining: readonly number[]): Promise<boolean> => {
        const [pid, ...rest] = remaining;
        if (pid === undefined) return true;
        const port = servicePort(options, label);
        if (!isOwnedServiceProcess(options, label, pid, dependencies)) {
            writeErrorLine(`port ${port} held by a process this installer does not own (pid ${pid}); ${label} not started`);
            return false;
        }
        writeErrorLine(`reaping unmanaged ${label} on port ${port} (pid ${pid})`);
        dependencies.kill(pid, "SIGTERM");
        if (!(await didWaitForPortRelease(dependencies, port, pid, REAP_TERM_ATTEMPTS))) {
            dependencies.kill(pid, "SIGKILL");
            if (!(await didWaitForPortRelease(dependencies, port, pid, REAP_KILL_ATTEMPTS))) {
                writeErrorLine(`pid ${pid} still holds port ${port}; ${label} not started`);
                return false;
            }
        }
        return didReapNext(rest);
    };
    return didReapNext(pids);
}

async function runDirectEnsures(options: ServiceRestartOptions, dependencies: ServiceRestartDependencies): Promise<number> {
    await Promise.resolve();
    const run = (script: string): number => dependencies.run("/bin/bash", [script]);
    if (run(path.join(options.repositoryRoot, "scripts", "ensure-autodev-model-router.sh")) !== 0) return 1;
    if (run(path.join(options.repositoryRoot, "scripts", "ensure-autodev-opencli-proxy.sh")) !== 0)
        writeErrorLine("bridge start failed: ensure-autodev-opencli-proxy.sh (router will route around it)");
    return 0;
}

function isOwnedService(options: ServiceRestartOptions, label: ManagedServiceLabel, jobDump: string): boolean {
    if (jobDump.includes(servicePaths(options, label).launcher)) return true;
    const hooks = path.join(options.codexHome, "hooks");
    return jobDump.includes(options.codexHome) || jobDump.includes(hooks);
}

interface JobState {
    readonly pid: number | null;
    readonly lastExitCode: number | null;
    readonly stderrPath: string | null;
}

function parseJobState(jobDump: string): JobState {
    const pid = JOB_PID_PATTERN.exec(jobDump)?.[1];
    const exit = JOB_LAST_EXIT_PATTERN.exec(jobDump)?.[1];
    return {
        pid: pid === undefined ? null : Number(pid),
        lastExitCode: exit === undefined ? null : Number(exit),
        stderrPath: JOB_STDERR_PATTERN.exec(jobDump)?.[1]?.trim() ?? null
    };
}

type ServiceCheck =
    | { readonly ready: true }
    | {
          readonly ready: false;
          readonly reason: string;
          readonly stderrPath: string | null;
      };

// Probing is an in-process HTTP request, but reading a job's state spawns
// `launchctl`: during an install, a steady stream of spawns measurably stalled
// the services' own launches (17s with a read every attempt against 7s with
// none), so the crash-loop check only runs every few attempts.
const JOB_STATE_EVERY_ATTEMPTS = 8;

/**
Why a job that never became ready is still trying.

A job that exits with the temporary-failure status is waiting for a
backend, and the report says so: the operator needs to know that the
service is not broken but late, and that the backend is what is missing.
*/
function retryingReason(job: JobState): string {
    if (job.lastExitCode !== SERVICE_TEMPORARY_FAILURE_EXIT_CODE) return "";
    return " (its last attempt stopped because a backend it reads did not answer)";
}

/**
A job that exited, and why it is not a crash loop.

A service that stops because a backend it reads has not come up yet exits
with the temporary-failure status, and launchd restarts it -- the job is on
its way up, not broken. Any exit with status 0 or another non-zero code in a
KeepAlive service means the process stopped immediately instead of serving,
and waiting out the readiness budget on it only delays the report.
*/
function crashLoop(job: JobState): ServiceCheck | null {
    if (job.lastExitCode === null || job.lastExitCode === SERVICE_TEMPORARY_FAILURE_EXIT_CODE) return null;
    return {
        ready: false,
        reason: job.lastExitCode === 0 ? "exited immediately with code 0 instead of staying up" : `exited with code ${job.lastExitCode}`,
        stderrPath: job.stderrPath
    };
}

function confirmOwner(dependencies: ServiceRestartDependencies, spec: ServiceSpec): ServiceCheck {
    if (spec.ownedPort === null) return { ready: true };
    const job = parseJobState(readLaunchdJobDump(dependencies, spec.label));
    const listeners = dependencies.listeningPids(spec.ownedPort) ?? [];
    if (job.pid !== null && listeners.includes(job.pid)) return { ready: true };
    return {
        ready: false,
        reason: `port ${spec.ownedPort} is served by pid ${listeners.join(", ") || "unknown"}, not the launchd job (pid ${job.pid ?? "none"})`,
        stderrPath: job.stderrPath
    };
}

/**
A freshly bootstrapped job has never exited, so any recorded exit code means
it is crash-looping under KeepAlive: report that as soon as it is seen
instead of waiting out the readiness budget on a process that will never
answer.
*/
function checkService(dependencies: ServiceRestartDependencies, options: ServiceRestartOptions, spec: ServiceSpec): Promise<ServiceCheck> {
    // Each attempt observes the same job, so the attempts are sequential.
    let controlApiFailure: string | null = null;
    const checkAttempt = async (currentAttempt: number): Promise<ServiceCheck> => {
        if (await dependencies.probe(spec.probe, spec.jsonBody)) {
            if (spec.label === LABEL_MODEL_ROUTER) {
                const controlApi = await dependencies.verifyControlApi();
                if (controlApi.kind === "incompatible") {
                    return {
                        ready: false,
                        reason: `Control API is incompatible: ${controlApi.reason}`,
                        stderrPath: null
                    };
                }
                if (controlApi.kind === "unavailable") {
                    controlApiFailure = controlApi.reason;
                } else {
                    return confirmOwner(dependencies, spec);
                }
            } else {
                return confirmOwner(dependencies, spec);
            }
        }
        const isLastAttempt = currentAttempt + 1 >= options.readyAttempts;
        if (isLastAttempt || currentAttempt % JOB_STATE_EVERY_ATTEMPTS === 0) {
            const job = parseJobState(readLaunchdJobDump(dependencies, spec.label));
            const crashed = crashLoop(job);
            if (crashed) return crashed;
            if (isLastAttempt)
                return {
                    ready: false,
                    reason:
                        controlApiFailure === null
                            ? `did not become ready within ${options.readyAttempts * options.readyDelayMs}ms${retryingReason(job)}`
                            : `Control API did not become compatible within ${options.readyAttempts * options.readyDelayMs}ms (${controlApiFailure})`,
                    stderrPath: job.stderrPath
                };
        }
        await dependencies.sleep(options.readyDelayMs);
        return checkAttempt(currentAttempt + 1);
    };
    return checkAttempt(0);
}

/**
Confirm every supervised service is up and owned by its launchd job.
*/
async function verifySupervisedServices(
    dependencies: ServiceRestartDependencies,
    options: ServiceRestartOptions,
    logOffsets: ReadonlyMap<ManagedServiceLabel, number> = new Map()
): Promise<number> {
    const specs = serviceSpecs(options);
    const checks = await Promise.all(specs.map((spec) => checkService(dependencies, options, spec)));
    let status = 0;
    for (const [index, check] of checks.entries()) {
        const spec = specs[index];
        if (!spec || check.ready) continue;
        writeErrorLine(`${spec.label} is not running: ${check.reason}${spec.required ? "" : " (router will route around it)"}`);
        if (check.stderrPath) {
            writeErrorLine(`  log: ${check.stderrPath}`);
            const afterByte = logOffsets.get(spec.label);
            const lines = dependencies.logTail(check.stderrPath, FAILURE_LOG_LINES, afterByte);
            if (afterByte !== undefined && lines.length === 0) {
                writeErrorLine("  | (no new log output since reload)");
            } else {
                for (const line of lines) writeErrorLine(`  | ${line}`);
            }
        }
        if (spec.required) status = 1;
    }
    return status;
}

function foreignOwnedHookResult(options: ServiceRestartOptions, owner: string | null): number | null {
    if (!owner || path.join(options.codexHome, "hooks") === path.join(owner, "hooks")) return null;
    writeErrorLine(`materialized into ${path.join(options.codexHome, "hooks")}; leaving the services under ${path.join(owner, "hooks")} alone.`);
    return 0;
}

function readLaunchdJobDump(dependencies: ServiceRestartDependencies, label: ManagedServiceLabel): string {
    try {
        return dependencies.launchd.print(label);
    } catch {
        /*
    treat as unavailable
    */
    }
    return "";
}

const ACTIVATION_FAILED = "activation-failed";

type ReloadResult = "ok" | "no-plist" | "failed" | typeof ACTIVATION_FAILED | "blocked" | "build-failed";

function foreignLabels(dependencies: ServiceRestartDependencies, options: ServiceRestartOptions): ManagedServiceLabel[] {
    return MANAGED_SERVICE_LABELS.filter(
        (label) => dependencies.launchd.isLoaded(label) && !isOwnedService(options, label, readLaunchdJobDump(dependencies, label))
    );
}

/**
The production build is published over the console port, so that port has
to belong to this runtime: free, held by the managed LaunchAgent, or held
by a Console process this runtime owns — a previous install's console, or
a dev session — which the reload path stops before it bootstraps the
managed job. A holder this runtime does not own is a hard stop, because
neither the build nor the restart may take its port.
*/
function isConsolePortSafeToPublish(options: ServiceRestartOptions, dependencies: ServiceRestartDependencies): boolean {
    const listeners = dependencies.listeningPids(options.consolePort);
    if (listeners === null) {
        writeErrorLine(`could not verify Console port ${options.consolePort}; refusing to replace its production build.`);
        return false;
    }
    if (listeners.length === 0) return true;

    if (dependencies.launchd.isLoaded(CONSOLE_SERVICE_LABEL)) {
        const job = parseJobState(readLaunchdJobDump(dependencies, CONSOLE_SERVICE_LABEL));
        const foreign = listeners.filter((pid) => pid !== job.pid && !isOwnedServiceProcess(options, CONSOLE_SERVICE_LABEL, pid, dependencies));
        if (foreign.length > 0) {
            writeErrorLine(`Console port ${options.consolePort} is not owned by its managed LaunchAgent; refusing to replace the build.`);
            return false;
        }
        return true;
    }

    const foreign = listeners.filter((pid) => !isOwnedServiceProcess(options, CONSOLE_SERVICE_LABEL, pid, dependencies));
    if (foreign.length > 0) {
        writeErrorLine(
            `Console port ${options.consolePort} is held by pid ${foreign.join(", ")} outside this AutoDev Console; refusing to replace the build. Stop it, or set AUTODEV_CONSOLE_PORT to a free port.`
        );
        return false;
    }
    return true;
}

async function reconcileBootstrappedRouter(dependencies: ServiceRestartDependencies, options: ServiceRestartOptions): Promise<ReloadResult> {
    const activate = dependencies.tryActivateRouterGeneration;
    if (!activate) return "ok";
    const attempts = Math.max(1, options.readyAttempts);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop -- only one cutover request may be in flight.
        const result = await activate(options);
        if (result === "activated") return "ok";
        if (result === RESTART_REQUIRED) {
            writeErrorLine(
                "Router ingress remains incompatible or its required IPC listener is unavailable after bootstrap; refusing another restart."
            );
            return ACTIVATION_FAILED;
        }
        if (result === "failed") return ACTIVATION_FAILED;
        if (attempt + 1 < attempts) {
            // eslint-disable-next-line no-await-in-loop -- wait between control-socket probes.
            await dependencies.sleep(options.readyDelayMs);
        }
    }
    writeErrorLine("The Router ingress control socket did not become ready for activation.");
    return ACTIVATION_FAILED;
}

/**
Replace a label's job: unload the old one, clear stray listeners, then
bootstrap. Every managed plist sets RunAtLoad, so bootstrap starts the
service; a following `kickstart -k` would kill that fresh instance
mid-startup and stall for launchd's ThrottleInterval before respawning it.
*/
async function reloadOneLabel(
    dependencies: ServiceRestartDependencies,
    options: ServiceRestartOptions,
    label: ManagedServiceLabel,
    logOffsets?: Map<ManagedServiceLabel, number>
): Promise<ReloadResult> {
    const plist = plistPath(options, label);
    if (!dependencies.fileExists(plist)) return "no-plist";
    if (label === LABEL_MODEL_ROUTER && dependencies.launchd.isLoaded(label) && dependencies.tryActivateRouterGeneration) {
        const activationOutcome = await dependencies.tryActivateRouterGeneration(options);
        if (activationOutcome === "activated") return "ok";
        if (activationOutcome === "failed") return ACTIVATION_FAILED;
        if (activationOutcome === RESTART_REQUIRED)
            writeErrorLine(
                "Automatically replacing the managed Router ingress to apply required supervisor maintenance. Existing sessions may lose their worker affinity."
            );
    }
    try {
        dependencies.launchd.bootout(label);
    } catch (error) {
        writeErrorLine(`could not unload ${label}: ${errorText(error)}`);
        return "failed";
    }
    if (!(await didReapUnmanaged(options, label, dependencies))) return "failed";
    if (logOffsets && dependencies.fileSize) {
        const stderrPath = readPlistStderrPath(dependencies, plist);
        if (stderrPath) {
            const size = dependencies.fileSize(stderrPath);
            logOffsets.set(label, size ?? 0);
        }
    }
    try {
        dependencies.launchd.enable(label);
        dependencies.launchd.bootstrap(plist);
    } catch (error) {
        writeErrorLine(`could not load ${label}: ${errorText(error)}`);
        return "failed";
    }
    return label === LABEL_MODEL_ROUTER ? reconcileBootstrappedRouter(dependencies, options) : "ok";
}

/**
Wait for the service another one depends on to be serving, so a dependent
is never bootstrapped against an API that is not there yet.

The Console has two dependencies. The Model Router serves the Control API
the Console reads, and the OpenLIT + ClickHouse stack serves the Usage
contract the Console's launcher verifies before it serves a single page.
Both are checked here, because a dependency that is not there yet is a
reason to wait, not a reason to start the dependent and let it fail.
*/
async function awaitDependency(
    dependencies: ServiceRestartDependencies,
    options: ServiceRestartOptions,
    label: ManagedServiceLabel,
    usageStackPromise?: Promise<boolean>
): Promise<ServiceCheck> {
    const dependency = SERVICE_DEPENDENCIES[label];
    const spec = dependency === undefined ? undefined : serviceSpecs(options).find((candidate) => candidate.label === dependency);
    const [usageReady, dependencyCheck] = await Promise.all([
        label === CONSOLE_SERVICE_LABEL ? (usageStackPromise ?? dependencies.ensureUsageStack()) : Promise.resolve(true),
        spec === undefined ? Promise.resolve<ServiceCheck>({ ready: true }) : checkService(dependencies, options, spec)
    ]);
    if (!usageReady) {
        return {
            ready: false,
            reason: "the OpenLIT and ClickHouse Usage services are not serving",
            stderrPath: null
        };
    }
    if (dependency !== undefined && !dependencyCheck.ready) {
        writeErrorLine(
            `${dependency} is not running: ${dependencyCheck.reason}; ${label} was not reloaded because it reads the Model Router's Control API`
        );
    }
    return dependencyCheck;
}

function didEnsureConsoleBuildBeforeLaunch(dependencies: ServiceRestartDependencies, options: ServiceRestartOptions): boolean {
    const buildIdPath = path.join(options.repositoryRoot, "console", ".next", "BUILD_ID");
    if (dependencies.fileExists(buildIdPath)) return true;
    writeErrorLine(`Console build artifact missing at ${buildIdPath}; building staged Console artifact before launch.`);
    try {
        dependencies.buildConsole();
    } catch (error) {
        writeErrorLine(`Console production build failed before launch: ${errorText(error)}`);
        return false;
    }
    if (!dependencies.fileExists(buildIdPath)) {
        writeErrorLine(`Console build completed without producing ${buildIdPath}; ${CONSOLE_SERVICE_LABEL} was not reloaded.`);
        return false;
    }
    return true;
}

function reloadLabels(
    dependencies: ServiceRestartDependencies,
    options: ServiceRestartOptions,
    index = 0,
    results: ReloadResult[] = [],
    logOffsets?: Map<ManagedServiceLabel, number>,
    usageStackPromise?: Promise<boolean>
): Promise<ReloadResult[]> {
    // Each label is reloaded in turn, and the next one waits for the previous
    // one to settle.
    const reloadNext = async (
        currentIndex: number,
        currentResults: ReloadResult[],
        currentLogOffsets?: Map<ManagedServiceLabel, number>,
        currentUsageStackPromise?: Promise<boolean>
    ): Promise<ReloadResult[]> => {
        const label = MANAGED_SERVICE_LABELS[currentIndex];
        if (label === undefined) return currentResults;
        // Reconcile the Usage stack concurrently with reloading the Model Router
        // and OpenCLI proxy so it is ready by the time the Console needs it.
        const activeUsageStackPromise =
            currentUsageStackPromise ?? (MANAGED_SERVICE_LABELS.includes(CONSOLE_SERVICE_LABEL) ? dependencies.ensureUsageStack() : undefined);
        const dependency = await awaitDependency(dependencies, options, label, activeUsageStackPromise);
        if (!dependency.ready) {
            writeErrorLine(`${label} was not reloaded: ${dependency.reason}.`);
            currentResults.push("blocked");
            return currentResults;
        }
        if (label === CONSOLE_SERVICE_LABEL && !didEnsureConsoleBuildBeforeLaunch(dependencies, options)) {
            currentResults.push("build-failed");
            return currentResults;
        }
        currentResults.push(await reloadOneLabel(dependencies, options, label, currentLogOffsets));
        return reloadNext(currentIndex + 1, currentResults, currentLogOffsets, activeUsageStackPromise);
    };
    return reloadNext(index, results, logOffsets, usageStackPromise);
}

export async function restartServices(
    options: ServiceRestartOptions = resolveServiceRestartOptions(),
    dependencies: ServiceRestartDependencies = defaultDependencies(options)
): Promise<number> {
    const owner = plistOwner(options, dependencies);
    const foreignOwnerResult = foreignOwnedHookResult(options, owner);
    if (foreignOwnerResult !== null) return foreignOwnerResult;

    if (!dependencies.commandAvailable("launchctl")) {
        writeErrorLine("launchctl unavailable (sandbox?); starting bridges through the direct ensure-hook path.");
        const status = await runDirectEnsures(options, dependencies);
        if (status !== 0) return status;
        writeErrorLine("the Console service cannot be safely restarted without launchd; start its managed LaunchAgent before serving traffic.");
        return 1;
    }
    const foreign = foreignLabels(dependencies, options);
    if (foreign.length > 0) {
        for (const label of foreign) writeErrorLine(`loaded ${label} belongs to another runtime; leaving it alone.`);
        writeErrorLine("another AutoDev runtime owns one or more labels; leaving all active services untouched.");
        return 0;
    }
    const consolePlist = plistPath(options, CONSOLE_SERVICE_LABEL);
    const consoleLauncher = servicePaths(options, CONSOLE_SERVICE_LABEL).launcher;
    if (!dependencies.fileExists(consolePlist) || !dependencies.fileExists(consoleLauncher)) {
        writeErrorLine("the managed Console LaunchAgent and launcher must be materialized before publishing a production build.");
        return 1;
    }
    if (!isConsolePortSafeToPublish(options, dependencies)) return 1;
    // Start Usage stack reconciliation before the synchronous Console build so
    // `scripts/openlit/up.sh` runs in its own OS process concurrently with
    // `next build` instead of waiting until the build finishes.
    const usageStackPromise = MANAGED_SERVICE_LABELS.includes(CONSOLE_SERVICE_LABEL) ? dependencies.ensureUsageStack() : undefined;
    if (!(await didBuildConsoleArtifact(dependencies, usageStackPromise))) return 1;
    const logOffsets = new Map<ManagedServiceLabel, number>();
    const results = await reloadLabels(dependencies, options, 0, [], logOffsets, usageStackPromise);
    if (results.includes("build-failed") || results.includes(ACTIVATION_FAILED)) return 1;
    const blockedLabels = MANAGED_SERVICE_LABELS.filter((_label, index) => results[index] === "blocked");
    if (blockedLabels.length > 0) {
        writeErrorLine(`${blockedLabels.join(", ")} was not reloaded because a service it depends on is not serving.`);
        return 1;
    }
    const failedLabels = MANAGED_SERVICE_LABELS.filter((_label, index) => results[index] === "failed");
    if (failedLabels.length > 0) {
        writeErrorLine(`launchd could not load ${failedLabels.join(", ")}; starting bridges through the direct ensure-hook path.`);
        const status = await runDirectEnsures(options, dependencies);
        if (status !== 0) return status;
        if (failedLabels.includes(CONSOLE_SERVICE_LABEL)) return 1;
        return status;
    }
    writeErrorLine("Runtime services supervised by launchd (KeepAlive; survive restart/crash/sleep).");
    return verifySupervisedServices(dependencies, options, logOffsets);
}

function reportServiceRestartFailure(error: unknown): void {
    writeErrorLine(`service-restart: ${errorMessage(error)}`);
    process.exitCode = 1;
}

async function runEntryPoint(): Promise<void> {
    try {
        process.exitCode = await restartServices();
    } catch (error) {
        reportServiceRestartFailure(error);
    }
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint();
}
