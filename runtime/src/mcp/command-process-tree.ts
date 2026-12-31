/**
Track command descendants across process groups without blocking the broker.
A process group is not a lifetime boundary. All command descendants inherit
the command's Seatbelt profile, regardless of their process group.
*/
import type { ChildProcess } from "node:child_process";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import {
    type Observation,
    type ObservationFailure,
    observeProcessSnapshotAsync,
    observeProcessStart,
    observeRecordedProcess,
    PROCESS_SNAPSHOT_TIMEOUT_MS,
    type ProcessRecord,
    type ProcessSnapshotWait
} from "../shared/os-observation.ts";
import { CLEANUP_BUDGET_MS, CommandProcessLedger, type CommandProcessNode } from "./command-process-ledger.ts";

interface TerminationState {
    permanentFailure: unknown;
    transientSnapshotFailure: unknown;
}

/**
Clear the transient snapshot failure after a successful observation.
*/
function clearTransientSnapshotFailure(state: TerminationState): void {
    state.transientSnapshotFailure = undefined;
}

const FREEZE_ROUNDS = 8;
const FREEZE_INTERVAL_MS = 25;
export const PROCESS_OBSERVATION_INTERVAL_MS = 1000;
const PROCESS_OBSERVATION_MAX_CONSECUTIVE_FAILURES = 5;

/**
Retry transient observations only while the gate has not received a launch
record. No command/provider code can run during these retries. A failed
observation after release still requires uncertain-cleanup handling.
*/
export async function observeExecutorGate(tree: CommandProcessTree, canObserve: () => boolean): Promise<void> {
    const retryDelaysMs = [50, 150];
    for (let attempt = 0; attempt < 3 && canObserve(); attempt++) {
        try {
            // eslint-disable-next-line no-await-in-loop -- bounded sequential pre-launch observation
            await tree.observe();
            if (tree.hasObservedIndependentRoot) return;
        } catch {
            // The gate is still closed; retrying observation is not replaying work.
        }
        const waitMs = retryDelaysMs[attempt];
        if (waitMs !== undefined && canObserve()) {
            // eslint-disable-next-line no-await-in-loop -- brief backoff between pre-launch snapshots
            await delay(waitMs);
        }
    }
    if (canObserve()) throw new Error("Executor launch gate could not establish process ownership.");
}

/**
No asynchronous boundary between ownership/cancellation check and release.
*/
export function didReleaseObservedExecutor(
    child: ChildProcess,
    tree: CommandProcessTree,
    payload: string,
    canRelease: () => boolean,
    markReleased: () => void
): boolean {
    if (!canRelease() || child.exitCode !== null || child.signalCode !== null) return false;
    if (!tree.hasObservedIndependentRoot) throw new Error("Executor root identity or independent process group was not observed.");
    const channel = child.stdio[3];
    if (!(channel instanceof Writable) || channel.destroyed || !channel.writable) throw new Error("Executor launch gate is unavailable.");
    // An attempted write has an uncertain outcome until cleanup. Callers must
    // not retry it. Never send the recovery inode or supervisor IPC descriptor.
    markReleased();
    channel.end(payload);
    return true;
}

/**
Why a process observation failed; `unclassified` is a failure that was not the
host refusing an answer.
*/
export type ProcessObservationFailureCause = ObservationFailure | "unclassified";

class HostObservationError extends Error {
    readonly failure: ObservationFailure;

    constructor(failure: ObservationFailure, detail: string) {
        super(`Host process observation failed (${failure}): ${detail}`);
        this.name = "HostObservationError";
        this.failure = failure;
    }
}

/**
The observed value, or an error naming why the host could not be observed:
a failed observation is never an absent process.
*/
function observedOrThrow<T>(observation: Observation<T>): T {
    if (observation.status === "observed") return observation.value;
    throw new HostObservationError(observation.failure, observation.detail);
}

async function readProcesses(wait?: ProcessSnapshotWait): Promise<Map<number, ProcessRecord>> {
    return observedOrThrow(await observeProcessSnapshotAsync(process.pid, wait));
}

/**
Read one process's OS start identity for PID-reuse-safe verification.
Returns `null` when the PID does not exist; throws when host process
observation itself fails so callers remain fail-closed.
*/
export function readProcessStartIdentitySync(pid: number): string | null {
    return observedOrThrow(observeProcessStart(pid));
}

/**
Determine whether the recorded process still exists. When a start identity
was captured, a reused PID cannot stand in for its original owner. An
observation that fails while the PID may exist stays fail-closed: the
process is treated as alive.
*/
export function isRecordedProcessAlive(pid: number, expectedStart: string | null = null): boolean {
    const state = observeRecordedProcess(pid, expectedStart);
    return state === "same" || state === "unknown";
}

export interface ProcessTreeObserverOptions {
    readonly intervalMs?: number;
    /**
  How long an observation may be outstanding before it counts as a failure,
  and again for every further period it stays outstanding.
  */
    readonly attemptMs?: number;
    readonly maxConsecutiveFailures?: number;
    readonly isActive?: () => boolean;
    readonly onSuccess?: () => void;
    readonly onTransientFailure?: (consecutiveFailures: number, cause: ProcessObservationFailureCause) => void;
    readonly onRecovered?: (priorFailures: number) => void;
    readonly onPersistentFailure?: (consecutiveFailures: number, cause: ProcessObservationFailureCause) => void;
}

/**
Shared background process-tree observer for both ACP and Commands supervisors.
Isolated transient host snapshot stalls (for example, `/bin/ps` contention
under heavy parallel load) are retried instead of poisoning settlement or
aborting healthy work. Persistent consecutive failures still fail closed.

A host too busy to list its processes in time is not helped by ending the
listing and starting another: that throws away the work done and adds more. One
listing is left to finish within the whole failure budget, and each period it
is outstanding counts as a failure, so the budget is no longer than that of
separate attempts and a late answer is still an answer.
*/
export function startProcessTreeObserver(
    tree: CommandProcessTree,
    options: ProcessTreeObserverOptions = {}
): {
    stop(): Promise<void>;
    readonly consecutiveFailures: number;
    readonly transientFailures: number;
    readonly persistentlyFailed: boolean;
} {
    const intervalMs = options.intervalMs ?? PROCESS_OBSERVATION_INTERVAL_MS;
    const attemptMs = options.attemptMs ?? PROCESS_SNAPSHOT_TIMEOUT_MS;
    const maxFailures = options.maxConsecutiveFailures ?? PROCESS_OBSERVATION_MAX_CONSECUTIVE_FAILURES;
    let isStopped = false;
    let attempt: { readonly startedAt: number; readonly controller: AbortController } | undefined;
    let observing: Promise<void> | undefined;
    let consecutiveFailures = 0;
    let transientFailures = 0;
    let isPersistentlyFailed = false;

    const recordFailure = (cause: ProcessObservationFailureCause): void => {
        consecutiveFailures += 1;
        transientFailures += 1;
        if (consecutiveFailures < maxFailures) {
            options.onTransientFailure?.(consecutiveFailures, cause);
            return;
        }
        attempt?.controller.abort();
        if (isPersistentlyFailed) return;
        isPersistentlyFailed = true;
        options.onPersistentFailure?.(consecutiveFailures, cause);
    };

    const observeOnce = async (): Promise<void> => {
        const controller = new AbortController();
        attempt = { startedAt: performance.now(), controller };
        const outstanding = setInterval(() => {
            if (!controller.signal.aborted) recordFailure("timeout");
        }, attemptMs);
        outstanding.unref();
        try {
            await tree.observe({ timeoutMs: attemptMs * maxFailures, signal: controller.signal });
            if (controller.signal.aborted) return;
            const prior = consecutiveFailures;
            consecutiveFailures = 0;
            if (prior > 0) options.onRecovered?.(prior);
            options.onSuccess?.();
        } catch (error) {
            // An observation this owner ended is not a further failure.
            if (!controller.signal.aborted) recordFailure(error instanceof HostObservationError ? error.failure : "unclassified");
        } finally {
            clearInterval(outstanding);
            attempt = undefined;
            observing = undefined;
        }
    };

    const tick = (): void => {
        if (isStopped || observing || options.isActive?.() === false) return;
        observing = observeOnce();
    };

    const timer = setInterval(tick, intervalMs);
    timer.unref();

    return {
        async stop(): Promise<void> {
            isStopped = true;
            clearInterval(timer);
            if (!attempt) return;
            // The observation in flight may hold the last sight of a
            // descendant, so it keeps its ordinary time, and no longer.
            const { startedAt, controller } = attempt;
            const expiry = setTimeout(
                () => {
                    controller.abort();
                },
                Math.max(0, attemptMs - (performance.now() - startedAt))
            );
            try {
                await observing;
            } finally {
                clearTimeout(expiry);
            }
        },
        get consecutiveFailures(): number {
            return consecutiveFailures;
        },
        get transientFailures(): number {
            return transientFailures;
        },
        get persistentlyFailed(): boolean {
            return isPersistentlyFailed;
        }
    };
}

function signalProcess(pid: number, signal: NodeJS.Signals): void {
    try {
        process.kill(pid, signal);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
}

export interface CommandProcessTreeHost {
    readonly snapshot: (wait?: ProcessSnapshotWait) => Promise<Map<number, ProcessRecord>>;
    readonly signal: (pid: number, signal: NodeJS.Signals) => void;
    readonly now: () => number;
    readonly pause: (milliseconds: number) => Promise<unknown>;
}

const defaultProcessTreeHost: CommandProcessTreeHost = {
    snapshot: readProcesses,
    signal: signalProcess,
    now: () => performance.now(),
    pause: delay
};

/**
One in-flight OS snapshot per command, shared by periodic observation and
cleanup. Snapshot-based tracking still cannot prove ownership of a child
that changes group and is fully orphaned between observations.
*/
export class CommandProcessTree {
    private readonly rootPid: number | undefined;
    private readonly host: CommandProcessTreeHost;
    private readonly ledger = new CommandProcessLedger();
    private rootExited = false;
    private pending: Promise<CommandProcessNode[]> | undefined;
    private observerStart: string | undefined;

    constructor(rootPid: number | undefined, host: CommandProcessTreeHost = defaultProcessTreeHost) {
        this.rootPid = rootPid;
        this.host = host;
    }

    /**
    Freeze the observed live processes before killing deepest first.
    */
    private async freezeObservedProcesses(
        inspect: () => Promise<CommandProcessNode[]>,
        frozen: Map<number, string>,
        state: TerminationState
    ): Promise<void> {
        const freezeRound = async (round: number): Promise<void> => {
            if (round >= FREEZE_ROUNDS) return;
            const observed = await inspect();
            const fresh = observed.filter((node) => frozen.get(node.pid) !== node.started);
            clearTransientSnapshotFailure(state);
            if (fresh.length === 0) return;
            const ordered = fresh.sort((left, right) => left.depth - right.depth);
            for (const node of ordered) {
                if (this.rootExited && node.pid === this.rootPid) continue;
                try {
                    this.host.signal(node.pid, "SIGSTOP");
                    frozen.set(node.pid, node.started);
                } catch (error) {
                    state.permanentFailure ??= error;
                }
            }
            await this.host.pause(FREEZE_INTERVAL_MS);
            await freezeRound(round + 1);
        };
        try {
            await freezeRound(0);
        } catch (error) {
            state.transientSnapshotFailure = error;
        }
    }

    /**
    Signal every observed process, deepest first.
    */
    private killObserved(live: CommandProcessNode[], state: TerminationState): void {
        const ordered = live.sort((left, right) => right.depth - left.depth);
        for (const node of ordered) {
            if (this.rootExited && node.pid === this.rootPid) continue;
            try {
                this.host.signal(node.pid, "SIGKILL");
            } catch (error) {
                state.permanentFailure ??= error;
            }
        }
    }

    /**
    The final sweep that kills what the ordinary budget left running, and the
    failure that prevents certifying the tree.
    */
    private async finalSweep(observeCleanup: () => Promise<CommandProcessNode[]>, state: TerminationState): Promise<unknown> {
        let failure: unknown = state.permanentFailure ?? state.transientSnapshotFailure;
        try {
            const live = await observeCleanup();
            if (this.ledger.hasUnverifiedGroupMembers) {
                failure ??= new Error("Unanchored executor group members prevent verified settlement.");
            }
            this.killObserved(live, state);
            if (live.length > 0) {
                await this.host.pause(FREEZE_INTERVAL_MS);
                const remaining = await observeCleanup();
                if (remaining.length > 0) throw new Error("Command descendants did not exit after termination.");
            }
        } catch (error) {
            failure ??= error;
        }
        return failure;
    }

    markRootExited(): void {
        this.rootExited = true;
    }

    /** Root ownership may have been established in a snapshot that completed
  after the direct child exited and was excluded from the signal targets. */
    get hasObservedRoot(): boolean {
        return this.ledger.hasObservedRoot;
    }

    get hasObservedIndependentRoot(): boolean {
        return this.ledger.hasObservedIndependentRoot;
    }

    liveDiagnostics(): { readonly rootPid: number | null; readonly descendantCount: number; readonly liveProcessCount: number } {
        const summary = this.ledger.trackedSummary(this.rootPid);
        return {
            rootPid: this.rootPid ?? null,
            ...summary
        };
    }

    get observedIdentities() {
        return {
            observerStart: this.observerStart,
            rootStart: this.ledger.observedRootStart
        };
    }

    observe(wait?: ProcessSnapshotWait): Promise<CommandProcessNode[]> {
        if (!this.pending) {
            // A snapshot already in flight at root exit may still contain its
            // final descendants. Use its original observation phase for discovery
            // but exclude the reaped root from the returned signal targets.
            const rootExitedAtStart = this.rootExited;
            this.pending = (async () => {
                try {
                    const processes = await this.host.snapshot(wait);
                    this.observerStart ??= processes.get(process.pid)?.started;
                    return this.ledger
                        .observe(processes, this.rootPid, process.pid, rootExitedAtStart)
                        .filter((node) => !this.rootExited || node.pid !== this.rootPid);
                } finally {
                    this.pending = undefined;
                }
            })();
        }
        return this.pending;
    }

    /**
  Freeze observed live processes before killing deepest first. Reinspect
  during cleanup, including descendants reparented after initial discovery.
  Transient snapshot glitches are retried within the cleanup budget; signal
  failures, unanchored surviving group members, or budget exhaustion fail closed.
  */
    async terminate(): Promise<void> {
        if (this.rootPid === undefined) return;
        const deadline = this.host.now() + CLEANUP_BUDGET_MS;
        const state: TerminationState = { permanentFailure: undefined, transientSnapshotFailure: undefined };
        const observeCleanup = async (): Promise<CommandProcessNode[]> => {
            const live = await this.observe();
            if (this.ledger.hasUnverifiedGroupMembers)
                state.permanentFailure ??= new Error("Unanchored executor group members prevent verified settlement.");
            return live;
        };
        const inspect = (): Promise<CommandProcessNode[]> => {
            if (this.host.now() >= deadline) throw new Error("Command process cleanup exceeded its observation budget.");
            return observeCleanup();
        };
        const frozen = new Map<number, string>();
        await this.freezeObservedProcesses(inspect, frozen, state);
        // Freeze rounds are bounded separately. Verification must use the full
        // cleanup budget: a heavily loaded host can take more than eight short
        // polls to reap an already-signalled process, and an isolated transient
        // snapshot error within budget is retried before failing closed.
        const pollUntilSettled = async (): Promise<"settled" | "exhausted"> => {
            if (this.host.now() >= deadline) return "exhausted";
            try {
                const live = await inspect();
                clearTransientSnapshotFailure(state);
                if (live.length === 0) return state.permanentFailure ? "exhausted" : "settled";
                this.killObserved(live, state);
            } catch (error) {
                state.transientSnapshotFailure ??= error;
                if (this.host.now() >= deadline) return "exhausted";
            }
            await this.host.pause(FREEZE_INTERVAL_MS);
            return pollUntilSettled();
        };
        if ((await pollUntilSettled()) === "settled") return;

        // Reserve a bounded final snapshot and verification outside the ordinary
        // observation budget. In particular, do not abandon processes we froze
        // merely because the freeze phase consumed the available time. Use
        // fresh ledger evidence, never signal a cached numeric PID.
        const failure = await this.finalSweep(observeCleanup, state);
        // Even a successful emergency sweep cannot certify a process tree
        // whose budget expired or whose termination failed. Retain the recovery guard.
        if (failure) throw failure;
    }
}
