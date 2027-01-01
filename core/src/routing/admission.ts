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

/**
One agent executing now. `subject` is its execution identity: the same agent
observed by its host and admitted by the Router is one running agent.
*/
const runningAgentSchema = z.strictObject({
    subject: z.string().min(1).max(512),
    provider: z.string().min(1).max(512),
    model: z.string().nullable(),
    role: z.string().nullable()
});
export type RunningAgent = z.infer<typeof runningAgentSchema>;

/**
Everything that holds provider capacity, as the authority that admits new
managed turns counts it. `running` is the live agents. `unsettled` counts, per
provider, the turns that are no longer known to run and whose cleanup is not
proven: they hold capacity, but they are not agents. `isComplete` is false while
a session that started before this authority may still run unseen.
*/
export const agentOccupancySchema = z.strictObject({
    running: z.array(runningAgentSchema).readonly(),
    unsettled: z.record(z.string(), z.number().int().positive()).readonly(),
    isComplete: z.boolean()
});
export type AgentOccupancy = z.infer<typeof agentOccupancySchema>;

export interface ManagedTurnReservation extends LiveProviderAgent {
    readonly id: string;
    readonly owner: string;
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string | null | undefined;
    readonly sessionId: string;
    readonly role?: string | null | undefined;
}

const MANAGED_TURN_DENIALS = [
    "agent_limit_per_session",
    "agent_limit_across_sessions",
    "agent_occupancy_unavailable",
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
start whichever Router worker received it. At equal host timestamps, a stop
outranks an indistinguishable start (there is no cross-worker turn ID here).
`expiresAt` bounds how long each report speaks for a session that goes silent.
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
The newest report of a turn. It is kept as ordering evidence for as long as any
report it supersedes is live, without extending its own liveness.
*/
export const retainedObservedTurnsSchema = z.array(z.strictObject({ turn: observedTurnSchema, retainUntil: z.number().nonnegative() }));
type RetainedObservedTurn = z.infer<typeof retainedObservedTurnsSchema>[number];

function mergeObservedTurn(known: ObservedTurn, incoming: ObservedTurn): ObservedTurn {
    if (incoming.observedAt !== known.observedAt) return incoming.observedAt > known.observedAt ? incoming : known;
    if (incoming.isActive !== known.isActive) return incoming.isActive ? known : incoming;
    // Heartbeats for one event may extend, but can never shorten, its lifetime.
    return incoming.expiresAt > known.expiresAt ? incoming : known;
}

/**
The turns users started themselves, as their hosts last reported them. They
occupy provider capacity but never ask for it. Ordering evidence is retained
only through the longest expiry observed for that subject. It cannot establish
whether a fresh-looking heartbeat from an outdated host is valid after all
that evidence expires.
*/
export class ObservedTurns {
    private readonly turns = new Map<string, RetainedObservedTurn>();

    private prune(at: number): void {
        for (const [subject, entry] of this.turns) if (entry.retainUntil <= at) this.turns.delete(subject);
    }

    report(turns: readonly ObservedTurn[], at = Date.now()): void {
        // A stream of native observations must also reclaim expired entries
        // even if no managed admission has asked for the active projection.
        this.prune(at);
        for (const incoming of turns) {
            const known = this.turns.get(incoming.subject);
            this.turns.set(incoming.subject, {
                turn: known ? mergeObservedTurn(known.turn, incoming) : incoming,
                retainUntil: Math.max(known?.retainUntil ?? 0, incoming.expiresAt)
            });
        }
        // Merge a complete snapshot before discarding any expired entries:
        // an expired observation can still supersede a live report in it.
        this.prune(at);
    }

    /**
    Everything a successor needs to keep ordering later reports as this owner would.
    */
    retained(at: number): readonly RetainedObservedTurn[] {
        this.prune(at);
        return this.turns.values().toArray();
    }

    /**
    Take over a predecessor's evidence before any report of our own.
    */
    restore(entries: readonly RetainedObservedTurn[], at: number): void {
        for (const entry of entries) this.turns.set(entry.turn.subject, entry);
        this.prune(at);
    }

    active(at: number): readonly ObservedTurn[] {
        this.prune(at);
        return this.turns
            .values()
            .map(({ turn }) => turn)
            .filter((turn) => turn.isActive && turn.expiresAt > at)
            .toArray();
    }
}

/**
Whether a reserved turn has a process yet, runs, or is only held by missing
evidence of its cleanup.
*/
type ManagedTurnState = "starting" | "running" | "unsettled" | "unknown";
type ManagedTurnLifecycle = "starting" | "started" | "stopped" | "unknown";

type ProviderSession = Pick<ObservedTurn, "subject" | "provider">;

/**
An authority's single native-activity observation. A fresh stop is evidence
for the subject it names, not evidence about every other possible session.
*/
interface ProviderCapacityObservation {
    readonly active: readonly ProviderSession[];
    readonly knownInactive?: readonly ProviderSession[];
    readonly isComplete: boolean;
}

/**
One session as one provider runs it: another provider's turn for the same
session is a separate agent.
*/
function providerSessionKey({ provider, subject }: ProviderSession): string {
    return JSON.stringify([provider, subject]);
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
    private readonly entries = new Map<
        string,
        { reservation: ManagedTurnReservation; lifecycle: ManagedTurnLifecycle; settle?: (isSuccessful: boolean) => void }
    >();
    private readonly observe: () => ProviderCapacityObservation;

    constructor(observe: () => ProviderCapacityObservation = () => ({ active: [], isComplete: true })) {
        this.observe = observe;
    }

    private uncoveredTurns(managed: readonly ProviderSession[], observed: readonly ProviderSession[]): readonly ProviderSession[] {
        const uncovered = new Map(observed.map((turn) => [providerSessionKey(turn), turn]));
        for (const turn of managed) uncovered.delete(providerSessionKey(turn));
        return uncovered.values().toArray();
    }

    /**
    The provider's observed turns that no reservation already covers. A turn
    that is the root of the reservation's own session group counts in it.
    */
    private observedAgents(
        reservation: ManagedTurnReservation,
        managed: readonly ManagedTurnReservation[],
        observed: readonly ProviderSession[],
        rootSubject: string
    ): LiveProviderAgent[] {
        return this.uncoveredTurns([reservation, ...managed], observed)
            .filter((turn) => turn.provider === reservation.provider)
            .map(({ subject }) => ({ subject, sessionId: subject === rootSubject ? reservation.sessionId : subject }));
    }

    denial(reservation: ManagedTurnReservation, limits: ProviderAgentLimits | undefined): ManagedTurnDenial | null {
        const live = this.entries
            .values()
            .map((entry) => entry.reservation)
            .toArray();
        if (this.entries.has(reservation.id) || live.some((entry) => entry.subject === reservation.subject)) return "session_turn_in_progress";
        if (!limits || (limits.acrossSessions === null && limits.perSession === null)) return null;
        const observation = this.observe();
        const rootSubject = extractCoordinatorThreadId(reservation.sessionId) ?? reservation.sessionId;
        const providerAgents = [
            ...live.filter((entry) => entry.provider === reservation.provider),
            ...this.observedAgents(reservation, live, observation.active, rootSubject)
        ];
        const knownDenial = providerAgentLimitReason(limits, reservation, providerAgents);
        if (knownDenial || observation.isComplete) return knownDenial;

        // Unknown native sessions outside this group can occupy any number
        // of across-session slots. Only covering an already observed
        // provider+subject makes no additional claim on that capacity.
        const alreadyObserved = observation.active.some((turn) => turn.provider === reservation.provider && turn.subject === reservation.subject);
        if (!alreadyObserved && limits.acrossSessions !== null) return "agent_occupancy_unavailable";

        // Within this session group, only its native root can be an
        // unseen additional occupant by the grouping contract above.
        const isRootAlreadyCovered = [...observation.active, ...live].some(
            (turn) => turn.provider === reservation.provider && turn.subject === rootSubject
        );
        const rootKnownInactive = observation.knownInactive?.some((turn) => turn.provider === reservation.provider && turn.subject === rootSubject);
        const isRootMayBeAdditional = !isRootAlreadyCovered && !rootKnownInactive && reservation.subject !== rootSubject;
        if (
            isRootMayBeAdditional &&
            limits.perSession !== null &&
            providerAgents.filter((agent) => agent.sessionId === reservation.sessionId).length + 1 >= limits.perSession
        ) {
            return "agent_occupancy_unavailable";
        }
        return null;
    }

    acquire(
        reservation: ManagedTurnReservation,
        limits: ProviderAgentLimits | undefined,
        captureSettlement?: () => (isSuccessful: boolean) => void
    ): ManagedTurnDenial | null {
        const reason = this.denial(reservation, limits);
        if (reason) return reason;
        this.entries.set(reservation.id, { reservation, lifecycle: "starting", ...(captureSettlement && { settle: captureSettlement() }) });
        return null;
    }

    release(id: string, owner: string, isSuccessful = false): boolean {
        const entry = this.entries.get(id);
        if (!entry || entry.reservation.owner !== owner) return false;
        this.entries.delete(id);
        entry.settle?.(isSuccessful);
        return true;
    }

    reportLifecycle(id: string, owner: string, lifecycle: ManagedTurnLifecycle): boolean {
        const entry = this.entries.get(id);
        if (!entry || entry.reservation.owner !== owner || entry.lifecycle === "stopped") return false;
        entry.lifecycle = lifecycle;
        return true;
    }

    /**
    What holds capacity now, by the state each reservation's owner observes. A
    turn its host still reports is running. A starting turn holds its slot, so
    `denial` counts it, but no agent runs yet and it is in neither list.
    */
    occupancy(
        stateOf: (id: string, lifecycle: ManagedTurnLifecycle) => ManagedTurnState = (_id, lifecycle) =>
            lifecycle === "started" ? "running" : lifecycle === "stopped" ? "unsettled" : lifecycle
    ): AgentOccupancy {
        const managed = this.entries
            .values()
            .map(({ reservation }) => reservation)
            .toArray();
        const observation = this.observe();
        const observed = new Set(observation.active.map((turn) => providerSessionKey(turn)));
        const running: RunningAgent[] = [];
        const unsettled = new Map<string, number>();
        let isComplete = true;
        for (const {
            reservation: { id, subject, provider, model, role },
            lifecycle
        } of this.entries.values()) {
            const state = observed.has(providerSessionKey({ provider, subject })) ? "running" : stateOf(id, lifecycle);
            if (state === "running") running.push({ subject, provider, model, role: role ?? null });
            else if (state === "unknown") isComplete = false;
            else if (state === "unsettled") unsettled.set(provider, (unsettled.get(provider) ?? 0) + 1);
        }
        for (const { subject, provider } of this.uncoveredTurns(managed, observation.active))
            running.push({ subject, provider, model: null, role: null });
        return { running, unsettled: Object.fromEntries(unsettled), isComplete: isComplete && observation.isComplete };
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
