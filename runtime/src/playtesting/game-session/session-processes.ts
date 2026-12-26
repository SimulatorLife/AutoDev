/**
Find, measure and end every process of one game session.

macOS gives an ordinary process no kernel-side group that a descendant cannot
leave, so ownership is observed: descendants of the session's supervisors,
processes already seen to belong, and orphans that carry the session's marker
or work inside its directory. Identities are always PID plus start time,
never a bare PID.
*/
import { setTimeout as delay } from "node:timers/promises";

import { isPathWithin } from "@simulatorlife/autodev-data/files";
import { runCommand } from "@simulatorlife/autodev-data/subprocess";

export interface SessionProcessIdentity {
    readonly pid: number;
    /**
  The start time `ps` reports, in the C locale.
  */
    readonly started: string;
}

interface HostProcess extends SessionProcessIdentity {
    readonly parent: number;
    readonly group: number;
    readonly user: number;
    readonly state: string;
    readonly cpuMs: number;
}

export interface SessionUsage {
    readonly processCount: number;
    /**
  The physical footprint, which counts memory macOS compressed or swapped
  out. Resident size does not, so a game could hold any amount unseen.
  */
    readonly memoryBytes: number;
    /**
  CPU time of every process seen so far, ended ones at their last reading.
  */
    readonly cpuMs: number;
}

export interface SessionListener {
    /**
  The bound address as `lsof` prints it; `*` is every interface.
  */
    readonly host: string;
    readonly port: number;
}

export interface SessionProcessesOptions {
    /**
  The unguessable value every session process inherits in `SESSION_MARKER_ENV`.
  */
    readonly marker: string;
    /**
  The session's private directory, as a physical path.
  */
    readonly directory: string;
    readonly startedAtMs: number;
    readonly known?: readonly SessionProcessIdentity[];
    /**
  Called when a process joins, so a later Runtime can still find it.
  */
    readonly onJoined?: (known: readonly SessionProcessIdentity[]) => void;
}

export const SESSION_MARKER_ENV = "AUTODEV_GAME_SESSION";

const PS = "/bin/ps";
const LSOF = "/usr/sbin/lsof";
const FOOTPRINT = "/usr/bin/footprint";
const HOST_TOOL_TIMEOUT_MS = 10_000;
const HOST_TOOL_MAX_BYTES = 16 * 1024 * 1024;
const WHITESPACE = /\s+/u;
const PHYSICAL_FOOTPRINT = /^\s*phys_footprint: (\d+) B$/gmu;
const LISTENER_ADDRESS = /^(.+):(\d+)$/u;
const KILL_ROUNDS = 60;
const KILL_PAUSE_MS = 50;
/**
`ps` start times have whole-second precision.
*/
const START_TIME_SLACK_MS = 2000;

function identityKey(identity: SessionProcessIdentity): string {
    return `${String(identity.pid)}:${identity.started}`;
}

/**
`ps` CPU time, `[[hours:]minutes:]seconds.fraction`, in milliseconds.
*/
function cpuMilliseconds(value: string): number {
    return Math.round(value.split(":").reduce((total, part) => total * 60 + Number(part), 0) * 1000);
}

export function parseHostProcesses(output: string): ReadonlyMap<number, HostProcess> {
    const processes = new Map<number, HostProcess>();
    for (const line of output.split("\n")) {
        if (line.trim() === "") continue;
        const [pid, parent, group, user, state = "", cpu = "", ...started] = line.trim().split(WHITESPACE);
        // The start time is five words: weekday, month, day, time and year.
        if (started.length !== 5 || [pid, parent, group, user].some((value) => !Number.isSafeInteger(Number(value)))) {
            throw new Error("The host process list has an unreadable line.");
        }
        processes.set(Number(pid), {
            pid: Number(pid),
            parent: Number(parent),
            group: Number(group),
            user: Number(user),
            state,
            cpuMs: cpuMilliseconds(cpu),
            started: started.join(" ")
        });
    }
    return processes;
}

/**
The summed physical footprint of the processes `footprint` reports on.
*/
export function parsePhysicalFootprint(output: string): number {
    return output.matchAll(PHYSICAL_FOOTPRINT).reduce((total, match) => total + Number(match[1]), 0);
}

export function parseListeners(output: string): readonly SessionListener[] {
    const listeners: SessionListener[] = [];
    for (const line of output.split("\n")) {
        const match = line.startsWith("n") ? LISTENER_ADDRESS.exec(line.slice(1)) : null;
        if (match !== null) listeners.push({ host: match[1]!, port: Number(match[2]) });
    }
    return listeners;
}

/**
Run a host inspection tool. Its output can hold other processes' details, so
a failure never quotes it.
*/
export async function inspectHost(tool: string, arguments_: readonly string[], isPartialAllowed = false): Promise<string> {
    const result = await runCommand(tool, arguments_, {
        env: { LC_ALL: "C", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
        timeoutMs: HOST_TOOL_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxOutput: HOST_TOOL_MAX_BYTES
    });
    // lsof and ps exit 1 when some of the asked-for processes are gone.
    if (result.status === 0 || (isPartialAllowed && result.status === 1)) return result.stdout;
    throw new Error(`Host process inspection failed (${tool}, ${result.failure ?? `exit ${String(result.status)}`}).`);
}

async function physicalFootprint(processes: readonly SessionProcessIdentity[]): Promise<number> {
    if (processes.length === 0) return 0;
    const targets = processes.flatMap(({ pid }) => ["-p", String(pid)]);
    return parsePhysicalFootprint(await inspectHost(FOOTPRINT, ["-f", "bytes", "--noCategories", ...targets]));
}

async function readHostProcesses(): Promise<ReadonlyMap<number, HostProcess>> {
    const columns = ["pid", "ppid", "pgid", "uid", "stat", "time", "lstart"];
    return parseHostProcesses(await inspectHost(PS, ["-A", ...columns.flatMap((column) => ["-o", `${column}=`])]));
}

export class SessionProcesses {
    private readonly options: SessionProcessesOptions;
    private readonly supervisors = new Set<number>();
    private readonly known = new Map<string, SessionProcessIdentity>();

    /**
    Orphans that proved to be somebody else's.
    */
    private readonly unrelated = new Set<string>();
    private readonly cpu = new Map<string, number>();

    constructor(options: SessionProcessesOptions) {
        this.options = options;
        const known = options.known ?? [];
        for (const identity of known) this.known.set(identityKey(identity), identity);
    }

    /**
    Orphans of this user that started during the session and show, by marker or
    working directory, that they came from it. Reads only those processes.
    */
    private async claimedOrphans(processes: ReadonlyMap<number, HostProcess>): Promise<readonly HostProcess[]> {
        const earliest = this.options.startedAtMs - START_TIME_SLACK_MS;
        const candidates = processes
            .values()
            .filter(
                (candidate) =>
                    candidate.parent === 1 &&
                    candidate.user === process.getuid?.() &&
                    Date.parse(candidate.started) >= earliest &&
                    !this.supervisors.has(candidate.pid) &&
                    !this.known.has(identityKey(candidate)) &&
                    !this.unrelated.has(identityKey(candidate))
            )
            .toArray();
        if (candidates.length === 0) return [];
        const pids = candidates.map((candidate) => String(candidate.pid)).join(",");
        const [environments, directories] = await Promise.all([
            inspectHost(PS, ["-E", "-ww", "-o", "pid=", "-o", "command=", "-p", pids], true),
            inspectHost(LSOF, ["-nP", "-w", "-a", "-d", "cwd", "-p", pids, "-Fpn"], true)
        ]);
        const claimed = new Set<number>();
        const assignment = `${SESSION_MARKER_ENV}=${this.options.marker}`;
        for (const line of environments.split("\n")) {
            if (line.includes(assignment)) claimed.add(Number(line.trim().split(WHITESPACE, 1)[0]));
        }
        let pid = 0;
        for (const line of directories.split("\n")) {
            if (line.startsWith("p")) pid = Number(line.slice(1));
            else if (line.startsWith("n") && isPathWithin(this.options.directory, line.slice(1))) claimed.add(pid);
        }
        for (const candidate of candidates) if (!claimed.has(candidate.pid)) this.unrelated.add(identityKey(candidate));
        return candidates.filter((candidate) => claimed.has(candidate.pid));
    }

    /**
    The session's live processes now.
    */
    private async members(): Promise<readonly HostProcess[]> {
        const processes = await readHostProcesses();
        const children = Map.groupBy(processes.values(), (entry) => entry.parent);
        const members = new Map<number, HostProcess>();
        const include = (entry: HostProcess): void => {
            if (members.has(entry.pid) || this.supervisors.has(entry.pid)) return;
            members.set(entry.pid, entry);
            const own = children.get(entry.pid) ?? [];
            for (const child of own) include(child);
        };
        for (const identity of this.known.values()) {
            const current = processes.get(identity.pid);
            if (current?.started === identity.started) include(current);
        }
        for (const supervisor of this.supervisors) {
            // A supervisor also runs `ps`; only what it starts in a group of
            // its own is the session's.
            const started = children.get(supervisor) ?? [];
            for (const child of started) if (child.group === child.pid) include(child);
        }
        const orphans = await this.claimedOrphans(processes);
        for (const orphan of orphans) include(orphan);
        const joined = members
            .values()
            .filter((entry) => !this.known.has(identityKey(entry)))
            .toArray();
        for (const entry of joined) this.known.set(identityKey(entry), { pid: entry.pid, started: entry.started });
        if (joined.length > 0) this.options.onJoined?.(this.known.values().toArray());
        // A zombie holds no resources and cannot be signalled.
        return members
            .values()
            .filter((entry) => !entry.state.startsWith("Z"))
            .toArray();
    }

    /**
    Follow what a trusted supervisor starts. The supervisor itself is not a
    member: it is the Runtime's own process.
    */
    addSupervisor(pid: number): void {
        this.supervisors.add(pid);
    }

    async measure(): Promise<SessionUsage> {
        const members = await this.members();
        for (const entry of members) this.cpu.set(identityKey(entry), entry.cpuMs);
        return {
            processCount: members.length,
            memoryBytes: await physicalFootprint(members),
            cpuMs: this.cpu.values().reduce((total, value) => total + value, 0)
        };
    }

    /**
    Every TCP socket the session's processes listen on.
    */
    async listeners(): Promise<readonly SessionListener[]> {
        const members = await this.members();
        const pids = members.map((entry) => String(entry.pid));
        if (pids.length === 0) return [];
        return parseListeners(await inspectHost(LSOF, ["-nP", "-w", "-a", "-iTCP", "-sTCP:LISTEN", "-p", pids.join(","), "-Fpn"], true));
    }

    /**
    Kill every process of the session. Resolves true once two consecutive
    looks at the host find none.
    */
    async killAll(): Promise<boolean> {
        let emptyLooks = 0;
        /* eslint-disable no-await-in-loop -- each round acts on a fresh look at the host */
        for (let round = 0; round < KILL_ROUNDS; round += 1) {
            const members = await this.members();
            emptyLooks = members.length === 0 ? emptyLooks + 1 : 0;
            if (emptyLooks === 2) return true;
            for (const { pid } of members) {
                try {
                    process.kill(pid, "SIGKILL");
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
                }
            }
            await delay(KILL_PAUSE_MS);
        }
        /* eslint-enable no-await-in-loop */
        return false;
    }
}
