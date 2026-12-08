/**
Atomic, idempotent migration from legacy `codex-model-routing.json` into the
Runtime's canonical persisted operator policy (`codex-router-state.json`).

Upgrade contract:
- Fresh installations (no legacy file) are never seeded with historical defaults.
- Standard installed symlinks pointing to AutoDev's shipped
  `config/model-routing.json` carry no operator customizations; only those
  shipped symlinks are removed without importing historical defaults.
- Arbitrary user symlinks pointing elsewhere are never blindly unlinked: their
  target is validated and migrated (or retained with a fail-closed diagnostic
  if unreadable/unrepresentable) before removing only the legacy symlink.
- Existing `codex-router-state.json` is strictly distinguished between absent
  (ENOENT) and unreadable/invalid/non-regular; unreadable or invalid state
  fails closed without overwriting private state or removing the legacy file.
- Effective explicit operator settings (priorities, disabled scopes, omitted
  providers, model selections, reasoning effort, tier model overrides, and
  existing Runtime enablement/limits) are preserved without turning omitted or
  disabled providers into priority 1.
- Unrepresentable legacy settings fail closed, retaining the legacy file with
  an actionable diagnostic.
- Writes use atomic rename with owner-only `0o600` permissions and record a
  source content digest so crash/retry after write and before unlink is safe
  and idempotent.
*/
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";

import { isRecord, type ProviderRole, type ProviderRoleAssignment } from "@simulatorlife/autodev-core";
import { atomicWriteSync } from "@simulatorlife/autodev-data/files";

import { errorMessage } from "./error-message.ts";
import {
    type ExtractedLegacyPreferences,
    extractLegacyPreferences,
    isNonEmptyString,
    type ShippedProviderConnectivity,
    trimmedString
} from "./routing-migration-extract.ts";

export type { ShippedProviderConnectivity } from "./routing-migration-extract.ts";

const PERSISTED_STATE_SCHEMA_PREFIX = "autodev-router-persisted-state";
const PERSISTED_STATE_SCHEMA_ID = `${PERSISTED_STATE_SCHEMA_PREFIX}-v4`;
const MIGRATION_VERSION = 1;

export interface LegacyRoutingMigrationOptions {
    readonly stateFile?: string;
    readonly legacyFile?: string;
    readonly knownProviders?: ReadonlySet<string>;
    readonly shippedProviders?: Readonly<Record<string, ShippedProviderConnectivity>>;
    readonly repositoryRoot?: string;
}

export type LegacyRoutingMigrationReason =
    | "no_legacy_file"
    | "removed_legacy_symlink"
    | "already_migrated"
    | "migrated_legacy_file"
    | "unreadable_legacy_file"
    | "invalid_legacy_json"
    | "unreadable_state_file"
    | "invalid_state_file"
    | "unrepresentable_legacy_config"
    | "migration_conflict"
    | "write_failed";

export interface LegacyRoutingMigrationResult {
    readonly ok: boolean;
    readonly migrated: boolean;
    readonly removedLegacyFile: boolean;
    readonly reason: LegacyRoutingMigrationReason;
    readonly importedPreferences: number;
    readonly diagnostic?: string;
}

function failClosed(reason: LegacyRoutingMigrationReason, diagnostic: string): LegacyRoutingMigrationResult {
    return { ok: false, migrated: false, removedLegacyFile: false, reason, importedPreferences: 0, diagnostic };
}

function isEnoent(error: unknown): boolean {
    return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

function isShippedModelRoutingSymlink(legacyPath: string, linkTarget: string, repositoryRoot?: string): boolean {
    const resolved = path.resolve(path.dirname(legacyPath), linkTarget);
    return repositoryRoot !== undefined && resolved === path.resolve(repositoryRoot, "config", "model-routing.json");
}

type StateReadOutcome =
    | { readonly kind: "absent" }
    | { readonly kind: "present"; readonly state: Record<string, unknown> }
    | { readonly kind: "error"; readonly reason: "unreadable_state_file" | "invalid_state_file"; readonly diagnostic: string };

function readExistingState(statePath: string): StateReadOutcome {
    let stat: ReturnType<typeof lstatSync>;
    try {
        stat = lstatSync(statePath);
    } catch (error) {
        if (isEnoent(error)) return { kind: "absent" };
        return {
            kind: "error",
            reason: "unreadable_state_file",
            diagnostic: `Cannot stat existing router state '${statePath}': ${errorMessage(error)}. Fix permissions or repair the file before retrying migration.`
        };
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
        return {
            kind: "error",
            reason: "invalid_state_file",
            diagnostic: `Refusing to overwrite non-regular router state path '${statePath}'. Replace it with a regular owner-only file before retrying migration.`
        };
    }

    let raw: string;
    try {
        raw = readFileSync(statePath, "utf8");
    } catch (error) {
        return {
            kind: "error",
            reason: "unreadable_state_file",
            diagnostic: `Cannot read existing router state '${statePath}': ${errorMessage(error)}. Fix file permissions before retrying migration.`
        };
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        return {
            kind: "error",
            reason: "invalid_state_file",
            diagnostic: `Existing router state '${statePath}' contains invalid JSON (${errorMessage(error)}). Repair or back up the file before retrying migration.`
        };
    }
    if (!isRecord(parsed)) {
        return {
            kind: "error",
            reason: "invalid_state_file",
            diagnostic: `Existing router state '${statePath}' must be a JSON object. Repair or back up the file before retrying migration.`
        };
    }
    if ("schema" in parsed && (typeof parsed.schema !== "string" || !parsed.schema.startsWith(PERSISTED_STATE_SCHEMA_PREFIX))) {
        return {
            kind: "error",
            reason: "invalid_state_file",
            diagnostic: `Existing router state '${statePath}' has unexpected schema '${String(parsed.schema)}'. Refusing to overwrite it.`
        };
    }
    return { kind: "present", state: parsed };
}

function migrationMarker(state: Record<string, unknown> | null): { readonly version: number; readonly sourceSha256: string | null } | null {
    if (!state || !isRecord(state.routingPolicyMigration)) return null;
    const version = state.routingPolicyMigration.version;
    if (typeof version !== "number" || !Number.isFinite(version) || version < MIGRATION_VERSION) return null;
    return { version, sourceSha256: trimmedString(state.routingPolicyMigration.sourceSha256) };
}

function applyLegacyStateDisabledScopes(
    existingState: Record<string, unknown> | null,
    existingRoles: Record<string, Record<string, unknown>>
): { readonly roles: Record<string, Record<string, unknown>>; readonly preserved: number } {
    const roles = structuredClone(existingRoles);
    let preserved = 0;
    if (!existingState) return { roles, preserved };

    const scopeFields: ReadonlyArray<readonly [string, ProviderRole]> = [
        ["disabledOrchestratorProviders", "orchestrator"],
        ["disabledSubagentProviders", "subagent"]
    ];
    for (const [field, scope] of scopeFields) {
        const rawList = existingState[field];
        if (!Array.isArray(rawList)) continue;
        for (const rawProvider of rawList) {
            const provider = trimmedString(rawProvider)?.toLowerCase();
            if (!provider) continue;
            const current = isRecord(roles[provider]) ? { ...roles[provider] } : {};
            if (isRecord(current[scope])) continue;
            current[scope] = { priority: "disabled", model: null };
            roles[provider] = current;
            preserved += 1;
        }
    }
    return { roles, preserved };
}

function mergeRoleAssignments(
    existing: Record<string, Record<string, unknown>>,
    incoming: Record<string, Partial<Record<ProviderRole, ProviderRoleAssignment>>>
): { readonly merged: Record<string, Record<string, unknown>>; readonly imported: number } {
    const merged = structuredClone(existing);
    let imported = 0;
    for (const [provider, roles] of Object.entries(incoming)) {
        const current = isRecord(merged[provider]) ? { ...merged[provider] } : {};
        for (const [role, assignment] of Object.entries(roles)) {
            if (!assignment || isRecord(current[role])) continue;
            current[role] = assignment;
            imported += 1;
        }
        if (Object.keys(current).length > 0) merged[provider] = current;
    }
    return { merged, imported };
}

function mergeAgentModels(
    existing: Record<string, Record<string, string>>,
    incoming: Record<string, Record<string, string>>
): { readonly merged: Record<string, Record<string, string>>; readonly imported: number } {
    const merged = structuredClone(existing);
    let imported = 0;
    for (const [provider, roles] of Object.entries(incoming)) {
        const current = isRecord(merged[provider]) ? { ...merged[provider] } : {};
        for (const [role, model] of Object.entries(roles)) {
            if (isNonEmptyString(current[role])) continue;
            current[role] = model;
            imported += 1;
        }
        if (Object.keys(current).length > 0) merged[provider] = current;
    }
    return { merged, imported };
}

function mergeLegacyIntoState(
    existingState: Record<string, unknown> | null,
    extracted: ExtractedLegacyPreferences,
    sourceName: string,
    sourceSha256: string
): { readonly nextState: Record<string, unknown>; readonly importedPreferences: number } {
    const updatedAt = new Date().toISOString();
    const nextState: Record<string, unknown> = existingState ? structuredClone(existingState) : { schema: PERSISTED_STATE_SCHEMA_ID, updatedAt };

    const rawExistingRoles = isRecord(nextState.roleAssignments) ? (nextState.roleAssignments as Record<string, Record<string, unknown>>) : {};
    const preservedScopes = applyLegacyStateDisabledScopes(existingState, rawExistingRoles);
    const existingAgents = isRecord(nextState.agentModels) ? (nextState.agentModels as Record<string, Record<string, string>>) : {};

    const roleResult = mergeRoleAssignments(preservedScopes.roles, extracted.roleAssignments);
    const agentResult = mergeAgentModels(existingAgents, extracted.agentModels);

    nextState.roleAssignments = roleResult.merged;
    nextState.agentModels = agentResult.merged;
    nextState.updatedAt = updatedAt;
    nextState.routingPolicyMigration = { version: MIGRATION_VERSION, migratedAt: updatedAt, source: sourceName, sourceSha256 };
    return { nextState, importedPreferences: preservedScopes.preserved + roleResult.imported + agentResult.imported };
}

function inspectLegacySymlink(legacyPath: string, repositoryRoot?: string): LegacyRoutingMigrationResult | null {
    let linkTarget: string;
    try {
        linkTarget = readlinkSync(legacyPath);
    } catch (error) {
        return failClosed("unreadable_legacy_file", `Cannot read legacy routing symlink '${legacyPath}': ${errorMessage(error)}.`);
    }
    if (isShippedModelRoutingSymlink(legacyPath, linkTarget, repositoryRoot)) {
        try {
            unlinkSync(legacyPath);
        } catch (error) {
            return failClosed("write_failed", `Failed to remove shipped legacy symlink '${legacyPath}': ${errorMessage(error)}.`);
        }
        return { ok: true, migrated: false, removedLegacyFile: true, reason: "removed_legacy_symlink", importedPreferences: 0 };
    }
    try {
        if (!statSync(legacyPath).isFile()) {
            return failClosed(
                "unreadable_legacy_file",
                `Legacy routing symlink '${legacyPath}' points to '${linkTarget}', which is not a regular file. Retain or replace it before retrying migration.`
            );
        }
    } catch (error) {
        return failClosed(
            "unreadable_legacy_file",
            `Legacy routing symlink '${legacyPath}' points to unreadable target '${linkTarget}': ${errorMessage(error)}. Fix or remove the symlink manually before retrying migration.`
        );
    }
    return null;
}

function inspectLegacySource(legacyPath: string, repositoryRoot?: string): LegacyRoutingMigrationResult | null {
    let stat: ReturnType<typeof lstatSync>;
    try {
        stat = lstatSync(legacyPath);
    } catch (error) {
        if (isEnoent(error)) return { ok: true, migrated: false, removedLegacyFile: false, reason: "no_legacy_file", importedPreferences: 0 };
        return failClosed("unreadable_legacy_file", `Cannot inspect legacy routing config '${legacyPath}': ${errorMessage(error)}.`);
    }
    if (stat.isSymbolicLink()) return inspectLegacySymlink(legacyPath, repositoryRoot);
    if (!stat.isFile()) {
        return failClosed(
            "unreadable_legacy_file",
            `Legacy routing path '${legacyPath}' is not a regular file. Move or remove it before retrying migration.`
        );
    }
    return null;
}

function resolveExistingMigrationMarker(
    statePath: string,
    legacyPath: string,
    existingState: Record<string, unknown> | null,
    sourceSha256: string
): LegacyRoutingMigrationResult | null {
    const marker = migrationMarker(existingState);
    if (marker === null) return null;
    if (marker.sourceSha256 === sourceSha256) {
        try {
            unlinkSync(legacyPath);
        } catch (error) {
            return failClosed(
                "write_failed",
                `Legacy routing config '${legacyPath}' was already migrated but could not be removed: ${errorMessage(error)}.`
            );
        }
        return { ok: true, migrated: false, removedLegacyFile: true, reason: "already_migrated", importedPreferences: 0 };
    }
    return failClosed(
        "migration_conflict",
        `Router state '${statePath}' already records a completed migration for a different legacy file. Inspect '${legacyPath}' and remove it manually after verifying your settings.`
    );
}

function parseLegacyObject(
    legacyPath: string,
    raw: string
): LegacyRoutingMigrationResult | { readonly ok: true; readonly value: Record<string, unknown> } {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        return failClosed(
            "invalid_legacy_json",
            `Legacy routing config '${legacyPath}' contains invalid JSON (${errorMessage(error)}). Repair or remove it before retrying migration.`
        );
    }
    if (!isRecord(parsed)) {
        return failClosed(
            "invalid_legacy_json",
            `Legacy routing config '${legacyPath}' must be a JSON object. Repair or remove it before retrying migration.`
        );
    }
    return { ok: true, value: parsed };
}

/**
Migrate a legacy `codex-model-routing.json` file into `codex-router-state.json`
atomically and idempotently, failing closed on unreadable, invalid, or
unrepresentable data and retaining the legacy file with an actionable diagnostic.
*/
export function migrateLegacyRoutingConfig(codexHome: string, options: LegacyRoutingMigrationOptions = {}): LegacyRoutingMigrationResult {
    const legacyPath = options.legacyFile ?? path.join(codexHome, "codex-model-routing.json");
    const statePath = options.stateFile ?? path.join(codexHome, "codex-router-state.json");

    const sourceOutcome = inspectLegacySource(legacyPath, options.repositoryRoot);
    if (sourceOutcome !== null) return sourceOutcome;

    const stateOutcome = readExistingState(statePath);
    if (stateOutcome.kind === "error") return failClosed(stateOutcome.reason, stateOutcome.diagnostic);
    const existingState = stateOutcome.kind === "present" ? stateOutcome.state : null;

    let legacyRaw: string;
    try {
        legacyRaw = readFileSync(legacyPath, "utf8");
    } catch (error) {
        return failClosed(
            "unreadable_legacy_file",
            `Cannot read legacy routing config '${legacyPath}': ${errorMessage(error)}. Fix permissions before retrying migration.`
        );
    }

    const sourceSha256 = createHash("sha256").update(legacyRaw, "utf8").digest("hex");
    const markerOutcome = resolveExistingMigrationMarker(statePath, legacyPath, existingState, sourceSha256);
    if (markerOutcome !== null) return markerOutcome;

    const parsed = parseLegacyObject(legacyPath, legacyRaw);
    if (!("value" in parsed)) return parsed;

    const effectiveKnownProviders =
        options.knownProviders ??
        (options.shippedProviders ? new Set(Object.keys(options.shippedProviders).map((name) => name.trim().toLowerCase())) : undefined);
    const extraction = extractLegacyPreferences(parsed.value, effectiveKnownProviders, options.shippedProviders);
    if (!extraction.ok) return failClosed(extraction.reason, extraction.diagnostic);

    const { nextState, importedPreferences } = mergeLegacyIntoState(existingState, extraction.value, path.basename(legacyPath), sourceSha256);
    try {
        mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
        atomicWriteSync(statePath, `${JSON.stringify(nextState, null, 2)}\n`, { mode: 0o600 });
        unlinkSync(legacyPath);
    } catch (error) {
        return failClosed(
            "write_failed",
            `Failed to persist migrated routing state to '${statePath}' or remove '${legacyPath}': ${errorMessage(error)}.`
        );
    }

    return { ok: true, migrated: true, removedLegacyFile: true, reason: "migrated_legacy_file", importedPreferences };
}
