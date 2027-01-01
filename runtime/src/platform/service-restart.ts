import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
    type ClientAddressPort,
    type DurationMs,
    resolveBoundedInteger,
    resolveDurationMs,
    resolveServiceHost,
    resolveServicePort,
    serviceEndpointUrl
} from "@simulatorlife/autodev-core";
import { type BoundedLogTailResult, formatBoundedLogTailCoverageNote, readBoundedLogTail } from "@simulatorlife/autodev-data/files";
import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";
import { resolveCommandOnPath } from "@simulatorlife/autodev-runtime/shared/executables";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import {
    activateIngressGeneration,
    generationIdForRelease,
    type IngressStatusResponse,
    queryIngressMaintenance,
    queryIngressStatus,
    readIngressControlSecret,
    requestIngressMaintenance,
    ROUTER_INGRESS_CONTRACT_VERSION,
    routerSharedStateSocketPath,
    SHARED_ROUTER_STATE_CONTRACT_VERSION,
    SHARED_ROUTER_STATE_RPC_ACTIONS
} from "@simulatorlife/autodev-runtime/shared/router-ingress-client";
import { SERVICE_TEMPORARY_FAILURE_EXIT_CODE } from "@simulatorlife/autodev-runtime/shared/service-lifecycle";

import { LABEL_OPENCLI_PROXY, queryOpencliMaintenance, requestOpencliMaintenance } from "../shared/opencli-maintenance.ts";
import {
    type Observation,
    observeProcessCommandLine,
    observeProcessStart,
    observeTcpListeners,
    observeWorkingDirectory
} from "../shared/os-observation.ts";
import { readEnvironmentFileValue } from "../shared/runtime-secrets.ts";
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
import { LABEL_AUTODEV_CONSOLE as CONSOLE_SERVICE_LABEL } from "./console-ensure.ts";
import { BRIDGE_ROUTER_AUTH_VARIABLES, ingressControlSocketPath } from "./install-state.ts";
import { LaunchdClient } from "./macos/launchd.ts";
import { drainOpencliProxy } from "./opencli-maintenance.ts";
import { drainRouterIngress, type ServiceDrainLease, type ServiceDrainOutcome } from "./router-maintenance.ts";
import { ingressRuntimeFingerprint } from "./runtime-module-closure.ts";
import { RUNTIME_SOURCE_LINK } from "./runtime-source-generation.ts";
import { sleep } from "./sleep.ts";
import { ensureUsageStack } from "./usage-stack.ts";

const AUTH_TOKEN_PATTERN = /<key>CODEX_HOME<\/key>\s*<string>([^<]+)<\/string>/u;
const JOB_PID_PATTERN = /^\tpid = (\d+)$/mu;
const JOB_LAST_EXIT_PATTERN = /^\tlast exit code = (\d+)/mu;
const JOB_STDERR_PATTERN = /^\tstderr path = (.+)$/mu;

export const LABEL_MODEL_ROUTER = "com.codex.model-router";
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
    readonly consolePort: ClientAddressPort;
    readonly readyAttempts: number;
    readonly readyDelayMs: DurationMs;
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
    readonly logTail: (filePath: string, lines: number, afterByte?: number) => BoundedLogTailResult;
    readonly commandAvailable: (command: string) => boolean;
    readonly buildConsole: () => void;
    /**
  GET the URL, or POST `jsonBody` as JSON when one is given.
  */
    readonly probe: (url: string, jsonBody?: string) => Promise<boolean>;
    readonly sleep: (ms: number) => Promise<void>;
    readonly run: (command: string, arguments_: readonly string[], input?: string, environment?: NodeJS.ProcessEnv) => number;
    /**
  Every process listening on the port. An empty list is observed absence;
  an unavailable observation is never read as a free port.
  */
    readonly listeningPids: (port: number) => Observation<readonly number[]>;
    readonly commandLine: (pid: number) => Observation<string | null>;
    readonly processStart: (pid: number) => Observation<string | null>;
    /**
  The process's current working directory, when it can be observed.
  */
    readonly workingDirectory: (pid: number) => Observation<string | null>;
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
  The CLI composition supplies this domain policy before the Console is bootstrapped.
  */
    readonly verifyControlApi: () => Promise<RouterControlApiReadiness>;
    /**
  Attempt zero-downtime generation activation against an already-running Router ingress.
  Returns `"activated"` (generation cut over or already active), `"unavailable"`
  (control endpoint unavailable), `"restart-required"` (verified publication
  needs ingress repair), or `"failed"` (unsafe or failed activation).
  */
    readonly tryActivateRouterGeneration?: (options: ServiceRestartOptions) => Promise<"activated" | "unavailable" | "restart-required" | "failed">;
    /**
  Ask the running Router ingress to prove, and hold the proof, that replacing
  it would lose no owned work.
  */
    readonly drainRouterIngress: (options: ServiceRestartOptions) => Promise<ServiceDrainOutcome>;
    /**
  Ask the running OpenCLI browser service to close itself to new turns, which
  it does only while none is running.
  */
    readonly drainOpencliProxy: (options: ServiceRestartOptions) => Promise<ServiceDrainOutcome>;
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
            probe: serviceEndpointUrl(resolveServiceHost(undefined, "127.0.0.1", "Console host"), options.consolePort, "/api/health"),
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
        consolePort: resolveServicePort(environment.AUTODEV_CONSOLE_PORT, {
            kind: "client-address",
            name: "AUTODEV_CONSOLE_PORT",
            fallback: 3300
        }),
        readyAttempts: resolveBoundedInteger(environment.AUTODEV_SERVICE_READY_ATTEMPTS, {
            name: "AUTODEV_SERVICE_READY_ATTEMPTS",
            fallback: DEFAULT_ATTEMPTS,
            minimum: 1,
            maximum: 10_000
        }),
        readyDelayMs: resolveDurationMs(environment.AUTODEV_SERVICE_READY_DELAY_MS, {
            name: "AUTODEV_SERVICE_READY_DELAY_MS",
            fallback: DEFAULT_DELAY_MS,
            maximum: 2_147_483_647
        })
    };
}

const PLIST_STDERR_PATTERN = /<key>StandardErrorPath<\/key>\s*<string>([^<]+)<\/string>/u;

function readPlistStderrPath(dependencies: ServiceRestartDependencies, plistFilePath: string): string | null {
    const content = dependencies.readFile(plistFilePath);
    const match = PLIST_STDERR_PATTERN.exec(content);
    return match?.[1]?.trim() || null;
}

function readLogTail(filePath: string, lines: number, afterByte?: number): BoundedLogTailResult {
    return readBoundedLogTail(filePath, {
        maxLines: lines,
        maxBytes: LOG_TAIL_BYTES,
        afterByte
    });
}

/**
Create platform service dependencies with the Control API readiness policy supplied by the Runtime composition.
*/
export function createDefaultServiceRestartDependencies(
    options: ServiceRestartOptions,
    verifyControlApi: ServiceRestartDependencies["verifyControlApi"]
): ServiceRestartDependencies {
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
        listeningPids: observeTcpListeners,
        commandLine: observeProcessCommandLine,
        processStart: observeProcessStart,
        workingDirectory: observeWorkingDirectory,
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
        verifyControlApi,
        drainRouterIngress: (restartOptions) => {
            const controlSocket = ingressControlSocketPath(restartOptions.codexHome);
            const token = readIngressControlSecret(restartOptions.codexHome);
            if (!token) return Promise.resolve({ refusal: "the Router control secret is unavailable" });
            return drainRouterIngress({
                query: () => queryIngressMaintenance(controlSocket, token),
                request: (action, request) => requestIngressMaintenance(controlSocket, token, action, request),
                sleep
            });
        },
        drainOpencliProxy: (restartOptions) => {
            const token = readEnvironmentFileValue(path.join(restartOptions.codexHome, ".env"), BRIDGE_ROUTER_AUTH_VARIABLES.opencli);
            if (!token) return Promise.resolve({ refusal: "the OpenCLI service credential is unavailable", isUnanswered: true });
            const baseUrl = `http://127.0.0.1:${SERVICE_PORTS[LABEL_OPENCLI_PROXY]}`;
            return drainOpencliProxy({
                query: () => queryOpencliMaintenance(baseUrl, token),
                request: (action, claim) => requestOpencliMaintenance(baseUrl, token, action, claim)
            });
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
                writeErrorLine(`Cannot verify the serving Router release; supervisor maintenance is required: ${errorText(error)}`);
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
export function doesIngressReleaseNeedReplacement(
    status: IngressStatusResponse,
    publication: RuntimeWorkerRelease,
    publishedTree: RuntimeSourceTree
): Promise<boolean> {
    if (status.ingressReleaseName === publication.name) return Promise.resolve(false);
    return doesServingIngressDiffer(status, path.dirname(publication.directory), publishedTree);
}

/**
Whether the serving ingress runs other code than `tree` would give it. `root`
holds the published releases; `tree` need not be published yet.
*/
export async function doesServingIngressDiffer(status: IngressStatusResponse, root: string, tree: RuntimeSourceTree): Promise<boolean> {
    const running = status.ingressReleaseName;
    if (!running) return true; // migrate an owned ingress with no release identity
    if (!isRuntimeSourceGenerationName(running)) throw new Error("Invalid serving ingress release identity.");
    const release = await resolveRuntimeWorkerRelease(root, path.join(root, running, RUNTIME_WORKER_ENTRY));
    if (release.name !== running) throw new Error("Serving ingress release identity changed.");
    const runningTree = await readVerifiedRuntimeRelease(release);
    return ingressRuntimeFingerprint(runningTree) !== ingressRuntimeFingerprint(tree);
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
function proveOwnedServiceProcess(
    options: ServiceRestartOptions,
    label: ManagedServiceLabel,
    pid: number,
    dependencies: ServiceRestartDependencies
): { readonly start: string } | null {
    const startBefore = dependencies.processStart(pid);
    if (startBefore.status !== "observed" || startBefore.value === null) return null;

    const ownership = serviceOwnership(options, label);
    const commandLine = dependencies.commandLine(pid);
    const observedCommandLine = commandLine.status === "observed" ? commandLine.value : null;
    const matchesCommandLine =
        observedCommandLine !== null &&
        (ownership.commandLinePaths.some((ownedPath) => observedCommandLine.includes(ownedPath)) ||
            ownership.commandLinePatterns.some((pattern) => pattern.test(observedCommandLine)));
    const workingDirectory = ownership.workingDirectory === null ? null : dependencies.workingDirectory(pid);
    const isMatchesWorkingDirectory = workingDirectory?.status === "observed" && workingDirectory.value === ownership.workingDirectory;
    if (!matchesCommandLine && !isMatchesWorkingDirectory) return null;

    // The command line/cwd observation and the start identity must describe
    // the same PID incarnation. A mismatch is a reuse race, not ownership.
    const startAfter = dependencies.processStart(pid);
    return startAfter.status === "observed" && startAfter.value === startBefore.value ? { start: startBefore.value } : null;
}

function isOwnedServiceProcess(
    options: ServiceRestartOptions,
    label: ManagedServiceLabel,
    pid: number,
    dependencies: ServiceRestartDependencies
): boolean {
    return proveOwnedServiceProcess(options, label, pid, dependencies) !== null;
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

/**
The listeners of a port, or null when they could not be observed.
*/
function observedListeners(dependencies: ServiceRestartDependencies, port: number): readonly number[] | null {
    const observation = dependencies.listeningPids(port);
    return observation.status === "observed" ? observation.value : null;
}

function didWaitForPortRelease(dependencies: ServiceRestartDependencies, port: number, pid: number, attempts: number): Promise<boolean> {
    // Each wait observes the same port, so the attempts are sequential.
    const didRelease = async (remaining: number): Promise<boolean> => {
        // Released only when the port was observed without this pid; an
        // unobserved port is not known to be free.
        const listeners = dependencies.listeningPids(port);
        if (listeners.status === "observed" && !listeners.value.includes(pid)) return true;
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
function didReapUnmanaged(options: ServiceRestartOptions, label: ManagedServiceLabel, dependencies: ServiceRestartDependencies): Promise<boolean> {
    const pids = observedListeners(dependencies, servicePort(options, label));
    if (pids === null) {
        writeErrorLine(`could not observe the listeners on port ${servicePort(options, label)}; ${label} not started`);
        return Promise.resolve(false);
    }
    // Each port holder is reaped in turn, and the next one is only reaped
    // after the previous one has let the port go.
    const didReapNext = async (remaining: readonly number[]): Promise<boolean> => {
        const [pid, ...rest] = remaining;
        const port = servicePort(options, label);
        if (pid === undefined) {
            const remainingListeners = observedListeners(dependencies, port);
            if (remainingListeners?.length === 0) return true;
            writeErrorLine(`could not verify that port ${port} is clear; ${label} not started`);
            return false;
        }
        const owned = proveOwnedServiceProcess(options, label, pid, dependencies);
        if (owned === null) {
            writeErrorLine(`port ${port} held by a process this installer does not own or cannot verify (pid ${pid}); ${label} not started`);
            return false;
        }
        const beforeTerm = proveOwnedServiceProcess(options, label, pid, dependencies);
        if (beforeTerm === null || beforeTerm.start !== owned.start) {
            writeErrorLine(`pid ${pid} changed identity before it could be stopped; ${label} not started`);
            return false;
        }
        writeErrorLine(`reaping unmanaged ${label} on port ${port} (pid ${pid})`);
        dependencies.kill(pid, "SIGTERM");
        if (!(await didWaitForPortRelease(dependencies, port, pid, REAP_TERM_ATTEMPTS))) {
            const beforeKill = proveOwnedServiceProcess(options, label, pid, dependencies);
            if (beforeKill === null || beforeKill.start !== owned.start) {
                writeErrorLine(`pid ${pid} changed identity before escalation; ${label} not started`);
                return false;
            }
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

function runDirectEnsures(options: ServiceRestartOptions, dependencies: ServiceRestartDependencies, labels: readonly ManagedServiceLabel[]): number {
    const run = (script: string): number => dependencies.run("/bin/bash", [path.join(options.repositoryRoot, "scripts", script)]);
    if (labels.includes(LABEL_MODEL_ROUTER) && run("ensure-autodev-model-router.sh") !== 0) return 1;
    if (labels.includes(LABEL_OPENCLI_PROXY) && run("ensure-autodev-opencli-proxy.sh") !== 0)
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
function crashLoop(job: JobState, priorPid: number | undefined): ServiceCheck | null {
    // A process that was already running before this restart did not exit: the
    // recorded exit belongs to its predecessor.
    if (job.pid !== null && job.pid === priorPid) return null;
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
    const observation = dependencies.listeningPids(spec.ownedPort);
    const listeners = observation.status === "observed" ? observation.value : [];
    if (job.pid !== null && listeners.length === 1 && listeners[0] === job.pid) return { ready: true };
    return {
        ready: false,
        reason:
            observation.status === "observed"
                ? `port ${spec.ownedPort} is served by pid ${listeners.join(", ") || "unknown"}, not the launchd job (pid ${job.pid ?? "none"})`
                : `the listeners on port ${spec.ownedPort} could not be observed (${observation.failure})`,
        stderrPath: job.stderrPath
    };
}

/**
A freshly bootstrapped job has never exited, so any recorded exit code means
it is crash-looping under KeepAlive: report that as soon as it is seen
instead of waiting out the readiness budget on a process that will never
answer.
*/
function checkService(
    dependencies: ServiceRestartDependencies,
    options: ServiceRestartOptions,
    spec: ServiceSpec,
    priorPids: PriorPids
): Promise<ServiceCheck> {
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
            const crashed = crashLoop(job, priorPids.get(spec.label));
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

function writeFailureLogTail(dependencies: ServiceRestartDependencies, stderrPath: string, afterByte: number | undefined): void {
    writeErrorLine(`  log: ${stderrPath}`);
    const tail = dependencies.logTail(stderrPath, FAILURE_LOG_LINES, afterByte);
    const coverageNote = formatBoundedLogTailCoverageNote(tail.coverage);
    if (afterByte !== undefined && tail.lines.length === 0 && tail.coverage.status === "complete") {
        writeErrorLine("  | (no new log output since reload)");
        return;
    }
    if (coverageNote) writeErrorLine(`  | ${coverageNote}`);
    for (const line of tail.lines) writeErrorLine(`  | ${line}`);
}

/**
Confirm every supervised service is up and owned by its launchd job.
*/
async function verifySupervisedServices(
    dependencies: ServiceRestartDependencies,
    options: ServiceRestartOptions,
    priorPids: PriorPids,
    logOffsets: ReadonlyMap<ManagedServiceLabel, number>
): Promise<number> {
    const specs = serviceSpecs(options);
    const checks = await Promise.all(specs.map((spec) => checkService(dependencies, options, spec, priorPids)));
    let status = 0;
    for (const [index, check] of checks.entries()) {
        const spec = specs[index];
        if (!spec || check.ready) continue;
        writeErrorLine(`${spec.label} is not running: ${check.reason}${spec.required ? "" : " (router will route around it)"}`);
        if (check.stderrPath) {
            writeFailureLogTail(dependencies, check.stderrPath, logOffsets.get(spec.label));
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

type ReloadResult = "ok" | "preserved" | "outdated" | "no-plist" | "failed" | typeof ACTIVATION_FAILED | "blocked" | "build-failed";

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
    const listeners = observedListeners(dependencies, options.consolePort);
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
Wait until the process that held the lease was observed gone. Its successor
must not start beside it.
*/
async function didProcessExit(dependencies: ServiceRestartDependencies, pid: number, start: string, attempts: number): Promise<boolean> {
    for (let remaining = attempts; remaining >= 0; remaining -= 1) {
        const current = dependencies.processStart(pid);
        if (current.status === "observed" && current.value !== start) return true;
        // eslint-disable-next-line no-await-in-loop -- each observation follows the previous wait.
        if (remaining > 0) await dependencies.sleep(REAP_DELAY_MS);
    }
    return false;
}

/**
The start identity of the process a planned stop may act on, or null.

The lease's own process answers the confirmation; the start identity observed
on both sides of it, and the owner check between them, tie that answer to the
one process the service manager or port shows now. Nothing is awaited after the
last observation, so the caller acts on it at once.
*/
async function confirmedOwnerStart(
    dependencies: ServiceRestartDependencies,
    lease: ServiceDrainLease,
    isOwner: () => boolean
): Promise<string | null> {
    const before = dependencies.processStart(lease.pid);
    if (before.status !== "observed" || before.value === null || !(await lease.confirm()) || !isOwner()) return null;
    const after = dependencies.processStart(lease.pid);
    return after.status === "observed" && after.value === before.value ? before.value : null;
}

/**
The process launchd runs for a label, null when it runs none, or `unobserved`
when the job is loaded but cannot be read.
*/
function observedJobPid(dependencies: ServiceRestartDependencies, label: ManagedServiceLabel): number | null | "unobserved" {
    if (!dependencies.launchd.isLoaded(label)) return null;
    const dump = readLaunchdJobDump(dependencies, label);
    return dump.trim() === "" ? "unobserved" : parseJobState(dump).pid;
}

type PriorPids = ReadonlyMap<ManagedServiceLabel, number>;

/**
The processes launchd already runs before a restart touches any of them.
*/
function observePriorPids(dependencies: ServiceRestartDependencies): PriorPids {
    const pids = new Map<ManagedServiceLabel, number>();
    for (const label of MANAGED_SERVICE_LABELS) {
        const pid = observedJobPid(dependencies, label);
        if (typeof pid === "number") pids.set(label, pid);
    }
    return pids;
}

/**
Unload a job only while its process holds a drain it confirms again right
before the unload, and only when launchd's job is that same process. Anything
unobserved or changed releases the drain and leaves the job running.
*/
async function didRetireDrainedJob(
    dependencies: ServiceRestartDependencies,
    label: ManagedServiceLabel,
    outcome: ServiceDrainOutcome
): Promise<boolean> {
    if ("refusal" in outcome) {
        writeErrorLine(`${label} was not drained; preserving the running service: ${outcome.refusal}.`);
        return false;
    }
    const { lease } = outcome;
    const start = await confirmedOwnerStart(dependencies, lease, () => observedJobPid(dependencies, label) === lease.pid);
    if (start === null) {
        await lease.release();
        writeErrorLine(`The drained ${label} is not verifiably the process launchd runs; preserving the running service.`);
        return false;
    }
    try {
        dependencies.launchd.bootout(label);
    } catch (error) {
        // A failed unload may still be under way; only the drain can say
        // whether that process goes on serving.
        await lease.release();
        writeErrorLine(`could not unload ${label} after its drain: ${errorText(error)}`);
        return false;
    }
    return didDrainedOwnerExit(dependencies, label, lease.pid, start);
}

async function didDrainedOwnerExit(
    dependencies: ServiceRestartDependencies,
    label: ManagedServiceLabel,
    pid: number,
    start: string
): Promise<boolean> {
    if (await didProcessExit(dependencies, pid, start, REAP_TERM_ATTEMPTS)) {
        writeErrorLine(`${label} retired after a verified drain.`);
        return true;
    }
    writeErrorLine(`The drained ${label} was told to stop but has not exited; not starting a replacement beside it.`);
    return false;
}

/**
Stop a drained service that runs outside launchd. It is asked to stop and never
killed: the drain covers an orderly exit, not one that outlives it.
*/
async function didRetireDrainedListener(
    dependencies: ServiceRestartDependencies,
    options: ServiceRestartOptions,
    label: ManagedServiceLabel,
    lease: ServiceDrainLease
): Promise<boolean> {
    const port = servicePort(options, label);
    const isSoleOwner = (): boolean => {
        const listeners = observedListeners(dependencies, port);
        return (
            listeners?.length === 1 &&
            listeners[0] === lease.pid &&
            observedJobPid(dependencies, label) === null &&
            isOwnedServiceProcess(options, label, lease.pid, dependencies)
        );
    };
    // A loaded job with no process would start beside the one being stopped.
    // Unloading it takes time, so the owner is confirmed again before the stop.
    const isJobClear = (await confirmedOwnerStart(dependencies, lease, isSoleOwner)) !== null && didUnloadJob(dependencies, label);
    const start = isJobClear ? await confirmedOwnerStart(dependencies, lease, isSoleOwner) : null;
    if (start === null) {
        await lease.release();
        writeErrorLine(`The drained ${label} is not verifiably the only process on its port; preserving it.`);
        return false;
    }
    dependencies.kill(lease.pid, "SIGTERM");
    if (!(await didDrainedOwnerExit(dependencies, label, lease.pid, start))) return false;
    if (observedListeners(dependencies, port)?.length === 0) return true;
    writeErrorLine(`could not verify that port ${port} is clear; ${label} not started`);
    return false;
}

function didUnloadJob(dependencies: ServiceRestartDependencies, label: ManagedServiceLabel): boolean {
    try {
        dependencies.launchd.bootout(label);
        return true;
    } catch (error) {
        writeErrorLine(`could not unload ${label}: ${errorText(error)}`);
        return false;
    }
}

/**
Clear the way for a new OpenCLI browser service. A process that may hold
browser turns, launchd's or a detached fallback, is stopped only while it
holds its own drain; otherwise it goes on serving. launchd's own service
replaces itself once idle, so a busy one is merely `preserved`; one that gave
no usable answer may never do so and is `outdated`.
*/
async function clearOpencliProxy(
    dependencies: ServiceRestartDependencies,
    options: ServiceRestartOptions
): Promise<"clear" | "preserved" | "outdated"> {
    const label = LABEL_OPENCLI_PROXY;
    // The job is read last: one that started meanwhile may not listen yet.
    const isPortFree = observedListeners(dependencies, servicePort(options, label))?.length === 0;
    const jobPid = observedJobPid(dependencies, label);
    if (isPortFree && jobPid === null) return didUnloadJob(dependencies, label) ? "clear" : "preserved";
    const outcome = await dependencies.drainOpencliProxy(options);
    const isRetired =
        jobPid !== null || "refusal" in outcome
            ? await didRetireDrainedJob(dependencies, label, outcome)
            : await didRetireDrainedListener(dependencies, options, label, outcome.lease);
    if (isRetired) return "clear";
    if (jobPid === null) return "preserved";
    if ("refusal" in outcome && outcome.isUnanswered) return "outdated";
    writeErrorLine(`${label} still runs the code it started with; it restarts on the installed release once it is idle.`);
    return "preserved";
}

/**
Prepare a Router reload without ever terminating an ingress that has not
proved itself drained. A null result permits a cold bootstrap, not reaping.
*/
async function prepareRouterReload(dependencies: ServiceRestartDependencies, options: ServiceRestartOptions): Promise<ReloadResult | null> {
    if (dependencies.launchd.isLoaded(LABEL_MODEL_ROUTER)) {
        const activationOutcome = (await dependencies.tryActivateRouterGeneration?.(options)) ?? "unavailable";
        if (activationOutcome === "activated") return "ok";
        if (activationOutcome === "unavailable") {
            writeErrorLine(
                "Ingress control could not be verified; preserving the running Router ingress because its owned work cannot be proved settled. Complete active work before an operator-coordinated replacement, then rerun installation."
            );
        }
        // Neither a failed activation nor an unreachable ingress is permission
        // to stop it: delegated work can outlast every observed HTTP request.
        if (activationOutcome !== RESTART_REQUIRED) return ACTIVATION_FAILED;
        const drain = await dependencies.drainRouterIngress(options);
        if (!(await didRetireDrainedJob(dependencies, LABEL_MODEL_ROUTER, drain))) {
            writeErrorLine(
                "The published release needs a new Router ingress, so this installation is not in service yet. Resolve the reason above, then run the installation again; do not stop the Router while its work is unverified."
            );
            return ACTIVATION_FAILED;
        }
    }
    // A cold bootstrap needs no bootout or reclaim. Even an owned listener
    // outside launchd may be a live ingress with active child executions.
    const listeners = observedListeners(dependencies, servicePort(options, LABEL_MODEL_ROUTER));
    if (listeners === null || listeners.length > 0) {
        writeErrorLine("Router listener is present or cannot be verified absent; preserving possible live work, not starting a replacement.");
        return ACTIVATION_FAILED;
    }
    return null;
}

/**
For the Router use protected activation or a cold bootstrap, and replace the
OpenCLI service only once it is drained. The Console owns no work, so its old
job and owned stray listeners are simply cleared. Every managed plist sets
RunAtLoad, so bootstrap starts the service; a following `kickstart -k` would kill that fresh instance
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
    if (label === LABEL_MODEL_ROUTER) {
        const outcome = await prepareRouterReload(dependencies, options);
        if (outcome !== null) return outcome;
    } else if (label === LABEL_OPENCLI_PROXY) {
        const outcome = await clearOpencliProxy(dependencies, options);
        if (outcome !== "clear") return outcome;
    } else {
        if (!didUnloadJob(dependencies, label) || !(await didReapUnmanaged(options, label, dependencies))) return "failed";
    }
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
        return label === LABEL_MODEL_ROUTER ? ACTIVATION_FAILED : "failed";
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
    priorPids: PriorPids,
    usageStackPromise?: Promise<boolean>
): Promise<ServiceCheck> {
    const dependency = SERVICE_DEPENDENCIES[label];
    const spec = dependency === undefined ? undefined : serviceSpecs(options).find((candidate) => candidate.label === dependency);
    const [usageReady, dependencyCheck] = await Promise.all([
        label === CONSOLE_SERVICE_LABEL ? (usageStackPromise ?? dependencies.ensureUsageStack()) : Promise.resolve(true),
        spec === undefined ? Promise.resolve<ServiceCheck>({ ready: true }) : checkService(dependencies, options, spec, priorPids)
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
    priorPids: PriorPids,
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
        const dependency = await awaitDependency(dependencies, options, label, priorPids, activeUsageStackPromise);
        if (!dependency.ready) {
            writeErrorLine(`${label} was not reloaded: ${dependency.reason}.`);
            currentResults.push("blocked");
            return currentResults;
        }
        if (label === CONSOLE_SERVICE_LABEL && !didEnsureConsoleBuildBeforeLaunch(dependencies, options)) {
            currentResults.push("build-failed");
            return currentResults;
        }
        const result = await reloadOneLabel(dependencies, options, label, currentLogOffsets);
        currentResults.push(result);
        if (result === ACTIVATION_FAILED) return currentResults;
        return reloadNext(currentIndex + 1, currentResults, currentLogOffsets, activeUsageStackPromise);
    };
    return reloadNext(index, results, logOffsets, usageStackPromise);
}

/**
Put the published release into service on the Router alone, by activation or a
drained replacement. No other service is touched.
*/
export async function restartModelRouter(options: ServiceRestartOptions, dependencies: ServiceRestartDependencies): Promise<number> {
    const label = LABEL_MODEL_ROUTER;
    if (!dependencies.commandAvailable("launchctl")) return runDirectEnsures(options, dependencies, [label]);
    const owner = plistOwner(options, dependencies);
    if (foreignOwnedHookResult(options, owner) !== null || foreignLabels(dependencies, options).includes(label)) {
        writeErrorLine(`${label} belongs to another runtime; it was not refreshed.`);
        return 1;
    }
    const result = await reloadOneLabel(dependencies, options, label);
    if (result === "ok") return 0;
    writeErrorLine(`${label} was not refreshed (${result}).`);
    return 1;
}

export async function restartServices(options: ServiceRestartOptions, dependencies: ServiceRestartDependencies): Promise<number> {
    const owner = plistOwner(options, dependencies);
    const foreignOwnerResult = foreignOwnedHookResult(options, owner);
    if (foreignOwnerResult !== null) return foreignOwnerResult;

    if (!dependencies.commandAvailable("launchctl")) {
        writeErrorLine("launchctl unavailable (sandbox?); starting bridges through the direct ensure-hook path.");
        const status = runDirectEnsures(options, dependencies, MANAGED_SERVICE_LABELS);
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
    const priorPids = observePriorPids(dependencies);
    const results = await reloadLabels(dependencies, options, priorPids, 0, [], logOffsets, usageStackPromise);
    if (results.includes("build-failed") || results.includes(ACTIVATION_FAILED)) return 1;
    const blockedLabels = MANAGED_SERVICE_LABELS.filter((_label, index) => results[index] === "blocked");
    if (blockedLabels.length > 0) {
        writeErrorLine(`${blockedLabels.join(", ")} was not reloaded because a service it depends on is not serving.`);
        return 1;
    }
    const failedLabels = MANAGED_SERVICE_LABELS.filter((_label, index) => results[index] === "failed");
    if (failedLabels.length > 0) {
        writeErrorLine(`launchd could not load ${failedLabels.join(", ")}.`);
        if (failedLabels.includes(LABEL_MODEL_ROUTER) || failedLabels.includes(LABEL_OPENCLI_PROXY))
            writeErrorLine("Starting only the failed bridges through the direct ensure-hook path.");
        const status = runDirectEnsures(options, dependencies, failedLabels);
        if (status !== 0) return status;
        if (failedLabels.includes(CONSOLE_SERVICE_LABEL)) return 1;
        return status;
    }
    writeErrorLine("Runtime services supervised by launchd (KeepAlive; survive restart/crash/sleep).");
    const status = await verifySupervisedServices(dependencies, options, priorPids, logOffsets);
    return Math.max(status, reportOutdatedServices(results));
}

/**
Name each service this restart could neither replace nor expect to replace
itself; any makes the exit status a failure.
*/
function reportOutdatedServices(results: readonly ReloadResult[]): number {
    const outdatedLabels = MANAGED_SERVICE_LABELS.filter((_label, index) => results[index] === "outdated");
    for (const label of outdatedLabels) {
        writeErrorLine(
            `${label} still runs the code it started with and did not say whether it has work, so this installation is not complete. Restart it, which ends any browser turn it is running: launchctl kickstart -k gui/$(id -u)/${label}`
        );
    }
    return outdatedLabels.length > 0 ? 1 : 0;
}

export const __serviceRestartTesting = {
    isOwnedServiceProcess,
    proveOwnedServiceProcess,
    didWaitForPortRelease,
    didReapUnmanaged,
    isConsolePortSafeToPublish
};
