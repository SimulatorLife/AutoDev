import { randomUUID } from "node:crypto";

export interface MaintenanceChallengeClaim {
    readonly challenge: string;
    readonly nonce: string;
}

/**
One bounded open-cycle challenge. Each service owns its own instance; the
service still owns incarnation/nonce authorization, lease and admission.
Only its most recent spent claim is retained for an exact release retry.
*/
export class MaintenanceChallenge {
    private challenge = randomUUID();
    private ended: MaintenanceChallengeClaim | null = null;

    get current(): string {
        return this.challenge;
    }

    isCurrent(claim: MaintenanceChallengeClaim): boolean {
        return claim.challenge === this.challenge;
    }

    wasLastEnded(claim: MaintenanceChallengeClaim): boolean {
        return this.ended !== null && this.ended.challenge === claim.challenge && this.ended.nonce === claim.nonce;
    }

    spend(claim: MaintenanceChallengeClaim): void {
        if (!this.isCurrent(claim)) throw new Error("Cannot spend a stale maintenance challenge.");
        const { challenge, nonce } = claim;
        this.ended = { challenge, nonce };
        this.challenge = randomUUID();
    }
}

/**
Subtract the whole observed round trip conservatively. A late reply cannot
extend a lease in the caller's local view.
*/
export function remainingMaintenanceLeaseMs(expiresInMs: number | null, startedAt: number): number | null {
    return expiresInMs === null ? null : Math.max(0, expiresInMs - Math.ceil(performance.now() - startedAt));
}
