import { isRecord, type ProviderRole, type ProviderRoleAssignment } from "@simulatorlife/autodev-core";

const MAX_PRIORITY_BANDS = 3;

export interface ShippedProviderConnectivity {
    readonly baseUrl: string;
    readonly healthUrl?: string;
    readonly envKey?: string | null;
    readonly maxConcurrentRequests?: number;
}

export interface ExtractedLegacyPreferences {
    readonly roleAssignments: Record<string, Partial<Record<ProviderRole, ProviderRoleAssignment>>>;
    readonly agentModels: Record<string, Record<string, string>>;
}

export type ExtractionFailure = {
    readonly ok: false;
    readonly reason: "invalid_legacy_json" | "unrepresentable_legacy_config";
    readonly diagnostic: string;
};

export type ExtractionResult<T> = ExtractionFailure | { readonly ok: true; readonly value: T };

const ALLOWED_LEGACY_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(["$schema", "providerGroups", "routes", "providers", "roles", "orchestrator"]);

export function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

export function trimmedString(value: unknown): string | null {
    return isNonEmptyString(value) ? value.trim() : null;
}

function normalizeProviderGroup(group: unknown, tierName: string, knownProviders?: ReadonlySet<string>): ExtractionResult<string[]> {
    if (!Array.isArray(group)) {
        return {
            ok: false,
            reason: "invalid_legacy_json",
            diagnostic: `Legacy providerGroups.${tierName} contains a non-array priority group.`
        };
    }
    const normalizedGroup: string[] = [];
    for (const rawProvider of group) {
        const provider = trimmedString(rawProvider)?.toLowerCase();
        if (!provider) {
            return {
                ok: false,
                reason: "invalid_legacy_json",
                diagnostic: `Legacy providerGroups.${tierName} contains an empty or non-string provider entry.`
            };
        }
        if (knownProviders && !knownProviders.has(provider)) {
            return {
                ok: false,
                reason: "unrepresentable_legacy_config",
                diagnostic: `Legacy providerGroups.${tierName} references unknown provider '${provider}'. Register it in providers.jsonc or remove it from the legacy file before retrying.`
            };
        }
        if (!normalizedGroup.includes(provider)) normalizedGroup.push(provider);
    }
    return { ok: true, value: normalizedGroup };
}

function normalizeProviderGroups(
    rawGroups: unknown,
    tierName: string,
    knownProviders?: ReadonlySet<string>
): ExtractionResult<{ readonly groups: string[][]; readonly priorities: Map<string, 1 | 2 | 3> }> {
    if (!Array.isArray(rawGroups)) {
        return {
            ok: false,
            reason: "invalid_legacy_json",
            diagnostic: `Legacy providerGroups.${tierName} must be an array of provider groups.`
        };
    }

    const nonEmptyGroups: string[][] = [];
    for (const group of rawGroups) {
        const parsed = normalizeProviderGroup(group, tierName, knownProviders);
        if (!parsed.ok) return parsed;
        if (parsed.value.length > 0) nonEmptyGroups.push(parsed.value);
    }

    if (nonEmptyGroups.length > MAX_PRIORITY_BANDS) {
        return {
            ok: false,
            reason: "unrepresentable_legacy_config",
            diagnostic: `Legacy providerGroups.${tierName} defines ${nonEmptyGroups.length} priority bands, but Runtime priorities support at most ${MAX_PRIORITY_BANDS}. Consolidate priority bands before retrying migration.`
        };
    }

    const priorities = new Map<string, 1 | 2 | 3>();
    for (const [index, group] of nonEmptyGroups.entries()) {
        const rank = (index + 1) as 1 | 2 | 3;
        for (const provider of group) {
            if (!priorities.has(provider)) priorities.set(provider, rank);
        }
    }
    return { ok: true, value: { groups: nonEmptyGroups, priorities } };
}

function areGroupsEqual(left: readonly (readonly string[])[], right: readonly (readonly string[])[]): boolean {
    if (left.length !== right.length) return false;
    for (const [index, leftGroup] of left.entries()) {
        const leftSet = new Set(leftGroup);
        const rightSet = new Set(right[index]);
        if (leftSet.size !== rightSet.size) return false;
        for (const item of leftSet) {
            if (!rightSet.has(item)) return false;
        }
    }
    return true;
}

function connectivityDifferences(rawRoute: Record<string, unknown>, shipped: ShippedProviderConnectivity): string[] {
    const differences: string[] = [];
    if (rawRoute.baseUrl !== undefined && trimmedString(rawRoute.baseUrl) !== shipped.baseUrl.trim()) {
        differences.push("baseUrl");
    }
    if (rawRoute.healthUrl !== undefined && (trimmedString(rawRoute.healthUrl) ?? undefined) !== (shipped.healthUrl?.trim() ?? undefined)) {
        differences.push("healthUrl");
    }
    if (rawRoute.envKey !== undefined) {
        const legacyEnvironmentKey = rawRoute.envKey === null ? null : trimmedString(rawRoute.envKey);
        const shippedEnvironmentKey = shipped.envKey === undefined ? null : shipped.envKey;
        if (legacyEnvironmentKey !== shippedEnvironmentKey) differences.push("envKey");
    }
    if (rawRoute.maxConcurrentRequests !== undefined && rawRoute.maxConcurrentRequests !== shipped.maxConcurrentRequests) {
        differences.push("maxConcurrentRequests");
    }
    return differences;
}

function validateRouteEntryConnectivity(
    rawProvider: string,
    rawRoute: unknown,
    knownProviders: ReadonlySet<string> | undefined,
    normalizedShipped: ReadonlyMap<string, ShippedProviderConnectivity> | null
): ExtractionResult<void> {
    const provider = rawProvider.trim().toLowerCase();
    if (knownProviders && !knownProviders.has(provider)) {
        return {
            ok: false,
            reason: "unrepresentable_legacy_config",
            diagnostic: `Legacy routes.${rawProvider} defines connectivity for unknown provider '${provider}'. Move custom provider connectivity into providers.jsonc before removing the legacy file.`
        };
    }
    if (!isRecord(rawRoute)) {
        return { ok: false, reason: "invalid_legacy_json", diagnostic: `Legacy routes.${rawProvider} must be an object.` };
    }
    const hasConnectivity =
        rawRoute.baseUrl !== undefined ||
        rawRoute.healthUrl !== undefined ||
        rawRoute.envKey !== undefined ||
        rawRoute.maxConcurrentRequests !== undefined;
    if (!hasConnectivity) return { ok: true, value: undefined };

    if (!normalizedShipped) {
        return {
            ok: false,
            reason: "unrepresentable_legacy_config",
            diagnostic: `Legacy routes.${rawProvider} defines provider connectivity overrides that cannot be verified against shipped providers.jsonc. Move custom connectivity to providers.jsonc before retrying migration.`
        };
    }
    const shipped = normalizedShipped.get(provider);
    if (!shipped) {
        return {
            ok: false,
            reason: "unrepresentable_legacy_config",
            diagnostic: `Legacy routes.${rawProvider} defines connectivity for provider '${provider}' which is not present in shipped providers.jsonc. Move it to providers.jsonc before retrying migration.`
        };
    }
    const differences = connectivityDifferences(rawRoute, shipped);
    if (differences.length > 0) {
        return {
            ok: false,
            reason: "unrepresentable_legacy_config",
            diagnostic: `Legacy routes.${rawProvider} customizes ${differences.join(", ")}, which cannot be stored in codex-router-state.json. Copy those connection overrides into providers.jsonc before retrying migration.`
        };
    }
    return { ok: true, value: undefined };
}

function validateLegacyRoutesConnectivity(
    legacy: Record<string, unknown>,
    knownProviders?: ReadonlySet<string>,
    shippedProviders?: Readonly<Record<string, ShippedProviderConnectivity>>
): ExtractionResult<void> {
    if (legacy.routes === undefined) return { ok: true, value: undefined };
    if (!isRecord(legacy.routes)) {
        return { ok: false, reason: "invalid_legacy_json", diagnostic: "Legacy 'routes' section must be an object." };
    }
    const normalizedShipped = shippedProviders
        ? new Map(Object.entries(shippedProviders).map(([key, value]) => [key.trim().toLowerCase(), value]))
        : null;
    for (const [rawProvider, rawRoute] of Object.entries(legacy.routes)) {
        const entryResult = validateRouteEntryConnectivity(rawProvider, rawRoute, knownProviders, normalizedShipped);
        if (!entryResult.ok) return entryResult;
    }
    return { ok: true, value: undefined };
}

function validateLegacyTopLevelShape(legacy: Record<string, unknown>): ExtractionResult<void> {
    for (const key of Object.keys(legacy)) {
        if (!ALLOWED_LEGACY_TOP_LEVEL_KEYS.has(key)) {
            return {
                ok: false,
                reason: "unrepresentable_legacy_config",
                diagnostic: `Legacy routing config contains unrecognized top-level key '${key}' that cannot be migrated without risking data loss. Review and remove or reconcile it before retrying migration.`
            };
        }
    }
    for (const section of ["providerGroups", "providers", "roles", "orchestrator"] as const) {
        if (legacy[section] !== undefined && !isRecord(legacy[section])) {
            return { ok: false, reason: "invalid_legacy_json", diagnostic: `Legacy '${section}' section must be an object.` };
        }
    }
    return { ok: true, value: undefined };
}

function extractProvidersByKey(
    providersRaw: Record<string, unknown>,
    knownProviders?: ReadonlySet<string>
): ExtractionResult<Map<string, Record<string, unknown>>> {
    const providersByKey = new Map<string, Record<string, unknown>>();
    for (const [rawName, rawEntry] of Object.entries(providersRaw)) {
        const provider = rawName.trim().toLowerCase();
        if (knownProviders && !knownProviders.has(provider)) {
            return {
                ok: false,
                reason: "unrepresentable_legacy_config",
                diagnostic: `Legacy providers.${rawName} references unknown provider '${provider}'. Register it in providers.jsonc or remove it before retrying migration.`
            };
        }
        if (!isRecord(rawEntry)) {
            return { ok: false, reason: "invalid_legacy_json", diagnostic: `Legacy providers.${rawName} must be an object.` };
        }
        providersByKey.set(provider, rawEntry);
    }
    return { ok: true, value: providersByKey };
}

function extractOrchestratorEffort(
    rawEffort: Record<string, unknown>,
    knownProviders?: ReadonlySet<string>
): ExtractionResult<Record<string, unknown>> {
    const effort: Record<string, unknown> = {};
    for (const [rawName, value] of Object.entries(rawEffort)) {
        const provider = rawName.trim().toLowerCase();
        if (knownProviders && !knownProviders.has(provider)) {
            return {
                ok: false,
                reason: "unrepresentable_legacy_config",
                diagnostic: `Legacy orchestrator.reasoningEffort.${rawName} references unknown provider '${provider}'.`
            };
        }
        effort[provider] = value;
    }
    return { ok: true, value: effort };
}

function validateAdditionalTierGroups(
    providerGroups: Record<string, unknown>,
    orchestratorTier: string,
    hasSubagentGroups: boolean,
    subagentGroups: readonly (readonly string[])[],
    knownProviders?: ReadonlySet<string>
): ExtractionResult<void> {
    for (const [tierName, rawGroups] of Object.entries(providerGroups)) {
        if (tierName === orchestratorTier || tierName === "default") continue;
        const parsedTier = normalizeProviderGroups(rawGroups, tierName, knownProviders);
        if (!parsedTier.ok) return parsedTier;
        if (!hasSubagentGroups || !areGroupsEqual(parsedTier.value.groups, subagentGroups)) {
            return {
                ok: false,
                reason: "unrepresentable_legacy_config",
                diagnostic: `Legacy providerGroups.${tierName} defines distinct per-tier priority groups that cannot be losslessly represented in Runtime's orchestrator/subagent scopes. Reconcile or remove providerGroups.${tierName} before retrying migration.`
            };
        }
    }
    return { ok: true, value: undefined };
}

interface LegacyExtractionContext {
    readonly orchestratorTier: string;
    readonly hasOrchestratorGroups: boolean;
    readonly hasSubagentGroups: boolean;
    readonly orchestratorPriorities: ReadonlyMap<string, 1 | 2 | 3>;
    readonly subagentPriorities: ReadonlyMap<string, 1 | 2 | 3>;
    readonly orchestratorEffort: Record<string, unknown>;
    readonly roles: Record<string, unknown>;
}

function extractProviderRoleAssignments(
    provider: string,
    models: Record<string, unknown>,
    context: LegacyExtractionContext
): Partial<Record<ProviderRole, ProviderRoleAssignment>> {
    const assignments: Partial<Record<ProviderRole, ProviderRoleAssignment>> = {};
    const orchestratorPriority = context.orchestratorPriorities.get(provider);
    const orchestratorModel = trimmedString(models[context.orchestratorTier]) ?? trimmedString(models.orchestrator);
    const effort = trimmedString(context.orchestratorEffort[provider]);
    if (orchestratorPriority !== undefined) {
        assignments.orchestrator = { priority: orchestratorPriority, model: orchestratorModel, ...(effort !== null && { reasoningEffort: effort }) };
    } else if (context.hasOrchestratorGroups) {
        assignments.orchestrator = { priority: "disabled", model: orchestratorModel, ...(effort !== null && { reasoningEffort: effort }) };
    } else if (orchestratorModel !== null || effort !== null) {
        assignments.orchestrator = { priority: "auto", model: orchestratorModel, ...(effort !== null && { reasoningEffort: effort }) };
    }

    const subagentPriority = context.subagentPriorities.get(provider);
    const subagentModel = trimmedString(models.default);
    if (subagentPriority !== undefined) {
        assignments.subagent = { priority: subagentPriority, model: subagentModel };
    } else if (context.hasSubagentGroups) {
        assignments.subagent = { priority: "disabled", model: subagentModel };
    } else if (subagentModel !== null) {
        assignments.subagent = { priority: "auto", model: subagentModel };
    }
    return assignments;
}

function extractProviderAgentModels(
    roles: Record<string, unknown>,
    models: Record<string, unknown>,
    defaultModel: string | null
): Record<string, string> {
    const overrides: Record<string, string> = {};
    for (const [roleName, roleEntry] of Object.entries(roles)) {
        const normalizedRole = roleName.trim().toLowerCase();
        if (!normalizedRole || normalizedRole === "orchestrator") continue;
        const tier = isRecord(roleEntry) ? trimmedString(roleEntry.tier) : null;
        if (!tier || tier === "default") continue;
        const tierModel = trimmedString(models[tier]);
        if (tierModel && tierModel !== defaultModel) overrides[normalizedRole] = tierModel;
    }
    return overrides;
}

function collectReferencedRoleTiers(roles: Record<string, unknown>, orchestratorTier: string): Set<string> {
    const referenced = new Set<string>(["default", "orchestrator", orchestratorTier]);
    for (const [roleName, roleEntry] of Object.entries(roles)) {
        const normalizedRole = roleName.trim().toLowerCase();
        if (!normalizedRole || normalizedRole === "orchestrator") continue;
        const tier = isRecord(roleEntry) ? trimmedString(roleEntry.tier) : null;
        if (tier) referenced.add(tier);
    }
    return referenced;
}

function buildProviderPreferences(
    providerNames: ReadonlySet<string>,
    providersByKey: ReadonlyMap<string, Record<string, unknown>>,
    context: LegacyExtractionContext
): ExtractionResult<ExtractedLegacyPreferences> {
    const referencedTiers = collectReferencedRoleTiers(context.roles, context.orchestratorTier);
    const roleAssignments: Record<string, Partial<Record<ProviderRole, ProviderRoleAssignment>>> = {};
    const agentModels: Record<string, Record<string, string>> = {};

    for (const provider of providerNames) {
        const providerEntry = providersByKey.get(provider) ?? {};
        const models = isRecord(providerEntry.models) ? providerEntry.models : {};
        for (const tierKey of Object.keys(models)) {
            if (!referencedTiers.has(tierKey)) {
                return {
                    ok: false,
                    reason: "unrepresentable_legacy_config",
                    diagnostic: `Legacy providers.${provider}.models.${tierKey} is not mapped by any role in legacy 'roles' and cannot be migrated without losing that tier override. Map it via 'roles' or remove it before retrying migration.`
                };
            }
        }
        const providerRoles = extractProviderRoleAssignments(provider, models, context);
        if (Object.keys(providerRoles).length > 0) roleAssignments[provider] = providerRoles;
        const providerAgents = extractProviderAgentModels(context.roles, models, trimmedString(models.default));
        if (Object.keys(providerAgents).length > 0) agentModels[provider] = providerAgents;
    }

    return { ok: true, value: { roleAssignments, agentModels } };
}

export function extractLegacyPreferences(
    legacy: Record<string, unknown>,
    knownProviders?: ReadonlySet<string>,
    shippedProviders?: Readonly<Record<string, ShippedProviderConnectivity>>
): ExtractionResult<ExtractedLegacyPreferences> {
    const shapeCheck = validateLegacyTopLevelShape(legacy);
    if (!shapeCheck.ok) return shapeCheck;
    const routeCheck = validateLegacyRoutesConnectivity(legacy, knownProviders, shippedProviders);
    if (!routeCheck.ok) return routeCheck;

    const providerGroups = isRecord(legacy.providerGroups) ? legacy.providerGroups : {};
    const roles = isRecord(legacy.roles) ? legacy.roles : {};
    const orchestrator = isRecord(legacy.orchestrator) ? legacy.orchestrator : {};
    const orchestratorTier = trimmedString(orchestrator.tier) ?? "orchestrator";

    const providersByKey = extractProvidersByKey(isRecord(legacy.providers) ? legacy.providers : {}, knownProviders);
    if (!providersByKey.ok) return providersByKey;

    const orchestratorEffort = extractOrchestratorEffort(isRecord(orchestrator.reasoningEffort) ? orchestrator.reasoningEffort : {}, knownProviders);
    if (!orchestratorEffort.ok) return orchestratorEffort;

    const hasOrchestratorGroups = Object.hasOwn(providerGroups, orchestratorTier);
    const hasSubagentGroups = Object.hasOwn(providerGroups, "default");
    const parsedOrchestrator = hasOrchestratorGroups
        ? normalizeProviderGroups(providerGroups[orchestratorTier], orchestratorTier, knownProviders)
        : { ok: true as const, value: { groups: [] as string[][], priorities: new Map<string, 1 | 2 | 3>() } };
    if (!parsedOrchestrator.ok) return parsedOrchestrator;

    const parsedSubagent = hasSubagentGroups
        ? normalizeProviderGroups(providerGroups.default, "default", knownProviders)
        : { ok: true as const, value: { groups: [] as string[][], priorities: new Map<string, 1 | 2 | 3>() } };
    if (!parsedSubagent.ok) return parsedSubagent;

    const extraTiers = validateAdditionalTierGroups(providerGroups, orchestratorTier, hasSubagentGroups, parsedSubagent.value.groups, knownProviders);
    if (!extraTiers.ok) return extraTiers;

    const providerNames = new Set<string>([
        ...providersByKey.value.keys(),
        ...parsedOrchestrator.value.priorities.keys(),
        ...parsedSubagent.value.priorities.keys(),
        ...Object.keys(orchestratorEffort.value),
        ...(hasOrchestratorGroups || hasSubagentGroups ? (knownProviders ?? []) : [])
    ]);

    return buildProviderPreferences(providerNames, providersByKey.value, {
        orchestratorTier,
        hasOrchestratorGroups,
        hasSubagentGroups,
        orchestratorPriorities: parsedOrchestrator.value.priorities,
        subagentPriorities: parsedSubagent.value.priorities,
        orchestratorEffort: orchestratorEffort.value,
        roles
    });
}
