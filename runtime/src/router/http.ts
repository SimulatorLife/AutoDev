import { closeSync, existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
    type ControlApiLiveAgentCounts,
    type ControlApiProviderCheck,
    type ControlApiProviderCheckResponse,
    type ControlApiProviderCooldown,
    type ControlApiProviderHealth,
    type ControlApiProviderModelDiscovery,
    type EndpointHost,
    isManagedTurnDenial,
    isRecord,
    type ListenerPort,
    type ManagedTurnDenial,
    providerActiveFailure,
    resolveBoundedInteger,
    resolveDurationMs,
    resolveServiceHost,
    resolveServicePort,
    roleEligibilitySnapshotSchema,
    serviceEndpointUrl,
    SIGN_IN_REQUIRED_FAILURE_CLASS
} from "@simulatorlife/autodev-core";
import { agentActivity } from "@simulatorlife/autodev-runtime/agents";
import {
    ConcurrencyManager,
    getDefaultConcurrencyManager,
    PROCESS_FALLBACK_SESSION_KEY,
    setDefaultConcurrencyManager,
    SUBAGENT_SLOT_KIND
} from "@simulatorlife/autodev-runtime/router/concurrency";
import { COOLDOWN_CONFIG, type CooldownEntry, COOLDOWNS, PROBE_FAILURE_CLASS } from "@simulatorlife/autodev-runtime/router/cooldown";
import {
    getDefaultRouterEventRecorder,
    isRequestRefusalClass,
    recordRouterEvent,
    type RouterEvent,
    RouterEventRecorder,
    setDefaultRouterEventRecorder,
    type WorkspaceInput
} from "@simulatorlife/autodev-runtime/router/events";
import { getDefaultRouterLifecycle, RouterLifecycle, setDefaultRouterLifecycle } from "@simulatorlife/autodev-runtime/router/lifecycle";
import { LiveFeedRecorder } from "@simulatorlife/autodev-runtime/router/live-feed";
import {
    effectiveStateFile,
    getDefaultPersistenceManager,
    restoreProviderTelemetrySection,
    RouterPersistence,
    scheduleRouterStatePersist,
    setDefaultPersistenceManager
} from "@simulatorlife/autodev-runtime/router/persistence";
import {
    ORCHESTRATOR_ALIAS,
    ROUTES,
    ROUTING_CONFIG as ROUTING,
    ROUTING_CONFIG_FILE,
    ROUTING_POLICY
} from "@simulatorlife/autodev-runtime/router/routing-state";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import { didHandleControlApiRequest } from "../control-api/request-handler.ts";
import { didRestoreProviderModelDiscoveryPersistence, providerModelDiscoveryPersistenceSnapshot } from "../providers/model-discovery.ts";
import { providerCapabilities } from "../shared/execution-contract.ts";
import { readHttpRequestBody } from "../shared/http-request-body.ts";
import { authorizeManagedTurnReceipt, openManagedTurnReceipt, settleManagedTurnReceipt } from "../shared/managed-turn-receipt.ts";
import type { NativeCodexHookObservation } from "../shared/native-session-observation.ts";
import { didHandleAcpRoute } from "../xacpx/http.ts";
import { type NativeCodexObservationResult, nativeCodexObservationResultSchema } from "./native-codex-observation.ts";
import { didHandleObservationRoute } from "./observation-routes.ts";
import {
    CHAIN_SELECTION_DEADLINE_MS,
    CONCRETE_STATUS_MAX_ATTEMPTS,
    errorBody,
    EXHAUSTION_WAIT_MS,
    getActiveRequests,
    getGlobalActiveRequestsSnapshot,
    LAST_RESORT_MAX_ATTEMPTS,
    PROBE_TIMEOUT_MS,
    probeProvider,
    type ProviderProbeResult,
    ROUTER_INSTANCE_ID,
    sendJson,
    setExternalProviderRequests,
    setLocalProviderRequestsListener,
    STREAM_IDLE_TIMEOUT_MS,
    transportErrorInfo,
    UPSTREAM_RETRY_BASE_MS,
    UPSTREAM_RETRY_MAX_MS,
    UPSTREAM_TIMEOUT_MS,
    UPSTREAM_TRANSPORT_MAX_ATTEMPTS
} from "./proxy.ts";
import { mergeQuotaPollPersistence, QUOTA_POLL } from "./quota-poll.ts";
import { SharedRouterStateClient, type SharedRouterStateSnapshot, sumCountsExcludingGeneration } from "./shared-state-ipc.ts";
import { withExtractedTraceContext } from "./telemetry.ts";
import { getDefaultUsageTracker, type RecordUsageEventParameters, usageOrigin, type UsageTracker } from "./usage.ts";

export const HOST: EndpointHost = resolveServiceHost(process.env.CODEX_MODEL_ROUTER_HOST, "127.0.0.1", "CODEX_MODEL_ROUTER_HOST");
export const PORT: ListenerPort = resolveServicePort(process.env.CODEX_MODEL_ROUTER_PORT, {
    kind: "listener",
    name: "CODEX_MODEL_ROUTER_PORT",
    fallback: 4100,
    allowEphemeral: true
});
getDefaultUsageTracker().setActivityTracker(agentActivity);
const CODEX_HOME = process.env.CODEX_HOME ?? `${process.env.HOME ?? process.cwd()}/.codex`;
const ROUTER_STARTED_AT = new Date().toISOString();
const SHUTDOWN_DRAIN_TIMEOUT_MS = resolveDurationMs(process.env.CODEX_ROUTER_SHUTDOWN_DRAIN_MS, {
    name: "CODEX_ROUTER_SHUTDOWN_DRAIN_MS",
    fallback: 30_000,
    maximum: 2_147_483_647
});

export const providerTelemetry = new Map(
    ROUTES.map(({ provider }) => [
        provider,
        {
            attempts: 0,
            successes: 0,
            failures: 0,
            skipped: 0,
            lastAttemptAt: null as string | null,
            lastSuccessAt: null as string | null,
            lastFailureAt: null as string | null,
            lastFailureClass: null as string | null,
            lastFailure: null as {
                timestamp: string;
                class: string | null;
                status: number | null | undefined;
                model?: string | null;
            } | null,
            lastCheck: null as ControlApiProviderCheck | null
        }
    ])
);

const routerLifecycle = new RouterLifecycle({
    startedAt: ROUTER_STARTED_AT,
    drainTimeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
    routerInstanceId: ROUTER_INSTANCE_ID
});
setDefaultRouterLifecycle(routerLifecycle);

const MAX_RECENT_EVENTS = resolveBoundedInteger(process.env.CODEX_ROUTER_MAX_RECENT_EVENTS, {
    name: "CODEX_ROUTER_MAX_RECENT_EVENTS",
    fallback: 100,
    maximum: 100_000
});
const liveFeedEvents = new LiveFeedRecorder();

function usageWorkspaceForEvent(
    workspaceKey: string | null,
    cwd: string | null,
    rawWorkspace: string | WorkspaceInput | null | undefined
): string | { key: string; cwd?: string | null; workspace_id?: string } | null {
    if (workspaceKey == null) return null;
    const workspaceId =
        rawWorkspace && typeof rawWorkspace === "object" && typeof rawWorkspace.workspace_id === "string" ? rawWorkspace.workspace_id : undefined;
    return workspaceId ? { key: workspaceKey, cwd, workspace_id: workspaceId } : { key: workspaceKey, cwd };
}

const USAGE_ELIGIBLE_PHASES = new Set(["selected", "skipped", "result"]);

// The single owner of RouterEvent -> Usage projection. Used by both the live
// onEvent listener (which also has the raw RecordRouterEventInput, so it can
// read an explicit, validated workspace_id) and persisted-event replay
// (which only has the already-recorded RouterEvent fields, origin included, so
// a replayed child-thread request stays a subagent request). Requests without
// a requestId cannot be keyed and are intentionally skipped rather than
// invented; a null/unknown outcome is omitted rather than coerced to failure.
function usageEventFromRouterEvent(event: RouterEvent, rawWorkspace: string | WorkspaceInput | null | undefined): RecordUsageEventParameters | null {
    if (!event.requestId || !event.provider || !event.model || !USAGE_ELIGIBLE_PHASES.has(event.phase)) {
        return null;
    }
    return {
        phase: event.phase,
        requestId: event.requestId,
        subject: event.activitySubject ?? null,
        role: event.role,
        provider: event.provider,
        model: event.model,
        workspace: usageWorkspaceForEvent(event.workspace, event.cwd, rawWorkspace),
        ...(event.outcome != null && { outcome: event.outcome }),
        failureClass: event.failureClass,
        status: event.status,
        elapsedMs: event.elapsedMs,
        toolCalls: event.toolCalls,
        timestamp: event.timestamp,
        origin: event.origin ?? usageOrigin(event.role)
    };
}

function isNonProviderHealthFailureClass(failureClass: string | null | undefined): boolean {
    return (
        isRequestRefusalClass(failureClass) ||
        failureClass === "provider_disabled" ||
        failureClass === "model_disabled" ||
        failureClass === "request_error" ||
        failureClass === "cleanup_failure"
    );
}

function isNonProviderHealthFailure(event: RouterEvent): boolean {
    return event.outcome === "client_aborted" || isNonProviderHealthFailureClass(event.failureClass);
}

/**
Fold one routing event into the provider's health counters.
*/
function applyProviderHealthEvent(event: RouterEvent): void {
    const state = event.provider ? providerState(event.provider) : null;
    if (state && event.phase === "selected") {
        state.attempts += 1;
        state.lastAttemptAt = event.timestamp;
    } else if (state && event.phase === "skipped") {
        state.skipped += 1;
        if (!isNonProviderHealthFailure(event)) {
            state.lastFailureClass = event.failureClass;
        }
    } else if (state && event.phase === "result") {
        if (event.outcome === "success") {
            state.successes += 1;
            state.lastSuccessAt = event.timestamp;
            state.lastFailureClass = null;
            state.lastFailure = null;
        } else if (!isNonProviderHealthFailure(event)) {
            state.failures += 1;
            state.lastFailureAt = event.timestamp;
            state.lastFailureClass = event.failureClass;
            state.lastFailure = {
                timestamp: event.timestamp,
                class: event.failureClass,
                status: event.status,
                ...(event.model && { model: event.model })
            };
        }
    }
}

const routerEvents = new RouterEventRecorder({
    maxRecentEvents: MAX_RECENT_EVENTS,
    routerInstanceId: ROUTER_INSTANCE_ID,
    resolveOrigin: (role) => usageOrigin(role),
    onEvent: (event, input) => {
        // Native observations are persisted by the existing event recorder, but
        // are not model routing, provider health, Git or managed usage events.
        if (event.phase === "native_session") return;
        liveFeedEvents.record({
            category: "routing",
            type: `routing.${event.phase}`,
            summary: `${event.phase}${event.provider ? ` ${event.provider}` : ""}${event.model ? `/${event.model}` : ""}`,
            timestamp: event.timestamp,
            requestId: event.requestId,
            provider: event.provider,
            model: event.model,
            role: event.role,
            workspace: typeof input.workspace === "string" ? input.workspace : (input.workspace?.key ?? null),
            phase: event.phase,
            outcome: event.outcome,
            status: event.status,
            failureClass: event.failureClass,
            denialReason: event.denialReason,
            spawnFailureReason: event.spawnFailureReason,
            durationMs: event.elapsedMs,
            name: event.model ? `${event.provider ?? ""}/${event.model}` : null
        });
        const usageEvent = usageEventFromRouterEvent(event, input.workspace);
        if (usageEvent) getDefaultUsageTracker().recordUsageEvent(usageEvent);
        applyProviderHealthEvent(event);
        scheduleRouterStatePersist();
    }
});
setDefaultRouterEventRecorder(routerEvents);

const CODEX_CONFIG_FILE = process.env.CODEX_ROUTER_CODEX_CONFIG_FILE ?? `${CODEX_HOME}/config.toml`;
const concurrencyManager = new ConcurrencyManager({
    agentActivity,
    configFile: CODEX_CONFIG_FILE,
    configFileSource: process.env.CODEX_ROUTER_CODEX_CONFIG_FILE ? "env_override" : "default_codex_home"
});
setDefaultConcurrencyManager(concurrencyManager);

ROUTING_POLICY.setRuntime({
    providerFailureStreak: (provider) => COOLDOWNS.failureStreak(provider),
    liveProviderCount: (provider) => getDefaultUsageTracker().projectLiveAgents().byProvider[provider] ?? 0
});
COOLDOWNS.setRuntime({
    isProviderEnabled: (provider, role) => ROUTING_POLICY.isProviderEnabledForRole(provider, role),
    isKnownProvider: (provider) => Object.hasOwn(ROUTING.providers, provider),
    lastFailureClass: (provider) => providerState(provider).lastFailureClass
});

const ROUTING_POLICY_PERSISTENCE_SECTIONS = new Set([
    "roleAssignments",
    "disabledProviders",
    "disabledModels",
    "disabledAgentRoles",
    "agentEnablementRevisions",
    "providerLimits",
    "providerHosts",
    "agentModels"
]);

function warnDiscarded(isRestored: boolean, state: string): void {
    if (!isRestored) writeErrorLine(`Warning: invalid persisted ${state} state was discarded.`);
}

/**
How each persisted section is restored; a section absent here is ignored.
*/
const PERSISTED_SECTION_RESTORERS: Readonly<Record<string, (value: unknown, parsed: Record<string, unknown>) => void>> = {
    providerTelemetry: (value) => restoreProviderTelemetrySection(providerTelemetry, value),
    providerModelDiscovery: (value) => warnDiscarded(didRestoreProviderModelDiscoveryPersistence(value), "provider model-discovery"),
    usage: (value) => getDefaultUsageTracker().restoreUsagePersistenceSnapshot(value),
    concurrency: (value) => {
        if (isRecord(value)) concurrencyManager.restorePersistence(value);
    },
    quotaPoll: (value) => warnDiscarded(QUOTA_POLL.restore(value), "quota poll"),
    providerCooldowns: (value) => {
        if (Array.isArray(value)) COOLDOWNS.restorePersistedEntries(value, Date.now());
    },
    liveFeed: (value) => {
        if (Array.isArray(value)) liveFeedEvents.restore(value);
    },
    recentEvents: (value, parsed) => {
        if (Array.isArray(value)) restoreRecentEvents(value, parsed);
    }
};

function restorePersistedSection(arguments_: { section: string; value: unknown; parsed: Record<string, unknown> }): void {
    const { section, value, parsed } = arguments_;
    if (ROUTING_POLICY_PERSISTENCE_SECTIONS.has(section)) {
        ROUTING_POLICY.restoreRuntimeState({
            ...ROUTING_POLICY.runtimeState(),
            [section]: value
        });
        return;
    }
    if (Object.hasOwn(PERSISTED_SECTION_RESTORERS, section)) PERSISTED_SECTION_RESTORERS[section]!(value, parsed);
}

function restoreRecentEvents(value: unknown[], parsed: Record<string, unknown>): void {
    routerEvents.restore(value);
    if (parsed.usage) return;
    getDefaultUsageTracker().resetUsageTelemetry();
    for (const event of routerEvents.getRecentEvents()) {
        const usageEvent = usageEventFromRouterEvent(event, null);
        if (usageEvent) getDefaultUsageTracker().recordUsageEvent(usageEvent);
    }
    getDefaultUsageTracker().inFlightUsage.clear();
}

export function providerState(provider: string) {
    if (!providerTelemetry.has(provider)) {
        providerTelemetry.set(provider, {
            attempts: 0,
            successes: 0,
            failures: 0,
            skipped: 0,
            lastAttemptAt: null,
            lastSuccessAt: null,
            lastFailureAt: null,
            lastFailureClass: null,
            lastFailure: null,
            lastCheck: null
        });
    }
    return providerTelemetry.get(provider)!;
}

/**
Whether this process is the router server, the one process that owns the
persisted router state. The router's entry script is `server.ts`, not this
module, so asking whether *this* module is the entry script said "no" in the
running router: state was written only at shutdown, and a router that was
killed lost everything it had learned since it started.
*/
const IS_WORKER_GENERATION = Boolean(process.env.AUTODEV_ROUTER_WORKER_GENERATION?.trim());
const IS_ROUTER_PROCESS = isEntryPoint(new URL("server.ts", import.meta.url));

const routerPersistence = new RouterPersistence({
    stateFile: () => effectiveStateFile(),
    isMain: IS_ROUTER_PROCESS && !IS_WORKER_GENERATION,
    debounceMs: 500,
    getSnapshot: () => ({
        ...ROUTING_POLICY.runtimeState(),
        providerTelemetry: Object.fromEntries(providerTelemetry),
        providerModelDiscovery: providerModelDiscoveryPersistenceSnapshot(),
        usage: getDefaultUsageTracker().usagePersistenceSnapshot(),
        concurrency: concurrencyManager.persistenceSnapshot(),
        providerCooldowns: COOLDOWNS.persistedEntries(),
        quotaPoll: QUOTA_POLL.persistenceSnapshot(),
        recentEvents: routerEvents.getRecentEvents(false),
        liveFeed: liveFeedEvents.getRecentEvents(false, true)
    }),
    restoreSection: (section, value, parsed) => {
        restorePersistedSection({ section, value, parsed });
    }
});
setDefaultPersistenceManager(routerPersistence);

/**
Record what a provider's model listing said about its account.

A browser-driven bridge reads its models from the signed-in site, so the
periodic listing is the first to find a site signed out -- usually long
before a request is routed there. A listing that says so is a provider
failure (`sign_in_required`), the same evidence a turn refused for it
would leave, so the provider stops reading Ready while it waits for the
operator. A listing that succeeds again withdraws that failure, and only
that failure: it is not evidence the provider serves turns.
*/
export function recordProviderSignIn(provider: string, detail: string | null, at: string = new Date().toISOString()): void {
    const state = providerState(provider);
    if (detail === null) {
        if (state.lastFailure?.class !== SIGN_IN_REQUIRED_FAILURE_CLASS) return;
        state.lastFailure = null;
        state.lastFailureClass = null;
    } else {
        state.lastFailureAt = at;
        state.lastFailureClass = SIGN_IN_REQUIRED_FAILURE_CLASS;
        state.lastFailure = {
            timestamp: at,
            class: SIGN_IN_REQUIRED_FAILURE_CLASS,
            status: 401
        };
    }
    scheduleRouterStatePersist();
}

export function resetRouterTelemetry(): void {
    getDefaultRouterEventRecorder().clear();
    for (const state of providerTelemetry.values()) {
        state.attempts = 0;
        state.successes = 0;
        state.failures = 0;
        state.skipped = 0;
        state.lastAttemptAt = null;
        state.lastSuccessAt = null;
        state.lastFailureAt = null;
        state.lastFailureClass = null;
        state.lastFailure = null;
    }
    getDefaultUsageTracker().resetUsageTelemetry();
    getDefaultConcurrencyManager().resetConcurrencyTelemetry();
    COOLDOWNS.clearAll();
    scheduleRouterStatePersist();
}

export function routingStatus() {
    return {
        ...ROUTING_POLICY.runtimeState(),
        configSource: process.env.CODEX_ROUTER_CONFIG_FILE ? "env_override" : "default_codex_home",
        configFileExists: existsSync(ROUTING_CONFIG_FILE),
        orchestrator: {
            alias: ORCHESTRATOR_ALIAS,
            tier: "orchestrator",
            reasoningEffort: Object.fromEntries(
                ROUTING_POLICY.providerIds()
                    .map((provider) => [provider, ROUTING_POLICY.assignmentFor(provider, "orchestrator")?.reasoningEffort ?? null] as const)
                    .filter((entry): entry is readonly [string, string] => entry[1] !== null)
            )
        },
        providerGroups: ROUTING_POLICY.effectiveScopeGroups(),
        priorities: Object.fromEntries(
            ROUTES.map((route) => [
                route.provider,
                Object.fromEntries(ROUTING_POLICY.providerScopePriorities(route.provider.toLowerCase()).map(({ tier, group }) => [tier, `P${group}`]))
            ])
        ),
        configuredProviders: Object.keys(ROUTING.providers),
        // The providers that can serve the orchestrator right now: enabled for it,
        // and able to. A provider with no delegation path is enabled and ranked
        // for the role, and the router still refuses it -- so listing it here as
        // an orchestrator provider is the report that started this: an operator
        // disabled every other provider on the strength of it and was then told
        // that no provider was enabled.
        enabledOrchestratorProviders: Object.keys(ROUTING.providers).filter((p) => ROUTING_POLICY.canProviderServeRole(p, "orchestrator")),
        // Enabled for the orchestrator and unable to serve it. Named separately
        // because the fix is not an enable switch.
        incapableOrchestratorProviders: Object.keys(ROUTING.providers).filter(
            (p) =>
                ROUTING_POLICY.isProviderEnabledForRole(p, "orchestrator") && ROUTING_POLICY.providerRoleCapabilityReason(p, "orchestrator") !== null
        ),
        enabledSubagentProviders: Object.keys(ROUTING.providers).filter((p) => ROUTING_POLICY.canProviderServeRole(p, "subagent")),
        routes: Object.fromEntries(
            ROUTES.map((route) => [
                route.provider,
                {
                    baseUrl: route.baseUrl,
                    healthUrl: route.healthUrl ?? null,
                    envKey: route.envKey ?? null,
                    credentialConfigured: ROUTING_POLICY.routeCredentialAvailable(route)
                }
            ])
        )
    };
}

export function limitsStatus(): Record<string, unknown> {
    return {
        providerCooldownMs: COOLDOWN_CONFIG.providerCooldownMs,
        providerCooldownMaxMs: COOLDOWN_CONFIG.providerCooldownMaxMs,
        // The hard ladder applies only to a limit that carried no stated reset; a
        // stated reset is the provider's own deadline and is not bounded by it.
        hardCooldownMs: COOLDOWN_CONFIG.hardCooldownMs,
        hardCooldownMaxMs: COOLDOWN_CONFIG.hardCooldownMaxMs,
        probeCooldownMs: COOLDOWN_CONFIG.probeCooldownMs,
        probeCooldownMaxMs: COOLDOWN_CONFIG.probeCooldownMaxMs,
        probeTimeoutMs: PROBE_TIMEOUT_MS,
        lastResortMaxAttempts: LAST_RESORT_MAX_ATTEMPTS,
        exhaustionWaitMs: EXHAUSTION_WAIT_MS,
        chainSelectionDeadlineMs: CHAIN_SELECTION_DEADLINE_MS,
        streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
        upstreamTimeoutMs: UPSTREAM_TIMEOUT_MS,
        upstreamRetryBaseMs: UPSTREAM_RETRY_BASE_MS,
        upstreamRetryMaxMs: UPSTREAM_RETRY_MAX_MS,
        concreteStatusMaxAttempts: CONCRETE_STATUS_MAX_ATTEMPTS,
        upstreamTransportMaxAttempts: UPSTREAM_TRANSPORT_MAX_ATTEMPTS,
        shutdownDrainTimeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
        maxConcurrentThreadsPerSession: getDefaultConcurrencyManager().effectivePerSessionLimit()
    };
}

export function agentsStatus(at = Date.now()): Record<string, unknown> {
    const projection = getDefaultUsageTracker().projectLiveAgents(at);
    const liveAgents = projection.allLiveAgents;
    const byState = agentActivity.snapshot(at).byState;
    const liveByKind: Record<string, number> = {};
    for (const agent of liveAgents) {
        const kind = typeof agent.kind === "string" && agent.kind ? agent.kind : "session";
        liveByKind[kind] = (liveByKind[kind] ?? 0) + 1;
    }
    return {
        schema: "autodev-agent-status-v1",
        canonicalLiveCount: projection.canonicalTotal,
        byState,
        liveByKind,
        liveByRole: projection.byRole,
        liveByOrigin: projection.byOrigin,
        liveByProvider: projection.byProvider,
        liveByModel: projection.byModel,
        liveByWorkspace: projection.byWorkspace,
        missingProvider: projection.missingProvider,
        missingModel: projection.missingModel,
        slotVsAgent: {
            agentLive: projection.canonicalTotal,
            admissionSlots: agentActivity.countLive({ kind: SUBAGENT_SLOT_KIND }, at),
            activeAdmissionSessions: agentActivity.distinctTags({ kind: SUBAGENT_SLOT_KIND }, at).length,
            processFallbackActiveThreads: agentActivity.countLive({ kind: SUBAGENT_SLOT_KIND, tag: PROCESS_FALLBACK_SESSION_KEY }, at)
        },
        reconciledWithConcurrency: true
    };
}

/**
Null while the admission authority cannot be read or may have missed running
sessions: a partial count would look complete and is not.
*/
export function controlApiLiveAgentCounts(now: number): ControlApiLiveAgentCounts | null {
    if (!ROUTING_POLICY.agentOccupancy()?.isComplete) return null;
    const projection = getDefaultUsageTracker().projectLiveAgents(now);
    return {
        count: projection.canonicalTotal,
        byRole: projection.byRole,
        byProvider: projection.byProvider,
        byModel: projection.byModel,
        byWorkspace: projection.byWorkspace,
        byProviderRole: projection.byProviderRole,
        byModelRole: projection.byModelRole,
        missingProvider: projection.missingProvider,
        missingModel: projection.missingModel
    };
}

export function recordConcurrencyDenial(denial: unknown): void {
    getDefaultConcurrencyManager().recordConcurrencyDenial(denial as Parameters<ConcurrencyManager["recordConcurrencyDenial"]>[0]);
    const info = typeof denial === "string" ? { reason: denial } : ((denial as Record<string, unknown>) ?? {});
    recordRouterEvent({
        phase: "denied",
        requestId: (info.requestId as string | undefined) ?? null,
        role: (info.role as string | undefined) ?? null,
        requestedModel: (info.requestedModel as string | undefined) ?? null,
        provider: null,
        model: null,
        failureClass: "concurrency_limit",
        denialReason: (info.reason as string | undefined) ?? "unknown"
    });
}

/**
The models of one provider that are out.

A cooldown belongs to the route that failed, not to the provider: a rejected
model cools one model. The provider-wide cooldown is therefore only non-null
when the whole provider is out, and the models that are out are named here
-- otherwise a provider with one rejected model reads as "ready" and the
traffic that vanished has nowhere to show up.
*/
function scopedProviderCooldowns(provider: string, now: number): Record<string, unknown> {
    const models = COOLDOWNS.getModelCooldowns(provider, now);
    const serialize = (entries: Record<string, CooldownEntry>) =>
        Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, serializeProviderCooldown(entry, now)]));
    return {
        ...(Object.keys(models).length > 0 && { modelCooldowns: serialize(models) })
    };
}

/**
A provider's cooldown as the status response states it; all-clear when none.
*/
function providerCooldownFields(
    cooldown: CooldownEntry | null,
    now: number
): {
    cooldownKind: CooldownEntry["kind"] | null;
    cooldownFailureClass: string | null;
    cooldownResetsAt: string | null;
    cooldownUntil: string | null;
    cooldownRemainingMs: number;
    lastResortEligible: boolean;
} {
    if (cooldown === null) {
        return {
            cooldownKind: null,
            cooldownFailureClass: null,
            cooldownResetsAt: null,
            cooldownUntil: null,
            cooldownRemainingMs: 0,
            lastResortEligible: true
        };
    }
    return {
        cooldownKind: cooldown.kind,
        cooldownFailureClass: cooldown.failureClass ?? null,
        cooldownResetsAt: cooldown.resetsAt ?? null,
        cooldownUntil: new Date(cooldown.until).toISOString(),
        cooldownRemainingMs: cooldown.until - now,
        lastResortEligible: COOLDOWNS.allowsLastResort(cooldown, now)
    };
}

function serializeProviderCooldown(cooldown: CooldownEntry, now: number): ControlApiProviderCooldown {
    return {
        kind: cooldown.kind,
        failureClass: cooldown.failureClass ?? null,
        until: new Date(cooldown.until).toISOString(),
        resetsAt: cooldown.resetsAt ?? null,
        lastResortEligible: COOLDOWNS.allowsLastResort(cooldown, now),
        ...(cooldown.model !== undefined && { scope: "model" as const }),
        ...(cooldown.model !== undefined && { model: cooldown.model })
    };
}

function buildProviderHealth(provider: string, now: number): ControlApiProviderHealth {
    const state = providerState(provider);
    const cooldown = COOLDOWNS.get(provider, now);
    const rawModelCooldowns = COOLDOWNS.getModelCooldowns(provider, now);
    const modelCooldownEntries = Object.entries(rawModelCooldowns).map(([model, entry]) => [model, serializeProviderCooldown(entry, now)]);
    const activeLastFailure = state.lastFailure && !isNonProviderHealthFailureClass(state.lastFailure.class) ? state.lastFailure : null;
    return {
        cooldown: cooldown ? serializeProviderCooldown(cooldown, now) : null,
        ...(modelCooldownEntries.length > 0 && {
            modelCooldowns: Object.fromEntries(modelCooldownEntries)
        }),
        failureStreak: COOLDOWNS.failureStreak(provider) ?? 0,
        probeFailureStreak: COOLDOWNS.probeFailureStreak(provider) ?? 0,
        inFlightRequests: getActiveRequests(provider),
        attempts: state.attempts,
        successes: state.successes,
        failures: state.failures,
        lastSuccessAt: state.lastSuccessAt,
        lastFailure: activeLastFailure
            ? {
                  at: activeLastFailure.timestamp,
                  failureClass: activeLastFailure.class,
                  status: activeLastFailure.status ?? null,
                  ...(activeLastFailure.model !== undefined && {
                      model: activeLastFailure.model
                  })
              }
            : null,
        lastCheck: state.lastCheck
    };
}

function routerProviderStatus(
    route: (typeof ROUTES)[number],
    now: number,
    projection: ReturnType<UsageTracker["projectLiveAgents"]>
): [string, Record<string, unknown>] {
    const state = providerState(route.provider);
    const activeLastFailure = state.lastFailure && !isNonProviderHealthFailureClass(state.lastFailure.class) ? state.lastFailure : null;
    const cooldown = COOLDOWNS.get(route.provider, now);
    const health = buildProviderHealth(route.provider, now);
    const activeFailure = providerActiveFailure(health);
    const orchestratorEnabled = ROUTING_POLICY.isProviderEnabledForRole(route.provider, "orchestrator");
    const isOrchestratorCapable = ROUTING_POLICY.providerRoleCapabilityReason(route.provider, "orchestrator") === null;
    const subagentEnabled = ROUTING_POLICY.isProviderEnabledForRole(route.provider, "subagent");
    const tierPrios = ROUTING_POLICY.providerScopePriorities(route.provider.toLowerCase()).map(({ tier, group }) => `${tier}: P${group}`);
    const readiness = cooldown
        ? (cooldown.failureClass ?? state.lastFailureClass ?? "cooldown")
        : activeFailure
          ? (activeFailure.failureClass ?? "unavailable")
          : "ready";
    const cooldownFields = providerCooldownFields(cooldown, now);
    return [
        route.provider,
        {
            orchestratorEnabled,
            orchestratorCapable: isOrchestratorCapable,
            subagentEnabled,
            status: readiness,
            orchestratorStatus: orchestratorEnabled ? (isOrchestratorCapable ? readiness : "cannot_delegate") : "disabled",
            subagentStatus: subagentEnabled ? readiness : "disabled",
            routingPriority: tierPrios.length > 0 ? tierPrios.join(" · ") : "—",
            limits: cooldownFields,
            ...scopedProviderCooldowns(route.provider, now),
            active: projection.byProvider[route.provider] ?? 0,
            inFlightRequests: health.inFlightRequests,
            ...cooldownFields,
            failureStreak: health.failureStreak,
            probeFailureStreak: health.probeFailureStreak,
            configuredModels: ROUTING_POLICY.effectiveModels(route.provider),
            agentModels: ROUTING_POLICY.agentModelsFor(route.provider),
            capabilities: providerCapabilities(route.provider),
            attempts: state.attempts,
            successes: state.successes,
            failures: state.failures,
            skipped: state.skipped,
            lastAttemptAt: state.lastAttemptAt,
            lastSuccessAt: state.lastSuccessAt,
            lastFailureAt: activeLastFailure ? state.lastFailureAt : null,
            lastFailure: activeLastFailure
        }
    ];
}

/**
Typed live provider evidence the Control API serves to the Console.
*/
export function controlApiProviderHealth(now: number): Record<string, ControlApiProviderHealth> {
    return Object.fromEntries(ROUTES.map((route) => [route.provider, buildProviderHealth(route.provider, now)]));
}

/**
Re-read one provider's model listing, for a check; null when nothing lists models.
*/
export type ProviderModelRecheck = (provider: string) => Promise<ControlApiProviderModelDiscovery | null>;

/**
The failure class a check records for a provider that has no route.

A provider can be configured without a route: it is listed, it holds
priorities, models and limits, and no request can reach it. The verdict the
Console shows for it is `Missing CODEX_ROUTE`, and a re-check cannot change
that -- a route is configuration, not something a probe discovers.
*/
const MISSING_ROUTE_FAILURE_CLASS = "missing_route";

/**
Re-check one provider now, on an operator's request.

Routing only re-probes a provider when a request is about to use it, so a
provider marked unavailable stays that way until traffic happens to try it
again. The check runs what routing would: the live probe (credential, the
bridge's health endpoint, or Codex's own auth), then the provider's model
listing. Model discovery is reported separately from provider health.

A passing probe clears a probe-failure cooldown, and the passing check is
recorded as health evidence (`lastCheck`) that a request failure older than
it no longer stands for. A failing operator-requested probe records health
evidence without increasing cooldown penalties or failure streaks. A
provider-declared quota or rate-limit cooldown remains in effect.
*/
/**
What one operator check found, from its probe and its model listing.
*/
function providerCheckVerdict(
    provider: string,
    probe: ProviderProbeResult,
    listing: ControlApiProviderModelDiscovery | null,
    checkedFrom: string
): ControlApiProviderCheck {
    const at = new Date().toISOString();
    if (!probe.ok) {
        return {
            at,
            ok: false,
            failureClass: probe.failureClass ?? PROBE_FAILURE_CLASS,
            detail: probe.detail ?? "The provider's live probe failed."
        };
    }
    // A bridge can answer its probe and only learn from the listing that its
    // site is signed out: the listing is the first thing that reads the site.
    const listedSignIn = providerState(provider).lastFailure;
    if (listedSignIn?.class === SIGN_IN_REQUIRED_FAILURE_CLASS && listedSignIn.timestamp >= checkedFrom) {
        return {
            at,
            ok: false,
            failureClass: SIGN_IN_REQUIRED_FAILURE_CLASS,
            models: listing,
            detail:
                listing?.status === "stale" || listing?.status === "unavailable" ? listing.reason : "The provider's account must be signed in again."
        };
    }
    return {
        at,
        ok: true,
        failureClass: null,
        models: listing,
        detail:
            listing === null || listing.status === "declared"
                ? "The provider answered its live probe."
                : listing.status === "observed"
                  ? `The provider answered its live probe and listed ${listing.models.length} model(s).`
                  : listing.status === "stale"
                    ? `The provider answered its live probe; its model listing failed (${listing.reason}), so its last listing is kept.`
                    : `The provider answered its live probe, but its model listing is unavailable: ${listing.reason}`
    };
}

export async function checkProvider(
    provider: string,
    recheckModels: ProviderModelRecheck | null,
    environment: NodeJS.ProcessEnv = process.env
): Promise<ControlApiProviderCheckResponse> {
    const route = ROUTES.find((candidate) => candidate.provider === provider);
    if (!route) {
        // A provider the Runtime knows but has no route for is a provider the
        // Control API has already accepted as known -- it is in the routing
        // configuration -- so throwing here left the operator's re-check as a
        // failed request with nothing said about the provider. The check answers
        // instead.
        //
        // There is nothing to probe: a route is what a probe would call. The check
        // records that, and the verdict stays the one it was, because a re-check
        // cannot conjure a route into existence.
        if (ROUTING_POLICY.config.providers[provider] === undefined) {
            throw new Error(`Unknown provider: ${provider}`);
        }
        const check: ControlApiProviderCheck = {
            at: new Date().toISOString(),
            ok: false,
            failureClass: MISSING_ROUTE_FAILURE_CLASS,
            detail: "This provider has no route configured, so there is nothing to probe."
        };
        providerState(provider).lastCheck = check;
        scheduleRouterStatePersist();
        return {
            schema: "autodev-control-provider-check-v1",
            provider,
            check,
            health: controlApiProviderHealth(Date.now())[provider] ?? null
        };
    }
    const checkedFrom = new Date().toISOString();
    const probe = await probeProvider(route, environment);
    let listing: ControlApiProviderModelDiscovery | null = null;
    if (probe.ok) {
        COOLDOWNS.clearProbeFailures(provider);
        listing = recheckModels ? await recheckModels(provider) : null;
    }
    const check = providerCheckVerdict(provider, probe, listing, checkedFrom);
    providerState(provider).lastCheck = check;
    scheduleRouterStatePersist();
    return {
        schema: "autodev-control-provider-check-v1",
        provider,
        check,
        health: controlApiProviderHealth(Date.now())[provider] ?? null,
        models: listing
    };
}

export function getRouterStatus(now = Date.now()) {
    const projection = getDefaultUsageTracker().projectLiveAgents(now);
    const recentEvents = getDefaultRouterEventRecorder().getRecentEvents(true);
    // The agent identity is not published on the public status: it is the
    // correlation an operator reads on the Control API, not a fact every
    // reader of the router's status is entitled to.
    const statusRecentEvents = recentEvents.map(({ activitySubject: _activitySubject, ...event }) => event);
    const providers = Object.fromEntries(ROUTES.map((route) => routerProviderStatus(route, now, projection)));

    return {
        schema: "autodev-router-status-v2",
        router: "codex-model-router",
        routerInstanceId: ROUTER_INSTANCE_ID,
        startedAt: ROUTER_STARTED_AT,
        pid: process.pid,
        telemetryPersistence: {
            enabled: IS_ROUTER_PROCESS,
            source: process.env.CODEX_ROUTER_STATE_FILE ? "env_override" : "default_codex_home",
            exists: existsSync(effectiveStateFile()),
            updatedAt: getDefaultPersistenceManager().getUpdatedAt()
        },
        routing: routingStatus(),
        limits: limitsStatus(),
        ...ROUTING_POLICY.runtimeState(),
        usage: getDefaultUsageTracker().usageStatus(now, projection),
        attributionDiagnostics: getDefaultUsageTracker().attributionDiagnosticsStatus(),
        liveAgentAttribution: {
            missingProvider: projection.missingProvider,
            missingModel: projection.missingModel
        },
        agents: agentsStatus(now),
        concurrency: getDefaultConcurrencyManager().concurrencyStatus(now),
        inFlightRequests: getGlobalActiveRequestsSnapshot(),
        liveActivity: projection.canonicalTotal,
        providers,
        recentEvents: statusRecentEvents,
        liveFeed: liveFeedEvents.getRecentEvents(true, false)
    };
}

async function readRouterRequestBody(request: IncomingMessage, response: ServerResponse, maxBytes: number): Promise<string> {
    const body = await readHttpRequestBody(request, response, { maxBytes });
    return body.toString("utf8");
}

/**
Resolve the client surface that originated an HTTP request from Codex's
`originator` header, falling back to the product token of `User-Agent`.
Returns `null` when neither header carries an observable originator.
*/

const nativeCodexObserver: { report?: (receipt: NativeCodexHookObservation) => Promise<NativeCodexObservationResult> } = {};

export async function handleRequest(request: IncomingMessage, response: ServerResponse, isAuthorityReady = true): Promise<void> {
    const pathname = new URL(request.url ?? "/", serviceEndpointUrl(HOST, PORT, "/")).pathname;
    // A managed worker listening before its shared-state handshake must never
    // create a competing local native Codex owner, even for a direct local post.
    const observeCodexRoot =
        nativeCodexObserver.report ??
        (process.env.AUTODEV_ROUTER_WORKER_GENERATION?.trim()
            ? (): Promise<NativeCodexObservationResult> => Promise.resolve({ outcome: "rejected" })
            : undefined);
    if (
        (await didHandlePreflightRoutes(pathname, request, response, isAuthorityReady)) ||
        (await didHandleObservationRoute(pathname, request, response, {
            codexHome: CODEX_HOME,
            readRequestBody: readRouterRequestBody,
            recordLiveFeedEvent: (event) => liveFeedEvents.record(event),
            ...(observeCodexRoot && { observeCodexRoot })
        })) ||
        (await didHandleAcpRoute(request, response, pathname))
    )
        return;

    sendJson(response, 404, errorBody("not found", "invalid_request_error"));
}

async function didHandlePreflightRoutes(
    pathname: string,
    request: IncomingMessage,
    response: ServerResponse,
    isAuthorityReady: boolean
): Promise<boolean> {
    if (pathname === "/health" || pathname === "/health/liveliness") {
        sendJson(response, 200, { status: "ok", router: "codex-model-router" });
        return true;
    }
    if (pathname === "/health/readiness") {
        if (getDefaultRouterLifecycle().isDraining()) {
            sendJson(
                response,
                503,
                errorBody("Router is draining for shutdown.", "router_draining", {
                    code: "router_draining",
                    retryable: true
                })
            );
            return true;
        }
        if (!isAuthorityReady) {
            sendJson(
                response,
                503,
                errorBody("Router shared-state authority is unavailable.", "router_shared_state_unavailable", {
                    code: "router_shared_state_unavailable",
                    retryable: true
                })
            );
            return true;
        }
        sendJson(response, 200, {
            status: "ready",
            router: "codex-model-router",
            lifecycle: getDefaultRouterLifecycle().getLifecycleStatus()
        });
        return true;
    }
    if (pathname === "/status" && request.method === "GET") {
        sendJson(response, 200, getRouterStatus(), { "cache-control": "no-store" });
        return true;
    }
    return Boolean(await didHandleControlApiRequest(request, response, pathname));
}

export async function handle(request: IncomingMessage, response: ServerResponse, isAuthorityReady = true): Promise<void> {
    try {
        await withExtractedTraceContext(request.headers, () => handleRequest(request, response, isAuthorityReady));
    } catch (error) {
        const info = transportErrorInfo(error);
        writeErrorLine(
            JSON.stringify({
                schema: "autodev-router-event-v1",
                timestamp: new Date().toISOString(),
                routerInstanceId: ROUTER_INSTANCE_ID,
                requestId: null,
                phase: "router_error",
                errorName: info.name,
                errorCode: info.code,
                syscall: info.syscall
            })
        );
        if (response.writableEnded || response.destroyed) return;
        try {
            if (response.headersSent) {
                response.end();
            } else {
                sendJson(
                    response,
                    502,
                    errorBody("The router could not complete the request.", "router_internal_error", {
                        code: "router_internal_error",
                        retryable: true
                    })
                );
            }
        } catch {
            /*
      client disconnect absorbed
      */
        }
    }
}

function collectPassThroughSections(): Record<string, unknown> {
    return {
        providerTelemetry: Object.fromEntries(providerTelemetry),
        providerModelDiscovery: providerModelDiscoveryPersistenceSnapshot(),
        usage: getDefaultUsageTracker().usagePersistenceSnapshot(),
        quotaPoll: QUOTA_POLL.persistenceSnapshot(),
        recentEvents: routerEvents.getRecentEvents(false),
        liveFeed: liveFeedEvents.getRecentEvents(false, true)
    };
}

function applySharedStateSnapshot(snapshot: SharedRouterStateSnapshot, generationId: string, options: { isInitial?: boolean } = {}): void {
    ROUTING_POLICY.restoreRuntimeState(snapshot.persistedSections, {
        fromSync: true
    });
    COOLDOWNS.restoreSyncState(snapshot.cooldowns);
    const quotaPoll = mergeQuotaPollPersistence(QUOTA_POLL.persistenceSnapshot(), snapshot.persistedSections.quotaPoll);
    if (quotaPoll) QUOTA_POLL.restore(quotaPoll);
    concurrencyManager.applySharedSyncState({
        ...snapshot.concurrency,
        externalSlotCounts: sumCountsExcludingGeneration(snapshot.subagentSlotsByGeneration, generationId)
    });
    setExternalProviderRequests(sumCountsExcludingGeneration(snapshot.activeProviderRequestsByGeneration, generationId));
    agentActivity.replaceNativeCodexActivity(snapshot.nativeCodexActivity);
    if (options.isInitial) {
        for (const [section, value] of Object.entries(snapshot.persistedSections)) {
            if (section === "quotaPoll" || ROUTING_POLICY_PERSISTENCE_SECTIONS.has(section)) continue;
            if (Object.hasOwn(PERSISTED_SECTION_RESTORERS, section)) {
                PERSISTED_SECTION_RESTORERS[section]!(value, snapshot.persistedSections);
            }
        }
    }
}

/**
Connect an ingress-managed worker generation to the supervisor's single
authoritative cross-process state server so routing policy, cooldowns,
concurrency limits/slots, active requests, and disk persistence are shared.
*/
export async function initializeWorkerSharedState(): Promise<SharedRouterStateClient | null> {
    const socketPath = process.env.AUTODEV_ROUTER_SHARED_STATE_SOCKET?.trim();
    const generationId = process.env.AUTODEV_ROUTER_WORKER_GENERATION?.trim();
    if (!generationId) return null;
    if (!socketPath) {
        throw new Error("Managed Router worker requires AUTODEV_ROUTER_SHARED_STATE_SOCKET; refusing to bypass global admission.");
    }

    let isInitialApplied = false;
    const client = new SharedRouterStateClient({
        socketPath,
        generationId,
        onSync: (snapshot) => {
            applySharedStateSnapshot(snapshot, generationId, {
                isInitial: !isInitialApplied
            });
            isInitialApplied = true;
        }
    });
    await client.connectAndSync();

    const managedReceipts = new Map<string, number>();
    ROUTING_POLICY.setManagedTurnAdmission({
        hasEligibleRoleCapacity: async (role, sessionId) => {
            const response = await client.call("has_eligible_role_capacity", { role, sessionId });
            if (!isRecord(response) || typeof response.ready !== "boolean") throw new Error("Invalid shared role readiness response.");
            return response.ready;
        },
        inspectRoleEligibility: async (role, sessionId) =>
            roleEligibilitySnapshotSchema.parse(await client.call("inspect_role_eligibility", { role, sessionId })),
        agentOccupancy: () => (client.isReady ? (client.currentSnapshot?.agentOccupancy ?? null) : null),
        acquire: async (reservation, transport) => {
            const response = await client.call("reserve_managed_turn", {
                ...reservation,
                pid: process.pid,
                ...(transport && { transport })
            });
            if (!isRecord(response) || (response.reason !== null && !isManagedTurnDenial(response.reason))) {
                throw new Error("Invalid shared managed turn admission response.");
            }
            if (response.reason === null) {
                if (typeof response.receiptPath !== "string") throw new TypeError("Managed turn admission has no durable receipt.");
                const fd = openManagedTurnReceipt(response.receiptPath, reservation.id);
                try {
                    authorizeManagedTurnReceipt(fd);
                    managedReceipts.set(reservation.id, fd);
                } catch (error) {
                    closeSync(fd);
                    throw error;
                }
            }
            return response.reason as ManagedTurnDenial | null;
        },
        reportLifecycle: (id, state) => client.notify("report_managed_turn_lifecycle", { id, state }),
        bindExecutor: async (id, existingId) => {
            const response = await client.call("bind_managed_executor", { id, ...(existingId && { existingId }) });
            if (!isRecord(response) || response.id !== (existingId ?? id) || typeof response.receiptPath !== "string") {
                throw new Error("Managed executor binding unavailable.");
            }
            return {
                id: response.id as string,
                receiptPath: response.receiptPath,
                registerSupervisor: async (pid) => {
                    const registration = await client.call("register_managed_executor", { id, pid });
                    if (!isRecord(registration) || registration.ok !== true) throw new Error("Managed executor registration refused.");
                }
            };
        },
        release: async (id, isSettled, isSuccessful = false) => {
            const fd = managedReceipts.get(id);
            if (fd === undefined) throw new Error("Managed turn settlement receipt unavailable.");
            // Record settlement before contacting ingress. A lost reply or
            // replaced ingress cannot discard this positive evidence.
            try {
                settleManagedTurnReceipt(fd, isSettled);
            } finally {
                managedReceipts.delete(id);
                closeSync(fd);
            }
            if (isSettled) await client.call("release_managed_turn", { id, ...(isSuccessful && { isSuccessful: true }) });
        }
    });

    ROUTING_POLICY.setMutationListener((state) => {
        client.notify("patch_routing_policy", {
            routingPolicy: state
        });
    });
    let isCooldownFailureReported = false;
    COOLDOWNS.setMutationListener((delta) => {
        void client.applyCooldownDelta(delta).catch(() => {
            // A lost failure-publication acknowledgement must not replay a turn
            // or leave this worker accepting new unmanaged admissions.
            client.close();
            if (isCooldownFailureReported) return;
            isCooldownFailureReported = true;
            const { reason, observedVersion } = client.failure!;
            writeErrorLine(
                `Router cooldown publication failed (${reason}); worker admission stopped. generation=${generationId} observedStateVersion=${observedVersion ?? "none"}`
            );
        });
    });
    nativeCodexObserver.report = async (receipt) =>
        nativeCodexObservationResultSchema.parse(await client.call("report_native_codex_event", { receipt }));
    agentActivity.setObservedTurnsListener((turns) => {
        client.notify("report_observed_turns", { turns });
    }, false);
    setLocalProviderRequestsListener((counts) => {
        client.notify("update_active_provider_requests", {
            generationId,
            counts
        });
    });
    concurrencyManager.setSharedMutator({
        patchLimit: async ({ storedLimit, resetToConfigFile, expectedRevision }) =>
            (await client.call("set_concurrency_limit", {
                storedLimit,
                resetToConfigFile,
                ...(expectedRevision !== undefined && { expectedRevision })
            })) as { ok: true; revision: number } | { ok: false; conflict: true; currentRevision: number } | { ok: false; persistenceFailed: true },
        recordDenial: (input, at) => {
            const reason = typeof input === "string" ? input : (input.reason ?? "unknown");
            const timestamp =
                typeof at === "number" ? new Date(at).toISOString() : typeof input === "object" && input !== null ? (input.timestamp ?? at) : at;
            const lastDenial = typeof input === "object" && input !== null ? { ...input, timestamp, reason } : { timestamp, reason };
            client.notify("record_concurrency_denial", { reason, lastDenial });
        },
        resetTelemetry: () => {
            client.notify("reset_concurrency_telemetry", {});
        },
        syncLocalSlots: (slotsBySession) => {
            client.notify("set_generation_subagent_slots", {
                generationId,
                slotsBySession
            });
        }
    });
    routerPersistence.setIsMain(false);
    routerPersistence.setRemoteHandlers({
        persistNow: async () => {
            const response = (await client.call("patch_routing_policy", {
                routingPolicy: ROUTING_POLICY.runtimeState(),
                persistNow: true
            })) as { ok?: boolean };
            if (!response?.ok) return false;
            const sectionResult = (await client.call("report_persisted_sections", {
                sections: collectPassThroughSections(),
                persistNow: true
            })) as { ok?: boolean };
            return sectionResult?.ok !== false;
        },
        schedulePersist: () => {
            client.notify("report_persisted_sections", {
                sections: collectPassThroughSections(),
                persistNow: false
            });
        }
    });
    return client;
}
