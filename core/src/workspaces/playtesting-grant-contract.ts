/**
Zod-free contract for the one Workspaces-owned Playtesting grant: budget
bounds, the grant record and its pure validator, shared across Core, Runtime
and Console client bundles.
*/
import { isRecord } from "../shared/object-guards.ts";
import { isBoundedText } from "../shared/text-guards.ts";

const MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024;

/**
The budgets a grant caps and a launch request may only lower.
*/
export const WORKSPACE_PLAYTESTING_LIMITS_BOUNDS = {
    episodeCount: [1, 1000],
    wallTimeMs: [1000, 3_600_000],
    inputsPerEpisode: [1, 10_000],
    toolCallsPerEpisode: [1, 100_000],
    modelCostUsdCentsPerEpisode: [1, 100_000],
    artifactBytesPerEpisode: [1024, MAX_ARTIFACT_BYTES],
    launchAttemptsPerEpisode: [1, 20]
} as const;

export interface WorkspacePlaytestingLimits {
    readonly episodeCount: number;
    /**
  Wall time of one episode.
  */
    readonly wallTimeMs: number;
    readonly inputsPerEpisode: number;
    readonly toolCallsPerEpisode: number;
    /**
  Model cost of one episode, in whole US cents.
  */
    readonly modelCostUsdCentsPerEpisode: number;
    readonly artifactBytesPerEpisode: number;
    readonly launchAttemptsPerEpisode: number;
}

export type WorkspacePlaytestingLimit = keyof WorkspacePlaytestingLimits;

export const WORKSPACE_PLAYTESTING_LIMITS = Object.keys(WORKSPACE_PLAYTESTING_LIMITS_BOUNDS) as readonly WorkspacePlaytestingLimit[];

/**
Limits that are granted and recorded but that no Runtime path meters yet.
Whoever shows a limit must say so instead of presenting it as a guard.

Model cost is one: the player's turns go through provider routing, and no
routing telemetry reports a trustworthy per-episode cost to Runtime, so
there is nothing to meter it against.
*/
export const WORKSPACE_PLAYTESTING_UNENFORCED_LIMITS: readonly WorkspacePlaytestingLimit[] = ["modelCostUsdCentsPerEpisode"];

export const WORKSPACE_PLAYTESTING_GRANT_SCHEMA = "autodev-workspace-playtesting-grant-v1" as const;

export const WORKSPACE_PLAYTESTING_INPUT_KINDS = ["keyboard", "pointer"] as const;
export type WorkspacePlaytestingInputKind = (typeof WORKSPACE_PLAYTESTING_INPUT_KINDS)[number];

export const WORKSPACE_PLAYTESTING_ISSUE_REPORTING_MODES = ["off", "review"] as const;
export type WorkspacePlaytestingIssueReporting = (typeof WORKSPACE_PLAYTESTING_ISSUE_REPORTING_MODES)[number];

export const WORKSPACE_PLAYTESTING_EVIDENCE_RETENTION_DAYS_BOUNDS = [1, 365] as const;

/**
Operator-authored authorization to playtest one workspace. A workspace has
exactly one; it bounds every launch and never grants repository writes or
shell access.
*/
export interface WorkspacePlaytestingGrant {
    readonly schema: typeof WORKSPACE_PLAYTESTING_GRANT_SCHEMA;
    readonly workspaceId: string;
    readonly revision: number;
    /**
  Identity of this approval; a grant approved after a revocation is a new one.
  */
    readonly grantId: string;
    readonly limits: WorkspacePlaytestingLimits;
    readonly inputKinds: readonly WorkspacePlaytestingInputKind[];
    /**
  Whether a dependency install may reach the package registry.
  */
    readonly allowRegistryInstall: boolean;
    /**
  Whether an operator may launch a game that is already served at a URL.
  */
    readonly allowRunningUrl: boolean;
    readonly evidenceRetentionDays: number;
    readonly issueReporting: WorkspacePlaytestingIssueReporting;
    readonly approvedAt: string;
    readonly approvedBy: string;
    readonly revokedAt: string | null;
    readonly revokedBy: string | null;
    readonly revocationReason: string | null;
}

const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
const ACTOR_PATTERN = /^[A-Za-z0-9@._:+-]{1,128}$/u;
const GRANT_FIELDS: readonly string[] = [
    "schema",
    "workspaceId",
    "revision",
    "grantId",
    "limits",
    "inputKinds",
    "allowRegistryInstall",
    "allowRunningUrl",
    "evidenceRetentionDays",
    "issueReporting",
    "approvedAt",
    "approvedBy",
    "revokedAt",
    "revokedBy",
    "revocationReason"
];

function hasExactKeys(value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
    const present = Object.keys(value);
    return present.length === keys.length && present.every((key) => keys.includes(key));
}

function isWithin(value: unknown, [minimum, maximum]: readonly [number, number]): boolean {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

export function isWorkspacePlaytestingLimits(value: unknown): value is WorkspacePlaytestingLimits {
    return (
        isRecord(value) &&
        hasExactKeys(value, WORKSPACE_PLAYTESTING_LIMITS) &&
        WORKSPACE_PLAYTESTING_LIMITS.every((limit) => isWithin(value[limit], WORKSPACE_PLAYTESTING_LIMITS_BOUNDS[limit]))
    );
}

/**
The limits a request asks for above the ones granted. Admission refuses such
a request; it never clamps one.
*/
export function workspacePlaytestingLimitsAbove(
    requested: WorkspacePlaytestingLimits,
    granted: WorkspacePlaytestingLimits
): readonly WorkspacePlaytestingLimit[] {
    return WORKSPACE_PLAYTESTING_LIMITS.filter((limit) => requested[limit] > granted[limit]);
}

function assertRevocation(value: Readonly<Record<string, unknown>>): void {
    if (value.revokedAt === null) {
        if (value.revokedBy !== null || value.revocationReason !== null) {
            throw new TypeError("An active Playtesting grant cannot carry revocation metadata.");
        }
        return;
    }
    if (
        typeof value.revokedAt !== "string" ||
        !Number.isFinite(Date.parse(value.revokedAt)) ||
        typeof value.revokedBy !== "string" ||
        !ACTOR_PATTERN.test(value.revokedBy) ||
        !isBoundedText(value.revocationReason, 1024)
    ) {
        throw new TypeError("A revoked Playtesting grant requires a bounded actor, time and reason.");
    }
}

/**
Validate a grant before it is stored or used to admit a launch.
*/
export function assertWorkspacePlaytestingGrant(value: unknown): asserts value is WorkspacePlaytestingGrant {
    if (!isRecord(value) || !hasExactKeys(value, GRANT_FIELDS) || value.schema !== WORKSPACE_PLAYTESTING_GRANT_SCHEMA) {
        throw new TypeError("Playtesting grant has an unsupported shape.");
    }
    if (typeof value.workspaceId !== "string" || !WORKSPACE_ID_PATTERN.test(value.workspaceId)) {
        throw new TypeError("Playtesting grant workspace identity is invalid.");
    }
    if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1 || !isBoundedText(value.grantId, 128)) {
        throw new TypeError("Playtesting grant identity or revision is invalid.");
    }
    if (!isWorkspacePlaytestingLimits(value.limits)) {
        throw new TypeError("Playtesting grant limits are incomplete or out of range.");
    }
    const inputKinds = value.inputKinds;
    if (
        !Array.isArray(inputKinds) ||
        inputKinds.length === 0 ||
        new Set(inputKinds).size !== inputKinds.length ||
        inputKinds.some((kind) => !(WORKSPACE_PLAYTESTING_INPUT_KINDS as readonly unknown[]).includes(kind))
    ) {
        throw new TypeError("Playtesting grant input kinds are invalid.");
    }
    if (typeof value.allowRegistryInstall !== "boolean" || typeof value.allowRunningUrl !== "boolean") {
        throw new TypeError("Playtesting grant permissions must be explicit.");
    }
    if (
        !isWithin(value.evidenceRetentionDays, WORKSPACE_PLAYTESTING_EVIDENCE_RETENTION_DAYS_BOUNDS) ||
        !(WORKSPACE_PLAYTESTING_ISSUE_REPORTING_MODES as readonly unknown[]).includes(value.issueReporting)
    ) {
        throw new TypeError("Playtesting grant retention or issue reporting is invalid.");
    }
    if (
        typeof value.approvedAt !== "string" ||
        !Number.isFinite(Date.parse(value.approvedAt)) ||
        typeof value.approvedBy !== "string" ||
        !ACTOR_PATTERN.test(value.approvedBy)
    ) {
        throw new TypeError("Playtesting grant approval author or time is invalid.");
    }
    assertRevocation(value);
}
