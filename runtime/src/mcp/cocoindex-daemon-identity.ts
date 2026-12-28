/**
The host-side identity of the shared CocoIndex Code daemon: where its runtime
directory and socket live, which live process owns it, whether that process
is the binary this host would start, and the environment its child may see.

The supervisor in `cocoindex-daemon.ts` owns the daemon's lifecycle; this
module owns the facts the supervisor decides on.
*/
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { isProcessAlive, runCommandSync } from "@simulatorlife/autodev-data/subprocess";

import { didWaitForProbe } from "../shared/bounded-wait.ts";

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

export function isSameExecutablePath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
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
export function readProcessCommand(pid: number): ProcessCommand | null {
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
Stop a daemon this supervisor did not spawn. Supervised daemons are started
detached as their own process group, which also holds their embedding and
resource-tracker workers. Re-verifies process identity before signaling so a
reused PID is never terminated.
*/
export async function stopDaemonProcess(pid: number, termGraceMs: number): Promise<void> {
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
