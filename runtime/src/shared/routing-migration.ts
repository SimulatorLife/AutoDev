/**
Atomic, idempotent migration from legacy `codex-model-routing.json` into the
Runtime's canonical persisted operator policy (`codex-router-state.json`).

Upgrade contract:
- Fresh installations (no legacy file) are never seeded with historical defaults.
- Standard installed symlinks pointing to the removed `config/model-routing.json`
  carry no operator customizations; the stale symlink is removed without importing
  shipped historical defaults.
- User-edited regular legacy JSON files have their effective operator preferences
  (priorities, model selections, reasoning effort, and role-specific models)
  merged into `codex-router-state.json` without overwriting existing Runtime
  overrides, written atomically before removing the legacy JSON file.
- Re-running migration is a safe no-op.
*/
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";

import { isRecord, type ProviderRole, type ProviderRoleAssignment } from "@simulatorlife/autodev-core";
import { atomicWriteSync } from "@simulatorlife/autodev-data/files";

const PERSISTED_STATE_SCHEMA_ID = "autodev-router-persisted-state-v4";
const MIGRATION_VERSION = 1;

export interface LegacyRoutingMigrationOptions {
    readonly stateFile?: string;
    readonly legacyFile?: string;
    readonly knownProviders?: ReadonlySet<string>;
}

export interface LegacyRoutingMigrationResult {
    readonly migrated: boolean;
    readonly removedLegacyFile: boolean;
    readonly reason:
        | "no_legacy_file"
        | "removed_legacy_symlink"
        | "already_migrated"
        | "invalid_legacy_json"
        | "migrated_legacy_file";
    readonly importedPreferences: number;
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function groupPriorityMap(groups: unknown): Map<string, 1 | 2 | 3> {
    const priorities = new Map<string, 1 | 2 | 3>();
    if (!Array.isArray(groups)) return priorities;
    for (const [index, group] of groups.entries()) {
        if (!Array.isArray(group)) continue;
        const rank = Math.min(index + 1, 3) as 1 | 2 | 3;
        for (const rawProvider of group) {
            if (!isNonEmptyString(rawProvider)) continue;
            const provider = rawProvider.trim().toLowerCase();
            if (!priorities.has(provider)) priorities.set(provider, rank);
        }
    }
    return priorities;
}

function extractLegacyPreferences(
    legacy: Record<string, unknown>,
    knownProviders?: ReadonlySet<string>
): {
    readonly roleAssignments: Record<string, Partial<Record<ProviderRole, ProviderRoleAssignment>>>;
    readonly agentModels: Record<string, Record<string, string>>;
} {
    const roleAssignments: Record<string, Partial<Record<ProviderRole, ProviderRoleAssignment>>> = {};
    const agentModels: Record<string, Record<string, string>> = {};

    const providerGroups = isRecord(legacy.providerGroups) ? legacy.providerGroups : {};
    const providers = isRecord(legacy.providers) ? legacy.providers : {};
    const roles = isRecord(legacy.roles) ? legacy.roles : {};
    const orchestrator = isRecord(legacy.orchestrator) ? legacy.orchestrator : {};
    const orchestratorTier = isNonEmptyString(orchestrator.tier) ? orchestrator.tier.trim() : "orchestrator";
    const orchestratorEffort = isRecord(orchestrator.reasoningEffort) ? orchestrator.reasoningEffort : {};

    const orchestratorPriorities = groupPriorityMap(providerGroups[orchestratorTier]);
    const subagentPriorities = groupPriorityMap(providerGroups.default);

    const providerNames = new Set<string>([
        ...Object.keys(providers).map((name) => name.trim().toLowerCase()),
        ...orchestratorPriorities.keys(),
        ...subagentPriorities.keys()
    ]);

    for (const provider of providerNames) {
        if (knownProviders && !knownProviders.has(provider)) continue;
        const providerEntry = isRecord(providers[provider]) ? providers[provider] : {};
        const models = isRecord(providerEntry.models) ? providerEntry.models : {};

        const orchPriority = orchestratorPriorities.get(provider);
        const orchModel = isNonEmptyString(models[orchestratorTier])
            ? models[orchestratorTier].trim()
            : isNonEmptyString(models.orchestrator)
              ? models.orchestrator.trim()
              : null;
        const effort = isNonEmptyString(orchestratorEffort[provider]) ? orchestratorEffort[provider].trim() : null;

        if (orchPriority !== undefined || orchModel !== null || effort !== null) {
            roleAssignments[provider] = {
                ...roleAssignments[provider],
                orchestrator: {
                    priority: orchPriority ?? 1,
                    model: orchModel,
                    ...(effort !== null && { reasoningEffort: effort })
                }
            };
        }

        const subPriority = subagentPriorities.get(provider);
        const subModel = isNonEmptyString(models.default) ? models.default.trim() : null;
        if (subPriority !== undefined || subModel !== null) {
            roleAssignments[provider] = {
                ...roleAssignments[provider],
                subagent: {
                    priority: subPriority ?? 1,
                    model: subModel
                }
            };
        }

        // Preserve role-specific tier models that differed from the provider's default model.
        for (const [roleName, roleEntry] of Object.entries(roles)) {
            if (!isRecord(roleEntry) || !isNonEmptyString(roleEntry.tier)) continue;
            const tier = roleEntry.tier.trim();
            if (tier === "default") continue;
            const tierModel = isNonEmptyString(models[tier]) ? models[tier].trim() : null;
            if (!tierModel || tierModel === subModel) continue;
            agentModels[provider] = {
                ...agentModels[provider],
                [roleName.trim().toLowerCase()]: tierModel
            };
        }
    }

    return { roleAssignments, agentModels };
}

function readExistingState(statePath: string): Record<string, unknown> | null {
    if (!existsSync(statePath)) return null;
    try {
        const parsed: unknown = JSON.parse(readFileSync(statePath, "utf8"));
        return isRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

function hasCompletedMigration(state: Record<string, unknown> | null): boolean {
    if (!state || !isRecord(state.routingPolicyMigration)) return false;
    const version = state.routingPolicyMigration.version;
    return typeof version === "number" && version >= MIGRATION_VERSION;
}

/**
Migrate a legacy `codex-model-routing.json` file into `codex-router-state.json`
atomically and idempotently, removing the legacy file afterward so no duplicate
live JSON survives.
*/
export function migrateLegacyRoutingConfig(
    codexHome: string,
    options: LegacyRoutingMigrationOptions = {}
): LegacyRoutingMigrationResult {
    const legacyPath = options.legacyFile ?? path.join(codexHome, "codex-model-routing.json");
    const statePath = options.stateFile ?? path.join(codexHome, "codex-router-state.json");

    let stat: ReturnType<typeof lstatSync>;
    try {
        stat = lstatSync(legacyPath);
    } catch {
        return {
            migrated: false,
            removedLegacyFile: false,
            reason: "no_legacy_file",
            importedPreferences: 0
        };
    }

    // Standard installations linked `codex-model-routing.json` to the repo's
    // shipped `config/model-routing.json`. Never import historical shipped
    // defaults from a symlink; simply remove the stale link.
    if (stat.isSymbolicLink()) {
        unlinkSync(legacyPath);
        return {
            migrated: false,
            removedLegacyFile: true,
            reason: "removed_legacy_symlink",
            importedPreferences: 0
        };
    }

    const existingState = readExistingState(statePath);
    if (hasCompletedMigration(existingState)) {
        unlinkSync(legacyPath);
        return {
            migrated: false,
            removedLegacyFile: true,
            reason: "already_migrated",
            importedPreferences: 0
        };
    }

    let legacyParsed: unknown;
    try {
        legacyParsed = JSON.parse(readFileSync(legacyPath, "utf8")) as unknown;
    } catch {
        return {
            migrated: false,
            removedLegacyFile: false,
            reason: "invalid_legacy_json",
            importedPreferences: 0
        };
    }
    if (!isRecord(legacyParsed)) {
        return {
            migrated: false,
            removedLegacyFile: false,
            reason: "invalid_legacy_json",
            importedPreferences: 0
        };
    }

    const extracted = extractLegacyPreferences(legacyParsed, options.knownProviders);
    const nextState: Record<string, unknown> = existingState
        ? { ...existingState }
        : {
              schema: PERSISTED_STATE_SCHEMA_ID,
              updatedAt: new Date().toISOString()
          };

    const existingRoleAssignments = isRecord(nextState.roleAssignments)
        ? (structuredClone(nextState.roleAssignments) as Record<string, Record<string, unknown>>)
        : {};
    const existingAgentModels = isRecord(nextState.agentModels)
        ? (structuredClone(nextState.agentModels) as Record<string, Record<string, string>>)
        : {};

    let importedPreferences = 0;

    for (const [provider, roles] of Object.entries(extracted.roleAssignments)) {
        const currentProviderRoles = isRecord(existingRoleAssignments[provider]) ? { ...existingRoleAssignments[provider] } : {};
        for (const [role, assignment] of Object.entries(roles)) {
            if (!assignment) continue;
            if (isRecord(currentProviderRoles[role])) continue; // Preserve existing Runtime override
            currentProviderRoles[role] = assignment;
            importedPreferences += 1;
        }
        if (Object.keys(currentProviderRoles).length > 0) {
            existingRoleAssignments[provider] = currentProviderRoles;
        }
    }

    for (const [provider, roles] of Object.entries(extracted.agentModels)) {
        const currentProviderModels = isRecord(existingAgentModels[provider]) ? { ...existingAgentModels[provider] } : {};
        for (const [role, model] of Object.entries(roles)) {
            if (isNonEmptyString(currentProviderModels[role])) continue; // Preserve existing Runtime override
            currentProviderModels[role] = model;
            importedPreferences += 1;
        }
        if (Object.keys(currentProviderModels).length > 0) {
            existingAgentModels[provider] = currentProviderModels;
        }
    }

    nextState.roleAssignments = existingRoleAssignments;
    nextState.agentModels = existingAgentModels;
    nextState.updatedAt = new Date().toISOString();
    nextState.routingPolicyMigration = {
        version: MIGRATION_VERSION,
        migratedAt: nextState.updatedAt,
        source: path.basename(legacyPath)
    };

    mkdirSync(path.dirname(statePath), { recursive: true });
    atomicWriteSync(statePath, `${JSON.stringify(nextState, null, 2)}\n`, { mode: 0o644 });
    unlinkSync(legacyPath);

    return {
        migrated: true,
        removedLegacyFile: true,
        reason: "migrated_legacy_file",
        importedPreferences
    };
}
