import { randomUUID } from "node:crypto";
import { closeSync } from "node:fs";
import { connect as connectUnixSocket, createServer, type Socket } from "node:net";
import { isDeepStrictEqual } from "node:util";

import {
    type AgentOccupancy,
    agentOccupancySchema,
    isCodexNativeThreadId,
    isManagedTurnDenial,
    isRecord,
    type ManagedTurnDenial,
    type ManagedTurnReservation,
    ManagedTurnReservations,
    ObservedTurns,
    observedTurnsSchema,
    retainedObservedTurnsSchema
} from "@simulatorlife/autodev-core";
import {
    AGENT_ACTIVITY_TTL_MS,
    createAgentActivityTracker,
    followedNativeTurnsSchema,
    type NativeCodexActivityProjection,
    nativeCodexActivityProjectionSchema,
    nativeCodexEvidenceListSchema
} from "@simulatorlife/autodev-runtime/agents";
import { isOpencliProvider, queryOpencliRoleTurn } from "@simulatorlife/autodev-runtime/providers/opencli-role";
import { type ConcurrencyDenialRecord, SUBAGENT_SLOT_KIND } from "@simulatorlife/autodev-runtime/router/concurrency";
import {
    type CooldownSyncDelta,
    type CooldownSyncSnapshot,
    emptyCooldownSyncSnapshot,
    ProviderCooldowns
} from "@simulatorlife/autodev-runtime/router/cooldown";
import { effectiveStateFile, RouterPersistence } from "@simulatorlife/autodev-runtime/router/persistence";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { z } from "zod";

import { operatorCodexHome } from "../shared/codex-login.ts";
import { authorizeManagedTurnReceipt, openManagedTurnReceipt } from "../shared/managed-turn-receipt.ts";
import { nativeCodexHookObservationSchema } from "../shared/native-session-observation.ts";
import {
    SHARED_ROUTER_STATE_CONTRACT_VERSION,
    SHARED_ROUTER_STATE_RPC_ACTIONS,
    type SharedRouterStateAction
} from "../shared/router-ingress-client.ts";
import type { TurnInspection, TurnRecoveryRequest, turnSettledSchema } from "../shared/turn-recovery-contract.ts";
import { listenOnOwnedIpcEndpoint } from "../shared/unix-socket-ownership.ts";
import type { ReconciledAcpExecutorQuery } from "../xacpx/coordinator-journal.ts";
import {
    type CooldownRevisionObservation,
    createCooldownDeltaRequest,
    isCooldownRevisionObservation,
    isCooldownSyncSnapshot,
    mergeObservedCooldownDelta,
    overlayCooldownUpserts
} from "./cooldown/shared-delta.ts";
import type { IngressAdmission } from "./ingress-maintenance.ts";
import type { ManagedTransportReadiness } from "./managed-transport-readiness.ts";
import { createNativeCodexHeartbeat, observeNativeCodexRoot } from "./native-codex-observation.ts";
import { createQuotaPeriodicRead, type QuotaReader } from "./quota-periodic-read.ts";
import { QuotaPoll } from "./quota-poll.ts";
import { type DiscoveredProviderModel, loadRoutingConfig, NO_EXCLUDED_CANDIDATES, type RoutingConfig, RoutingPolicy } from "./routing.ts";
import { SpecializedTurnRecovery, specializedTurnRecoveryDirectory } from "./specialized-turn-recovery.ts";

const SUPPORTED_RPC_ACTION_SET: ReadonlySet<string> = new Set(SHARED_ROUTER_STATE_RPC_ACTIONS);
const STANDALONE_ALLOWED_ACTIONS: ReadonlySet<string> = new Set([
    "reserve_specialized_turn",
    "authorize_specialized_turn",
    "report_managed_turn_lifecycle",
    "release_managed_turn"
]);
const GENERATION_ADMISSION_ACTIONS: ReadonlySet<string> = new Set([
    "reserve_managed_turn",
    "try_acquire_subagent_slot",
    "bind_managed_executor",
    "register_managed_executor"
]);
const NO_AGENT_OCCUPANCY: AgentOccupancy = { running: [], unsettled: {}, isComplete: false };
// A standalone launcher only reserves capacity: it is not shown whose agents hold it.
const STANDALONE_SNAPSHOT_REDACTIONS = { nativeCodexActivity: [], agentOccupancy: NO_AGENT_OCCUPANCY };
type ManagedTurnTransport = "acp" | "opencli";
const MANAGED_TURN_TRANSPORTS: ReadonlySet<unknown> = new Set<ManagedTurnTransport | undefined>([undefined, "opencli", "acp"]);

function isManagedTurnTransport(value: unknown): value is ManagedTurnTransport | undefined {
    return MANAGED_TURN_TRANSPORTS.has(value);
}

interface ClientRegistration {
    generationId: string | null;
    isStandalone?: boolean;
}

function isBoundedRpcString(value: unknown, maxLength = 512): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function isOptionalReasoningEffort(value: unknown): value is string | null | undefined {
    return value === undefined || value === null || (isBoundedRpcString(value, 64) && value.trim() === value);
}

function isPositiveSafeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validateHelloCapabilities(required: unknown, requiredCapabilities: unknown): void {
    if (
        required !== undefined &&
        (typeof required !== "number" || !Number.isSafeInteger(required) || required < 1 || required > SHARED_ROUTER_STATE_CONTRACT_VERSION)
    ) {
        throw new Error(
            `Incompatible Router shared-state contract: worker requires ${String(required)}, ingress provides ${SHARED_ROUTER_STATE_CONTRACT_VERSION}. Restart the ingress with a compatible Runtime.`
        );
    }
    if (!Array.isArray(requiredCapabilities) || !requiredCapabilities.every((item): item is string => typeof item === "string")) {
        throw new Error("Versioned shared-state capabilities are required.");
    }
    const capabilities = new Set(requiredCapabilities);
    if (requiredCapabilities.some((capability) => !SUPPORTED_RPC_ACTION_SET.has(capability))) {
        throw new Error("Incompatible Router shared-state capabilities. Restart the ingress with a compatible Runtime.");
    }
    const missing = SHARED_ROUTER_STATE_RPC_ACTIONS.filter((capability) => !capabilities.has(capability));
    if (missing.length > 0) {
        throw new Error(
            `Incompatible Router shared-state capabilities: worker lacks ${missing.join(", ")}. Restart the worker with a compatible Runtime.`
        );
    }
}

function resolveHelloIdentity(payload: Record<string, unknown>, client: ClientRegistration | undefined): ClientRegistration {
    const required = payload.minimumContractVersion;
    validateHelloCapabilities(required, payload.requiredCapabilities);
    const isStandalone = payload.clientKind === "standalone-allocation";
    if (isStandalone && (typeof required !== "number" || required < 5)) {
        throw new Error("Standalone allocation requires durable supervisor registration support.");
    }
    if (isStandalone && client?.generationId) {
        throw new Error("Cannot change the identity of an admitted client.");
    }
    if (!isStandalone && required !== SHARED_ROUTER_STATE_CONTRACT_VERSION) {
        throw new Error("Incompatible Router shared-state contract: managed workers require ingress-owned quota collection.");
    }
    if (!isStandalone && (!isBoundedRpcString(payload.generationId) || payload.generationId.trim() !== payload.generationId)) {
        throw new Error("A nonempty Router generation identity is required.");
    }
    const generationId = isStandalone ? `standalone:${randomUUID()}` : (payload.generationId as string);
    if (client?.generationId && generationId !== client.generationId) {
        throw new Error("Cannot change the identity of an admitted client.");
    }
    if (!isStandalone && generationId?.startsWith("standalone:")) {
        throw new Error("Reserved standalone allocation identity.");
    }
    return { generationId, isStandalone };
}

function requireGenerationOwner(payload: Record<string, unknown>, client: ClientRegistration | undefined): string {
    const owner = client?.generationId;
    if (!owner || client.isStandalone || payload.generationId !== owner) {
        throw new Error("RPC generation identity must match the negotiated Router generation.");
    }
    return owner;
}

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
    cooldownObservation: CooldownRevisionObservation;
    subagentSlotsByGeneration: Record<string, Record<string, number>>;
    activeProviderRequestsByGeneration: Record<string, Record<string, number>>;
    nativeCodexActivity: NativeCodexActivityProjection[];
    /**
    What the ingress admits new managed turns against, across every generation.
    */
    agentOccupancy: AgentOccupancy;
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

/**
The inbound side of one client connection: the unparsed remainder of the
socket stream, whether the ingress has been negotiated with, and the sync
broadcast that arrived before that negotiation finished.
*/
interface InboundSyncState {
    unparsed: string;
    isNegotiated: boolean;
    pendingSync: SharedRouterStateSnapshot | null;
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
    "liveFeed",
    "recentEvents"
] as const;

/**
The evidence of the sessions users started themselves, which a successor
ingress takes over. It holds rollout paths, so it stays in the private state
file and is never part of a worker's snapshot.
*/
const NATIVE_EVIDENCE_SECTION = "nativeEvidence";
const nativeEvidenceSchema = z.strictObject({
    savedAt: z.number().nonnegative(),
    /**
    Until when a session may run that this evidence does not name.
    */
    unseenSessionsUntil: z.number().nonnegative(),
    observedTurns: retainedObservedTurnsSchema,
    codexSessions: nativeCodexEvidenceListSchema,
    followedTurns: followedNativeTurnsSchema
});

function cloneRecord<T>(value: T): T {
    return value === undefined ? value : (structuredClone(value) as T);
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
    private readonly clients = new Map<Socket, ClientRegistration>();
    private readonly rpcHandlers: Readonly<
        Record<
            SharedRouterStateAction,
            (socket: Socket, payload: Record<string, unknown>, client: ClientRegistration | undefined) => Promise<unknown> | unknown
        >
    > = {
        hello: (socket, payload, client) => this.handleHello(socket, payload, client),
        set_concurrency_limit: (_socket, payload) => this.handleSetConcurrencyLimit(payload),
        record_concurrency_denial: (socket, payload) => this.handleRecordConcurrencyDenial(socket, payload),
        reset_concurrency_telemetry: (_socket, _payload, client) => this.handleResetConcurrencyTelemetry(client),
        reserve_managed_turn: (socket, payload, client) => this.handleReserveManagedTurn(socket, payload, client),
        withdraw_managed_turn: (_socket, payload, client) => this.handleWithdrawManagedTurn(payload, client),
        report_managed_turn_lifecycle: (_socket, payload, client) => this.handleManagedTurnLifecycle(payload, client),
        bind_managed_executor: (_socket, payload, client) => this.handleBindManagedExecutor(payload, client),
        register_managed_executor: (_socket, payload, client) => this.handleRegisterManagedExecutor(payload, client),
        has_eligible_role_capacity: async (_socket, payload, client) => {
            const readiness = await this.handleRoleEligibility(payload, client);
            return { ready: readiness.capacityAvailable };
        },
        inspect_role_eligibility: (_socket, payload, client) => this.handleRoleEligibility(payload, client),
        reserve_specialized_turn: (_socket, payload, client) => this.handleReserveSpecializedTurn(payload, client),
        authorize_specialized_turn: (_socket, payload, client) => this.handleAuthorizeSpecializedTurn(payload, client),
        release_managed_turn: (_socket, payload, client) => this.handleReleaseManagedTurn(payload, client),
        try_acquire_subagent_slot: (_socket, payload, client) => this.handleTryAcquireSubagentSlot(payload, client),
        set_generation_subagent_slots: (socket, payload, client) => this.handleSetGenerationSubagentSlots(socket, payload, client),
        release_subagent_slot: (_socket, payload, client) => this.handleReleaseSubagentSlot(payload, client),
        patch_routing_policy: (socket, payload) => this.handlePatchRoutingPolicy(socket, payload),
        apply_cooldown_delta: (socket, payload, client) => this.handleApplyCooldownDelta(socket, payload, client),
        update_active_provider_requests: (socket, payload, client) => this.handleUpdateActiveProviderRequests(socket, payload, client),
        report_observed_turns: (_socket, payload, client) => this.handleReportObservedTurns(payload, client),
        report_native_codex_event: (_socket, payload, client) => this.handleReportNativeCodexEvent(payload, client),
        report_persisted_sections: (_socket, payload) => this.handleReportPersistedSections(payload)
    };
    private readonly persistence: RouterPersistence;
    private readonly managedTransportReadiness: ManagedTransportReadiness | null;
    private version = 1;

    private persistedSections: Record<string, unknown> = {};
    private concurrency: SharedConcurrencyState = {
        storedLimit: undefined,
        revision: 1,
        denials: 0,
        denialsByReason: {},
        lastDenial: null
    };
    private readonly cooldowns = new ProviderCooldowns();
    private readonly cooldownEpoch = randomUUID();
    private readonly isActiveGeneration: (id: string) => boolean;
    private readonly isGenerationRetired: (id: string) => boolean;
    private readonly subagentSlotsBySession = new Map<string, SharedSubagentSlotRecord[]>();
    private readonly activeProviderRequestsByGeneration = new Map<string, Map<string, number>>();
    private subagentSlotSeq = 0;
    private readonly observedTurns = new ObservedTurns();
    // Native Codex turn boundaries and rollout heartbeats belong to the stable
    // ingress, not a serving worker. A successor mirrors their activity.
    private readonly nativeCodexActivity = createAgentActivityTracker();
    private readonly nativeCodexHeartbeat = createNativeCodexHeartbeat(this.nativeCodexActivity);
    private readonly managedTurns = new ManagedTurnReservations(() => this.observeNativeCapacity());
    // Observing each owner process is too slow for every host event, so the
    // verdict is refreshed with the periodic reconciliation.
    // Without a predecessor's fresh evidence, a session that was already running
    // is unseen until its host reports again or its report would have expired.
    private unseenSessionsUntil = Infinity;
    private observationStartedAt = Infinity;
    private unsettledTurnIds: ReadonlySet<string> = new Set();
    // Reservations still awaiting transport readiness, by id.
    private readonly pendingAdmissions = new Map<string, { readonly owner: string; isWithdrawn: boolean }>();
    private agentOccupancy: AgentOccupancy = NO_AGENT_OCCUPANCY;
    private readonly closedGenerationAdmissions = new Set<string>();
    private admission: IngressAdmission = "open";
    private readonly coordinatorCheckpoint: (session: string) => TurnInspection["coordinator"];
    private readonly recoveryDirectory: string;
    private readonly reconciledAt: (query: ReconciledAcpExecutorQuery) => number | null;
    private specializedRecovery: SpecializedTurnRecovery | null = null;
    private recoveryTimer: NodeJS.Timeout | undefined;
    private readonly quotaPoll = new QuotaPoll();
    private readonly quotaRead: ReturnType<typeof createQuotaPeriodicRead> | null;

    readonly socketPath: string;

    constructor(options: {
        socketPath: string;
        stateFile?: () => string;
        quotaReader?: QuotaReader;
        managedTransportReadiness?: ManagedTransportReadiness;
        isActiveGeneration?: (id: string) => boolean;
        isGenerationRetired?: (id: string) => boolean;
        /**
        When an operator last attested a coordinator's cleanup; null if never.
        */
        reconciledAt?: (query: ReconciledAcpExecutorQuery) => number | null;
        /**
        The coordinator journal a retained turn belongs to; null when unreadable.
        */
        coordinatorCheckpoint?: (session: string) => TurnInspection["coordinator"];
    }) {
        this.coordinatorCheckpoint = options.coordinatorCheckpoint ?? (() => null);
        this.reconciledAt = options.reconciledAt ?? (() => null);
        this.isActiveGeneration = options.isActiveGeneration ?? (() => false);
        this.isGenerationRetired = options.isGenerationRetired ?? (() => false);
        this.managedTransportReadiness = options.managedTransportReadiness ?? null;
        this.socketPath = options.socketPath;
        this.recoveryDirectory = specializedTurnRecoveryDirectory((options.stateFile ?? effectiveStateFile)());
        this.persistence = new RouterPersistence({
            stateFile: options.stateFile ?? (() => effectiveStateFile()),
            isMain: true,
            debounceMs: 500,
            getSnapshot: () => this.buildDiskSnapshot(),
            restoreSection: (section, value) => this.restoreDiskSection(section, value)
        });
        this.quotaRead = options.quotaReader
            ? createQuotaPeriodicRead(
                  this.quotaPoll,
                  () => {
                      this.version += 1;
                      this.persistence.schedulePersist();
                      this.broadcast();
                  },
                  options.quotaReader
              )
            : null;
        this.nativeCodexActivity.setObservedTurnsListener(() => {
            this.persistence.schedulePersist();
            this.agentOccupancy = this.observeAgentOccupancy();
            this.version += 1;
            this.broadcast();
        });
        this.cooldowns.setMutationListener(() => {
            this.version += 1;
            this.persistence.schedulePersist();
            this.broadcast();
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
        cooldowns.restoreSyncState(this.cooldowns.snapshotSyncState());
        const policy = new RoutingPolicy(config.config, config.file, {
            environment: process.env,
            runtime: {
                quotaExclusion: (candidate, now) => this.quotaPoll.exclusion(candidate, now),
                cooldown: (provider, now, model) => cooldowns.get(provider, now, model)
            }
        });
        policy.setManagedTransportReadiness(this.managedTransportReadiness);
        this.restoreDiscoveredProviderModels(policy);
        policy.restoreRuntimeState(this.persistedSections, { fromSync: true });
        return policy;
    }

    /**
    The persisted discovery cache contains provider-confirmed model IDs. Each
    confirmed model is restored with the routeability the current policy
    gives it, so a restored catalogue never claims a route the policy refuses.
    */
    private restoreDiscoveredProviderModels(policy: RoutingPolicy): void {
        const discovery = this.persistedSections.providerModelDiscovery;
        if (!isRecord(discovery) || !Array.isArray(discovery.providers)) return;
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
        out.quotaPoll = this.quotaPoll.persistenceSnapshot();
        out.concurrency = {
            denials: this.concurrency.denials,
            denialsByReason: { ...this.concurrency.denialsByReason },
            lastDenial: this.concurrency.lastDenial,
            ...(this.concurrency.storedLimit !== undefined && {
                storedLimit: this.concurrency.storedLimit
            }),
            revision: this.concurrency.revision
        };
        out.providerCooldowns = this.cooldowns.persistedEntries();
        out[NATIVE_EVIDENCE_SECTION] = this.nativeEvidence();
        return out;
    }

    private nativeEvidence(): z.infer<typeof nativeEvidenceSchema> {
        const savedAt = Date.now();
        return {
            savedAt,
            unseenSessionsUntil: this.unseenSessionsUntil,
            observedTurns: [...this.observedTurns.retained(savedAt)],
            codexSessions: this.nativeCodexActivity.nativeCodexEvidence(savedAt),
            followedTurns: this.nativeCodexHeartbeat.followed()
        };
    }

    /**
    Take over the predecessor's evidence. Unreadable evidence is not a claim
    that nothing runs: the counts stay unavailable until any session it could
    have named would have reported again or expired. Evidence that was itself
    incomplete when it was saved stays so until its own deadline.
    */
    private restoreNativeEvidence(value: unknown): void {
        const evidence = nativeEvidenceSchema.safeParse(value);
        const at = Date.now();
        if (!evidence.success || evidence.data.savedAt > at) return;
        const { savedAt, unseenSessionsUntil, observedTurns, codexSessions, followedTurns } = evidence.data;
        this.observedTurns.restore(observedTurns, at);
        this.nativeCodexActivity.restoreNativeCodexEvidence(codexSessions, at);
        this.nativeCodexHeartbeat.resume(followedTurns);
        if (at - savedAt < AGENT_ACTIVITY_TTL_MS) this.unseenSessionsUntil = Math.min(this.unseenSessionsUntil, unseenSessionsUntil);
    }

    private restoreDiskSection(section: string, value: unknown): void {
        if (section === "concurrency" && isRecord(value)) {
            this.restoreConcurrencySection(value);
            return;
        }

        if (section === "providerCooldowns" && Array.isArray(value)) {
            this.restoreProviderCooldownsSection(value);
            return;
        }

        if (section === NATIVE_EVIDENCE_SECTION) {
            this.restoreNativeEvidence(value);
            return;
        }

        if (section === "quotaPoll") {
            this.quotaPoll.restore(value);
            return;
        }
        this.persistedSections[section] = value;
    }

    /**
    The concurrency counters the disk carried. A counter the disk cannot vouch
    for is left alone rather than restored as zero.
    */
    private restoreConcurrencySection(value: Record<string, unknown>): void {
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
    }

    /**
    The durable cooldowns the disk carried. A cooldown that already expired is
    not restored: the provider is no longer in the backoff it recorded.
    */
    private restoreProviderCooldownsSection(value: readonly unknown[]): void {
        this.cooldowns.restorePersistedEntries(value);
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
        const allocationWire = `${JSON.stringify({ ...message, snapshot: { ...message.snapshot, ...STANDALONE_SNAPSHOT_REDACTIONS } })}\n`;
        for (const [socket, client] of this.clients) {
            if (socket === excludingSocket || socket.destroyed || !client.generationId) continue;
            socket.write(client.isStandalone ? allocationWire : wire);
        }
    }

    private recovery(): SpecializedTurnRecovery {
        if (!this.specializedRecovery) throw new Error("Specialized turn recovery authority is unavailable.");
        return this.specializedRecovery;
    }

    private reconcileSpecializedReservations(): void {
        this.recovery().reconcile((owner) => this.clients.values().some((client) => client.generationId === owner));
        this.publishAgentOccupancy();
    }

    private refreshUnsettledTurns(): void {
        this.unsettledTurnIds = this.recovery().unsettledIds();
        this.publishAgentOccupancy();
    }

    private observeAgentOccupancy(): AgentOccupancy {
        return this.managedTurns.occupancy((id, lifecycle) => {
            if (lifecycle === "stopped" || this.unsettledTurnIds.has(id)) return "unsettled";
            if (lifecycle === "started") return this.specializedRecovery?.startedState(id) ?? "unknown";
            return lifecycle;
        });
    }

    /**
    Tell every worker when the running agents or the unsettled turns changed.
    */
    private publishAgentOccupancy(occupancy = this.observeAgentOccupancy()): void {
        if (isDeepStrictEqual(occupancy, this.agentOccupancy)) return;
        this.agentOccupancy = occupancy;
        this.version += 1;
        this.broadcast();
    }

    private isGenerationAdmissionClosed(id: string): boolean {
        return this.admission === "closed" || this.closedGenerationAdmissions.has(id) || this.isGenerationRetired(id);
    }

    private handleRpc(socket: Socket, action: string, payload: Record<string, unknown>): Promise<unknown> | unknown {
        const client = this.clients.get(socket);
        if (action !== "hello" && !client?.generationId) throw new Error("Shared-state RPC requires a negotiated Router generation.");
        if (client?.isStandalone && !STANDALONE_ALLOWED_ACTIONS.has(action)) {
            throw new Error("Standalone allocation client cannot mutate Router state.");
        }
        // A launcher outside every worker reserves here with no generation to
        // fence, so planned maintenance closes its path at this authority.
        if (
            action === "reserve_specialized_turn" ? this.admission !== "open" : action === "authorize_specialized_turn" && this.admission === "closed"
        ) {
            throw new Error("Router admission is closed for planned maintenance; nothing was reserved. Retry shortly.");
        }
        if (client?.generationId && this.isGenerationAdmissionClosed(client.generationId) && GENERATION_ADMISSION_ACTIONS.has(action)) {
            throw new Error("Router generation admission is closed for retirement.");
        }
        const handler = Object.hasOwn(this.rpcHandlers, action) ? this.rpcHandlers[action as SharedRouterStateAction] : undefined;
        if (!handler) throw new Error("Unknown shared-state RPC action.");
        return handler(socket, payload, client);
    }

    private handleHello(socket: Socket, payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        const registration = resolveHelloIdentity(payload, client);
        this.clients.set(socket, registration);
        const snapshot = this.snapshot();
        return {
            ...snapshot,
            ...(registration.isStandalone && STANDALONE_SNAPSHOT_REDACTIONS),
            sharedStateContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION,
            sharedStateCapabilities: [...SHARED_ROUTER_STATE_RPC_ACTIONS]
        };
    }

    private async handleSetConcurrencyLimit(payload: Record<string, unknown>): Promise<unknown> {
        const expectedRevision =
            typeof payload.expectedRevision === "number" && Number.isSafeInteger(payload.expectedRevision) ? payload.expectedRevision : undefined;
        if (expectedRevision !== undefined && expectedRevision !== this.concurrency.revision) {
            return {
                ok: false,
                conflict: true,
                currentRevision: this.concurrency.revision
            };
        }
        const previousStoredLimit = this.concurrency.storedLimit;
        const previousRevision = this.concurrency.revision;
        this.concurrency.storedLimit = payload.resetToConfigFile === true ? undefined : (payload.storedLimit as number | null | undefined);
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

    private handleRecordConcurrencyDenial(socket: Socket, payload: Record<string, unknown>): unknown {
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

    private handleResetConcurrencyTelemetry(client: ClientRegistration | undefined): unknown {
        if (!client?.generationId || client.isStandalone || !this.isActiveGeneration(client.generationId)) {
            throw new Error("Explicit Router telemetry reset requires the current negotiated active generation.");
        }
        this.subagentSlotsBySession.clear();
        this.concurrency.denials = 0;
        this.concurrency.denialsByReason = {};
        this.concurrency.lastDenial = null;
        this.cooldowns.restoreSyncState(emptyCooldownSyncSnapshot());
        this.version += 1;
        this.persistence.schedulePersist();
        this.broadcast();
        return { ok: true, snapshot: this.snapshot() };
    }

    private reserveWithRollback(reservation: ManagedTurnReservation, reserveReceipt: () => string): string {
        try {
            return reserveReceipt();
        } catch (error) {
            this.managedTurns.release(reservation.id, reservation.owner);
            throw error;
        }
    }

    private handleReserveSpecializedTurn(payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        const owner = client?.generationId;
        const { role, subject, sessionId } = payload;
        if (
            !owner ||
            role === "orchestrator" ||
            !isBoundedRpcString(role) ||
            !isBoundedRpcString(subject) ||
            !isBoundedRpcString(sessionId) ||
            !client?.isStandalone
        ) {
            throw new Error("Invalid specialized allocation request.");
        }
        this.reconcileSpecializedReservations();
        // Resolve through the canonical policy using the authority's current
        // assignments, quota evidence, and request-outcome cooldowns. No
        // worker snapshot or client-selected model can race the reservation.
        const policy = this.admissionPolicy();
        if (policy.scopeForRole(role) === null) throw new Error("Unknown specialized allocation role.");
        const candidate = policy.selectSessionCandidate(role, {
            pinned: null,
            excluded: NO_EXCLUDED_CANDIDATES,
            constraints: { capability: "specialized_executor" }
        });
        const admissionBlocker = policy.roleAdmissionBlocker(role, candidate);
        if (admissionBlocker) throw new Error(`Specialized allocation denied: ${admissionBlocker.detail}.`);
        const id = randomUUID();
        const reservation: ManagedTurnReservation = {
            id,
            owner,
            provider: candidate.provider,
            model: candidate.model,
            ...(candidate.reasoningEffort !== undefined && { reasoningEffort: candidate.reasoningEffort }),
            subject,
            sessionId,
            role
        };
        const reason = this.managedTurns.acquire(reservation, policy.limitsFor(candidate.provider));
        if (reason) throw new Error(`Specialized allocation denied: ${reason}`);
        const receiptPath = this.reserveWithRollback(reservation, () => this.recovery().reserve(reservation));
        this.publishAgentOccupancy();
        return {
            id,
            receiptPath,
            provider: candidate.provider,
            model: candidate.model,
            reasoningEffort: candidate.reasoningEffort ?? null
        };
    }

    private handleAuthorizeSpecializedTurn(payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        const owner = client?.generationId;
        const { id, pid } = payload;
        if (!owner || typeof id !== "string" || !client?.isStandalone || !isPositiveSafeInteger(pid)) {
            throw new Error("Invalid specialized supervisor registration.");
        }
        const isAuthorized = this.recovery().authorize(id, owner, pid);
        this.publishAgentOccupancy();
        return { ok: isAuthorized };
    }

    private async handleRoleEligibility(payload: Record<string, unknown>, client: ClientRegistration | undefined) {
        this.reconcileSpecializedReservations();
        const { role, sessionId } = payload;
        if (!client?.generationId || !isBoundedRpcString(role, 80) || !isBoundedRpcString(sessionId)) {
            throw new Error("Invalid managed role readiness request.");
        }
        await this.admissionPolicy().refreshManagedTransportReadiness();
        return this.admissionPolicy().inspectLocalRoleEligibility(role, sessionId, this.managedTurns);
    }

    private async handleReserveManagedTurn(
        socket: Socket,
        payload: Record<string, unknown>,
        client: ClientRegistration | undefined
    ): Promise<unknown> {
        const owner = client?.generationId;
        const { id, role, provider, model, reasoningEffort, subject, sessionId, pid, transport } = payload;
        const isOpencliTransport = transport === "opencli";
        if (
            !owner ||
            !isManagedTurnTransport(transport) ||
            !isPositiveSafeInteger(pid) ||
            !isBoundedRpcString(id) ||
            !isBoundedRpcString(role) ||
            !isBoundedRpcString(provider) ||
            !isBoundedRpcString(model) ||
            !isOptionalReasoningEffort(reasoningEffort) ||
            !isBoundedRpcString(subject) ||
            !isBoundedRpcString(sessionId) ||
            (transport !== undefined && isOpencliTransport !== isOpencliProvider(provider))
        ) {
            throw new Error("Invalid managed turn reservation.");
        }
        const candidate = { provider, model, ...(reasoningEffort !== undefined && { reasoningEffort }) };
        const initialPolicy = this.admissionPolicy();
        if (initialPolicy.allocationBlocker(candidate)?.reason === "reasoning_effort_unsupported") {
            return { reason: "reasoning_effort_unsupported" };
        }
        const pending = { owner, isWithdrawn: false };
        this.pendingAdmissions.set(id, pending);
        try {
            await initialPolicy.refreshManagedTransportReadiness(provider);
        } finally {
            this.pendingAdmissions.delete(id);
        }
        if (pending.isWithdrawn) throw new Error("Managed turn admission was withdrawn by its worker.");
        if (socket.destroyed || this.clients.get(socket) !== client) throw new Error("Managed turn owner disconnected during readiness check.");
        if (this.isGenerationAdmissionClosed(owner)) throw new Error("Router generation admission is closed for retirement.");
        this.reconcileSpecializedReservations();
        // Reload the authoritative quota, cooldown and reservations after the
        // asynchronous observation. Selection and capacity insertion stay atomic.
        // The same policy the specialized allocation admits with, asked the
        // same positive question: would this policy select this candidate at
        // all? A second set of key formats kept beside the policy cannot see
        // a decision the policy made, so it grants a turn the policy would
        // refuse.
        const policy = this.admissionPolicy();
        const admissionBlocker = policy.roleAdmissionBlocker(role, candidate);
        if (admissionBlocker) return { reason: admissionBlocker.reason };
        const blocker = policy.allocationBlocker(candidate, Date.now(), true);
        if (blocker) return { reason: blocker.reason === "cooling_down" ? "candidate_unavailable" : blocker.reason };
        const reservation: ManagedTurnReservation = {
            id,
            owner,
            provider,
            model,
            ...(reasoningEffort !== undefined && { reasoningEffort }),
            subject,
            sessionId,
            role
        };
        const reason = this.managedTurns.acquire(reservation, policy.limitsFor(candidate.provider), () =>
            this.cooldowns.captureAdmittedSettlement(provider, model)
        );
        if (reason) return { reason };
        const receiptPath = this.reserveWithRollback(reservation, () => this.recovery().reserveManaged(reservation, pid, transport));
        this.publishAgentOccupancy();
        return { reason: null, receiptPath };
    }

    private handleWithdrawManagedTurn(payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        const owner = client?.generationId;
        const { id } = payload;
        if (!owner || typeof id !== "string") throw new Error("Invalid managed turn withdrawal.");
        const pending = this.pendingAdmissions.get(id);
        if (pending?.owner === owner) {
            pending.isWithdrawn = true;
            return { ok: true };
        }
        const ok = this.recovery().withdraw(id, owner);
        if (ok) this.publishAgentOccupancy();
        return { ok };
    }

    private handleManagedTurnLifecycle(payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        const owner = client?.generationId;
        const { id, state } = payload;
        if (!owner || typeof id !== "string" || (state !== "started" && state !== "stopped"))
            throw new Error("Invalid managed lifecycle observation.");
        const ok = (state === "stopped" || this.recovery().acceptsStartedEvidence(id, owner)) && this.managedTurns.reportLifecycle(id, owner, state);
        if (ok) this.publishAgentOccupancy();
        return { ok };
    }

    private handleBindManagedExecutor(payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        const owner = client?.generationId;
        const { id, existingId } = payload;
        if (typeof id !== "string" || !owner || client?.isStandalone || (existingId !== undefined && typeof existingId !== "string")) {
            throw new Error("Invalid managed executor binding request.");
        }
        return this.recovery().bindExecutor(id, owner, existingId);
    }

    private handleRegisterManagedExecutor(payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        const owner = client?.generationId;
        const { id, pid } = payload;
        if (typeof id !== "string" || !owner || client?.isStandalone || !isPositiveSafeInteger(pid)) {
            throw new Error("Invalid managed executor registration request.");
        }
        return { ok: this.recovery().registerExecutor(id, owner, pid) };
    }

    private handleReleaseManagedTurn(payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        const owner = client?.generationId;
        if (!owner || typeof payload.id !== "string" || (payload.isSuccessful !== undefined && typeof payload.isSuccessful !== "boolean")) {
            throw new Error("Invalid managed turn release.");
        }
        const isSuccessful = payload.isSuccessful === true && !client?.isStandalone && this.isActiveGeneration(owner);
        const isReleased = this.recovery().release(payload.id, owner, isSuccessful);
        this.publishAgentOccupancy();
        return { ok: isReleased };
    }

    private handleTryAcquireSubagentSlot(payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        const generationId = requireGenerationOwner(payload, client);
        if (this.isGenerationAdmissionClosed(generationId)) throw new Error("Router generation admission is closed for retirement.");
        const sessionKey = String(payload.sessionKey ?? "");
        const perSessionLimit =
            typeof payload.perSessionLimit === "number" && Number.isFinite(payload.perSessionLimit) ? payload.perSessionLimit : null;
        if (perSessionLimit !== null && this.totalSubagentSlotsForSession(sessionKey) >= perSessionLimit) {
            return {
                ok: false,
                reason: "max_concurrent_threads_per_session"
            };
        }
        this.subagentSlotSeq += 1;
        const slotId = `${SUBAGENT_SLOT_KIND}:${sessionKey}:${generationId}:${this.subagentSlotSeq}`;
        const list = this.subagentSlotsBySession.get(sessionKey) ?? [];
        list.push({ slotId, generationId, sessionKey, acquiredAt: Date.now() });
        this.subagentSlotsBySession.set(sessionKey, list);
        this.version += 1;
        this.broadcast();
        return { ok: true, slotId, snapshot: this.snapshot() };
    }

    private handleSetGenerationSubagentSlots(socket: Socket, payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        const generationId = requireGenerationOwner(payload, client);
        const slotsBySession = isRecord(payload.slotsBySession) ? payload.slotsBySession : {};
        for (const [sessionKey, existing] of this.subagentSlotsBySession) {
            const retained = existing.filter((slot) => slot.generationId !== generationId);
            if (retained.length === 0) this.subagentSlotsBySession.delete(sessionKey);
            else this.subagentSlotsBySession.set(sessionKey, retained);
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

    private handleReleaseSubagentSlot(payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        const generationId = requireGenerationOwner(payload, client);
        const sessionKey = String(payload.sessionKey ?? "");
        const slotId = typeof payload.slotId === "string" ? payload.slotId : undefined;
        const list = this.subagentSlotsBySession.get(sessionKey);
        if (!list || list.length === 0) return { ok: true };
        const index = slotId
            ? list.findIndex((item) => item.slotId === slotId && item.generationId === generationId)
            : list.findLastIndex((item) => item.generationId === generationId);
        if (index < 0) return { ok: true };
        list.splice(index, 1);
        if (list.length === 0) this.subagentSlotsBySession.delete(sessionKey);
        this.version += 1;
        this.broadcast();
        return { ok: true };
    }

    private async handlePatchRoutingPolicy(socket: Socket, payload: Record<string, unknown>): Promise<unknown> {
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

    private handleApplyCooldownDelta(socket: Socket, payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        const owner = client?.generationId;
        if (!owner || client?.isStandalone || socket.destroyed || this.clients.get(socket) !== client) {
            throw new Error("Cooldown mutation requires a negotiated Router generation.");
        }
        const state = this.cooldowns.snapshotSyncState();
        const merged = mergeObservedCooldownDelta(state, this.cooldownObservation(), payload, this.isActiveGeneration(owner));
        this.cooldowns.restoreSyncState(merged.snapshot, merged.observedFailureScopes);
        this.version += 1;
        this.persistence.schedulePersist();
        // The sender must converge too, even when an optimistic removal was refused.
        this.broadcast();
        return { ok: true, version: this.version };
    }

    private cooldownObservation(): CooldownRevisionObservation {
        return { epoch: this.cooldownEpoch, revisions: this.cooldowns.snapshotScopeRevisions() };
    }

    private handleUpdateActiveProviderRequests(socket: Socket, payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        const generationId = requireGenerationOwner(payload, client);
        const counts = isRecord(payload.counts) ? payload.counts : {};
        const nextMap = new Map<string, number>();
        for (const [provider, count] of Object.entries(counts)) {
            if (typeof count === "number" && Number.isFinite(count) && count > 0) {
                nextMap.set(provider, count);
            }
        }
        if (nextMap.size === 0) this.activeProviderRequestsByGeneration.delete(generationId);
        else this.activeProviderRequestsByGeneration.set(generationId, nextMap);
        this.version += 1;
        this.broadcast(socket);
        return { ok: true };
    }

    /**
    A user's own session outlives the worker that observed it, so its report is
    kept until a newer one replaces it or it expires, not until that worker exits.
    */
    private handleReportObservedTurns(payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        if (!client?.generationId || client.isStandalone) throw new Error("Invalid observed turn report.");
        const turns = observedTurnsSchema.parse(payload.turns);
        // Exact native Codex activity has no worker-snapshot mutation path.
        if (turns.some((turn) => turn.provider === "codex" && isCodexNativeThreadId(turn.subject))) {
            throw new Error("Exact native Codex observations require a lifecycle receipt.");
        }
        this.observedTurns.report(turns);
        this.persistence.schedulePersist();
        this.publishAgentOccupancy();
        return { ok: true };
    }

    private handleReportNativeCodexEvent(payload: Record<string, unknown>, client: ClientRegistration | undefined): unknown {
        if (!this.closeSocket || !client?.generationId || client.isStandalone || this.isGenerationRetired(client.generationId)) {
            throw new Error("Invalid native Codex lifecycle receipt.");
        }
        return observeNativeCodexRoot(nativeCodexHookObservationSchema.parse(payload.receipt), operatorCodexHome(), {
            tracker: this.nativeCodexActivity,
            heartbeat: this.nativeCodexHeartbeat
        });
    }

    private observeNativeCapacity() {
        const at = Date.now();
        const exact = this.nativeCodexActivity.listObservedTurns(at);
        const exactActive = exact.filter((turn) => turn.isActive);
        const generic = this.observedTurns
            .retained(at)
            .map(({ turn }) => turn)
            .filter((turn) => turn.expiresAt > at);
        const active = [...exactActive, ...generic.filter((turn) => turn.isActive)];
        // A predecessor's inactive record alone cannot rule out a start
        // during the unseen handover. Only current fresh stop evidence
        // qualifies the group's own absence during the incomplete horizon.
        const knownInactive = [...exact, ...generic].filter(
            (turn) => !turn.isActive && turn.observedAt >= this.observationStartedAt && turn.observedAt <= at
        );
        return {
            active,
            knownInactive,
            isComplete: at >= this.unseenSessionsUntil
        };
    }

    private async handleReportPersistedSections(payload: Record<string, unknown>): Promise<unknown> {
        if (isRecord(payload.sections)) {
            if (Object.hasOwn(payload.sections, "quotaPoll")) throw new Error("Quota evidence is owned by the Router ingress.");
            for (const key of PASS_THROUGH_PERSISTED_KEYS) {
                if (!Object.hasOwn(payload.sections, key)) continue;
                this.persistedSections[key] = cloneRecord(payload.sections[key]);
            }
        }
        if (payload.persistNow === true) {
            const persisted = await this.persistence.persistNow();
            return { ok: persisted };
        }
        this.persistence.schedulePersist();
        return { ok: true };
    }

    snapshot(): SharedRouterStateSnapshot {
        const subagentSlotsByGeneration: Record<string, Record<string, number>> = {};
        for (const [sessionKey, slots] of this.subagentSlotsBySession) {
            for (const slot of slots) {
                const perGeneration = (subagentSlotsByGeneration[slot.generationId] ??= {});
                perGeneration[sessionKey] = (perGeneration[sessionKey] ?? 0) + 1;
            }
        }
        const activeProviderRequestsByGeneration: Record<string, Record<string, number>> = {};
        for (const [generationId, counts] of this.activeProviderRequestsByGeneration) {
            activeProviderRequestsByGeneration[generationId] = Object.fromEntries(counts);
        }

        return {
            version: this.version,
            persistedSections: cloneRecord({ ...this.persistedSections, quotaPoll: this.quotaPoll.persistenceSnapshot() }),
            concurrency: {
                storedLimit: this.concurrency.storedLimit,
                revision: this.concurrency.revision,
                denials: this.concurrency.denials,
                denialsByReason: { ...this.concurrency.denialsByReason },
                lastDenial: cloneRecord(this.concurrency.lastDenial)
            },
            cooldowns: this.cooldowns.snapshotSyncState(),
            cooldownObservation: this.cooldownObservation(),
            subagentSlotsByGeneration,
            activeProviderRequestsByGeneration,
            nativeCodexActivity: this.nativeCodexActivity.nativeCodexActivityProjection(),
            agentOccupancy: this.agentOccupancy
        };
    }

    /**
    Close this generation's allocation path only after the worker has fenced
    its request admission. Durable unsettled reservations are retained by the
    canonical recovery owner; absence of an observed worker activity message
    cannot release them. The check and insertion have no await boundary.
    */
    canCloseGenerationAdmission(generationId: string): boolean {
        return (
            this.specializedRecovery !== null &&
            !this.managedTurns.hasOwner(generationId) &&
            !this.activeProviderRequestsByGeneration.has(generationId) &&
            this.subagentSlotsBySession.values().every((slots) => slots.every((slot) => slot.generationId !== generationId))
        );
    }

    tryCloseGenerationAdmission(generationId: string): boolean {
        if (!this.canCloseGenerationAdmission(generationId)) return false;
        this.closedGenerationAdmissions.add(generationId);
        return true;
    }

    reopenGenerationAdmission(generationId: string): void {
        this.closedGenerationAdmissions.delete(generationId);
    }

    setAdmission(admission: IngressAdmission): void {
        this.admission = admission;
    }

    /**
    Every allocation a replacement of this authority would lose, whichever
    generation or standalone launcher owns it. A reservation that only its
    durable evidence can still settle keeps holding capacity, but its
    successor inherits it, so it does not count.
    */
    outstandingAllocations(): { readonly managedTurns: number; readonly providerRequests: number; readonly subagentSlots: number } | null {
        if (this.specializedRecovery === null) return null;
        this.reconcileSpecializedReservations();
        const counts = this.activeProviderRequestsByGeneration.values().flatMap((byProvider) => byProvider.values());
        return {
            managedTurns: this.managedTurns.size - this.recovery().unsettledIds().size,
            providerRequests: counts.reduce((total, count) => total + count, 0),
            subagentSlots: this.subagentSlotsBySession.values().reduce((total, slots) => total + slots.length, 0)
        };
    }

    /**
    An operator's exact recovery of one retained turn. Only the authenticated
    control socket reaches it: no worker or launcher RPC does.
    */
    recoverTurn(request: TurnRecoveryRequest): TurnInspection | z.infer<typeof turnSettledSchema> {
        if (request.action === "settle") {
            const { action: _action, ...settlement } = request;
            this.recovery().settleTurn(settlement);
            this.refreshUnsettledTurns();
            return { reservationId: request.reservationId, settled: true };
        }
        const inspection = this.recovery().inspectTurn(request.reservationId);
        if (!inspection) throw new Error("No such retained turn reservation.");
        return inspection;
    }

    persistNow(): Promise<boolean> {
        return this.persistence.persistNow();
    }

    /**
  Purge ephemeral slots and request counters, not durable managed-turn
  reservations. A retired generation is not proof of execution settlement.
  */
    purgeGeneration(generationId: string): void {
        // The verified fence needs only bridge the cutover. The ingress's
        // canonical retired-generation state continues to reject delayed
        // allocation RPCs after the worker has been reaped.
        this.closedGenerationAdmissions.delete(generationId);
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
                    void (async () => {
                        try {
                            const result = await this.handleRpc(
                                socket,
                                String(message.action ?? ""),
                                isRecord(message.payload) ? message.payload : {}
                            );
                            if (socket.destroyed) return;
                            const response: RpcResponseMessage = {
                                type: "rpc_result",
                                id: message.id,
                                ok: true,
                                result
                            };
                            socket.write(`${JSON.stringify(response)}\n`);
                        } catch (error) {
                            if (socket.destroyed) return;
                            const response: RpcResponseMessage = {
                                type: "rpc_result",
                                id: message.id,
                                ok: false,
                                error: errorMessage(error)
                            };
                            socket.write(`${JSON.stringify(response)}\n`);
                        }
                    })();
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
        this.closeSocket = await listenOnOwnedIpcEndpoint(server, this.socketPath);
        try {
            this.specializedRecovery ??= new SpecializedTurnRecovery(
                this.recoveryDirectory,
                this.managedTurns,
                undefined,
                this.reconciledAt,
                this.coordinatorCheckpoint
            );
            this.reconcileSpecializedReservations();
            this.observationStartedAt = Date.now();
            this.unseenSessionsUntil = this.observationStartedAt + AGENT_ACTIVITY_TTL_MS;
            this.persistence.load();
            this.refreshUnsettledTurns();
            this.recoveryTimer = setInterval(() => {
                // Reclaim settled orphan turns even when no new allocation arrives.
                try {
                    this.reconcileSpecializedReservations();
                    this.refreshUnsettledTurns();
                    void this.specializedRecovery?.reconcileOpencli(queryOpencliRoleTurn).catch(() => undefined);
                } catch {
                    // Unreadable evidence retains capacity; activity is not a current observation.
                    this.publishAgentOccupancy({ running: [], unsettled: {}, isComplete: false });
                }
            }, 5000);
            this.recoveryTimer.unref();
            this.quotaRead?.start();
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
        this.quotaRead?.stop();
        const quotaSettlement = await Promise.allSettled([this.quotaRead?.settled()]);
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
            this.nativeCodexHeartbeat.close();
            this.nativeCodexActivity.reset();
            this.specializedRecovery?.close();
            this.specializedRecovery = null;
        }
        for (const result of quotaSettlement) {
            if (result.status === "rejected") throw result.reason;
        }
    }
}

/**
What first ended a worker's connection to the shared-state authority. Bounded
so it can be logged: it never carries a peer's error text or a payload.
*/
export type SharedStateFailureReason =
    | "not_connected"
    | "refused"
    | "unconfirmed_acknowledgement"
    | "epoch_mismatch"
    | "invalid_snapshot"
    | "disconnected"
    | "timed_out"
    | "closed_locally";

export interface SharedStateFailure {
    readonly reason: SharedStateFailureReason;
    /**
    The newest state version this worker had observed, or null before any.
    */
    readonly observedVersion: number | null;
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

    private firstFailure: SharedStateFailure | null = null;

    private latestSnapshot: SharedRouterStateSnapshot | null = null;

    private readonly pending = new Map<
        string,
        {
            resolve: (value: unknown) => void;
            reject: (error: Error) => void;
            optimisticCooldowns?: CooldownSyncDelta;
        }
    >();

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

    private recordFailure(reason: SharedStateFailureReason): void {
        this.firstFailure ??= { reason, observedVersion: this.latestSnapshot?.version ?? null };
    }

    private publishLatestSnapshot(): void {
        if (!this.latestSnapshot || this.isClosed) return;
        let cooldowns = this.latestSnapshot.cooldowns;
        for (const { optimisticCooldowns } of this.pending.values()) {
            if (optimisticCooldowns) cooldowns = overlayCooldownUpserts(cooldowns, optimisticCooldowns);
        }
        this.onSync({ ...this.latestSnapshot, cooldowns });
    }

    private settleRpcReply(id: string, parsed: Record<string, unknown>): void {
        const waiter = this.pending.get(id);
        if (!waiter) return;
        this.pending.delete(id);
        if (parsed.ok !== true) {
            waiter.reject(new Error(typeof parsed.error === "string" ? parsed.error : "Shared state RPC failed"));
            // Uncertain failure publication cannot be retried or overwritten by
            // a weaker snapshot while this worker keeps accepting new turns.
            if (waiter.optimisticCooldowns) this.close("refused");
            return;
        }
        if (
            waiter.optimisticCooldowns &&
            (!isRecord(parsed.result) ||
                parsed.result.ok !== true ||
                !isPositiveSafeInteger(parsed.result.version) ||
                (this.latestSnapshot?.version ?? 0) < parsed.result.version)
        ) {
            waiter.reject(new Error("Cooldown mutation was not acknowledged by an authoritative snapshot."));
            this.close("unconfirmed_acknowledgement");
            return;
        }
        waiter.resolve(parsed.result);
        if (waiter.optimisticCooldowns) this.publishLatestSnapshot();
    }

    /**
    One inbound line from the ingress: an RPC reply settles the call that
    waits for it, and a sync broadcast is published only once the ingress has
    been negotiated. The returned value is the sync still waiting to be
    published.
    */
    private applyIncomingMessage(
        line: string,
        isNegotiated: boolean,
        pendingSync: SharedRouterStateSnapshot | null
    ): SharedRouterStateSnapshot | null {
        if (this.isClosed) return pendingSync;
        let parsed: unknown;
        try {
            parsed = JSON.parse(line);
        } catch {
            return pendingSync;
        }
        if (!isRecord(parsed)) return pendingSync;
        if (parsed.type === "rpc_result" && typeof parsed.id === "string") {
            this.settleRpcReply(parsed.id, parsed);
            return pendingSync;
        }
        if (parsed.type === "sync" && isRecord(parsed.snapshot)) {
            const snapshot = parsed.snapshot as unknown as SharedRouterStateSnapshot;
            if (isNegotiated) {
                if (!isCooldownSyncSnapshot(snapshot.cooldowns)) {
                    this.close("invalid_snapshot");
                    return pendingSync;
                }
                if (
                    !isCooldownRevisionObservation(snapshot.cooldownObservation) ||
                    !nativeCodexActivityProjectionSchema.safeParse(snapshot.nativeCodexActivity).success ||
                    !agentOccupancySchema.safeParse(snapshot.agentOccupancy).success ||
                    snapshot.cooldownObservation.epoch !== this.latestSnapshot?.cooldownObservation.epoch
                ) {
                    this.close("epoch_mismatch");
                    return pendingSync;
                }
                this.latestSnapshot = snapshot;
                this.publishLatestSnapshot();
                return pendingSync;
            }
            // Do not publish state from an unqualified ingress, including a
            // broadcast arriving before its hello response has been checked.
            return snapshot;
        }
        return pendingSync;
    }

    /**
    Open the Unix socket to the ingress and wait until it is connected.

    The socket keeps the worker alive only while a call awaits its reply
    (see `call`), so an idle connection never holds a worker open.
    */
    private async openSocket(): Promise<Socket> {
        const socket = connectUnixSocket(this.socketPath);
        await new Promise<void>((resolve, reject) => {
            socket.once("connect", () => {
                socket.off("error", reject);
                resolve();
            });
            socket.once("error", reject);
        });
        socket.unref();
        socket.on("error", () => undefined);
        return socket;
    }

    /**
    Read the ingress stream line by line and settle the connection when it
    closes. A sync broadcast that arrives before the hello reply has been
    checked is held on the connection state instead of published.
    */
    private attachSocketListeners(socket: Socket, inbound: InboundSyncState): void {
        socket.on("data", (chunk: Buffer) => {
            inbound.unparsed += chunk.toString("utf8");
            while (true) {
                const newlineIndex = inbound.unparsed.indexOf("\n");
                if (newlineIndex === -1) break;
                const line = inbound.unparsed.slice(0, newlineIndex).trim();
                inbound.unparsed = inbound.unparsed.slice(newlineIndex + 1);
                if (!line) continue;
                inbound.pendingSync = this.applyIncomingMessage(line, inbound.isNegotiated, inbound.pendingSync);
            }
        });
        socket.once("close", () => {
            this.recordFailure("disconnected");
            this.disconnected.abort(new Error("Router shared-state connection closed"));
            for (const [, waiter] of this.pending) {
                waiter.reject(new Error("Shared state IPC socket closed"));
            }
            this.pending.clear();
            this.socket = null;
        });
    }

    /**
    Announce this worker to the ingress and ask for the contract it requires.
    */
    private requestHello(): Promise<unknown> {
        return this.call("hello", {
            generationId: this.generationId,
            ...(this.clientKind && { clientKind: this.clientKind }),
            minimumContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION,
            requiredCapabilities: [...SHARED_ROUTER_STATE_RPC_ACTIONS]
        });
    }

    /**
    Refuse an ingress whose contract version or advertised capabilities cannot
    serve this worker.
    */
    private assertCompatibleHello(reply: unknown): void {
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
    }

    /**
    Publish the newest state this worker has seen.

    A compatible server may broadcast a newer revision in the same read as
    hello. Apply only the newest known state after negotiation.
    */
    private publishInitialSnapshot(reply: unknown, inbound: InboundSyncState): SharedRouterStateSnapshot {
        const initial = reply as unknown as SharedRouterStateSnapshot;
        const buffered = inbound.pendingSync;
        const snapshot = buffered && buffered.version > initial.version ? buffered : initial;
        if (!isCooldownSyncSnapshot(initial.cooldowns) || !isCooldownSyncSnapshot(snapshot.cooldowns)) {
            this.close("invalid_snapshot");
            throw new Error("Router shared-state handshake has an invalid cooldown snapshot.");
        }
        if (
            !isCooldownRevisionObservation(initial.cooldownObservation) ||
            !isCooldownRevisionObservation(snapshot.cooldownObservation) ||
            !nativeCodexActivityProjectionSchema.safeParse(initial.nativeCodexActivity).success ||
            !nativeCodexActivityProjectionSchema.safeParse(snapshot.nativeCodexActivity).success ||
            !agentOccupancySchema.safeParse(initial.agentOccupancy).success ||
            !agentOccupancySchema.safeParse(snapshot.agentOccupancy).success ||
            initial.cooldownObservation.epoch !== snapshot.cooldownObservation.epoch
        ) {
            throw new Error("Router shared-state handshake lacks a consistent cooldown authority observation.");
        }
        inbound.isNegotiated = true;
        this.latestSnapshot = snapshot;
        this.onSync(snapshot);
        return snapshot;
    }

    private async request(
        action: SharedRouterStateAction,
        payload: Record<string, unknown>,
        optimisticCooldowns?: CooldownSyncDelta
    ): Promise<unknown> {
        if (this.isClosed || !this.socket || this.socket.destroyed) {
            if (optimisticCooldowns) this.recordFailure("not_connected");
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
                    if (!this.pending.delete(id)) return;
                    reject(new Error(`Shared state RPC "${action}" timed out`));
                    if (optimisticCooldowns) this.close("timed_out");
                }, 10_000);
                timer.unref();
                this.pending.set(id, {
                    ...(optimisticCooldowns && { optimisticCooldowns }),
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

    /**
    Only a negotiated, still-connected authoritative owner can admit new work.
    */
    get isReady(): boolean {
        return !this.isClosed && this.socket !== null && !this.socket.destroyed && this.latestSnapshot !== null && !this.disconnected.signal.aborted;
    }

    /**
    The initiating cause; later failures of the same connection never replace it.
    */
    get failure(): SharedStateFailure | null {
        return this.firstFailure;
    }

    get disconnectSignal(): AbortSignal {
        return this.disconnected.signal;
    }

    get currentSnapshot(): SharedRouterStateSnapshot | null {
        return this.latestSnapshot;
    }

    /**
    Bring the worker onto the ingress and publish the state it starts from.

    A connected worker that already holds a snapshot keeps using it. A fresh
    connection negotiates the contract with the ingress first and only then
    publishes the newest snapshot either side has seen.
    */
    async connectAndSync(): Promise<SharedRouterStateSnapshot> {
        if (this.socket && !this.socket.destroyed && this.latestSnapshot) {
            return this.latestSnapshot;
        }
        const socket = await this.openSocket();
        this.socket = socket;
        const inbound: InboundSyncState = { unparsed: "", isNegotiated: false, pendingSync: null };
        this.attachSocketListeners(socket, inbound);

        try {
            const reply = await this.requestHello();
            this.assertCompatibleHello(reply);
            return this.publishInitialSnapshot(reply, inbound);
        } catch (error) {
            this.close();
            throw error;
        }
    }

    call(action: SharedRouterStateAction, payload: Record<string, unknown>): Promise<unknown> {
        return this.request(action, payload);
    }

    /**
    Submit one observed mutation; do not retry or let in-flight failure evidence disappear.
    */
    applyCooldownDelta(delta: CooldownSyncDelta): Promise<unknown> {
        if (!this.latestSnapshot) return Promise.reject(new Error("Cooldown mutation requires an observed Router authority."));
        return this.request("apply_cooldown_delta", createCooldownDeltaRequest(this.latestSnapshot.cooldownObservation, delta), delta);
    }

    notify(action: SharedRouterStateAction, payload: Record<string, unknown>): void {
        if (this.isClosed || !this.socket || this.socket.destroyed) return;
        void this.call(action, payload).catch(() => undefined);
    }

    close(reason: SharedStateFailureReason = "closed_locally"): void {
        this.recordFailure(reason);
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

/**
Admit one managed turn from its worker and open its settlement receipt. The
ingress can hold a reservation this worker never learns of, such as after a
lost reply, so a failed admission withdraws it instead of leaving the slot held
for the worker's lifetime.
*/
export async function admitManagedTurn(
    client: Pick<SharedRouterStateClient, "call" | "notify">,
    reservation: Omit<ManagedTurnReservation, "owner">,
    transport?: "opencli" | "acp"
): Promise<{ readonly reason: ManagedTurnDenial } | { readonly reason: null; readonly receipt: number }> {
    const { id } = reservation;
    try {
        const response = await client.call("reserve_managed_turn", { ...reservation, pid: process.pid, ...(transport && { transport }) });
        if (!isRecord(response)) throw new Error("Invalid shared managed turn admission response.");
        if (isManagedTurnDenial(response.reason)) return { reason: response.reason };
        if (response.reason !== null) throw new Error("Invalid shared managed turn admission response.");
        if (typeof response.receiptPath !== "string") throw new TypeError("Managed turn admission has no durable receipt.");
        const receipt = openManagedTurnReceipt(response.receiptPath, id);
        try {
            authorizeManagedTurnReceipt(receipt);
        } catch (error) {
            closeSync(receipt);
            throw error;
        }
        return { reason: null, receipt };
    } catch (error) {
        client.notify("withdraw_managed_turn", { id });
        throw error;
    }
}
