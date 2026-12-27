/**
Zod-free guards for the Playtesting Control API wire contract.

The Console browser bundle cannot load a schema library, so the payloads the
Runtime publishes are checked here in plain TypeScript. The cross-field
predicates the Core schemas refine on are the ones these guards use, so a
payload the Runtime may publish and a payload the Console accepts cannot
drift apart.
*/
import { PLAYTESTS_BATCH_CANCELLATION_REASONS } from "../playtesting/artifacts.ts";
import { isPlaytestJsonValue } from "../playtesting/json-value-guard.ts";
import { isRecord } from "../shared/object-guards.ts";
import type {
    ControlApiPlaytestingActiveRunEntry,
    ControlApiPlaytestingAnalysesResponse,
    ControlApiPlaytestingAnalysisDispatchResponse,
    ControlApiPlaytestingAnalystRun,
    ControlApiPlaytestingRunRecord,
    ControlApiPlaytestingRunRequestLookupOperationOutput,
    ControlApiPlaytestingRunStartedOperationOutput
} from "./playtesting.ts";
import {
    CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_ANALYST_RUN_STATUSES,
    isControlApiPlaytestingRunState,
    PLAYTEST_ASSIGNMENT_ID_PATTERN,
    PLAYTEST_EPISODE_ID_PATTERN,
    PLAYTEST_REQUEST_ID_PATTERN,
    PLAYTEST_RUN_ID_PATTERN,
    PLAYTEST_WORKSPACE_ID_PATTERN,
    REVIEW_EVIDENCE_STATUS_VALUES
} from "./playtesting-constants.ts";

function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function isIsoTimestamp(value: unknown): value is string {
    return isNonEmptyString(value) && Number.isFinite(Date.parse(value));
}

function isPositiveInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
Whether the session references cover their assignment count one-to-one, with
distinct, well-formed identifiers.
*/
export function hasValidPlaytestSessionReferences(sessions: readonly unknown[], expectedCount: number, assignmentIds?: readonly string[]): boolean {
    if (sessions.length !== expectedCount) return false;
    const expectedAssignments = assignmentIds === undefined ? null : new Set(assignmentIds);
    if (assignmentIds !== undefined && expectedAssignments?.size !== assignmentIds.length) return false;
    const seenAssignments = new Set<string>();
    const seenEpisodes = new Set<string>();
    for (const entry of sessions) {
        if (
            !isRecord(entry) ||
            typeof entry.assignmentId !== "string" ||
            !PLAYTEST_ASSIGNMENT_ID_PATTERN.test(entry.assignmentId) ||
            typeof entry.episodeId !== "string" ||
            !PLAYTEST_EPISODE_ID_PATTERN.test(entry.episodeId) ||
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

/**
Whether one started run names every assignment it counted, and covers them
with one session each.
*/
export function isRunStartedConsistent(data: {
    readonly assignmentCount: number;
    readonly assignmentIds: readonly string[];
    readonly sessions: readonly unknown[];
}): boolean {
    return (
        data.assignmentIds.length === data.assignmentCount &&
        hasValidPlaytestSessionReferences(data.sessions, data.assignmentCount, data.assignmentIds)
    );
}

/**
Whether one request lookup agrees with the state it publishes.
*/
export function isRunRequestLookupConsistent(data: {
    readonly state: string;
    readonly batchId: string | null;
    readonly assignmentCount: number | null;
    readonly assignmentIds: readonly string[];
    readonly sessions: readonly unknown[];
    readonly createdAt: string | null;
    readonly status: string | null;
}): boolean {
    if (data.state === "not-found" || data.state === "expired") {
        return (
            data.batchId === null &&
            data.assignmentCount === null &&
            data.assignmentIds.length === 0 &&
            hasValidPlaytestSessionReferences(data.sessions, 0) &&
            data.createdAt === null &&
            data.status === null
        );
    }
    return (
        data.batchId !== null &&
        data.assignmentCount !== null &&
        data.createdAt !== null &&
        (data.state === "pending"
            ? data.assignmentIds.length === 0 && hasValidPlaytestSessionReferences(data.sessions, 0) && data.status === null
            : data.assignmentIds.length === data.assignmentCount &&
              hasValidPlaytestSessionReferences(data.sessions, data.assignmentCount, data.assignmentIds) &&
              data.status !== null)
    );
}

/**
Whether one active run lists one session per assignment and owns the status
record it publishes.
*/
export function isActiveRunEntryConsistent(run: {
    readonly batchId: string;
    readonly assignmentCount: number;
    readonly sessions: readonly unknown[];
    readonly status: { readonly batchId: string };
}): boolean {
    return hasValidPlaytestSessionReferences(run.sessions, run.assignmentCount) && run.status.batchId === run.batchId;
}

/**
Whether one analyst run accounts for every requested session exactly once.
*/
export function isAnalystRunConsistent(run: {
    readonly requestedEpisodeIds: readonly string[];
    readonly packets: readonly { readonly episodeId: string }[];
    readonly receipts: readonly { readonly episodeId: string }[];
}): boolean {
    const accounted = [...run.packets.map((packet) => packet.episodeId), ...run.receipts.map((receipt) => receipt.episodeId)];
    return (
        run.packets.length + run.receipts.length === run.requestedEpisodeIds.length &&
        new Set(accounted).size === run.requestedEpisodeIds.length &&
        accounted.every((episodeId) => run.requestedEpisodeIds.includes(episodeId))
    );
}

/**
Whether one dispatch accounts for every requested session and binds its
analysis record to the workspace it answers.
*/
export function isAnalysisDispatchConsistent(data: {
    readonly workspaceId: string;
    readonly requested: number;
    readonly packets: readonly { readonly episodeId: string }[];
    readonly receipts: readonly { readonly episodeId: string }[];
    readonly analysis: { readonly workspaceId: string; readonly requestedEpisodeIds: readonly string[] } | null;
}): boolean {
    const accounted = [...data.packets.map((packet) => packet.episodeId), ...data.receipts.map((receipt) => receipt.episodeId)];
    if (accounted.length !== data.requested || new Set(accounted).size !== data.requested || (data.packets.length > 0 && data.analysis === null)) {
        return false;
    }
    if (data.analysis === null) return true;
    return (
        data.analysis.workspaceId === data.workspaceId &&
        data.analysis.requestedEpisodeIds.length === data.requested &&
        data.analysis.requestedEpisodeIds.every((episodeId) => accounted.includes(episodeId))
    );
}

/**
Whether every analyst run a workspace list names belongs to that workspace.
*/
export function isAnalysesResponseConsistent(data: {
    readonly workspaceId: string;
    readonly runs: readonly { readonly workspaceId: string }[];
}): boolean {
    return data.runs.every((run) => run.workspaceId === data.workspaceId);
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
        isNonNegativeInteger(value.reviewCap) &&
        isNonNegativeInteger(value.actualCritiques) &&
        isNonNegativeInteger(value.reserved) &&
        isNonNegativeInteger(value.requested) &&
        isNonNegativeInteger(value.remaining)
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

function isAnalystRun(value: unknown): value is ControlApiPlaytestingAnalystRun {
    if (
        !isRecord(value) ||
        !isNonEmptyString(value.analysisId) ||
        !isNonEmptyString(value.workspaceId) ||
        value.analysisKind !== "discovery" ||
        typeof value.status !== "string" ||
        !(CONTROL_API_PLAYTESTING_ANALYST_RUN_STATUSES as readonly string[]).includes(value.status) ||
        !isNonEmptyString(value.createdAt) ||
        (value.finishedAt !== null && !isNonEmptyString(value.finishedAt)) ||
        !Array.isArray(value.requestedEpisodeIds) ||
        value.requestedEpisodeIds.some((episodeId) => !isNonEmptyString(episodeId)) ||
        !Array.isArray(value.packets) ||
        value.packets.some((packet) => !isAnalysisPacketReference(packet)) ||
        !Array.isArray(value.receipts) ||
        value.receipts.some((receipt) => !isAnalysisReceipt(receipt)) ||
        !Array.isArray(value.budget) ||
        value.budget.some((entry) => !isAnalysisBudgetEntry(entry)) ||
        !Array.isArray(value.reviews) ||
        value.reviews.some((review) => !isAnalystReviewSummary(review)) ||
        (value.error !== null && typeof value.error !== "string")
    ) {
        return false;
    }
    return isAnalystRunConsistent({
        requestedEpisodeIds: value.requestedEpisodeIds,
        packets: value.packets,
        receipts: value.receipts
    });
}

/**
Whether one published run record is the shape the contract states.
*/
export function isControlApiPlaytestingRunRecord(value: unknown): value is ControlApiPlaytestingRunRecord {
    return !(
        !isRecord(value) ||
        !isNonEmptyString(value.batchId) ||
        !isControlApiPlaytestingRunState(value.status) ||
        (value.cancellationReason !== null &&
            !(PLAYTESTS_BATCH_CANCELLATION_REASONS as readonly string[]).includes(value.cancellationReason as string)) ||
        (value.result !== null && !isPlaytestJsonValue(value.result)) ||
        (value.error !== null &&
            (!isRecord(value.error) ||
                !isNonEmptyString(value.error.code) ||
                !isNonEmptyString(value.error.category) ||
                typeof value.error.retryable !== "boolean" ||
                !isNonEmptyString(value.error.message)))
    );
}

/**
Whether one started-run receipt is the shape the contract states.
*/
export function isControlApiPlaytestingRunStarted(value: unknown): value is ControlApiPlaytestingRunStartedOperationOutput {
    if (
        !isRecord(value) ||
        typeof value.batchId !== "string" ||
        !PLAYTEST_RUN_ID_PATTERN.test(value.batchId) ||
        !isPositiveInteger(value.assignmentCount) ||
        !Array.isArray(value.assignmentIds) ||
        value.assignmentIds.some((id) => typeof id !== "string" || !PLAYTEST_ASSIGNMENT_ID_PATTERN.test(id)) ||
        !Array.isArray(value.sessions) ||
        !isIsoTimestamp(value.createdAt) ||
        !isControlApiPlaytestingRunState(value.status)
    ) {
        return false;
    }
    return isRunStartedConsistent({
        assignmentCount: value.assignmentCount,
        assignmentIds: value.assignmentIds,
        sessions: value.sessions
    });
}

/**
Whether one request-recovery receipt is the shape the contract states.
*/
export function isControlApiPlaytestingRunRequestLookup(value: unknown): value is ControlApiPlaytestingRunRequestLookupOperationOutput {
    if (
        !isRecord(value) ||
        typeof value.requestId !== "string" ||
        !PLAYTEST_REQUEST_ID_PATTERN.test(value.requestId) ||
        typeof value.state !== "string" ||
        !["not-found", "expired", "pending", "accepted"].includes(value.state) ||
        (value.batchId !== null && (typeof value.batchId !== "string" || !PLAYTEST_RUN_ID_PATTERN.test(value.batchId))) ||
        (value.assignmentCount !== null && !isPositiveInteger(value.assignmentCount)) ||
        !Array.isArray(value.assignmentIds) ||
        value.assignmentIds.some((id) => typeof id !== "string" || !PLAYTEST_ASSIGNMENT_ID_PATTERN.test(id)) ||
        !Array.isArray(value.sessions) ||
        (value.createdAt !== null && !isIsoTimestamp(value.createdAt)) ||
        (value.status !== null && !isControlApiPlaytestingRunState(value.status))
    ) {
        return false;
    }
    return isRunRequestLookupConsistent({
        state: value.state,
        batchId: value.batchId,
        assignmentCount: value.assignmentCount,
        assignmentIds: value.assignmentIds,
        sessions: value.sessions,
        createdAt: value.createdAt,
        status: value.status
    });
}

/**
Whether one active-run entry is the shape the contract states.
*/
export function isControlApiPlaytestingActiveRunEntry(value: unknown): value is ControlApiPlaytestingActiveRunEntry {
    if (
        !isRecord(value) ||
        typeof value.batchId !== "string" ||
        !PLAYTEST_RUN_ID_PATTERN.test(value.batchId) ||
        !isPositiveInteger(value.assignmentCount) ||
        !isNonEmptyString(value.createdAt) ||
        !Array.isArray(value.sessions) ||
        !isControlApiPlaytestingRunRecord(value.status)
    ) {
        return false;
    }
    return isActiveRunEntryConsistent({
        batchId: value.batchId,
        assignmentCount: value.assignmentCount,
        sessions: value.sessions,
        status: value.status
    });
}

/**
Whether one analyst dispatch response is the shape the contract states.
*/
export function isControlApiPlaytestingAnalysisDispatchResponse(value: unknown): value is ControlApiPlaytestingAnalysisDispatchResponse {
    if (
        !isRecord(value) ||
        value.schema !== CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID ||
        value.operation !== "dispatch" ||
        typeof value.workspaceId !== "string" ||
        !PLAYTEST_WORKSPACE_ID_PATTERN.test(value.workspaceId) ||
        !isNonNegativeInteger(value.requested) ||
        !Array.isArray(value.packets) ||
        value.packets.some((packet) => !isAnalysisPacketReference(packet)) ||
        !Array.isArray(value.receipts) ||
        value.receipts.some((receipt) => !isAnalysisReceipt(receipt)) ||
        !Array.isArray(value.budget) ||
        value.budget.some((entry) => !isAnalysisBudgetEntry(entry)) ||
        (value.analysis !== null && !isAnalystRun(value.analysis))
    ) {
        return false;
    }
    return isAnalysisDispatchConsistent({
        workspaceId: value.workspaceId,
        requested: value.requested,
        packets: value.packets,
        receipts: value.receipts,
        analysis: value.analysis
    });
}

/**
Whether one analyst-run list is the shape the contract states.
*/
export function isControlApiPlaytestingAnalysesResponse(value: unknown): value is ControlApiPlaytestingAnalysesResponse {
    if (
        !isRecord(value) ||
        value.schema !== CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID ||
        typeof value.workspaceId !== "string" ||
        !PLAYTEST_WORKSPACE_ID_PATTERN.test(value.workspaceId) ||
        !Array.isArray(value.runs) ||
        value.runs.some((run) => !isAnalystRun(run))
    ) {
        return false;
    }
    return isAnalysesResponseConsistent({ workspaceId: value.workspaceId, runs: value.runs });
}
