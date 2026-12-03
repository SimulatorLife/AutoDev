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
}

export interface CommandOutcome {
    /**
  The exit code, or null when the command never produced one.
  */
    readonly status: number | null;
    /**
  The failure that stopped the command, when it never produced a status.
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
    readonly cause?: unknown;
    readonly stdout: string | undefined;
    readonly stderr: string | undefined;
}

function outcome(result: CommandResult): CommandOutcome {
    if (result.exitCode !== undefined)
        return {
            status: result.exitCode,
            error: undefined,
            stdout: result.stdout ?? "",
            stderr: result.stderr ?? ""
        };
    const error = result.timedOut
        ? new Error("command timed out")
        : result.isCanceled
          ? new Error("command was cancelled")
          : result.cause instanceof Error
            ? result.cause
            : new Error("command did not exit");
    return {
        status: null,
        error,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? ""
    };
}

/**
Run a command and wait for it.
*/
export async function runCommand(command: string, arguments_: readonly string[], options: CommandOptions = {}): Promise<CommandOutcome> {
    const result = await execa(command, [...arguments_], {
        ...(options.cwd !== undefined && { cwd: options.cwd }),
        ...(options.env !== undefined && { env: options.env, extendEnv: false }),
        ...(options.stdio !== undefined && { stdio: options.stdio }),
        ...(options.timeoutMs !== undefined && { timeout: options.timeoutMs }),
        ...(options.signal !== undefined && { cancelSignal: options.signal }),
        ...(options.input !== undefined && { input: options.input }),
        reject: false
    });
    return outcome(result);
}

/**
Run a command and wait for it, blocking the caller.
*/
export function runCommandSync(command: string, arguments_: readonly string[], options: CommandOptions = {}): CommandOutcome {
    const result = execaSync(command, [...arguments_], {
        ...(options.cwd !== undefined && { cwd: options.cwd }),
        ...(options.env !== undefined && { env: options.env, extendEnv: false }),
        ...(options.stdio !== undefined && { stdio: options.stdio }),
        ...(options.timeoutMs !== undefined && { timeout: options.timeoutMs }),
        ...(options.input !== undefined && { input: options.input }),
        reject: false
    });
    return outcome(result);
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
