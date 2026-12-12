/**
Workspaces-owned local approval boundary for running a target game.
*/
/**
Operator-authored approval stored by Workspaces, not by a game adapter.
Model-controlled requests may select only a scenario/seed/policy within this
record; they cannot change the checkout, command, image, budgets or grants.

The approval authorizes a checkout, not one commit: every batch runs the
checkout's latest committed build, resolved by the Runtime at batch start
and recorded as that batch's {@link WorkspacePlaytestBuild}.
*/
import { z } from "zod";

import { hasControlCharacters } from "../shared/control-characters.ts";
import { isRecord } from "../shared/object-guards.ts";
import { SHA256_PATTERN } from "../shared/sha256.ts";

export const WORKSPACE_PLAYTEST_APPROVAL_SCHEMA = "autodev-workspace-playtest-approval-v2" as const;

const MAX_MEMORY_BYTES = 64 * 1024 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024;

export interface WorkspacePlaytestLimits {
    readonly cpuCores: number;
    readonly memoryBytes: number;
    readonly processCount: number;
    readonly wallTimeMs: number;
    readonly artifactBytes: number;
    readonly workerCount: number;
    readonly episodeCount: number;
    readonly maxStepsPerEpisode: number;
    readonly critiqueCount: number;
}

function boundedPlaytestLimit(field: string, minimum: number, maximum: number): z.ZodNumber {
    return z.number().refine((amount) => Number.isSafeInteger(amount) && amount >= minimum && amount <= maximum, {
        error: "Playtest resource limit " + field + " is out of range."
    });
}

/** Strict resource budget accepted in a Workspaces-owned adapter approval. */
export const workspacePlaytestLimitsSchema = z.strictObject({
    cpuCores: z.number().refine((amount) => Number.isFinite(amount) && amount > 0 && amount <= 16, {
        error: "Playtest resource limit cpuCores is out of range."
    }),
    memoryBytes: boundedPlaytestLimit("memoryBytes", 64 * 1024 * 1024, MAX_MEMORY_BYTES),
    processCount: boundedPlaytestLimit("processCount", 1, 1024),
    wallTimeMs: boundedPlaytestLimit("wallTimeMs", 1000, 3_600_000),
    artifactBytes: boundedPlaytestLimit("artifactBytes", 1024, MAX_ARTIFACT_BYTES),
    workerCount: boundedPlaytestLimit("workerCount", 1, 32),
    episodeCount: boundedPlaytestLimit("episodeCount", 1, 1_000_000),
    maxStepsPerEpisode: boundedPlaytestLimit("maxStepsPerEpisode", 1, 100_000),
    critiqueCount: boundedPlaytestLimit("critiqueCount", 0, 1000)
});
export interface WorkspacePlaytestApproval {
    readonly schema: typeof WORKSPACE_PLAYTEST_APPROVAL_SCHEMA;
    readonly workspaceId: string;
    readonly revision: number;
    readonly approvalId: string;
    /**
  Canonical local real path, resolved when the operator approves it.
  */
    readonly checkoutRoot: string;
    readonly adapterImageDigest: string;
    readonly workingDirectory: string;
    readonly adapterCommand: readonly string[];
    readonly allowedScenarios: readonly string[];
    readonly allowedPolicies: readonly string[];
    readonly limits: WorkspacePlaytestLimits;
    readonly retentionDays: number;
    readonly issueReporting: "disabled" | "review";
    readonly humanStudyAllowed: boolean;
    readonly approvedAt: string;
    readonly approvedBy: string;
    readonly revokedAt: string | null;
    readonly revokedBy: string | null;
    readonly revocationReason: string | null;
}

/**
The exact committed build one batch executes: the approved checkout's HEAD
commit at batch start, the game-build label supplied to its adapter, and the
SHA-256 of the canonical JSON of that commit's `autodev.jsonc` `playtest.config`
section, so comments and other sections never change a batch's identity.
*/
export interface WorkspacePlaytestBuild {
    readonly buildSha: string;
    readonly gameBuild: string;
    readonly configHash: string;
}

const IMAGE_NAME_PATTERN = /^[a-z0-9][a-z0-9._/:+-]{0,254}$/u;
const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
const IMAGE_DIGEST_MARKER = "@sha256:";
const WORKSPACE_PATH_SEPARATOR_PATTERN = /[\\/]/u;
const ABSOLUTE_PATH_PATTERN = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u;
const DRIVE_PATH_PREFIX_PATTERN = /^[A-Za-z]:/u;
function assertWorkingDirectory(directory: unknown): void {
    if (
        typeof directory !== "string" ||
        directory.trim().length === 0 ||
        ABSOLUTE_PATH_PATTERN.test(directory) ||
        DRIVE_PATH_PREFIX_PATTERN.test(directory) ||
        directory.split(WORKSPACE_PATH_SEPARATOR_PATTERN).includes("..")
    ) {
        throw new TypeError("Workspace approval workingDirectory must remain inside checkout.");
    }
}

function assertAdapterCommand(command: unknown): void {
    if (
        !Array.isArray(command) ||
        command.length === 0 ||
        command.length > 128 ||
        command.some((argument) => typeof argument !== "string" || argument.length === 0 || argument.length > 4096 || argument.includes("\0"))
    ) {
        throw new TypeError("Workspace approval adapterCommand is invalid or too large.");
    }
}

function hasOnlyKeys(value: Readonly<Record<string, unknown>>, allowed: readonly string[]): boolean {
    const keys = new Set(allowed);
    return Object.keys(value).every((key) => keys.has(key));
}

function isNonEmpty(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function assertRevocationMetadata(revokedAt: unknown, revokedBy: unknown, revocationReason: unknown): void {
    if (revokedAt !== null && (!isNonEmpty(revokedAt) || !Number.isFinite(Date.parse(revokedAt)))) {
        throw new TypeError("Workspace approval revokedAt must be a timestamp or null.");
    }
    if (revokedAt === null) {
        if (revokedBy !== null || revocationReason !== null) {
            throw new TypeError("Active workspace approvals cannot carry revocation metadata.");
        }
        return;
    }
    if (
        !isNonEmpty(revokedBy) ||
        revokedBy.length > 128 ||
        hasControlCharacters(revokedBy) ||
        !isNonEmpty(revocationReason) ||
        revocationReason.length > 1024 ||
        hasControlCharacters(revocationReason)
    ) {
        throw new TypeError("Revoked workspace approvals require a bounded actor and reason.");
    }
}

function isUniqueStrings(value: unknown): value is readonly string[] {
    return Array.isArray(value) && value.every(isNonEmpty) && new Set(value).size === value.length;
}

export function isWorkspacePlaytestImageDigest(value: unknown): value is string {
    if (typeof value !== "string" || value.length > 512) return false;
    if (value.startsWith("sha256:")) return SHA256_PATTERN.test(value.slice(7));
    const marker = value.lastIndexOf(IMAGE_DIGEST_MARKER);
    if (marker <= 0) return false;
    return IMAGE_NAME_PATTERN.test(value.slice(0, marker)) && SHA256_PATTERN.test(value.slice(marker + IMAGE_DIGEST_MARKER.length));
}

function assertLimits(value: unknown): asserts value is WorkspacePlaytestLimits {
    const parsed = workspacePlaytestLimitsSchema.safeParse(value);
    if (!parsed.success) {
        throw new TypeError(parsed.error.issues[0]?.message ?? "Playtest resource limits must match the workspace schema.");
    }
}

/**
Validate a Workspaces approval before any Runtime process can start.
*/
export function assertWorkspacePlaytestApproval(value: unknown): asserts value is WorkspacePlaytestApproval {
    if (!isRecord(value)) throw new TypeError("Workspace playtest approval must be an object.");
    const fields = [
        "schema",
        "workspaceId",
        "revision",
        "approvalId",
        "checkoutRoot",
        "adapterImageDigest",
        "workingDirectory",
        "adapterCommand",
        "allowedScenarios",
        "allowedPolicies",
        "limits",
        "retentionDays",
        "issueReporting",
        "humanStudyAllowed",
        "approvedAt",
        "approvedBy",
        "revokedAt",
        "revokedBy",
        "revocationReason"
    ];
    if (!hasOnlyKeys(value, fields)) throw new TypeError("Workspace playtest approval has an unknown field.");
    if (value.schema !== WORKSPACE_PLAYTEST_APPROVAL_SCHEMA) {
        throw new TypeError("Workspace playtest approval schema is unsupported.");
    }
    if (!isNonEmpty(value.workspaceId) || !WORKSPACE_ID_PATTERN.test(value.workspaceId)) {
        throw new TypeError("Workspace approval id must be a canonical owner/repository.");
    }
    if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1) {
        throw new TypeError("Workspace approval revision must be positive.");
    }
    for (const field of ["approvalId", "approvedBy"] as const) {
        if (!isNonEmpty(value[field])) throw new TypeError("Workspace approval " + field + " must be non-empty.");
    }
    if (typeof value.checkoutRoot !== "string" || !ABSOLUTE_PATH_PATTERN.test(value.checkoutRoot)) {
        throw new TypeError("Workspace approval checkoutRoot must be an absolute local path.");
    }
    if (!isWorkspacePlaytestImageDigest(value.adapterImageDigest)) {
        throw new TypeError("Workspace approval image must be pinned by SHA-256 digest.");
    }
    assertWorkingDirectory(value.workingDirectory);
    assertAdapterCommand(value.adapterCommand);
    if (!isUniqueStrings(value.allowedScenarios) || !isUniqueStrings(value.allowedPolicies)) {
        throw new TypeError("Workspace approval scenarios and policies must be unique names.");
    }
    assertLimits(value.limits);
    if (!Number.isSafeInteger(value.retentionDays) || (value.retentionDays as number) < 1 || (value.retentionDays as number) > 3650) {
        throw new TypeError("Workspace approval retentionDays is out of range.");
    }
    if (value.issueReporting !== "disabled" && value.issueReporting !== "review") {
        throw new TypeError("Workspace approval issueReporting is invalid.");
    }
    if (typeof value.humanStudyAllowed !== "boolean") {
        throw new TypeError("Workspace approval humanStudyAllowed must be a boolean.");
    }
    if (!isNonEmpty(value.approvedAt) || !Number.isFinite(Date.parse(value.approvedAt))) {
        throw new TypeError("Workspace approval approvedAt must be a timestamp.");
    }
    assertRevocationMetadata(value.revokedAt, value.revokedBy, value.revocationReason);
}
