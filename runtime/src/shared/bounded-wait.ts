/**
Bounded waits and graceful child termination, built on Node's own timer and
event primitives so no module hand-rolls an unref'd timer racing a promise.

These helpers bound how long a *caller* waits. They are not settlement
evidence: a wait that timed out proves nothing about the work, so callers that
need proof (executor cleanup, command supervision) keep their durable
receipts and only use this to stop waiting.
*/
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

/**
Wait for `work` for at most `milliseconds`. Resolves `true` when the work
settled first (fulfilled or rejected, the rejection is not surfaced), `false`
when the bound elapsed. The timer is always cancelled and never keeps the
process alive.
*/
export async function settledWithin(work: PromiseLike<unknown>, milliseconds: number): Promise<boolean> {
    const timer = new AbortController();
    try {
        return await Promise.race([
            Promise.resolve(work).then(
                () => true,
                () => true
            ),
            delay(milliseconds, false, { signal: timer.signal, ref: false })
        ]);
    } finally {
        timer.abort();
    }
}

/**
Run `work`, rejecting with `expired()` if `milliseconds` elapse first. The
underlying work is not cancelled; pass its own signal for that.
*/
export async function rejectAfter<T>(work: PromiseLike<T>, milliseconds: number, expired: () => Error): Promise<T> {
    const timer = new AbortController();
    try {
        return await Promise.race([
            work,
            delay(milliseconds, undefined, {
                signal: timer.signal,
                ref: false
            }).then(() => {
                throw expired();
            })
        ]);
    } finally {
        timer.abort();
    }
}

function hasExited(child: ChildProcess): boolean {
    return child.exitCode !== null || child.signalCode !== null;
}

/**
Signal a child, or its whole POSIX process group when it leads one, so a
wrapper never orphans its children. Falls back to the direct child when the
group is gone.
*/
export function signalChild(child: ChildProcess, signal: NodeJS.Signals, group: boolean): void {
    if (hasExited(child)) return;
    if (group && process.platform !== "win32" && typeof child.pid === "number") {
        try {
            process.kill(-child.pid, signal);
            return;
        } catch {
            // The group already exited or differs; signal the child itself.
        }
    }
    try {
        child.kill(signal);
    } catch {
        // Already exited.
    }
}

export interface StopChildOptions {
    /**
  How long SIGTERM may take before SIGKILL.
  */
    readonly termGraceMs: number;
    /**
  How long to wait for exit after SIGKILL.
  */
    readonly killGraceMs: number;
    /**
  Signal the whole process group the child leads.
  */
    readonly group?: boolean;
}

/**
SIGTERM, then SIGKILL after the grace, waiting at most the kill grace for the
exit. Resolves `true` when the child was observed to have exited.
*/
export async function stopChild(child: ChildProcess, options: StopChildOptions): Promise<boolean> {
    if (hasExited(child)) return true;
    const group = options.group ?? false;
    const exited = once(child, "exit");
    signalChild(child, "SIGTERM", group);
    if ((await settledWithin(exited, options.termGraceMs)) || hasExited(child)) return true;
    signalChild(child, "SIGKILL", group);
    await settledWithin(exited, options.killGraceMs);
    return hasExited(child);
}
