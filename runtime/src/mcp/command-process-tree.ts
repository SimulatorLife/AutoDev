/**
Track command descendants across process groups without blocking the broker.
A process group is not a lifetime boundary. All command descendants inherit
the command's Seatbelt profile, regardless of their process group.
*/
import type { ChildProcess } from "node:child_process";
import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import path from "node:path";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
    commandFailureMessage,
    type CommandOptions,
    type CommandOutcome,
    runCheckedCommand,
    runCommandSync
} from "@simulatorlife/autodev-data/subprocess";

import { isEntryPoint } from "../shared/entry-point.ts";

/**
The children of every observed process, keyed by their parent PID.
*/
function childIndex(processes: ReadonlyMap<number, ProcessRecord>): Map<number, number[]> {
    const children = new Map<number, number[]>();
    for (const [pid, record] of processes) {
        const siblings = children.get(record.parent);
        if (siblings) siblings.push(pid);
        else children.set(record.parent, [pid]);
    }
    return children;
}

/**
One observation of the host's processes, and the descendants it anchors.
*/
interface ProcessObservation {
    readonly processes: ReadonlyMap<number, ProcessRecord>;
    readonly children: ReadonlyMap<number, number[]>;
    readonly brokerPid: number;
    readonly isRootExited: boolean;
    readonly rootPid: number | undefined;
    readonly frontier: CommandProcessNode[];
}

/**
The failures one termination pass collected.
*/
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

const PROCESS_LIST = "/bin/ps";
const SNAPSHOT_TIMEOUT_MS = 4000;
export const CLEANUP_BUDGET_MS = 15_000;
const FREEZE_ROUNDS = 8;
const FREEZE_INTERVAL_MS = 25;
export const PROCESS_OBSERVATION_INTERVAL_MS = 1000;
const PROCESS_OBSERVATION_MAX_CONSECUTIVE_FAILURES = 5;
const PROCESS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S.*)$/u;
const PROCESS_ID_TOO_LARGE = /process id too large/iu;
const EXECUTOR_GATE_ARGUMENT = "--executor-launch-gate";
const EXECUTOR_GATE_MAX_BYTES = 1024 * 1024;

export interface ObservedExecutorLaunch {
    readonly program: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
}

/**
The only process allowed before root observation is this trusted Node entry
point. Its environment contains no provider or workspace-controlled loader
options. The original executable, argv and env are sent over its private
descriptor only after the independent supervisor establishes ownership.
*/
export function observedExecutorGate() {
    return {
        program: process.execPath,
        args: [fileURLToPath(import.meta.url), EXECUTOR_GATE_ARGUMENT],
        env: {}
    };
}

function setBlockingOutput(stream: NodeJS.WriteStream, fd: number): void {
    type BlockingWriteStream = NodeJS.WriteStream & {
        readonly _handle?: { setBlocking(isBlocking: boolean): void };
    };
    const handle = (stream as BlockingWriteStream)._handle;
    if (typeof handle?.setBlocking === "function") {
        handle.setBlocking(true);
        return;
    }
    // Redirected files and /dev/null use synchronous file streams, without
    // a libuv pipe handle. Only unsupported output descriptors fail closed.
    const stat = fstatSync(fd);
    if (!stat.isFile() && !stat.isCharacterDevice()) throw new TypeError("Executor output pipe is unavailable.");
}

/**
The trusted gate has no shell, no alternate execution policy, and no child
processes. EOF without one complete launch record cannot execute anything.
POSIX execve preserves the observed root PID and process group.
*/
async function runExecutorGate(): Promise<void> {
    const channel = new Socket({ fd: 3, readable: true, writable: false });
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
        for await (const chunk of channel) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytes += buffer.length;
            if (bytes > EXECUTOR_GATE_MAX_BYTES) throw new Error("Oversized launch record.");
            chunks.push(buffer);
        }
        if (bytes === 0) return;
        const launch = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ObservedExecutorLaunch;
        if (
            !path.isAbsolute(launch.program) ||
            !Array.isArray(launch.args) ||
            launch.args.some((value) => typeof value !== "string") ||
            !launch.env ||
            typeof launch.env !== "object" ||
            Array.isArray(launch.env) ||
            Object.values(launch.env).some((value) => typeof value !== "string") ||
            typeof process.execve !== "function"
        )
            throw new Error("Invalid executor launch record.");
        channel.destroy();
        // A fast writer can fill a nonblocking inherited pipe before the
        // supervisor drains its first chunk. Keep backpressure in the child;
        // the supervisor remains responsible for the bounded output limit.
        setBlockingOutput(process.stdout, 1);
        setBlockingOutput(process.stderr, 2);
        process.execve(launch.program, [launch.program, ...launch.args], launch.env);
    } finally {
        channel.destroy();
    }
}

export function encodeExecutorLaunch(launch: ObservedExecutorLaunch): string {
    if (typeof process.execve !== "function" || !path.isAbsolute(launch.program))
        throw new Error("Observed executor launch requires an absolute POSIX executable.");
    const payload = JSON.stringify(launch);
    if (Buffer.byteLength(payload, "utf8") > EXECUTOR_GATE_MAX_BYTES) throw new Error("Executor launch record exceeds the private gate limit.");
    return payload;
}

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

export interface ProcessRecord {
    readonly parent: number;
    readonly group: number;
    readonly state: string;
    readonly started: string;
}

interface CommandProcessNode {
    readonly pid: number;
    readonly started: string;
    readonly depth: number;
}

/**
Reject malformed snapshots rather than treating an unreadable process as
absent. Keep zombie records for ancestry; never signal a zombie.
*/
export function parseCommandProcessSnapshot(output: string, brokerPid: number): Map<number, ProcessRecord> {
    const processes = new Map<number, ProcessRecord>();
    for (const line of output.split("\n")) {
        if (!line.trim()) continue;
        const match = PROCESS_LINE.exec(line);
        if (!match) throw new Error("Invalid host process snapshot.");
        const pid = Number(match[1]);
        const parent = Number(match[2]);
        const group = Number(match[3]);
        const state = match[4];
        const started = match[5]?.trim() ?? "";
        if (!state || !started || !Number.isSafeInteger(pid) || !Number.isSafeInteger(parent) || !Number.isSafeInteger(group) || processes.has(pid))
            throw new Error("Invalid host process snapshot.");
        if (pid === 0) continue;
        processes.set(pid, { parent, group, state, started });
    }
    if (!processes.has(brokerPid)) throw new Error("Host process snapshot is unavailable.");
    return processes;
}

async function readProcesses(): Promise<Map<number, ProcessRecord>> {
    const stdout = await runCheckedCommand(PROCESS_LIST, ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "stat=", "-o", "lstart="], {
        ...processListOptions,
        maxOutput: 8 * 1024 * 1024
    });
    return parseCommandProcessSnapshot(stdout, process.pid);
}

/**
How every `ps` read runs: in the C locale, so `lstart` has one spelling, and
killed outright on a timeout, since a stalled snapshot is retried rather than
waited on.
*/
const processListOptions = {
    env: { ...process.env, LC_ALL: "C" },
    timeoutMs: SNAPSHOT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"]
} as const satisfies CommandOptions;

const START_IDENTITY_OUTPUT_LIMIT = 64 * 1024;

function startIdentityArguments(pid: number): string[] {
    return ["-o", "lstart=", "-p", String(pid)];
}

/**
The start identity in a `ps -o lstart= -p <pid>` outcome. `ps` exits 1 with
no output for a PID that does not exist (some kernels add "process id too
large"); that is an absent process, not a failed observation.
*/
function startIdentity(pid: number, result: CommandOutcome): string | null {
    if (result.status === 0) {
        const stdout = result.stdout.trim();
        return stdout.length > 0 ? stdout : null;
    }
    const stderr = result.stderr.trim();
    if (result.status === 1 && !result.stdout.trim() && (!stderr || PROCESS_ID_TOO_LARGE.test(stderr))) return null;
    throw new Error(commandFailureMessage(PROCESS_LIST, startIdentityArguments(pid), result), { cause: result.error });
}

/**
Read one process's OS start timestamp (`lstart`) for PID-reuse-safe identity
verification. Returns `null` when the PID does not exist; throws when host
process observation itself fails so callers remain fail-closed.
*/
export function readProcessStartIdentitySync(pid: number): string | null {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    return startIdentity(
        pid,
        runCommandSync(PROCESS_LIST, startIdentityArguments(pid), { ...processListOptions, maxOutput: START_IDENTITY_OUTPUT_LIMIT })
    );
}

/**
Determine whether the recorded process still exists. When a start identity
was captured, a reused PID cannot stand in for its original owner. Failed
host observation while the PID exists remains fail-closed.
*/
export function isRecordedProcessAlive(pid: number, expectedStart: string | null = null): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    }
    if (!expectedStart) return true;
    try {
        const observedStart = readProcessStartIdentitySync(pid);
        // An empty snapshot is not evidence of a different owner when the
        // existence probe just reported a live PID. Recheck on the next read.
        return observedStart === null || observedStart === expectedStart;
    } catch {
        return true;
    }
}

export interface ProcessTreeObserverOptions {
    readonly intervalMs?: number;
    readonly maxConsecutiveFailures?: number;
    readonly isActive?: () => boolean;
    readonly onSuccess?: () => void;
    readonly onTransientFailure?: (consecutiveFailures: number) => void;
    readonly onRecovered?: (priorFailures: number) => void;
    readonly onPersistentFailure?: (consecutiveFailures: number) => void;
}

/**
Shared background process-tree observer for both ACP and Commands supervisors.
Isolated transient host snapshot stalls (for example, `/bin/ps` contention
under heavy parallel load) are retried instead of poisoning settlement or
aborting healthy work. Persistent consecutive failures still fail closed.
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
    const maxFailures = options.maxConsecutiveFailures ?? PROCESS_OBSERVATION_MAX_CONSECUTIVE_FAILURES;
    let isStopped = false;
    let observing: Promise<void> | undefined;
    let consecutiveFailures = 0;
    let transientFailures = 0;
    let isPersistentlyFailed = false;

    const observeOnce = async (): Promise<void> => {
        try {
            await tree.observe();
            const prior = consecutiveFailures;
            consecutiveFailures = 0;
            if (prior > 0) options.onRecovered?.(prior);
            options.onSuccess?.();
        } catch {
            consecutiveFailures += 1;
            transientFailures += 1;
            if (consecutiveFailures >= maxFailures) {
                if (!isPersistentlyFailed) {
                    isPersistentlyFailed = true;
                    options.onPersistentFailure?.(consecutiveFailures);
                }
            } else {
                options.onTransientFailure?.(consecutiveFailures);
            }
        } finally {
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
            await observing;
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

function isZombie(record: ProcessRecord): boolean {
    return record.state.startsWith("Z");
}

/**
Pure ownership ledger. Known descendants remain anchors across reparenting
and group changes. An independently launched root group can recover a
previously unseen member only while a matching known member still anchors
that group. Never rediscover an empty group by its numeric ID alone.
*/
export class CommandProcessLedger {
    private readonly tracked = new Map<number, CommandProcessNode>();
    private rootStarted: string | undefined;
    private rootGroup: number | undefined;
    private unverifiedGroupMembers = false;

    /**
    Forget the processes whose identity the host no longer reports: a reused
    PID is a different process and must never be signalled.
    */
    private forgetReusedProcesses(processes: ReadonlyMap<number, ProcessRecord>): void {
        for (const [pid, node] of this.tracked) {
            if (processes.get(pid)?.started !== node.started) this.tracked.delete(pid);
        }
    }

    /**
    Track the command's root process while it is alive.
    */
    private trackRoot(processes: ReadonlyMap<number, ProcessRecord>, rootPid: number | undefined, brokerPid: number, isRootExited: boolean): void {
        if (isRootExited) {
            if (rootPid !== undefined) this.tracked.delete(rootPid);
            return;
        }
        if (rootPid === undefined) return;
        const root = processes.get(rootPid);
        if (!root || root.parent !== brokerPid) return;
        if (this.rootStarted !== undefined && this.rootStarted !== root.started) return;
        this.rootStarted = root.started;
        this.tracked.set(rootPid, { pid: rootPid, started: root.started, depth: 0 });
        // Execa starts the command in an independent session/group. Only
        // a directly observed root can establish that group's ownership.
        if (root.group === rootPid) this.rootGroup = root.group;
    }

    /**
    Track the members of the root's process group, and record an unanchored
    group as unverifiable.
    */
    private trackGroupMembers(observation: ProcessObservation): void {
        const rootGroup = this.rootGroup;
        if (rootGroup === undefined) return;
        const isAnchored = observation.frontier.some((node) => observation.processes.get(node.pid)?.group === rootGroup);
        if (!isAnchored) {
            // A group with surviving but unanchored members is ambiguous, not
            // empty. They may be previously unseen descendants or a reused
            // numeric group. Never signal them or certify settlement.
            if (observation.processes.values().some((record) => record.group === rootGroup && !isZombie(record))) this.unverifiedGroupMembers = true;
            this.rootGroup = undefined;
            return;
        }
        const start = observation.frontier.length;
        for (const [pid, record] of observation.processes) {
            if (record.group === rootGroup) this.addTrackedNode(observation, pid, 1);
        }
        this.expandChildren(observation, start);
    }

    /**
    Track one observed process as a descendant of the tracked tree.
    */
    private addTrackedNode(observation: ProcessObservation, pid: number, depth: number): void {
        if (pid === observation.brokerPid) return;
        if (observation.isRootExited && pid === observation.rootPid) return;
        if (this.tracked.has(pid)) return;
        const record = observation.processes.get(pid);
        if (!record) return;
        const node = { pid, started: record.started, depth };
        this.tracked.set(pid, node);
        observation.frontier.push(node);
    }

    /**
    Track the children of every node added to the frontier from `start`.
    */
    private expandChildren(observation: ProcessObservation, start: number): void {
        for (let index = start; index < observation.frontier.length; index++) {
            const parent = observation.frontier[index];
            if (!parent) continue;
            const childPids = observation.children.get(parent.pid) ?? [];
            for (const pid of childPids) this.addTrackedNode(observation, pid, parent.depth + 1);
        }
    }

    get hasUnverifiedGroupMembers(): boolean {
        return this.unverifiedGroupMembers;
    }

    get observedRootStart(): string | undefined {
        return this.rootStarted;
    }

    get hasObservedRoot(): boolean {
        return this.rootStarted !== undefined;
    }

    get hasObservedIndependentRoot(): boolean {
        return this.rootStarted !== undefined && this.rootGroup !== undefined;
    }

    trackedSummary(rootPid: number | undefined): { readonly liveProcessCount: number; readonly descendantCount: number } {
        const liveProcessCount = this.tracked.size;
        const hasRoot = rootPid !== undefined && this.tracked.has(rootPid);
        return {
            liveProcessCount,
            descendantCount: Math.max(0, liveProcessCount - (hasRoot ? 1 : 0))
        };
    }

    observe(
        processes: ReadonlyMap<number, ProcessRecord>,
        rootPid: number | undefined,
        brokerPid: number,
        isRootExited: boolean
    ): CommandProcessNode[] {
        this.forgetReusedProcesses(processes);
        this.trackRoot(processes, rootPid, brokerPid, isRootExited);
        const observation: ProcessObservation = {
            processes,
            children: childIndex(processes),
            brokerPid,
            isRootExited,
            rootPid,
            frontier: this.tracked.values().toArray()
        };
        this.expandChildren(observation, 0);
        this.trackGroupMembers(observation);
        // Use zombies as ancestry anchors but never signal them. A root that
        // the ChildProcess exit event has reaped is not a signal target.
        return observation.frontier.filter((node) => {
            const record = observation.processes.get(node.pid);
            return record && !isZombie(record) && (!observation.isRootExited || node.pid !== observation.rootPid);
        });
    }
}

export interface CommandProcessTreeHost {
    readonly snapshot: () => Promise<Map<number, ProcessRecord>>;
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

    observe(): Promise<CommandProcessNode[]> {
        if (!this.pending) {
            // A snapshot already in flight at root exit may still contain its
            // final descendants. Use its original observation phase for discovery
            // but exclude the reaped root from the returned signal targets.
            const rootExitedAtStart = this.rootExited;
            this.pending = (async () => {
                try {
                    const processes = await this.host.snapshot();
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

const runExecutorGateEntry = async (): Promise<void> => {
    // Fixed diagnostics only: the original launch may contain credentials.
    try {
        await runExecutorGate();
    } catch {
        process.exitCode = 126;
    }
};

if (isEntryPoint(import.meta.url) && process.argv[2] === EXECUTOR_GATE_ARGUMENT) {
    await runExecutorGateEntry();
}
