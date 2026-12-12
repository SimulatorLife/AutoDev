import { randomUUID } from "node:crypto";
import { connect as connectUnixSocket, createServer, type Socket } from "node:net";

import { isRecord, ManagedTurnReservations } from "@simulatorlife/autodev-core";
import { type ConcurrencyDenialRecord, SUBAGENT_SLOT_KIND } from "@simulatorlife/autodev-runtime/router/concurrency";
import {
    type CooldownEntry,
    type CooldownSyncSnapshot,
    emptyCooldownSyncSnapshot,
    type PersistedCooldownEntry,
    ProviderCooldowns
} from "@simulatorlife/autodev-runtime/router/cooldown";
import { effectiveStateFile, RouterPersistence } from "@simulatorlife/autodev-runtime/router/persistence";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";

import { isOpencliProvider, queryOpencliRoleTurn } from "../providers/opencli-role.ts";
import {
    SHARED_ROUTER_STATE_CONTRACT_VERSION,
    SHARED_ROUTER_STATE_RPC_ACTIONS,
    type SharedRouterStateAction
} from "../shared/router-ingress-client.ts";
import { listenOnOwnedUnixSocket } from "../shared/unix-socket-ownership.ts";
import { mergeQuotaPollPersistence, QuotaPoll } from "./quota-poll.ts";
import { type DiscoveredProviderModel, loadRoutingConfig, NO_EXCLUDED_CANDIDATES, type RoutingConfig, RoutingPolicy } from "./routing.ts";
import { SpecializedTurnRecovery, specializedTurnRecoveryDirectory } from "./specialized-turn-recovery.ts";

const SUPPORTED_RPC_ACTION_SET: ReadonlySet<string> = new Set(SHARED_ROUTER_STATE_RPC_ACTIONS);

export interface SharedConcurrencyState {
    storedLimit: number | null | undefined;
    revision: number;
    denials: number;
    denialsByReason: Record<string, number>;
    lastDenial: ConcurrencyDenialRecord | null;
}

export interface SharedSubagentSlotRecord {
    slotId: string;
    generationId: string;
    sessionKey: string;
    acquiredAt: number;
}

// This is the wire contract, not the mutable snapshot revision below.
// Version 2 requires atomic managed-turn reservation, release, and explicit
// RPC capability negotiation. Older workers may omit negotiation during an
// explicitly retained rollback; new workers must receive a compatible
// acknowledgement before readiness.

export interface SharedRouterStateSnapshot {
    version: number;
    persistedSections: Record<string, unknown>;
    concurrency: SharedConcurrencyState;
    cooldowns: CooldownSyncSnapshot;
    subagentSlotsByGeneration: Record<string, Record<string, number>>;
    activeProviderRequestsByGeneration: Record<string, Record<string, number>>;
}

interface RpcRequestMessage {
    type: "rpc";
    id: string;
    action: string;
    payload: Record<string, unknown>;
}

interface RpcResponseMessage {
    type: "rpc_result";
    id: string;
    ok: boolean;
    result?: unknown;
    error?: string;
}

interface SyncBroadcastMessage {
    type: "sync";
    snapshot: SharedRouterStateSnapshot;
}

const ROUTING_POLICY_KEYS = [
    "roleAssignments",
    "disabledProviders",
    "disabledModels",
    "disabledAgentRoles",
    "agentEnablementRevisions",
    "providerLimits",
    "providerHosts",
    "agentModels"
] as const;

const PASS_THROUGH_PERSISTED_KEYS = [
    "providerTelemetry",
    "providerModelDiscovery",
    "usage",
    "spawnFailures",
    "correlation",
    "subagents",
    "quotaPoll",
    "liveFeed",
    "recentEvents"
] as const;

function cloneRecord<T>(value: T): T {
    return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function applyCooldownMapDelta<T>(current: Record<string, T>, input: unknown): Record<string, T> {
    if (
        !isRecord(input) ||
        !isRecord(input.upsert) ||
        !Array.isArray(input.remove) ||
        !input.remove.every((key): key is string => typeof key === "string")
    ) {
        throw new Error("Cooldown updates require upsert records and removed keys.");
    }
    const next = new Map(Object.entries(current));
    for (const key of input.remove) next.delete(key);
    for (const [key, value] of Object.entries(input.upsert)) next.set(key, cloneRecord(value as T));
    return Object.fromEntries(next);
}

function applyCooldownDelta(current: CooldownSyncSnapshot, input: unknown): CooldownSyncSnapshot {
    if (!isRecord(input)) throw new Error("A cooldown delta is required.");
    return {
        cooldowns: applyCooldownMapDelta(current.cooldowns, input.cooldowns),
        modelCooldowns: applyCooldownMapDelta(current.modelCooldowns, input.modelCooldowns),
        failureStreaks: applyCooldownMapDelta(current.failureStreaks, input.failureStreaks),
        probeStreaks: applyCooldownMapDelta(current.probeStreaks, input.probeStreaks)
    };
}

function hardEntriesFromCooldowns(cooldowns: Record<string, CooldownEntry>): PersistedCooldownEntry[] {
    return Object.entries(cooldowns)
        .filter(([, entry]) => entry.kind === "hard")
        .map(([provider, entry]) => ({
            provider,
            until: entry.until,
            kind: entry.kind,
            failureClass: entry.failureClass,
            resetsAt: entry.resetsAt,
            since: entry.since
        }));
}

/**
Aggregate counts by key across all generations OTHER than `excludingGenerationId`.
*/
export function sumCountsExcludingGeneration(
    byGeneration: Record<string, Record<string, number>>,
    excludingGenerationId: string
): Record<string, number> {
    const totals: Record<string, number> = {};
    for (const [generationId, counts] of Object.entries(byGeneration)) {
        if (generationId === excludingGenerationId) continue;
        for (const [key, count] of Object.entries(counts)) {
            if (!Number.isFinite(count) || count <= 0) continue;
            totals[key] = (totals[key] ?? 0) + count;
        }
    }
    return totals;
}

/**
Single authoritative cross-process store and single `codex-router-state.json`
persistence owner hosted inside the long-lived ingress supervisor.
Both Generation A and Generation B read/mutate global routing policy,
cooldowns, concurrency limits/slots, active provider counts, and persisted
state sections through this server so limits never double and writes never race.
*/
export class SharedRouterStateServer {
    private closeSocket: (() => Promise<void>) | null = null;
    private readonly clients = new Map<
        Socket,
        {
            generationId: string | null;
            isStandalone?: boolean;
        }
    >();
    private readonly persistence: RouterPersistence;
    private version = 1;

    private persistedSections: Record<string, unknown> = {};
    private concurrency: SharedConcurrencyState = {
        storedLimit: undefined,
        revision: 1,
        denials: 0,
        denialsByReason: {},
        lastDenial: null
    };
    private cooldowns: CooldownSyncSnapshot = emptyCooldownSyncSnapshot();
    private readonly subagentSlotsBySession = new Map<string, SharedSubagentSlotRecord[]>();
    private readonly activeProviderRequestsByGeneration = new Map<string, Map<string, number>>();
    private subagentSlotSeq = 0;
    private readonly managedTurns = new ManagedTurnReservations();
    private readonly recoveryDirectory: string;
    private specializedRecovery: SpecializedTurnRecovery | null = null;
    private recoveryTimer: NodeJS.Timeout | undefined;
    private readonly quotaPoll = new QuotaPoll();

    readonly socketPath: string;

    constructor(options: { socketPath: string; stateFile?: () => string }) {
        this.socketPath = options.socketPath;
        this.recoveryDirectory = specializedTurnRecoveryDirectory((options.stateFile ?? effectiveStateFile)());
        this.persistence = new RouterPersistence({
            stateFile: options.stateFile ?? (() => effectiveStateFile()),
            isMain: true,
            debounceMs: 500,
            getSnapshot: () => this.buildDiskSnapshot(),
            restoreSection: (section, value) => this.restoreDiskSection(section, value)
        });
    }

    /**
  The canonical policy this authority admits with.

  The policy is rebuilt from the authority's own state -- the rendered routing
  configuration, the persisted operator decisions, the provider-confirmed
  model discovery, the quota evidence, and the request-outcome cooldowns --
  so every admission decision is made by the one policy owner rather than by a
  second set of key formats and rules kept beside it.

  A missing routing configuration is a diagnosable refusal of the request
  that needs it, not a dead authority: the ingress still serves worker
  generations, and the caller is told what is missing.
  */
    private admissionPolicy(): RoutingPolicy {
        let config: { file: string; config: RoutingConfig };
        try {
            config = loadRoutingConfig();
        } catch (error) {
            throw new Error("Routing configuration is unavailable: " + errorMessage(error), { cause: error });
        }
        const cooldowns = new ProviderCooldowns();
        cooldowns.restoreSyncState(this.cooldowns);
        const policy = new RoutingPolicy(config.config, config.file, {
            environment: process.env,
            runtime: {
                quotaExclusion: (candidate, now) => this.quotaPoll.exclusion(candidate, now),
                cooldown: (provider, now, model) => cooldowns.get(provider, now, model)
            }
        });
        // The persisted discovery cache contains provider-confirmed model IDs.
        const discovery = this.persistedSections.providerModelDiscovery;
        if (isRecord(discovery) && Array.isArray(discovery.providers)) {
            for (const entry of discovery.providers) {
                if (!isRecord(entry) || typeof entry.provider !== "string" || !Array.isArray(entry.models)) continue;
                const provider = entry.provider;
                const discovered: DiscoveredProviderModel[] = [];
                for (const model of entry.models) {
                    if (!isRecord(model) || typeof model.id !== "string") continue;
                    discovered.push({
                        provider,
                        id: model.id,
                        displayName: typeof model.displayName === "string" ? model.displayName : null,
                        routeability: policy.modelRouteability(provider, model.id)
                    });
                }
                policy.setDiscoveredProviderModels(provider, discovered, {
                    ...(policy.modelApiFor(provider) !== null && {
                        exhaustive: true,
                        status: typeof entry.reason === "string" ? "stale" : "observed"
                    })
                });
            }
        }
        policy.restoreRuntimeState(this.persistedSections, { fromSync: true });
        return policy;
    }

    private buildDiskSnapshot(): Record<string, unknown> {
        const out: Record<string, unknown> = {};
        for (const key of ROUTING_POLICY_KEYS) {
            if (Object.hasOwn(this.persistedSections, key)) {
                out[key] = this.persistedSections[key];
            }
        }
        for (const key of PASS_THROUGH_PERSISTED_KEYS) {
            if (Object.hasOwn(this.persistedSections, key)) {
                out[key] = this.persistedSections[key];
            }
        }
        out.concurrency = {
            denials: this.concurrency.denials,
            denialsByReason: { ...this.concurrency.denialsByReason },
            lastDenial: this.concurrency.lastDenial,
            ...(this.concurrency.storedLimit !== undefined && {
                storedLimit: this.concurrency.storedLimit
            }),
            revision: this.concurrency.revision
        };
        out.providerCooldowns = hardEntriesFromCooldowns(this.cooldowns.cooldowns);
        return out;
    }

    private restoreDiskSection(section: string, value: unknown): void {
        if (section === "concurrency" && isRecord(value)) {
            if (Number.isSafeInteger(value.denials) && (value.denials as number) >= 0) {
                this.concurrency.denials = value.denials as number;
            }
            if (isRecord(value.denialsByReason)) {
                const clean: Record<string, number> = {};
                for (const [reason, count] of Object.entries(value.denialsByReason)) {
                    if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
                        clean[reason] = count;
                    }
                }
                this.concurrency.denialsByReason = clean;
            }
            if (value.lastDenial === null || isRecord(value.lastDenial)) {
                this.concurrency.lastDenial = value.lastDenial as ConcurrencyDenialRecord | null;
            }
            if ("storedLimit" in value) {
                const limit = value.storedLimit;
                if (limit === null || (typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0)) {
                    this.concurrency.storedLimit = limit;
                }
            }
            if (typeof value.revision === "number" && Number.isSafeInteger(value.revision)) {
                this.concurrency.revision = value.revision;
            }
            return;
        }

        if (section === "providerCooldowns" && Array.isArray(value)) {
            const now = Date.now();
            for (const entry of value) {
                if (!isRecord(entry) || entry.kind !== "hard" || typeof entry.provider !== "string") {
                    continue;
                }
                const until = Number(entry.until);
                if (!Number.isFinite(until) || until <= now) continue;
                this.cooldowns.cooldowns[entry.provider] = {
                    until,
                    kind: "hard",
                    failureClass: typeof entry.failureClass === "string" ? entry.failureClass : null,
                    resetsAt: typeof entry.resetsAt === "string" ? entry.resetsAt : null,
                    since: typeof entry.since === "number" ? entry.since : now
                };
            }
            return;
        }

        if (section === "quotaPoll") {
            this.quotaPoll.restore(value);
        }
        this.persistedSections[section] = value;
    }

    private totalSubagentSlotsForSession(sessionKey: string): number {
        return this.subagentSlotsBySession.get(sessionKey)?.length ?? 0;
    }

    private broadcast(excludingSocket?: Socket): void {
        const message: SyncBroadcastMessage = {
            type: "sync",
            snapshot: this.snapshot()
        };
        const wire = `${JSON.stringify(message)}\n`;
        for (const socket of this.clients.keys()) {
            if (socket === excludingSocket || socket.destroyed) continue;
            socket.write(wire);
        }
    }

    private recovery(): SpecializedTurnRecovery {
        if (!this.specializedRecovery) throw new Error("Specialized turn recovery authority is unavailable.");
        return this.specializedRecovery;
    }

    private reconcileSpecializedReservations(): void {
        this.recovery().reconcile((owner) => this.clients.values().some((client) => client.generationId === owner));
    }

    private async handleRpc(socket: Socket, action: string, payload: Record<string, unknown>): Promise<unknown> {
        const client = this.clients.get(socket);
        if (
            action !== "reserve_specialized_turn" &&
            action !== "authorize_specialized_turn" &&
            action !== "release_managed_turn" &&
            client?.isStandalone
        ) {
            throw new Error("Standalone allocation client cannot mutate Router state.");
        }
        switch (action) {
            case "hello": {
                const required = payload.minimumContractVersion;
                if (
                    required !== undefined &&
                    (typeof required !== "number" ||
                        !Number.isSafeInteger(required) ||
                        required < 1 ||
                        required > SHARED_ROUTER_STATE_CONTRACT_VERSION)
                ) {
                    throw new Error(
                        `Incompatible Router shared-state contract: worker requires ${String(required)}, ingress provides ${SHARED_ROUTER_STATE_CONTRACT_VERSION}. Restart the ingress with a compatible Runtime.`
                    );
                }
                const requiredCapabilities = payload.requiredCapabilities;
                if (!Array.isArray(requiredCapabilities) || !requiredCapabilities.every((item): item is string => typeof item === "string")) {
                    throw new Error("Versioned shared-state capabilities are required.");
                }
                const capabilities = new Set(requiredCapabilities);
                const unsupported = requiredCapabilities.filter((capability) => !SUPPORTED_RPC_ACTION_SET.has(capability));
                if (unsupported.length > 0) {
                    throw new Error("Incompatible Router shared-state capabilities. Restart the ingress with a compatible Runtime.");
                }
                const missing = SHARED_ROUTER_STATE_RPC_ACTIONS.filter((capability) => !capabilities.has(capability));
                if (missing.length > 0) {
                    throw new Error(
                        `Incompatible Router shared-state capabilities: worker lacks ${missing.join(", ")}. Restart the worker with a compatible Runtime.`
                    );
                }
                const isStandalone = payload.clientKind === "standalone-allocation";
                if (isStandalone && (typeof required !== "number" || required < 5)) {
                    throw new Error("Standalone allocation requires durable supervisor registration support.");
                }
                if (isStandalone && client?.generationId) throw new Error("Cannot change the identity of an admitted client.");
                const generationId = isStandalone
                    ? `standalone:${randomUUID()}`
                    : typeof payload.generationId === "string"
                      ? payload.generationId
                      : null;
                if (!isStandalone && generationId?.startsWith("standalone:")) throw new Error("Reserved standalone allocation identity.");
                this.clients.set(socket, { generationId, isStandalone });
                return {
                    ...this.snapshot(),
                    sharedStateContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION,
                    sharedStateCapabilities: [...SHARED_ROUTER_STATE_RPC_ACTIONS]
                };
            }

            case "set_concurrency_limit": {
                const expectedRevision =
                    typeof payload.expectedRevision === "number" && Number.isSafeInteger(payload.expectedRevision)
                        ? payload.expectedRevision
                        : undefined;
                if (expectedRevision !== undefined && expectedRevision !== this.concurrency.revision) {
                    return {
                        ok: false,
                        conflict: true,
                        currentRevision: this.concurrency.revision
                    };
                }
                const previousStoredLimit = this.concurrency.storedLimit;
                const previousRevision = this.concurrency.revision;
                const nextLimit = payload.resetToConfigFile === true ? undefined : (payload.storedLimit as number | null | undefined);
                this.concurrency.storedLimit = nextLimit;
                this.concurrency.revision += 1;
                this.version += 1;
                const persisted = await this.persistence.persistNow();
                if (!persisted) {
                    this.concurrency.storedLimit = previousStoredLimit;
                    this.concurrency.revision = previousRevision;
                    return { ok: false, persistenceFailed: true };
                }
                this.broadcast();
                return {
                    ok: true,
                    revision: this.concurrency.revision,
                    snapshot: this.snapshot()
                };
            }

            case "record_concurrency_denial": {
                const reason = typeof payload.reason === "string" && payload.reason ? payload.reason : "unknown";
                this.concurrency.denials += 1;
                this.concurrency.denialsByReason[reason] = (this.concurrency.denialsByReason[reason] ?? 0) + 1;
                if (isRecord(payload.lastDenial)) {
                    this.concurrency.lastDenial = payload.lastDenial as ConcurrencyDenialRecord;
                }
                this.version += 1;
                this.persistence.schedulePersist();
                this.broadcast(socket);
                return { ok: true, snapshot: this.snapshot() };
            }

            case "reset_concurrency_telemetry": {
                this.subagentSlotsBySession.clear();
                this.concurrency.denials = 0;
                this.concurrency.denialsByReason = {};
                this.concurrency.lastDenial = null;
                this.cooldowns = emptyCooldownSyncSnapshot();
                this.version += 1;
                this.persistence.schedulePersist();
                this.broadcast(socket);
                return { ok: true, snapshot: this.snapshot() };
            }

            case "reserve_specialized_turn": {
                const owner = client?.generationId;
                const { role, subject, sessionId } = payload;
                const isBounded = (value: unknown): boolean => typeof value === "string" && value.length > 0 && value.length <= 512;
                if (!owner || role === "orchestrator" || !isBounded(role) || !isBounded(subject) || !isBounded(sessionId) || !client?.isStandalone) {
                    throw new Error("Invalid specialized allocation request.");
                }
                this.reconcileSpecializedReservations();
                // Resolve through the canonical policy using the authority's current
                // assignments, quota evidence, and request-outcome cooldowns. No
                // worker snapshot or client-selected model can race the reservation.
                const policy = this.admissionPolicy();
                if (policy.scopeForRole(role) === null) throw new Error("Unknown specialized allocation role.");
                const candidate = policy.selectSessionCandidate(role as string, {
                    pinned: null,
                    excluded: NO_EXCLUDED_CANDIDATES,
                    constraints: { capability: "specialized_executor" }
                });
                const admissionBlocker = policy.admissionBlocker(candidate);
                if (admissionBlocker) throw new Error(`Specialized allocation denied: ${admissionBlocker}.`);
                const id = randomUUID();
                const reservation = {
                    id,
                    owner,
                    provider: candidate.provider,
                    model: candidate.model,
                    subject: subject as string,
                    sessionId: sessionId as string
                };
                const reason = this.managedTurns.acquire(reservation, policy.limitsFor(candidate.provider));
                if (reason) throw new Error(`Specialized allocation denied: ${reason}`);
                let receiptPath: string;
                try {
                    receiptPath = this.recovery().reserve(reservation);
                } catch (error) {
                    this.managedTurns.release(id, owner);
                    throw error;
                }
                return {
                    id,
                    receiptPath,
                    provider: candidate.provider,
                    model: candidate.model,
                    reasoningEffort: candidate.reasoningEffort ?? null
                };
            }

            case "authorize_specialized_turn": {
                const owner = client?.generationId;
                const { id, pid } = payload;
                if (!owner || typeof id !== "string" || typeof pid !== "number" || !client?.isStandalone || !Number.isSafeInteger(pid) || pid <= 0) {
                    throw new Error("Invalid specialized supervisor registration.");
                }
                return { ok: this.recovery().authorize(id, owner, pid) };
            }

            case "has_eligible_role_capacity": {
                this.reconcileSpecializedReservations();
                const { role, sessionId } = payload;
                if (
                    typeof role !== "string" ||
                    typeof sessionId !== "string" ||
                    !client?.generationId ||
                    role.length === 0 ||
                    role.length > 80 ||
                    sessionId.length === 0 ||
                    sessionId.length > 512
                ) {
                    throw new Error("Invalid managed role readiness request.");
                }
                const policy = this.admissionPolicy();
                return { ready: policy.hasLocalRoleCapacity(role, sessionId, this.managedTurns) };
            }

            case "reserve_managed_turn": {
                this.reconcileSpecializedReservations();
                const owner = this.clients.get(socket)?.generationId;
                const { id, provider, model, subject, sessionId, pid, transport } = payload;
                const isBounded = (value: unknown): boolean => typeof value === "string" && value.length > 0 && value.length <= 512;
                if (
                    typeof pid !== "number" ||
                    !owner ||
                    !isBounded(id) ||
                    !isBounded(provider) ||
                    !isBounded(model) ||
                    !isBounded(subject) ||
                    !isBounded(sessionId) ||
                    !Number.isSafeInteger(pid) ||
                    pid <= 0 ||
                    (transport !== undefined && transport !== "opencli" && transport !== "acp" && transport !== "smart-direct") ||
                    (transport !== undefined && typeof provider === "string" && (transport === "opencli") !== isOpencliProvider(provider))
                ) {
                    throw new Error("Invalid managed turn reservation.");
                }
                const candidate = {
                    provider: provider as string,
                    model: model as string
                };
                // The same policy the specialized allocation admits with, asked the
                // same positive question: would this policy select this candidate at
                // all? A second set of key formats kept beside the policy cannot see
                // a decision the policy made, so it grants a turn the policy would
                // refuse.
                const policy = this.admissionPolicy();
                const admissionBlocker = policy.admissionBlocker(candidate);
                if (admissionBlocker) return { reason: "candidate_unavailable" };
                const blocker = policy.allocationBlocker(candidate);
                if (blocker) return { reason: blocker.reason === "cooling_down" ? "candidate_unavailable" : blocker.reason };
                const reservation = {
                    id: id as string,
                    owner,
                    ...candidate,
                    subject: subject as string,
                    sessionId: sessionId as string
                };
                const reason = this.managedTurns.acquire(reservation, policy.limitsFor(candidate.provider));
                if (reason) return { reason };
                let receiptPath: string;
                try {
                    receiptPath = this.recovery().reserveManaged(
                        reservation,
                        pid,
                        transport === "opencli" || transport === "acp" || transport === "smart-direct" ? transport : undefined
                    );
                } catch (error) {
                    this.managedTurns.release(reservation.id, owner);
                    throw error;
                }
                return { reason: null, receiptPath };
            }

            case "bind_managed_executor": {
                const owner = client?.generationId;
                const { id, existingId } = payload;
                if (typeof id !== "string" || !owner || client?.isStandalone || (existingId !== undefined && typeof existingId !== "string")) {
                    throw new Error("Invalid managed executor binding request.");
                }
                return this.recovery().bindExecutor(id, owner, existingId);
            }
            case "register_managed_executor": {
                const owner = client?.generationId;
                const { id, pid } = payload;
                if (typeof id !== "string" || !owner || typeof pid !== "number" || client?.isStandalone || !Number.isSafeInteger(pid) || pid <= 0) {
                    throw new Error("Invalid managed executor registration request.");
                }
                return { ok: this.recovery().registerExecutor(id, owner, pid) };
            }
            case "release_managed_turn": {
                const owner = this.clients.get(socket)?.generationId;
                if (!owner || typeof payload.id !== "string") throw new Error("Invalid managed turn release.");
                return { ok: this.recovery().release(payload.id, owner) };
            }

            case "try_acquire_subagent_slot": {
                const generationId = String(payload.generationId ?? "");
                const sessionKey = String(payload.sessionKey ?? "");
                const perSessionLimit =
                    typeof payload.perSessionLimit === "number" && Number.isFinite(payload.perSessionLimit) ? payload.perSessionLimit : null;
                const currentTotal = this.totalSubagentSlotsForSession(sessionKey);
                if (perSessionLimit !== null && currentTotal >= perSessionLimit) {
                    return {
                        ok: false,
                        reason: "max_concurrent_threads_per_session"
                    };
                }
                this.subagentSlotSeq += 1;
                const slotId = `${SUBAGENT_SLOT_KIND}:${sessionKey}:${generationId}:${this.subagentSlotSeq}`;
                const list = this.subagentSlotsBySession.get(sessionKey) ?? [];
                list.push({
                    slotId,
                    generationId,
                    sessionKey,
                    acquiredAt: Date.now()
                });
                this.subagentSlotsBySession.set(sessionKey, list);
                this.version += 1;
                this.broadcast();
                return { ok: true, slotId, snapshot: this.snapshot() };
            }

            case "set_generation_subagent_slots": {
                const generationId = String(payload.generationId ?? "");
                const slotsBySession = isRecord(payload.slotsBySession) ? payload.slotsBySession : {};
                for (const [sessionKey, existing] of this.subagentSlotsBySession) {
                    const retained = existing.filter((slot) => slot.generationId !== generationId);
                    if (retained.length === 0) {
                        this.subagentSlotsBySession.delete(sessionKey);
                    } else {
                        this.subagentSlotsBySession.set(sessionKey, retained);
                    }
                }
                const now = Date.now();
                for (const [sessionKey, rawCount] of Object.entries(slotsBySession)) {
                    const count = typeof rawCount === "number" && Number.isSafeInteger(rawCount) ? Math.max(0, rawCount) : 0;
                    if (count === 0) continue;
                    const list = this.subagentSlotsBySession.get(sessionKey) ?? [];
                    for (let index = 0; index < count; index += 1) {
                        this.subagentSlotSeq += 1;
                        list.push({
                            slotId: `${SUBAGENT_SLOT_KIND}:${sessionKey}:${generationId}:${this.subagentSlotSeq}`,
                            generationId,
                            sessionKey,
                            acquiredAt: now
                        });
                    }
                    this.subagentSlotsBySession.set(sessionKey, list);
                }
                this.version += 1;
                this.broadcast(socket);
                return { ok: true };
            }

            case "release_subagent_slot": {
                const generationId = String(payload.generationId ?? "");
                const sessionKey = String(payload.sessionKey ?? "");
                const slotId = typeof payload.slotId === "string" ? payload.slotId : undefined;
                const list = this.subagentSlotsBySession.get(sessionKey);
                if (list && list.length > 0) {
                    let index = -1;
                    if (slotId) {
                        index = list.findIndex((item) => item.slotId === slotId);
                    } else {
                        for (let cursor = list.length - 1; cursor >= 0; cursor -= 1) {
                            if (list[cursor]!.generationId === generationId) {
                                index = cursor;
                                break;
                            }
                        }
                    }
                    if (index >= 0) {
                        list.splice(index, 1);
                        if (list.length === 0) {
                            this.subagentSlotsBySession.delete(sessionKey);
                        }
                        this.version += 1;
                        this.broadcast();
                    }
                }
                return { ok: true };
            }

            case "patch_routing_policy": {
                if (!isRecord(payload.routingPolicy)) {
                    throw new Error("routingPolicy object is required");
                }
                for (const key of ROUTING_POLICY_KEYS) {
                    if (Object.hasOwn(payload.routingPolicy, key)) {
                        this.persistedSections[key] = cloneRecord(payload.routingPolicy[key]);
                    }
                }
                this.version += 1;
                if (payload.persistNow === true) {
                    const persisted = await this.persistence.persistNow();
                    if (!persisted) return { ok: false, persistenceFailed: true };
                } else {
                    this.persistence.schedulePersist();
                }
                this.broadcast(socket);
                return { ok: true, version: this.version };
            }

            case "update_cooldown_delta": {
                this.cooldowns = applyCooldownDelta(this.cooldowns, payload.delta);
                this.version += 1;
                this.persistence.schedulePersist();
                this.broadcast(socket);
                return { ok: true, version: this.version };
            }

            case "update_active_provider_requests": {
                const generationId = String(payload.generationId ?? "");
                const counts = isRecord(payload.counts) ? payload.counts : {};
                const nextMap = new Map<string, number>();
                for (const [provider, count] of Object.entries(counts)) {
                    if (typeof count === "number" && Number.isFinite(count) && count > 0) {
                        nextMap.set(provider, count);
                    }
                }
                if (nextMap.size === 0) {
                    this.activeProviderRequestsByGeneration.delete(generationId);
                } else {
                    this.activeProviderRequestsByGeneration.set(generationId, nextMap);
                }
                this.version += 1;
                this.broadcast(socket);
                return { ok: true };
            }

            case "report_persisted_sections": {
                let isQuotaChanged = false;
                if (isRecord(payload.sections)) {
                    for (const key of PASS_THROUGH_PERSISTED_KEYS) {
                        if (!Object.hasOwn(payload.sections, key)) continue;
                        if (key === "quotaPoll") {
                            const merged = mergeQuotaPollPersistence(this.persistedSections[key], payload.sections[key]);
                            if (merged && JSON.stringify(merged) !== JSON.stringify(this.persistedSections[key])) {
                                this.persistedSections[key] = merged;
                                this.quotaPoll.restore(merged);
                                isQuotaChanged = true;
                            }
                        } else {
                            this.persistedSections[key] = cloneRecord(payload.sections[key]);
                        }
                    }
                }
                if (isQuotaChanged) {
                    this.version += 1;
                    this.broadcast();
                }
                if (payload.persistNow === true) {
                    const persisted = await this.persistence.persistNow();
                    return { ok: persisted };
                }
                this.persistence.schedulePersist();
                return { ok: true };
            }

            default: {
                throw new Error("Unknown shared-state RPC action.");
            }
        }
    }

    snapshot(): SharedRouterStateSnapshot {
        const subagentSlotsByGeneration: Record<string, Record<string, number>> = {};
        for (const [sessionKey, slots] of this.subagentSlotsBySession) {
            for (const slot of slots) {
                const perGeneration = subagentSlotsByGeneration[slot.generationId] ?? (subagentSlotsByGeneration[slot.generationId] = {});
                perGeneration[sessionKey] = (perGeneration[sessionKey] ?? 0) + 1;
            }
        }
        const activeProviderRequestsByGeneration: Record<string, Record<string, number>> = {};
        for (const [generationId, counts] of this.activeProviderRequestsByGeneration) {
            activeProviderRequestsByGeneration[generationId] = Object.fromEntries(counts);
        }

        return {
            version: this.version,
            persistedSections: cloneRecord(this.persistedSections),
            concurrency: {
                storedLimit: this.concurrency.storedLimit,
                revision: this.concurrency.revision,
                denials: this.concurrency.denials,
                denialsByReason: { ...this.concurrency.denialsByReason },
                lastDenial: cloneRecord(this.concurrency.lastDenial)
            },
            cooldowns: cloneRecord(this.cooldowns),
            subagentSlotsByGeneration,
            activeProviderRequestsByGeneration
        };
    }

    /**
  Purge ephemeral slots and request counters, not durable managed-turn
  reservations. A retired generation is not proof of execution settlement.
  */
    purgeGeneration(generationId: string): void {
        let isChanged = false;
        for (const [sessionKey, slots] of this.subagentSlotsBySession) {
            const remaining = slots.filter((slot) => slot.generationId !== generationId);
            if (remaining.length === slots.length) {
                continue;
            }

            isChanged = true;
            if (remaining.length === 0) {
                this.subagentSlotsBySession.delete(sessionKey);
            } else {
                this.subagentSlotsBySession.set(sessionKey, remaining);
            }
        }
        if (this.activeProviderRequestsByGeneration.delete(generationId)) {
            isChanged = true;
        }
        if (!isChanged) {
            return;
        }

        this.version += 1;
        this.broadcast();
    }

    async listen(): Promise<void> {
        if (this.closeSocket) return;
        const server = createServer((socket) => {
            this.clients.set(socket, { generationId: null });
            let buffer = "";
            socket.on("data", (chunk: Buffer) => {
                buffer += chunk.toString("utf8");
                while (true) {
                    const newlineIndex = buffer.indexOf("\n");
                    if (newlineIndex === -1) break;
                    const line = buffer.slice(0, newlineIndex).trim();
                    buffer = buffer.slice(newlineIndex + 1);
                    if (!line) continue;
                    let message: RpcRequestMessage;
                    try {
                        const parsed: unknown = JSON.parse(line);
                        if (!isRecord(parsed) || parsed.type !== "rpc") continue;
                        message = parsed as unknown as RpcRequestMessage;
                    } catch {
                        continue;
                    }
                    void this.handleRpc(socket, String(message.action ?? ""), isRecord(message.payload) ? message.payload : {})
                        .then((result) => {
                            if (socket.destroyed) return;
                            const response: RpcResponseMessage = {
                                type: "rpc_result",
                                id: message.id,
                                ok: true,
                                result
                            };
                            socket.write(`${JSON.stringify(response)}\n`);
                        })
                        .catch((error: unknown) => {
                            if (socket.destroyed) return;
                            const response: RpcResponseMessage = {
                                type: "rpc_result",
                                id: message.id,
                                ok: false,
                                error: errorMessage(error)
                            };
                            socket.write(`${JSON.stringify(response)}\n`);
                        });
                }
            });
            // A worker that dies mid-reply resets or closes its end; the close
            // that follows drops the client, so the error itself is only absorbed
            // instead of taking the supervisor down as an uncaught EPIPE.
            socket.on("error", () => undefined);
            socket.once("close", () => {
                const closedClient = this.clients.get(socket);
                this.clients.delete(socket);
                const owner = closedClient?.generationId;
                if (owner && this.clients.values().every((client) => client.generationId !== owner)) {
                    try {
                        this.reconcileSpecializedReservations();
                    } catch {
                        // Retain reservations on recovery storage failure.
                    }
                }
            });
        });
        this.closeSocket = await listenOnOwnedUnixSocket(server, this.socketPath);
        try {
            this.specializedRecovery ??= new SpecializedTurnRecovery(this.recoveryDirectory, this.managedTurns);
            this.reconcileSpecializedReservations();
            this.persistence.load();
            this.recoveryTimer = setInterval(() => {
                // Reclaim settled orphan turns even when no new allocation arrives.
                try {
                    this.reconcileSpecializedReservations();
                    void this.specializedRecovery?.reconcileOpencli(queryOpencliRoleTurn).catch(() => undefined);
                } catch {
                    // Unreadable evidence retains capacity; diagnostics report it.
                }
            }, 5000);
            this.recoveryTimer.unref();
        } catch (error) {
            const closeSocket = this.closeSocket;
            this.closeSocket = null;
            await closeSocket();
            this.specializedRecovery?.close();
            this.specializedRecovery = null;
            throw error;
        }
    }

    async close(): Promise<void> {
        const closeSocket = this.closeSocket;
        if (!closeSocket) return;
        this.closeSocket = null;
        if (this.recoveryTimer) clearInterval(this.recoveryTimer);
        this.recoveryTimer = undefined;
        this.persistence.cancelScheduledPersist();
        try {
            await this.persistence.persistNow();
        } catch {
            // Best effort: a failed persist must not block closing the socket.
        }
        try {
            await closeSocket();
        } finally {
            this.clients.clear();
            this.specializedRecovery?.close();
            this.specializedRecovery = null;
        }
    }
}

/**
Worker-side client connected to `SharedRouterStateServer`.
Keeps synchronous worker views (`ROUTING_POLICY`, `COOLDOWNS`, `ConcurrencyManager`,
`activeProviderRequests`) synchronized across all live generations and forwards
linearizable admission/configuration/persistence mutations to the single owner.
*/
export class SharedRouterStateClient {
    private readonly onSync: (snapshot: SharedRouterStateSnapshot) => void;

    private readonly clientKind: "standalone-allocation" | undefined;

    private readonly disconnected = new AbortController();

    private socket: Socket | null = null;

    private isClosed = false;

    private latestSnapshot: SharedRouterStateSnapshot | null = null;

    private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

    readonly socketPath: string;
    readonly generationId: string;

    constructor(options: {
        socketPath: string;
        generationId: string;
        onSync: (snapshot: SharedRouterStateSnapshot) => void;
        clientKind?: "standalone-allocation";
    }) {
        this.socketPath = options.socketPath;
        this.generationId = options.generationId;
        this.onSync = options.onSync;
        this.clientKind = options.clientKind;
    }

    get disconnectSignal(): AbortSignal {
        return this.disconnected.signal;
    }

    get currentSnapshot(): SharedRouterStateSnapshot | null {
        return this.latestSnapshot;
    }

    async connectAndSync(): Promise<SharedRouterStateSnapshot> {
        if (this.socket && !this.socket.destroyed && this.latestSnapshot) {
            return this.latestSnapshot;
        }
        const socket = connectUnixSocket(this.socketPath);
        let buffer = "";
        let isNegotiated = false;
        let pendingSync: SharedRouterStateSnapshot | null = null;
        await new Promise<void>((resolve, reject) => {
            socket.once("connect", () => {
                socket.off("error", reject);
                resolve();
            });
            socket.once("error", reject);
        });
        // The socket keeps the worker alive only while a call awaits its reply
        // (see `call`), so an idle connection never holds a worker open.
        socket.unref();
        socket.on("error", () => undefined);
        this.socket = socket;
        socket.on("data", (chunk: Buffer) => {
            buffer += chunk.toString("utf8");
            while (true) {
                const newlineIndex = buffer.indexOf("\n");
                if (newlineIndex === -1) break;
                const line = buffer.slice(0, newlineIndex).trim();
                buffer = buffer.slice(newlineIndex + 1);
                if (!line) continue;
                let parsed: unknown;
                try {
                    parsed = JSON.parse(line);
                } catch {
                    continue;
                }
                if (!isRecord(parsed)) continue;
                if (parsed.type === "rpc_result" && typeof parsed.id === "string") {
                    const waiter = this.pending.get(parsed.id);
                    if (!waiter) continue;
                    this.pending.delete(parsed.id);
                    if (parsed.ok === true) {
                        waiter.resolve(parsed.result);
                    } else {
                        waiter.reject(new Error(typeof parsed.error === "string" ? parsed.error : "Shared state RPC failed"));
                    }
                } else if (parsed.type === "sync" && isRecord(parsed.snapshot)) {
                    const snapshot = parsed.snapshot as unknown as SharedRouterStateSnapshot;
                    if (isNegotiated) {
                        this.latestSnapshot = snapshot;
                        this.onSync(snapshot);
                    } else {
                        // Do not publish state from an unqualified ingress, including a
                        // broadcast arriving before its hello response has been checked.
                        pendingSync = snapshot;
                    }
                }
            }
        });
        socket.once("close", () => {
            this.disconnected.abort(new Error("Router shared-state connection closed"));
            for (const [, waiter] of this.pending) {
                waiter.reject(new Error("Shared state IPC socket closed"));
            }
            this.pending.clear();
            this.socket = null;
        });

        try {
            const reply = await this.call("hello", {
                generationId: this.generationId,
                ...(this.clientKind && { clientKind: this.clientKind }),
                minimumContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION,
                requiredCapabilities: [...SHARED_ROUTER_STATE_RPC_ACTIONS]
            });
            if (
                !isRecord(reply) ||
                typeof reply.sharedStateContractVersion !== "number" ||
                !Number.isSafeInteger(reply.sharedStateContractVersion) ||
                reply.sharedStateContractVersion < SHARED_ROUTER_STATE_CONTRACT_VERSION
            ) {
                throw new Error(
                    `Incompatible Router shared-state contract: worker requires ${SHARED_ROUTER_STATE_CONTRACT_VERSION}, ingress provides ${isRecord(reply) ? String(reply.sharedStateContractVersion ?? "legacy (unversioned)") : "invalid response"}. Restart the ingress with a compatible Runtime.`
                );
            }
            const advertisedCapabilities = Array.isArray(reply.sharedStateCapabilities) ? new Set(reply.sharedStateCapabilities) : null;
            const missingCapabilities = SHARED_ROUTER_STATE_RPC_ACTIONS.filter((action) => !advertisedCapabilities?.has(action));
            if (missingCapabilities.length > 0) {
                throw new Error(
                    `Incompatible Router shared-state capabilities: ingress lacks ${missingCapabilities.join(", ")}. Restart the ingress with a compatible Runtime.`
                );
            }
            const initial = reply as unknown as SharedRouterStateSnapshot;
            // A compatible server may broadcast a newer revision in the same
            // read as hello. Apply only the newest known state after negotiation.
            const buffered = pendingSync as SharedRouterStateSnapshot | null;
            const snapshot = buffered && buffered.version > initial.version ? buffered : initial;
            isNegotiated = true;
            this.latestSnapshot = snapshot;
            this.onSync(snapshot);
            return snapshot;
        } catch (error) {
            this.close();
            throw error;
        }
    }

    async call(action: SharedRouterStateAction, payload: Record<string, unknown>): Promise<unknown> {
        if (this.isClosed || !this.socket || this.socket.destroyed) {
            throw new Error("Shared state client is not connected");
        }
        const id = randomUUID();
        const request: RpcRequestMessage = {
            type: "rpc",
            id,
            action,
            payload
        };
        const socket = this.socket;
        socket.ref();
        try {
            return await new Promise<unknown>((resolve, reject) => {
                const timer = setTimeout(() => {
                    if (this.pending.delete(id)) {
                        reject(new Error(`Shared state RPC "${action}" timed out`));
                    }
                }, 10_000);
                timer.unref();
                this.pending.set(id, {
                    resolve: (value) => {
                        clearTimeout(timer);
                        resolve(value);
                    },
                    reject: (error) => {
                        clearTimeout(timer);
                        reject(error);
                    }
                });
                socket.write(`${JSON.stringify(request)}\n`);
            });
        } finally {
            if (this.pending.size === 0) socket.unref();
        }
    }

    notify(action: SharedRouterStateAction, payload: Record<string, unknown>): void {
        if (this.isClosed || !this.socket || this.socket.destroyed) return;
        void this.call(action, payload).catch(() => undefined);
    }

    close(): void {
        this.isClosed = true;
        for (const [, waiter] of this.pending) {
            waiter.reject(new Error("Shared state client closed"));
        }
        this.pending.clear();
        if (this.socket && !this.socket.destroyed) {
            this.socket.destroy();
        }
        this.socket = null;
    }
}
