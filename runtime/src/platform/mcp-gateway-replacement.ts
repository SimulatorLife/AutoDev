/**
Replace the MCP gateway without cancelling the commands it runs.

Every running command's supervisor cancels when it loses its broker, by
design: a command never outlives the authority that admitted it. Stopping the
gateway therefore cancels its commands, so the installer first drains it.

The handshake is a lease renewed by signal. The installer sends `SIGUSR2` to
the gateway's launchd process; each signal renews a short lease. While the
lease holds, the gateway keeps serving every tool, but its command scheduler
launches no new execution: running executions finish within their own
deadlines and their subscribers receive the real result. The gateway reports
its progress in a private status file that only it writes. Once the
scheduler is quiescent the installer stops the gateway. If the installer
stops renewing (it failed or exited), the lease expires and the gateway
reopens admission on its own.

The gateway advertises the handshake by writing its status file at start-up.
The installer never signals a process whose PID that file does not name, so
it cannot terminate a gateway that predates the handshake (Node's default
`SIGUSR2` action) or an unrelated process.
*/
import { rmSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { CommandSchedulerQuiescence } from "../mcp/command-scheduler.ts";
import { mcpGatewayDirectory } from "../mcp/gateway-admission.ts";
import { privateRead, privateWrite } from "../shared/private-service-files.ts";

export const REPLACEMENT_DRAIN_SIGNAL = "SIGUSR2";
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

export type GatewayReplacementStatus = z.infer<typeof replacementStatusSchema>;

export function gatewayReplacementStatusFile(codexHome: string): string {
    return path.join(mcpGatewayDirectory(codexHome), "replacement.json");
}

export function readGatewayReplacementStatus(file: string): GatewayReplacementStatus | null {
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
Gateway side: answer the installer's drain lease for as long as the gateway
serves. `close` withdraws the advertisement.
*/
export function serveGatewayReplacementDrain(options: {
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
        const status: GatewayReplacementStatus = {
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
            // stop a gateway that is still running commands.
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
                // Only this gateway's own advertisement is withdrawn.
                if (readGatewayReplacementStatus(file)?.pid === host.pid) rmSync(file, { force: true });
            } catch {
                // A stale advertisement names a PID that is gone or not a gateway;
                // the installer only signals the PID launchd reports.
            }
        }
    };
}

export type GatewayReplacementDrainOutcome =
    /**
  The gateway runs no command; stopping it cancels nothing.
  */
    | "drained"
    /**
  The running gateway predates the handshake. Stopping it cancels any
  command it runs, as before.
  */
    | "unsupported"
    /**
  The gateway process ended while draining.
  */
    | "exited";

export interface GatewayReplacementDrainDependencies {
    /**
  Deliver the drain signal; false when the process no longer exists.
  */
    signal(pid: number): boolean;
    sleep(ms: number): Promise<void>;
    now(): number;
    log(line: string): void;
}

export function defaultGatewayReplacementDrainDependencies(log: (line: string) => void): GatewayReplacementDrainDependencies {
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
        sleep: (ms) =>
            new Promise((resolve) => {
                setTimeout(resolve, ms);
            }),
        now: Date.now,
        log
    };
}

interface DrainProgress {
    reported: number | undefined;
    idleSince: number | undefined;
}

/**
Whether one status read proves the drain complete; throws when the gateway
can no longer be trusted to settle on its own.
*/
function isDrained(
    status: GatewayReplacementStatus,
    now: number,
    progress: DrainProgress,
    dependencies: GatewayReplacementDrainDependencies,
    limits: {
        readonly settlementMarginMs: number;
        readonly idleSettlementMs: number;
    }
): boolean {
    if (status.state === "drained") return true;
    if (status.state === "draining" && status.activeExecutions !== progress.reported) {
        progress.reported = status.activeExecutions;
        if (progress.reported > 0)
            dependencies.log(
                `Waiting for ${progress.reported} running MCP gateway command${progress.reported === 1 ? "" : "s"} to finish before replacing the gateway`
            );
    }
    if (status.settlesBy !== null) {
        progress.idleSince = undefined;
        if (now > status.settlesBy + limits.settlementMarginMs)
            throw new Error("MCP gateway commands did not settle by their deadlines; the gateway was left running");
        return false;
    }
    progress.idleSince ??= now;
    if (now - progress.idleSince > limits.idleSettlementMs)
        throw new Error("MCP gateway did not finish draining its commands; the gateway was left running");
    return false;
}

/**
Installer side: hold the drain lease on gateway `pid` until its scheduler is
quiescent. Throws, leaving the gateway serving, when a running command does
not settle by its own deadline (plus cleanup margin) or the gateway stops
answering; never stops a gateway that may still be running a command.
*/
export async function drainGatewayForReplacement(
    pid: number,
    file: string,
    dependencies: GatewayReplacementDrainDependencies,
    options: {
        readonly renewIntervalMs?: number;
        readonly settlementMarginMs?: number;
        readonly idleSettlementMs?: number;
    } = {}
): Promise<GatewayReplacementDrainOutcome> {
    if (readGatewayReplacementStatus(file)?.pid !== pid) return "unsupported";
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
        if (!dependencies.signal(pid)) return "exited";
        // eslint-disable-next-line no-await-in-loop -- each renewal must land before the next status read.
        await dependencies.sleep(renewIntervalMs);
        const status = readGatewayReplacementStatus(file);
        if (status?.pid !== pid) {
            // The status names the gateway until it exits and withdraws it.
            if (!dependencies.signal(pid)) return "exited";
            throw new Error("MCP gateway stopped reporting its command drain");
        }
        if (isDrained(status, dependencies.now(), progress, dependencies, limits)) return "drained";
    }
}
