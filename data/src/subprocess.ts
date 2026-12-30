/**
The Data-owned subprocess runner shared by Data, Runtime and root tooling.

Every short-lived command runs through this module, so a timeout, a
cancellation and the shape of a failure are the same everywhere. Execa owns
the process mechanics: the timeout kills the child, the cancellation aborts
it, and a failure carries the command, the exit code and the output that
explains it.

Two facts are kept apart on purpose. A command that ran and exited with a
non-zero status is a *status*, not an error: the caller asked for a command
and got one, and its own output already explains why it failed. A command
that never produced a status -- it could not be spawned, it timed out, it was
cancelled, or it was terminated by a signal -- is an *error*, because there
is no exit code to report.
*/

import { execa, execaSync } from "execa";

/**
Where a command's output goes.

One value applies to every stream; an array names each stream separately, so a
command can keep ordinary output live while directing diagnostics elsewhere.
A numeric array entry names an already-open native file descriptor.
*/
type CommandStdioTarget = "ignore" | "pipe" | "inherit";

export type CommandStdio = CommandStdioTarget | readonly [CommandStdioTarget, CommandStdioTarget | number, CommandStdioTarget | number];

export interface CommandOptions {
    /**
  The directory the command runs in.
  */
    readonly cwd?: string | undefined;
    /**
  The environment the command runs with. It replaces the environment the
  process itself has, exactly as the process it replaces did; it is not
  extended with it.
  */
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    /**
  Whether to hide the subprocess window on Windows.
  */
    readonly windowsHide?: boolean | undefined;
    /**
  Where the command's output goes.
  */
    readonly stdio?: CommandStdio | undefined;
    /**
  How long the command may run before it is killed.
  */
    readonly timeoutMs?: number | undefined;
    /**
  The signal that stops the command.
  */
    readonly signal?: AbortSignal | undefined;
    /**
  The text the command reads on its standard input. The input is written
  and the stream closed, so a command that reads to end-of-input sees it.
  */
    readonly input?: string | undefined;
    /**
  Whether to preserve one final newline in captured output. Execa strips it
  by default; Node's execFile APIs preserve it.
  */
    readonly stripFinalNewline?: boolean | undefined;
    /**
  The output encoding. Buffer mode makes output limits count bytes; captured
  output is decoded as UTF-8 before it is returned.
  */
    readonly encoding?: "utf8" | "buffer" | undefined;
    /**
  The most output the command may produce. A number bounds each stream;
  an object can set separate `stdout` and `stderr` bounds or one combined
  `all` bound. A command that writes more is killed and reported as an
  `output_limit` failure, so a runaway child cannot grow memory without bound.
  */
    readonly maxOutput?: number | { readonly stdout?: number; readonly stderr?: number; readonly all?: number } | undefined;
    /**
  Whether to capture stdout and stderr together in their observed order.
  */
    readonly all?: boolean | undefined;
    /**
  The signal that kills the command on a timeout or an output overflow.
  SIGTERM, followed by SIGKILL if the child lingers, when not given.
  */
    readonly killSignal?: NodeJS.Signals | undefined;
    /**
  How long a command that was told to stop (timeout, cancellation, output
  overflow) has before it is killed with SIGKILL. Five seconds when not
  given; a blocking command has no grace period.
  */
    readonly killGraceMs?: number | undefined;
}

/**
Why a command produced no status: it ran past its timeout, it was
cancelled, it wrote more than its output limit, it was terminated by a
signal, or it never started.
*/
export type CommandFailure = "timeout" | "cancelled" | "output_limit" | "signal" | "start";

export interface CommandOutcome {
    /**
  The exit code, or null when the command never produced one.
  */
    readonly status: number | null;
    /**
  Why the command produced no status; absent when it has one.
  */
    readonly failure?: CommandFailure | undefined;
    /**
  The failure that stopped the command, when it never produced a status. A
  command that never started carries the spawn error itself, with its
  `code` (ENOENT, EMFILE, ...).
  */
    readonly error?: Error | undefined;
    /**
  The command's standard output, when it was captured.
  */
    readonly stdout: string;
    /**
  The command's standard error, when it was captured.
  */
    readonly stderr: string;
    /**
  The combined stdout and stderr when `all` was requested.
  */
    readonly all?: string | undefined;
    /**
  The signal that terminated the command, when it did not produce a status.
  */
    readonly signal?: NodeJS.Signals | undefined;
}

export interface RunningCommand {
    /**
  The operating-system process identifier, when Execa has assigned one.
  */
    readonly pid?: number | undefined;
    /**
  Send a signal to the child process.
  */
    kill(signal: NodeJS.Signals): boolean;
    /**
  Wait for the child process and report its exit, signal, or start failure.
  */
    wait(): Promise<CommandOutcome>;
}

interface CommandResult {
    readonly exitCode?: number | undefined;
    readonly timedOut: boolean;
    readonly isCanceled: boolean;
    readonly isMaxBuffer: boolean;
    readonly cause?: unknown;
    readonly stdout: string | Uint8Array | undefined;
    readonly stderr: string | Uint8Array | undefined;
    readonly all?: string | Uint8Array | undefined;
    readonly signal?: NodeJS.Signals | undefined;
}

const NO_STATUS_MESSAGES: Readonly<Record<CommandFailure, string>> = {
    timeout: "command timed out",
    cancelled: "command was cancelled",
    output_limit: "command output exceeded its limit",
    signal: "command was terminated by a signal",
    start: "command did not start"
};

function utf8PrefixLength(bytes: Buffer, maxBytes: number): number {
    const length = Math.min(bytes.byteLength, maxBytes);
    let leadingIndex = length - 1;
    while (leadingIndex >= 0 && (bytes[leadingIndex]! & 0b1100_0000) === 0b1000_0000) leadingIndex -= 1;
    if (leadingIndex < 0) return length;

    const leadingByte = bytes[leadingIndex]!;
    const expectedContinuationBytes =
        leadingByte >= 0xf0 && leadingByte <= 0xf4
            ? 3
            : leadingByte >= 0xe0 && leadingByte <= 0xef
              ? 2
              : leadingByte >= 0xc2 && leadingByte <= 0xdf
                ? 1
                : 0;
    const actualContinuationBytes = length - leadingIndex - 1;
    return expectedContinuationBytes > actualContinuationBytes ? leadingIndex : length;
}

function outputText(value: string | Uint8Array | undefined, maxBytes?: number, isTruncated = false): string {
    if (value === undefined) return "";
    const bytes = typeof value === "string" ? Buffer.from(value) : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    if (maxBytes === undefined || (bytes.byteLength <= maxBytes && (!isTruncated || bytes.byteLength !== maxBytes))) {
        return bytes.toString("utf8");
    }
    return bytes.subarray(0, utf8PrefixLength(bytes, maxBytes)).toString("utf8");
}

function failureReason(result: CommandResult): CommandFailure {
    if (result.isMaxBuffer) return "output_limit";
    if (result.timedOut) return "timeout";
    if (result.isCanceled) return "cancelled";
    if (result.signal !== undefined) return "signal";
    return "start";
}

function outcome(result: CommandResult, options: CommandOptions = {}, didExceedCombinedOutputLimit = false): CommandOutcome {
    const maxOutput = options.maxOutput;
    const stdoutLimit = typeof maxOutput === "number" ? maxOutput : (maxOutput?.stdout ?? maxOutput?.all);
    const stderrLimit = typeof maxOutput === "number" ? maxOutput : (maxOutput?.stderr ?? maxOutput?.all);
    const allLimit = typeof maxOutput === "object" ? maxOutput?.all : undefined;
    const isMaxBuffer = result.isMaxBuffer || didExceedCombinedOutputLimit;
    const stdout = outputText(result.stdout, stdoutLimit, isMaxBuffer);
    const stderr = outputText(result.stderr, stderrLimit, isMaxBuffer);
    // Keep partial output within the configured limit even when the final
    // stream chunk overshoots it.
    const captured = {
        ...(options.all === true && result.all !== undefined && { all: outputText(result.all, allLimit, isMaxBuffer) }),
        ...(result.signal !== undefined && { signal: result.signal })
    };
    if (!isMaxBuffer && result.exitCode !== undefined) return { status: result.exitCode, stdout, stderr, ...captured };
    const failure = isMaxBuffer ? "output_limit" : failureReason(result);
    const error =
        failure === "start" && result.cause instanceof Error
            ? result.cause
            : new Error(failure === "signal" ? `command was terminated by signal ${result.signal}` : NO_STATUS_MESSAGES[failure]);
    return { status: null, failure, error, stdout, stderr, ...captured };
}

function execaMaxBuffer(maxOutput: NonNullable<CommandOptions["maxOutput"]>): NonNullable<CommandOptions["maxOutput"]> {
    if (typeof maxOutput !== "object") return maxOutput;
    const { all, ...streams } = maxOutput;
    if (all === undefined) return maxOutput;
    return {
        ...streams,
        stdout: streams.stdout ?? all,
        stderr: streams.stderr ?? all
    };
}

function execaOptions(options: CommandOptions) {
    // Execa 10.2's declarations enumerate descriptors 1–9, although its native
    // stdio path (and Node's spawn) accept arbitrary open output descriptors. Keep
    // that declaration gap at this adapter boundary, not in the caller.
    type ExecaTypedOutputTarget = CommandStdioTarget | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
    type ExecaTypedCommandStdio = CommandStdioTarget | readonly [CommandStdioTarget, ExecaTypedOutputTarget, ExecaTypedOutputTarget];
    const allLimit = typeof options.maxOutput === "object" ? options.maxOutput?.all : undefined;
    return {
        ...(options.cwd !== undefined && { cwd: options.cwd }),
        ...(options.env !== undefined && { env: options.env, extendEnv: false }),
        ...(options.windowsHide !== undefined && { windowsHide: options.windowsHide }),
        ...(options.stdio !== undefined && { stdio: options.stdio as ExecaTypedCommandStdio }),
        ...(options.timeoutMs !== undefined && { timeout: options.timeoutMs }),
        ...(options.input !== undefined && { input: options.input }),
        ...(options.stripFinalNewline !== undefined && { stripFinalNewline: options.stripFinalNewline }),
        ...(options.encoding !== undefined && { encoding: options.encoding }),
        ...(options.maxOutput !== undefined && { maxBuffer: execaMaxBuffer(options.maxOutput) }),
        ...((options.all === true || allLimit !== undefined) && { all: true }),
        ...(options.all === false && allLimit === undefined && { all: false }),
        ...(options.killSignal !== undefined && { killSignal: options.killSignal }),
        reject: false
    } as const;
}

/**
Start a command and keep its process lifecycle behind the shared runner.
`wait` reports the same status/no-status outcome as `runCommand`.
*/
export function startCommand(command: string, arguments_: readonly string[], options: CommandOptions = {}): RunningCommand {
    const subprocess = execa(command, [...arguments_], {
        ...execaOptions(options),
        ...(options.signal !== undefined && { cancelSignal: options.signal }),
        ...(options.killGraceMs !== undefined && { forceKillAfterDelay: options.killGraceMs })
    });
    const allLimit = typeof options.maxOutput === "object" ? options.maxOutput?.all : undefined;
    let didExceedCombinedOutputLimit = false;
    if (allLimit !== undefined) {
        let combinedOutputBytes = 0;
        subprocess.all?.on("data", (chunk: string | Uint8Array) => {
            combinedOutputBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
            if (didExceedCombinedOutputLimit || combinedOutputBytes <= allLimit) return;
            didExceedCombinedOutputLimit = true;
            subprocess.kill(options.killSignal ?? "SIGTERM");
        });
    }
    return {
        pid: subprocess.pid,
        kill: (signal) => subprocess.kill(signal),
        wait: async () => outcome(await subprocess, options, didExceedCombinedOutputLimit)
    };
}

/**
Run a command and wait for it.
*/
export function runCommand(command: string, arguments_: readonly string[], options: CommandOptions = {}): Promise<CommandOutcome> {
    return startCommand(command, arguments_, options).wait();
}

/**
Run a command and wait for it, blocking the caller. A blocking command cannot
be cancelled, so `signal` does not apply.
*/
export function runCommandSync(command: string, arguments_: readonly string[], options: CommandOptions = {}): CommandOutcome {
    return outcome(execaSync(command, [...arguments_], execaOptions(options)), options);
}

/**
The account of a command that did not succeed: the command, its exit status
or the runner's reason it has none, and the child's own output, which is
where the reason it failed actually is.
*/
export function commandFailureMessage(command: string, arguments_: readonly string[], result: CommandOutcome): string {
    const status = result.status === null ? (result.error?.message ?? "command did not exit") : `exit ${result.status}`;
    return [`Command failed (${status}): ${[command, ...arguments_].join(" ")}`, result.stderr.trim(), result.stdout.trim()]
        .filter(Boolean)
        .join("\n");
}

/**
Run a command that has to succeed, blocking the caller, and return its
standard output. A command that exits non-zero, or never produces a status,
throws with its own account of why.
*/
export function runCheckedCommandSync(command: string, arguments_: readonly string[], options: CommandOptions = {}): string {
    const result = runCommandSync(command, arguments_, options);
    if (result.status === 0) return result.stdout;
    throw new Error(commandFailureMessage(command, arguments_, result), {
        cause: result.error
    });
}

/**
Run a command that has to succeed and return its standard output. A command
that exits non-zero, or never produces a status, rejects with its own
account of why.
*/
export async function runCheckedCommand(command: string, arguments_: readonly string[], options: CommandOptions = {}): Promise<string> {
    const result = await runCommand(command, arguments_, options);
    if (result.status === 0) return result.stdout;
    throw new Error(commandFailureMessage(command, arguments_, result), {
        cause: result.error
    });
}

/**
Report whether the OS still holds a process for `pid` (`kill(pid, 0)`).

Invalid, non-positive, or non-integer PIDs are rejected before calling
`process.kill` so callers never accidentally signal PID `0` (the caller's
process group) or `-1`. Returns `true` both when signaling succeeds and when
the process exists under another owner (`EPERM`).
*/
export function isProcessAlive(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
    }
}
