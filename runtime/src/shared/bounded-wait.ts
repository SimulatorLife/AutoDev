/**
Bounded waits, readiness polling and graceful child termination, built on
Node's own timer and event primitives so no module hand-rolls an unref'd
timer racing a promise or its own deadline-poll loop.

These helpers bound how long a *caller* waits. They are not settlement
evidence: a wait that timed out proves nothing about the work, so callers that
need proof (executor cleanup, command supervision) keep their durable
receipts and only use this to stop waiting.
*/
import type { ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import { isRecord } from "@simulatorlife/autodev-core";

/**
Settle `work` into a `true` observation: a rejection still counts as settled,
so the caller learns only that the work finished one way or the other.
*/
async function didSettle(work: PromiseLike<unknown>): Promise<boolean> {
    try {
        await work;
    } catch {
        // A rejection is settlement evidence too; it is deliberately not surfaced.
    }
    return true;
}

/**
Wait for `work` for at most `milliseconds`. Resolves `true` when the work
settled first (fulfilled or rejected, the rejection is not surfaced), `false`
when the bound elapsed or `signal` was aborted. Aborting stops only this wait;
it does not cancel `work`. The timer and abort listener are always cleaned up.
*/
export async function didSettleWithin(work: PromiseLike<unknown>, milliseconds: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;

    const timer = new AbortController();
    let onAbort: (() => void) | undefined;
    const aborted = signal
        ? new Promise<boolean>((resolve) => {
              onAbort = () => resolve(false);
              signal.addEventListener("abort", onAbort, { once: true });
          })
        : undefined;
    try {
        return await Promise.race([didSettle(work), delay(milliseconds, false, { signal: timer.signal, ref: false }), ...(aborted ? [aborted] : [])]);
    } finally {
        timer.abort();
        if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
}

/**
Wait out the bound, then fail with the caller's expiry error.
*/
async function expireAfter(milliseconds: number, expired: () => Error, signal: AbortSignal): Promise<never> {
    await delay(milliseconds, undefined, { signal, ref: false });
    throw expired();
}

/**
Run `work`, rejecting with `expired()` if `milliseconds` elapse first. The
underlying work is not cancelled; pass its own signal for that.
*/
export async function rejectAfter<T>(work: PromiseLike<T>, milliseconds: number, expired: () => Error): Promise<T> {
    const timer = new AbortController();
    try {
        return await Promise.race([work, expireAfter(milliseconds, expired, timer.signal)]);
    } finally {
        timer.abort();
    }
}

/**
Gap between readiness probes when the caller names none, bounded by the
remaining wait budget.
*/
const DEFAULT_PROBE_INTERVAL_MS = 100;

export interface ProbeWaitDependencies {
    /**
  One observation: true when ready. A probe that throws ends the wait with
  that error, which is how a caller reports a dependency that can no longer
  become ready (its process exited) instead of waiting out the budget.
  */
    readonly probe: () => Promise<boolean>;
    readonly sleep: (ms: number) => Promise<void>;
    /**
  Gap between observations; 100ms when not given.
  */
    readonly intervalMs?: number;
}

/**
Poll until a readiness probe answers, on a monotonic clock, and perform one
final observation at the deadline so a dependency that became ready during
the last sleep still counts. Individual probes must be bounded by their
owner; the last probe may finish after the wait budget. An invalid budget is
a configuration error.
*/
export async function didWaitForProbe(dependencies: ProbeWaitDependencies, timeoutMs: number): Promise<boolean> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
        throw new RangeError("Readiness timeout must be finite and nonnegative.");
    }
    const intervalMs = dependencies.intervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop -- observe sequentially; never overlap probes.
        if (await dependencies.probe()) return true;
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        // eslint-disable-next-line no-await-in-loop -- respect the readiness budget.
        await dependencies.sleep(Math.min(intervalMs, Math.ceil(remaining)));
    }
    return dependencies.probe();
}

function hasExited(child: ChildProcess): boolean {
    return child.exitCode !== null || child.signalCode !== null;
}

/**
Observe, without signalling it, that no process is in a POSIX group. This is
not proof that descendants could not have escaped the group.
*/
export function isPosixGroupAbsent(group: number): boolean {
    try {
        process.kill(-group, 0);
        return false;
    } catch (error) {
        return isRecord(error) && error.code === "ESRCH";
    }
}

/**
Observe absence of the exited child's independent POSIX group. Never signal a
group after its leader exits; the ID could have been recycled.
*/
export function didObserveExitedPosixGroupAbsent(child: ChildProcess): boolean {
    if (!hasExited(child) || process.platform === "win32" || typeof child.pid !== "number") return false;
    return isPosixGroupAbsent(child.pid);
}

/**
Signal a child, or its whole POSIX process group when it leads one, so a
wrapper never orphans its children. Falls back to the direct child when the
group is gone.
*/
export function signalChild(child: ChildProcess, signal: NodeJS.Signals, isGroup: boolean): void {
    if (hasExited(child)) return;
    if (isGroup && process.platform !== "win32" && typeof child.pid === "number") {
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
    Optional time for a child already asked to close gracefully to exit before any signal.
    */
    readonly gracefulExitMs?: number;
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

function ignoreChildStopError(): void {}

/**
SIGTERM, then SIGKILL after the grace, waiting at most the kill grace for the
exit. Resolves `true` when the child was observed to have exited.
*/
export async function didStopChild(child: ChildProcess, options: StopChildOptions): Promise<boolean> {
    if (hasExited(child)) return true;
    const group = options.group ?? false;
    // `events.once(child, "exit")` also rejects on an error, but a failed signal is not exit evidence.
    // Observe only the exit; leave existing error observers intact while the stop is in progress.
    const { promise: exited, resolve } = Promise.withResolvers<void>();
    const onExit = (): void => resolve();
    child.once("exit", onExit);
    child.on("error", ignoreChildStopError);
    try {
        if (options.gracefulExitMs !== undefined) {
            await didSettleWithin(exited, options.gracefulExitMs);
            if (hasExited(child)) return true;
        }
        signalChild(child, "SIGTERM", group);
        await didSettleWithin(exited, options.termGraceMs);
        if (hasExited(child)) return true;
        signalChild(child, "SIGKILL", group);
        await didSettleWithin(exited, options.killGraceMs);
        return hasExited(child);
    } finally {
        child.off("exit", onExit);
        child.off("error", ignoreChildStopError);
    }
}
