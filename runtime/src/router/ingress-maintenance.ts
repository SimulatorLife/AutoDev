/**
The planned-maintenance transaction of one Router ingress process.

A caller that wants to replace the whole ingress must first prove that nothing
it owns would be lost. `prepare` closes fresh admission while already-owned
work continues; `commit` fences every remaining owner and answers `committed`
only from that proof; `release`, expiry, or a lost worker reopens every fence.
Nothing here stops a process: a committed answer is permission, not an effect.
*/
import { randomUUID } from "node:crypto";

import type {
    IngressIncarnation,
    IngressMaintenanceBlocker,
    IngressMaintenanceState,
    IngressMaintenanceStatus
} from "../shared/router-ingress-client.ts";

/**
What the ingress admits: everything, only work whose owner it already holds, or
nothing.
*/
export type IngressAdmission = "open" | "owned_only" | "closed";

const DEFAULT_MAINTENANCE_LEASE_MS = 30_000;
export const MINIMUM_MAINTENANCE_LEASE_MS = 100;
export const MAXIMUM_MAINTENANCE_LEASE_MS = 120_000;
const REOPEN_RETRY_MS = 1000;

export type MaintenanceRefusal = "incarnation_mismatch" | "maintenance_in_progress" | "maintenance_not_prepared";

export class MaintenanceRefusedError extends Error {
    readonly code: MaintenanceRefusal;

    constructor(code: MaintenanceRefusal) {
        super(`Router ingress maintenance refused: ${code}`);
        this.code = code;
    }
}

/**
The admission and execution owners the transaction closes and reopens.
*/
export interface IngressMaintenanceOwners {
    setAdmission(admission: IngressAdmission): void;
    /**
    Everything that would be lost or left uncertain by a replacement now.
    */
    blockers(): readonly IngressMaintenanceBlocker[];
    /**
    Conditionally fence every live worker and the shared allocation owner.
    `false` certifies nothing, and may leave a fence that `reopen` must release.
    */
    close(): Promise<boolean>;
    /**
    Release every fence. `false` while a release is not yet acknowledged.
    */
    reopen(): Promise<boolean>;
    onReopened(): void;
}

interface Transaction {
    readonly nonce: string;
    state: Exclude<IngressMaintenanceState, "open">;
    deadlineAt: number;
    expiryTimer?: NodeJS.Timeout;
    committing?: Promise<void>;
    reopening?: Promise<void>;
}

export interface MaintenanceRequest {
    readonly incarnation: string;
    readonly nonce: string;
}

export class IngressMaintenance {
    private readonly owners: IngressMaintenanceOwners;
    private transaction: Transaction | null = null;
    private lastEndedNonce: string | null = null;
    private isStopped = false;

    readonly incarnation: IngressIncarnation = { id: randomUUID(), pid: process.pid };

    constructor(owners: IngressMaintenanceOwners) {
        this.owners = owners;
    }

    private assertIncarnation(request: MaintenanceRequest): void {
        if (request.incarnation !== this.incarnation.id) throw new MaintenanceRefusedError("incarnation_mismatch");
    }

    private current(request: MaintenanceRequest): Transaction {
        this.assertIncarnation(request);
        const transaction = this.transaction;
        if (!transaction) throw new MaintenanceRefusedError("maintenance_not_prepared");
        if (transaction.nonce !== request.nonce) throw new MaintenanceRefusedError("maintenance_in_progress");
        return transaction;
    }

    private renew(transaction: Transaction, leaseMs: number): void {
        clearTimeout(transaction.expiryTimer);
        transaction.deadlineAt = performance.now() + leaseMs;
        transaction.expiryTimer = setTimeout(() => void this.end(transaction), leaseMs);
        transaction.expiryTimer.unref();
    }

    /**
    Whether the transaction may still act. A stalled event loop can run a
    request before the overdue expiry timer, so the deadline itself decides.
    */
    private isLive(transaction: Transaction): boolean {
        return this.transaction === transaction && transaction.state !== "reopening" && performance.now() < transaction.deadlineAt;
    }

    private async attemptCommit(transaction: Transaction): Promise<void> {
        transaction.state = "committing";
        this.owners.setAdmission("closed");
        let isProven = false;
        try {
            isProven = (await this.owners.close()) && this.owners.blockers().length === 0;
        } catch {
            // An unavailable owner proves nothing.
        }
        // A release, an expiry or a lost worker that arrived meanwhile owns
        // the reopening; a proof cannot outlive the lease it was asked under.
        if (transaction.state !== "committing") return;
        if (isProven && this.isLive(transaction)) {
            transaction.state = "committed";
            return;
        }
        let isReopened = false;
        try {
            isReopened = await this.owners.reopen();
        } catch {
            // The retried release below settles an unacknowledged reopen.
        }
        if (transaction.state !== "committing") return;
        if (isReopened && this.isLive(transaction)) {
            transaction.state = "draining";
            this.owners.setAdmission("owned_only");
            return;
        }
        void this.end(transaction);
    }

    /**
    Reopen every fence, retrying until each one acknowledges. Admission stays
    closed until then: a request forwarded to a worker that may still be
    fenced would be refused with no owner to retry it.
    */
    private end(transaction: Transaction): Promise<void> {
        transaction.reopening ??= this.reopenAll(transaction);
        return transaction.reopening;
    }

    private async reopenAll(transaction: Transaction): Promise<void> {
        clearTimeout(transaction.expiryTimer);
        const committing = transaction.committing;
        transaction.state = "reopening";
        // The close under way must finish first, so that no fence it is still
        // establishing outlives the release.
        await committing;
        await this.reopenOwners(transaction);
    }

    private async reopenOwners(transaction: Transaction): Promise<void> {
        let isReopened = false;
        try {
            isReopened = await this.owners.reopen();
        } catch {
            // Retry below.
        }
        if (this.isStopped || this.transaction !== transaction) return;
        if (!isReopened) {
            setTimeout(() => void this.reopenOwners(transaction), REOPEN_RETRY_MS).unref();
            return;
        }
        this.transaction = null;
        this.lastEndedNonce = transaction.nonce;
        this.owners.setAdmission("open");
        this.owners.onReopened();
    }

    /**
    Whether worker starts and recovery must wait for this transaction.
    */
    isHolding(): boolean {
        return this.transaction !== null && this.transaction.state !== "reopening";
    }

    isCommitted(): boolean {
        return this.transaction?.state === "committed" && this.isLive(this.transaction);
    }

    getStatus(): IngressMaintenanceStatus {
        const transaction = this.transaction;
        return {
            incarnation: this.incarnation,
            state: transaction?.state ?? "open",
            expiresInMs:
                transaction && transaction.state !== "reopening" ? Math.max(0, Math.round(transaction.deadlineAt - performance.now())) : null,
            blockers: this.owners.blockers()
        };
    }

    /**
    Close fresh admission, or renew the lease this nonce already holds. A
    nonce whose transaction ended is spent: a delayed duplicate cannot close
    admission again after its caller stopped waiting.
    */
    prepare(request: MaintenanceRequest, leaseMs = DEFAULT_MAINTENANCE_LEASE_MS): IngressMaintenanceStatus {
        this.assertIncarnation(request);
        const existing = this.transaction;
        if (existing) {
            if (existing.nonce !== request.nonce || !this.isLive(existing)) throw new MaintenanceRefusedError("maintenance_in_progress");
            this.renew(existing, leaseMs);
            return this.getStatus();
        }
        if (this.isStopped || request.nonce === this.lastEndedNonce) throw new MaintenanceRefusedError("maintenance_not_prepared");
        const transaction: Transaction = { nonce: request.nonce, state: "draining", deadlineAt: 0 };
        this.transaction = transaction;
        this.renew(transaction, leaseMs);
        this.owners.setAdmission("owned_only");
        return this.getStatus();
    }

    /**
    Prove that nothing would be lost, and hold that proof for the lease. A
    repeated commit of the same nonce renews the proof it already holds, so a
    lost acknowledgement is safe to ask for again.
    */
    async commit(request: MaintenanceRequest, leaseMs = DEFAULT_MAINTENANCE_LEASE_MS): Promise<IngressMaintenanceStatus> {
        const transaction = this.current(request);
        if (!this.isLive(transaction)) throw new MaintenanceRefusedError("maintenance_not_prepared");
        this.renew(transaction, leaseMs);
        if (transaction.state === "draining" && this.owners.blockers().length === 0) {
            transaction.committing = this.attemptCommit(transaction);
        }
        if (transaction.state === "committing") await transaction.committing;
        return this.getStatus();
    }

    /**
    Idempotent: releasing a transaction that already ended reports the open
    ingress, so a lost acknowledgement is safe to ask for again.
    */
    async release(request: MaintenanceRequest): Promise<IngressMaintenanceStatus> {
        this.assertIncarnation(request);
        if (!this.transaction && request.nonce === this.lastEndedNonce) return this.getStatus();
        await this.end(this.current(request));
        return this.getStatus();
    }

    /**
    A worker the transaction depended on is gone. An uncommitted transaction
    ends, so recovery can start; a committed one already proved that worker
    idle and keeps refusing work until it is released or expires.
    */
    onWorkerLost(): void {
        if (this.transaction && this.transaction.state !== "committed") void this.end(this.transaction);
    }

    /**
    The process is closing; no timer may reopen what it is tearing down.
    */
    stop(): void {
        this.isStopped = true;
        clearTimeout(this.transaction?.expiryTimer);
    }
}
