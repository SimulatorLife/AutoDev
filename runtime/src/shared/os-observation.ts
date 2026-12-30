/**
The one bounded observation of the host operating system: process identity
and existence, command line, working directory, parent, process snapshots,
and the processes that listen on a TCP port.

Every observation is a result, never a guess. A process that is not there
and a port nobody listens on are *successful* observations (`null` and an
empty list). A timeout, a denied read, a capability the platform does not
offer, output that cannot be parsed and a command that failed are all
`unavailable`, and an unavailable observation says nothing about the world:
a caller must never read it as a free port, an exited process or an
unrelated PID. Each query runs one command with a deadline and an output
bound.

The commands are platform specific (`ps`/`lsof` on macOS and Linux,
PowerShell CIM and Get-NetTCPConnection on Windows). Where a platform has no safe
observation the capability is reported `unsupported`; in particular Windows
has no process-group identity, so its snapshots carry `group: null` and
nothing is ever inferred from a group there.
*/

import { readlinkSync } from "node:fs";

import { type CommandOptions, type CommandOutcome, runCommand, runCommandSync } from "@simulatorlife/autodev-data/subprocess";

export type ObservationFailure = "timeout" | "access-denied" | "unsupported" | "malformed" | "command-failed";

export type Observation<T> =
    | { readonly status: "observed"; readonly value: T }
    | { readonly status: "unavailable"; readonly failure: ObservationFailure; readonly detail: string };

export function observed<T>(value: T): Observation<T> {
    return { status: "observed", value };
}

export function unavailable(failure: ObservationFailure, detail: string): Observation<never> {
    return { status: "unavailable", failure, detail };
}

/**
One process as the host snapshot reports it. `group` is null where the
platform has no process-group identity; `state` is the host's state code
(a leading `Z` is a zombie) or `unknown` where the platform reports none.
*/
export interface ProcessRecord {
    readonly parent: number;
    readonly group: number | null;
    readonly state: string;
    readonly started: string;
}

/**
The seams of the host that an observation touches, so the platform
behavior can be exercised on any machine.
*/
export interface ObservationHost {
    readonly platform: NodeJS.Platform;
    readonly run: (command: string, arguments_: readonly string[], options: CommandOptions) => CommandOutcome;
    readonly runAsync?: (command: string, arguments_: readonly string[], options: CommandOptions) => Promise<CommandOutcome>;
    /**
    The existence probe (`kill(pid, 0)`); throws the OS error.
    */
    readonly probePid: (pid: number) => void;
    readonly readLink: (filePath: string) => string;
}

export const systemObservationHost: ObservationHost = {
    platform: process.platform,
    run: runCommandSync,
    runAsync: runCommand,
    probePid: (pid) => {
        process.kill(pid, 0);
    },
    readLink: readlinkSync
};

const QUERY_TIMEOUT_MS = 3000;
/**
How long one ordinary process snapshot may take.
*/
export const PROCESS_SNAPSHOT_TIMEOUT_MS = 4000;
const WINDOWS_TIMEOUT_MS = 15_000;
const QUERY_OUTPUT_LIMIT = 256 * 1024;
const SNAPSHOT_OUTPUT_LIMIT = 8 * 1024 * 1024;
const ACCESS_DENIED: ObservationFailure = "access-denied";
const COMMAND_FAILED: ObservationFailure = "command-failed";
const INVALID_PROCESS_SNAPSHOT = "Invalid host process snapshot.";

const PS = "/bin/ps";
const POWERSHELL = "powershell.exe";
const DENIED = /operation not permitted|permission denied|access is denied|not permitted/iu;
const PROCESS_ID_TOO_LARGE = /process id too large/iu;
const DIGITS = /^\d+$/u;
const PROCESS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S.*)$/u;
const WINDOWS_PROCESS_LINE = /^(\d+) (\d+) (\S+)$/u;
const LINE_SPLIT = /\r?\n/u;
const WHITESPACE = /\s+/u;
const LSOF_NAME_PREFIX = "n";

function isValidPid(pid: number): boolean {
    return Number.isSafeInteger(pid) && pid > 0;
}

function lsofCommand(host: ObservationHost): string {
    return host.platform === "darwin" ? "/usr/sbin/lsof" : "lsof";
}

function queryOptions(host: ObservationHost, extra: CommandOptions = {}): CommandOptions {
    return {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, LC_ALL: "C" },
        timeoutMs: host.platform === "win32" ? WINDOWS_TIMEOUT_MS : QUERY_TIMEOUT_MS,
        killSignal: "SIGKILL",
        windowsHide: true,
        maxOutput: QUERY_OUTPUT_LIMIT,
        ...extra
    };
}

/**
Why a command produced no usable answer. `null` means it ran to a normal
completion (an exit status the caller must interpret).
*/
function commandFailure(command: string, result: CommandOutcome): Observation<never> | null {
    if (result.failure === "timeout") return unavailable("timeout", `${command} timed out.`);
    if (result.failure === "output_limit") return unavailable("malformed", `${command} output exceeded its bound.`);
    if (result.failure === "cancelled") return unavailable(COMMAND_FAILED, `${command} was cancelled.`);
    if (result.status === null) {
        const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT") return unavailable("unsupported", `${command} is not available on this host.`);
        if (code === "EACCES" || code === "EPERM") return unavailable(ACCESS_DENIED, `${command} could not be run: ${code}.`);
        return unavailable(COMMAND_FAILED, `${command} produced no exit status.`);
    }
    return null;
}

/**
An unexpected exit status, classified by what the command said.
*/
function statusFailure(command: string, result: CommandOutcome): Observation<never> {
    const text = `${result.stderr}\n${result.stdout}`;
    if (DENIED.test(text)) return unavailable(ACCESS_DENIED, `${command} was denied.`);
    return unavailable(COMMAND_FAILED, `${command} exited with status ${String(result.status)}.`);
}

function powershell(host: ObservationHost, script: string, extra: CommandOptions = {}): CommandOutcome {
    return host.run(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", script], queryOptions(host, extra));
}

/**
Whether a process exists, by the existence probe. `EPERM` is a process that
exists under another owner.
*/
export function observeProcessExists(pid: number, host: ObservationHost = systemObservationHost): Observation<boolean> {
    if (!isValidPid(pid)) return observed(false);
    try {
        host.probePid(pid);
        return observed(true);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ESRCH") return observed(false);
        if (code === "EPERM") return observed(true);
        return unavailable(COMMAND_FAILED, `Probing process ${pid} failed${code ? `: ${code}` : ""}.`);
    }
}

function windowsProcessScript(pid: number, projection: string): string {
    return `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if (-not $p) { 'absent' } else { 'present'; ${projection} }`;
}

/**
The values after a `present` marker of a Windows process query, or
`absent`, or a failure for any other shape.
*/
function windowsProcessAnswer(result: CommandOutcome): Observation<readonly string[] | null> {
    const failure = commandFailure(POWERSHELL, result);
    if (failure) return failure;
    if (result.status !== 0) return statusFailure(POWERSHELL, result);
    const lines = result.stdout.split(LINE_SPLIT).filter((line) => line.length > 0);
    if (lines.length === 1 && lines[0] === "absent") return observed(null);
    if (lines[0] !== "present") return unavailable("malformed", `${POWERSHELL} answered an unrecognized shape.`);
    return observed(lines.slice(1));
}

/**
The process's start identity: the same pid with a different start is a
different process. `null` is a process that does not exist.
*/
export function observeProcessStart(pid: number, host: ObservationHost = systemObservationHost): Observation<string | null> {
    if (!isValidPid(pid)) return observed(null);
    if (host.platform === "win32") {
        const answer = windowsProcessAnswer(powershell(host, windowsProcessScript(pid, "$p.CreationDate.ToUniversalTime().ToString('o')")));
        if (answer.status === "unavailable") return answer;
        if (answer.value === null) return observed(null);
        const started = answer.value[0]?.trim();
        return started ? observed(started) : unavailable("malformed", "The process start time was not reported.");
    }
    const result = host.run(PS, ["-o", "lstart=", "-p", String(pid)], queryOptions(host));
    const failure = commandFailure(PS, result);
    if (failure) return failure;
    const stdout = result.stdout.trim();
    if (result.status === 0) return observed(stdout.length > 0 ? stdout : null);
    // `ps` exits 1 with no output for a PID that does not exist (some
    // kernels add "process id too large"): an absent process.
    const stderr = result.stderr.trim();
    if (!stdout && result.status === 1 && (!stderr || PROCESS_ID_TOO_LARGE.test(stderr))) return observed(null);
    return statusFailure(PS, result);
}

/**
The command line of a process, `null` when the process does not exist.
*/
export function observeProcessCommandLine(pid: number, host: ObservationHost = systemObservationHost): Observation<string | null> {
    if (!isValidPid(pid)) return observed(null);
    if (host.platform === "win32") {
        const answer = windowsProcessAnswer(powershell(host, windowsProcessScript(pid, "$p.CommandLine")));
        if (answer.status === "unavailable") return answer;
        if (answer.value === null) return observed(null);
        const commandLine = answer.value[0]?.trim();
        // Windows reports no command line for a process it will not show.
        return commandLine ? observed(commandLine) : unavailable(ACCESS_DENIED, "The process command line is not readable.");
    }
    const result = host.run(PS, ["-p", String(pid), "-o", "command="], queryOptions(host));
    const failure = commandFailure(PS, result);
    if (failure) return failure;
    const stdout = result.stdout.trim();
    if (result.status === 0) return stdout ? observed(stdout) : unavailable("malformed", "ps reported a process without a command line.");
    if (!stdout && result.status === 1 && (!result.stderr.trim() || PROCESS_ID_TOO_LARGE.test(result.stderr))) return observed(null);
    return statusFailure(PS, result);
}

/**
The parent of a process, `null` when the process does not exist.
*/
export function observeParentPid(pid: number, host: ObservationHost = systemObservationHost): Observation<number | null> {
    if (!isValidPid(pid)) return observed(null);
    if (host.platform === "win32") {
        const answer = windowsProcessAnswer(powershell(host, windowsProcessScript(pid, "$p.ParentProcessId")));
        if (answer.status === "unavailable") return answer;
        if (answer.value === null) return observed(null);
        const parent = answer.value[0]?.trim() ?? "";
        return DIGITS.test(parent) ? observed(Number(parent)) : unavailable("malformed", "The parent process id was not reported.");
    }
    const result = host.run(PS, ["-o", "ppid=", "-p", String(pid)], queryOptions(host));
    const failure = commandFailure(PS, result);
    if (failure) return failure;
    const stdout = result.stdout.trim();
    if (result.status === 0) return DIGITS.test(stdout) ? observed(Number(stdout)) : unavailable("malformed", "ps reported no parent process id.");
    if (!stdout && result.status === 1 && (!result.stderr.trim() || PROCESS_ID_TOO_LARGE.test(result.stderr))) return observed(null);
    return statusFailure(PS, result);
}

/**
Where an existence check is the same as an unreadable answer: a process that
`ps` cannot find is absent only when the existence probe agrees.
*/
function absentOrUnreadable<T>(pid: number, host: ObservationHost, unreadable: Observation<T>): Observation<T | null> {
    const exists = observeProcessExists(pid, host);
    if (exists.status === "unavailable") return exists;
    return exists.value ? unreadable : observed(null);
}

function observeLinuxWorkingDirectory(pid: number, host: ObservationHost): Observation<string | null> {
    try {
        return observed(host.readLink(`/proc/${pid}/cwd`));
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return absentOrUnreadable(pid, host, unavailable("unsupported", "/proc is not available."));
        if (code === "EACCES" || code === "EPERM") return unavailable(ACCESS_DENIED, `The working directory of ${pid} is not readable.`);
        return unavailable(COMMAND_FAILED, `Reading the working directory of ${pid} failed.`);
    }
}

/**
The current working directory of a process, `null` when the process does
not exist. Windows has no safe observation of it.
*/
export function observeWorkingDirectory(pid: number, host: ObservationHost = systemObservationHost): Observation<string | null> {
    if (!isValidPid(pid)) return observed(null);
    if (host.platform === "win32") return unavailable("unsupported", "A process working directory cannot be observed on Windows.");
    if (host.platform === "linux") return observeLinuxWorkingDirectory(pid, host);
    const command = lsofCommand(host);
    const result = host.run(command, ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], queryOptions(host));
    const failure = commandFailure(command, result);
    if (failure) return failure;
    if (result.status === 0) {
        const name = result.stdout.split(LINE_SPLIT).find((line) => line.startsWith(LSOF_NAME_PREFIX));
        return name ? observed(name.slice(LSOF_NAME_PREFIX.length)) : unavailable("malformed", "lsof reported no working directory.");
    }
    // lsof exits 1 with no output both for a missing process and for one it
    // may not inspect, so the existence probe decides which.
    if (result.status === 1 && !result.stdout.trim() && !result.stderr.trim()) {
        return absentOrUnreadable(pid, host, unavailable(ACCESS_DENIED, `The working directory of ${pid} is not readable.`));
    }
    return statusFailure(command, result);
}

function parseListenerPids(output: string): Observation<readonly number[]> {
    const pids = new Set<number>();
    for (const token of output.split(WHITESPACE)) {
        if (!token) continue;
        if (!DIGITS.test(token)) return unavailable("malformed", "A listener process id was not numeric.");
        pids.add(Number(token));
    }
    return observed([...pids].sort((left, right) => left - right));
}

function parseWindowsListeners(output: string): Observation<readonly number[]> {
    const lines = output
        .split(LINE_SPLIT)
        .map((line) => line.trim())
        .filter(Boolean);
    if (lines.length === 1 && lines[0] === "none") return observed([]);
    if (lines[0] !== "listeners" || lines.length < 2) return unavailable("malformed", "PowerShell returned an unrecognized listener shape.");
    const pids = new Set<number>();
    for (const line of lines.slice(1)) {
        if (!DIGITS.test(line)) return unavailable("malformed", "A listener process id was not numeric.");
        const pid = Number(line);
        if (!isValidPid(pid)) return unavailable("malformed", "A listener process id was outside the supported range.");
        pids.add(pid);
    }
    return observed([...pids].sort((left, right) => left - right));
}

/**
Every process listening on a TCP port, in numeric order; an empty list is a
port nobody listens on. A listener the caller may not inspect can be
invisible to `lsof`, which is a limit of the host, not of the answer.
*/
export function observeTcpListeners(port: number, host: ObservationHost = systemObservationHost): Observation<readonly number[]> {
    if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) return unavailable("malformed", `${String(port)} is not a TCP port.`);
    if (host.platform === "win32") {
        const script = `try { $connections = @(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction Stop); if ($connections.Count -eq 0) { 'none' } else { 'listeners'; $connections | ForEach-Object { [string]$_.OwningProcess } } } catch { [Console]::Error.WriteLine('listener query failed'); exit 1 }`;
        const result = powershell(host, script, { maxOutput: QUERY_OUTPUT_LIMIT });
        const failure = commandFailure(POWERSHELL, result);
        if (failure) return failure;
        return result.status === 0 ? parseWindowsListeners(result.stdout) : statusFailure(POWERSHELL, result);
    }
    const command = lsofCommand(host);
    const result = host.run(command, ["-nP", `-tiTCP:${port}`, "-sTCP:LISTEN"], queryOptions(host));
    const failure = commandFailure(command, result);
    if (failure) return failure;
    if (result.status === 0) {
        const listeners = parseListenerPids(result.stdout);
        return listeners.status === "observed" && listeners.value.length === 0
            ? unavailable("malformed", "lsof succeeded without listing a listener.")
            : listeners;
    }
    // lsof exits 1 with no output and no complaint when nothing listens.
    if (result.status === 1 && !result.stdout.trim() && !result.stderr.trim()) return observed([]);
    return statusFailure(command, result);
}

/**
Parse a POSIX `ps -A -o pid= -o ppid= -o pgid= -o stat= -o lstart=` snapshot.
Malformed output is rejected rather than read as an absent process, and the
snapshot must contain `requiredPid` (the observer itself) or it is
incomplete. Zombie records are kept for ancestry.
*/
export function parsePosixProcessSnapshot(output: string, requiredPid: number): Map<number, ProcessRecord> {
    const processes = new Map<number, ProcessRecord>();
    for (const line of output.split("\n")) {
        if (!line.trim()) continue;
        const match = PROCESS_LINE.exec(line);
        if (!match) throw new Error(INVALID_PROCESS_SNAPSHOT);
        const pid = Number(match[1]);
        const parent = Number(match[2]);
        const group = Number(match[3]);
        const state = match[4];
        const started = match[5]?.trim() ?? "";
        if (!state || !started || !Number.isSafeInteger(pid) || !Number.isSafeInteger(parent) || !Number.isSafeInteger(group) || processes.has(pid))
            throw new Error(INVALID_PROCESS_SNAPSHOT);
        if (pid === 0) continue;
        processes.set(pid, { parent, group, state, started });
    }
    if (!processes.has(requiredPid)) throw new Error("Host process snapshot is unavailable.");
    return processes;
}

function parseWindowsProcessSnapshot(output: string, requiredPid: number): Map<number, ProcessRecord> {
    const processes = new Map<number, ProcessRecord>();
    for (const line of output.split(LINE_SPLIT)) {
        if (!line.trim()) continue;
        const match = WINDOWS_PROCESS_LINE.exec(line.trim());
        if (!match) throw new Error(INVALID_PROCESS_SNAPSHOT);
        const pid = Number(match[1]);
        if (processes.has(pid)) throw new Error(INVALID_PROCESS_SNAPSHOT);
        if (pid === 0) continue;
        // No process-group identity and no state code exist here; the
        // parent chain and start time are the only evidence reported.
        processes.set(pid, { parent: Number(match[2]), group: null, state: "unknown", started: match[3] ?? "" });
    }
    if (!processes.has(requiredPid)) throw new Error("Host process snapshot is unavailable.");
    return processes;
}

interface ProcessSnapshotQuery {
    readonly command: string;
    readonly arguments_: readonly string[];
    readonly options: CommandOptions;
}

function processSnapshotQuery(host: ObservationHost): ProcessSnapshotQuery {
    const isWindows = host.platform === "win32";
    return isWindows
        ? {
              command: POWERSHELL,
              arguments_: [
                  "-NoProfile",
                  "-NonInteractive",
                  "-Command",
                  "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToUniversalTime().ToString('o') }"
              ],
              options: queryOptions(host, { maxOutput: SNAPSHOT_OUTPUT_LIMIT })
          }
        : {
              command: PS,
              arguments_: ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "stat=", "-o", "lstart="],
              options: queryOptions(host, { timeoutMs: PROCESS_SNAPSHOT_TIMEOUT_MS, maxOutput: SNAPSHOT_OUTPUT_LIMIT })
          };
}

function processSnapshotResult(
    requiredPid: number,
    host: ObservationHost,
    command: string,
    result: CommandOutcome
): Observation<Map<number, ProcessRecord>> {
    const failure = commandFailure(command, result);
    if (failure) return failure;
    if (result.status !== 0) return statusFailure(command, result);
    try {
        return observed(
            host.platform === "win32"
                ? parseWindowsProcessSnapshot(result.stdout, requiredPid)
                : parsePosixProcessSnapshot(result.stdout, requiredPid)
        );
    } catch (error) {
        return unavailable("malformed", error instanceof Error ? error.message : INVALID_PROCESS_SNAPSHOT);
    }
}

/**
Every process on the host, which must include requiredPid (normally the observer's own PID)
for the snapshot to count as complete.
*/
export function observeProcessSnapshot(requiredPid: number, host: ObservationHost = systemObservationHost): Observation<Map<number, ProcessRecord>> {
    const query = processSnapshotQuery(host);
    return processSnapshotResult(requiredPid, host, query.command, host.run(query.command, query.arguments_, query.options));
}

/**
How long a caller waits for a snapshot, and the signal that ends the wait.
*/
export interface ProcessSnapshotWait {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

/**
Asynchronous variant for event loops that cannot tolerate a blocking process
snapshot. Hosts without an asynchronous runner use the synchronous seam for
deterministic tests.
*/
export async function observeProcessSnapshotAsync(
    requiredPid: number,
    { host = systemObservationHost, ...wait }: ProcessSnapshotWait & { readonly host?: ObservationHost } = {}
): Promise<Observation<Map<number, ProcessRecord>>> {
    if (!host.runAsync) return observeProcessSnapshot(requiredPid, host);
    const query = processSnapshotQuery(host);
    const result = await host.runAsync(query.command, query.arguments_, { ...query.options, ...wait });
    return processSnapshotResult(requiredPid, host, query.command, result);
}

/**
How a recorded process compares with the host now. `unknown` is never a
license to signal or to declare the process gone.
*/
export type RecordedProcessState = "absent" | "same" | "replaced" | "unknown";

/**
Compare a recorded process (its PID and start identity) with the host. Without
a recorded start there is no identity to compare, so a live PID is `same`
only by existence.
*/
export function observeRecordedProcess(
    pid: number,
    expectedStart: string | null,
    host: ObservationHost = systemObservationHost
): RecordedProcessState {
    const exists = observeProcessExists(pid, host);
    if (exists.status === "unavailable") return "unknown";
    if (!exists.value) return "absent";
    if (!expectedStart) return "same";
    const start = observeProcessStart(pid, host);
    // The probe saw the process but the listing did not: unresolved, not a
    // different owner.
    if (start.status === "unavailable" || start.value === null) return "unknown";
    return start.value === expectedStart ? "same" : "replaced";
}
