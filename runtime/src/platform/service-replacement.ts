/**
Replace a service that runs commands without cancelling them. Both the MCP
gateway and the Runtime Commands service own a command scheduler.

Every running command's supervisor cancels when it loses its broker, by
design: a command never outlives the authority that admitted it. Stopping the
service therefore cancels its commands, so the installer first drains it.

The handshake is a lease renewed by signal. The installer sends `SIGUSR2` to
the service's launchd process; each signal renews a short lease. While the
lease holds, the service keeps serving every tool, but its command scheduler
launches no new execution: running executions finish within their own
deadlines and their subscribers receive the real result. The service reports
its progress in a private status file that only it writes. Once the
scheduler is quiescent the installer stops the service. If the installer
stops renewing (it failed or exited), the lease expires and the service
reopens admission on its own.

The service advertises the handshake by writing its status file at start-up.
The installer never signals a process whose PID that file does not name, so
it cannot terminate a service without the handshake (Node's default `SIGUSR2`
action) or an unrelated process. Such a service is stopped only while no
command supervisor runs below it.
*/
import { rmSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { CommandSchedulerQuiescence } from "../mcp/command-scheduler.ts";
import { observeProcessCommandLine, observeProcessSnapshotAsync } from "../shared/os-observation.ts";
import { privateRead, privateWrite } from "../shared/private-service-files.ts";

const REPLACEMENT_DRAIN_SIGNAL = "SIGUSR2";
/**
How long one renewal holds the drain.
*/
const DEFAULT_LEASE_MS = 5000;
/**
How often the installer renews the lease and reads the status.
*/
const DEFAULT_RENEW_INTERVAL_MS = 250;
/**
A command's supervisor needs this long after its deadline to reap the
command's process tree and report.
*/
const DEFAULT_SETTLEMENT_MARGIN_MS = 30_000;
/**
How long a drain may report no running execution and still not be
quiescent (subscribers being answered, join checks finishing).
*/
const DEFAULT_IDLE_SETTLEMENT_MS = 30_000;
/**
How long the commands of a service that offers no drain may take to end.
*/
const DEFAULT_UNDRAINED_WAIT_MS = 600_000;
/**
How often that service's process tree is read.
*/
const UNDRAINED_POLL_MS = 2000;
/**
The module every running command's supervisor process runs.
*/
const SUPERVISOR_MODULE = "command-supervisor.ts";

const replacementStatusSchema = z.strictObject({
    version: z.literal(1),
    pid: z.number().int().positive(),
    state: z.enum(["serving", "draining", "drained"]),
    activeExecutions: z.number().int().nonnegative(),
    /**
  Wall-clock milliseconds by which every running execution's own deadline
  has passed, or null when none runs.
  */
    settlesBy: z.number().nullable()
});

type ServiceReplacementStatus = z.infer<typeof replacementStatusSchema>;

/**
Where the service that owns this private directory advertises its drain.
*/
export function replacementStatusFile(serviceDirectory: string): string {
    return path.join(serviceDirectory, "replacement.json");
}

function readServiceReplacementStatus(file: string): ServiceReplacementStatus | null {
    try {
        const raw = privateRead(file);
        return raw ? replacementStatusSchema.parse(JSON.parse(raw)) : null;
    } catch {
        return null;
    }
}

interface DrainableScheduler {
    quiesce(): void;
    resume(): void;
    quiescence(): CommandSchedulerQuiescence;
}

/**
Service side: answer the installer's drain lease for as long as the service
serves. `close` withdraws the advertisement.
*/
export function serveReplacementDrain(options: {
    readonly file: string;
    readonly scheduler: DrainableScheduler;
    readonly leaseMs?: number;
    readonly process?: Pick<NodeJS.Process, "on" | "off" | "pid">;
}): { close(): void } {
    const { file, scheduler } = options;
    const host = options.process ?? process;
    const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    let lease: ReturnType<typeof setTimeout> | undefined;
    let isClosed = false;
    const publish = (): void => {
        const { quiescent, activeExecutions, latestDeadline } = scheduler.quiescence();
        const status: ServiceReplacementStatus = {
            version: 1,
            pid: host.pid,
            state: lease === undefined ? "serving" : quiescent ? "drained" : "draining",
            activeExecutions,
            settlesBy: latestDeadline === null ? null : Date.now() + Math.max(0, latestDeadline - performance.now())
        };
        try {
            privateWrite(file, JSON.stringify(status) + "\n");
        } catch {
            // Without a status the installer cannot see a drain, and refuses to
            // stop a service that is still running commands.
        }
    };
    const expire = (): void => {
        lease = undefined;
        scheduler.resume();
        publish();
    };
    const renew = (): void => {
        if (isClosed) return;
        if (lease === undefined) scheduler.quiesce();
        clearTimeout(lease);
        lease = setTimeout(expire, leaseMs);
        lease.unref();
        publish();
    };
    host.on(REPLACEMENT_DRAIN_SIGNAL, renew);
    publish();
    return {
        close(): void {
            if (isClosed) return;
            isClosed = true;
            host.off(REPLACEMENT_DRAIN_SIGNAL, renew);
            clearTimeout(lease);
            lease = undefined;
            try {
                // Only this service's own advertisement is withdrawn.
                if (readServiceReplacementStatus(file)?.pid === host.pid) rmSync(file, { force: true });
            } catch {
                // A stale advertisement names a PID that is gone or not this service;
                // the installer only signals the PID launchd reports.
            }
        }
    };
}

export interface ServiceReplacementDependencies {
    /**
  Deliver the drain signal; false when the process no longer exists.
  */
    signal(pid: number): boolean;
    /**
  How many commands run below this process, or null when that cannot be
  observed.
  */
    runningCommands(pid: number): Promise<number | null>;
    sleep(ms: number): Promise<void>;
    now(): number;
    log(line: string): void;
}

export function defaultServiceReplacementDependencies(log: (line: string) => void): ServiceReplacementDependencies {
    return {
        signal: (pid) => {
            try {
                process.kill(pid, REPLACEMENT_DRAIN_SIGNAL);
                return true;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
                throw error;
            }
        },
        runningCommands: countRunningCommands,
        sleep: (ms) =>
            new Promise((resolve) => {
                setTimeout(resolve, ms);
            }),
        now: Date.now,
        log
    };
}

/**
Count the command supervisors among a process's descendants.
*/
async function countRunningCommands(root: number): Promise<number | null> {
    const snapshot = await observeProcessSnapshotAsync(process.pid);
    if (snapshot.status !== "observed") return null;
    const descendants = new Set<number>();
    let parents = new Set([root]);
    while (parents.size > 0) {
        const children = new Set<number>();
        for (const [pid, { parent }] of snapshot.value) if (parents.has(parent) && !descendants.has(pid)) children.add(pid);
        for (const pid of children) descendants.add(pid);
        parents = children;
    }
    let running = 0;
    for (const pid of descendants) {
        const commandLine = observeProcessCommandLine(pid);
        if (commandLine.status !== "observed") return null;
        if (commandLine.value?.includes(SUPERVISOR_MODULE)) running += 1;
    }
    return running;
}

function reportWaiting(service: string, running: number, dependencies: ServiceReplacementDependencies): void {
    dependencies.log(`Waiting for ${running} running command${running === 1 ? "" : "s"} to finish before replacing the ${service}`);
}

interface DrainProgress {
    reported: number | undefined;
    idleSince: number | undefined;
}

/**
Whether one status read proves the drain complete; throws when the service
can no longer be trusted to settle on its own.
*/
function isDrained(
    service: string,
    status: ServiceReplacementStatus,
    now: number,
    progress: DrainProgress,
    dependencies: ServiceReplacementDependencies,
    limits: {
        readonly settlementMarginMs: number;
        readonly idleSettlementMs: number;
    }
): boolean {
    if (status.state === "drained") return true;
    if (status.state === "draining" && status.activeExecutions !== progress.reported) {
        progress.reported = status.activeExecutions;
        if (progress.reported > 0) reportWaiting(service, progress.reported, dependencies);
    }
    if (status.settlesBy !== null) {
        progress.idleSince = undefined;
        if (now > status.settlesBy + limits.settlementMarginMs)
            throw new Error(`Commands of the ${service} did not settle by their deadlines; it was left running`);
        return false;
    }
    progress.idleSince ??= now;
    if (now - progress.idleSince > limits.idleSettlementMs)
        throw new Error(`The ${service} did not finish draining its commands; it was left running`);
    return false;
}

/**
Wait for the commands of a service that offers no drain. It keeps admitting
work, so this proves only that none runs at the moment it is stopped.
*/
async function awaitUndrainedCommands(pid: number, service: string, dependencies: ServiceReplacementDependencies, waitMs: number): Promise<void> {
    const deadline = dependencies.now() + waitMs;
    let reported = 0;
    for (;;) {
        // eslint-disable-next-line no-await-in-loop -- each observation decides whether another is needed.
        const running = await dependencies.runningCommands(pid);
        if (running === 0) return;
        if (running === null) throw new Error(`The ${service} offers no command drain and its commands could not be observed; it was left running`);
        if (dependencies.now() >= deadline)
            throw new Error(
                `The ${service} offers no command drain and still runs ${running} command${running === 1 ? "" : "s"}; it was left running`
            );
        if (running !== reported) reportWaiting(service, running, dependencies);
        reported = running;
        // eslint-disable-next-line no-await-in-loop -- the interval between two observations.
        await dependencies.sleep(UNDRAINED_POLL_MS);
    }
}

/**
Installer side: hold the drain lease on service process `pid` until its
scheduler is quiescent or the process ends. Throws, leaving the service
serving, when a running command does not settle by its own deadline (plus
cleanup margin) or the service stops answering; never returns while the
service may still be running a command.
*/
export async function drainServiceForReplacement(
    pid: number,
    target: {
        /**
        What the operator calls the service, as in "the MCP gateway".
        */
        readonly service: string;
        readonly file: string;
    },
    dependencies: ServiceReplacementDependencies,
    options: {
        readonly renewIntervalMs?: number;
        readonly settlementMarginMs?: number;
        readonly idleSettlementMs?: number;
        readonly undrainedWaitMs?: number;
    } = {}
): Promise<void> {
    const { service, file } = target;
    if (readServiceReplacementStatus(file)?.pid !== pid) {
        await awaitUndrainedCommands(pid, service, dependencies, options.undrainedWaitMs ?? DEFAULT_UNDRAINED_WAIT_MS);
        return;
    }
    const renewIntervalMs = options.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS;
    const limits = {
        settlementMarginMs: options.settlementMarginMs ?? DEFAULT_SETTLEMENT_MARGIN_MS,
        idleSettlementMs: options.idleSettlementMs ?? DEFAULT_IDLE_SETTLEMENT_MS
    };
    const progress: DrainProgress = {
        reported: undefined,
        idleSince: undefined
    };
    for (;;) {
        if (!dependencies.signal(pid)) return;
        // eslint-disable-next-line no-await-in-loop -- each renewal must land before the next status read.
        await dependencies.sleep(renewIntervalMs);
        const status = readServiceReplacementStatus(file);
        if (status?.pid !== pid) {
            // The status names the service until it exits and withdraws it.
            if (!dependencies.signal(pid)) return;
            throw new Error(`The ${service} stopped reporting its command drain; it was left running`);
        }
        if (isDrained(service, status, dependencies.now(), progress, dependencies, limits)) return;
    }
}
