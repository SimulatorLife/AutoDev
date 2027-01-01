import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
    type AgentOccupancy,
    type AllocationCandidateStanding,
    type AllocationCandidateVerdict,
    type AllocationRoleVerdict,
    type ControlApiDiscoveredProviderModel,
    type ControlApiProviderCooldown,
    isHardLimitClass,
    isProviderRolePriority,
    isRecord,
    type ManagedTurnDenial,
    type ManagedTurnReservation,
    ManagedTurnReservations,
    type ObservedTurn,
    PROVIDER_ROLES,
    type ProviderAgentLimits,
    type ProviderModelDiscoveryStatus,
    type ProviderRole,
    type ProviderRoleAssignment,
    type RoleEligibilitySnapshot,
    type RouterAllocationReason,
    type RoutingPolicyState
} from "@simulatorlife/autodev-core";
import { parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { type AcpProviderId, resolveAcpProviderId } from "@simulatorlife/autodev-runtime/shared/acp-executors";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import {
    declaredDelegatedRoleNames,
    doesProviderDeliverRoleMcp,
    hasRoleContract,
    providerCapabilities,
    roleContract,
    SITE_NATIVE_MCP_SERVERS
} from "@simulatorlife/autodev-runtime/shared/execution-contract";
import {
    type ModelApiHost,
    modelApiHostsFor,
    type ModelApiSpec,
    parseModelApiSpec,
    resolveModelApiHost
} from "@simulatorlife/autodev-runtime/shared/model-api-providers";
import { COPILOT_DECLARED_MODEL_IDS } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import { canProviderRouteModel, providerModelRouteability } from "@simulatorlife/autodev-runtime/shared/provider-model-routeability";
import { isKeychainSecretName, resolveManagedSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { readPublishedGatewayRoles } from "../shared/local-admission.ts";
import { catalogEffortBlocker } from "../shared/model-catalog.ts";
import { providerRoutingUpdateSchema, type ProviderRoutingUpdateSettings } from "../shared/router-settings-contract.ts";
import { compareStrings } from "../shared/sorting.ts";
import { COOLDOWNS } from "./cooldown/index.ts";
import type { ManagedTransportReadiness } from "./managed-transport-readiness.ts";
import { QUOTA_POLL } from "./quota-poll.ts";
import { recordRouterAllocationDecision } from "./telemetry.ts";

const DEFAULT_ORCHESTRATOR_ALIAS = "autodev/orchestrator";

/**
Provider discovery status, projected from Core's canonical provider-model-discovery schema.
*/
export type ProviderDiscoveryStatus = ProviderModelDiscoveryStatus;

export interface ProviderRoute {
    provider: string;
    baseUrl: string;
    healthUrl?: string;
    envKey?: string | null;
    /**
  Maximum simultaneous requests for this provider; absent means unlimited.
  */
    maxConcurrentRequests?: number;
    /**
  Present for a model-API provider: one that serves only a model API and runs
  its turns in an operator-chosen host agent CLI.
  */
    modelApi?: ModelApiSpec;
}

/**
External operator links for one provider; each is an absolute https URL.
*/
export interface ProviderLinksConfig {
    usage?: string;
    documentation?: string;
}

/**
One provider's static integration metadata in `config/providers.jsonc`.
Carries only connection/route metadata and operator links — never static
models, model regexes, tiers, priority groups, or reasoning effort assignments.
*/
export interface ProviderRegistryEntry {
    baseUrl: string;
    healthUrl?: string;
    envKey?: string | null;
    maxConcurrentRequests?: number;
    modelApi?: ModelApiSpec;
    links?: ProviderLinksConfig;
}

export interface RoutingConfig {
    providers: Record<string, ProviderRegistryEntry>;
}

export interface Candidate extends ProviderRoute {
    model: string;
    reasoningEffort?: string | null;
}

/**
Structural session pin consumed by the canonical selection policy.
*/
export interface SessionSelectionPin {
    readonly sessionId: string;
    readonly role: string;
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort: string | null;
}

export class AllocationUnavailableError extends Error {
    override readonly name = "AllocationUnavailableError";
    readonly providerLimitReached: boolean;

    constructor(message: string, options: ErrorOptions & { readonly providerLimitReached?: boolean } = {}) {
        super(message, options);
        this.providerLimitReached = options.providerLimitReached === true;
    }
}

/**
A transport proved that no task was submitted and its executor settled.
*/
export class AllocationAttemptRejected extends Error {
    readonly candidate: Pick<Candidate, "provider" | "model">;
    /**
  Why the attempt was refused, in the shared allocation vocabulary, so the
  exclusion this rejection causes is reported with the reason that caused it
  rather than only with the fact that it happened.
  */
    readonly reason: Exclude<RouterAllocationReason, "selected">;

    constructor(
        candidate: Pick<Candidate, "provider" | "model">,
        cause: unknown,
        reason: Exclude<RouterAllocationReason, "selected"> = "already_attempted"
    ) {
        super(errorMessage(cause), { cause });
        this.name = "AllocationAttemptRejected";
        this.candidate = candidate;
        this.reason = reason;
    }
}

/**
The candidates a chain has already tried, and why each was left.

The exclusion is keyed by the provider/model pair and carries the reason and
the refusal's own words, so the next selection reports why *this* candidate
was skipped rather than only that it was skipped. A chain that excluded a candidate because the provider
refused it without doing the work and a chain that excluded it because it was
cooling down are different facts, and the diagnostics trail must be able to
tell them apart.
*/
export type ExcludedCandidates = ReadonlyMap<string, CandidateExclusion>;

interface CandidateExclusion {
    readonly reason: Exclude<RouterAllocationReason, "selected">;
    readonly detail: string;
}

/**
No candidate has been tried yet.
*/
export const NO_EXCLUDED_CANDIDATES: ExcludedCandidates = new Map();

/**
The provider-limit reason only applies to a known quota or rate limit.
*/
export function providerAllocationLimitReason(failureClass: string | null | undefined): "quota_exhausted" | "rate_limited" | null {
    if (isHardLimitClass(failureClass)) return "quota_exhausted";
    return failureClass === "rate_limit" || failureClass === "throttled" ? "rate_limited" : null;
}

export function isProviderAllocationLimitReason(reason: string): reason is "quota_exhausted" | "rate_limited" {
    return reason === "quota_exhausted" || reason === "rate_limited";
}

interface RoleAdmissionBlocker {
    readonly detail: string;
    readonly reason: "provider_ineligible" | "role_mcp_unavailable" | "candidate_unavailable";
}

interface CandidateAllocationBlocker {
    readonly detail: string;
    readonly cooldown?: ControlApiProviderCooldown;
    readonly reason: "quota_exhausted" | "rate_limited" | "cooling_down" | "reasoning_effort_unsupported" | "candidate_unavailable";
}

interface RejectedCandidate {
    readonly provider: string;
    readonly model: string;
    readonly detail: string;
}

/**
Why no candidate could serve, naming each distinct reason once per provider.

A provider that is cooling down refuses every model it lists for the same
reason, and one line per model buries the refusals that differ.
*/
function describeRejectedCandidates(rejected: readonly RejectedCandidate[]): string {
    return Map.groupBy(rejected, ({ provider, detail }) => JSON.stringify([provider, detail]))
        .values()
        .map((group) => {
            const { provider, model, detail } = group[0]!;
            return `${provider}${group.length === 1 ? `/${model}` : ` (${group.length} models)`}: ${detail}`;
        })
        .toArray()
        .join("; ");
}

export interface OrchestratorCandidate extends Candidate {
    reasoningEffort: string | null;
}

export interface RoutingRuntime {
    providerFailureStreak?: (provider: string) => number;
    liveProviderCount?: (provider: string) => number;
    quotaExclusion?: typeof QUOTA_POLL.exclusion;
    cooldown?: typeof COOLDOWNS.get;
    /**
    The roles the gateway publishes to remote clients, or `null` when unknown.
    */
    publishedGatewayRoles?: () => ReadonlySet<string> | null;
}

/**
A limit is either a positive integer or `null` for unlimited. Anything else —
a negative number, a float, a string — normalises to `null` rather than being
stored, so an unrecognised persisted value cannot become an active limit.
*/
function normaliseLimit(value: unknown): number | null {
    if (value === null || value === undefined || typeof value !== "number" || !Number.isFinite(value) || !Number.isSafeInteger(value) || value < 1)
        return null;
    return value;
}

/**
Why a provider/model route may not serve a role right now.

`provider_cannot_delegate` is a capability, not a switch: the provider is
enabled and ranked for the role, and no operator action can make it serve
that tier, because the orchestrator's whole job is delegating.

`provider_cannot_reach_role_mcp` is the same kind of fact about a named
role: the provider's transport cannot reach the role's MCP surface, so the
role's tools would be missing no matter how the provider is switched.
*/
export type RouteDisabledReason = "provider_disabled" | "model_disabled" | "provider_cannot_delegate" | "provider_cannot_reach_role_mcp";

/**
A capability a provider's transport has to offer to serve a turn.

`specialized_executor`: the Runtime launches the provider's own executable for
the turn, with its own isolated home and its own reserved capacity. A
specialized turn is not a delegation, so the requirement is stated as a
capability the execution contract declares rather than as the name of the
provider that currently qualifies.
*/
export type ProviderCapability = "specialized_executor";

/**
Which of a provider's operator-set agent limits refuses a new agent.
*/

export interface ManagedTurnAdmission {
    hasEligibleRoleCapacity(role: string, sessionId: string): Promise<boolean>;
    inspectRoleEligibility(role: string, sessionId: string): Promise<RoleEligibilitySnapshot>;
    /**
    The newest occupancy the shared authority published; null without it.
    */
    agentOccupancy(): AgentOccupancy | null;
    acquire(reservation: ManagedTurnReservation, transport?: "opencli" | "acp"): Promise<ManagedTurnDenial | null>;
    reportLifecycle(id: string, state: "started" | "stopped"): void;
    bindExecutor(id: string, existingId?: string): Promise<ManagedExecutorBinding>;
    release(id: string, isSettled: boolean, isSuccessful?: boolean): Promise<void>;
}

export interface ManagedExecutorBinding {
    readonly id: string;
    readonly receiptPath: string;
    registerSupervisor(pid: number): Promise<void>;
}

export interface ManagedTurnLease {
    readonly id: string;
    reportLifecycle(state: "started" | "stopped"): void;
    bindExecutor?(existingId?: string): Promise<ManagedExecutorBinding>;
    release(isSettled: boolean, isSuccessful?: boolean): Promise<void>;
}

export class ManagedTurnAdmissionDenied extends Error {
    readonly reason: ManagedTurnDenial;

    constructor(reason: ManagedTurnDenial) {
        super(reason);
        this.name = "ManagedTurnAdmissionDenied";
        this.reason = reason;
    }
}

export interface DiscoveredProviderModel extends ControlApiDiscoveredProviderModel {
    readonly provider: string;
}

const AUTODEV_ROLE_PATTERN = /^autodev\/([a-z0-9-]+)$/iu;
const ROUTING_MODEL_COLLATOR = new Intl.Collator();
/**
A provider's model, as one key: `<provider>/<model>`. Two providers may each
serve a model with the same id (Copilot and Codex both list `gpt-6-luna`), so
a model is identified by its provider and id together. Neither part may
contain `/`, so the key is unambiguous.
*/
const PERSISTED_PROVIDER_MODEL_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;

export function providerModelKey(provider: string, model: string): string {
    return `${provider}/${model}`;
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

/**
Read one persisted role assignment, or `null` when the stored value is not
one. Rejecting a malformed entry rather than coercing it keeps an unreadable
persisted value from becoming an active routing decision.
*/
function readRoleAssignment(value: unknown): ProviderRoleAssignment | null {
    if (!isRecord(value)) return null;
    const { priority } = value;
    if (!isProviderRolePriority(priority)) return null;
    const reasoningEffort = isNonEmptyString(value.reasoningEffort) ? value.reasoningEffort.trim() : null;
    return {
        priority,
        model: isNonEmptyString(value.model) ? value.model.trim() : null,
        ...(reasoningEffort && { reasoningEffort })
    };
}

function rawConfig(value: unknown): Record<string, unknown> {
    if (!isRecord(value)) throw new Error("Provider registry config must be an object.");
    return value;
}

const FORBIDDEN_STATIC_REGISTRY_KEYS = ["providerGroups", "roles", "orchestrator", "routes"] as const;
const ALLOWED_TOP_LEVEL_REGISTRY_KEYS: ReadonlySet<string> = new Set(["providers"]);
const ALLOWED_PROVIDER_ENTRY_KEYS: ReadonlySet<string> = new Set(["baseUrl", "healthUrl", "envKey", "maxConcurrentRequests", "modelApi", "links"]);
const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

const PROVIDER_LINK_KINDS = ["usage", "documentation"] as const;

function isHttpsUrl(value: unknown): boolean {
    if (!isNonEmptyString(value)) return false;
    try {
        return new URL(value).protocol === "https:";
    } catch {
        return false;
    }
}

function validateProviderLinks(provider: string, links: unknown): void {
    if (links === undefined) return;
    if (!isRecord(links)) throw new Error(`Provider registry entry '${provider}' links must be an object.`);
    for (const [key, value] of Object.entries(links)) {
        if (!(PROVIDER_LINK_KINDS as readonly string[]).includes(key))
            throw new Error(`Provider registry entry '${provider}' has unknown link '${key}'.`);
        if (!isHttpsUrl(value)) throw new Error(`Provider registry entry '${provider}' link '${key}' must be an https URL.`);
    }
}

/**
A model-API provider's declaration. Its turns run in a host agent CLI that is
handed only the provider's key, so the key's environment variable is required.
*/
function validateProviderModelApi(provider: string, rawEntry: Record<string, unknown>): ModelApiSpec | null {
    if (rawEntry.modelApi === undefined) return null;
    const modelApi = parseModelApiSpec(provider, rawEntry.modelApi);
    if (!isNonEmptyString(rawEntry.envKey)) {
        throw new Error(`Provider registry entry '${provider}' is a model-API provider and must name its credential envKey.`);
    }
    return modelApi;
}

function validateProviderEntry(provider: string, rawEntry: unknown): ProviderRegistryEntry {
    if (!PROVIDER_ID_PATTERN.test(provider)) {
        throw new Error(`Provider registry entry '${provider}' has an invalid provider ID.`);
    }
    if (!isRecord(rawEntry)) throw new Error(`Provider registry entry '${provider}' must be an object.`);
    if ("models" in rawEntry) {
        throw new Error(`Provider registry entry '${provider}' must not define static models; models are discovered automatically.`);
    }
    if ("pattern" in rawEntry) {
        throw new Error(`Provider registry entry '${provider}' must not define static model regex 'pattern'; routeability is adapter-owned.`);
    }
    for (const key of Object.keys(rawEntry)) {
        if (!ALLOWED_PROVIDER_ENTRY_KEYS.has(key)) {
            throw new Error(`Provider registry entry '${provider}' contains unknown or dynamic key '${key}'.`);
        }
    }
    if (!isNonEmptyString(rawEntry.baseUrl)) {
        throw new Error(`Provider registry entry '${provider}' must define a non-empty baseUrl.`);
    }
    if (rawEntry.healthUrl !== undefined && !isNonEmptyString(rawEntry.healthUrl)) {
        throw new Error(`Provider registry entry '${provider}' healthUrl must be a non-empty string.`);
    }
    if (rawEntry.envKey !== undefined && rawEntry.envKey !== null && !isNonEmptyString(rawEntry.envKey)) {
        throw new Error(`Provider registry entry '${provider}' envKey must be a non-empty string or null.`);
    }
    if (
        rawEntry.maxConcurrentRequests !== undefined &&
        (typeof rawEntry.maxConcurrentRequests !== "number" ||
            !Number.isSafeInteger(rawEntry.maxConcurrentRequests) ||
            rawEntry.maxConcurrentRequests < 1)
    ) {
        throw new Error(`Provider registry entry '${provider}' maxConcurrentRequests must be a positive integer.`);
    }
    validateProviderLinks(provider, rawEntry.links);
    const modelApi = validateProviderModelApi(provider, rawEntry);
    return {
        baseUrl: rawEntry.baseUrl.trim(),
        ...(rawEntry.healthUrl !== undefined && { healthUrl: rawEntry.healthUrl.trim() }),
        ...(rawEntry.envKey !== undefined && { envKey: rawEntry.envKey === null ? null : rawEntry.envKey.trim() }),
        ...(rawEntry.maxConcurrentRequests !== undefined && { maxConcurrentRequests: rawEntry.maxConcurrentRequests }),
        ...(modelApi && { modelApi }),
        ...(rawEntry.links !== undefined && { links: rawEntry.links as ProviderLinksConfig })
    };
}

function validateProvidersBlock(providers: Record<string, unknown>): Record<string, ProviderRegistryEntry> {
    const entries = Object.entries(providers);
    if (entries.length === 0) throw new Error("Provider registry must define at least one provider.");
    const validated: Record<string, ProviderRegistryEntry> = {};
    for (const [provider, rawEntry] of entries) {
        validated[provider] = validateProviderEntry(provider, rawEntry);
    }
    return validated;
}

export function validateRoutingConfig(value: unknown): RoutingConfig {
    const config = rawConfig(value);
    for (const key of FORBIDDEN_STATIC_REGISTRY_KEYS) {
        if (Object.hasOwn(config, key)) {
            throw new Error(`Provider registry must not define static '${key}'; dynamic operator policy is owned by Runtime.`);
        }
    }
    for (const key of Object.keys(config)) {
        if (!ALLOWED_TOP_LEVEL_REGISTRY_KEYS.has(key)) {
            throw new Error(`Provider registry contains unknown top-level key '${key}'.`);
        }
    }
    if (!isRecord(config.providers)) throw new Error("Provider registry requires a providers object.");
    return {
        providers: validateProvidersBlock(config.providers)
    };
}

function resolveConfigPath(environment: NodeJS.ProcessEnv): string {
    const explicit = environment.CODEX_ROUTER_CONFIG_FILE?.trim();
    if (explicit) return explicit;
    const repositoryRoot = resolveRuntimeSourceRoot(import.meta.dirname, environment.AUTODEV_REPO_ROOT);
    const repositorySource = path.join(repositoryRoot, "config", "providers.jsonc");
    if (existsSync(repositorySource)) return repositorySource;
    const installedSource = path.join(environment.CODEX_HOME ?? path.join(environment.HOME ?? process.cwd(), ".codex"), "providers.jsonc");
    if (existsSync(installedSource)) return installedSource;
    return repositorySource;
}

export function loadRoutingConfig(environment: NodeJS.ProcessEnv = process.env): { file: string; config: RoutingConfig } {
    const file = resolveConfigPath(environment);
    const parsed = parseJsoncObject(readFileSync(file, "utf8"), file);
    return {
        file,
        config: validateRoutingConfig(parsed)
    };
}

function buildRoutes(config: RoutingConfig, environment: NodeJS.ProcessEnv): ProviderRoute[] {
    return Object.entries(config.providers).map(([provider, entry]) => ({
        provider,
        baseUrl: provider === "codex" && environment.CODEX_ROUTER_GPT_BASE_URL ? environment.CODEX_ROUTER_GPT_BASE_URL : entry.baseUrl,
        ...(entry.healthUrl !== undefined && { healthUrl: entry.healthUrl }),
        ...(entry.envKey !== undefined && { envKey: entry.envKey }),
        ...(entry.maxConcurrentRequests !== undefined && {
            maxConcurrentRequests: entry.maxConcurrentRequests
        }),
        ...(entry.modelApi && { modelApi: entry.modelApi })
    }));
}

/**
Bounded counts of provider Runtime overrides cleared by
`RoutingPolicy.resetProviderOverrides`, reported to the Control API audit
trail in place of replaying the (potentially large) cleared state.
*/
export interface ProviderOverrideResetCounts {
    readonly roleAssignments: number;
    readonly disabledProviders: number;
    readonly disabledModels: number;
    readonly providerLimits: number;
    readonly providerHosts: number;
    readonly agentModels: number;
}

export class RoutingPolicy {
    private runtime: RoutingRuntime;
    private readonly readGatewayRoles: () => ReadonlySet<string> | null;
    private isApplyingRemoteSync = false;
    private mutationListener: ((state: RoutingPolicyState) => void) | null = null;
    /**
  Per-provider, per-role priority and model. A provider absent from this map
  has never been configured for a role, which is a different answer from
  having been configured as `disabled` — the first is unobserved, the second
  is a decision the operator made.
  */
    private readonly roleAssignments = new Map<string, Partial<Record<ProviderRole, ProviderRoleAssignment>>>();
    private readonly disabledProviders = new Set<string>();
    private readonly disabledModels = new Set<string>();
    private readonly discoveredProviderModels = new Map<string, Map<string, DiscoveredProviderModel>>();
    private readonly discoveryStatus = new Map<string, ProviderDiscoveryStatus>();
    private readonly exhaustiveModelListings = new Set<string>();
    private readonly disabledAgentRoles = new Set<string>();
    private readonly agentEnablementRevisions = new Map<string, number>();
    private readonly providerLimits = new Map<string, ProviderAgentLimits>();
    /**
  The host agent CLI the operator chose per model-API provider.
  */
    private readonly providerHosts = new Map<string, string>();
    private observedTurns: () => readonly ObservedTurn[] = () => [];
    private readonly localManagedTurns = new ManagedTurnReservations(() => ({ active: this.observedTurns(), isComplete: true }));
    private managedTurnAdmission: ManagedTurnAdmission | null = null;
    private managedTransportReadiness: ManagedTransportReadiness | null = null;
    /**
  Per-provider, per-agent-role model preference. Agent roles that share a
  tier share its model; an entry here lets one of them (an explorer, say)
  run a different model of the same provider than its siblings.
  */
    private readonly agentModels = new Map<string, Record<string, string>>();
    private readonly catalogRepositoryRoot: string | undefined;
    readonly config: RoutingConfig;
    readonly routes: readonly ProviderRoute[];
    readonly configFile: string;

    constructor(
        config: RoutingConfig,
        configFile: string,
        options: { readonly environment?: NodeJS.ProcessEnv; readonly runtime?: RoutingRuntime } = {}
    ) {
        const { environment = process.env, runtime = {} } = options;
        this.config = config;
        this.routes = buildRoutes(config, environment);
        this.configFile = configFile;
        this.catalogRepositoryRoot =
            options.environment && options.environment !== process.env ? options.environment.AUTODEV_REPO_ROOT?.trim() || undefined : undefined;
        const codexHome = environment.CODEX_HOME?.trim() || path.join(environment.HOME?.trim() || homedir(), ".codex");
        this.runtime = runtime;
        this.readGatewayRoles = () => readPublishedGatewayRoles(codexHome);
    }

    private applyProviderEnablement(key: string, isEnabled: boolean): boolean {
        if (this.isProviderEnabled(key) === isEnabled) return false;
        if (isEnabled) this.disabledProviders.delete(key);
        else this.disabledProviders.add(key);
        return true;
    }

    private applyProviderScopeSettings(
        key: string,
        scope: ProviderRole,
        priority: ProviderRoleAssignment["priority"] | undefined,
        model: string | null | undefined,
        reasoningEffort: string | null | undefined
    ): boolean {
        const current = this.assignmentFor(key, scope);
        const nextPriority = priority ?? current?.priority ?? "auto";
        let nextModel = current?.model ?? null;
        if (model !== undefined) nextModel = model === null ? null : model.trim();
        let nextEffort = current?.reasoningEffort;
        if (reasoningEffort === null) nextEffort = undefined;
        else if (reasoningEffort !== undefined) nextEffort = reasoningEffort.trim();

        if (current?.priority === nextPriority && (current?.model ?? null) === nextModel && current?.reasoningEffort === nextEffort) {
            return false;
        }

        this.roleAssignments.set(key, {
            ...this.roleAssignments.get(key),
            [scope]: {
                priority: nextPriority,
                model: nextModel,
                ...(nextEffort && { reasoningEffort: nextEffort })
            }
        });
        return true;
    }

    private applyNamedAgentModel(key: string, agentRole: string, model: string | null): boolean {
        const currentModel = this.agentModelFor(key, agentRole);
        const nextModel = model === null ? undefined : model.trim();
        if (currentModel === nextModel) return false;

        const currentModels = this.agentModels.get(key);
        const nextModels =
            nextModel === undefined
                ? Object.fromEntries(Object.entries(currentModels ?? {}).filter(([role]) => role !== agentRole))
                : { ...currentModels, [agentRole]: nextModel };
        if (Object.keys(nextModels).length === 0) this.agentModels.delete(key);
        else this.agentModels.set(key, nextModels);
        return true;
    }

    private emitMutation(): void {
        if (!this.isApplyingRemoteSync) {
            this.mutationListener?.(this.runtimeState());
        }
    }

    private providerKey(provider: string): string {
        return provider.toLowerCase().trim();
    }

    /**
  Rebuild agent-role models; a malformed entry is skipped, not defaulted.
  */
    private restoreAgentModels(raw: unknown): void {
        if (!isRecord(raw)) return;
        for (const [provider, models] of Object.entries(raw)) {
            if (!isRecord(models)) continue;
            for (const [role, model] of Object.entries(models)) {
                if (isNonEmptyString(model)) this.setAgentModel(provider, role, model);
            }
        }
    }

    /**
  Rebuild role assignments from persisted state. A provider or role whose
  persisted entry is malformed is skipped rather than restored as a default,
  because an unreadable value is not the same as an operator's decision to
  leave the role at priority 1.
  */
    private restoreRoleAssignments(raw: unknown): void {
        if (!isRecord(raw)) return;
        for (const [provider, assignments] of Object.entries(raw)) {
            if (typeof provider !== "string" || !Object.hasOwn(this.config.providers, this.providerKey(provider)) || !isRecord(assignments)) continue;
            for (const role of PROVIDER_ROLES) {
                const assignment = readRoleAssignment(assignments[role]);
                if (assignment) this.setProviderAssignment(provider, role, assignment);
            }
        }
    }

    private restoreDisabledModels(raw: unknown): void {
        if (!Array.isArray(raw)) return;
        for (const key of raw) {
            // Model enablement survives provider-list outages and router restarts.
            // It is harmless to retain a disabled unknown model: routing still
            // requires a configured or currently listed provider model.
            if (typeof key === "string" && PERSISTED_PROVIDER_MODEL_KEY_PATTERN.test(key)) this.disabledModels.add(key);
        }
    }

    private restoreDisabledAgentRoles(raw: unknown): void {
        if (!Array.isArray(raw)) return;
        for (const role of raw) {
            if (this.agentModelAlias(role)) this.disabledAgentRoles.add((role as string).trim().toLowerCase());
        }
    }

    private restoreAgentEnablementRevisions(raw: unknown): void {
        if (!isRecord(raw)) return;
        for (const [role, revision] of Object.entries(raw)) {
            const canonicalRole = role.trim().toLowerCase();
            if (this.agentModelAlias(canonicalRole) !== null && Number.isSafeInteger(revision) && (revision as number) >= 0)
                this.agentEnablementRevisions.set(canonicalRole, revision as number);
        }
    }

    private restoreDisabledProviders(raw: unknown): void {
        if (!Array.isArray(raw)) return;
        for (const provider of raw) {
            if (typeof provider === "string" && Object.hasOwn(this.config.providers, this.providerKey(provider)))
                this.disabledProviders.add(this.providerKey(provider));
        }
    }

    private restoreProviderHosts(raw: unknown): void {
        if (!isRecord(raw)) return;
        for (const [provider, host] of Object.entries(raw)) {
            if (typeof host !== "string") continue;
            const key = this.providerKey(provider);
            const modelApi = this.modelApiFor(key);
            // A host that is no longer registered for the provider's protocol
            // is dropped, so the provider falls back to its default host.
            if (modelApi && modelApiHostsFor(modelApi.api).some((candidate) => candidate.id === host)) this.providerHosts.set(key, host);
        }
    }

    private restoreProviderLimits(raw: unknown): void {
        if (!isRecord(raw)) return;
        for (const [provider, limits] of Object.entries(raw)) {
            if (typeof provider !== "string" || !isRecord(limits)) continue;
            this.setProviderLimits(provider, {
                perSession: (limits.perSession as number | null | undefined) ?? null,
                acrossSessions: (limits.acrossSessions as number | null | undefined) ?? null
            });
        }
    }

    /**
  The assignment that governs a provider for one kind of traffic: the
  orchestrator's for the orchestrator, the subagent's for every tier a
  subagent runs in. One assignment governs both the rank and the
  enablement, so the two cannot disagree.
  */
    private governingAssignment(provider: string, role: ProviderRole): ProviderRoleAssignment | undefined {
        return this.assignmentFor(provider, role === "orchestrator" ? "orchestrator" : "subagent");
    }

    private providerIntentMismatch(
        provider: string,
        constraints: { readonly provider?: string; readonly capability?: ProviderCapability }
    ): string | null {
        if (constraints.provider !== undefined && provider !== constraints.provider) return "the provider does not match the requested provider";
        if (constraints.capability !== undefined && this.providerCapabilityReason(provider, constraints.capability) !== null)
            return "does not match the requested execution constraints";
        return null;
    }

    private isCandidateIntentMatched(
        candidate: Pick<Candidate, "provider" | "model">,
        constraints: {
            readonly provider?: string;
            readonly model?: string;
            readonly capability?: ProviderCapability;
        }
    ): boolean {
        return (
            this.providerIntentMismatch(candidate.provider, constraints) === null &&
            (constraints.model === undefined || candidate.model === constraints.model)
        );
    }

    private quotaExclusion(candidate: Pick<Candidate, "provider" | "model">, now: number): ReturnType<typeof QUOTA_POLL.exclusion> {
        return this.runtime.quotaExclusion ? this.runtime.quotaExclusion(candidate, now) : QUOTA_POLL.exclusion(candidate, now);
    }

    private requestCooldownBlocker(provider: string, model: string | null, now: number): CandidateAllocationBlocker | null {
        const cooldown = this.runtime.cooldown ? this.runtime.cooldown(provider, now, model) : COOLDOWNS.get(provider, now, model);
        if (!cooldown) return null;
        const evidence = COOLDOWNS.describe(cooldown, now);
        return {
            detail:
                cooldown.failureClass === "model_unavailable"
                    ? (cooldown.detail ?? "model selection unavailable")
                    : `cooling down after ${evidence.failureClass ?? "an unclassified failure"} until ${evidence.until}`,
            reason: providerAllocationLimitReason(cooldown.failureClass) ?? "cooling_down",
            cooldown: evidence
        };
    }

    /**
  A listing may prove an allocated model absent. A model-API provider
  additionally needs a current observation because its discovery registers
  the account's models with the host agent CLI; a stale preference cannot
  prove that registration.
  */
    private modelListingBlocker(provider: string, model: string): string | null {
        const key = this.providerKey(provider);
        const isModelApi = this.modelApiFor(key) !== null;
        if (isModelApi && this.providerDiscoveryStatus(key) !== "observed") {
            return "model discovery and host registration are not currently confirmed";
        }
        if ((isModelApi || this.exhaustiveModelListings.has(key)) && this.discoveredProviderModels.get(key)?.has(model) !== true) {
            return `the provider's current model listing does not offer '${model}'`;
        }
        return null;
    }

    private evaluateAllocationCandidate(
        candidate: Candidate,
        role: string,
        isIntentMatched: boolean,
        excluded: ExcludedCandidates,
        now: number
    ):
        | {
              readonly eligible: boolean;
              readonly blocker: null;
              readonly reason: "selected";
          }
        | {
              readonly eligible: boolean;
              readonly blocker: string;
              readonly reason: Exclude<RouterAllocationReason, "selected">;
              readonly cooldown?: ControlApiProviderCooldown;
          } {
        if (!isIntentMatched)
            return {
                eligible: false,
                blocker: "does not match the requested execution constraints",
                reason: "intent_mismatch"
            };
        if (!this.providerReachesRoleMcp(candidate.provider, role))
            return {
                eligible: false,
                blocker: `cannot reach the MCP surface of role '${role}'`,
                reason: "role_mcp_unavailable"
            };
        const listingBlocker = this.modelListingBlocker(candidate.provider, candidate.model);
        if (listingBlocker)
            return {
                eligible: false,
                blocker: listingBlocker,
                reason: "candidate_unavailable"
            };
        const exclusion = excluded.get(providerModelKey(candidate.provider, candidate.model));
        if (exclusion !== undefined)
            return {
                eligible: true,
                blocker: exclusion.detail,
                reason: exclusion.reason
            };

        const blocker = this.allocationBlocker(candidate, now);
        if (!blocker) return { eligible: true, blocker: null, reason: "selected" };
        return {
            eligible: true,
            blocker: blocker.detail,
            reason: blocker.reason,
            ...(blocker.cooldown && { cooldown: blocker.cooldown })
        };
    }

    /**
  The model a provider would serve a role with, if explicitly configured or
  discoverable. An excluded provider still carries its configured preference,
  naming what the operator would have to switch back on.
  */
    private excludedProviderModel(provider: string, scope: ProviderRole, agentRole: string | null = null): string | null {
        return (agentRole ? this.agentModelFor(provider, agentRole) : undefined) ?? this.governingAssignment(provider, scope)?.model ?? null;
    }

    private recordConfiguredProviderExclusions(scope: ProviderRole, role: string): void {
        for (const { provider } of this.excludedProviders(scope)) {
            const model = this.excludedProviderModel(provider, scope, role === "orchestrator" ? null : role);
            recordRouterAllocationDecision({
                provider,
                model: model ?? null,
                role,
                outcome: "excluded",
                reason: "provider_ineligible"
            });
        }
    }

    private selectPinnedCandidate(pinned: SessionSelectionPin, role: string, scope: ProviderRole): Candidate {
        const { sessionId, provider, model, reasoningEffort } = pinned;
        const recordExcluded = (reason: Exclude<RouterAllocationReason, "selected">): void => {
            recordRouterAllocationDecision({
                provider,
                model,
                role,
                outcome: "excluded",
                reason
            });
        };
        if (pinned.role !== role) {
            recordExcluded("pinned_session_conflict");
            throw new Error(`Session ${sessionId} is pinned to role '${pinned.role}' and cannot switch to '${role}'.`);
        }
        const disabledReason = this.routeDisabledReason(pinned, scope);
        if (disabledReason === "model_disabled") {
            recordExcluded("candidate_unavailable");
            throw new Error(`Pinned model '${model}' on '${provider}' is disabled for session ${sessionId}.`);
        }
        const route = this.providerRoute(provider);
        const isRanked = this.effectiveProviderGroups(scope).some((group) => group.includes(provider));
        if (!route || disabledReason !== null || !isRanked) {
            recordExcluded("provider_ineligible");
            throw new Error(`Pinned provider '${provider}' is no longer eligible for session ${sessionId} (${role}).`);
        }
        if (!this.providerReachesRoleMcp(provider, role)) {
            recordExcluded("role_mcp_unavailable");
            throw new Error(`Pinned provider '${provider}' is no longer eligible for session ${sessionId} (${role}).`);
        }
        const listingBlocker = this.modelListingBlocker(provider, model);
        if (listingBlocker) {
            recordExcluded("candidate_unavailable");
            throw new AllocationUnavailableError(
                `Pinned model '${model}' on '${provider}' is unavailable for session ${sessionId}: ${listingBlocker}.`
            );
        }
        const blocked = this.allocationBlocker({ provider, model, reasoningEffort });
        if (blocked) {
            recordExcluded(blocked.reason);
            throw new AllocationUnavailableError(
                `Pinned provider '${provider}' is ${blocked.detail}; start a new session instead of hopping mid-session.`,
                { providerLimitReached: isProviderAllocationLimitReason(blocked.reason) }
            );
        }
        recordRouterAllocationDecision({
            provider,
            model,
            role,
            outcome: "selected",
            reason: "selected"
        });
        return { ...route, model, reasoningEffort };
    }

    /**
    Why a servable candidate cannot serve the role, or null when it can.
    */
    private servableCandidateBlocker(provider: string, role: string, scope: ProviderRole): string | null {
        if (!this.providerReachesRoleMcp(provider, role)) {
            return `its transport cannot reach the MCP surface of role '${role}'`;
        }
        const explicitModel =
            (role === "orchestrator" ? undefined : this.agentModelFor(provider, role)) ?? this.governingAssignment(provider, scope)?.model ?? null;
        if (explicitModel === null) {
            const status = this.providerDiscoveryStatus(provider);
            if (status === "stale") return "model discovery is stale";
            if (this.automaticModelsForProvider(provider).length === 0) return "no discovered models available";
            return null;
        }
        if (!this.isModelEnabled(provider, explicitModel)) return `its model ${explicitModel} is disabled`;
        const route = this.providerRoute(provider);
        if (!route || !canProviderRouteModel(route.provider, explicitModel)) return `its model ${explicitModel} is not routeable`;
        return null;
    }

    private unavailableCandidateDetails(scope: ProviderRole, role: string): string {
        const blockers = this.scopeServingBlockers(scope);
        const excluded = this.excludedProviders(scope);
        const reasons = new Map(excluded.map(({ provider, reason }) => [provider, reason]));
        for (const provider of blockers.disabled) {
            if (!reasons.has(provider)) reasons.set(provider, "disabled");
        }
        for (const provider of blockers.cannotDelegate) {
            reasons.set(provider, "delegation unavailable");
        }
        const genericReason = "no eligible model or execution transport";
        for (const provider of blockers.servable) {
            if (reasons.has(provider)) continue;
            const blocker = this.servableCandidateBlocker(provider, role, scope);
            if (blocker) {
                reasons.set(provider, blocker);
                continue;
            }
            reasons.set(provider, genericReason);
        }
        return Array.from(reasons, ([provider, reason]) => `${provider}: ${reason}`).join("; ");
    }

    /**
  The policy's verdict for every candidate of a role.

  This is the same computation the selection path performs, so the verdict
  an operator reads is the verdict the policy reached: a candidate the
  verdict calls `excluded` is one the policy would refuse, and the reason
  is the reason it would give. Reading it records nothing, so asking for
  the verdict does not report an allocation.

  The order is deterministic rather than shuffled, because a verdict an
  operator reads must not change from one read to the next. Within one
  priority band the policy shuffles its candidates to spread the load, so
  the verdict marks every usable candidate of the best band `preferred`
  instead of naming one the next draw may not pick.
  */
    private evaluateAllocationVerdictCandidates(
        role: string,
        candidates: readonly Candidate[],
        constraints: {
            readonly provider?: string;
            readonly model?: string;
            readonly capability?: ProviderCapability;
        },
        excluded: ExcludedCandidates,
        now: number
    ): Map<string, AllocationCandidateStanding> {
        const evaluated = new Map<string, AllocationCandidateStanding>();
        for (const candidate of candidates) {
            const existing = evaluated.get(candidate.provider);
            // If this provider already has an available candidate, keep it;
            // otherwise let a later discovered model on the same provider succeed.
            if (existing && existing.status === "available") continue;
            const decision = this.evaluateAllocationCandidate(candidate, role, this.isCandidateIntentMatched(candidate, constraints), excluded, now);
            const verdict: AllocationCandidateStanding = {
                provider: candidate.provider,
                model: candidate.model,
                status: decision.blocker === null ? "available" : "excluded",
                reason: decision.blocker === null ? null : decision.reason,
                detail: decision.blocker,
                ...(decision.blocker !== null && decision.cooldown && { cooldown: decision.cooldown })
            };
            if (!existing || verdict.status === "available") {
                evaluated.set(candidate.provider, verdict);
            }
        }
        return evaluated;
    }

    private completeAllocationVerdicts(
        scope: ProviderRole,
        role: string,
        evaluated: ReadonlyMap<string, AllocationCandidateStanding>,
        constraints: { readonly provider?: string; readonly model?: string; readonly capability?: ProviderCapability },
        now: number
    ): AllocationCandidateStanding[] {
        // The verdict includes providers that never reached the candidate chain,
        // so disabled and otherwise ineligible providers have an explanation.
        const universe = this.providerIds();
        const ranked = new Set(this.effectiveProviderGroups(scope).flat());
        const orderedProviders = [...this.effectiveProviderGroups(scope).flat(), ...universe.filter((provider) => !ranked.has(provider))];
        const configured = this.excludedProviders(scope);
        const blockers = this.scopeServingBlockers(scope);
        return orderedProviders.map((provider) => {
            const candidate = evaluated.get(provider);
            if (candidate) return candidate;
            const model = this.excludedProviderModel(provider, scope, role === "orchestrator" ? null : role);
            const intentMismatch = this.providerIntentMismatch(provider, constraints);
            if (intentMismatch) return { provider, model, status: "excluded", reason: "intent_mismatch", detail: intentMismatch };
            const disabled = blockers.disabled.includes(provider);
            const cannotDelegate = blockers.cannotDelegate.includes(provider);
            const detail =
                configured.find((entry) => entry.provider === provider)?.reason ??
                (disabled
                    ? "the provider is switched off"
                    : cannotDelegate
                      ? "it cannot delegate"
                      : constraints.model === undefined
                        ? this.providerDiscoveryStatus(provider) === "stale"
                            ? "model discovery is stale"
                            : "no discovered models available"
                        : "the requested model is not eligible");
            // Discovery and provider-wide request quota are independent. A
            // missing model cannot certify model-specific quota, but a known
            // provider-wide hard limit still blocks every future model here.
            const providerLimit =
                !disabled && !cannotDelegate && model === null && constraints.model === undefined
                    ? this.requestCooldownBlocker(provider, null, now)
                    : null;
            const hardLimit = providerLimit && isProviderAllocationLimitReason(providerLimit.reason) ? providerLimit : null;
            return {
                provider,
                model: constraints.model ?? model,
                status: "excluded",
                reason: disabled || cannotDelegate ? "provider_ineligible" : (hardLimit?.reason ?? "candidate_unavailable"),
                detail: hardLimit ? `${hardLimit.detail}; ${detail}` : detail,
                ...(hardLimit?.cooldown && { cooldown: hardLimit.cooldown })
            };
        });
    }

    /**
  Report one candidate's decision, unless the chain already reported it.

  A candidate the chain already tried was excluded when it was tried, and
  the exclusion was reported then. Reporting it again here would be the same
  fact twice.
  */
    private recordCandidateDecision(
        candidate: Candidate,
        role: string,
        decision: {
            readonly blocker: string | null;
            readonly reason: RouterAllocationReason;
        },
        excluded: ExcludedCandidates
    ): void {
        if (excluded.has(providerModelKey(candidate.provider, candidate.model))) return;
        recordRouterAllocationDecision({
            provider: candidate.provider,
            model: candidate.model,
            role,
            outcome: decision.blocker ? "excluded" : "selected",
            reason: decision.reason
        });
    }

    private providerScopeCandidates(provider: string, scope: ProviderRole, agentRole: string | null): Candidate[] {
        if (!this.canProviderServeRole(provider, scope)) return [];
        const route = this.providerRoute(provider);
        if (!route) return [];
        const assignment = this.governingAssignment(provider, scope);
        const explicitModel = (agentRole ? this.agentModelFor(provider, agentRole) : undefined) ?? assignment?.model ?? null;
        const configuredEffort = assignment?.reasoningEffort ?? null;

        if (explicitModel !== null) {
            if (!this.isModelEnabled(provider, explicitModel) || !canProviderRouteModel(route.provider, explicitModel)) return [];
            return [{ ...route, model: explicitModel, ...(configuredEffort !== null && { reasoningEffort: configuredEffort }) }];
        }

        return this.automaticModelsForProvider(provider).map((model) => ({
            ...route,
            model,
            ...(configuredEffort !== null && { reasoningEffort: configuredEffort })
        }));
    }

    /**
  Resolve an explicit model constraint against eligible providers.
  Never guesses between overlapping providers for an unqualified model name.
  */
    private resolveExplicitModelCandidates(
        scope: ProviderRole,
        role: string,
        constraints: { readonly provider?: string; readonly model?: string; readonly capability?: ProviderCapability }
    ): Candidate[] | null {
        if (constraints.model === undefined) return null;
        const requestedModel = constraints.model.trim();
        if (!requestedModel) return [];

        if (constraints.provider !== undefined) {
            const provider = this.providerKey(constraints.provider);
            const route = this.providerRoute(provider);
            if (
                !route ||
                !this.canProviderServeRole(provider, scope) ||
                !canProviderRouteModel(route.provider, requestedModel) ||
                !this.isModelEnabled(provider, requestedModel)
            ) {
                return [];
            }
            const effort = this.governingAssignment(provider, scope)?.reasoningEffort ?? null;
            return [{ ...route, model: requestedModel, ...(effort !== null && { reasoningEffort: effort }) }];
        }

        const claimingProviders: string[] = [];
        const selectableCandidates: Candidate[] = [];
        const providers = this.providerPriority(scope, () => 0);
        for (const provider of providers) {
            const route = this.providerRoute(provider);
            if (!route || !canProviderRouteModel(route.provider, requestedModel) || !this.isModelEnabled(provider, requestedModel)) {
                continue;
            }
            const explicit =
                (role === "orchestrator" ? undefined : this.agentModelFor(provider, role)) ??
                this.governingAssignment(provider, scope)?.model ??
                null;
            const isExplicit = explicit === requestedModel;
            const isFreshListed = this.automaticModelsForProvider(provider).includes(requestedModel);
            const isKnownInDiscovery = this.discoveredProviderModels.get(provider)?.get(requestedModel)?.routeability.status === "supported";
            if (!isExplicit && !isFreshListed && !isKnownInDiscovery) continue;
            claimingProviders.push(provider);
            if (!isExplicit && !isFreshListed) continue;
            const effort = this.governingAssignment(provider, scope)?.reasoningEffort ?? null;
            selectableCandidates.push({ ...route, model: requestedModel, ...(effort !== null && { reasoningEffort: effort }) });
        }

        if (claimingProviders.length > 1) {
            throw new AllocationUnavailableError(
                `Model '${requestedModel}' is ambiguous across multiple providers (${claimingProviders.sort(compareStrings).join(", ")}); specify an explicit provider.`
            );
        }
        return selectableCandidates;
    }

    /**
  Move an enabled preferred provider to the front; the rest keep their order.
  */
    private preferProvider<T extends Candidate>(candidates: T[], preferred: string | null, role: ProviderRole): T[] {
        if (!preferred || !this.isProviderEnabledForRole(preferred, role)) return candidates;
        const index = candidates.findIndex((candidate) => candidate.provider === preferred);
        if (index <= 0) return candidates;
        return [candidates[index]!, ...candidates.slice(0, index), ...candidates.slice(index + 1)];
    }

    setManagedTransportReadiness(readiness: ManagedTransportReadiness | null): void {
        this.managedTransportReadiness = readiness;
    }

    async refreshManagedTransportReadiness(provider?: string): Promise<void> {
        await this.managedTransportReadiness?.refresh(
            this.routes.filter((route) => this.isProviderEnabled(route.provider) && (provider === undefined || provider === route.provider))
        );
    }

    /**
    The turns users started themselves, for a Router that admits its own managed turns.
    */
    setObservedTurns(observedTurns: () => readonly ObservedTurn[]): void {
        this.observedTurns = observedTurns;
    }

    setManagedTurnAdmission(admission: ManagedTurnAdmission): void {
        this.managedTurnAdmission = admission;
    }

    /**
    Read-only readiness for a fresh role turn. In managed deployments the
    ingress owns the current policy and all cross-generation reservations.
    No capacity is reserved by this observation.
    */
    async hasEligibleRoleCapacity(role: string, sessionId: string): Promise<boolean> {
        if (this.managedTurnAdmission) return this.managedTurnAdmission.hasEligibleRoleCapacity(role, sessionId);
        const verdict = await this.inspectRoleEligibility(role, sessionId);
        return verdict.capacityAvailable;
    }

    async inspectRoleEligibility(role: string, sessionId: string): Promise<RoleEligibilitySnapshot> {
        if (this.managedTurnAdmission) return this.managedTurnAdmission.inspectRoleEligibility(role, sessionId);
        await this.refreshManagedTransportReadiness();
        return this.inspectLocalRoleEligibility(role, sessionId, this.localManagedTurns);
    }

    /**
    What holds provider capacity now, as the authority that admits new managed
    turns counts it; null while that authority cannot be read.
    */
    agentOccupancy(): AgentOccupancy | null {
        return this.managedTurnAdmission ? this.managedTurnAdmission.agentOccupancy() : this.localManagedTurns.occupancy();
    }

    hasLocalRoleCapacity(role: string, sessionId: string, reservations: ManagedTurnReservations): boolean {
        return this.inspectLocalRoleEligibility(role, sessionId, reservations).capacityAvailable;
    }

    inspectLocalRoleEligibility(role: string, sessionId: string, reservations: ManagedTurnReservations): RoleEligibilitySnapshot {
        const now = Date.now();
        const subject = randomUUID();
        // A provider without a free slot refuses the turn, and allocation moves
        // on as it would from any other refusal; the verdict says the same.
        const refused = new Map<string, CandidateExclusion>();
        const didRefuse = ({ provider, model, status }: AllocationRoleVerdict["candidates"][number]): boolean => {
            if (status === "excluded" || model === null) return false;
            const blocker = this.roleAdmissionBlocker(role, { provider, model });
            const denial = reservations.denial({ id: subject, owner: "readiness", provider, model, subject, sessionId }, this.limitsFor(provider));
            if (blocker) refused.set(providerModelKey(provider, model), blocker);
            else if (denial && denial !== "session_turn_in_progress")
                refused.set(providerModelKey(provider, model), {
                    reason: denial,
                    detail:
                        denial === "agent_occupancy_unavailable"
                            ? "native session capacity evidence is incomplete; a free agent slot cannot be verified yet"
                            : "every agent slot the provider allows is in use"
                });
            else return false;
            return true;
        };
        // A verdict names one model per provider, so refusing that one brings up
        // the provider's next automatic model, which needs the same check.
        let allocation = this.allocationRoleVerdict(role, {}, refused, now);
        while (allocation.candidates.filter((candidate) => didRefuse(candidate)).length > 0) {
            allocation = this.allocationRoleVerdict(role, {}, refused, now);
        }
        const capacityAvailable = allocation.candidates.some((candidate) => candidate.status !== "excluded" && candidate.model !== null);
        return {
            observedAt: new Date(now).toISOString(),
            ...allocation,
            roleEnabled: this.isAgentEnabled(role) !== false,
            capacityAvailable
        };
    }

    /**
  Reserve before starting an executor or submitting a turn.
  */
    async reserveManagedTurn(
        candidate: Pick<Candidate, "provider" | "model" | "reasoningEffort">,
        role: string,
        subject: string,
        sessionId: string,
        transport?: "opencli" | "acp"
    ): Promise<ManagedTurnLease> {
        const initialBlocker = this.allocationBlocker(candidate);
        if (initialBlocker?.reason === "reasoning_effort_unsupported") {
            throw new AllocationAttemptRejected(candidate, new Error(initialBlocker.detail), initialBlocker.reason);
        }
        await this.refreshManagedTransportReadiness(candidate.provider);
        const admissionBlocker = this.roleAdmissionBlocker(role, candidate);
        if (admissionBlocker) {
            throw new AllocationAttemptRejected(
                candidate,
                new Error(`Candidate '${candidate.provider}/${candidate.model}' is not admissible: ${admissionBlocker.detail}.`),
                admissionBlocker.reason
            );
        }
        const blocker = this.allocationBlocker(candidate, Date.now(), true);
        if (blocker) throw new AllocationAttemptRejected(candidate, new Error(blocker.detail), blocker.reason);
        const reservation: ManagedTurnReservation = {
            id: randomUUID(),
            owner: "local",
            provider: candidate.provider,
            model: candidate.model,
            ...(candidate.reasoningEffort !== undefined && { reasoningEffort: candidate.reasoningEffort }),
            subject,
            sessionId,
            role
        };
        const admission = this.managedTurnAdmission;
        const reason = admission
            ? await admission.acquire(reservation, transport)
            : this.localManagedTurns.acquire(reservation, this.limitsFor(candidate.provider), () =>
                  COOLDOWNS.captureAdmittedSettlement(candidate.provider, candidate.model)
              );
        if (reason) throw new ManagedTurnAdmissionDenied(reason);
        return {
            id: reservation.id,
            reportLifecycle: (state) => {
                if (admission) admission.reportLifecycle(reservation.id, state);
                else this.localManagedTurns.reportLifecycle(reservation.id, reservation.owner, state);
            },
            ...(admission &&
                transport === "acp" && {
                    bindExecutor: (existingId?: string) => admission.bindExecutor(reservation.id, existingId)
                }),
            release: async (isSettled, isSuccessful = false) => {
                if (admission) await admission.release(reservation.id, isSettled, isSettled && isSuccessful);
                else {
                    this.localManagedTurns.reportLifecycle(reservation.id, reservation.owner, "stopped");
                    if (isSettled) this.localManagedTurns.release(reservation.id, reservation.owner, isSuccessful);
                }
            }
        };
    }

    setRuntime(runtime: RoutingRuntime): void {
        this.runtime = runtime;
    }

    setMutationListener(listener: ((state: RoutingPolicyState) => void) | null): void {
        this.mutationListener = listener;
    }

    isProviderEnabled(provider: unknown): boolean {
        if (typeof provider !== "string" || provider.trim().length === 0) return false;
        return !this.disabledProviders.has(this.providerKey(provider));
    }

    /**
  A provider serves a role when it is not globally disabled and its
  assignment for that role is not `disabled`. An unobserved assignment counts
  as enabled: a provider that was never configured away must keep routing,
  which is the same default the previous per-role disable lists had.
  */
    isProviderEnabledForRole(provider: unknown, role: ProviderRole): boolean {
        if (!this.isProviderEnabled(provider)) return false;
        const assignment = this.assignmentFor(provider, role);
        return assignment?.priority !== "disabled";
    }

    /**
  The capability a provider needs to serve a role at all.
  
  The orchestrator's job is delegating, so a provider without an authorized
  XACPX delegation path cannot serve the orchestrator tier however it is enabled and
  ranked. This is deliberately a separate fact from enablement: the Console
  and the router status used to report a provider as enabled for the
  orchestrator while the router refused to route to it, so an operator
  disabled every other provider on the strength of that report and was then
  told no provider was enabled -- when the one that was enabled could never
  have served the role. Enablement answers "did the operator switch this
  on?"; this answers "can it serve at all?".
  */
    providerRoleCapabilityReason(provider: unknown, role: ProviderRole): "provider_cannot_delegate" | null {
        if (role !== "orchestrator") return null;
        if (typeof provider !== "string" || provider.trim().length === 0) return "provider_cannot_delegate";
        // The same contract reading the router status reports, so the two cannot
        // disagree, and one that honours CODEX_EXECUTION_CONTRACT_FILE and reloads.
        return providerCapabilities(provider).subagentSpawn ? null : "provider_cannot_delegate";
    }

    /**
  Whether a provider can serve a role right now: enabled for it, and able to.

  The router's own filter and every surface that reports a provider's role
  participation read this one predicate, so "the Console shows it as
  enabled" and "the router will route to it" cannot drift apart.
  */
    canProviderServeRole(provider: unknown, role: ProviderRole): boolean {
        return this.isProviderEnabledForRole(provider, role) && this.providerRoleCapabilityReason(provider, role) === null;
    }

    /**
  Why a provider cannot offer a transport capability, or null when it can.

  A capability is a fact about the provider's transport, not about a role it
  happens to be preferred for. Stating it as a capability keeps "the Runtime
  can run this provider's own executable for an isolated turn" in the
  execution contract, where every managed entrypoint reads it, instead of in
  the name of a provider that one caller happens to hard-code.
  */
    providerCapabilityReason(provider: unknown, capability: ProviderCapability): "provider_cannot_serve_capability" | null {
        if (typeof provider !== "string" || provider.trim().length === 0) return "provider_cannot_serve_capability";
        if (capability === "specialized_executor") {
            // The same contract reading the router status reports, so the two cannot
            // disagree, and one that honours CODEX_EXECUTION_CONTRACT_FILE and reloads.
            return providerCapabilities(provider).specializedExecutor ? null : "provider_cannot_serve_capability";
        }
        return "provider_cannot_serve_capability";
    }

    /**
  Why a provider cannot serve a role, as one sentence, or null when it can.
  
  One source for the wording: the Console's refusal and the router's
  rejection both name the same cause, so an operator who reads one of them
  is not sent to a different explanation by the other.
  */
    providerRoleCapabilityExplanation(provider: unknown, role: ProviderRole): string | null {
        if (this.providerRoleCapabilityReason(provider, role) === null) return null;
        const name = typeof provider === "string" && provider.trim().length > 0 ? provider.trim() : "This provider";
        return `${name} cannot serve the ${role} role: it has no delegation path, so it cannot create the child agents an orchestrator needs.`;
    }

    /**
  Whether a provider's transport can reach a named role's MCP surface.
  
  A provider that cannot reach the surface cannot serve the role, whatever
  the tier says, because the role's tools would simply be missing. This is
  a property of the transport, not of the operator's switches. A transport
  that reaches tools through the gateway's remote ingress (OpenCLI's ChatGPT)
  reaches only the roles the gateway's one surface serves, unless the site
  itself carries every server the role needs; when that set cannot be read,
  the site's own refusal before the prompt is sent remains the check.
  */
    providerReachesRoleMcp(provider: unknown, agentRole: string | null | undefined): boolean {
        if (typeof provider !== "string" || provider.trim().length === 0) return false;
        const role = agentRole?.trim().toLowerCase();
        if (!role || !hasRoleContract(role)) return true;
        const contract = roleContract(role);
        if (!doesProviderDeliverRoleMcp(provider, contract.mcp ?? [])) return false;
        // Only a gateway transport depends on the gateway publishing the role, and
        // not for a role whose servers the site itself carries.
        if (
            providerCapabilities(provider).mcpIngress !== "gateway" ||
            (contract.mcp ?? []).every((server) => SITE_NATIVE_MCP_SERVERS.includes(server))
        )
            return true;
        const published = (this.runtime.publishedGatewayRoles ?? this.readGatewayRoles)();
        return published === null || published.has(role);
    }

    /**
  The provider's assignment for a role, or `undefined` when unobserved.
  */
    assignmentFor(provider: unknown, role: ProviderRole): ProviderRoleAssignment | undefined {
        const assignments =
            typeof provider === "string" && provider.trim().length > 0 ? this.roleAssignments.get(this.providerKey(provider)) : undefined;
        return assignments?.[role];
    }

    setProviderAssignment(provider: unknown, role: ProviderRole, assignment: ProviderRoleAssignment): void {
        if (typeof provider !== "string" || !provider.trim()) return;
        const key = this.providerKey(provider);
        if (!Object.hasOwn(this.config.providers, key)) return;
        const existing = this.roleAssignments.get(key) ?? {};
        // The model is preserved when a role is disabled so re-enabling restores
        // the previous choice rather than forcing the operator to re-pick it.
        existing[role] = {
            priority: assignment.priority,
            model: assignment.model,
            ...(assignment.reasoningEffort && {
                reasoningEffort: assignment.reasoningEffort
            })
        };
        this.roleAssignments.set(key, existing);
        this.emitMutation();
    }

    /**
  Forget a provider's assignment for one role, returning it to the
  unobserved default. This is the counterpart a rollback needs: restoring
  "no assignment" is not the same as writing back the assignment the change
  was replacing, because leaving the rejected assignment in place would let a
  change that never persisted keep affecting routing.
  */
    clearProviderAssignment(provider: unknown, role: ProviderRole): void {
        if (typeof provider !== "string" || !provider.trim()) return;
        const key = this.providerKey(provider);
        const assignments = this.roleAssignments.get(key);
        if (!assignments || !Object.hasOwn(assignments, role)) return;
        const next = { ...assignments };
        delete next[role];
        if (Object.keys(next).length === 0) this.roleAssignments.delete(key);
        else this.roleAssignments.set(key, next);
        this.emitMutation();
    }

    isProviderDisabled(provider: unknown): boolean {
        return !this.isProviderEnabled(provider);
    }

    setProviderEnabled(provider: unknown, isEnabled: boolean): void {
        if (typeof provider !== "string" || !provider.trim()) return;
        const key = this.providerKey(provider);
        if (!Object.hasOwn(this.config.providers, key)) return;
        if (isEnabled) this.disabledProviders.delete(key);
        else this.disabledProviders.add(key);
        this.emitMutation();
    }

    /**
  Apply one canonical provider policy update and persist it as a single change.
  A named subagent model inherits the subagent scope's priority and effort.
  */
    updateProviderSettings(provider: unknown, update: ProviderRoutingUpdateSettings): boolean {
        const parsed = providerRoutingUpdateSchema.safeParse({ provider, ...update });
        if (!parsed.success) return false;

        const key = this.providerKey(parsed.data.provider);
        if (!Object.hasOwn(this.config.providers, key)) return false;

        const { enabled, scope: configuredScope, agentRole, priority, model, reasoningEffort } = parsed.data;
        const normalizedAgentRole = agentRole?.toLowerCase();
        if (normalizedAgentRole === "orchestrator") return false;
        if (normalizedAgentRole && !hasRoleContract(normalizedAgentRole)) return false;
        const scope = configuredScope ?? (normalizedAgentRole ? "subagent" : undefined);

        let isChanged = false;
        if (enabled !== undefined && this.applyProviderEnablement(key, enabled)) isChanged = true;

        const hasScopedSetting =
            priority !== undefined || reasoningEffort !== undefined || (model !== undefined && normalizedAgentRole === undefined);
        if (scope && hasScopedSetting && this.applyProviderScopeSettings(key, scope, priority, model, reasoningEffort)) {
            isChanged = true;
        }
        if (normalizedAgentRole && model !== undefined && this.applyNamedAgentModel(key, normalizedAgentRole, model)) {
            isChanged = true;
        }

        if (isChanged) this.emitMutation();
        return true;
    }

    resetDisabledProviders(): void {
        this.disabledProviders.clear();
        this.emitMutation();
    }

    /**
  Clear one role's assignments across every provider, returning those
  providers to the unobserved default. This is the counterpart of
  `resetDisabledProviders`/`resetDisabledModels`: a role is a dimension of
  the same state, so resetting one dimension must be possible independently.
  */
    resetRoleAssignment(role: ProviderRole): void {
        for (const [provider, assignments] of this.roleAssignments) {
            if (!Object.hasOwn(assignments, role)) continue;
            const next = { ...assignments };
            delete next[role];
            if (Object.keys(next).length === 0) this.roleAssignments.delete(provider);
            else this.roleAssignments.set(provider, next);
        }
        this.emitMutation();
    }

    /**
  Forget a provider's agent limits, returning it to "no limits configured"
  rather than to Unlimited. This is the counterpart a rollback needs: a
  rejected change must not leave limits behind that the operator never set.
  */
    clearProviderLimits(provider: unknown): void {
        if (typeof provider !== "string" || !provider.trim()) return;
        if (this.providerLimits.delete(this.providerKey(provider))) {
            this.emitMutation();
        }
    }

    limitsFor(provider: unknown): ProviderAgentLimits | undefined {
        return typeof provider === "string" && provider.trim().length > 0 ? this.providerLimits.get(this.providerKey(provider)) : undefined;
    }

    setProviderLimits(provider: unknown, limits: ProviderAgentLimits): void {
        if (typeof provider !== "string" || !provider.trim()) return;
        const key = this.providerKey(provider);
        if (!Object.hasOwn(this.config.providers, key)) return;
        this.providerLimits.set(key, {
            perSession: normaliseLimit(limits.perSession),
            acrossSessions: normaliseLimit(limits.acrossSessions)
        });
        this.emitMutation();
    }

    /**
  The provider's model preference for one agent role, if the operator set one.
  */
    agentModelFor(provider: unknown, agentRole: unknown): string | undefined {
        return typeof provider === "string" && typeof agentRole === "string"
            ? this.agentModels.get(this.providerKey(provider))?.[agentRole.trim().toLowerCase()]
            : undefined;
    }

    /**
  Every agent-role model preference the operator set for one provider.
  */
    agentModelsFor(provider: unknown): Record<string, string> {
        return typeof provider === "string" ? { ...this.agentModels.get(this.providerKey(provider)) } : {};
    }

    /**
  Set or (with `null`) clear one agent role's model preference on a
  provider. Only non-orchestrator roles declared in the execution contract
  are accepted; the orchestrator is governed by its provider-role assignment.
  */
    setAgentModel(provider: unknown, agentRole: unknown, model: string | null): void {
        if (typeof agentRole !== "string" || typeof provider !== "string" || !provider.trim()) return;
        const key = this.providerKey(provider);
        const role = agentRole.trim().toLowerCase();
        if (role === "orchestrator" || !Object.hasOwn(this.config.providers, key) || !hasRoleContract(role)) return;
        const next = { ...this.agentModels.get(key) };
        if (model === null || !model.trim()) delete next[role];
        else next[role] = model.trim();
        if (Object.keys(next).length === 0) this.agentModels.delete(key);
        else this.agentModels.set(key, next);
        this.emitMutation();
    }

    /**
  Forget an operator model choice the provider said it does not have.

  Returns whether any choice named the model.
  */
    forgetRejectedModel(provider: unknown, model: unknown): boolean {
        if (typeof provider !== "string" || typeof model !== "string") return false;
        const key = this.providerKey(provider);
        const modelId = model.trim();
        if (!modelId || !Object.hasOwn(this.config.providers, key)) return false;
        let isForgot = false;
        const assignments = this.roleAssignments.get(key);
        if (assignments) {
            for (const role of PROVIDER_ROLES) {
                const assignment = assignments[role];
                if (assignment?.model?.trim() !== modelId) continue;
                assignments[role] = {
                    priority: assignment.priority,
                    model: null,
                    ...(assignment.reasoningEffort && {
                        reasoningEffort: assignment.reasoningEffort
                    })
                };
                isForgot = true;
            }
        }
        const preferences = this.agentModels.get(key);
        if (preferences) {
            const kept = Object.fromEntries(Object.entries(preferences).filter(([, id]) => id.trim() !== modelId));
            if (Object.keys(kept).length !== Object.keys(preferences).length) {
                isForgot = true;
                if (Object.keys(kept).length === 0) this.agentModels.delete(key);
                else this.agentModels.set(key, kept);
            }
        }
        if (isForgot) this.emitMutation();
        return isForgot;
    }

    /**
  Clear every provider Runtime override -- role assignments, agent-role
  models, provider-wide disables, model disables, provider agent limits,
  and model-API host choices -- in one atomic
  in-memory step. Agent enablement, provider discovery snapshots,
  cooldown/health state, and concurrency limits are untouched: none of them
  are provider routing overrides, so an operator resetting providers has no
  reason to expect them to move.
  
  Returns bounded counts rather than the cleared state itself, so a caller
  can audit exactly what was cleared without replaying potentially large
  configuration back into the audit log.
  */
    resetProviderOverrides(): ProviderOverrideResetCounts {
        const roleAssignmentCount = this.roleAssignments.values().reduce((total, assignments) => total + Object.keys(assignments).length, 0);
        const counts: ProviderOverrideResetCounts = {
            roleAssignments: roleAssignmentCount,
            disabledProviders: this.disabledProviders.size,
            disabledModels: this.disabledModels.size,
            providerLimits: this.providerLimits.size,
            providerHosts: this.providerHosts.size,
            agentModels: this.agentModels.values().reduce((total, models) => total + Object.keys(models).length, 0)
        };
        this.roleAssignments.clear();
        this.agentModels.clear();
        this.disabledProviders.clear();
        this.disabledModels.clear();
        this.providerLimits.clear();
        this.providerHosts.clear();
        this.emitMutation();
        return counts;
    }

    /**
  Providers visible to configuration and the request router share one set.
  */
    providerIds(): string[] {
        return [...new Set([...Object.keys(this.config.providers), ...this.routes.map((route) => route.provider)])].sort((left, right) =>
            ROUTING_MODEL_COLLATOR.compare(left, right)
        );
    }

    /**
  Load the models Copilot publishes in its documentation. It offers no
  listing to read, so nothing saves them: a worker's policy and the
  ingress's admission policy both take them from here.
  */
    declareCopilotModels(): readonly ControlApiDiscoveredProviderModel[] {
        const models = Array.from(COPILOT_DECLARED_MODEL_IDS, (id) => ({
            id,
            displayName: null,
            routeability: this.modelRouteability("copilot", id)
        }));
        this.setDiscoveredProviderModels("copilot", models, { status: "declared" });
        return models;
    }

    /**
  Replace a provider's model snapshot, including published declarations.
  */
    setDiscoveredProviderModels(
        provider: unknown,
        models: readonly ControlApiDiscoveredProviderModel[],
        { exhaustive = false, status }: { readonly exhaustive?: boolean; readonly status?: ProviderDiscoveryStatus } = {}
    ): void {
        if (typeof provider !== "string" || !provider.trim()) return;
        const key = this.providerKey(provider);
        const effectiveStatus: ProviderDiscoveryStatus = status ?? (models.length > 0 ? "observed" : "unavailable");
        this.discoveryStatus.set(key, effectiveStatus);
        // Only a fresh exhaustive listing proves a model is not offered; a
        // stale, restored or partial one never does.
        if (exhaustive && (effectiveStatus === "observed" || effectiveStatus === "declared")) this.exhaustiveModelListings.add(key);
        else this.exhaustiveModelListings.delete(key);
        const discovered = new Map<string, DiscoveredProviderModel>();
        for (const model of models) {
            if (typeof model.id !== "string" || model.id.trim() !== model.id) continue;
            const routeability = model.routeability.status === "unsupported" ? model.routeability : this.modelRouteability(key, model.id);
            discovered.set(model.id, { ...model, routeability, provider: key });
        }
        this.discoveredProviderModels.set(key, discovered);
    }

    providerDiscoveryStatus(provider: unknown): ProviderDiscoveryStatus {
        if (typeof provider !== "string" || !provider.trim()) return "unavailable";
        return this.discoveryStatus.get(this.providerKey(provider)) ?? "unavailable";
    }

    /**
  Freshly discovered (or declared), routeable, enabled models for automatic
  selection when the operator has not set an explicit model preference.
  Stale or unavailable discovery returns an empty list so automatic allocation
  never silently guesses from an unconfirmed snapshot.
  */
    automaticModelsForProvider(provider: string): string[] {
        const key = this.providerKey(provider);
        const status = this.discoveryStatus.get(key);
        if (status !== "observed" && status !== "declared") return [];
        const models = this.discoveredProviderModels.get(key);
        if (!models || models.size === 0) return [];
        return models
            .values()
            .filter((model) => model.routeability.status === "supported" && this.isModelEnabled(key, model.id))
            .map((model) => model.id)
            .toArray()
            .sort((left, right) => ROUTING_MODEL_COLLATOR.compare(left, right));
    }

    modelRouteability(provider: string, modelId: string): ControlApiDiscoveredProviderModel["routeability"] {
        const route = this.providerRoute(provider);
        if (!route) {
            return {
                status: "unsupported",
                reason: "Runtime has no route for this provider."
            };
        }
        return providerModelRouteability(route.provider, modelId);
    }

    /**
  Provider-reported model IDs and routeability, not operator assignments.
  */
    discoveredModels(): DiscoveredProviderModel[] {
        return this.discoveredProviderModels
            .values()
            .flatMap((models) => models.values())
            .toArray()
            .sort(
                (left, right) => ROUTING_MODEL_COLLATOR.compare(left.provider, right.provider) || ROUTING_MODEL_COLLATOR.compare(left.id, right.id)
            );
    }

    /**
  Model choices are scoped to their owner; an ID from another provider is not a choice.
  */
    isModelAvailableForProvider(provider: unknown, model: unknown): boolean {
        if (typeof provider !== "string" || typeof model !== "string") return false;
        const key = this.providerKey(provider);
        const modelId = model.trim();
        if (!modelId) return false;
        return this.discoveredProviderModels.get(key)?.get(modelId)?.routeability.status === "supported";
    }

    isModelEnabled(provider: unknown, model: unknown): boolean {
        if (typeof provider !== "string" || typeof model !== "string" || model.trim().length === 0) return false;
        return !this.disabledModels.has(providerModelKey(this.providerKey(provider), model.trim()));
    }

    setModelEnabled(provider: unknown, model: unknown, isEnabled: boolean): (() => void) | null {
        if (typeof provider !== "string" || typeof model !== "string" || !this.isModelAvailableForProvider(provider, model)) {
            return null;
        }
        const key = providerModelKey(this.providerKey(provider), model.trim());
        const wasDisabled = this.disabledModels.has(key);
        const setDisabled = (isDisabled: boolean): void => {
            if (isDisabled) this.disabledModels.add(key);
            else this.disabledModels.delete(key);
            this.emitMutation();
        };
        setDisabled(!isEnabled);
        // Discovery can refresh while persistence is pending. Undo uses the
        // captured policy key even if the model has since disappeared.
        return () => setDisabled(wasDisabled);
    }

    resetDisabledModels(): void {
        this.disabledModels.clear();
        this.emitMutation();
    }

    /**
  The single enablement check for a provider/model route: the provider must
  be enabled for the role, must be able to serve it, and, when the route
  names a model, that model must be enabled too.
  */
    routeDisabledReason(route: { provider: string; model?: string | null | undefined }, role: ProviderRole): RouteDisabledReason | null {
        if (!this.isProviderEnabledForRole(route.provider, role)) return "provider_disabled";
        const capability = this.providerRoleCapabilityReason(route.provider, role);
        if (capability !== null) return capability;
        if (typeof route.model === "string" && route.model.trim().length > 0 && !this.isModelEnabled(route.provider, route.model))
            return "model_disabled";
        return null;
    }

    runtimeState(): RoutingPolicyState {
        const roleAssignments: Record<string, Partial<Record<ProviderRole, ProviderRoleAssignment>>> = {};
        for (const [provider, assignments] of this.roleAssignments) {
            roleAssignments[provider] = { ...assignments };
        }
        return {
            roleAssignments,
            disabledProviders: [...this.disabledProviders].sort(compareStrings),
            disabledModels: [...this.disabledModels].sort(compareStrings),
            disabledAgentRoles: [...this.disabledAgentRoles].sort(compareStrings),
            agentEnablementRevisions: Object.fromEntries(
                this.agentEnablementRevisions
                    .entries()
                    .toArray()
                    .sort(([left], [right]) => compareStrings(left, right))
            ),
            providerLimits: Object.fromEntries(this.providerLimits),
            providerHosts: Object.fromEntries(this.providerHosts),
            agentModels: Object.fromEntries(Array.from(this.agentModels, ([provider, models]) => [provider, { ...models }]))
        };
    }

    restoreRuntimeState(state: unknown, options: { fromSync?: boolean } = {}): void {
        const previousApplying = this.isApplyingRemoteSync;
        this.isApplyingRemoteSync = true;
        try {
            this.roleAssignments.clear();
            this.disabledProviders.clear();
            this.disabledModels.clear();
            this.disabledAgentRoles.clear();
            this.agentEnablementRevisions.clear();
            this.providerLimits.clear();
            this.providerHosts.clear();
            this.agentModels.clear();
            if (!isRecord(state)) return;

            this.restoreRoleAssignments(state.roleAssignments);
            this.restoreDisabledModels(state.disabledModels);
            this.restoreDisabledProviders(state.disabledProviders);
            this.restoreDisabledAgentRoles(state.disabledAgentRoles);
            this.restoreAgentEnablementRevisions(state.agentEnablementRevisions);
            this.restoreProviderLimits(state.providerLimits);
            this.restoreProviderHosts(state.providerHosts);
            this.restoreAgentModels(state.agentModels);
        } finally {
            this.isApplyingRemoteSync = previousApplying;
        }
        if (!options.fromSync) {
            this.emitMutation();
        }
    }

    shuffleGroup(group: readonly string[], random = Math.random): string[] {
        const items = [...group];
        for (let index = items.length - 1; index > 0; index -= 1) {
            const other = Math.floor(random() * (index + 1));
            const current = items[index]!;
            items[index] = items[other]!;
            items[other] = current;
        }
        items.sort((left, right) => {
            const failureDifference = (this.runtime.providerFailureStreak?.(left) ?? 0) - (this.runtime.providerFailureStreak?.(right) ?? 0);
            return failureDifference || (this.runtime.liveProviderCount?.(left) ?? 0) - (this.runtime.liveProviderCount?.(right) ?? 0);
        });
        return items;
    }

    /**
  A functional scope's effective priority groups, best first.

  With no operator preferences set (fresh installation or after reset), every
  registered provider competes equally in a single neutral band. Operator
  priorities (1, 2, 3) place providers into ordered bands; `disabled` excludes
  the provider from that scope.
  */
    effectiveProviderGroups(scope: ProviderRole): string[][] {
        const ranked = new Map<number, string[]>();
        for (const provider of this.providerIds()) {
            const assignment = this.governingAssignment(provider, scope);
            if (assignment?.priority === "disabled") continue;
            const rank = typeof assignment?.priority === "number" ? assignment.priority : 1;
            ranked.set(rank, [...(ranked.get(rank) ?? []), provider]);
        }
        return [...ranked].sort(([left], [right]) => left - right).map(([, providers]) => providers);
    }

    /**
  Effective priority groups for the canonical functional scopes (`orchestrator`, `subagent`).
  */
    effectiveScopeGroups(): Record<ProviderRole, string[][]> {
        return {
            orchestrator: this.effectiveProviderGroups("orchestrator"),
            subagent: this.effectiveProviderGroups("subagent")
        };
    }

    /**
  The one-based position of a provider in each functional scope's populated groups.
  */
    providerScopePriorities(provider: string): { tier: ProviderRole; group: number }[] {
        return (Object.entries(this.effectiveScopeGroups()) as [ProviderRole, string[][]][]).flatMap(([scope, groups]) => {
            const index = groups.findIndex((group) => group.includes(provider));
            return index === -1 ? [] : { tier: scope, group: index + 1 };
        });
    }

    providerPriority(scope: ProviderRole = "subagent", random = Math.random): string[] {
        const providers: string[] = [];
        for (const group of this.effectiveProviderGroups(scope)) {
            for (const provider of this.shuffleGroup(group, random)) {
                if (!this.canProviderServeRole(provider, scope)) continue;
                providers.push(provider);
            }
        }
        return providers;
    }

    /**
  Why a scope has no provider to serve it, split by cause.
  */
    scopeServingBlockers(scope: ProviderRole): {
        readonly disabled: string[];
        readonly cannotDelegate: string[];
        readonly servable: string[];
    } {
        const disabled: string[] = [];
        const cannotDelegate: string[] = [];
        const servable: string[] = [];
        for (const provider of this.providerIds()) {
            if (!this.isProviderEnabledForRole(provider, scope)) disabled.push(provider);
            else if (this.providerRoleCapabilityReason(provider, scope) === null) {
                servable.push(provider);
            } else {
                cannotDelegate.push(provider);
            }
        }
        return { disabled, cannotDelegate, servable };
    }

    /**
  The providers a scope cannot use, and why each one is out.
  */
    excludedProviders(scope: ProviderRole): Array<{ provider: string; reason: string }> {
        const excluded: Array<{ provider: string; reason: string }> = [];
        const servable = new Set(this.providerPriority(scope, () => 0));
        for (const provider of this.providerIds()) {
            if (servable.has(provider)) continue;
            if (!this.isProviderEnabled(provider)) {
                excluded.push({
                    provider,
                    reason: "the provider is switched off"
                });
                continue;
            }
            const governing = this.governingAssignment(provider, scope);
            if (governing?.priority === "disabled") {
                excluded.push({
                    provider,
                    reason: `its ${scope} role is disabled`
                });
                continue;
            }
            if (this.providerRoleCapabilityReason(provider, scope) !== null) {
                excluded.push({
                    provider,
                    reason: "it cannot delegate"
                });
                continue;
            }
            const model = governing?.model;
            if (model && !this.isModelEnabled(provider, model)) {
                excluded.push({
                    provider,
                    reason: `its model ${model} is switched off`
                });
            }
        }
        return excluded;
    }

    roleForModel(model: unknown): string | null {
        if (typeof model !== "string") return null;
        const match = model.trim().match(AUTODEV_ROLE_PATTERN);
        const role = match?.[1]?.toLowerCase();
        return role && role !== "orchestrator" && hasRoleContract(role) ? role : null;
    }

    /**
  The functional preference scope for a declared agent role, or null when the
  role is not declared in the execution contract.
  */
    scopeForRole(role: unknown): ProviderRole | null {
        if (typeof role !== "string" || role.trim().length === 0) return null;
        const normalized = role.trim().toLowerCase();
        if (normalized === "orchestrator") return "orchestrator";
        return hasRoleContract(normalized) ? "subagent" : null;
    }

    /**
  The providers that can serve the orchestrator scope at all.
  */
    orchestratorCapableProviders(): string[] {
        return this.providerIds().filter((provider) => this.providerRoleCapabilityReason(provider, "orchestrator") === null);
    }

    /**
  The protocol alias (`autodev/<role>`) that names one executable Agent role.
  */
    agentModelAlias(agentRole: unknown): string | null {
        if (typeof agentRole !== "string" || agentRole.trim().length === 0) return null;
        const role = agentRole.trim().toLowerCase();
        if (role === "orchestrator") return DEFAULT_ORCHESTRATOR_ALIAS;
        return hasRoleContract(role) ? `autodev/${role}` : null;
    }

    /**
  Null means the configured Agent has no Runtime model-router alias.
  */
    isAgentEnabled(agentRole: unknown): boolean | null {
        const alias = this.agentModelAlias(agentRole);
        if (!alias || typeof agentRole !== "string") return null;
        const role = agentRole.trim().toLowerCase();
        return !this.disabledAgentRoles.has(role);
    }

    /**
  Stable per-role generation, or null when no named router alias exists.
  */
    agentEnablementGeneration(agentRole: unknown): number | null {
        if (typeof agentRole !== "string" || this.agentModelAlias(agentRole) === null) return null;
        return this.agentEnablementRevisions.get(agentRole.trim().toLowerCase()) ?? 0;
    }

    /**
  Returns false for an Agent without a configured router alias.
  */
    setAgentEnabled(agentRole: unknown, isEnabled: boolean): boolean {
        const alias = this.agentModelAlias(agentRole);
        if (!alias || typeof agentRole !== "string") return false;
        const role = agentRole.trim().toLowerCase();
        const wasEnabled = !this.disabledAgentRoles.has(role);
        if (wasEnabled === isEnabled) return true;
        if (isEnabled) this.disabledAgentRoles.delete(role);
        else this.disabledAgentRoles.add(role);
        this.agentEnablementRevisions.set(role, (this.agentEnablementRevisions.get(role) ?? 0) + 1);
        this.emitMutation();
        return true;
    }

    /**
  The route a provider is served through. A model is routed through its
  provider's route, never by guessing the provider from the model id.
  */
    providerRoute(provider: unknown): ProviderRoute | null {
        if (typeof provider !== "string") return null;
        const key = this.providerKey(provider);
        return this.routes.find((route) => route.provider === key) ?? null;
    }

    /**
  The model-API declaration of a provider that serves only a model API, or
  null for a provider that runs in its own agent harness.
  */
    modelApiFor(provider: unknown): ModelApiSpec | null {
        return this.providerRoute(provider)?.modelApi ?? null;
    }

    /**
  The agent CLI a model-API provider's turns run in: the operator's choice
  when it is a registered host that speaks the provider's protocol, otherwise
  the default host for that protocol. Null for a provider with its own
  harness, or when no registered host speaks its protocol.
  */
    modelApiHostFor(provider: unknown): ModelApiHost | null {
        const modelApi = this.modelApiFor(provider);
        if (!modelApi || typeof provider !== "string") return null;
        return resolveModelApiHost(modelApi.api, this.providerHosts.get(this.providerKey(provider)));
    }

    /**
  The ACP executor that runs a provider's turns: the chosen host's for a
  model-API provider, the provider's own harness otherwise.
  */
    acpExecutorFor(provider: string): AcpProviderId | null {
        return this.modelApiFor(provider) ? (this.modelApiHostFor(provider)?.executor ?? null) : resolveAcpProviderId(provider);
    }

    /**
  The host the operator chose for a model-API provider, or null when the
  provider runs in the default host.
  */
    chosenModelApiHost(provider: unknown): string | null {
        return typeof provider === "string" ? (this.providerHosts.get(this.providerKey(provider)) ?? null) : null;
    }

    /**
  Choose the host agent CLI for a model-API provider, or return it to the
  default host with `null`. Refuses a provider that is not a model-API
  provider and a host that is not registered for the provider's protocol.
  */
    setModelApiHost(provider: string, host: string | null): void {
        const key = this.providerKey(provider);
        const modelApi = this.modelApiFor(key);
        if (!modelApi) throw new Error(`Provider '${key}' is not a model-API provider; it runs in its own agent harness.`);
        if (host === null) {
            if (this.providerHosts.delete(key)) this.emitMutation();
            return;
        }
        if (modelApiHostsFor(modelApi.api).every((candidate) => candidate.id !== host)) {
            throw new Error(`Host '${host}' is not a registered ${modelApi.api} host for provider '${key}'.`);
        }
        if (this.providerHosts.get(key) === host) return;
        this.providerHosts.set(key, host);
        this.emitMutation();
    }

    scopeCandidates(scope: ProviderRole, random = Math.random, agentRole: string | null = null): Candidate[] {
        const candidates: Candidate[] = [];
        for (const group of this.effectiveProviderGroups(scope)) {
            const perProviderLists: Candidate[][] = [];
            for (const provider of this.shuffleGroup(group, random)) {
                const list = this.providerScopeCandidates(provider, scope, agentRole);
                if (list.length > 0) perProviderLists.push(list);
            }

            // Interleave round-robin across peer providers in the same priority
            // band so neutral allocation and fallback are never biased by one
            // provider advertising more models than another.
            const maxDepth = perProviderLists.reduce((max, list) => Math.max(max, list.length), 0);
            for (let depth = 0; depth < maxDepth; depth += 1) {
                for (const list of perProviderLists) {
                    const entry = list[depth];
                    if (entry) candidates.push(entry);
                }
            }
        }
        return candidates;
    }

    /**
  Exact effective-model quota decisions used by Control API and allocation.
  */
    routingQuota(provider: string, now = Date.now()) {
        const models = new Set<string>();
        for (const candidate of [
            ...this.orchestratorCandidates(() => 0),
            ...declaredDelegatedRoleNames().flatMap((role) => this.roleCandidates(role, () => 0))
        ]) {
            if (candidate.provider === provider) models.add(candidate.model);
        }
        return {
            models: [...models].sort(compareStrings).map((model) => ({
                model,
                exclusion: this.quotaExclusion({ provider, model }, now)
            }))
        };
    }

    /**
  Why the policy would not admit this exact provider/model pair, or null when
  it would.
  */
    admissionBlocker(candidate: Pick<Candidate, "provider" | "model">): string | null {
        if (typeof candidate.provider !== "string" || candidate.provider.trim().length === 0) return "the candidate names no provider";
        if (typeof candidate.model !== "string" || candidate.model.trim().length === 0) return "the candidate names no model";
        const route = this.providerRoute(candidate.provider);
        if (!route) return "the Runtime has no route for this provider";
        const trimmedModel = candidate.model.trim();
        const routeability = this.modelRouteability(route.provider, trimmedModel);
        if (routeability.status !== "supported") return routeability.reason;
        if (!this.isProviderEnabled(candidate.provider)) return "the provider is disabled";
        if (!this.isModelEnabled(candidate.provider, trimmedModel)) return "the model is disabled";
        return this.modelListingBlocker(route.provider, trimmedModel);
    }

    /**
  Why the policy would not admit this exact candidate for this role, or null
  when it would. A role or provider can be withdrawn after a candidate was
  selected, so a reservation asks this again with the authority's own state.
  The assigned model is not compared: a session keeps the model it is pinned to.
  */
    roleAdmissionBlocker(role: string, candidate: Pick<Candidate, "provider" | "model">): RoleAdmissionBlocker | null {
        const scope = this.scopeForRole(role);
        if (!scope) return { detail: `'${role}' is not an agent role`, reason: "provider_ineligible" };
        if (this.isAgentEnabled(role) === false) return { detail: `agent role '${role}' is disabled`, reason: "provider_ineligible" };
        const blocker = this.admissionBlocker(candidate);
        if (blocker) return { detail: blocker, reason: "candidate_unavailable" };
        if (!this.canProviderServeRole(candidate.provider, scope)) {
            return { detail: `the provider no longer serves the ${scope} scope`, reason: "provider_ineligible" };
        }
        if (!this.providerReachesRoleMcp(candidate.provider, role)) {
            return { detail: `its transport cannot reach the MCP surface of role '${role}'`, reason: "role_mcp_unavailable" };
        }
        return null;
    }

    /**
  Shared availability guard for all managed allocations and pinned turns.
  */
    allocationBlocker(
        candidate: Pick<Candidate, "provider" | "model" | "reasoningEffort">,
        now = Date.now(),
        requiresFreshTransport = false
    ): CandidateAllocationBlocker | null {
        const effortBlocker = catalogEffortBlocker(candidate.provider, candidate.model, candidate.reasoningEffort, this.catalogRepositoryRoot);
        if (effortBlocker) return { detail: effortBlocker, reason: "reasoning_effort_unsupported" };
        const quota = this.quotaExclusion(candidate, now);
        if (quota) {
            return {
                detail: `quota exhausted (${quota.scope}, ${quota.limitingWindowId}${quota.resetsAt ? `, resets ${quota.resetsAt}` : ""})`,
                reason: "quota_exhausted"
            };
        }
        const cooldown = this.requestCooldownBlocker(candidate.provider, candidate.model, now);
        if (cooldown) return cooldown;
        const route = this.providerRoute(candidate.provider);
        const transportBlocker = route && this.managedTransportReadiness?.blocker(route, requiresFreshTransport);
        return transportBlocker ? { detail: transportBlocker, reason: "candidate_unavailable" } : null;
    }

    allocationVerdict(
        role: string,
        constraints: {
            readonly provider?: string;
            readonly model?: string;
            readonly capability?: ProviderCapability;
        } = {},
        excluded: ExcludedCandidates = NO_EXCLUDED_CANDIDATES,
        now = Date.now()
    ): readonly AllocationCandidateStanding[] {
        const scope = this.scopeForRole(role);
        if (!scope || this.isAgentEnabled(role) === false) return [];
        const candidates =
            this.resolveExplicitModelCandidates(scope, role, constraints) ??
            (scope === "orchestrator" ? this.orchestratorCandidates(() => 0) : this.roleCandidates(role, () => 0));
        const evaluated = this.evaluateAllocationVerdictCandidates(role, candidates, constraints, excluded, now);
        const verdicts = this.completeAllocationVerdicts(scope, role, evaluated, constraints, now);
        const usable = new Set(verdicts.filter((verdict) => verdict.status === "available").map((verdict) => verdict.provider));
        const preferredBand = this.effectiveProviderGroups(scope).find((group) => group.some((provider) => usable.has(provider))) ?? [];
        return verdicts.map((verdict) =>
            usable.has(verdict.provider) && preferredBand.includes(verdict.provider) ? { ...verdict, status: "preferred" } : verdict
        );
    }

    /**
  One role's effective allocation verdict, with the functional scope it resolves to.
  */
    allocationRoleVerdict(
        role: string,
        constraints: {
            readonly provider?: string;
            readonly model?: string;
            readonly capability?: ProviderCapability;
        } = {},
        excluded: ExcludedCandidates = NO_EXCLUDED_CANDIDATES,
        now = Date.now()
    ): AllocationRoleVerdict {
        const scope = this.scopeForRole(role);
        return {
            role,
            tier: scope,
            candidates: this.allocationVerdict(role, constraints, excluded, now)
        };
    }

    /**
  The request's own record of the decision: every candidate the scope names,
  each with the reason it was refused, and the candidate this request used
  marked as the one that was chosen. The other `preferred` candidates are the
  peers this request was balanced against.
  */
    allocationTrail(
        role: string,
        chosen: Pick<Candidate, "provider" | "model"> | null,
        constraints: {
            readonly provider?: string;
            readonly model?: string;
            readonly capability?: ProviderCapability;
        } = {},
        excluded: ExcludedCandidates = NO_EXCLUDED_CANDIDATES,
        now = Date.now()
    ): readonly AllocationCandidateVerdict[] {
        const trail: readonly AllocationCandidateVerdict[] = this.allocationVerdict(role, constraints, excluded, now);
        if (!chosen) return trail;
        const index = trail.findIndex((candidate) => candidate.provider === chosen.provider && candidate.model === chosen.model);
        if (index === -1)
            return [
                {
                    provider: chosen.provider,
                    model: chosen.model,
                    status: "selected",
                    reason: null,
                    detail: null
                },
                ...trail
            ];
        return trail.map((candidate, position) =>
            position === index
                ? {
                      provider: candidate.provider,
                      model: candidate.model,
                      status: "selected" as const,
                      reason: null,
                      detail: null
                  }
                : candidate
        );
    }

    selectSessionCandidate(
        role: string,
        options: {
            readonly pinned?: SessionSelectionPin | null;
            readonly excluded?: ExcludedCandidates;
            readonly constraints?: {
                readonly provider?: string;
                readonly model?: string;
                readonly capability?: ProviderCapability;
            };
        } = {}
    ): Candidate {
        const { pinned = null, excluded = NO_EXCLUDED_CANDIDATES, constraints = {} } = options;
        const scope = this.scopeForRole(role);
        if (!scope) throw new AllocationUnavailableError(`Unknown agent role '${role}'.`);

        if (this.isAgentEnabled(role) === false) throw new AllocationUnavailableError(`Agent role '${role}' is disabled.`);
        if (pinned) {
            if (!this.isCandidateIntentMatched(pinned, constraints)) {
                recordRouterAllocationDecision({
                    provider: pinned.provider,
                    model: pinned.model,
                    role,
                    outcome: "excluded",
                    reason: "intent_mismatch"
                });
                throw new AllocationUnavailableError("Requested execution constraints conflict with the established session pin.");
            }
            return this.selectPinnedCandidate(pinned, role, scope);
        }

        const explicitCandidates = this.resolveExplicitModelCandidates(scope, role, constraints);
        const rawCandidates = explicitCandidates ?? (scope === "orchestrator" ? this.orchestratorCandidates() : this.roleCandidates(role));
        this.recordConfiguredProviderExclusions(scope, role);
        const rejected: Array<RejectedCandidate & { readonly reason: RouterAllocationReason }> = [];
        const now = Date.now();
        for (const candidate of rawCandidates) {
            const decision = this.evaluateAllocationCandidate(candidate, role, this.isCandidateIntentMatched(candidate, constraints), excluded, now);
            this.recordCandidateDecision(candidate, role, decision, excluded);
            if (!decision.blocker) return candidate;
            if (decision.eligible) {
                rejected.push({
                    provider: candidate.provider,
                    model: candidate.model,
                    detail: decision.blocker,
                    reason: decision.reason
                });
            }
        }
        if (rejected.length > 0) {
            throw new AllocationUnavailableError(
                `All eligible provider candidates for role '${role}' are unavailable: ${describeRejectedCandidates(rejected)}.`,
                { providerLimitReached: rejected.every(({ reason }) => isProviderAllocationLimitReason(reason)) }
            );
        }

        const isConstrained = constraints.provider !== undefined || constraints.model !== undefined || constraints.capability !== undefined;
        if (isConstrained) {
            throw new AllocationUnavailableError(
                `No eligible provider candidate for role '${role}' matches execution constraints (provider: ${constraints.provider ?? "any"}, model: ${constraints.model ?? "any"}, capability: ${constraints.capability ?? "any"}).`
            );
        }
        const details = this.unavailableCandidateDetails(scope, role);
        throw new AllocationUnavailableError(`No eligible provider candidate found for role '${role}'.${details ? ` ${details}.` : ""}`);
    }

    /**
  One bounded allocation fallback loop. The executor alone can attest to
  safe rejection; arbitrary prompt/transport failures are never replayed.
  Each retry re-evaluates live state and excludes every attempted route.
  */
    executeWithAllocationFallback<T>(
        role: string,
        attempt: (excluded: ExcludedCandidates) => Promise<T>,
        options: { readonly signal?: AbortSignal } = {}
    ): Promise<T> {
        const { signal } = options;
        const excluded = new Map<string, CandidateExclusion>();
        const isEveryExclusionLimit = () => excluded.values().every(({ reason }) => isProviderAllocationLimitReason(reason));
        const maxAttempts = Math.max(this.providerIds().length, this.discoveredModels().length, 1);

        const attemptNext = async (index: number, lastRejection?: AllocationAttemptRejected): Promise<T> => {
            if (index >= maxAttempts) {
                throw new AllocationUnavailableError(lastRejection?.message ?? `No provider allocation for role '${role}'.`, {
                    cause: lastRejection?.cause,
                    providerLimitReached: excluded.size > 0 && isEveryExclusionLimit()
                });
            }
            signal?.throwIfAborted();
            try {
                return await attempt(excluded);
            } catch (error) {
                if (lastRejection && error instanceof AllocationUnavailableError) {
                    throw new AllocationUnavailableError(error.message, {
                        cause: lastRejection.cause,
                        providerLimitReached: error.providerLimitReached && isEveryExclusionLimit()
                    });
                }
                if (!(error instanceof AllocationAttemptRejected)) throw error;
                const key = providerModelKey(error.candidate.provider, error.candidate.model);
                if (excluded.has(key)) throw error.cause;
                excluded.set(key, { reason: error.reason, detail: error.message });
                recordRouterAllocationDecision({
                    provider: error.candidate.provider,
                    model: error.candidate.model,
                    role,
                    outcome: "excluded",
                    reason: error.reason
                });
                return attemptNext(index + 1, error);
            }
        };

        return attemptNext(0);
    }

    roleCandidates(role: string | null | undefined, random = Math.random, preferred: string | null = null): Candidate[] {
        if (typeof role !== "string" || !hasRoleContract(role) || role.trim().toLowerCase() === "orchestrator") return [];
        const candidates = this.scopeCandidates("subagent", random, role.trim().toLowerCase());
        return this.preferProvider(candidates, preferred, "subagent");
    }

    orchestratorCandidates(random = Math.random, preferred: string | null = null): OrchestratorCandidate[] {
        const candidates = this.scopeCandidates("orchestrator", random).map((candidate) => ({
            ...candidate,
            reasoningEffort: candidate.reasoningEffort ?? null
        }));
        return this.preferProvider(candidates, preferred, "orchestrator");
    }

    routeCredentialAvailable(route: ProviderRoute | null, environment: NodeJS.ProcessEnv = process.env): boolean {
        if (route === null) return false;
        if (!route.envKey) return true;
        if (isKeychainSecretName(route.envKey)) {
            return Boolean(resolveManagedSecret(route.envKey, environment));
        }
        return Boolean(String(environment[route.envKey] ?? "").trim());
    }

    /**
  The operator-assigned model for each functional scope (`orchestrator`, `subagent`),
  or null when unset (automatic discovery-based selection).
  */
    effectiveModels(provider: string): Record<ProviderRole, string | null> {
        return {
            orchestrator: this.governingAssignment(provider, "orchestrator")?.model ?? null,
            subagent: this.governingAssignment(provider, "subagent")?.model ?? null
        };
    }

    /**
  The operator-assigned model for a functional scope, or undefined when unset (automatic).
  */
    scopeModel(provider: string, scope: ProviderRole): string | undefined {
        return this.governingAssignment(provider, scope)?.model ?? undefined;
    }
}
