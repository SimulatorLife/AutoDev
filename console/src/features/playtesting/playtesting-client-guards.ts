/**
Zod-free client payload guards for Playtesting browser islands so Console routes
never bundle Zod while still failing closed on incompatible responses.
*/
import {
    CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
    type ControlApiPlaytestingAnalysesResponse,
    type ControlApiPlaytestingAnalysisDispatchResponse,
    type ControlApiPlaytestingAnalystRun,
    type ControlApiPlaytestingRunRecord,
    type ControlApiPlaytestingRunRequestLookupOperationOutput,
    type ControlApiPlaytestingRunStartedOperationOutput,
    isControlApiPlaytestingRunState,
    isRecord,
    type PlaytestBatchCancellationReason,
    type PlaytestComparison,
    type PlaytestJsonValue,
    PLAYTESTS_BATCH_CANCELLATION_REASONS,
    PLAYTESTS_COMPARISON_SCHEMA,
    type PlaytestSessionReference,
    REVIEW_EVIDENCE_STATUS_VALUES
} from "@simulatorlife/autodev-core";

const ASSIGNMENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const EPISODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const BATCH_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

function isSessionReferenceList(
    value: unknown,
    expectedCount: number,
    assignmentIds?: readonly string[]
): value is readonly PlaytestSessionReference[] {
    if (!Array.isArray(value) || value.length !== expectedCount) return false;
    const expectedAssignments = assignmentIds === undefined ? null : new Set(assignmentIds);
    if (assignmentIds !== undefined && expectedAssignments?.size !== assignmentIds.length) {
        return false;
    }
    const seenAssignments = new Set<string>();
    const seenEpisodes = new Set<string>();
    for (const entry of value) {
        if (
            !isRecord(entry) ||
            typeof entry.assignmentId !== "string" ||
            !ASSIGNMENT_ID_PATTERN.test(entry.assignmentId) ||
            typeof entry.episodeId !== "string" ||
            !EPISODE_ID_PATTERN.test(entry.episodeId) ||
            seenAssignments.has(entry.assignmentId) ||
            seenEpisodes.has(entry.episodeId) ||
            (expectedAssignments !== null && !expectedAssignments.has(entry.assignmentId))
        ) {
            return false;
        }
        seenAssignments.add(entry.assignmentId);
        seenEpisodes.add(entry.episodeId);
    }
    return expectedAssignments === null || seenAssignments.size === expectedAssignments.size;
}

export function isPlaytestingRunRequestLookup(value: unknown, requestId: string): value is ControlApiPlaytestingRunRequestLookupOperationOutput {
    if (
        !isRecord(value) ||
        value.requestId !== requestId ||
        !["not-found", "expired", "pending", "accepted"].includes(String(value.state)) ||
        !Array.isArray(value.assignmentIds) ||
        value.assignmentIds.some((id) => typeof id !== "string" || !ASSIGNMENT_ID_PATTERN.test(id))
    ) {
        return false;
    }
    const sessions = value.sessions;
    if (value.state === "not-found" || value.state === "expired") {
        return (
            isSessionReferenceList(sessions, 0) &&
            value.batchId === null &&
            value.assignmentCount === null &&
            value.assignmentIds.length === 0 &&
            value.createdAt === null &&
            value.status === null
        );
    }
    if (
        typeof value.batchId !== "string" ||
        !BATCH_ID_PATTERN.test(value.batchId) ||
        !Number.isSafeInteger(value.assignmentCount) ||
        typeof value.assignmentCount !== "number" ||
        value.assignmentCount < 1 ||
        typeof value.createdAt !== "string" ||
        !Number.isFinite(Date.parse(value.createdAt))
    ) {
        return false;
    }
    if (value.state === "pending") {
        return value.assignmentIds.length === 0 && isSessionReferenceList(sessions, 0) && value.status === null;
    }
    return (
        value.assignmentIds.length === value.assignmentCount &&
        new Set(value.assignmentIds).size === value.assignmentIds.length &&
        isSessionReferenceList(sessions, value.assignmentCount, value.assignmentIds as string[]) &&
        isControlApiPlaytestingRunState(value.status)
    );
}

export function isPlaytestingRunStarted(value: unknown): value is ControlApiPlaytestingRunStartedOperationOutput {
    if (
        !isRecord(value) ||
        typeof value.batchId !== "string" ||
        !BATCH_ID_PATTERN.test(value.batchId) ||
        typeof value.assignmentCount !== "number" ||
        !Number.isSafeInteger(value.assignmentCount) ||
        value.assignmentCount < 1 ||
        !Array.isArray(value.assignmentIds) ||
        value.assignmentIds.length !== value.assignmentCount ||
        new Set(value.assignmentIds).size !== value.assignmentIds.length ||
        value.assignmentIds.some((id) => typeof id !== "string" || !ASSIGNMENT_ID_PATTERN.test(id)) ||
        typeof value.createdAt !== "string" ||
        !Number.isFinite(Date.parse(value.createdAt)) ||
        !isControlApiPlaytestingRunState(value.status)
    ) {
        return false;
    }
    return isSessionReferenceList(value.sessions, value.assignmentCount, value.assignmentIds as string[]);
}

/**
The decision operation returns the comparison itself. The new revision must
belong to the requested workspace and comparison, and record the exact
owner disposition before the client presents a successful mutation.
*/
export function isPlaytestingComparisonDecision(
    value: unknown,
    expected: {
        readonly workspaceId: string;
        readonly comparisonId: string;
        readonly expectedVersion: number;
        readonly disposition: "hold" | "promote";
    }
): value is PlaytestComparison {
    return (
        isRecord(value) &&
        value.schema === PLAYTESTS_COMPARISON_SCHEMA &&
        isRecord(value.provenance) &&
        value.provenance.workspaceId === expected.workspaceId &&
        value.comparisonId === expected.comparisonId &&
        value.version === expected.expectedVersion + 1 &&
        value.ownerDisposition === expected.disposition &&
        isNonEmptyString(value.ownerDecisionBy) &&
        isNonEmptyString(value.ownerDecisionReason) &&
        isNonEmptyString(value.ownerDecisionAt)
    );
}

const MAX_JSON_VALUE_DEPTH = 64;
const ANALYST_RUN_STATUSES = ["running", "completed", "partial", "failed"] as const;

export function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeInt(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPlaytestJsonValue(value: unknown, depth = 0, ancestors = new WeakSet<object>()): value is PlaytestJsonValue {
    if (depth > MAX_JSON_VALUE_DEPTH) return false;
    if (value === null || typeof value === "boolean" || typeof value === "string") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value !== "object" || ancestors.has(value)) return false;
    ancestors.add(value);
    const items = Array.isArray(value) ? value : Object.values(value);
    const valid = items.every((item) => isPlaytestJsonValue(item, depth + 1, ancestors));
    ancestors.delete(value);
    return valid;
}

export function isPlaytestRunRecord(value: unknown): value is ControlApiPlaytestingRunRecord {
    if (
        !isRecord(value) ||
        !isNonEmptyString(value.batchId) ||
        !isControlApiPlaytestingRunState(value.status) ||
        (value.cancellationReason !== null &&
            (typeof value.cancellationReason !== "string" ||
                !(PLAYTESTS_BATCH_CANCELLATION_REASONS as readonly string[]).includes(value.cancellationReason as PlaytestBatchCancellationReason)))
    ) {
        return false;
    }
    if (value.result !== null && !isPlaytestJsonValue(value.result)) return false;
    if (
        value.error !== null &&
        (!isRecord(value.error) ||
            !isNonEmptyString(value.error.code) ||
            !isNonEmptyString(value.error.category) ||
            typeof value.error.retryable !== "boolean" ||
            !isNonEmptyString(value.error.message))
    ) {
        return false;
    }
    return true;
}

function isAnalysisPacketReference(value: unknown): boolean {
    return isRecord(value) && isNonEmptyString(value.episodeId) && isNonEmptyString(value.batchId) && isNonEmptyString(value.packetId);
}

function isAnalysisReceipt(value: unknown): boolean {
    return (
        isRecord(value) &&
        isNonEmptyString(value.episodeId) &&
        (value.batchId === null || isNonEmptyString(value.batchId)) &&
        isNonEmptyString(value.reason) &&
        isNonEmptyString(value.detail)
    );
}

function isAnalysisBudgetEntry(value: unknown): boolean {
    return (
        isRecord(value) &&
        isNonEmptyString(value.batchId) &&
        isNonNegativeInt(value.reviewCap) &&
        isNonNegativeInt(value.actualCritiques) &&
        isNonNegativeInt(value.reserved) &&
        isNonNegativeInt(value.requested) &&
        isNonNegativeInt(value.remaining)
    );
}

function isAnalystReviewSummary(value: unknown): boolean {
    return (
        isRecord(value) &&
        isNonEmptyString(value.episodeId) &&
        isNonEmptyString(value.reviewId) &&
        typeof value.status === "string" &&
        (REVIEW_EVIDENCE_STATUS_VALUES as readonly string[]).includes(value.status)
    );
}

function isPlaytestingAnalystRun(value: unknown): value is ControlApiPlaytestingAnalystRun {
    if (
        !isRecord(value) ||
        !isNonEmptyString(value.analysisId) ||
        !isNonEmptyString(value.workspaceId) ||
        (value.analysisKind !== undefined && !["confirmatory", "discovery"].includes(String(value.analysisKind))) ||
        (value.requireFindings !== undefined && typeof value.requireFindings !== "boolean") ||
        typeof value.status !== "string" ||
        !(ANALYST_RUN_STATUSES as readonly string[]).includes(value.status) ||
        !isNonEmptyString(value.createdAt) ||
        (value.finishedAt !== null && !isNonEmptyString(value.finishedAt)) ||
        !Array.isArray(value.requestedEpisodeIds) ||
        !value.requestedEpisodeIds.every(isNonEmptyString) ||
        !Array.isArray(value.packets) ||
        !value.packets.every(isAnalysisPacketReference) ||
        !Array.isArray(value.receipts) ||
        !value.receipts.every(isAnalysisReceipt) ||
        !Array.isArray(value.budget) ||
        !value.budget.every(isAnalysisBudgetEntry) ||
        !Array.isArray(value.reviews) ||
        !value.reviews.every(isAnalystReviewSummary) ||
        (value.synthesisId !== null && !isNonEmptyString(value.synthesisId)) ||
        (value.error !== null && typeof value.error !== "string")
    ) {
        return false;
    }
    const requested = value.requestedEpisodeIds as readonly string[];
    const accounted = [
        ...(value.packets as readonly { readonly episodeId: string }[]).map((packet) => packet.episodeId),
        ...(value.receipts as readonly { readonly episodeId: string }[]).map((receipt) => receipt.episodeId)
    ];
    return (
        accounted.length === requested.length &&
        new Set(accounted).size === requested.length &&
        accounted.every((episodeId) => requested.includes(episodeId))
    );
}

export function isPlaytestingAnalysisDispatchResponse(
    value: unknown,
    workspaceId: string,
    requestedCount: number
): value is ControlApiPlaytestingAnalysisDispatchResponse {
    if (
        !isRecord(value) ||
        value.schema !== CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID ||
        value.operation !== "dispatch" ||
        value.workspaceId !== workspaceId ||
        value.requested !== requestedCount ||
        !isNonNegativeInt(value.requested) ||
        !Array.isArray(value.packets) ||
        !value.packets.every(isAnalysisPacketReference) ||
        !Array.isArray(value.receipts) ||
        !value.receipts.every(isAnalysisReceipt) ||
        !Array.isArray(value.budget) ||
        !value.budget.every(isAnalysisBudgetEntry)
    ) {
        return false;
    }
    if (value.analysis !== null && !isPlaytestingAnalystRun(value.analysis)) return false;
    const accounted = [
        ...(value.packets as readonly { readonly episodeId: string }[]).map((packet) => packet.episodeId),
        ...(value.receipts as readonly { readonly episodeId: string }[]).map((receipt) => receipt.episodeId)
    ];
    if (accounted.length !== requestedCount || new Set(accounted).size !== requestedCount || (value.packets.length > 0 && value.analysis === null)) {
        return false;
    }
    if (value.analysis === null) return true;
    const analysis = value.analysis as ControlApiPlaytestingAnalystRun;
    return (
        analysis.workspaceId === workspaceId &&
        analysis.requestedEpisodeIds.length === requestedCount &&
        analysis.requestedEpisodeIds.every((id) => accounted.includes(id))
    );
}

export function isPlaytestingAnalysesResponse(value: unknown, workspaceId: string): value is ControlApiPlaytestingAnalysesResponse {
    return (
        isRecord(value) &&
        value.schema === CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID &&
        value.workspaceId === workspaceId &&
        Array.isArray(value.runs) &&
        value.runs.every((run) => isPlaytestingAnalystRun(run) && run.workspaceId === workspaceId) &&
        Array.isArray(value.syntheses) &&
        value.syntheses.every(isRecord)
    );
}
