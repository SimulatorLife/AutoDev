/**
One supervised, confined game process and the limits it runs under.

macOS offers no dependable hard limit on the memory, CPU, disk or process
count of a process tree, so these are polled about once a second and enforced
by killing the whole tree. A process can exceed a limit for that long.
*/
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { CommandResult } from "../../mcp/commands-catalogue.ts";
import type { PreparedCommand } from "../../mcp/commands-execution.ts";
import { runSupervisedCommand } from "../../mcp/supervised-command.ts";
import { isLoopbackListener } from "./readiness.ts";
import { inspectHost, type SessionListener, type SessionProcesses } from "./session-processes.ts";

export interface GameResourceBounds {
    readonly memoryBytes: number;
    readonly cpuMs: number;
    readonly processCount: number;
    readonly diskBytes: number;
}

export type GameProcessViolation = "listens-beyond-loopback" | "resource-limit" | "unobservable";

export interface GameProcessSettlement {
    readonly status: CommandResult["status"];
    readonly exitStatus: number | null;
    readonly violation: { readonly kind: GameProcessViolation; readonly detail: string } | null;
    readonly output: string;
    readonly isOutputTruncated: boolean;
    readonly durationMs: number;
    /**
  False when a process may have survived; the session must not continue.
  */
    readonly isTreeGone: boolean;
}

export interface GameProcessOptions {
    readonly prepared: PreparedCommand;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
    readonly processes: SessionProcesses;
    readonly directory: string;
    readonly bounds: GameResourceBounds;
    readonly onSupervisor: (pid: number) => void;
}

const POLL_INTERVAL_MS = 1000;
const DISK_POLL_EVERY = 5;
const MAX_FAILED_LOOKS = 5;

async function diskUsage(directory: string): Promise<number> {
    // du exits 1 when a file vanishes while it counts; its total still stands.
    const output = await inspectHost("/usr/bin/du", ["-skx", directory], true);
    const kilobytes = Number(output.slice(0, output.indexOf("\t")));
    if (!Number.isSafeInteger(kilobytes)) throw new TypeError("du printed no total.");
    return kilobytes * 1024;
}

export class GameProcess {
    private readonly options: GameProcessOptions;
    private readonly stopping = new AbortController();
    private readonly started = performance.now();
    private violation: GameProcessSettlement["violation"] = null;
    private latest = "";
    private settlement: GameProcessSettlement | null = null;
    readonly settled: Promise<GameProcessSettlement>;

    constructor(options: GameProcessOptions) {
        this.options = options;
        this.settled = this.run();
    }

    private refuse(kind: GameProcessViolation, detail: string): void {
        this.violation ??= { kind, detail };
        this.stop();
    }

    private async checkLimits(isDiskDue: boolean): Promise<void> {
        const { bounds, processes, directory } = this.options;
        const usage = await processes.measure();
        let exceeded: string | null = null;
        if (usage.processCount > bounds.processCount) exceeded = "process count";
        else if (usage.memoryBytes > bounds.memoryBytes) exceeded = "memory";
        else if (usage.cpuMs > bounds.cpuMs) exceeded = "CPU time";
        else if (isDiskDue && (await diskUsage(directory)) > bounds.diskBytes) exceeded = "disk";
        if (exceeded !== null) this.refuse("resource-limit", exceeded);
    }

    private async watch(ended: AbortSignal): Promise<void> {
        let failures = 0;
        /* eslint-disable no-await-in-loop -- a polling loop */
        for (let look = 0; !ended.aborted && this.violation === null; look += 1) {
            try {
                await this.checkLimits(look % DISK_POLL_EVERY === 0);
                await this.listeners();
                failures = 0;
            } catch {
                failures += 1;
                if (failures >= MAX_FAILED_LOOKS) this.refuse("unobservable", "The host could not be inspected.");
            }
            try {
                await delay(POLL_INTERVAL_MS, undefined, { signal: ended });
            } catch {
                // Ended: the loop condition stops it.
            }
        }
        /* eslint-enable no-await-in-loop */
    }

    private async run(): Promise<GameProcessSettlement> {
        const { prepared, timeoutMs, signal, processes, onSupervisor } = this.options;
        const ended = new AbortController();
        const watching = this.watch(ended.signal);
        const { result, isCleanupVerified } = await runSupervisedCommand({
            commandId: `game_${randomBytes(8).toString("hex")}`,
            prepared,
            timeoutMs,
            signal: AbortSignal.any([signal, this.stopping.signal]),
            started: this.started,
            onStarted: (pid) => {
                processes.addSupervisor(pid);
                onSupervisor(pid);
            },
            onProgress: (progress) => {
                this.latest = progress.latestOutput;
            }
        });
        ended.abort();
        await watching;
        // The supervisor ends what it saw; this also ends what left its tree.
        let isTreeGone = false;
        try {
            isTreeGone = (await processes.killAll()) && isCleanupVerified;
        } catch {
            // The host could not be inspected, so nothing proves the tree gone.
        }
        this.settlement = {
            status: result.status,
            exitStatus: result.exitCode,
            violation: this.violation,
            output: [result.stdout, result.stderr].filter(Boolean).join("\n"),
            isOutputTruncated: result.outputTruncated,
            durationMs: Math.round(performance.now() - this.started),
            isTreeGone
        };
        return this.settlement;
    }

    get result(): GameProcessSettlement | null {
        return this.settlement;
    }

    /**
    The newest output, bounded by the supervisor's progress preview.
    */
    get latestOutput(): string {
        return this.settlement?.output ?? this.latest;
    }

    get elapsedMs(): number {
        return this.settlement?.durationMs ?? Math.round(performance.now() - this.started);
    }

    stop(): void {
        this.stopping.abort();
    }

    /**
    The process's listening sockets. One that other machines could reach ends
    the process.
    */
    async listeners(): Promise<readonly SessionListener[]> {
        const listeners = await this.options.processes.listeners();
        const exposed = listeners.find((listener) => !isLoopbackListener(listener));
        if (exposed === undefined) return listeners;
        this.refuse("listens-beyond-loopback", `port ${String(exposed.port)}`);
        return [];
    }
}
