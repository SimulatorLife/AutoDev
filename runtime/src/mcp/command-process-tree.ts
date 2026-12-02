/**
Track command descendants across process groups without blocking the broker.
A process group is not a lifetime boundary. All command descendants inherit
the command's Seatbelt profile, regardless of their process group.
*/
import { execFile, type ChildProcess } from "node:child_process";
import { Socket } from "node:net";
import path from "node:path";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { isEntryPoint } from "../shared/entry-point.ts";

const listProcesses = promisify(execFile);
const PROCESS_LIST = "/bin/ps";
const SNAPSHOT_TIMEOUT_MS = 1000;
const CLEANUP_BUDGET_MS = 5000;
const FREEZE_ROUNDS = 8;
const FREEZE_INTERVAL_MS = 25;
const PROCESS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/u;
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
    if (!path.isAbsolute(launch.program) || !Array.isArray(launch.args) ||
        !launch.args.every((value) => typeof value === "string") ||
        !launch.env || typeof launch.env !== "object" || Array.isArray(launch.env) ||
        !Object.values(launch.env).every((value) => typeof value === "string") ||
        typeof process.execve !== "function")
      throw new Error("Invalid executor launch record.");
    channel.destroy();
    process.execve(launch.program, [launch.program, ...launch.args], launch.env);
  } finally {
    channel.destroy();
  }
}

export function encodeExecutorLaunch(launch: ObservedExecutorLaunch): string {
  if (typeof process.execve !== "function" || !path.isAbsolute(launch.program))
    throw new Error("Observed executor launch requires an absolute POSIX executable.");
  const payload = JSON.stringify(launch);
  if (Buffer.byteLength(payload, "utf8") > EXECUTOR_GATE_MAX_BYTES)
    throw new Error("Executor launch record exceeds the private gate limit.");
  return payload;
}

/**
Retry transient observations only while the gate has not received a launch
record. No command/provider code can run during these retries. A failed
observation after release still requires uncertain-cleanup handling.
*/
export async function observeExecutorGate(
  tree: CommandProcessTree, canObserve: () => boolean
): Promise<void> {
  for (let attempt = 0; attempt < 3 && canObserve(); attempt++) {
    try {
      await tree.observe();
      if (tree.hasObservedIndependentRoot) return;
    } catch {
      // The gate is still closed; retrying observation is not replaying work.
    }
  }
  if (canObserve()) throw new Error("Executor launch gate could not establish process ownership.");
}

/** No asynchronous boundary between ownership/cancellation check and release. */
export function releaseObservedExecutor(
  child: ChildProcess, tree: CommandProcessTree, payload: string,
  canRelease: () => boolean,
  markReleased: () => void
): boolean {
  if (!canRelease() || child.exitCode !== null || child.signalCode !== null) return false;
  if (!tree.hasObservedIndependentRoot)
    throw new Error("Executor root identity or independent process group was not observed.");
  const channel = child.stdio[3];
  if (!(channel instanceof Writable) || channel.destroyed || !channel.writable)
    throw new Error("Executor launch gate is unavailable.");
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
export function parseCommandProcessSnapshot(
  output: string,
  brokerPid: number
): Map<number, ProcessRecord> {
  const processes = new Map<number, ProcessRecord>();
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const match = PROCESS_LINE.exec(line);
    if (!match) throw new Error("Invalid host process snapshot.");
    const pid = Number(match[1]);
    const parent = Number(match[2]);
    const group = Number(match[3]);
    const state = match[4];
    const started = match[5];
    if (
      !Number.isSafeInteger(pid) ||
      !Number.isSafeInteger(parent) ||
      !Number.isSafeInteger(group) ||
      !state ||
      !started ||
      processes.has(pid)
    )
      throw new Error("Invalid host process snapshot.");
    if (pid === 0) continue;
    processes.set(pid, { parent, group, state, started });
  }
  if (!processes.has(brokerPid))
    throw new Error("Host process snapshot is unavailable.");
  return processes;
}

async function readProcesses(): Promise<Map<number, ProcessRecord>> {
  const { stdout } = await listProcesses(
    PROCESS_LIST,
    [
      "-A",
      "-o", "pid=",
      "-o", "ppid=",
      "-o", "pgid=",
      "-o", "stat=",
      "-o", "lstart="
    ],
    {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      timeout: SNAPSHOT_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      killSignal: "SIGKILL"
    }
  );
  return parseCommandProcessSnapshot(stdout, process.pid);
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

  observe(
    processes: ReadonlyMap<number, ProcessRecord>,
    rootPid: number | undefined,
    brokerPid: number,
    rootExited: boolean
  ): CommandProcessNode[] {
    for (const [pid, node] of this.tracked) {
      if (processes.get(pid)?.started !== node.started)
        this.tracked.delete(pid);
    }
    if (rootExited && rootPid !== undefined) this.tracked.delete(rootPid);
    if (!rootExited && rootPid !== undefined) {
      const root = processes.get(rootPid);
      if (
        root?.parent === brokerPid &&
        (this.rootStarted === undefined || this.rootStarted === root.started)
      ) {
        this.rootStarted = root.started;
        this.tracked.set(rootPid, {
          pid: rootPid,
          started: root.started,
          depth: 0
        });
        // Execa starts the command in an independent session/group. Only
        // a directly observed root can establish that group's ownership.
        if (root.group === rootPid) this.rootGroup = root.group;
      }
    }

    const children = new Map<number, number[]>();
    for (const [pid, record] of processes) {
      const siblings = children.get(record.parent);
      if (siblings) siblings.push(pid);
      else children.set(record.parent, [pid]);
    }
    const frontier = [...this.tracked.values()];
    const add = (pid: number, depth: number): void => {
      if (
        pid === brokerPid ||
        (rootExited && pid === rootPid) ||
        this.tracked.has(pid)
      )
        return;
      const record = processes.get(pid);
      if (!record) return;
      const node = { pid, started: record.started, depth };
      this.tracked.set(pid, node);
      frontier.push(node);
    };
    const expandChildren = (start: number): void => {
      for (let index = start; index < frontier.length; index++) {
        const parent = frontier[index];
        if (!parent) continue;
        for (const pid of children.get(parent.pid) ?? [])
          add(pid, parent.depth + 1);
      }
    };
    expandChildren(0);
    const rootGroup = this.rootGroup;
    if (rootGroup !== undefined) {
      const isAnchored = frontier.some(
        (node) => processes.get(node.pid)?.group === rootGroup
      );
      if (isAnchored) {
        const start = frontier.length;
        for (const [pid, record] of processes) {
          if (record.group === rootGroup) add(pid, 1);
        }
        expandChildren(start);
      } else {
        // A group with surviving but unanchored members is ambiguous, not
        // empty. They may be previously unseen descendants or a reused
        // numeric group. Never signal them or certify settlement.
        if ([...processes.values()].some((record) => record.group === rootGroup && !isZombie(record)))
          this.unverifiedGroupMembers = true;
        this.rootGroup = undefined;
      }
    }
    // Use zombies as ancestry anchors but never signal them. A root that
    // the ChildProcess exit event has reaped is not a signal target.
    return frontier.filter((node) => {
      const record = processes.get(node.pid);
      return record && !isZombie(record) && (!rootExited || node.pid !== rootPid);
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

  constructor(
    rootPid: number | undefined,
    host: CommandProcessTreeHost = defaultProcessTreeHost
  ) {
    this.rootPid = rootPid;
    this.host = host;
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
      this.pending = this.host.snapshot()
        .then((processes) => {
          this.observerStart ??= processes.get(process.pid)?.started;
          return this.ledger
            .observe(processes, this.rootPid, process.pid, rootExitedAtStart)
            .filter((node) => !this.rootExited || node.pid !== this.rootPid);
        })
        .finally(() => {
          this.pending = undefined;
        });
    }
    return this.pending;
  }

  /**
  Freeze observed live processes before killing deepest first. Reinspect
  during cleanup, including descendants reparented after initial discovery.
  Bound host-inspection latency; inability to establish exit fails closed.
  */
  async terminate(): Promise<void> {
    if (this.rootPid === undefined) return;
    const deadline = this.host.now() + CLEANUP_BUDGET_MS;
    let failure: unknown;
    const observeCleanup = async (): Promise<CommandProcessNode[]> => {
      const live = await this.observe();
      if (this.ledger.hasUnverifiedGroupMembers)
        failure ??= new Error("Unanchored executor group members prevent verified settlement.");
      return live;
    };
    const inspect = async (): Promise<CommandProcessNode[]> => {
      if (this.host.now() >= deadline)
        throw new Error("Command process cleanup exceeded its observation budget.");
      return observeCleanup();
    };
    const frozen = new Map<number, string>();
    const killObserved = (live: CommandProcessNode[]): void => {
      for (const node of live.sort((left, right) => right.depth - left.depth)) {
        if (this.rootExited && node.pid === this.rootPid) continue;
        try {
          this.host.signal(node.pid, "SIGKILL");
        } catch (error) {
          failure ??= error;
        }
      }
    };
    try {
      for (let round = 0; round < FREEZE_ROUNDS; round++) {
        const fresh = (await inspect()).filter(
          (node) => frozen.get(node.pid) !== node.started
        );
        if (fresh.length === 0) break;
        for (const node of fresh.sort(
          (left, right) => left.depth - right.depth
        )) {
          if (this.rootExited && node.pid === this.rootPid) continue;
          this.host.signal(node.pid, "SIGSTOP");
          frozen.set(node.pid, node.started);
        }
        await this.host.pause(FREEZE_INTERVAL_MS);
      }
    } catch (error) {
      failure = error;
    }
    // Freeze rounds are bounded separately. Verification must use the full
    // cleanup budget: a heavily loaded host can take more than eight short
    // polls to reap an already-signalled process.
    while (this.host.now() < deadline) {
      try {
        const live = await inspect();
        if (live.length === 0) {
          if (failure) break;
          return;
        }
        killObserved(live);
      } catch (error) {
        failure ??= error;
        break;
      }
      await this.host.pause(FREEZE_INTERVAL_MS);
    }

    // Reserve a bounded final snapshot and verification outside the ordinary
    // observation budget. In particular, do not abandon processes we froze
    // merely because the freeze phase consumed the available time. Use
    // fresh ledger evidence, never signal a cached numeric PID.
    try {
      const live = await observeCleanup();
      killObserved(live);
      if (live.length > 0) {
        await this.host.pause(FREEZE_INTERVAL_MS);
        if ((await observeCleanup()).length > 0)
          throw new Error("Command descendants did not exit after termination.");
      }
    } catch (error) {
      failure ??= error;
    }
    // Even a successful emergency sweep cannot certify a process tree
    // whose earlier observation failed. Retain the recovery guard.
    if (failure) throw failure;
  }
}

if (isEntryPoint(import.meta.url) && process.argv[2] === EXECUTOR_GATE_ARGUMENT) {
  // Fixed diagnostics only: the original launch may contain credentials.
  await runExecutorGate().catch(() => {
    process.exitCode = 126;
  });
}
