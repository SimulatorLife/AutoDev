import { spawn } from "node:child_process";
import { existsSync, openSync, rmdirSync, rmSync } from "node:fs";
import {
    chmod as chmodP,
    lstat as lstatP,
    mkdir as mkdirP,
    readFile as readFileP,
    rename as renameP,
    rm as rmP,
    stat as statP
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import {
    type ClientAddressPort,
    type DurationMs,
    type EndpointHost,
    resolveDurationMs,
    resolveServiceHost,
    resolveServicePort,
    serviceEndpointUrl
} from "@simulatorlife/autodev-core";
import {
    atomicWrite,
    type BoundedLogTailCoverage,
    type BoundedLogTailResult,
    DEFAULT_LOG_TAIL_MAX_BYTES,
    formatBoundedLogTailCoverageNote,
    readBoundedLogTail
} from "@simulatorlife/autodev-data/files";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import {
    type Observation,
    observeProcessCommandLine,
    observeProcessExists,
    observeProcessStart,
    observeTcpListeners
} from "../shared/os-observation.ts";
import { httpHealthProbe } from "./health-probe.ts";
import { LaunchdClient, launchdJobPid } from "./macos/launchd.ts";
import { didEnsureOpencliProxy } from "./opencli-ensure.ts";
import { sleep } from "./sleep.ts";

export interface RouterEnsurePaths {
    readonly codexHome: string;
    readonly runDir: string;
    readonly launchdRunDir: string;
    readonly ensureLock: string;
    readonly lockDir: string;
    readonly fallbackLog: string;
    readonly fallbackPidFile: string;
    readonly launcher: string;
    readonly plistLink: string;
    readonly launchdLogOut: string;
    readonly launchdLogErr: string;
}

export interface RouterEnsureOptions {
    readonly paths: RouterEnsurePaths;
    readonly label: string;
    readonly domain: string;
    readonly routerHost: EndpointHost;
    readonly routerPort: ClientAddressPort;
    readonly readyTimeoutMs: DurationMs;
    readonly fallbackLogMaxBytes: number;
    readonly initialBackoffMs: number;
    readonly maxBackoffMs: number;
    readonly myPid: number;
}

export type PidSignal = "SIGTERM" | "SIGKILL";

export interface StartedLauncher {
    readonly pid: number;
}

export interface RouterEnsureDependencies {
    readonly launchd: LaunchdClient;
    readonly probe: () => Promise<boolean>;
    /**
    The bounded OS observations. An unavailable observation is never read
    as an exited process, a free port or an unrelated process.
    */
    readonly observeProcessExists: (pid: number) => Observation<boolean>;
    readonly observeProcessStart: (pid: number) => Observation<string | null>;
    readonly observeCommandLine: (pid: number) => Observation<string | null>;
    readonly observeListeners: (port: number) => Observation<readonly number[]>;
    readonly startLauncher: (command: string, arguments_: string[], logPath: string) => StartedLauncher;
    readonly signalPid: (pid: number, signal: PidSignal) => boolean;
    readonly sleep: (ms: number) => Promise<void>;
    readonly now: () => number;
    readonly mkdir: (filePath: string, options?: { recursive?: boolean }) => Promise<void>;
    readonly chmod: (filePath: string, mode: number) => Promise<void>;
    readonly lstat: (filePath: string) => Promise<{ isSymbolicLink(): boolean } | null>;
    readonly writeFile: (filePath: string, data: string, mode?: number) => Promise<void>;
    readonly readFile: (filePath: string) => Promise<string>;
    readonly logTail: (filePath: string, lines: number, afterByte?: number) => BoundedLogTailResult;
    readonly unlink: (filePath: string) => Promise<void>;
    readonly rename: (from: string, to: string) => Promise<void>;
    readonly stat: (filePath: string) => Promise<{ size: number } | null>;
    readonly setExitHandler: (handler: () => void) => () => void;
    /**
  The optional provider bridges (Copilot, opencli) the router ensure hook
  starts once the router itself is healthy. Each is best effort: an optional
  provider that is missing or fails to start never changes the router's
  result.
  */
    readonly ensureOptionalBridges?: readonly (() => Promise<boolean>)[];
}

export type RouterEnsureStatus =
    "healthy-launchd" | "healthy-fallback" | "launchd-failed" | "fallback-failed" | "duplicate-detected" | "lock-contended";

export interface RouterEnsureResult {
    readonly status: RouterEnsureStatus;
    readonly exitCode: 0 | 1;
    readonly message?: string;
    readonly logTail?: readonly string[];
    readonly logTailCoverage?: BoundedLogTailCoverage;
}

const DEFAULT_LAUNCHD_LABEL = "com.codex.model-router";
const FALLBACK_LOG_MAX_BYTES = 10 * 1024 * 1024;
const READY_TIMEOUT_MS_DEFAULT = 5000;
const MAX_READY_TIMEOUT_MS = 2_147_483_647;
const INITIAL_BACKOFF_MS_DEFAULT = 50;
const MAX_BACKOFF_MS_DEFAULT = 1000;
const PID_PATTERN = /^\d+$/u;

/**
The number of trailing log lines a failure reports.
*/
const LOG_TAIL_LINES = 40;
const PROCESS_EXIT_ATTEMPTS = 50;
const PROCESS_EXIT_DELAY_MS = 100;

function resolveRouterEnsureOptionsFromEnvironment(environment: NodeJS.ProcessEnv, myPid: number): RouterEnsureOptions {
    const codexHome = environment.CODEX_HOME?.trim() || path.join(homedir(), ".codex");
    const runDirectory = environment.CODEX_MODEL_ROUTER_RUN_DIR?.trim() || path.join(codexHome, "run");
    const launchdRunDirectory = path.join(codexHome, "run");
    const ensureLock = environment.CODEX_MODEL_ROUTER_ENSURE_LOCK?.trim() || path.join(runDirectory, "codex-model-router.ensure.lock");
    const fallbackLog = environment.CODEX_MODEL_ROUTER_FALLBACK_LOG?.trim() || path.join(runDirectory, "codex-model-router.fallback.log");
    const fallbackPidFile = environment.CODEX_MODEL_ROUTER_FALLBACK_PID_FILE?.trim() || path.join(runDirectory, "codex-model-router.fallback.pid");
    const label = DEFAULT_LAUNCHD_LABEL;
    const plistLink = path.join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const domain = `gui/${uid}`;
    return {
        paths: {
            codexHome,
            runDir: runDirectory,
            launchdRunDir: launchdRunDirectory,
            ensureLock,
            lockDir: `${ensureLock}.d`,
            fallbackLog,
            fallbackPidFile,
            launcher: path.join(codexHome, "hooks", "run-autodev-model-router.sh"),
            plistLink,
            launchdLogOut: path.join(launchdRunDirectory, "codex-model-router.launchd.out.log"),
            launchdLogErr: path.join(launchdRunDirectory, "codex-model-router.launchd.err.log")
        },
        label,
        domain,
        routerHost: resolveServiceHost(environment.CODEX_MODEL_ROUTER_HOST, "127.0.0.1", "CODEX_MODEL_ROUTER_HOST"),
        routerPort: resolveServicePort(environment.CODEX_MODEL_ROUTER_PORT, {
            kind: "client-address",
            name: "CODEX_MODEL_ROUTER_PORT",
            fallback: 4100,
            minimum: 1,
            maximum: 65_535
        }),
        readyTimeoutMs: resolveDurationMs(environment.CODEX_MODEL_ROUTER_READY_TIMEOUT_MS, {
            name: "CODEX_MODEL_ROUTER_READY_TIMEOUT_MS",
            fallback: READY_TIMEOUT_MS_DEFAULT,
            minimum: 0,
            maximum: MAX_READY_TIMEOUT_MS
        }),
        fallbackLogMaxBytes: FALLBACK_LOG_MAX_BYTES,
        initialBackoffMs: INITIAL_BACKOFF_MS_DEFAULT,
        maxBackoffMs: MAX_BACKOFF_MS_DEFAULT,
        myPid
    };
}

function defaultStartLauncher(command: string, arguments_: readonly string[], logPath: string): StartedLauncher {
    const fd = openSync(logPath, "a");
    const child = spawn(command, [...arguments_], {
        detached: true,
        stdio: ["ignore", fd, fd]
    });
    child.unref();
    return { pid: child.pid ?? -1 };
}

function defaultSetExitHandler(handler: () => void): () => void {
    process.on("exit", handler);
    return () => process.removeListener("exit", handler);
}

export function createDefaultRouterEnsureDependencies(options: RouterEnsureOptions): RouterEnsureDependencies {
    const probeUrl = serviceEndpointUrl(options.routerHost, options.routerPort, "/health/liveliness");
    return {
        launchd: new LaunchdClient(),
        probe: httpHealthProbe(probeUrl),
        observeProcessExists,
        observeProcessStart,
        observeCommandLine: observeProcessCommandLine,
        observeListeners: observeTcpListeners,
        startLauncher: defaultStartLauncher,
        signalPid: (pid, signal) => {
            try {
                process.kill(pid, signal);
                return true;
            } catch {
                return false;
            }
        },
        sleep,
        now: () => Date.now(),
        mkdir: async (filePath, options_) => {
            await mkdirP(filePath, options_);
        },
        chmod: (filePath, mode) => chmodP(filePath, mode),
        lstat: async (filePath) => {
            try {
                return await lstatP(filePath);
            } catch {
                return null;
            }
        },
        // A pid or log file is read by another process while it is written, so it
        // is replaced atomically and carries its final mode from the start rather
        // than being widened by a default and narrowed afterwards.
        writeFile: (filePath, data, mode) => atomicWrite(filePath, data, mode === undefined ? {} : { mode }),
        readFile: async (filePath) => {
            try {
                return await readFileP(filePath, { encoding: "utf8" });
            } catch {
                return "";
            }
        },
        logTail: (filePath, lines, afterByte) =>
            readBoundedLogTail(filePath, {
                maxLines: lines,
                maxBytes: DEFAULT_LOG_TAIL_MAX_BYTES,
                afterByte
            }),
        unlink: async (filePath) => {
            try {
                await rmP(filePath, { recursive: true, force: true });
            } catch {
                /*
        ignore
        */
            }
        },
        rename: async (from, to) => {
            try {
                await renameP(from, to);
            } catch {
                /*
        ignore
        */
            }
        },
        stat: async (filePath) => {
            try {
                const s = await statP(filePath);
                return { size: s.size };
            } catch {
                return null;
            }
        },
        setExitHandler: defaultSetExitHandler,
        ensureOptionalBridges: [didEnsureOpencliProxy]
    };
}

export { resolveRouterEnsureOptionsFromEnvironment as resolveRouterEnsureOptions };

/**
Ensure the model Router is serving with the host's own launchd and fallback
dependencies. The one production composition of {@link runRouterEnsure}, so
the CLI and the provider launcher start the Router the same way.
*/
export function ensureModelRouter(environment: NodeJS.ProcessEnv, callerPid: number): Promise<RouterEnsureResult> {
    const options = resolveRouterEnsureOptionsFromEnvironment(environment, callerPid);
    return runRouterEnsure(createDefaultRouterEnsureDependencies(options), options);
}

/**
Wait for the Router to answer its health probe.

The probes are sequential and each one waits for the previous backoff, so the
Router is polled one attempt at a time until it answers or the deadline
passes.
*/
async function isProbeReady(dependencies: RouterEnsureDependencies, options: RouterEnsureOptions): Promise<boolean> {
    const deadline = dependencies.now() + options.readyTimeoutMs;
    let backoff = options.initialBackoffMs;
    while (true) {
        // eslint-disable-next-line no-await-in-loop -- probe one attempt at a time; the next attempt depends on this answer.
        if (await dependencies.probe()) return true;
        if (dependencies.now() >= deadline) return false;
        // eslint-disable-next-line no-await-in-loop -- wait out the backoff before the next probe.
        await dependencies.sleep(backoff);
        backoff = Math.min(backoff * 2, options.maxBackoffMs);
    }
}

type ProcessPresence = "present" | "absent" | "unknown";

function processPresence(dependencies: RouterEnsureDependencies, pid: number): ProcessPresence {
    const exists = dependencies.observeProcessExists(pid);
    if (exists.status === "unavailable") return "unknown";
    return exists.value ? "present" : "absent";
}

/**
Bounded wait for a signalled process to exit. The wait must terminate so the
caller can escalate to SIGKILL when the process ignores SIGTERM. The process
has exited only when its absence was observed: the last observation is
returned so an unknown answer is never taken for an exit.
*/
function waitForProcessExit(dependencies: RouterEnsureDependencies, pid: number, attempts = PROCESS_EXIT_ATTEMPTS): Promise<ProcessPresence> {
    // Each wait observes the same process, so the attempts are sequential.
    const observeUntilAbsent = async (remaining: number): Promise<ProcessPresence> => {
        const presence = processPresence(dependencies, pid);
        if (presence === "absent" || remaining <= 0) return presence;
        await dependencies.sleep(PROCESS_EXIT_DELAY_MS);
        return observeUntilAbsent(remaining - 1);
    };
    return observeUntilAbsent(attempts);
}

async function secureLogFile(dependencies: RouterEnsureDependencies, filePath: string): Promise<void> {
    const stat = await dependencies.lstat(filePath);
    if (stat && stat.isSymbolicLink()) {
        throw new Error(`refusing to use symlinked log path: ${filePath}`);
    }
    if (stat) await dependencies.chmod(filePath, 0o600);
    else await dependencies.writeFile(filePath, "", 0o600);
}

async function didAcquireLock(dependencies: RouterEnsureDependencies, options: RouterEnsureOptions): Promise<boolean> {
    const { paths } = options;
    await dependencies.mkdir(paths.runDir, { recursive: true });
    await dependencies.chmod(paths.runDir, 0o700);
    await dependencies.mkdir(paths.launchdRunDir, { recursive: true });
    await dependencies.chmod(paths.launchdRunDir, 0o700);
    await dependencies.mkdir(path.dirname(paths.ensureLock), { recursive: true });
    await Promise.all(
        [paths.launchdLogOut, paths.launchdLogErr].map(async (logPath) => {
            await rotateLog(dependencies, logPath, options.fallbackLogMaxBytes);
            await secureLogFile(dependencies, logPath);
        })
    );

    if (await didMakeLockDirectory(dependencies, paths.lockDir, options.myPid)) return true;

    const ownerRaw = await dependencies.readFile(path.join(paths.lockDir, "pid"));
    const owner = PID_PATTERN.test(ownerRaw.trim()) ? Number(ownerRaw.trim()) : NaN;
    if (Number.isFinite(owner) && processPresence(dependencies, owner) === "absent") {
        const stale = `${paths.lockDir}.stale.${options.myPid}`;
        try {
            // Rename is the compare-and-swap that claims a stale lock directory; write-file-atomic cannot move one.
            await dependencies.rename(paths.lockDir, stale);
            await dependencies.unlink(path.join(stale, "pid"));
            await dependencies.unlink(stale);
        } catch {
            /*
      ignore
      */
        }
        if (await didMakeLockDirectory(dependencies, paths.lockDir, options.myPid)) return true;
    }

    return false;
}

async function didMakeLockDirectory(dependencies: RouterEnsureDependencies, lockDirectory: string, pid: number): Promise<boolean> {
    try {
        await dependencies.mkdir(lockDirectory);
    } catch {
        return false;
    }
    await dependencies.chmod(lockDirectory, 0o700);
    await dependencies.writeFile(path.join(lockDirectory, "pid"), `${pid}\n`, 0o600);
    return true;
}

/**
The launchd job owns the Router port only when it is the one process
listening there: every listener is accounted for, and an unobserved port
proves nothing.
*/
function isListenerOwnedByLaunchd(dependencies: RouterEnsureDependencies, options: RouterEnsureOptions, launchdPid: number | null): boolean {
    if (launchdPid === null) return false;
    const listeners = dependencies.observeListeners(options.routerPort);
    return listeners.status === "observed" && listeners.value.length === 1 && listeners.value[0] === launchdPid;
}

const FALLBACK_COMMAND_MARKERS = ["run-autodev-model-router.sh", "run-codex-model-router.sh", "codex-model-router.mjs"];

type FallbackOwner = { readonly kind: "owned"; readonly start: string } | { readonly kind: "foreign" } | { readonly kind: "unknown" };

/**
Whether a live PID is the fallback Router this runtime started, with the
start identity that distinguishes it from a later process that reuses the
PID. A process that cannot be fully observed is `unknown`, and is never
signalled.
*/
function proveFallbackOwner(dependencies: RouterEnsureDependencies, pid: number): FallbackOwner {
    const startBefore = dependencies.observeProcessStart(pid);
    if (startBefore.status === "unavailable") return { kind: "unknown" };
    if (startBefore.value === null) return { kind: "foreign" };

    const command = dependencies.observeCommandLine(pid);
    if (command.status === "unavailable") return { kind: "unknown" };
    const commandLine = command.value;
    if (commandLine === null) return { kind: "foreign" };

    const startAfter = dependencies.observeProcessStart(pid);
    if (startAfter.status === "unavailable") return { kind: "unknown" };
    if (startAfter.value === null) return { kind: "foreign" };
    if (startAfter.value !== startBefore.value) return { kind: "unknown" };

    return FALLBACK_COMMAND_MARKERS.some((marker) => commandLine.includes(marker))
        ? { kind: "owned", start: startBefore.value }
        : { kind: "foreign" };
}

/**
Keep a router log bounded so a crash loop cannot fill the disk.
*/
async function rotateLog(dependencies: RouterEnsureDependencies, filePath: string, maxBytes: number): Promise<void> {
    const stat = await dependencies.stat(filePath);
    if (!stat || stat.size <= maxBytes) return;
    try {
        // Log rotation moves an existing file; there are no new bytes to write atomically.
        await dependencies.rename(filePath, `${filePath}.1`);
    } catch {
        /*
    ignore
    */
    }
}

function isLaunchctlAvailable(): boolean {
    return existsSync("/bin/launchctl") || existsSync("/usr/bin/launchctl");
}

function safeLaunchctlPrint(dependencies: RouterEnsureDependencies, options: RouterEnsureOptions): string | null {
    try {
        return dependencies.launchd.print(options.label);
    } catch {
        return null;
    }
}

async function ensureViaLaunchd(dependencies: RouterEnsureDependencies, options: RouterEnsureOptions): Promise<0 | 1 | 2> {
    if (!isLaunchctlAvailable()) return 2;

    if (dependencies.launchd.isLoaded(options.label)) {
        if (await dependencies.probe()) {
            const ownerPid = launchdJobPid(safeLaunchctlPrint(dependencies, options) ?? "");
            if (isListenerOwnedByLaunchd(dependencies, options, ownerPid)) return 0;
            return 1;
        }
        try {
            dependencies.launchd.kickstart(options.label);
        } catch {
            return 1;
        }
        const started = await isProbeReady(dependencies, options);
        const ownerPid = launchdJobPid(safeLaunchctlPrint(dependencies, options) ?? "");
        if (started && isListenerOwnedByLaunchd(dependencies, options, ownerPid)) return 0;
        return 1;
    }

    if (await dependencies.probe()) return 2;

    const isPlistExists = (await dependencies.stat(options.paths.plistLink)) !== null;
    if (!isPlistExists) return 2;
    // RunAtLoad starts the router on bootstrap; kickstart -k here would kill that
    // instance mid-startup and wait out ThrottleInterval before respawning it.
    try {
        dependencies.launchd.bootstrap(options.paths.plistLink);
    } catch {
        return 2;
    }
    const started = await isProbeReady(dependencies, options);
    const ownerPid = launchdJobPid(safeLaunchctlPrint(dependencies, options) ?? "");
    if (started && isListenerOwnedByLaunchd(dependencies, options, ownerPid)) return 0;
    return 1;
}

function isSameFallbackOwner(expected: FallbackOwner, current: FallbackOwner): boolean {
    return expected.kind === "owned" && current.kind === "owned" && current.start === expected.start;
}

async function retireTrackedFallback(dependencies: RouterEnsureDependencies, options: RouterEnsureOptions, pid: number): Promise<0 | 2 | null> {
    const presence = processPresence(dependencies, pid);
    if (presence === "unknown") return 2;
    if (presence === "absent") {
        await dependencies.unlink(options.paths.fallbackPidFile);
        return null;
    }

    const owner = proveFallbackOwner(dependencies, pid);
    if (owner.kind === "unknown") return 2;
    if (owner.kind !== "owned") {
        await dependencies.unlink(options.paths.fallbackPidFile);
        return null;
    }
    if (await dependencies.probe()) return 0;

    const beforeTerm = proveFallbackOwner(dependencies, pid);
    if (!isSameFallbackOwner(owner, beforeTerm)) return 2;
    dependencies.signalPid(pid, "SIGTERM");

    const afterTerm = await waitForProcessExit(dependencies, pid);
    if (afterTerm === "unknown") return 2;
    if (afterTerm === "present") {
        const stillOwner = proveFallbackOwner(dependencies, pid);
        if (stillOwner.kind === "unknown") return 2;
        if (isSameFallbackOwner(owner, stillOwner)) dependencies.signalPid(pid, "SIGKILL");
    }
    await dependencies.unlink(options.paths.fallbackPidFile);
    return null;
}

function stopFailedFallbackStart(dependencies: RouterEnsureDependencies, pid: number): void {
    const owner = proveFallbackOwner(dependencies, pid);
    if (owner.kind !== "owned") return;
    const stillOwner = proveFallbackOwner(dependencies, pid);
    if (isSameFallbackOwner(owner, stillOwner)) dependencies.signalPid(pid, "SIGKILL");
}

async function ensureViaFallback(dependencies: RouterEnsureDependencies, options: RouterEnsureOptions): Promise<0 | 2 | 3> {
    await dependencies.mkdir(options.paths.runDir, { recursive: true });
    await dependencies.chmod(options.paths.runDir, 0o700);

    if ((await dependencies.stat(options.paths.launcher)) === null) return 2;

    const existingPidRaw = await dependencies.readFile(options.paths.fallbackPidFile);
    const existingPid = PID_PATTERN.test(existingPidRaw.trim()) ? Number(existingPidRaw.trim()) : NaN;
    if (Number.isFinite(existingPid)) {
        const retirement = await retireTrackedFallback(dependencies, options, existingPid);
        if (retirement !== null) return retirement;
    }

    if (await dependencies.probe()) return 3;

    await rotateLog(dependencies, options.paths.fallbackLog, options.fallbackLogMaxBytes);
    await dependencies.writeFile(options.paths.fallbackLog, "", 0o600);

    const started = dependencies.startLauncher("/bin/bash", [options.paths.launcher], options.paths.fallbackLog);
    await dependencies.writeFile(options.paths.fallbackPidFile, `${started.pid}\n`, 0o600);

    if (await isProbeReady(dependencies, options)) return 0;

    stopFailedFallbackStart(dependencies, started.pid);
    await dependencies.unlink(options.paths.fallbackPidFile);
    return 2;
}

function lockDirectoryCleanup(lockDirectory: string, isOwned: boolean): void {
    if (!isOwned) return;
    try {
        rmSync(path.join(lockDirectory, "pid"), { force: true });
    } catch {
        /*
    ignore
    */
    }
    try {
        rmdirSync(lockDirectory);
    } catch {
        /*
    ignore
    */
    }
}

async function bestEffortOptionalBridges(dependencies: RouterEnsureDependencies): Promise<void> {
    await Promise.all(
        (dependencies.ensureOptionalBridges ?? []).map(async (ensure) => {
            try {
                await ensure();
            } catch {
                /*
        Optional bridges are fallbacks; the router serves without them.
        */
            }
        })
    );
}

export async function runRouterEnsure(dependencies: RouterEnsureDependencies, options: RouterEnsureOptions): Promise<RouterEnsureResult> {
    let isLockOwned = false;
    const removeExit = dependencies.setExitHandler(() => lockDirectoryCleanup(options.paths.lockDir, isLockOwned));
    try {
        if (!(await didAcquireLock(dependencies, options))) {
            return {
                status: "lock-contended",
                exitCode: 1,
                message: `another ensure invocation is in progress (lock held at ${options.paths.lockDir}).`
            };
        }
        isLockOwned = true;

        const launchdResult = await ensureViaLaunchd(dependencies, options);
        if (launchdResult === 0) {
            await bestEffortOptionalBridges(dependencies);
            return { status: "healthy-launchd", exitCode: 0 };
        }
        if (launchdResult === 1) {
            const tail = dependencies.logTail(options.paths.launchdLogErr, LOG_TAIL_LINES);
            return {
                status: "launchd-failed",
                exitCode: 1,
                message: `Codex model router failed to start under launchd. LaunchAgent: ${options.paths.plistLink}; log: ${options.paths.launchdLogErr}`,
                logTail: tail.lines,
                logTailCoverage: tail.coverage
            };
        }

        const fallbackResult = await ensureViaFallback(dependencies, options);
        if (fallbackResult === 0) {
            await bestEffortOptionalBridges(dependencies);
            return { status: "healthy-fallback", exitCode: 0 };
        }
        if (fallbackResult === 3) {
            return {
                status: "duplicate-detected",
                exitCode: 1,
                message: `Codex model router: ${serviceEndpointUrl(options.routerHost, options.routerPort, "/")} is already serving traffic from an untracked process; refusing to start a duplicate.`
            };
        }
        const tail = dependencies.logTail(options.paths.fallbackLog, LOG_TAIL_LINES);
        const message = `Codex model router fallback failed to start. Log: ${options.paths.fallbackLog}`;
        return { status: "fallback-failed", exitCode: 1, message, logTail: tail.lines, logTailCoverage: tail.coverage };
    } finally {
        lockDirectoryCleanup(options.paths.lockDir, isLockOwned);
        isLockOwned = false;
        removeExit();
    }
}

export const __testing = {
    waitForProbe: isProbeReady,
    acquireLock: didAcquireLock,
    ensureViaLaunchd,
    ensureViaFallback,
    safeLaunchctlAvailable: isLaunchctlAvailable,
    safeLaunchctlPrint,
    proveFallbackOwner,
    waitForProcessExit,
    launchdOwnsListener: isListenerOwnedByLaunchd,
    lockDirCleanup: lockDirectoryCleanup,
    secureLogFile,
    resolveRouterEnsureOptionsFromEnv: resolveRouterEnsureOptionsFromEnvironment
};

function reportRouterEnsureOutcome(result: {
    readonly message?: string;
    readonly exitCode: number;
    readonly logTail?: readonly string[];
    readonly logTailCoverage?: BoundedLogTailCoverage;
}): void {
    if (result.message && result.exitCode !== 0) process.stderr.write(`${result.message}\n`);
    const coverageNote = result.logTailCoverage ? formatBoundedLogTailCoverageNote(result.logTailCoverage) : null;
    if (coverageNote) process.stderr.write(`${coverageNote}\n`);
    const logTail = result.logTail ?? [];
    for (const line of logTail) process.stderr.write(`${line}\n`);
    process.exitCode = result.exitCode;
}

function reportRouterEnsureFailure(error: unknown): void {
    writeErrorLine(`router-ensure: ${errorMessage(error)}`);
    process.exitCode = 1;
}

async function runEntryPoint(): Promise<void> {
    const options = resolveRouterEnsureOptionsFromEnvironment(process.env, process.pid);
    try {
        const result = await runRouterEnsure(createDefaultRouterEnsureDependencies(options), options);
        reportRouterEnsureOutcome(result);
    } catch (error) {
        reportRouterEnsureFailure(error);
    }
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint();
}
