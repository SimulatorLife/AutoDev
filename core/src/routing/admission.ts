import { z } from "zod";

import { extractCoordinatorThreadId } from "../diagnostics/acp-pins.ts";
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
    "provider_ineligible",
    "role_mcp_unavailable",
    "candidate_unavailable",
    "quota_exhausted",
    "rate_limited"
] as const;

export type ManagedTurnDenial = (typeof MANAGED_TURN_DENIALS)[number];

const MANAGED_TURN_DENIAL_SET: ReadonlySet<string> = new Set(MANAGED_TURN_DENIALS);

export function isManagedTurnDenial(value: unknown): value is ManagedTurnDenial {
    return typeof value === "string" && MANAGED_TURN_DENIAL_SET.has(value);
}

const MAX_OBSERVED_TURNS = 1024;

/**
What a host reported about a session AutoDev did not start.

`observedAt` orders the host's own events, so a later stop outranks an earlier
start whichever Router worker received it. `expiresAt` bounds how long the
report speaks for a session that then goes silent.
*/
const observedTurnSchema = z.strictObject({
    subject: z.string().min(1).max(512),
    provider: z.string().min(1).max(512),
    isActive: z.boolean(),
    observedAt: z.number().nonnegative(),
    expiresAt: z.number().nonnegative()
});
export type ObservedTurn = z.infer<typeof observedTurnSchema>;

export const observedTurnsSchema = z.array(observedTurnSchema).max(MAX_OBSERVED_TURNS);

/**
The turns users started themselves, as their hosts last reported them. They
occupy provider capacity but never ask for it.
*/
export class ObservedTurns {
    private readonly turns = new Map<string, ObservedTurn>();

    report(turns: readonly ObservedTurn[]): void {
        for (const turn of turns) {
            const known = this.turns.get(turn.subject);
            if (!known || turn.observedAt >= known.observedAt) this.turns.set(turn.subject, turn);
        }
    }

    active(at: number): readonly ObservedTurn[] {
        for (const [subject, turn] of this.turns) if (turn.expiresAt <= at) this.turns.delete(subject);
        return this.turns
            .values()
            .filter((turn) => turn.isActive)
            .toArray();
    }
}

/**
In-memory reservation authority. The Router ingress owns this registry in
a multi-generation deployment. A standalone Router uses the same class.
Reservations cover actual managed turns, not parked executors. Turns users
started themselves hold no reservation, but they do occupy the provider: a
new managed turn is admitted against both. The check and insert have no await
boundary.
*/
export class ManagedTurnReservations {
    private readonly entries = new Map<string, { reservation: ManagedTurnReservation; settle?: (isSuccessful: boolean) => void }>();
    private readonly observedTurns: () => readonly Pick<ObservedTurn, "subject" | "provider">[];

    constructor(observedTurns: () => readonly Pick<ObservedTurn, "subject" | "provider">[] = () => []) {
        this.observedTurns = observedTurns;
    }

    /**
    The provider's observed turns that no reservation already covers. A turn
    that is the root of the reservation's own session group counts in it.
    */
    private observedAgents(reservation: ManagedTurnReservation, managed: readonly ManagedTurnReservation[]): LiveProviderAgent[] {
        const covered = new Set([reservation.subject, ...managed.map(({ subject }) => subject)]);
        const rootSubject = extractCoordinatorThreadId(reservation.sessionId) ?? reservation.sessionId;
        return this.observedTurns()
            .filter((turn) => turn.provider === reservation.provider && !covered.has(turn.subject))
            .map(({ subject }) => ({ subject, sessionId: subject === rootSubject ? reservation.sessionId : subject }));
    }

    denial(reservation: ManagedTurnReservation, limits: ProviderAgentLimits | undefined): ManagedTurnDenial | null {
        const live = this.entries
            .values()
            .map((entry) => entry.reservation)
            .toArray();
        if (this.entries.has(reservation.id) || live.some((entry) => entry.subject === reservation.subject)) return "session_turn_in_progress";
        return providerAgentLimitReason(limits, reservation, [
            ...live.filter((entry) => entry.provider === reservation.provider),
            ...this.observedAgents(reservation, live)
        ]);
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
