/**
The ownership ledger of one confined command's process tree.

The ledger is pure bookkeeping: it remembers the descendants a command is
known to own across reparenting and group changes, so a later observation
never mistakes a reused PID for the original owner. The tree that observes
the host lives in `command-process-tree.ts`; this module owns the ledger it
keeps.
*/

export const CLEANUP_BUDGET_MS = 15_000;
const PROCESS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S.*)$/u;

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
export interface ProcessObservation {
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

export interface ProcessRecord {
    readonly parent: number;
    readonly group: number;
    readonly state: string;
    readonly started: string;
}

export interface CommandProcessNode {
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
