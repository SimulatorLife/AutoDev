import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
    type AgentLimitReason,
    type AllocationCandidateVerdict,
    type AllocationRoleVerdict,
    ANTIGRAVITY_PROVIDERS,
    type ControlApiDiscoveredProviderModel,
    isHardLimitClass,
    isRecord,
    type LiveProviderAgent,
    type ManagedTurnDenial,
    type ManagedTurnReservation,
    ManagedTurnReservations,
    PROVIDER_ROLES,
    providerAgentLimitReason,
    type ProviderAgentLimits,
    type ProviderRole,
    type ProviderRoleAssignment,
    type RouterAllocationReason,
    type RoutingPolicyState
} from "@simulatorlife/autodev-core";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import {
    doesProviderDeliverRoleMcp,
    hasRoleContract,
    providerCapabilities,
    roleContract
} from "@simulatorlife/autodev-runtime/shared/execution-contract";
import {
    ANTIGRAVITY_PROVIDER_PATTERNS,
    CLAUDE_MODEL_PATTERN,
    CODEX_MODEL_PATTERN,
    COPILOT_DECLARED_MODEL_IDS,
    COPILOT_DEFAULT_MODEL,
    LATTICE_DEFAULT_BASE_URL,
    LATTICE_MODEL_PATTERN,
    MINIMAX_MODEL_PATTERN,
    OPENCLI_CHATGPT_MODEL_PATTERN,
    OPENCLI_GEMINI_MODEL_PATTERN
} from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import { isKeychainSecretName, resolveManagedSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { compareStrings } from "../shared/sorting.ts";
import { COOLDOWNS } from "./cooldown/index.ts";
import { QUOTA_POLL } from "./quota-poll.ts";
import { recordRouterAllocationDecision } from "./telemetry.ts";

const PROVIDER_ROLE_PRIORITIES: ReadonlySet<unknown> = new Set([1, 2, 3, "disabled"]);

function isProviderRolePriority(value: unknown): value is ProviderRoleAssignment["priority"] {
    return PROVIDER_ROLE_PRIORITIES.has(value);
}

export const ROLE_NAMES = [
    "default",
    "docs-researcher",
    "browser-tester",
    "explorer",
    "github-worker",
    "worker",
    "validator",
    "smart",
    "playtester",
    "playtest-analyst"
] as const;

export interface RawRouteConfig {
    pattern: string;
    baseUrl: string;
    healthUrl?: string;
    envKey?: string | null;
    /**
  Maximum simultaneous requests for this provider; absent means unlimited.
  */
    maxConcurrentRequests?: number;
}

export interface ProviderRoute {
    provider: string;
    pattern: RegExp;
    baseUrl: string;
    healthUrl?: string;
    envKey?: string | null;
    /**
  Maximum simultaneous requests for this provider; absent means unlimited.
  */
    maxConcurrentRequests?: number;
}

/**
External operator links for one provider; each is an absolute https URL.
*/
export interface ProviderLinksConfig {
    usage?: string;
    documentation?: string;
}

export interface ProviderModelsConfig {
    models: Record<string, string>;
    links?: ProviderLinksConfig;
    [key: string]: unknown;
}

export interface RoutingRoleConfig {
    tier: string;
    [key: string]: unknown;
}

export interface OrchestratorConfig {
    alias: string;
    tier: string;
    reasoningEffort?: Record<string, string>;
    [key: string]: unknown;
}

export interface RoutingConfig {
    providerGroups: Record<string, string[][]>;
    routes?: Record<string, RawRouteConfig>;
    providers: Record<string, ProviderModelsConfig>;
    roles: Record<string, RoutingRoleConfig>;
    orchestrator: OrchestratorConfig;
    [key: string]: unknown;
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

The exclusion is keyed by the provider/model pair and carries the reason, so
the next selection reports why *this* candidate was skipped rather than only
that it was skipped. A chain that excluded a candidate because the provider
refused it without doing the work and a chain that excluded it because it was
cooling down are different facts, and the diagnostics trail must be able to
tell them apart.
*/
export type ExcludedCandidates = ReadonlyMap<string, Exclude<RouterAllocationReason, "selected">>;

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

interface CandidateAllocationBlocker {
    readonly detail: string;
    readonly reason: "quota_exhausted" | "rate_limited" | "cooling_down";
}

/**
Why an excluded candidate was left, in the prose a refusal carries.
*/
function excludedCandidateDetail(reason: RouterAllocationReason): string {
    if (reason === "quota_exhausted") return "quota exhausted";
    if (reason === "rate_limited") return "rate limited";
    return reason === "safe_rejection" ? "the provider refused the request without doing the work" : "already attempted";
}

export interface OrchestratorCandidate extends Candidate {
    reasoningEffort: string | null;
}

export interface RoutingRuntime {
    providerFailureStreak?: (provider: string) => number;
    liveProviderCount?: (provider: string) => number;
    quotaExclusion?: typeof QUOTA_POLL.exclusion;
    cooldown?: typeof COOLDOWNS.get;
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
export type { AgentLimitReason, LiveProviderAgent } from "@simulatorlife/autodev-core";

export interface ManagedTurnAdmission {
    acquire(reservation: ManagedTurnReservation): Promise<ManagedTurnDenial | null>;
    release(id: string): Promise<void>;
}

export class ManagedTurnAdmissionDenied extends Error {
    readonly reason: ManagedTurnDenial;

    constructor(reason: ManagedTurnDenial) {
        super(reason);
        this.name = "ManagedTurnAdmissionDenied";
        this.reason = reason;
    }
}

export interface ConfiguredModel {
    model: string;
    provider: string;
    tiers: string[];
}

export interface DiscoveredProviderModel extends ControlApiDiscoveredProviderModel {
    readonly provider: string;
}

const ORCHESTRATOR_ALIAS_PATTERN = /^autodev\/[a-z0-9-]+$/u;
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

const DEFAULT_ROUTES: readonly ProviderRoute[] = [
    {
        provider: "claude",
        // Anthropic model ids are lowercase, hyphen-separated: never `claude-opus-5.5`.
        // The shared pattern also excludes agy's effort-suffixed Claude ids, which
        // belong to Antigravity -- see provider-model-ids.ts for why the id alone
        // has to name its provider regardless of route order.
        pattern: CLAUDE_MODEL_PATTERN,
        baseUrl: "acp://claude-agent-acp",
        envKey: null
    },
    {
        provider: "minimax",
        pattern: MINIMAX_MODEL_PATTERN,
        baseUrl: "acp://mcode",
        envKey: "MINIMAX_API_KEY"
    },
    {
        // Lattice's OpenAI-compatible API, served through the same MiniMax
        // Code executor as MiniMax: the executor holds the Lattice credential
        // and the Lattice endpoint, so a Lattice turn runs as an ordinary
        // MiniMax Code session against another provider's models.
        provider: "lattice",
        pattern: LATTICE_MODEL_PATTERN,
        baseUrl: LATTICE_DEFAULT_BASE_URL,
        envKey: "LATTICE_API_KEY"
    },
    // Separate AutoDev routes for the Antigravity model families, all served by
    // the `agy` ACP executor. quota-axi retains its own `agy` identity in the UI report.
    ...ANTIGRAVITY_PROVIDERS.map((provider) => ({
        provider,
        pattern: ANTIGRAVITY_PROVIDER_PATTERNS[provider],
        baseUrl: "acp://agy",
        envKey: null
    })),
    {
        provider: "codex",
        pattern: CODEX_MODEL_PATTERN,
        baseUrl: process.env.CODEX_ROUTER_GPT_BASE_URL ?? "https://chatgpt.com/backend-api/codex",
        envKey: null
    },
    {
        provider: "copilot",
        pattern: /^copilot$/,
        baseUrl: "acp://copilot",
        envKey: null
    },
    {
        // Web chat sites driven through the dedicated browser; both are served by
        // the one opencli bridge, which runs each site's turns in as many browser
        // tabs as its route takes concurrent requests. ChatGPT answers in
        // background tabs; Gemini's model picker does not render in one, so it
        // keeps a single tab.
        provider: "opencli-chatgpt",
        pattern: OPENCLI_CHATGPT_MODEL_PATTERN,
        baseUrl: "http://127.0.0.1:4004/v1",
        healthUrl: "http://127.0.0.1:4004/health/liveliness?provider=opencli-chatgpt",
        envKey: "CODEX_ROUTER_OPENCLI_API_KEY",
        maxConcurrentRequests: 3
    },
    {
        provider: "opencli-gemini",
        pattern: OPENCLI_GEMINI_MODEL_PATTERN,
        baseUrl: "http://127.0.0.1:4004/v1",
        healthUrl: "http://127.0.0.1:4004/health/liveliness?provider=opencli-gemini",
        envKey: "CODEX_ROUTER_OPENCLI_API_KEY",
        maxConcurrentRequests: 1
    }
];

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

interface ProviderModelsEntry {
    models: Record<string, unknown>;
    [key: string]: unknown;
}

function isProviderModelsEntry(value: unknown): value is ProviderModelsEntry {
    return isRecord(value) && isRecord(value.models);
}

function rawConfig(value: unknown): Record<string, unknown> {
    if (!isRecord(value)) throw new Error("Routing config must be an object.");
    return value;
}

function validateTierGroups(providerGroups: Record<string, unknown>, providers: Record<string, unknown>, tier: string): void {
    const groups = providerGroups[tier];
    if (!Array.isArray(groups) || groups.length === 0) throw new Error(`Routing config tier ${tier} must define provider groups.`);
    for (const group of groups) {
        if (!Array.isArray(group) || group.length === 0 || !group.every(isNonEmptyString)) {
            throw new Error(`Routing config tier ${tier} contains an invalid provider group.`);
        }
        for (const provider of group) {
            if (!Object.hasOwn(providers, provider)) throw new Error(`Routing config tier ${tier} references unknown provider ${provider}.`);
        }
    }
}

function validateRoutesBlock(routes: unknown, providers: Record<string, unknown>): void {
    if (routes === undefined) return;
    if (!isRecord(routes)) throw new Error("Routing config routes must be an object.");
    for (const provider of Object.keys(providers)) {
        const route = routes[provider];
        if (!isRecord(route) || !isNonEmptyString(route.pattern) || !isNonEmptyString(route.baseUrl)) {
            throw new Error(`Routing config provider ${provider} must define a route with pattern and baseUrl.`);
        }
        if (route.healthUrl !== undefined && typeof route.healthUrl !== "string")
            throw new Error(`Routing config provider ${provider} route healthUrl must be a string.`);
        if (route.envKey !== undefined && route.envKey !== null && typeof route.envKey !== "string")
            throw new Error(`Routing config provider ${provider} route envKey must be a string or null.`);
        if (
            route.maxConcurrentRequests !== undefined &&
            (typeof route.maxConcurrentRequests !== "number" || !Number.isSafeInteger(route.maxConcurrentRequests) || route.maxConcurrentRequests < 1)
        )
            throw new Error(`Routing config provider ${provider} route maxConcurrentRequests must be a positive integer.`);
    }
}

/**
Validate each configured model against its provider's route. Providers can
serve the same model ID, so another provider's matcher cannot decide which
configuration entries are valid.
*/
function validateProviderModelRoutes(routesInput: unknown, providers: Record<string, ProviderModelsEntry>): void {
    const routes = new Map<string, RegExp>(
        isRecord(routesInput)
            ? Object.entries(routesInput).map(([provider, route]) => [provider, new RegExp(String((route as Record<string, unknown>).pattern))])
            : DEFAULT_ROUTES.map((route) => [route.provider, route.pattern])
    );
    for (const [provider, { models }] of Object.entries(providers)) {
        // A provider without a route cannot be selected.
        const pattern = routes.get(provider);
        if (!pattern) continue;
        for (const [tier, model] of Object.entries(models)) {
            if (!isNonEmptyString(model)) throw new Error(`Routing config provider ${provider} ${tier} model must be a non-empty string.`);
            if (!canRouteModel(provider, pattern, model.trim()))
                throw new Error(`Routing config provider ${provider} ${tier} model "${model}" does not match its provider route.`);
        }
    }
}

function canRouteModel(provider: string, pattern: RegExp, model: string): boolean {
    // Named Copilot models run over ACP. The route's bare alias identifies
    // its provider-default selection.
    if (provider === "copilot") {
        return COPILOT_DECLARED_MODEL_IDS.has(model) || (model === COPILOT_DEFAULT_MODEL && pattern.test(model));
    }
    return pattern.test(model);
}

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
    if (!isRecord(links)) throw new Error(`Routing config provider ${provider} links must be an object.`);
    for (const [key, value] of Object.entries(links)) {
        if (!(PROVIDER_LINK_KINDS as readonly string[]).includes(key))
            throw new Error(`Routing config provider ${provider} has unknown link ${key}.`);
        if (!isHttpsUrl(value)) throw new Error(`Routing config provider ${provider} link ${key} must be an https URL.`);
    }
}

function validateProvidersBlock(providers: Record<string, unknown>): Record<string, ProviderModelsEntry> {
    const validated: Record<string, ProviderModelsEntry> = {};
    for (const [provider, info] of Object.entries(providers)) {
        if (!isProviderModelsEntry(info)) throw new Error(`Routing config provider ${provider} must define a models object.`);
        if (!isNonEmptyString(info.models.default)) throw new Error(`Routing config provider ${provider} must define a default model.`);
        validateProviderLinks(provider, info.links);
        validated[provider] = info;
    }
    return validated;
}

function validateRolesBlock(providerGroups: Record<string, unknown>, providers: Record<string, unknown>, roles: Record<string, unknown>): void {
    for (const role of ROLE_NAMES) {
        const roleConfig = roles[role];
        if (!isRecord(roleConfig) || !isNonEmptyString(roleConfig.tier)) throw new Error(`Routing config role ${role} must define a tier.`);
        validateTierGroups(providerGroups, providers, roleConfig.tier);
    }
}

function validateOrchestratorBlock(
    providerGroups: Record<string, unknown>,
    providers: Record<string, unknown>,
    orchestrator: Record<string, unknown>
): void {
    if (!isNonEmptyString(orchestrator.alias) || !ORCHESTRATOR_ALIAS_PATTERN.test(orchestrator.alias.trim())) {
        throw new Error("Routing config orchestrator.alias must be an autodev/<name> alias.");
    }
    if (!isNonEmptyString(orchestrator.tier)) throw new Error("Routing config orchestrator must define a tier.");
    validateTierGroups(providerGroups, providers, orchestrator.tier);
    if (orchestrator.reasoningEffort === undefined) return;
    if (!isRecord(orchestrator.reasoningEffort))
        throw new Error("Routing config orchestrator.reasoningEffort must be an object mapping providers to effort strings.");
    for (const [provider, effort] of Object.entries(orchestrator.reasoningEffort)) {
        if (!Object.hasOwn(providers, provider))
            throw new Error(`Routing config orchestrator.reasoningEffort references unknown provider ${provider}.`);
        if (!isNonEmptyString(effort)) throw new Error(`Routing config orchestrator.reasoningEffort.${provider} must be a non-empty string.`);
    }
}

export function validateRoutingConfig(value: unknown): RoutingConfig {
    const config = rawConfig(value);
    if (!isRecord(config.providerGroups)) throw new Error("Routing config requires providerGroups.");
    if (!isRecord(config.providers)) throw new Error("Routing config requires providers.");
    validateRoutesBlock(config.routes, config.providers);
    if (!isRecord(config.roles)) throw new Error("Routing config requires roles.");
    if (!isRecord(config.orchestrator)) throw new Error("Routing config requires an orchestrator block.");
    const providers = validateProvidersBlock(config.providers);
    validateProviderModelRoutes(config.routes, providers);
    validateRolesBlock(config.providerGroups, config.providers, config.roles);
    validateOrchestratorBlock(config.providerGroups, config.providers, config.orchestrator);
    const orchestratorAlias = typeof config.orchestrator.alias === "string" ? config.orchestrator.alias.trim() : "";
    const orchestratorRole = orchestratorAlias.match(AUTODEV_ROLE_PATTERN)?.[1]?.toLowerCase();
    if (orchestratorRole && Object.hasOwn(config.roles, orchestratorRole))
        throw new Error(`Routing config orchestrator.alias conflicts with the configured role alias autodev/${orchestratorRole}.`);
    return config as unknown as RoutingConfig;
}

function resolveConfigPath(environment: NodeJS.ProcessEnv): string {
    const explicit = environment.CODEX_ROUTER_CONFIG_FILE?.trim();
    if (explicit) return explicit;
    const repositoryRoot = resolveRuntimeSourceRoot(import.meta.dirname, environment.AUTODEV_REPO_ROOT);
    const repositorySource = path.join(repositoryRoot, "config", "model-routing.json");
    if (existsSync(repositorySource)) return repositorySource;
    const installedSource = `${environment.CODEX_HOME ?? `${environment.HOME ?? process.cwd()}/.codex`}/codex-model-routing.json`;
    if (existsSync(installedSource)) return installedSource;
    return repositorySource;
}

export function loadRoutingConfig(environment: NodeJS.ProcessEnv = process.env): { file: string; config: RoutingConfig } {
    const file = resolveConfigPath(environment);
    return {
        file,
        config: validateRoutingConfig(JSON.parse(readFileSync(file, "utf8")) as unknown)
    };
}

function buildRoutes(config: RoutingConfig, environment: NodeJS.ProcessEnv): ProviderRoute[] {
    if (!config.routes) return DEFAULT_ROUTES.map((route) => ({ ...route }));
    return Object.entries(config.routes).map(([provider, route]) => ({
        provider,
        pattern: new RegExp(route.pattern),
        baseUrl: provider === "codex" && environment.CODEX_ROUTER_GPT_BASE_URL ? environment.CODEX_ROUTER_GPT_BASE_URL : route.baseUrl,
        ...(route.healthUrl !== undefined && { healthUrl: route.healthUrl }),
        ...(route.envKey !== undefined && { envKey: route.envKey }),
        ...(route.maxConcurrentRequests !== undefined && {
            maxConcurrentRequests: route.maxConcurrentRequests
        })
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
    readonly agentModels: number;
}

export class RoutingPolicy {
    private runtime: RoutingRuntime;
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
    private readonly exhaustiveModelListings = new Set<string>();
    private readonly disabledAgentRoles = new Set<string>();
    private readonly agentEnablementRevisions = new Map<string, number>();
    private readonly providerLimits = new Map<string, ProviderAgentLimits>();
    private readonly localManagedTurns = new ManagedTurnReservations();
    private managedTurnAdmission: ManagedTurnAdmission | null = null;
    /**
  Per-provider, per-agent-role model preference. Agent roles that share a
  tier share its model; an entry here lets one of them (an explorer, say)
  run a different model of the same provider than its siblings.
  */
    private readonly agentModels = new Map<string, Record<string, string>>();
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
        this.runtime = runtime;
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

    private isCandidateIntentMatched(
        candidate: Pick<Candidate, "provider" | "model">,
        constraints: {
            readonly provider?: string;
            readonly model?: string;
            readonly capability?: ProviderCapability;
        }
    ): boolean {
        return (
            (constraints.provider === undefined || candidate.provider === constraints.provider) &&
            (constraints.model === undefined || candidate.model === constraints.model) &&
            (constraints.capability === undefined || this.providerCapabilityReason(candidate.provider, constraints.capability) === null)
        );
    }

    /**
  Whether the provider's current exhaustive listing omits this model, so its
  executor is known to refuse it before any work is submitted.
  */
    private isModelNotOffered(provider: string, model: string): boolean {
        const key = this.providerKey(provider);
        return this.exhaustiveModelListings.has(key) && this.discoveredProviderModels.get(key)?.has(model) !== true;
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
        if (this.isModelNotOffered(candidate.provider, candidate.model))
            return {
                eligible: false,
                blocker: `does not offer model '${candidate.model}' in its current model listing`,
                reason: "candidate_unavailable"
            };
        const exclusion = excluded.get(providerModelKey(candidate.provider, candidate.model));
        if (exclusion !== undefined)
            return {
                eligible: true,
                blocker: excludedCandidateDetail(exclusion),
                reason: exclusion
            };

        const blocker = this.allocationBlocker(candidate, now);
        if (!blocker) return { eligible: true, blocker: null, reason: "selected" };
        return {
            eligible: true,
            blocker: blocker.detail,
            reason: blocker.reason
        };
    }

    /**
  The model a provider would serve a role with, even when it cannot serve
  that role at all. An excluded provider still has a configured model, and
  naming it says which model the operator would have to switch back on.
  */
    private excludedProviderModel(provider: string, tier: string | null, scope: ProviderRole): string | null {
        if (!tier) return null;
        return this.governingAssignment(provider, scope)?.model ?? this.configuredModel(provider, tier) ?? null;
    }

    private recordConfiguredProviderExclusions(tier: string | null, scope: ProviderRole, role: string): void {
        if (!tier) return;
        for (const { provider } of this.excludedProviders(tier, scope)) {
            const model = this.excludedProviderModel(provider, tier, scope);
            recordRouterAllocationDecision({
                provider,
                model: model ?? null,
                role,
                outcome: "excluded",
                reason: "provider_ineligible"
            });
        }
    }

    private selectPinnedCandidate(pinned: SessionSelectionPin, role: string, tier: string | null, scope: ProviderRole): Candidate {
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
        const isRanked = tier !== null && this.effectiveProviderGroups(tier, scope).some((group) => group.includes(provider));
        if (!route || disabledReason !== null || !isRanked) {
            recordExcluded("provider_ineligible");
            throw new Error(`Pinned provider '${provider}' is no longer eligible for session ${sessionId} (${role}).`);
        }
        if (!this.providerReachesRoleMcp(provider, role)) {
            recordExcluded("role_mcp_unavailable");
            throw new Error(`Pinned provider '${provider}' is no longer eligible for session ${sessionId} (${role}).`);
        }
        const blocked = this.allocationBlocker({ provider, model });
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

    private unavailableCandidateDetails(tier: string, scope: ProviderRole, role: string): string {
        const blockers = this.tierServingBlockers(tier, scope);
        const excluded = this.excludedProviders(tier, scope);
        const reasons = new Map(excluded.map(({ provider, reason }) => [provider, reason]));
        for (const provider of blockers.disabled) {
            if (!reasons.has(provider)) reasons.set(provider, "disabled");
        }
        for (const provider of blockers.cannotDelegate) {
            reasons.set(provider, "delegation unavailable");
        }
        const genericReason = "no eligible model or execution transport";
        for (const provider of blockers.servable) {
            if (!reasons.has(provider)) reasons.set(provider, genericReason);
        }
        const tierProviders = this.effectiveProviderGroups(tier, scope).flat();
        for (const provider of tierProviders) {
            const known = reasons.get(provider);
            if (known !== undefined && known !== genericReason) continue;
            if (this.providerReachesRoleMcp(provider, role)) continue;
            reasons.set(provider, `its transport cannot reach the MCP surface of role '${role}'`);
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

  The order is the configured one rather than a shuffled one, because a
  verdict an operator reads must not change from one read to the next.
  Within one priority band the policy shuffles its candidates to spread the
  load, so `selected` names the highest-priority candidate that can serve
  the role, not the one the next draw would happen to pick.
  */
    private evaluateAllocationVerdictCandidates(
        role: string,
        candidates: readonly Candidate[],
        constraints: { readonly provider?: string; readonly model?: string; readonly capability?: ProviderCapability },
        excluded: ExcludedCandidates,
        now: number
    ): Map<string, AllocationCandidateVerdict> {
        const evaluated = new Map<string, AllocationCandidateVerdict>();
        for (const candidate of candidates) {
            const decision = this.evaluateAllocationCandidate(candidate, role, this.isCandidateIntentMatched(candidate, constraints), excluded, now);
            evaluated.set(candidate.provider, {
                provider: candidate.provider,
                model: candidate.model,
                status: decision.blocker === null ? "available" : "excluded",
                reason: decision.blocker === null ? null : decision.reason,
                detail: decision.blocker
            });
        }
        return evaluated;
    }

    private completeAllocationVerdicts(
        tier: string | null,
        scope: ProviderRole,
        evaluated: ReadonlyMap<string, AllocationCandidateVerdict>
    ): AllocationCandidateVerdict[] {
        if (!tier) return [];
        // The verdict includes providers that never reached the candidate chain,
        // so disabled and otherwise ineligible providers have an explanation.
        const universe = this.effectiveProviderGroups(tier, scope).flat();
        const configured = this.excludedProviders(tier, scope);
        const blockers = this.tierServingBlockers(tier, scope);
        const verdicts: AllocationCandidateVerdict[] = [];
        for (const provider of universe) {
            const candidate = evaluated.get(provider);
            if (candidate) {
                verdicts.push(candidate);
                continue;
            }
            const detail =
                configured.find((entry) => entry.provider === provider)?.reason ??
                (blockers.disabled.includes(provider)
                    ? "the provider is switched off"
                    : blockers.cannotDelegate.includes(provider)
                      ? "it cannot delegate"
                      : null);
            if (!detail) continue;
            verdicts.push({
                provider,
                model: this.excludedProviderModel(provider, tier, scope),
                status: "excluded",
                reason: "provider_ineligible",
                detail
            });
        }
        return verdicts;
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

    /**
  Move an enabled preferred provider to the front; the rest keep their order.
  */
    private preferProvider<T extends Candidate>(candidates: T[], preferred: string | null, role: ProviderRole): T[] {
        if (!preferred || !this.isProviderEnabledForRole(preferred, role)) return candidates;
        const index = candidates.findIndex((candidate) => candidate.provider === preferred);
        if (index <= 0) return candidates;
        return [candidates[index]!, ...candidates.slice(0, index), ...candidates.slice(index + 1)];
    }

    setManagedTurnAdmission(admission: ManagedTurnAdmission): void {
        this.managedTurnAdmission = admission;
    }

    /**
  Reserve before starting an executor or submitting a turn.
  */
    async reserveManagedTurn(candidate: Pick<Candidate, "provider" | "model">, subject: string, sessionId: string): Promise<() => Promise<void>> {
        const admissionBlocker = this.admissionBlocker(candidate);
        if (admissionBlocker) {
            throw new AllocationAttemptRejected(
                candidate,
                new Error(`Candidate '${candidate.provider}/${candidate.model}' is not admissible: ${admissionBlocker}.`),
                "candidate_unavailable"
            );
        }
        const blocker = this.allocationBlocker(candidate);
        if (blocker) throw new AllocationAttemptRejected(candidate, new Error(blocker.detail), blocker.reason);
        const reservation: ManagedTurnReservation = {
            id: randomUUID(),
            owner: "local",
            provider: candidate.provider,
            model: candidate.model,
            subject,
            sessionId
        };
        const admission = this.managedTurnAdmission;
        const reason = admission
            ? await admission.acquire(reservation)
            : this.localManagedTurns.acquire(reservation, this.limitsFor(candidate.provider));
        if (reason) throw new ManagedTurnAdmissionDenied(reason);
        return async () => {
            if (admission) await admission.release(reservation.id);
            else this.localManagedTurns.release(reservation.id, reservation.owner);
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
  a property of the transport, not of the operator's switches.
  */
    providerReachesRoleMcp(provider: unknown, agentRole: string | null | undefined): boolean {
        if (typeof provider !== "string" || provider.trim().length === 0) return false;
        const role = agentRole?.trim().toLowerCase();
        if (!role || !hasRoleContract(role)) return true;
        const contract = roleContract(role);
        return doesProviderDeliverRoleMcp(provider, contract.mcp ?? []);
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

    /**
  Whether the provider's agent limits refuse one more agent, and which.
  
  The limits bound how many agents run on the provider at once: `perSession`
  within one session (the root and its subagents share a session id),
  `acrossSessions` over every session. `live` is the provider's live agents.
  An agent already among them is continuing, not arriving, so it is never
  refused -- a lowered limit gates new agents rather than cutting off the
  ones mid-turn. An agent without a session id is its own session.
  */
    agentLimitReason(provider: unknown, agent: LiveProviderAgent, live: readonly LiveProviderAgent[]): AgentLimitReason | null {
        return providerAgentLimitReason(this.limitsFor(provider), agent, live);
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
  provider. Only agent roles the routing config names are accepted; the
  orchestrator is governed by its provider-role assignment instead.
  */
    setAgentModel(provider: unknown, agentRole: unknown, model: string | null): void {
        if (typeof agentRole !== "string" || typeof provider !== "string" || !provider.trim()) return;
        const key = this.providerKey(provider);
        const role = agentRole.trim().toLowerCase();
        if (!Object.hasOwn(this.config.providers, key) || !Object.hasOwn(this.config.roles, role)) return;
        const next = { ...this.agentModels.get(key) };
        if (model === null || !model.trim()) delete next[role];
        else next[role] = model.trim();
        if (Object.keys(next).length === 0) this.agentModels.delete(key);
        else this.agentModels.set(key, next);
        this.emitMutation();
    }

    /**
  Forget an operator model choice the provider said it does not have.
  
  A role assignment or agent-role preference can name a model id the
  provider later stops recognising: opencli renamed Gemini's models
  (`4-argon-complex-tasks` became `4-argon`), and the persisted orchestrator
  assignment kept the old id. Every request then picked that id, was refused
  as an unknown model, cooled the model down for a few minutes, and tried it
  again -- about twenty failed hops per session, each spending seconds
  before the router fell through to the next provider. The provider's
  refusal is the authority: the choice is cleared, so the role falls back to
  the tier's configured model. A configured model is never cleared here; a
  refusal of one is a provider fault the cooldown handles.
  
  Returns whether any choice named the model.
  */
    forgetRejectedModel(provider: unknown, model: unknown): boolean {
        if (typeof provider !== "string" || typeof model !== "string") return false;
        const key = this.providerKey(provider);
        const modelId = model.trim();
        if (!modelId || !Object.hasOwn(this.config.providers, key)) return false;
        const configured = this.config.providers[key]?.models ?? {};
        if (Object.values(configured).some((id) => id.trim() === modelId)) return false;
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
  models, provider-wide disables, model disables, and provider agent
  limits -- in one atomic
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
            agentModels: this.agentModels.values().reduce((total, models) => total + Object.keys(models).length, 0)
        };
        this.roleAssignments.clear();
        this.agentModels.clear();
        this.disabledProviders.clear();
        this.disabledModels.clear();
        this.providerLimits.clear();
        this.emitMutation();
        return counts;
    }

    /**
  Every configured provider and model pair with the tiers it serves.
  */
    configuredModels(): ConfiguredModel[] {
        const byModel = new Map<string, ConfiguredModel>();
        for (const [provider, { models }] of Object.entries(this.config.providers)) {
            for (const [tier, rawModel] of Object.entries(models)) {
                const model = rawModel.trim();
                const key = providerModelKey(provider, model);
                const entry = byModel.get(key) ?? { model, provider, tiers: [] };
                entry.tiers.push(tier);
                byModel.set(key, entry);
            }
        }
        return byModel.values().toArray();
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
  Replace a provider's model snapshot, including published declarations.
  */
    setDiscoveredProviderModels(
        provider: unknown,
        models: readonly ControlApiDiscoveredProviderModel[],
        { exhaustive = false }: { readonly exhaustive?: boolean } = {}
    ): void {
        if (typeof provider !== "string" || !provider.trim()) return;
        const key = this.providerKey(provider);
        // Only a fresh exhaustive listing proves a model is not offered; a
        // stale, restored or partial one never does.
        if (exhaustive) this.exhaustiveModelListings.add(key);
        else this.exhaustiveModelListings.delete(key);
        const discovered = new Map<string, DiscoveredProviderModel>();
        for (const model of models) {
            if (typeof model.id !== "string" || model.id.trim() !== model.id) continue;
            const routeability = model.routeability.status === "unsupported" ? model.routeability : this.modelRouteability(key, model.id);
            discovered.set(model.id, { ...model, routeability, provider: key });
        }
        this.discoveredProviderModels.set(key, discovered);
    }

    modelRouteability(provider: string, modelId: string): ControlApiDiscoveredProviderModel["routeability"] {
        const route = this.providerRoute(provider);
        return route && canRouteModel(route.provider, route.pattern, modelId)
            ? { status: "supported" }
            : {
                  status: "unsupported",
                  reason: "Runtime has no route for this model ID."
              };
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
        const configured = this.config.providers[key]?.models ?? {};
        return (
            Object.values(configured).some((configuredId) => configuredId.trim() === modelId) ||
            this.discoveredProviderModels.get(key)?.get(modelId)?.routeability.status === "supported"
        );
    }

    isConfiguredModel(model: unknown): model is string {
        return typeof model === "string" && this.configuredModels().some((entry) => entry.model === model.trim());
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
            this.agentModels.clear();
            if (!isRecord(state)) return;

            this.restoreRoleAssignments(state.roleAssignments);
            this.restoreDisabledModels(state.disabledModels);
            this.restoreDisabledProviders(state.disabledProviders);
            this.restoreDisabledAgentRoles(state.disabledAgentRoles);
            this.restoreAgentEnablementRevisions(state.agentEnablementRevisions);
            this.restoreProviderLimits(state.providerLimits);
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
  A tier's effective priority groups, best first.
  
  `providerGroups` is the default ranking; an operator's assignment for the
  tier's governing role overrides it. A provider assigned priority N joins
  group N whether or not the routing config lists it for the tier -- which is
  how an opt-in provider such as opencli enters routing from the Console --
  and one assigned `disabled` leaves the tier. A provider neither listed nor
  assigned does not serve the tier. Before this, the Console's P1/P2/P3 were
  persisted and reported but never read: order came from the config alone,
  and the `default`/`smart` assignments steered nothing.
  */
    effectiveProviderGroups(tier: string, role: ProviderRole): string[][] {
        const configured = new Map<string, number>();
        const configuredGroups = this.config.providerGroups[tier] ?? [];
        for (const [index, group] of configuredGroups.entries())
            for (const raw of group) {
                const provider = this.providerKey(raw);
                if (!configured.has(provider)) configured.set(provider, index + 1);
            }
        const ranked = new Map<number, string[]>();
        const candidates = [...configured.keys(), ...this.providerIds().filter((provider) => !configured.has(provider))];
        for (const provider of candidates) {
            const assignment = this.governingAssignment(provider, role);
            if (assignment?.priority === "disabled") continue;
            const rank = typeof assignment?.priority === "number" ? assignment.priority : configured.get(provider);
            if (rank === undefined) continue;
            ranked.set(rank, [...(ranked.get(rank) ?? []), provider]);
        }
        return [...ranked].sort(([left], [right]) => left - right).map(([, providers]) => providers);
    }

    /**
  Every configured tier's effective groups, under the role that governs it.
  */
    effectiveTierGroups(): Record<string, string[][]> {
        return Object.fromEntries(
            Object.keys(this.config.providerGroups).map((tier) => [
                tier,
                this.effectiveProviderGroups(tier, tier === this.config.orchestrator.tier ? "orchestrator" : "subagent")
            ])
        );
    }

    /**
  The one-based position of a provider in each effective tier's populated groups.
  */
    providerTierPriorities(provider: string): { tier: string; group: number }[] {
        return Object.entries(this.effectiveTierGroups()).flatMap(([tier, groups]) => {
            const index = groups.findIndex((group) => group.includes(provider));
            return index === -1 ? [] : { tier, group: index + 1 };
        });
    }

    providerPriority(tier: string, random = Math.random, role: ProviderRole = "subagent"): string[] {
        const providers: string[] = [];
        for (const group of this.effectiveProviderGroups(tier, role)) {
            for (const provider of this.shuffleGroup(group, random)) {
                if (!this.canProviderServeRole(provider, role)) continue;
                providers.push(provider);
            }
        }
        return providers;
    }

    /**
  Why a tier has no provider to serve it, split by cause.
  
  An empty candidate list has two very different reasons, and the operator
  can only act on one of them: every provider is switched off (the enable
  switches are the fix), or the only enabled provider cannot serve the tier
  at all (no switch will make it serve). The router used to report the first
  cause for both, which sent the operator to a control surface that could
  not fix anything.
  */
    tierServingBlockers(
        tier: string,
        role: ProviderRole
    ): {
        readonly disabled: string[];
        readonly cannotDelegate: string[];
        readonly servable: string[];
    } {
        const disabled: string[] = [];
        const cannotDelegate: string[] = [];
        const servable: string[] = [];
        for (const provider of this.effectiveProviderGroups(tier, role).flat()) {
            if (!this.isProviderEnabledForRole(provider, role)) disabled.push(provider);
            else if (this.providerRoleCapabilityReason(provider, role) === null) {
                servable.push(provider);
            } else {
                cannotDelegate.push(provider);
            }
        }
        return { disabled, cannotDelegate, servable };
    }

    /**
  The providers a tier cannot use, and why each one is out.
  
  A provider that is switched off, whose governing role is disabled, or
  whose model is switched off never becomes a candidate: it is dropped
  before the chain runs, without a word. The chain's refusal then names
  only the providers it tried, which reads as though the others had never
  been configured -- and an operator who had enabled a provider for a role
  could not see why it was never asked.
  
  Only providers the operator has configured are named. A provider that
  belongs to no tier is not excluded from it; it was never in it.
  */
    excludedProviders(tier: string, role: ProviderRole): Array<{ provider: string; reason: string }> {
        const excluded: Array<{ provider: string; reason: string }> = [];
        const servable = new Set(this.providerPriority(tier, () => 0, role));
        for (const provider of this.providerIds()) {
            if (servable.has(provider)) continue;
            const assignments = this.roleAssignments.get(provider) ?? {};
            if (Object.keys(assignments).length === 0) continue;
            if (!this.isProviderEnabled(provider)) {
                excluded.push({
                    provider,
                    reason: "the provider is switched off"
                });
                continue;
            }
            const governing = this.governingAssignment(provider, role);
            const governingRole = role === "orchestrator" ? "orchestrator" : "subagent";
            if (governing?.priority === "disabled") {
                excluded.push({
                    provider,
                    reason: `its ${governingRole} role is disabled`
                });
                continue;
            }
            const roleAssignment = this.assignmentFor(provider, role);
            if (roleAssignment?.priority === "disabled") {
                excluded.push({
                    provider,
                    reason: `its ${role} role is disabled`
                });
                continue;
            }
            const model = governing?.model ?? this.configuredModel(provider, tier);
            if (model && !this.isModelEnabled(provider, model)) {
                excluded.push({
                    provider,
                    reason: `its model ${model} is switched off`
                });
                continue;
            }
            excluded.push({
                provider,
                reason: "it has no priority for this tier"
            });
        }
        return excluded;
    }

    roleForModel(model: unknown): string | null {
        if (typeof model !== "string") return null;
        const match = model.trim().match(AUTODEV_ROLE_PATTERN);
        const role = match?.[1]?.toLowerCase();
        return role && Object.hasOwn(this.config.roles, role) ? role : null;
    }

    /**
  The capability tier one role is served by, or null when it names none.
  */
    tierForRole(role: unknown): string | null {
        if (typeof role !== "string" || role.trim().length === 0) return null;
        return this.config.roles[role.trim().toLowerCase()]?.tier ?? null;
    }

    /**
  The providers that can serve the orchestrator tier at all.
  */
    orchestratorCapableProviders(): string[] {
        return this.providerIds().filter((provider) => this.providerRoleCapabilityReason(provider, "orchestrator") === null);
    }

    /**
  The configured AutoDev alias that names one executable Agent role.
  
  The execution contract defines Agent capabilities, but it cannot disable
  an Agent in pinned RuleSync 43.8.0. The Router's `roles` map is the
  authoritative source for names that can actually enter through
  `autodev/<role>`; the orchestrator uses its dedicated alias.
  */
    agentModelAlias(agentRole: unknown): string | null {
        if (typeof agentRole !== "string" || agentRole.trim().length === 0) return null;
        const role = agentRole.trim().toLowerCase();
        if (role === "orchestrator") {
            const alias = this.config.orchestrator.alias.trim();
            return AUTODEV_ROLE_PATTERN.test(alias) && this.roleForModel(alias) === null ? alias : null;
        }
        const alias = `autodev/${role}`;
        return this.roleForModel(alias) === role && alias !== this.config.orchestrator.alias.trim() ? alias : null;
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

    tierCandidates(tier: string | undefined, random = Math.random, role: ProviderRole = "subagent", agentRole: string | null = null): Candidate[] {
        if (!tier) return [];
        return this.providerPriority(tier, random, role).flatMap((provider) => {
            // A provider-role assignment's model is the operator's explicit choice for
            // this provider and role; the tier's configured model is the default it
            // falls back to. Reading only the tier made the model half of a role
            // assignment write-only: the control API validated it, persisted it, and
            // reported `converged` -- reading back the same in-memory object it had
            // just written -- while every request resolved the tier's model instead.
            // The Console's model selector therefore reported a change that no request
            // ever saw, which is why choosing Claude Opus on a provider could not alter
            // the model that ran.
            // An agent-role preference narrows that choice to one of the tier's
            // roles, so an explorer can run a faster model than the workers
            // sharing its tier.
            const assignment = this.governingAssignment(provider, role);
            const model = this.agentModelFor(provider, agentRole) ?? assignment?.model ?? this.configuredModel(provider, tier);
            if (!model || !this.isModelEnabled(provider, model)) return [];
            const route = this.providerRoute(provider);
            if (!route || !this.isModelAvailableForProvider(provider, model)) return [];
            const configuredEffort =
                assignment?.reasoningEffort ?? (role === "orchestrator" ? (this.config.orchestrator.reasoningEffort?.[provider] ?? null) : null);
            return {
                ...route,
                model,
                ...(configuredEffort !== null && {
                    reasoningEffort: configuredEffort
                })
            };
        });
    }

    /**
  Exact effective-model quota decisions used by Control API and allocation.
  */
    routingQuota(provider: string, now = Date.now()) {
        const models = new Set<string>();
        for (const candidate of [
            ...this.orchestratorCandidates(() => 0),
            ...Object.keys(this.config.roles).flatMap((role) => this.roleCandidates(role, () => 0))
        ]) {
            if (candidate.provider === provider) models.add(candidate.model);
        }
        return {
            models: [...models].sort(compareStrings).map((model) => ({
                model,
                exclusion: QUOTA_POLL.exclusion({ provider, model }, now)
            }))
        };
    }

    /**
  Why the policy would not admit this exact provider/model pair, or null when
  it would.

  Admission asks a positive question — "is this a candidate the policy could
  have selected?" — so a provider the Runtime has no route for, and a model
  that provider's route cannot carry, are refused. The enablement predicates
  answer only the operator's switch and answer yes for names the Runtime has
  never heard of, so on their own they admit turns the Router would never
  route. Every managed-turn gate asks this question, so a worker, the local
  policy and the shared-state authority reach the same verdict.
  */
    admissionBlocker(candidate: Pick<Candidate, "provider" | "model">): string | null {
        if (typeof candidate.provider !== "string" || candidate.provider.trim().length === 0) return "the candidate names no provider";
        if (typeof candidate.model !== "string" || candidate.model.trim().length === 0) return "the candidate names no model";
        const route = this.providerRoute(candidate.provider);
        if (!route) return "the Runtime has no route for this provider";
        if (!canRouteModel(route.provider, route.pattern, candidate.model.trim())) return "the provider's route cannot carry this model";
        if (!this.isProviderEnabled(candidate.provider)) return "the provider is disabled";
        if (!this.isModelEnabled(candidate.provider, candidate.model)) return "the model is disabled";
        return null;
    }

    /**
  Shared availability guard for all managed allocations and pinned turns.
  */
    allocationBlocker(candidate: Pick<Candidate, "provider" | "model">, now = Date.now()): CandidateAllocationBlocker | null {
        const quota = this.runtime.quotaExclusion ? this.runtime.quotaExclusion(candidate, now) : QUOTA_POLL.exclusion(candidate, now);
        if (quota) {
            return {
                detail: `quota exhausted (${quota.scope}, ${quota.limitingWindowId}${quota.resetsAt ? `, resets ${quota.resetsAt}` : ""})`,
                reason: "quota_exhausted"
            };
        }
        const cooldown = this.runtime.cooldown
            ? this.runtime.cooldown(candidate.provider, now, candidate.model)
            : COOLDOWNS.get(candidate.provider, now, candidate.model);
        return cooldown
            ? {
                  detail: "cooling down",
                  reason: providerAllocationLimitReason(cooldown.failureClass) ?? "cooling_down"
              }
            : null;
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
    ): readonly AllocationCandidateVerdict[] {
        const scope: ProviderRole = role === "orchestrator" ? "orchestrator" : "subagent";
        const tier = scope === "orchestrator" ? this.config.orchestrator.tier : this.tierForRole(role);
        if (this.isAgentEnabled(role) === false) return [];
        const candidates = scope === "orchestrator" ? this.orchestratorCandidates(() => 0) : this.roleCandidates(role, () => 0);
        const evaluated = this.evaluateAllocationVerdictCandidates(role, candidates, constraints, excluded, now);
        const verdicts = this.completeAllocationVerdicts(tier, scope, evaluated);
        const preferred = verdicts.findIndex((verdict) => verdict.status === "available");
        if (preferred !== -1) verdicts[preferred] = { ...verdicts[preferred]!, status: "selected" };
        return verdicts;
    }

    /**
  One role's effective allocation verdict, with the tier it resolves to.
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
        const tier = role === "orchestrator" ? this.config.orchestrator.tier : this.tierForRole(role);
        return {
            role,
            tier,
            candidates: this.allocationVerdict(role, constraints, excluded, now)
        };
    }

    /**
  The request's own record of the decision: every candidate the tier names,
  each with the reason it was refused, and the candidate this request used
  marked as the one that was chosen.

  This is the effective verdict the Control API publishes, read with the
  exclusions this chain has already made, and with the candidate the request
  actually used marked as the chosen one. A request that hopped therefore
  names every provider it could have used and the one it did use, and a
  request that fell back names the provider that refused it and why.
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
        const verdict = this.allocationVerdict(role, constraints, excluded, now);
        // The verdict names the candidate the policy would take. This request
        // may have taken another one from the same band, so the verdict's choice
        // is available and the request's own choice is the selected one.
        const trail = verdict.map((candidate) => (candidate.status === "selected" ? { ...candidate, status: "available" as const } : candidate));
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
        // The candidate the request used is the selected one, and a selected
        // candidate carries no reason: it was not refused.
        return trail.map((candidate, position) =>
            position === index
                ? {
                      ...candidate,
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
        const scope = role === "orchestrator" ? "orchestrator" : "subagent";
        const tier = scope === "orchestrator" ? this.config.orchestrator.tier : this.tierForRole(role);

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
            return this.selectPinnedCandidate(pinned, role, tier, scope);
        }

        const rawCandidates = scope === "orchestrator" ? this.orchestratorCandidates() : this.roleCandidates(role);
        this.recordConfiguredProviderExclusions(tier, scope, role);
        const rejected: Array<{ detail: string; reason: RouterAllocationReason }> = [];
        const now = Date.now();
        for (const candidate of rawCandidates) {
            const decision = this.evaluateAllocationCandidate(candidate, role, this.isCandidateIntentMatched(candidate, constraints), excluded, now);
            this.recordCandidateDecision(candidate, role, decision, excluded);
            if (!decision.blocker) return candidate;
            if (decision.eligible) {
                rejected.push({
                    detail: `${candidate.provider}/${candidate.model}: ${decision.blocker}`,
                    reason: decision.reason
                });
            }
        }
        if (rejected.length > 0) {
            throw new AllocationUnavailableError(
                `All eligible provider candidates for role '${role}' are unavailable: ${rejected.map(({ detail }) => detail).join("; ")}.`,
                { providerLimitReached: rejected.every(({ reason }) => isProviderAllocationLimitReason(reason)) }
            );
        }

        const isConstrained = constraints.provider !== undefined || constraints.model !== undefined || constraints.capability !== undefined;
        if (isConstrained) {
            throw new AllocationUnavailableError(
                `No eligible provider candidate for role '${role}' matches execution constraints (provider: ${constraints.provider ?? "any"}, model: ${constraints.model ?? "any"}, capability: ${constraints.capability ?? "any"}).`
            );
        }
        const details = tier ? this.unavailableCandidateDetails(tier, scope, role) : "";
        throw new AllocationUnavailableError(`No eligible provider candidate found for role '${role}'.${details ? ` ${details}.` : ""}`);
    }

    /**
  One bounded allocation fallback loop. The executor alone can attest to
  safe rejection; arbitrary prompt/transport failures are never replayed.
  Each retry re-evaluates live state and excludes every attempted route.

  An exclusion carries the reason the attempt was refused, so the next
  selection reports why the candidate was left rather than only that it was
  left. The last exclusion is reported here, because no further selection
  walks it.
  */
    executeWithAllocationFallback<T>(
        role: string,
        attempt: (excluded: ExcludedCandidates) => Promise<T>,
        options: { readonly signal?: AbortSignal } = {}
    ): Promise<T> {
        const { signal } = options;
        const excluded = new Map<string, Exclude<RouterAllocationReason, "selected">>();
        const maxAttempts = this.providerIds().length;

        const attemptNext = async (index: number, lastRejection?: AllocationAttemptRejected): Promise<T> => {
            if (index >= maxAttempts) {
                throw new AllocationUnavailableError(lastRejection?.message ?? `No provider allocation for role '${role}'.`, {
                    cause: lastRejection?.cause,
                    providerLimitReached: excluded.size > 0 && excluded.values().every(isProviderAllocationLimitReason)
                });
            }
            signal?.throwIfAborted();
            try {
                return await attempt(excluded);
            } catch (error) {
                if (lastRejection && error instanceof AllocationUnavailableError) {
                    throw new AllocationUnavailableError(`${lastRejection.message}; ${error.message}`, {
                        cause: lastRejection.cause,
                        providerLimitReached: error.providerLimitReached && excluded.values().every(isProviderAllocationLimitReason)
                    });
                }
                if (!(error instanceof AllocationAttemptRejected)) throw error;
                const key = providerModelKey(error.candidate.provider, error.candidate.model);
                if (excluded.has(key)) throw error.cause;
                excluded.set(key, error.reason);
                // The exclusion is reported where it happens: the next
                // selection may not walk this candidate at all.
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
        const candidates = this.tierCandidates(
            typeof role === "string" ? this.config.roles[role]?.tier : undefined,
            random,
            "subagent",
            role ?? null
        );
        return this.preferProvider(candidates, preferred, "subagent");
    }

    orchestratorCandidates(random = Math.random, preferred: string | null = null): OrchestratorCandidate[] {
        const candidates = this.tierCandidates(this.config.orchestrator.tier, random, "orchestrator").map((candidate) => ({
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

    configuredModel(provider: string, tier: string = "default"): string | undefined {
        const providerModels = this.config.providers[provider]?.models;
        return providerModels?.[tier] || providerModels?.default;
    }

    /**
  The model each of a provider's configured tiers is routed to: the
  operator's Console assignment for the role that governs the tier, else
  the routing config's. Status reported the config's alone, so a Console
  assignment of ChatGPT's Advanced level to every opencli-chatgpt tier
  read as `default: balanced` while every worker turn ran on Advanced.
  */
    effectiveModels(provider: string): Record<string, string> {
        const models = this.config.providers[provider]?.models ?? {};
        return Object.fromEntries(Object.keys(models).map((tier) => [tier, this.tierModel(provider, tier) ?? ""]));
    }

    /**
  The model a provider serves a tier with, before any agent-role model.
  */
    tierModel(provider: string, tier: string): string | undefined {
        return (
            this.governingAssignment(provider, tier === this.config.orchestrator.tier ? "orchestrator" : "subagent")?.model ??
            this.configuredModel(provider, tier)
        );
    }

    get orchestratorModel(): string {
        return this.configuredModel("codex", "orchestrator") ?? "gpt-6-luna";
    }

    get smartModel(): string {
        return this.configuredModel("codex", "smart") ?? "gpt-6-sol";
    }
}
