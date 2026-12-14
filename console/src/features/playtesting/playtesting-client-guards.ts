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
    isControlApiPlaytestingRunState,
    isRecord,
    type PlaytestBatchCancellationReason,
    type PlaytestJsonValue,
    PLAYTESTS_BATCH_CANCELLATION_REASONS,
    REVIEW_EVIDENCE_STATUS_VALUES
} from "@simulatorlife/autodev-core";

const MAX_JSON_VALUE_DEPTH = 64;
const ANALYST_RUN_STATUSES = ["running", "completed", "partial", "failed"] as const;

export function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

export function isNonNegativeInt(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isPlaytestJsonValue(value: unknown, depth = 0, ancestors = new WeakSet<object>()): value is PlaytestJsonValue {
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
