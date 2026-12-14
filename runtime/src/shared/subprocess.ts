/**
The canonical subprocess runner.

Every short-lived command the Runtime starts runs through this module, so a
timeout, a cancellation and the shape of a failure are the same everywhere.
execa owns the process mechanics: the timeout kills the child, the
cancellation aborts it, and a failure carries the command, the exit code and
the output that explains it.

Two facts are kept apart on purpose. A command that ran and exited with a
non-zero status is a *status*, not an error: the caller asked for a command
and got one, and its own output already explains why it failed. A command
that never produced a status -- it could not be spawned, it timed out, or it
was cancelled -- is an *error*, because there is no exit code to report.
*/

import { execa, execaSync } from "execa";

/**
Where a command's output goes.

One value applies to every stream; an array names each stream separately, so a
command can keep its diagnostics on the terminal while its ordinary output
stays out of the way.
*/
export type CommandStdio =
    "ignore" | "pipe" | "inherit" | readonly ["ignore" | "pipe" | "inherit", "ignore" | "pipe" | "inherit", "ignore" | "pipe" | "inherit"];

export interface CommandOptions {
    /**
  The directory the command runs in.
  */
    readonly cwd?: string | undefined;
    /**
  The environment the command runs with. It replaces the environment the
  Runtime itself has, exactly as the process it replaces did; it is not
  extended with it.
  */
    readonly env?: NodeJS.ProcessEnv | undefined;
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
  The most output the command may produce on one stream. A command that
  writes more is killed and reported as an `output_limit` failure, so a
  runaway child cannot grow the Runtime's memory without bound.
  */
    readonly maxOutput?: number | undefined;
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
cancelled, it wrote more than its output limit, or it never started.
*/
export type CommandFailure = "timeout" | "cancelled" | "output_limit" | "start";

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
}

interface CommandResult {
    readonly exitCode?: number | undefined;
    readonly timedOut: boolean;
    readonly isCanceled: boolean;
    readonly isMaxBuffer: boolean;
    readonly cause?: unknown;
    readonly stdout: string | undefined;
    readonly stderr: string | undefined;
}

const NO_STATUS_MESSAGES: Readonly<Record<CommandFailure, string>> = {
    timeout: "command timed out",
    cancelled: "command was cancelled",
    output_limit: "command output exceeded its limit",
    start: "command did not start"
};

function outcome(result: CommandResult): CommandOutcome {
    const stdout = result.stdout ?? "";
    const stderr = result.stderr ?? "";
    // An overflowing command is killed mid-write: whatever status it reports,
    // its output is truncated and cannot be trusted as its answer.
    if (!result.isMaxBuffer && result.exitCode !== undefined) return { status: result.exitCode, stdout, stderr };
    const failure: CommandFailure = result.isMaxBuffer ? "output_limit" : result.timedOut ? "timeout" : result.isCanceled ? "cancelled" : "start";
    const error = failure === "start" && result.cause instanceof Error ? result.cause : new Error(NO_STATUS_MESSAGES[failure]);
    return { status: null, failure, error, stdout, stderr };
}

function execaOptions(options: CommandOptions) {
    return {
        ...(options.cwd !== undefined && { cwd: options.cwd }),
        ...(options.env !== undefined && { env: options.env, extendEnv: false }),
        ...(options.stdio !== undefined && { stdio: options.stdio }),
        ...(options.timeoutMs !== undefined && { timeout: options.timeoutMs }),
        ...(options.input !== undefined && { input: options.input }),
        ...(options.maxOutput !== undefined && { maxBuffer: options.maxOutput }),
        ...(options.killSignal !== undefined && { killSignal: options.killSignal }),
        reject: false
    } as const;
}

/**
Run a command and wait for it.
*/
export async function runCommand(command: string, arguments_: readonly string[], options: CommandOptions = {}): Promise<CommandOutcome> {
    const result = await execa(command, [...arguments_], {
        ...execaOptions(options),
        ...(options.signal !== undefined && { cancelSignal: options.signal }),
        ...(options.killGraceMs !== undefined && { forceKillAfterDelay: options.killGraceMs })
    });
    return outcome(result);
}

/**
Run a command and wait for it, blocking the caller. A blocking command cannot
be cancelled, so `signal` does not apply.
*/
export function runCommandSync(command: string, arguments_: readonly string[], options: CommandOptions = {}): CommandOutcome {
    return outcome(execaSync(command, [...arguments_], execaOptions(options)));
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
