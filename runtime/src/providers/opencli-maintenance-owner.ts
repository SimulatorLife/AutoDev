import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";

import { MaintenanceChallenge } from "../shared/maintenance-challenge.ts";
import {
    OPENCLI_MAINTENANCE_LEASE_MS,
    OPENCLI_MAINTENANCE_PROTOCOL_VERSION,
    type OpencliMaintenanceClaim,
    type OpencliMaintenanceStatus
} from "../shared/opencli-maintenance.ts";

interface HeldDrain {
    readonly claim: OpencliMaintenanceClaim;
    readonly deadlineAt: number;
    expiry?: NodeJS.Timeout;
}

/**
The browser service's own synchronous admission fence. The actual execution
and command owners supply the active-work observation; no separate scheduler
or Router generation policy is involved.
*/
export class OpencliMaintenanceOwner {
    private readonly incarnation = { id: randomUUID(), pid: process.pid };
    private readonly challenge = new MaintenanceChallenge();
    private readonly readActiveWork: () => number;
    private readonly now: () => number;
    private held: HeldDrain | null = null;
    private isStopped = false;

    constructor(readActiveWork: () => number, now = () => performance.now()) {
        this.readActiveWork = readActiveWork;
        this.now = now;
    }

    private end(drain: HeldDrain): void {
        if (this.held !== drain || this.isStopped) return;
        clearTimeout(drain.expiry);
        this.held = null;
        this.challenge.spend(drain.claim);
    }

    private expireIfOverdue(): void {
        if (this.held && this.now() >= this.held.deadlineAt) this.end(this.held);
    }

    private scheduleExpiry(drain: HeldDrain): void {
        const remainingMs = Math.max(1, Math.ceil(drain.deadlineAt - this.now()));
        drain.expiry = setTimeout(() => {
            if (this.held !== drain || this.isStopped) return;
            if (this.now() >= drain.deadlineAt) this.end(drain);
            else this.scheduleExpiry(drain);
        }, remainingMs).unref();
    }

    private isHolder(claim: OpencliMaintenanceClaim): boolean {
        return (
            this.held !== null &&
            claim.incarnation === this.incarnation.id &&
            this.held.claim.challenge === claim.challenge &&
            this.held.claim.nonce === claim.nonce
        );
    }

    isAdmissionClosed(): boolean {
        this.expireIfOverdue();
        return this.isStopped || this.held !== null;
    }

    status(claim?: OpencliMaintenanceClaim): OpencliMaintenanceStatus | null {
        this.expireIfOverdue();
        if (this.isStopped) return null;
        let activeWork: number;
        try {
            activeWork = this.readActiveWork();
        } catch {
            return null;
        }
        if (!Number.isSafeInteger(activeWork) || activeWork < 0) return null;
        this.expireIfOverdue();
        return {
            protocolVersion: OPENCLI_MAINTENANCE_PROTOCOL_VERSION,
            incarnation: this.incarnation,
            challenge: this.challenge.current,
            state: this.held ? "drained" : "open",
            drainedFor: claim && this.isHolder(claim) ? claim.nonce : null,
            expiresInMs: this.held ? Math.max(0, Math.round(this.held.deadlineAt - this.now())) : null,
            activeWork
        };
    }

    drain(claim: OpencliMaintenanceClaim): OpencliMaintenanceStatus | null {
        this.expireIfOverdue();
        if (this.isStopped || claim.incarnation !== this.incarnation.id || !this.challenge.isCurrent(claim)) return null;
        if (this.held && !this.isHolder(claim)) return null;
        const observed = this.status();
        if (!observed) {
            // A definite pre-admission refusal also spends its open challenge;
            // unavailable evidence becoming available is not replay permission.
            if (!this.held && !this.isStopped && this.challenge.isCurrent(claim)) this.challenge.spend(claim);
            return null;
        }
        if (!this.challenge.isCurrent(claim)) return null;
        if (observed.activeWork > 0) {
            if (this.held) return null;
            // A known busy result is a completed refusal, not permission for a
            // delayed duplicate to fence the service once the work settles.
            this.challenge.spend(claim);
            return { ...observed, challenge: this.challenge.current };
        }
        // The local owner observation and gate assignment are synchronous.
        // Recheck the lease itself before renewing, even if a timer was delayed.
        this.expireIfOverdue();
        if (!this.challenge.isCurrent(claim)) return null;
        clearTimeout(this.held?.expiry);
        const drain: HeldDrain = { claim, deadlineAt: this.now() + OPENCLI_MAINTENANCE_LEASE_MS };
        this.held = drain;
        this.scheduleExpiry(drain);
        return this.status(claim);
    }

    release(claim: OpencliMaintenanceClaim): OpencliMaintenanceStatus | null {
        this.expireIfOverdue();
        if (this.isStopped || claim.incarnation !== this.incarnation.id) return null;
        if (this.held) {
            if (!this.isHolder(claim)) return null;
            this.end(this.held);
        } else if (!this.challenge.wasLastEnded(claim)) {
            if (!this.challenge.isCurrent(claim)) return null;
            // Release may beat an in-flight initial drain whose outcome was lost.
            this.challenge.spend(claim);
        }
        return this.status();
    }

    /**
  Close admission for good if nothing runs and nobody holds a drain. The
  observation and the close are one synchronous step, so no turn is admitted
  between them.
  */
    didStopIdle(): boolean {
        const observed = this.status();
        if (observed?.state !== "open" || observed.activeWork > 0) return false;
        this.stop();
        return true;
    }

    stop(): void {
        this.isStopped = true;
        clearTimeout(this.held?.expiry);
    }
}

const INSTALLED_RELEASE_CHECK_MS = 10_000;

/**
Whether an install has put another release behind `entryPath`, the path this
process was started from, than the file it is running. An entry that cannot be
resolved, such as one being replaced, is not evidence of another release.
*/
export function isReleaseSuperseded(entryPath: string, runningFile: string): boolean {
    try {
        return realpathSync(entryPath) !== realpathSync(runningFile);
    } catch {
        return false;
    }
}

/**
End the service once another release is installed and it is idle, so that
launchd starts the installed one. An install that finds the service busy
leaves it running; this is what makes that install take effect.
*/
export function retireWhenSuperseded(
    service: { readonly isSuperseded: () => boolean; readonly didStopIdle: () => boolean; readonly exit: () => void },
    intervalMs = INSTALLED_RELEASE_CHECK_MS
): NodeJS.Timeout {
    const timer = setInterval(() => {
        if (!service.isSuperseded() || !service.didStopIdle()) return;
        clearInterval(timer);
        service.exit();
    }, intervalMs).unref();
    return timer;
}
