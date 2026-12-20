/**
Canonical batch-run contract: one ordered, bounded assignment inventory per
server-generated batch and deterministic aggregate denominators.

Pure and infrastructure-free. Runtime executes assignments and computes the
SHA-256 of {@link playtestAssignmentManifestHashInput}; Data re-verifies it.
*/

import { z } from "zod";

import { workspaceVisualPlaytestLimitsSchema } from "../workspaces/visual-playtesting.ts";
import type { PlaytestBatchState } from "./artifacts.ts";
import { PLAYTESTS_ASSIGNMENT_ID_PATTERN, PLAYTESTS_MAX_ASSIGNMENT_MANIFEST_BYTES, PLAYTESTS_MAX_BATCH_ASSIGNMENTS } from "./batch-identifiers.ts";
import { canonicalPlaytestJson } from "./canonical-json.ts";
import {
    type PlaytestAssignmentManifest,
    type PlaytestAssignmentManifestDraft,
    type PlaytestAssignmentOutcome,
    type PlaytestAssignmentTerminalState,
    type PlaytestCompletionCounts,
    PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA
} from "./types.ts";
import { isPlaytestVisualPolicyId, type PlaytestVisualPolicyId } from "./visual-decision.ts";

const MAX_ASSIGNMENT_TEXT = 256;
const SHA256_PATTERN = /^[a-f\d]{64}$/u;

function isText(value: unknown, maximum = MAX_ASSIGNMENT_TEXT): boolean {
    return (
        typeof value === "string" &&
        value.trim().length > 0 &&
        value.length <= maximum &&
        ![...value].some((character) => {
            const code = character.codePointAt(0) ?? 0;
            return code <= 31 || code === 127;
        })
    );
}

const manifestTextSchema = (maximum = MAX_ASSIGNMENT_TEXT) => z.string().refine((value) => isText(value, maximum));
const requiredUnknownSchema = z.unknown().refine((value) => value !== undefined);
const safeIntegerSchema = (minimum: number) => z.number().refine((value) => Number.isSafeInteger(value) && value >= minimum);
const validTimestampSchema = z.string().refine((value) => !Number.isNaN(Date.parse(value)));
const sha256Schema = z.string().regex(SHA256_PATTERN);

const assignmentManifestSchema = z.strictObject({
    schema: z.literal(PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA),
    mode: z.literal("autonomous-visual"),
    batchId: manifestTextSchema(128),
    workspaceId: manifestTextSchema(),
    targetId: manifestTextSchema(128),
    targetApprovalId: manifestTextSchema(128),
    targetRevision: safeIntegerSchema(1),
    targetOrigin: z.string().refine((value) => approvedOrigin(value) === value),
    policyId: z.custom<PlaytestVisualPolicyId>(isPlaytestVisualPolicyId),
    policyVersion: manifestTextSchema(),
    cohortId: manifestTextSchema().nullable(),
    areasOfFocus: manifestTextSchema(2000).nullable(),
    limits: requiredUnknownSchema,
    createdAt: validTimestampSchema,
    assignments: z.array(z.unknown()).min(1).max(PLAYTESTS_MAX_BATCH_ASSIGNMENTS),
    contentHash: sha256Schema
});

const batchAssignmentSchema = z.strictObject({
    assignmentId: z.string().regex(PLAYTESTS_ASSIGNMENT_ID_PATTERN),
    ordinal: safeIntegerSchema(0),
    maxSteps: safeIntegerSchema(1)
});

/**
Canonical hash projection; excludes only contentHash.
*/
export function playtestAssignmentManifestHashInput(manifest: PlaytestAssignmentManifestDraft): string {
    const hashable = { ...manifest } as Record<string, unknown>;
    delete hashable.contentHash;
    return canonicalPlaytestJson(hashable);
}

/**
Structural manifest validation; callers separately verify the SHA-256.
*/
export function assertPlaytestAssignmentManifest(value: unknown): asserts value is PlaytestAssignmentManifest {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new TypeError("Assignment manifest must be an object.");
    }
    const manifest = value as Record<string, unknown>;
    assertManifestInventory(manifest);
    const manifestBytes = new TextEncoder().encode(
        playtestAssignmentManifestHashInput(manifest as unknown as PlaytestAssignmentManifestDraft)
    ).byteLength;
    if (manifestBytes > PLAYTESTS_MAX_ASSIGNMENT_MANIFEST_BYTES) {
        throw new RangeError("Playtest assignment manifest exceeds its durable storage bound.");
    }
}

function assertManifestInventory(manifest: Record<string, unknown>): void {
    const parsedManifest = assignmentManifestSchema.safeParse(manifest);
    if (!parsedManifest.success) throw new TypeError("Assignment manifest is malformed.");

    const parsedLimits = workspaceVisualPlaytestLimitsSchema.safeParse(parsedManifest.data.limits);
    if (!parsedLimits.success) throw new TypeError("Assignment manifest limits are malformed.");
    const limits = parsedLimits.data;
    const { assignments } = parsedManifest.data;
    if (assignments.length > limits.episodeCount) {
        throw new TypeError("Assignment inventory exceeds its approved episode count.");
    }

    const ids = new Set<string>();
    for (const [index, value] of assignments.entries()) {
        const parsedAssignment = batchAssignmentSchema.safeParse(value);
        if (!parsedAssignment.success) throw new TypeError("Batch assignment is malformed.");
        const { assignmentId, ordinal, maxSteps } = parsedAssignment.data;
        if (ordinal !== index || ids.has(assignmentId) || maxSteps > limits.maxStepsPerEpisode) {
            throw new TypeError("Batch assignment is malformed.");
        }
        ids.add(assignmentId);
    }
}

function approvedOrigin(value: string): string | null {
    try {
        const url = new URL(value);
        const hostname = url.hostname.toLowerCase();
        const octets = hostname.split(".");
        const loopbackIpv4 =
            octets.length === 4 &&
            octets[0] === "127" &&
            octets
                .slice(1)
                .every(
                    (octet) =>
                        octet.length > 0 && octet.length <= 3 && [...octet].every((digit) => digit >= "0" && digit <= "9") && Number(octet) <= 255
                );
        const loopback = hostname === "localhost" || hostname === "[::1]" || loopbackIpv4;
        if (
            (url.protocol !== "https:" && url.protocol !== "http:") ||
            (!loopback && url.protocol === "http:") ||
            url.username !== "" ||
            url.password !== "" ||
            url.pathname !== "/" ||
            url.search !== "" ||
            url.hash !== "" ||
            url.origin !== value
        ) {
            return null;
        }
        return url.origin;
    } catch {
        return null;
    }
}

/**
Nine batch denominators from terminal assignment outcomes. Unfinished
assignments count only as assigned; instrumentation gaps are never losses.
*/
export function playtestBatchCountsFromAssignments(input: {
    readonly assignmentCount: number;
    readonly outcomes: readonly PlaytestAssignmentOutcome[];
    readonly reviewed: number;
}): PlaytestCompletionCounts {
    const { assignmentCount, outcomes, reviewed } = input;
    if (
        !Number.isSafeInteger(assignmentCount) ||
        assignmentCount < 1 ||
        outcomes.length > assignmentCount ||
        new Set(outcomes.map((outcome) => outcome.assignmentId)).size !== outcomes.length ||
        !Number.isSafeInteger(reviewed) ||
        reviewed < 0
    ) {
        throw new RangeError("Batch assignment outcomes are inconsistent.");
    }
    const count = (state: PlaytestAssignmentTerminalState): number => outcomes.filter((outcome) => outcome.state === state).length;
    const eligible = outcomes.filter((outcome) => outcome.eligible).length;
    if (reviewed > outcomes.filter((outcome) => outcome.episodeId !== null).length) {
        throw new RangeError("Reviewed sessions exceed the terminal inventory.");
    }
    return {
        assigned: assignmentCount,
        started: outcomes.filter((outcome) => outcome.started).length,
        completed: count("completed"),
        crashed: count("crashed"),
        infrastructureFailed: count("infrastructure-failed"),
        cancelled: count("cancelled"),
        budgetTruncated: count("budget-truncated"),
        reviewed,
        eligible
    };
}

/**
Terminal batch execution state. Game crashes and losses complete a batch;
cancellation/revocation, an aborted owner or an all-infrastructure failure
do not. Budget truncation is preserved as truncated.
*/
export function playtestBatchTerminalState(input: {
    readonly assignmentCount: number;
    readonly outcomes: readonly PlaytestAssignmentOutcome[];
    readonly cancelled: boolean;
    readonly aborted: boolean;
}): Exclude<PlaytestBatchState, "queued" | "running"> {
    if (input.cancelled) return "cancelled";
    if (
        input.aborted ||
        input.outcomes.length !== input.assignmentCount ||
        input.outcomes.every((outcome) => outcome.state === "infrastructure-failed")
    ) {
        return "failed";
    }
    if (input.outcomes.some((outcome) => outcome.state === "budget-truncated")) {
        return "truncated";
    }
    return "completed";
}
