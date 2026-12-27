/**
Private projection codecs; public artifact contracts remain Core-owned.
*/

import { createHash } from "node:crypto";

import {
    assertPlaytestAssignmentManifest,
    assertPlaytestBenchmark,
    assertPlaytestDiscoverySessionReview,
    assertPlaytestEpisodeIdentity,
    assertPlaytestEpisodeModeFacts,
    assertPlaytestEvidenceLocator,
    assertPlaytestExecutionProvenance,
    assertPlaytestFindingIdentity,
    type HumanPlaytestStudy,
    isPlaytestEvidencePacketId,
    isPlaytestLaunchOrigin,
    isRecord,
    PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
    PLAYTEST_PLAYER_FOCUS_INTERPRETATION_SCHEMA,
    type PlaytestAssignmentManifest,
    playtestAssignmentManifestHashInput,
    type PlaytestBatch,
    type PlaytestBenchmark,
    playtestBenchmarkContentHashInput,
    type PlaytestComparison,
    type PlaytestDiscoverySessionReview,
    type PlaytestEpisode,
    type PlaytestEvidenceLocator,
    type PlaytestExperiment,
    type PlaytestFinding,
    playtestFindingIdentityHashInput,
    playtestFindingIdFromFingerprint,
    PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
    PLAYTESTS_BATCH_CANCELLATION_REASONS,
    PLAYTESTS_BATCH_SCHEMA,
    PLAYTESTS_BENCHMARK_SCHEMA,
    PLAYTESTS_COMPARISON_SCHEMA,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE,
    PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
    PLAYTESTS_EPISODE_SCHEMA,
    PLAYTESTS_EXPERIMENT_SCHEMA,
    PLAYTESTS_HUMAN_STUDY_SCHEMA,
    REVIEW_EVIDENCE_STATUS_VALUES,
    SHA256_PATTERN
} from "@simulatorlife/autodev-core";

import { PlaytestSourceUnavailableError } from "./errors.ts";
import type { PlaytestHumanAggregateRecord, PlaytestReviewClaimSummary, PlaytestReviewFindingSummary, PlaytestReviewSummary } from "./types.ts";

/**
Keep indexed records bounded; bulk trace/frame bytes belong to Runtime artifacts.
*/
const MAX_PLAYTEST_PAYLOAD_BYTES = 512 * 1024;
const MAX_ARTIFACT_REF_LENGTH = 512;

export interface PlaytestIndexedBatchRow {
    readonly workspace_id: string;
    readonly batch_id: string;
    readonly revision: number;
    readonly build_sha: string;
    readonly measurement_version: string;
    readonly status: string;
    readonly assigned: number;
    readonly started: number;
    readonly completed: number;
    readonly crashed: number;
    readonly infrastructure_failed: number;
    readonly cancelled: number;
    readonly budget_truncated: number;
    readonly reviewed: number;
    readonly eligible: number;
    readonly created_at: string;
    readonly payload_json: string;
}

export interface PlaytestIndexedEpisodeRow {
    readonly workspace_id: string;
    readonly batch_id: string;
    readonly episode_id: string;
    readonly revision: number;
    readonly assignment_id: string;
    readonly status: string;
    readonly game_outcome: string;
    readonly build_sha: string;
    readonly assigned_at: string;
    readonly started_at: string | null;
    readonly completed_at: string | null;
    readonly step_count: number;
    readonly trace_hash_manifest: string;
    readonly frame_manifest_ref: string | null;
    readonly replay_status: string;
    readonly created_at: string;
    readonly payload_json: string;
}

export interface PlaytestIndexedFindingRow extends Record<string, unknown> {
    readonly workspace_id: string;
    readonly finding_id: string;
    readonly version: number;
    readonly fingerprint: string;
    readonly severity: string;
    readonly investigation_status: string;
    readonly verification_stage: string;
    readonly evidence_status: string;
    readonly affected_episodes: number | null;
    readonly total_eligible_episodes: number | null;
    readonly affected_opportunities: number | null;
    readonly total_eligible_opportunities: number | null;
    readonly created_at: string;
    readonly payload_json: string;
}

export interface PlaytestIndexedReviewRow {
    readonly workspace_id: string;
    readonly episode_id: string;
    readonly episode_ids: readonly string[];
    readonly review_id: string;
    readonly version: number;
    readonly author_role: string;
    readonly measurement_version: string;
    readonly created_at: string;
    readonly payload_json: string;
}

export interface PlaytestIndexedHumanStudyRow {
    readonly workspace_id: string;
    readonly study_id: string;
    readonly version: number;
    readonly instrument: string;
    readonly approved: number;
    readonly created_at: string;
    readonly payload_json: string;
}

export interface PlaytestIndexedHumanSummaryRow {
    readonly workspace_id: string;
    readonly study_id: string;
    readonly revision: number;
    readonly build_sha: string | null;
    readonly retained_participants: number;
    readonly is_tombstone: number;
    readonly created_at: string;
    readonly payload_json: string;
}

function payloadJson(artifact: object): string {
    const payload = JSON.stringify(artifact);
    if (Buffer.byteLength(payload, "utf8") > MAX_PLAYTEST_PAYLOAD_BYTES) {
        throw new RangeError(
            `Playtesting payload exceeds the ${MAX_PLAYTEST_PAYLOAD_BYTES}-byte indexed artifact limit; store bulk evidence in Runtime artifacts.`
        );
    }
    return payload;
}

function requiredReference(value: string, field: string): string {
    if (value.length === 0 || value.length > MAX_ARTIFACT_REF_LENGTH) {
        throw new TypeError(`${field} must be a non-empty bounded identifier`);
    }
    return value;
}

export function toClickHouseDateTime(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) throw new TypeError("Invalid ISO timestamp");
    return date.toISOString().replace("T", " ").replace("Z", "");
}

function nullableDateTime(iso: string | null): string | null {
    return iso === null ? null : toClickHouseDateTime(iso);
}

function numericCounts(
    counts: PlaytestBatch["counts"]
): Pick<
    PlaytestIndexedBatchRow,
    "assigned" | "started" | "completed" | "crashed" | "infrastructure_failed" | "cancelled" | "budget_truncated" | "reviewed" | "eligible"
> {
    return {
        assigned: counts.assigned,
        started: counts.started,
        completed: counts.completed,
        crashed: counts.crashed,
        infrastructure_failed: counts.infrastructureFailed,
        cancelled: counts.cancelled,
        budget_truncated: counts.budgetTruncated,
        reviewed: counts.reviewed,
        eligible: counts.eligible
    };
}

export function encodeBatch(artifact: PlaytestBatch): PlaytestIndexedBatchRow {
    assertBatchContract(artifact);
    return {
        workspace_id: requiredReference(artifact.workspaceId, "workspaceId"),
        batch_id: requiredReference(artifact.batchId, "batchId"),
        revision: artifact.revision,
        build_sha: artifact.buildSha ?? "",
        measurement_version: artifact.measurementVersion,
        status: artifact.status,
        ...numericCounts(artifact.counts),
        created_at: toClickHouseDateTime(artifact.createdAt),
        payload_json: payloadJson(artifact)
    };
}

export function encodeEpisode(artifact: PlaytestEpisode): PlaytestIndexedEpisodeRow {
    assertEpisodeContract(artifact);
    const traceReference = artifact.trace?.id ?? "";
    if (traceReference.length > MAX_ARTIFACT_REF_LENGTH) {
        throw new TypeError("Episode trace reference exceeds the bounded identifier limit");
    }
    const frameReference = artifact.frames[0]?.id ?? null;
    if (frameReference !== null && frameReference.length > MAX_ARTIFACT_REF_LENGTH) {
        throw new TypeError("Episode frame reference exceeds the bounded identifier limit");
    }
    return {
        workspace_id: requiredReference(artifact.identity.workspaceId, "workspaceId"),
        batch_id: requiredReference(artifact.batchId, "batchId"),
        episode_id: requiredReference(artifact.episodeId, "episodeId"),
        revision: artifact.revision,
        assignment_id: requiredReference(artifact.assignmentId, "assignmentId"),
        status: artifact.status,
        game_outcome: artifact.outcome,
        // An empty index value represents an explicit null build fact in the
        // canonical payload; the JSON payload, not the index, is authoritative.
        build_sha: artifact.identity.buildSha ?? "",
        assigned_at: toClickHouseDateTime(artifact.assignedAt),
        started_at: nullableDateTime(artifact.startedAt),
        completed_at: nullableDateTime(artifact.completedAt),
        step_count: artifact.stepCount,
        trace_hash_manifest: traceReference,
        frame_manifest_ref: frameReference,
        replay_status: artifact.replayStatus,
        created_at: toClickHouseDateTime(artifact.assignedAt),
        payload_json: payloadJson(artifact)
    };
}

function assertEpisodeContract(artifact: PlaytestEpisode): void {
    if (artifact.schema !== PLAYTESTS_EPISODE_SCHEMA) {
        throw new TypeError("Episode artifact has an unsupported schema.");
    }
    assertPlaytestExecutionProvenance(artifact.executionProvenance);
    assertPlaytestEpisodeModeFacts(artifact);
    assertPlaytestEpisodeIdentity(artifact.identity, artifact.executionProvenance);
}

/**
Recompute the SHA-256 fingerprint Runtime promises to set on every
persisted finding. Data enforces it on the way in and on the way out so
a tampered payload, a stale import, or a row produced by a buggy
writer cannot reach a reader claiming a fingerprint Runtime never agreed
to.
*/
function assertFindingFingerprint(artifact: PlaytestFinding): string {
    const expected = createHash("sha256").update(playtestFindingIdentityHashInput(artifact.identity)).digest("hex");
    if (!SHA256_PATTERN.test(artifact.fingerprint)) {
        throw new TypeError("PlaytestFinding.fingerprint must be a SHA-256 hexadecimal digest.");
    }
    if (artifact.fingerprint !== expected) {
        throw new TypeError("PlaytestFinding.fingerprint does not match SHA-256(canonical identity).");
    }
    return expected;
}

/**
Validate optional finding counts without treating unknown as zero.
*/
function assertFindingFrequency(artifact: PlaytestFinding): void {
    const values = [artifact.affectedEpisodes, artifact.totalEligibleEpisodes, artifact.affectedOpportunities, artifact.totalEligibleOpportunities];
    if (values.some((value) => value !== null && (!Number.isSafeInteger(value) || value < 0))) {
        throw new TypeError("PlaytestFinding frequency counts must be null or non-negative safe integers.");
    }
    if (
        (artifact.affectedEpisodes !== null &&
            artifact.totalEligibleEpisodes !== null &&
            artifact.affectedEpisodes > artifact.totalEligibleEpisodes) ||
        (artifact.affectedOpportunities !== null &&
            artifact.totalEligibleOpportunities !== null &&
            artifact.affectedOpportunities > artifact.totalEligibleOpportunities)
    ) {
        throw new TypeError("PlaytestFinding affected counts cannot exceed eligible denominators.");
    }
}

/**
Verify a finding's stable id is derivable from its full fingerprint.
*/
function assertStableFindingId(artifact: PlaytestFinding): void {
    const expected = playtestFindingIdFromFingerprint(artifact.fingerprint);
    if (artifact.findingId !== expected) {
        throw new TypeError(`PlaytestFinding.findingId must be the canonical full-fingerprint ID; expected "${expected}".`);
    }
}

export function encodeFinding(workspaceId: string, artifact: PlaytestFinding): PlaytestIndexedFindingRow {
    if (workspaceId !== artifact.identity.workspaceId) {
        throw new TypeError("PlaytestFinding identity workspaceId must match its indexed workspace.");
    }
    const fingerprint = assertFindingFingerprint(artifact);
    assertStableFindingId(artifact);
    assertFindingFrequency(artifact);
    if (artifact.version < 1 || !Number.isSafeInteger(artifact.version)) {
        throw new TypeError("PlaytestFinding.version must be a positive safe integer (append-only).");
    }
    return {
        workspace_id: requiredReference(workspaceId, "workspaceId"),
        finding_id: requiredReference(artifact.findingId, "findingId"),
        version: artifact.version,
        fingerprint,
        severity: artifact.severity,
        investigation_status: artifact.investigationStatus,
        verification_stage: artifact.verificationStage,
        evidence_status: artifact.evidenceStatus,
        affected_episodes: artifact.affectedEpisodes,
        total_eligible_episodes: artifact.totalEligibleEpisodes,
        affected_opportunities: artifact.affectedOpportunities,
        total_eligible_opportunities: artifact.totalEligibleOpportunities,
        created_at: toClickHouseDateTime(new Date().toISOString()),
        payload_json: payloadJson(artifact)
    };
}

function assertDiscoveryEvidencePacketReference(value: unknown): asserts value is PlaytestDiscoverySessionReview["evidencePacket"] {
    if (
        !isRecord(value) ||
        Object.keys(value).length !== 2 ||
        Object.keys(value).some((key) => !["packetId", "artifact"].includes(key)) ||
        !isPlaytestEvidencePacketId(value.packetId) ||
        !isRecord(value.artifact)
    ) {
        throw new TypeError("Discovery evidence packet reference is malformed.");
    }
    const reference = value.artifact;
    if (
        Object.keys(reference).length !== 4 ||
        Object.keys(reference).some((key) => !["artifactId", "sha256", "bytes", "mediaType"].includes(key)) ||
        typeof reference.artifactId !== "string" ||
        reference.artifactId.trim().length === 0 ||
        reference.artifactId.length > MAX_ARTIFACT_REF_LENGTH ||
        typeof reference.sha256 !== "string" ||
        !SHA256_PATTERN.test(reference.sha256) ||
        !Number.isSafeInteger(reference.bytes) ||
        (reference.bytes as number) < 1 ||
        (reference.bytes as number) > MAX_PLAYTEST_PAYLOAD_BYTES ||
        reference.mediaType !== PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE
    ) {
        throw new TypeError("Discovery evidence packet artifact metadata is invalid.");
    }
}

export function encodeDiscoveryReview(workspaceId: string, artifact: PlaytestDiscoverySessionReview): PlaytestIndexedReviewRow {
    assertPlaytestDiscoverySessionReview(artifact);
    if (artifact.workspaceId !== workspaceId) {
        throw new TypeError("Discovery review workspace identity does not match its storage scope.");
    }
    assertDiscoveryEvidencePacketReference(artifact.evidencePacket);
    return {
        workspace_id: requiredReference(workspaceId, "workspaceId"),
        episode_id: requiredReference(artifact.episodes[0]!.episodeId, "episodeId"),
        episode_ids: artifact.episodes.map((episode) => requiredReference(episode.episodeId, "episodeId")),
        review_id: requiredReference(artifact.reviewId, "reviewId"),
        version: artifact.version,
        author_role: artifact.authorRole,
        measurement_version: artifact.measurementVersion,
        created_at: toClickHouseDateTime(artifact.createdAt),
        payload_json: payloadJson(artifact)
    };
}

/**
A review row's episode indexes must name exactly the episodes its payload
covers, the first as its sort key.
*/
function assertReviewEpisodeIndex(row: Record<string, unknown>, episodes: readonly { readonly episodeId: string }[]): void {
    const episodeIds = episodes.map((episode) => episode.episodeId);
    if (row.episode_id !== episodeIds[0] || !Array.isArray(row.episode_ids) || JSON.stringify(row.episode_ids) !== JSON.stringify(episodeIds)) {
        throw new TypeError("Discovery review episode index contradicts its canonical payload.");
    }
}

export function decodeDiscoveryReview(row: Record<string, unknown>): PlaytestDiscoverySessionReview {
    const raw = decodePayload<Readonly<Record<string, unknown>>>(row, "reviewId", "version");
    if (raw.schema !== PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA) {
        throw new PlaytestSourceUnavailableError("ClickHouse returned an unsupported discovery review schema");
    }
    try {
        assertDiscoveryEvidencePacketReference(raw.evidencePacket);
        const artifact = raw as unknown as PlaytestDiscoverySessionReview;
        assertPlaytestDiscoverySessionReview(artifact);
        assertIndexMatches(row, "workspace_id", artifact.workspaceId);
        assertReviewEpisodeIndex(row, artifact.episodes);
        assertIndexMatches(row, "review_id", artifact.reviewId);
        assertIndexMatches(row, "version", artifact.version);
        if (row.author_role !== artifact.authorRole || row.measurement_version !== artifact.measurementVersion) {
            throw new TypeError("Discovery review indexed metadata contradicts its canonical payload.");
        }
        return artifact;
    } catch (error) {
        throw new PlaytestSourceUnavailableError("ClickHouse discovery review has a malformed packet reference, claim citation or index", error);
    }
}

export function encodeHumanStudy(artifact: HumanPlaytestStudy): PlaytestIndexedHumanStudyRow {
    return {
        workspace_id: requiredReference(artifact.workspaceId, "workspaceId"),
        study_id: requiredReference(artifact.studyId, "studyId"),
        version: artifact.version,
        instrument: artifact.instrument,
        approved: artifact.approved ? 1 : 0,
        created_at: toClickHouseDateTime(artifact.createdAt),
        payload_json: payloadJson(artifact)
    };
}

export function encodeHumanSummary(artifact: PlaytestHumanAggregateRecord): PlaytestIndexedHumanSummaryRow {
    // Enforce privacy: never allow raw participant responses, participant IDs, or free text in Data
    for (const key of Object.keys(artifact)) {
        if (["participantId", "pseudonymousParticipantId", "freeText", "text", "responseId"].includes(key)) {
            throw new TypeError(`Participant-identifying or raw response field "${key}" is prohibited in Playtesting Data persistence.`);
        }
    }
    for (const item of artifact.items) {
        if ("participantId" in item || "responseId" in item || "freeText" in item || "text" in item) {
            throw new TypeError("Raw participant or response fields are prohibited in human item summaries.");
        }
    }

    return {
        workspace_id: requiredReference(artifact.workspaceId, "workspaceId"),
        study_id: requiredReference(artifact.studyId, "studyId"),
        revision: artifact.revision,
        build_sha: artifact.buildSha ?? null,
        retained_participants: Math.max(0, artifact.retainedParticipants),
        is_tombstone: artifact.isTombstone ? 1 : 0,
        created_at: toClickHouseDateTime(artifact.createdAt),
        payload_json: payloadJson(artifact)
    };
}

function decodePayload<T>(row: Record<string, unknown>, idKey: string, versionKey: string | null, schema?: string): T {
    if (typeof row.payload_json !== "string" || Buffer.byteLength(row.payload_json, "utf8") > MAX_PLAYTEST_PAYLOAD_BYTES) {
        throw new PlaytestSourceUnavailableError("ClickHouse returned a missing or oversized canonical payload");
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(row.payload_json);
    } catch (error) {
        throw new PlaytestSourceUnavailableError("ClickHouse returned malformed canonical payload JSON", error);
    }
    if (!isRecord(parsed) || typeof parsed[idKey] !== "string" || (versionKey !== null && typeof parsed[versionKey] !== "number")) {
        throw new PlaytestSourceUnavailableError("ClickHouse canonical payload is missing its identity/version");
    }
    if (schema !== undefined && parsed.schema !== schema) {
        throw new PlaytestSourceUnavailableError("ClickHouse canonical payload has an unsupported schema version");
    }
    return parsed as T;
}

function assertIndexMatches(row: Record<string, unknown>, column: string, expected: string | number): void {
    if (String(row[column]) !== String(expected)) {
        throw new PlaytestSourceUnavailableError(`ClickHouse index column ${column} disagrees with its canonical payload`);
    }
}

function assertBatchLifecycle(artifact: PlaytestBatch): void {
    if (
        artifact.status === "cancelled"
            ? artifact.cancellationReason !== null && !PLAYTESTS_BATCH_CANCELLATION_REASONS.includes(artifact.cancellationReason)
            : artifact.cancellationReason !== null
    ) {
        throw new TypeError("Batch cancellation reason must be absent unless the batch is cancelled.");
    }
    if (artifact.failureReason !== null && (artifact.status !== "failed" || artifact.failureReason !== "nonterminal-batch-recovered")) {
        throw new TypeError("Batch failure reason is unsupported for this execution status.");
    }
}

function assertBatchUnobservedAssignments(artifact: PlaytestBatch, assignmentIds: ReadonlySet<string>): void {
    const outcomes = artifact.unobservedAssignments;
    if (
        !Array.isArray(outcomes) ||
        outcomes.length > assignmentIds.size ||
        new Set(outcomes.map((outcome) => outcome.assignmentId)).size !== outcomes.length ||
        outcomes.some(
            (outcome) =>
                !assignmentIds.has(outcome.assignmentId) ||
                outcome.episodeId !== null ||
                outcome.eligible ||
                (outcome.state !== "infrastructure-failed" && outcome.state !== "cancelled")
        )
    ) {
        throw new TypeError("Batch no-episode outcomes must be unique terminal assignments with explicit missing episode state.");
    }
}

function assertBatchInventory(artifact: PlaytestBatch): void {
    const inventory = artifact.assignmentInventory;
    if (!isRecord(inventory) || inventory.status !== "frozen-visual") {
        throw new TypeError("Batches require a frozen assignment inventory.");
    }
    assertPlaytestAssignmentManifest(inventory.manifest);
    const manifest = inventory.manifest;
    if (
        manifest.mode !== artifact.executionMode ||
        manifest.batchId !== artifact.batchId ||
        manifest.workspaceId !== artifact.workspaceId ||
        manifest.assignments.length !== artifact.budget.assignedEpisodes ||
        artifact.buildSha !== null ||
        artifact.provenance.buildSha !== null ||
        artifact.provenance.workspaceId !== artifact.workspaceId ||
        artifact.provenance.measurementVersion !== artifact.measurementVersion ||
        artifact.counts.reviewed !== 0 ||
        artifact.budget.critiqueBudget !== 0 ||
        artifact.budget.actualCritiques !== 0
    ) {
        throw new TypeError("Batch identity does not match its frozen assignment manifest.");
    }
    if (artifact.budget.maxStepsPerEpisode > manifest.limits.inputsPerEpisode || artifact.budget.wallTimeMs > manifest.limits.wallTimeMs) {
        throw new TypeError("Batch budget exceeds its frozen launch limits.");
    }
    const assignmentIds = new Set(manifest.assignments.map((assignment) => assignment.assignmentId));
    assertBatchUnobservedAssignments(artifact, assignmentIds);
    const contentHash = createHash("sha256").update(playtestAssignmentManifestHashInput(manifest)).digest("hex");
    if (contentHash !== manifest.contentHash.toLowerCase()) {
        throw new TypeError("Assignment manifest contentHash is invalid.");
    }
}

function assertBatchContract(artifact: PlaytestBatch): void {
    if (artifact.schema !== PLAYTESTS_BATCH_SCHEMA) {
        throw new TypeError("Batch artifact has an unsupported schema.");
    }
    assertBatchLifecycle(artifact);
    assertBatchInventory(artifact);
}

export function decodeBatch(row: Record<string, unknown>): PlaytestBatch {
    const artifact = decodePayload<PlaytestBatch>(row, "batchId", "revision", PLAYTESTS_BATCH_SCHEMA);
    assertIndexMatches(row, "workspace_id", artifact.workspaceId);
    assertIndexMatches(row, "batch_id", artifact.batchId);
    assertIndexMatches(row, "revision", artifact.revision);
    try {
        assertBatchContract(artifact);
    } catch (error) {
        throw new PlaytestSourceUnavailableError("ClickHouse batch contradicts its frozen assignment contract", error);
    }
    assertIndexMatches(row, "status", artifact.status);
    assertIndexMatches(row, "build_sha", artifact.buildSha ?? "");
    return artifact;
}

export function decodeEpisode(row: Record<string, unknown>): PlaytestEpisode {
    const artifact = decodePayload<PlaytestEpisode>(row, "episodeId", "revision", PLAYTESTS_EPISODE_SCHEMA);
    assertIndexMatches(row, "workspace_id", artifact.identity.workspaceId);
    assertIndexMatches(row, "batch_id", artifact.batchId);
    assertIndexMatches(row, "episode_id", artifact.episodeId);
    assertIndexMatches(row, "revision", artifact.revision);
    assertIndexMatches(row, "build_sha", artifact.identity.buildSha ?? "");
    assertIndexMatches(row, "assignment_id", artifact.assignmentId);
    assertIndexMatches(row, "status", artifact.status);
    assertIndexMatches(row, "game_outcome", artifact.outcome);
    try {
        assertEpisodeContract(artifact);
    } catch (error) {
        throw new PlaytestSourceUnavailableError("ClickHouse episode contains invalid execution identity", error);
    }
    return artifact;
}

export function decodeFinding(row: Record<string, unknown>): PlaytestFinding {
    const artifact = decodePayload<PlaytestFinding>(row, "findingId", "version");
    try {
        assertPlaytestFindingIdentity(artifact.identity);
    } catch (error) {
        throw new PlaytestSourceUnavailableError("ClickHouse finding payload is missing its stable identity", error);
    }
    assertIndexMatches(row, "workspace_id", artifact.identity.workspaceId);
    assertIndexMatches(row, "finding_id", artifact.findingId);
    assertIndexMatches(row, "version", artifact.version);
    assertIndexMatches(row, "severity", artifact.severity);
    assertIndexMatches(row, "investigation_status", artifact.investigationStatus);
    assertIndexMatches(row, "verification_stage", artifact.verificationStage);
    assertIndexMatches(row, "evidence_status", artifact.evidenceStatus);
    // Fingerprint is a server-derived invariant; reject rows where the
    // indexed fingerprint disagrees with either the payload's claim or the
    // SHA-256 of the canonical identity payload.
    if (typeof row.fingerprint !== "string") {
        throw new PlaytestSourceUnavailableError("ClickHouse finding row is missing its indexed fingerprint column");
    }
    if (!SHA256_PATTERN.test(row.fingerprint)) {
        throw new PlaytestSourceUnavailableError("ClickHouse finding fingerprint index column is not a SHA-256 hexadecimal digest");
    }
    const expectedFingerprint = assertFindingFingerprint(artifact);
    if (String(row.fingerprint).toLowerCase() !== expectedFingerprint) {
        throw new PlaytestSourceUnavailableError("ClickHouse finding fingerprint index column disagrees with SHA-256(canonical identity)");
    }
    assertStableFindingId(artifact);
    assertFindingFrequency(artifact);
    return artifact;
}

/**
Review list rows surface bounded text; the archive keeps the full payload.
*/
const MAX_PLAYTEST_REVIEW_HEADLINE_CHARS = 240;
const MAX_PLAYTEST_REVIEW_SUMMARY_CHARS = 600;
const MAX_PLAYTEST_REVIEW_EVIDENCE_REFS = 8;
/**
One claim is a sentence the analyst wrote; the drawer shows it whole.
*/
const MAX_PLAYTEST_REVIEW_CLAIM_CHARS = 600;
/**
How many claims one review row carries.
*/
const MAX_PLAYTEST_REVIEW_CLAIMS = 50;

/**
Bound a free-text field to the length a list row may carry. This is the
one bounded-text helper the Playtesting codecs use; a longer value is
truncated rather than dropped so the row still says something.

The cut lands on a word boundary and is marked. A raw `slice` cut the
review's conclusion in the middle of a word -- "The step 1 pred" -- which
reads as a corrupted record rather than a shortened one, and left the
reader unable to tell a truncation from a mistake.

The ellipsis is inside the bound: the result is never longer than `max`.
*/
function boundPlaytestText(value: string, max: number): string {
    if (value.length <= max) return value;
    if (max <= 1) return value.slice(0, max);
    const cut = value.slice(0, max - 1);
    const lastSpace = cut.lastIndexOf(" ");
    const head = lastSpace > 0 ? cut.slice(0, lastSpace) : cut;
    return `${head.trimEnd()}…`;
}

/**
Read a ClickHouse `DateTime64(3)` column value as an ISO-8601 timestamp.
The inverse of {@link toClickHouseDateTime}; an unreadable value yields an
empty string so the caller's own validation decides what that means.
*/
export function clickHouseDateTimeAsIso(value: unknown): string {
    if (typeof value !== "string") return "";
    const isoValue = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
    const date = new Date(isoValue);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

/**
The claim text of a review entry.
*/
function reviewClaimText(value: unknown): string {
    if (isRecord(value) && typeof value.text === "string") {
        return value.text.trim();
    }
    return "";
}

/**
The text of the first entry of a claim array, or an empty string.
*/
function firstReviewClaimText(value: unknown): string {
    if (!Array.isArray(value) || value.length === 0) return "";
    return reviewClaimText(value[0]);
}

/**
The length of a claim array, counting an absent array as no claims.
*/
function reviewClaimCount(value: unknown): number {
    return Array.isArray(value) ? value.length : 0;
}

/**
How many of a review's claims cite one of its episodes: a claim counts for
an episode when one of its citations names that episode as the one holding
its evidence.
*/
function reviewClaimCountFor(value: unknown, episodeId: string): number {
    if (!Array.isArray(value)) return 0;
    return value.filter(
        (claim: unknown) =>
            isRecord(claim) &&
            Array.isArray(claim.evidenceRefs) &&
            claim.evidenceRefs.some((reference: unknown) => isRecord(reference) && reference.episodeId === episodeId)
    ).length;
}

/**
The status a claim or a finding carries when nothing was confirmed.

It is the honest reading of a payload that says nothing: not "verified",
and not "there was no finding".
*/
const REVIEW_NOT_OBSERVED = "not observed";

/**
The evidence statuses a finding may carry.

A status outside this set is not a status the product knows, and it is
read as "not observed" rather than as anything stronger: an unknown label
must never upgrade a finding into a verified defect.
*/
const REVIEW_FINDING_EVIDENCE_STATUSES = new Set<PlaytestReviewFindingSummary["evidenceStatus"]>(REVIEW_EVIDENCE_STATUS_VALUES);

/**
The findings the review carries, with the evidence status each one holds.

The status is read from the payload rather than assumed: a finding with no
readable status is a candidate, not a verified defect.
*/
function decodeReviewFindings(value: unknown): readonly PlaytestReviewFindingSummary[] {
    if (!Array.isArray(value)) return [];
    const findings: PlaytestReviewFindingSummary[] = [];
    for (const entry of value) {
        if (!isRecord(entry)) continue;
        const findingId = typeof entry.findingId === "string" ? entry.findingId : "";
        const title = typeof entry.title === "string" ? entry.title.trim() : "";
        if (findingId === "" && title === "") continue;
        const rawStatus = entry.evidenceStatus;
        const evidenceStatus =
            typeof rawStatus === "string" && REVIEW_FINDING_EVIDENCE_STATUSES.has(rawStatus as PlaytestReviewFindingSummary["evidenceStatus"])
                ? (rawStatus as PlaytestReviewFindingSummary["evidenceStatus"])
                : REVIEW_NOT_OBSERVED;
        findings.push({ findingId, title, evidenceStatus });
    }
    return findings;
}

/**
The analyst's claims, in the order the review recorded them.

The payload keeps them as claims -- an id, a status and the text -- and
this projects them to the three fields a reader needs. The status is kept
because a review also records what the analyst could *not* confirm, and
reading that as an asserted conclusion would turn an explicit null into a
finding.

A claim with no text contributes nothing to read and is skipped; the
payload's own count of claims is not changed by this projection.
*/
function decodeReviewClaims(value: unknown): readonly PlaytestReviewClaimSummary[] {
    if (!Array.isArray(value)) return [];
    const claims: PlaytestReviewClaimSummary[] = [];
    for (const claim of value) {
        const text = reviewClaimText(claim);
        if (text.length === 0) continue;
        const record = isRecord(claim) ? claim : {};
        const hypothesisId = typeof record.hypothesisId === "string" ? record.hypothesisId : "";
        const rawStatus = record.status;
        const status: PlaytestReviewClaimSummary["status"] =
            rawStatus === REVIEW_NOT_OBSERVED || rawStatus === "not-observed" ? REVIEW_NOT_OBSERVED : "hypothesis";
        claims.push({
            hypothesisId,
            text: boundPlaytestText(text, MAX_PLAYTEST_REVIEW_CLAIM_CHARS),
            status
        });
        if (claims.length >= MAX_PLAYTEST_REVIEW_CLAIMS) break;
    }
    return claims;
}

/**
The headline: the first claim the analyst asserted.

The first *asserted* claim, not simply the first one. A review records
what it could not confirm alongside what it claims, and a headline that
leads with an explicit null would state the opposite of what the analyst
concluded.
*/
function firstAssertedReviewClaimText(value: unknown): string {
    const claims = decodeReviewClaims(value);
    const asserted = claims.find((claim) => claim.status === "hypothesis");
    return asserted?.text ?? claims[0]?.text ?? "";
}

/**
Decode the evidence a review cites. Locators are deduplicated and capped,
because a list row may not carry a review's whole citation ledger. A
malformed locator is a real defect and stays loud.
*/
function decodeReviewEvidenceReferences(value: unknown): readonly PlaytestEvidenceLocator[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
        throw new PlaytestSourceUnavailableError("ClickHouse review payload has a malformed evidenceRefs array");
    }
    const references: PlaytestEvidenceLocator[] = [];
    const seen = new Set<string>();
    for (const entry of value) {
        try {
            assertPlaytestEvidenceLocator(entry);
        } catch (error) {
            throw new PlaytestSourceUnavailableError("ClickHouse review payload has a malformed evidence locator", error);
        }
        const key = [entry.kind, entry.id, entry.step ?? "", entry.revision ?? "", entry.frameIndex ?? "", entry.phaseId ?? ""].join("|");
        if (seen.has(key)) continue;
        seen.add(key);
        references.push(entry);
        if (references.length === MAX_PLAYTEST_REVIEW_EVIDENCE_REFS) break;
    }
    return references;
}

/**
Project one persisted review row into the summary a list may show.

The derivation is shape-tolerant on purpose: a payload that lacks a key
degrades to an empty or zero value instead of failing the read. Only
a genuinely broken payload -- unparsable JSON, a missing identity, a
malformed locator -- raises.
*/
export function decodeReviewSummary(row: Record<string, unknown>): PlaytestReviewSummary {
    const payload = decodePayload<Readonly<Record<string, unknown>>>(row, "reviewId", "version");
    const { workspace_id: workspaceId } = row;
    const reviewId = row.review_id;
    if (typeof workspaceId !== "string" || typeof reviewId !== "string") {
        throw new PlaytestSourceUnavailableError("ClickHouse review row is missing its indexed identity columns");
    }
    if (payload.schema !== PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA || typeof payload.workspaceId !== "string") {
        throw new PlaytestSourceUnavailableError("ClickHouse returned an unsupported playtest review schema");
    }
    assertIndexMatches(row, "workspace_id", payload.workspaceId);
    const payloadEpisodes = payload.episodes;
    const payloadReviewId = payload.reviewId;
    const payloadVersion = payload.version;
    if (
        typeof payloadReviewId !== "string" ||
        typeof payloadVersion !== "number" ||
        !Array.isArray(payloadEpisodes) ||
        payloadEpisodes.length === 0 ||
        payloadEpisodes.some((episode) => !isRecord(episode) || typeof episode.episodeId !== "string")
    ) {
        throw new PlaytestSourceUnavailableError("ClickHouse review payload is missing its identity");
    }
    const episodeIds = (payloadEpisodes as readonly { readonly episodeId: string }[]).map((episode) => episode.episodeId);
    try {
        assertReviewEpisodeIndex(row, payloadEpisodes as readonly { readonly episodeId: string }[]);
    } catch (error) {
        throw new PlaytestSourceUnavailableError("ClickHouse review row index contradicts its payload", error);
    }
    assertIndexMatches(row, "review_id", payloadReviewId);
    assertIndexMatches(row, "version", payloadVersion);

    const summary = boundPlaytestText(
        typeof payload.chronologicalSummary === "string" ? payload.chronologicalSummary.trim() : "",
        MAX_PLAYTEST_REVIEW_SUMMARY_CHARS
    );
    const headline = boundPlaytestText(
        firstAssertedReviewClaimText(payload.interpretations) || firstReviewClaimText(payload.observations) || summary,
        MAX_PLAYTEST_REVIEW_HEADLINE_CHARS
    );
    return {
        reviewId,
        episodeIds,
        workspaceId,
        kind: "discovery",
        createdAt: clickHouseDateTimeAsIso(row.created_at),
        status: typeof payload.status === "string" ? payload.status : "",
        observationCount: reviewClaimCount(payload.observations),
        interpretationCount: reviewClaimCount(payload.interpretations),
        episodeCounts: episodeIds.map((episodeId) => ({
            episodeId,
            observationCount: reviewClaimCountFor(payload.observations, episodeId),
            interpretationCount: reviewClaimCountFor(payload.interpretations, episodeId)
        })),
        findingCount: reviewClaimCount(payload.findings),
        headline,
        summary,
        hypotheses: decodeReviewClaims(payload.interpretations),
        findings: decodeReviewFindings(payload.findings),
        evidenceRefs: decodeReviewEvidenceReferences(payload.evidenceRefs)
    };
}

export function decodeHumanStudy(row: Record<string, unknown>): HumanPlaytestStudy {
    const artifact = decodePayload<HumanPlaytestStudy>(row, "studyId", "version", PLAYTESTS_HUMAN_STUDY_SCHEMA);
    if (
        !Array.isArray(artifact.allowedBuilds) ||
        artifact.allowedBuilds.length === 0 ||
        (artifact.instrument === "PXI" ? typeof artifact.pxiItemConstructMappingHash !== "string" : artifact.pxiItemConstructMappingHash !== null)
    ) {
        throw new TypeError("Human-study build or instrument-mapping provenance is invalid.");
    }
    assertIndexMatches(row, "workspace_id", artifact.workspaceId);
    assertIndexMatches(row, "study_id", artifact.studyId);
    assertIndexMatches(row, "version", artifact.version);
    assertIndexMatches(row, "instrument", artifact.instrument);
    return artifact;
}

export function decodeHumanSummary(row: Record<string, unknown>): PlaytestHumanAggregateRecord {
    const artifact = decodePayload<PlaytestHumanAggregateRecord>(row, "studyId", "revision");
    assertIndexMatches(row, "workspace_id", artifact.workspaceId);
    assertIndexMatches(row, "study_id", artifact.studyId);
    assertIndexMatches(row, "revision", artifact.revision);
    return artifact;
}

/*
 * One-time promotion of rows stored under a retired schema.
 * Each function maps one stored row onto the current Core contract and
 * returns its encoded row, or null when the row cannot satisfy it; the
 * repository then keeps the stored history and fails closed. Serving decoders
 * never translate stored history.
 */

const RETIRED_BATCH_KEYS = [
    "cohortIds",
    "scenarioIds",
    "repository",
    "gameBuild",
    "configHash",
    "rubricHash",
    "actionSchemaHash",
    "observationSchemaHash",
    "eventSchemaHash",
    "protocolVersion",
    "coverageManifest",
    "reviewSelection",
    "reviewPackets",
    "reviewReceipts"
] as const;
const RETIRED_PROVENANCE_KEYS = ["evaluatorHash", "rubricHash"] as const;
const RETIRED_EPISODE_KEYS = ["branchLineage", "scenarioFamily", "policyCohort", "outcomeMetrics", "metrics"] as const;
const RETIRED_EPISODE_IDENTITY_KEYS = [
    "scenarioId",
    "configHash",
    "seed",
    "rngInitialStateHash",
    "rngAlgorithm",
    "rngVersion",
    "protocolVersion"
] as const;

function withoutKeys(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
    if (!isRecord(value)) return null;
    const copy: Record<string, unknown> = { ...value };
    for (const key of keys) delete copy[key];
    return copy;
}

function storedPayload(row: Record<string, unknown>): Record<string, unknown> | null {
    if (typeof row.payload_json !== "string") return null;
    try {
        const parsed: unknown = JSON.parse(row.payload_json);
        return isRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

function encodedOrNull<T>(encode: () => T): T | null {
    try {
        return encode();
    } catch {
        return null;
    }
}

const PER_TARGET_MANIFEST_SCHEMA = "autodev-playtest-visual-assignment-manifest-v1";
const PER_TARGET_MANIFEST_KEYS = [
    "schema",
    "mode",
    "batchId",
    "workspaceId",
    "targetId",
    "targetApprovalId",
    "targetRevision",
    "targetOrigin",
    "policyId",
    "policyVersion",
    "cohortId",
    "areasOfFocus",
    "limits",
    "createdAt",
    "assignments",
    "contentHash"
] as const;
const PER_TARGET_LIMIT_KEYS = [
    "episodeCount",
    "maxStepsPerEpisode",
    "wallTimeMs",
    "smartRequestsPerEpisode",
    "smartTokensPerEpisode",
    "screenshotCountPerEpisode",
    "artifactBytesPerEpisode"
] as const;

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function contentHashOf(manifest: Record<string, unknown>): string {
    return createHash("sha256")
        .update(playtestAssignmentManifestHashInput(manifest as unknown as PlaytestAssignmentManifest))
        .digest("hex");
}

const DECISION_POLICY_MANIFEST_SCHEMA = "autodev-playtest-visual-assignment-manifest-v2";
const DECISION_POLICY_MANIFEST_KEYS = [
    "schema",
    "mode",
    "batchId",
    "workspaceId",
    "launchSource",
    "grant",
    "persona",
    "policyId",
    "policyVersion",
    "areasOfFocus",
    "limits",
    "decisionBudget",
    "createdAt",
    "assignments",
    "contentHash"
] as const;

/**
Map a manifest frozen under a per-target approval onto the launch it was. The
run opened a running URL, so its source is that URL's recorded origin. No
workspace grant or persona existed, and no tool-call, model-cost or
launch-attempt budget applied, so each of those is null.
*/
function perTargetManifestDraft(value: Record<string, unknown>): Record<string, unknown> | null {
    const { limits } = value;
    if (!isRecord(limits) || !hasExactKeys(limits, PER_TARGET_LIMIT_KEYS) || value.cohortId !== null) return null;
    return {
        mode: value.mode,
        batchId: value.batchId,
        workspaceId: value.workspaceId,
        launchSource: { kind: "url", origin: value.targetOrigin },
        grant: null,
        persona: null,
        areasOfFocus: value.areasOfFocus,
        limits: {
            episodeCount: limits.episodeCount,
            wallTimeMs: limits.wallTimeMs,
            inputsPerEpisode: limits.maxStepsPerEpisode,
            toolCallsPerEpisode: null,
            modelCostUsdCentsPerEpisode: null,
            artifactBytesPerEpisode: limits.artifactBytesPerEpisode,
            launchAttemptsPerEpisode: null
        },
        createdAt: value.createdAt,
        assignments: value.assignments
    };
}

/**
Map a frozen manifest onto the current one. A run frozen under a Runtime
decision policy had no dispatched player, so `player` is null; the policy
it named and its decision budget have no current field and are dropped. A
manifest that fails its own hash, or carries a field this mapping does not
know, has no faithful current form and is refused.
*/
function promotedManifest(value: unknown): PlaytestAssignmentManifest | null {
    if (!isRecord(value) || contentHashOf(value) !== value.contentHash) return null;
    let draft: Record<string, unknown> | null = null;
    if (value.schema === PER_TARGET_MANIFEST_SCHEMA && hasExactKeys(value, PER_TARGET_MANIFEST_KEYS)) {
        draft = perTargetManifestDraft(value);
    } else if (value.schema === DECISION_POLICY_MANIFEST_SCHEMA && hasExactKeys(value, DECISION_POLICY_MANIFEST_KEYS)) {
        draft = value;
    }
    if (draft === null) return null;
    const manifest = {
        schema: PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
        mode: draft.mode,
        batchId: draft.batchId,
        workspaceId: draft.workspaceId,
        launchSource: draft.launchSource,
        grant: draft.grant,
        persona: draft.persona,
        player: null,
        areasOfFocus: draft.areasOfFocus,
        limits: draft.limits,
        createdAt: draft.createdAt,
        assignments: draft.assignments
    };
    return { ...manifest, contentHash: contentHashOf(manifest) } as unknown as PlaytestAssignmentManifest;
}

export function promoteStoredBatch(row: Record<string, unknown>): PlaytestIndexedBatchRow | null {
    const payload = storedPayload(row);
    if (payload === null) return null;
    const batch = withoutKeys(payload, [...RETIRED_BATCH_KEYS, "policyIds"]);
    const provenance = withoutKeys(payload.provenance, RETIRED_PROVENANCE_KEYS);
    const inventory = isRecord(payload.assignmentInventory) ? payload.assignmentInventory : null;
    const manifest = promotedManifest(inventory?.manifest);
    if (batch === null || provenance === null || manifest === null) return null;
    if (payload.cohortIds !== undefined && (!Array.isArray(payload.cohortIds) || payload.cohortIds.length > 0)) return null;
    return encodedOrNull(() =>
        encodeBatch({
            ...batch,
            schema: PLAYTESTS_BATCH_SCHEMA,
            provenance,
            assignmentInventory: { ...inventory, manifest }
        } as unknown as PlaytestBatch)
    );
}

/**
The pre-grant episode facts (v5-v9): a URL target with no grant, persona or
launch receipt.
*/
function perTargetEpisodeFacts(payload: Record<string, unknown>): Record<string, unknown> | null {
    const executionProvenance = withoutKeys(payload.executionProvenance, ["derivedFrom"]);
    const recordedSource = executionProvenance?.source;
    const source = withoutKeys(recordedSource, ["targetId", "targetOrigin"]);
    if (executionProvenance === null || source === null || !isRecord(recordedSource)) return null;
    const { targetOrigin } = recordedSource;
    if (!isPlaytestLaunchOrigin(targetOrigin)) return null;
    return {
        executionProvenance: { ...executionProvenance, source },
        launchSource: { kind: "url", origin: targetOrigin },
        grant: null,
        persona: null,
        launchReceipt: null
    };
}

/**
Map a v1 player debrief onto the current one. A debrief a decision policy
wrote names that policy, which is no current player, so its source names no
player. "Not applicable" meant the policy wrote no report, which is the
historical absence of one; an invalid model response is a report the player
did not author.
*/
function promotedPlayerDebrief(value: unknown): unknown {
    if (value === undefined) {
        // v5-v7 rows predate the player-authored debrief; record that
        // historical absence rather than inventing a report.
        return { schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA, status: "absent", reason: "legacy-no-report" };
    }
    if (!isRecord(value)) return value;
    const report: Record<string, unknown> = { ...value, schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA };
    if (report.status === "not-applicable") return { schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA, status: "absent", reason: "legacy-no-report" };
    if (report.status === "unavailable" && report.reason === "model-response-invalid") report.reason = "player-report-not-authored";
    if (isRecord(report.source)) {
        const { authorRole, modelId, modelVersion } = report.source;
        report.source = { authorRole, player: null, modelId, modelVersion };
    }
    if (isRecord(report.focusInterpretation)) {
        report.focusInterpretation = {
            ...report.focusInterpretation,
            schema: PLAYTEST_PLAYER_FOCUS_INTERPRETATION_SCHEMA,
            assessmentSource: "player-self-report"
        };
    }
    return report;
}

/**
Schemas whose rows already carry the player, the tool timeline and the
launch logs; v12 rows also carry the page signals and tool counts.
*/
const PLAYTEST_EPISODE_V11_SCHEMA = "autodev-playtest-episode-v11";
const PLAYTEST_EPISODE_V12_SCHEMA = "autodev-playtest-episode-v12";

export function promoteStoredEpisode(row: Record<string, unknown>): PlaytestIndexedEpisodeRow | null {
    const payload = storedPayload(row);
    if (payload === null) return null;
    // No episode before v12 recorded the page's signals or its tool counts:
    // they are unrecorded, never a clean page or an episode without input. No
    // episode before v13 was a reproduction.
    const unrecordedObservations = { pageSignals: null, toolCounts: null, reproduction: null };
    if (payload.schema === PLAYTEST_EPISODE_V12_SCHEMA || payload.schema === PLAYTEST_EPISODE_V11_SCHEMA) {
        const recorded = payload.schema === PLAYTEST_EPISODE_V12_SCHEMA ? { reproduction: null } : unrecordedObservations;
        return encodedOrNull(() => encodeEpisode({ ...payload, ...recorded, schema: PLAYTESTS_EPISODE_SCHEMA } as unknown as PlaytestEpisode));
    }
    const episode = withoutKeys(payload, [...RETIRED_EPISODE_KEYS, "strategy", "policyInferenceMs", "stuckPolicy"]);
    const identity = withoutKeys(payload.identity, [...RETIRED_EPISODE_IDENTITY_KEYS, "policyId", "policyVersion"]);
    if (episode === null || identity === null) return null;
    const facts = payload.launchSource === undefined ? perTargetEpisodeFacts(payload) : {};
    if (facts === null) return null;
    return encodedOrNull(() =>
        encodeEpisode({
            ...episode,
            ...facts,
            schema: PLAYTESTS_EPISODE_SCHEMA,
            // No episode before this schema had a dispatched player, a tool
            // timeline or stored launch logs.
            identity: { ...identity, player: null },
            toolTimeline: null,
            launchLogs: [],
            ...unrecordedObservations,
            playerDebrief: promotedPlayerDebrief(payload.playerDebrief)
        } as unknown as PlaytestEpisode)
    );
}

export function promoteStoredHumanStudy(row: Record<string, unknown>): PlaytestIndexedHumanStudyRow | null {
    const study = withoutKeys(storedPayload(row), ["benchmarkId"]);
    if (study?.schema !== PLAYTESTS_HUMAN_STUDY_SCHEMA) return null;
    return encodedOrNull(() => encodeHumanStudy(study as unknown as HumanPlaytestStudy));
}

/**
A review of one episode as a review of a one-episode packet: the episode it
named is its packet's only episode, so it holds every piece of evidence the
review cites; it has no sibling to make a cross-session claim about, and its
packet carried no measures.
*/
export function promoteStoredDiscoveryReview(row: Record<string, unknown>): PlaytestIndexedReviewRow | null {
    const payload = storedPayload(row);
    if (payload === null || typeof payload.batchId !== "string" || typeof payload.episodeId !== "string") return null;
    const review = withoutKeys(payload, ["batchId", "episodeId"]);
    if (review === null) return null;
    const { episodeId } = payload;
    const citedInEpisode = (entries: unknown): unknown =>
        Array.isArray(entries)
            ? entries.map((entry: unknown) =>
                  isRecord(entry) && Array.isArray(entry.evidenceRefs)
                      ? {
                            ...entry,
                            evidenceRefs: entry.evidenceRefs.map((reference: unknown) =>
                                isRecord(reference) ? { ...reference, episodeId } : reference
                            )
                        }
                      : entry
              )
            : entries;
    return encodedOrNull(() =>
        encodeDiscoveryReview(String(payload.workspaceId), {
            ...review,
            schema: PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
            episodes: [{ batchId: payload.batchId, episodeId }],
            observations: citedInEpisode(review.observations),
            interpretations: citedInEpisode(review.interpretations),
            alternativeExplanations: citedInEpisode(review.alternativeExplanations),
            crossSessionContext: [],
            experiments: citedInEpisode(review.experiments),
            measures: null
        } as unknown as PlaytestDiscoverySessionReview)
    );
}

export function promoteStoredHumanSummary(row: Record<string, unknown>): PlaytestIndexedHumanSummaryRow | null {
    const summary = withoutKeys(storedPayload(row), ["benchmarkId"]);
    if (summary === null) return null;
    return encodedOrNull(() => encodeHumanSummary(summary as unknown as PlaytestHumanAggregateRecord));
}

/**
SHA-256 of a benchmark's frozen content, which its `contentHash` must equal.
*/
function benchmarkContentHash(benchmark: PlaytestBenchmark): string {
    return createHash("sha256").update(playtestBenchmarkContentHashInput(benchmark)).digest("hex");
}

export function encodeBenchmark(benchmark: PlaytestBenchmark): Record<string, unknown> {
    assertPlaytestBenchmark(benchmark);
    if (benchmarkContentHash(benchmark) !== benchmark.contentHash) throw new TypeError("Playtest benchmark content hash does not match its content.");
    return {
        workspace_id: requiredReference(benchmark.workspaceId, "workspaceId"),
        benchmark_id: requiredReference(benchmark.benchmarkId, "benchmarkId"),
        version: benchmark.version,
        content_hash: benchmark.contentHash,
        reference_build: benchmark.referenceBuild,
        created_at: toClickHouseDateTime(benchmark.createdAt),
        payload_json: payloadJson(benchmark)
    };
}

export function decodeBenchmark(row: Record<string, unknown>): PlaytestBenchmark {
    const benchmark = decodePayload<PlaytestBenchmark>(row, "benchmarkId", "version", PLAYTESTS_BENCHMARK_SCHEMA);
    try {
        assertPlaytestBenchmark(benchmark);
    } catch (error) {
        throw new PlaytestSourceUnavailableError("ClickHouse returned an invalid benchmark", error);
    }
    if (benchmarkContentHash(benchmark) !== benchmark.contentHash) {
        throw new PlaytestSourceUnavailableError("ClickHouse benchmark content disagrees with its content hash");
    }
    assertIndexMatches(row, "workspace_id", benchmark.workspaceId);
    assertIndexMatches(row, "benchmark_id", benchmark.benchmarkId);
    assertIndexMatches(row, "version", benchmark.version);
    assertIndexMatches(row, "content_hash", benchmark.contentHash);
    return benchmark;
}

export function encodeExperiment(experiment: PlaytestExperiment): Record<string, unknown> {
    if (experiment.schema !== PLAYTESTS_EXPERIMENT_SCHEMA) throw new TypeError("Playtest experiment has an unknown schema.");
    return {
        workspace_id: requiredReference(experiment.workspaceId, "workspaceId"),
        experiment_id: requiredReference(experiment.experimentId, "experimentId"),
        version: 1,
        benchmark_id: requiredReference(experiment.benchmark.benchmarkId, "benchmarkId"),
        benchmark_version: experiment.benchmark.version,
        candidate_build: requiredReference(experiment.candidateBuild, "candidateBuild"),
        created_at: toClickHouseDateTime(experiment.registeredAt),
        payload_json: payloadJson(experiment)
    };
}

export function decodeExperiment(row: Record<string, unknown>): PlaytestExperiment {
    const experiment = decodePayload<PlaytestExperiment>(row, "experimentId", null, PLAYTESTS_EXPERIMENT_SCHEMA);
    assertIndexMatches(row, "workspace_id", experiment.workspaceId);
    assertIndexMatches(row, "experiment_id", experiment.experimentId);
    assertIndexMatches(row, "benchmark_id", experiment.benchmark.benchmarkId);
    assertIndexMatches(row, "benchmark_version", experiment.benchmark.version);
    assertIndexMatches(row, "candidate_build", experiment.candidateBuild);
    return experiment;
}

export function encodeComparison(comparison: PlaytestComparison): Record<string, unknown> {
    if (comparison.schema !== PLAYTESTS_COMPARISON_SCHEMA) throw new TypeError("Playtest comparison has an unknown schema.");
    if (!Number.isSafeInteger(comparison.revision) || comparison.revision < 1) throw new TypeError("Playtest comparison revision must be positive.");
    return {
        workspace_id: requiredReference(comparison.workspaceId, "workspaceId"),
        comparison_id: requiredReference(comparison.comparisonId, "comparisonId"),
        version: comparison.revision,
        experiment_id: requiredReference(comparison.experimentId, "experimentId"),
        mode: comparison.mode,
        decision: comparison.decision,
        disposition: comparison.disposition?.disposition ?? null,
        created_at: toClickHouseDateTime(comparison.computedAt),
        payload_json: payloadJson(comparison)
    };
}

export function decodeComparison(row: Record<string, unknown>): PlaytestComparison {
    const comparison = decodePayload<PlaytestComparison>(row, "comparisonId", "revision", PLAYTESTS_COMPARISON_SCHEMA);
    assertIndexMatches(row, "workspace_id", comparison.workspaceId);
    assertIndexMatches(row, "comparison_id", comparison.comparisonId);
    assertIndexMatches(row, "version", comparison.revision);
    assertIndexMatches(row, "experiment_id", comparison.experimentId);
    assertIndexMatches(row, "mode", comparison.mode);
    assertIndexMatches(row, "decision", comparison.decision);
    if ((row.disposition ?? null) !== (comparison.disposition?.disposition ?? null)) {
        throw new PlaytestSourceUnavailableError("ClickHouse index column disposition disagrees with its canonical payload");
    }
    return comparison;
}
