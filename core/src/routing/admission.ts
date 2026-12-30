import type { ProviderAgentLimits } from "./types.ts";

export type AgentLimitReason = "agent_limit_per_session" | "agent_limit_across_sessions";

export interface LiveProviderAgent {
    readonly subject: string;
    readonly sessionId?: string | null | undefined;
}

export function providerAgentLimitReason(
    limits: ProviderAgentLimits | undefined,
    agent: LiveProviderAgent,
    live: readonly LiveProviderAgent[]
): AgentLimitReason | null {
    if (!limits || live.some(({ subject }) => subject === agent.subject)) return null;
    if (limits.acrossSessions !== null && live.length >= limits.acrossSessions) return "agent_limit_across_sessions";
    if (limits.perSession === null || !agent.sessionId) return null;
    return live.filter(({ sessionId }) => sessionId === agent.sessionId).length >= limits.perSession ? "agent_limit_per_session" : null;
}

export interface ManagedTurnReservation extends LiveProviderAgent {
    readonly id: string;
    readonly owner: string;
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string | null | undefined;
    readonly sessionId: string;
}

const MANAGED_TURN_DENIALS = [
    "agent_limit_per_session",
    "agent_limit_across_sessions",
    "session_turn_in_progress",
    "reasoning_effort_unsupported",
    "candidate_unavailable",
    "quota_exhausted",
    "rate_limited"
] as const;

export type ManagedTurnDenial = (typeof MANAGED_TURN_DENIALS)[number];

const MANAGED_TURN_DENIAL_SET: ReadonlySet<string> = new Set(MANAGED_TURN_DENIALS);

export function isManagedTurnDenial(value: unknown): value is ManagedTurnDenial {
    return typeof value === "string" && MANAGED_TURN_DENIAL_SET.has(value);
}

/**
In-memory reservation authority. The Router ingress owns this registry in
a multi-generation deployment. A standalone Router uses the same class.
Reservations cover actual managed turns, not parked executors or externally
observed native host sessions. The check and insert have no await boundary.
*/
export class ManagedTurnReservations {
    private readonly entries = new Map<string, { reservation: ManagedTurnReservation; settle?: (isSuccessful: boolean) => void }>();

    denial(reservation: ManagedTurnReservation, limits: ProviderAgentLimits | undefined): ManagedTurnDenial | null {
        const live = this.entries
            .values()
            .map((entry) => entry.reservation)
            .toArray();
        if (this.entries.has(reservation.id) || live.some((entry) => entry.subject === reservation.subject)) return "session_turn_in_progress";
        return providerAgentLimitReason(
            limits,
            reservation,
            live.filter((entry) => entry.provider === reservation.provider)
        );
    }

    acquire(
        reservation: ManagedTurnReservation,
        limits: ProviderAgentLimits | undefined,
        captureSettlement?: () => (isSuccessful: boolean) => void
    ): ManagedTurnDenial | null {
        const reason = this.denial(reservation, limits);
        if (reason) return reason;
        this.entries.set(reservation.id, { reservation, ...(captureSettlement && { settle: captureSettlement() }) });
        return null;
    }

    release(id: string, owner: string, isSuccessful = false): boolean {
        const entry = this.entries.get(id);
        if (!entry || entry.reservation.owner !== owner) return false;
        this.entries.delete(id);
        entry.settle?.(isSuccessful);
        return true;
    }

    get size(): number {
        return this.entries.size;
    }

    hasOwner(owner: string): boolean {
        return this.entries.values().some(({ reservation }) => reservation.owner === owner);
    }

    purgeOwner(owner: string): void {
        for (const [id, { reservation }] of this.entries) if (reservation.owner === owner) this.release(id, owner);
    }
}
