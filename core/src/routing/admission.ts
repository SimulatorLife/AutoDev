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
    readonly sessionId: string;
}

export type ManagedTurnDenial = AgentLimitReason | "session_turn_in_progress" | "candidate_unavailable" | "quota_exhausted" | "rate_limited";

/**
In-memory reservation authority. The Router ingress owns this registry in
a multi-generation deployment. A standalone Router uses the same class.
Reservations cover actual managed turns, not parked executors or externally
observed native host sessions. The check and insert have no await boundary.
*/
export class ManagedTurnReservations {
    private readonly entries = new Map<string, ManagedTurnReservation>();

    denial(reservation: ManagedTurnReservation, limits: ProviderAgentLimits | undefined): ManagedTurnDenial | null {
        const live = this.entries.values().toArray();
        if (this.entries.has(reservation.id) || live.some((entry) => entry.subject === reservation.subject)) return "session_turn_in_progress";
        return providerAgentLimitReason(
            limits,
            reservation,
            live.filter((entry) => entry.provider === reservation.provider)
        );
    }

    acquire(reservation: ManagedTurnReservation, limits: ProviderAgentLimits | undefined): ManagedTurnDenial | null {
        const reason = this.denial(reservation, limits);
        if (reason) return reason;
        this.entries.set(reservation.id, reservation);
        return null;
    }

    release(id: string, owner: string): boolean {
        if (this.entries.get(id)?.owner !== owner) return false;
        return this.entries.delete(id);
    }

    purgeOwner(owner: string): void {
        for (const [id, reservation] of this.entries) if (reservation.owner === owner) this.entries.delete(id);
    }
}
