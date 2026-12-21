/**
Host-side supervision for the shared CocoIndex Code daemon (`ccc run-daemon`).

`cocoindex-code` uses a single per-user daemon (`~/.cocoindex_code/daemon.sock`)
that caches one embedding model and serves every initialized project workspace.
A Seatbelt-confined `ccc mcp` process is jailed to one workspace, so if it
auto-starts `ccc run-daemon` on the shared socket, the daemon inherits that
workspace's sandbox and fails every other workspace with EPERM (`os error 1`)
in `Project.create -> coco.Environment`.

The unsandboxed MCP gateway therefore owns daemon startup/supervision on the
host, while every Seatbelt-confined `ccc mcp` backend always runs with
`COCOINDEX_CODE_DAEMON_SUPERVISED=1` and no write access to `~/.cocoindex_code`.
*/

import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { isProcessAlive, runCommandSync } from "@simulatorlife/autodev-data/subprocess";

import { didStopChild, didWaitForProbe } from "../shared/bounded-wait.ts";
import { resolveCocoIndexBinary } from "../shared/executables.ts";
import { isIpcEndpointListening } from "../shared/unix-socket-ownership.ts";

const DEFAULT_POLL_INTERVAL_MS = 200;
const DEFAULT_START_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_GRACE_MS = 5000;
const MIN_RESPAWN_UPTIME_MS = 2000;
const RUN_DAEMON_ARGUMENT = /(?:^|\s)run-daemon(?:\s|$)/u;
const WHITESPACE_PATTERN = /\s/u;
const WHITESPACE_SPLIT_PATTERN = /\s+/u;
const SURROUNDING_QUOTES_PATTERN = /^["']|["']$/gu;

const HOST_DAEMON_ENV_KEYS = [
    "HOME",
    "PATH",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "USER",
    "LOGNAME",
    "COCOINDEX_CODE_DIR",
    "COCOINDEX_CODE_RUNTIME_DIR",
    "COCOINDEX_CODE_DB_PATH_MAPPING",
    "COCOINDEX_CODE_HOST_PATH_MAPPING",
    "HF_HOME",
    "HF_HUB_OFFLINE",
    "TRANSFORMERS_OFFLINE",
    "AUTODEV_COCOINDEX_BIN"
] as const;

/**
Resolve CocoIndex's daemon runtime directory, matching upstream
`cocoindex_code._daemon_paths.daemon_runtime_dir()`.
*/
export function cocoIndexRuntimeDirectory(environment: NodeJS.ProcessEnv = process.env): string {
    const runtimeOverride = environment.COCOINDEX_CODE_RUNTIME_DIR?.trim();
    if (runtimeOverride) return runtimeOverride;
    const directoryOverride = environment.COCOINDEX_CODE_DIR?.trim();
    if (directoryOverride) return directoryOverride;
    const home = environment.HOME?.trim() || homedir();
    return path.join(home, ".cocoindex_code");
}

export interface CocoIndexSocketPathOptions {
    readonly environment?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
    readonly tmpDir?: string;
    readonly uid?: number;
}

/**
Resolve CocoIndex's daemon Unix socket path, matching upstream
`cocoindex_code._daemon_paths.daemon_socket_path()` including the short
tmpdir fallback when `sun_path` would exceed the platform limit.
*/
export function cocoIndexDaemonSocketPath(options: CocoIndexSocketPathOptions = {}): string {
    const environment = options.environment ?? process.env;
    const platform = options.platform ?? process.platform;
    const runtimeDirectory = cocoIndexRuntimeDirectory(environment);
    const candidate = path.join(runtimeDirectory, "daemon.sock");
    const sunPathMax = platform === "darwin" ? 104 : 108;
    if (Buffer.byteLength(candidate, "utf8") < sunPathMax) {
        return candidate;
    }
    const hash = createHash("md5").update(runtimeDirectory).digest("hex").slice(0, 12);
    // Python's tempfile.gettempdir() inspects TMPDIR/TEMP/TMP in the child
    // environment and falls back to "/tmp" on POSIX — never the parent's TMPDIR.
    const temporaryRoot = options.tmpDir ?? (environment.TMPDIR?.trim() || environment.TEMP?.trim() || environment.TMP?.trim() || "/tmp");
    const uid = options.uid ?? process.getuid?.() ?? 0;
    return path.join(temporaryRoot, `ccc-${String(uid)}-${hash}.sock`);
}

/**
The PID the running daemon records in `daemon.pid`, matching upstream
`cocoindex_code._daemon_paths.daemon_pid_path()`. Upstream writes it at
startup and removes it only on its own graceful exit.
*/
export function readCocoIndexDaemonPid(runtimeDirectory: string): number | null {
    let contents: string;
    try {
        contents = readFileSync(path.join(runtimeDirectory, "daemon.pid"), "utf8");
    } catch {
        return null;
    }
    const pid = Number(contents.trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

export interface ProcessCommand {
    readonly argv?: readonly string[];
    readonly commandLine: string;
}

function safeRealpath(filePath: string): string | null {
    try {
        return realpathSync(filePath);
    } catch {
        return null;
    }
}

function normalizePathForCompare(filePath: string, platform: NodeJS.Platform): string {
    if (platform === "win32") {
        return filePath.replaceAll("/", "\\").toLowerCase();
    }
    return filePath;
}

function canonicalBinaryCandidates(binary: string, platform: NodeJS.Platform): Set<string> {
    const trimmed = binary.trim();
    if (!trimmed) return new Set();
    const pathModule = platform === "win32" ? path.win32 : path.posix;
    const raw = new Set<string>([trimmed, pathModule.resolve(trimmed)]);
    if (platform === process.platform) {
        const resolved = safeRealpath(trimmed);
        if (resolved) raw.add(resolved);
    }
    const normalized = new Set<string>();
    for (const candidate of raw) {
        normalized.add(normalizePathForCompare(candidate, platform));
    }
    return normalized;
}

function isSameExecutablePath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
    const leftCandidates = canonicalBinaryCandidates(left, platform);
    if (leftCandidates.size === 0) return false;
    for (const candidate of canonicalBinaryCandidates(right, platform)) {
        if (leftCandidates.has(candidate)) return true;
    }
    return false;
}

function isTokenBoundary(character: string | undefined, canStripQuotes: boolean): boolean {
    if (character === undefined || WHITESPACE_PATTERN.test(character)) return true;
    return canStripQuotes && (character === '"' || character === "'");
}

function hasCommandToken(commandPrefix: string, token: string, canStripQuotes: boolean): boolean {
    if (!token) return false;
    let index = commandPrefix.indexOf(token);
    while (index !== -1) {
        const before = index === 0 ? undefined : commandPrefix[index - 1];
        const after = commandPrefix[index + token.length];
        if (isTokenBoundary(before, canStripQuotes) && isTokenBoundary(after, canStripQuotes)) {
            return true;
        }
        index = commandPrefix.indexOf(token, index + 1);
    }
    return false;
}

function isRunDaemonCommand(command: ProcessCommand): boolean {
    if (command.argv && command.argv.length > 0) {
        return command.argv.slice(1).includes("run-daemon");
    }
    const trimmed = command.commandLine.trim();
    const match = RUN_DAEMON_ARGUMENT.exec(trimmed);
    return match !== null && match.index > 0;
}

/**
Read a live process's command line for identity and binary-compatibility checks.

- Linux prefers NUL-separated `/proc/<pid>/cmdline` (exact argv without
  whitespace ambiguity) and falls back to `ps -ww`.
- macOS and other POSIX hosts use `ps -ww -o command= -p <pid>`.
- Windows queries `Win32_Process.CommandLine` via PowerShell CIM and fails
  closed (`null`) if unavailable or denied so an unverified PID is never killed.
*/
function readProcessCommand(pid: number): ProcessCommand | null {
    if (!Number.isSafeInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return null;
    if (process.platform === "linux") {
        try {
            const raw = readFileSync(`/proc/${String(pid)}/cmdline`, "utf8");
            const argv = raw.split("\0");
            while (argv.length > 0 && argv.at(-1) === "") argv.pop();
            if (argv.length > 0) {
                return { argv, commandLine: argv.join(" ") };
            }
        } catch {
            // Fall through to ps when /proc is unavailable.
        }
    } else if (process.platform === "win32") {
        const result = runCommandSync(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${String(pid)}').CommandLine`],
            { maxOutput: 64 * 1024 }
        );
        const commandLine = result.status === 0 ? result.stdout.trim() : "";
        return commandLine ? { commandLine } : null;
    }
    const result = runCommandSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { maxOutput: 64 * 1024 });
    const commandLine = result.status === 0 ? result.stdout.trim() : "";
    return commandLine ? { commandLine } : null;
}

/**
Whether `pid` is a live `ccc run-daemon` process, so a reused PID never counts
as the daemon. Fails closed when process command inspection is unavailable.
*/
export function isCocoIndexDaemonProcess(pid: number): boolean {
    const command = readProcessCommand(pid);
    return command !== null && isRunDaemonCommand(command);
}

function doesRealpathMatchCandidate(filePath: string, expectedCandidates: ReadonlySet<string>, platform: NodeJS.Platform): boolean {
    if (platform !== process.platform) return false;
    const resolved = safeRealpath(filePath);
    return resolved !== null && expectedCandidates.has(normalizePathForCompare(resolved, platform));
}

function isArgvCommandCompatible(argv: readonly string[], expectedCandidates: ReadonlySet<string>, platform: NodeJS.Platform): boolean {
    const runDaemonIndex = argv.indexOf("run-daemon");
    if (runDaemonIndex <= 0) return false;
    const pathModule = platform === "win32" ? path.win32 : path.posix;
    for (const argument of argv.slice(0, runDaemonIndex)) {
        if (
            expectedCandidates.has(normalizePathForCompare(argument, platform)) ||
            expectedCandidates.has(normalizePathForCompare(pathModule.resolve(argument), platform)) ||
            doesRealpathMatchCandidate(argument, expectedCandidates, platform)
        ) {
            return true;
        }
    }
    return false;
}

function isCommandLineCompatible(commandLine: string, expectedCandidates: ReadonlySet<string>, platform: NodeJS.Platform): boolean {
    const trimmed = commandLine.trim();
    const match = RUN_DAEMON_ARGUMENT.exec(trimmed);
    if (!match || match.index === 0) return false;
    const prefix = trimmed.slice(0, match.index).trim();
    const normalizedPrefix = normalizePathForCompare(prefix, platform);
    const canStripQuotes = platform === "win32";
    for (const candidate of expectedCandidates) {
        if (hasCommandToken(normalizedPrefix, candidate, canStripQuotes)) {
            return true;
        }
    }
    if (platform !== process.platform) return false;
    for (const rawToken of prefix.split(WHITESPACE_SPLIT_PATTERN)) {
        const token = canStripQuotes ? rawToken.replaceAll(SURROUNDING_QUOTES_PATTERN, "") : rawToken;
        if (doesRealpathMatchCandidate(token, expectedCandidates, platform)) {
            return true;
        }
    }
    return false;
}

/**
Whether a parsed `run-daemon` process command matches `expectedBinary`
(including symlinks/realpaths and interpreter-invoked console scripts like
`<venv>/bin/python <venv>/bin/ccc run-daemon`).
*/
export function isCocoIndexDaemonCommandCompatible(
    command: ProcessCommand,
    expectedBinary: string,
    platform: NodeJS.Platform = process.platform
): boolean {
    if (!isRunDaemonCommand(command)) return false;
    const expectedCandidates = canonicalBinaryCandidates(expectedBinary, platform);
    if (expectedCandidates.size === 0) return false;
    if (command.argv && command.argv.length > 0) {
        return isArgvCommandCompatible(command.argv, expectedCandidates, platform);
    }
    return isCommandLineCompatible(command.commandLine, expectedCandidates, platform);
}

/**
Whether a live daemon `pid` is a `run-daemon` process compatible with
`expectedBinary`.
*/
export function isCocoIndexDaemonCompatible(pid: number, expectedBinary: string): boolean {
    const command = readProcessCommand(pid);
    return command !== null && isCocoIndexDaemonCommandCompatible(command, expectedBinary);
}

/**
Stop a daemon this supervisor did not spawn. Supervised daemons are started
detached as their own process group, which also holds their embedding and
resource-tracker workers. Re-verifies process identity before signaling so a
reused PID is never terminated.
*/
async function stopDaemonProcess(pid: number, termGraceMs: number): Promise<void> {
    if (!isCocoIndexDaemonProcess(pid)) return;
    const hasExited = (): Promise<boolean> => Promise.resolve(!isProcessAlive(pid));
    const signal = (name: NodeJS.Signals): void => {
        try {
            process.kill(-pid, name);
        } catch {
            try {
                process.kill(pid, name);
            } catch {
                // Already gone.
            }
        }
    };
    signal("SIGTERM");
    if ((await didWaitForProbe({ probe: hasExited, sleep: delay, intervalMs: 100 }, termGraceMs)) || !isCocoIndexDaemonProcess(pid)) {
        return;
    }
    signal("SIGKILL");
    if (await didWaitForProbe({ probe: hasExited, sleep: delay, intervalMs: 100 }, 1000)) return;
    throw new Error(`Timed out stopping CocoIndex host daemon (pid=${String(pid)})`);
}

/**
Clean, workspace-agnostic host environment for `ccc run-daemon`.
Never forwards workspace bindings, role overrides, or gateway/tunnel secrets.
*/
export function cocoIndexHostDaemonEnvironment(gatewayEnvironment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = {
        COCOINDEX_CODE_DAEMON_SUPERVISED: "1"
    };
    for (const key of HOST_DAEMON_ENV_KEYS) {
        const value = gatewayEnvironment[key];
        if (value !== undefined && value !== "") {
            environment[key] = value;
        }
    }
    return environment;
}

export interface CocoIndexDaemonSupervisor {
    readonly socketPath: string;
    ensureRunning(): Promise<void>;
    close(): Promise<void>;
}

export interface CocoIndexDaemonSupervisorOptions {
    readonly resolveBinary?: (environment: NodeJS.ProcessEnv) => string | null;
    readonly isListening?: (socketPath: string) => Promise<boolean>;
    /**
    The live daemon process that owns the runtime directory, if any.
    */
    readonly findDaemonOwner?: (runtimeDirectory: string) => number | null;
    /**
    Whether a live daemon process is compatible with the binary this supervisor
    would start. Incompatible daemons (for example, a daemon left running from a
    pruned `uv.lock` environment) are stopped and replaced even when their
    socket is listening.
    */
    readonly isDaemonCompatible?: (pid: number, expectedBinary: string) => boolean;
    readonly stopDaemon?: (pid: number) => Promise<void>;
    readonly spawnProcess?: typeof spawn;
    readonly pollIntervalMs?: number;
    readonly startTimeoutMs?: number;
    readonly stopGraceMs?: number;
}

function requireCocoIndexBinary(binary: string | null): string {
    if (binary) return binary;
    throw new Error("AutoDev CocoIndex Code environment is missing; run the AutoDev installer or set AUTODEV_COCOINDEX_BIN");
}

/**
Create a host-side supervisor for `ccc run-daemon`.

If a compatible external host daemon is already listening on the socket, it is
reused and never terminated on `close()`. If the recorded `daemon.pid` belongs
to a live `run-daemon` process from a different binary/environment (for example,
an environment pruned after a `uv.lock` upgrade), the supervisor stops it and
starts the current binary even when the old socket is still listening, so
Seatbelt-confined `ccc mcp` clients never hit protocol/version mismatches and
fail with EPERM trying to stop the daemon themselves.

If no daemon is listening, the supervisor starts `ccc run-daemon` outside
Seatbelt, waits for its socket to accept connections, respawns it on graceful
reload exit (`StopRequest`), and stops only the child it owns on `close()`.

A failed connection does not mean there is no daemon. Upstream listens with a
backlog of one, so a live daemon that is busy or paged out refuses new
connections, and every new daemon unlinks the socket and binds its own; a
supervised daemon never idle-exits, so a daemon displaced that way runs
forever with its embedding worker. The supervisor therefore never starts a
second daemon while a compatible recorded owner process is alive: it waits for
that owner to accept connections and stops it only after it stays unresponsive
for the whole startup budget.
*/
export function createCocoIndexDaemonSupervisor(
    gatewayEnvironment: NodeJS.ProcessEnv,
    options: CocoIndexDaemonSupervisorOptions = {}
): CocoIndexDaemonSupervisor {
    const resolveBinary = options.resolveBinary ?? resolveCocoIndexBinary;
    const isListening = options.isListening ?? isIpcEndpointListening;
    const findDaemonOwner =
        options.findDaemonOwner ??
        ((directory: string) => {
            const pid = readCocoIndexDaemonPid(directory);
            return pid !== null && isCocoIndexDaemonProcess(pid) ? pid : null;
        });
    const isDaemonCompatible = options.isDaemonCompatible ?? isCocoIndexDaemonCompatible;
    const spawnProcess = options.spawnProcess ?? spawn;
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
    const stopDaemon = options.stopDaemon ?? ((pid: number) => stopDaemonProcess(pid, stopGraceMs));

    const runtimeDirectory = cocoIndexRuntimeDirectory(gatewayEnvironment);
    const socketPath = cocoIndexDaemonSocketPath({
        environment: gatewayEnvironment
    });
    const homeDirectory = gatewayEnvironment.HOME?.trim() || homedir();

    let ownedChild: ChildProcess | null = null;
    let ownedChildBinary: string | null = null;
    let ensuring: Promise<void> | null = null;
    let isClosed = false;

    const setOwnedChild = (child: ChildProcess | null, binary: string | null): void => {
        ownedChild = child;
        ownedChildBinary = binary;
    };

    const didStartListening = (): Promise<boolean> =>
        didWaitForProbe(
            {
                probe: () => (isClosed ? Promise.resolve(true) : isListening(socketPath)),
                sleep: delay,
                intervalMs: pollIntervalMs
            },
            startTimeoutMs
        );

    const stopOwnedChild = async (child: ChildProcess): Promise<void> => {
        if (child.exitCode === null && child.signalCode === null) {
            await didStopChild(child, {
                termGraceMs: stopGraceMs,
                killGraceMs: 1000,
                group: true
            });
        }
    };

    const isCompatibleDaemonReady = async (binary: string | null): Promise<boolean> => {
        if (isClosed || (await isListening(socketPath)) || (await didStartListening())) return true;
        requireCocoIndexBinary(binary);
        return false;
    };

    const isOwnedChildReady = async (child: ChildProcess, binary: string | null): Promise<boolean> => {
        const isOwnedCompatible = binary === null || ownedChildBinary === null || isSameExecutablePath(ownedChildBinary, binary);
        if (isOwnedCompatible && (await isCompatibleDaemonReady(binary))) return true;
        if (isClosed) return true;
        requireCocoIndexBinary(binary);
        setOwnedChild(null, null);
        await stopOwnedChild(child);
        return false;
    };

    const isExternalDaemonReady = async (binary: string | null): Promise<boolean> => {
        const owner = findDaemonOwner(runtimeDirectory);
        if (owner === null) return isListening(socketPath);
        const isCompatible = binary === null ? true : isDaemonCompatible(owner, binary);
        if (isCompatible && (await isCompatibleDaemonReady(binary))) return true;
        await stopDaemon(owner);
        return false;
    };

    const startAndWait = async (): Promise<void> => {
        const binary = resolveBinary(gatewayEnvironment);
        const currentOwned = ownedChild;
        const hasLiveOwnedChild = currentOwned?.pid !== undefined && currentOwned.exitCode === null && currentOwned.signalCode === null;
        const isExistingReady = hasLiveOwnedChild ? await isOwnedChildReady(currentOwned, binary) : await isExternalDaemonReady(binary);
        if (isExistingReady || isClosed) return;
        const resolvedBinary = requireCocoIndexBinary(binary);

        mkdirSync(runtimeDirectory, { recursive: true });
        const logPath = path.join(runtimeDirectory, "daemon.log");
        const logFd = openSync(logPath, "w");
        const startedAt = Date.now();
        let child: ChildProcess;
        try {
            child = spawnProcess(resolvedBinary, ["run-daemon"], {
                cwd: homeDirectory,
                env: cocoIndexHostDaemonEnvironment(gatewayEnvironment),
                stdio: ["ignore", logFd, logFd],
                detached: true
            });
        } finally {
            closeSync(logFd);
        }

        setOwnedChild(child, resolvedBinary);
        const childState: { spawnError: Error | null } = { spawnError: null };
        child.once("error", (error) => {
            childState.spawnError = error;
        });
        child.once("exit", (code) => {
            const wasOwned = ownedChild === child;
            if (wasOwned) {
                setOwnedChild(null, null);
            }
            // Graceful exit (e.g. StopRequest after global_settings.yml change):
            // respawn automatically so supervised `ccc mcp` clients waiting on the
            // socket recover without timing out.
            if (wasOwned && !isClosed && code === 0 && Date.now() - startedAt >= MIN_RESPAWN_UPTIME_MS) {
                void ensureRunning().catch(() => {});
            }
        });

        const isReady = await didWaitForProbe(
            {
                probe: async () => {
                    // Check socket before process exit: if another host process won the
                    // bind race and our child exited, the socket is ready.
                    if (isClosed || (await isListening(socketPath))) return true;
                    if (childState.spawnError) {
                        throw new Error(`Failed to start CocoIndex host daemon: ${childState.spawnError.message}`);
                    }
                    if (child.exitCode !== null || child.signalCode !== null) {
                        throw new Error(
                            `CocoIndex host daemon exited before becoming ready (code=${String(child.exitCode)}, signal=${String(child.signalCode)}); see ${logPath}`
                        );
                    }
                    return false;
                },
                sleep: delay,
                intervalMs: pollIntervalMs
            },
            startTimeoutMs
        );
        if (isReady) return;
        throw new Error(`CocoIndex host daemon did not become ready within ${String(startTimeoutMs)}ms; see ${logPath}`);
    };

    const ensureRunning = async (): Promise<void> => {
        if (isClosed) {
            throw new Error("CocoIndex daemon supervisor is closed");
        }
        if (!ensuring) {
            ensuring = (async () => {
                try {
                    await startAndWait();
                } finally {
                    ensuring = null;
                }
            })();
        }
        await ensuring;
    };

    const close = async (): Promise<void> => {
        isClosed = true;
        const child = ownedChild;
        setOwnedChild(null, null);
        if (child) {
            await stopOwnedChild(child);
        }
    };

    return { socketPath, ensureRunning, close };
}
