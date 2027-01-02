/**
Bounded, content-free transcript evidence. Native requests and user event
starts are not managed Router requests, ChatGPT browser turns, or billing.
*/
import { z } from "zod";

import { sessionInvestigationSchema } from "./investigation.ts";

export const CLAUDE_TRANSCRIPT_VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,5}$/u;
export const NATIVE_TRANSCRIPT_MODEL_ID_PATTERN = /^[A-Za-z0-9_.:/-]{1,128}$/u;
export type ExactCodexTurnModel = { readonly kind: "none" | "conflict" } | { readonly kind: "model"; readonly model: string };
export interface NativeCodexTurnModelWindow {
    readonly nextOffset: number;
    readonly evidence: ExactCodexTurnModel;
}

export const NATIVE_TRANSCRIPT_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
export const MAX_NATIVE_TRANSCRIPT_VERSIONS = 64;
export const MAX_NATIVE_TRANSCRIPT_ROWS = 65_536;
export const MAX_NATIVE_TRANSCRIPT_TURNS = 1024;
export const MAX_NATIVE_TRANSCRIPT_MODELS_PER_TURN = 16;

export const NATIVE_OPERATION_CATEGORIES = ["file_read", "file_write", "shell", "search", "web", "mcp", "agent", "planning", "other"] as const;
export const NATIVE_USAGE_AGGREGATE_SOURCES = ["claude_project_transcript"] as const;

export const nativeTurnOriginSchema = z.enum(["human", "host_synthetic", "task_notification", "peer", "unknown"]);
export const nativeTurnBoundarySchema = z.enum(["open", "ended_by_next_start", "unknown"]);
export const NATIVE_INVOCATION_MARKERS = ["invocation_start", "invocation_end"] as const;
export const nativeInvocationMarkerSchema = z.enum(NATIVE_INVOCATION_MARKERS);
export const nativeInvocationBoundarySchema = z.enum(["ended_by_post_invocation", "ended_by_next_invocation", "open", "unknown"]);
export const nativeOperationCategorySchema = z.enum(NATIVE_OPERATION_CATEGORIES);
export const nativeUsageAggregateSourceSchema = z.enum(NATIVE_USAGE_AGGREGATE_SOURCES);

export type NativeTurnOrigin = z.infer<typeof nativeTurnOriginSchema>;
export type NativeTurnBoundary = z.infer<typeof nativeTurnBoundarySchema>;
export type NativeInvocationMarker = z.infer<typeof nativeInvocationMarkerSchema>;
export type NativeInvocationBoundary = z.infer<typeof nativeInvocationBoundarySchema>;
export type NativeOperationCategory = z.infer<typeof nativeOperationCategorySchema>;
export type NativeUsageAggregateSource = z.infer<typeof nativeUsageAggregateSourceSchema>;

const count = z.number().int().nonnegative().refine(Number.isSafeInteger);
const rowCount = z.number().int().nonnegative().max(MAX_NATIVE_TRANSCRIPT_ROWS);
const snapshotCoverage = z.enum(["observed", "partial"]);
const sourceTimestamp = z.iso.datetime({ offset: true });

export function normalizeNativeTranscriptTimestamp(value: unknown): string | null {
    const result = sourceTimestamp.safeParse(value);
    if (!result.success) return null;
    const at = Date.parse(result.data);
    return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

const coverageSchema = z.enum(["observed", "partial", "unavailable"]);
const observedTokenField = z.strictObject({
    observedRequests: rowCount,
    // Sum of explicitly reported values; null when none was safely observed.
    tokens: count.nullable()
});

const nativeUsageEvidence = z.strictObject({
    coverage: coverageSchema,
    completeRequests: rowCount,
    input: observedTokenField,
    cacheReadInput: observedTokenField,
    cacheCreationInput: observedTokenField,
    output: observedTokenField,
    // Only when all four native components are known for every request
    // and request evidence is complete. Not a charge estimate.
    totalTokens: count.nullable()
});

const nativeRequestEvidence = z.strictObject({
    coverage: snapshotCoverage,
    assistantRows: rowCount,
    requests: rowCount,
    // Terminal provider responses without an explicit API error, not completed human turns.
    successfulRequests: rowCount,
    apiErrorRequests: rowCount,
    unknownOutcomeRequests: rowCount,
    repeatedRequestRows: rowCount,
    conflictingPairs: rowCount,
    unidentifiedRows: rowCount,
    usage: nativeUsageEvidence
});

const nativeUserEventEvidence = z.strictObject({
    coverage: snapshotCoverage,
    userRows: rowCount,
    events: rowCount,
    repeatedUserRows: rowCount,
    conflictingRows: rowCount,
    unidentifiedRows: rowCount,
    toolResultContinuations: rowCount,
    humanStarts: rowCount,
    hostSyntheticStarts: rowCount,
    taskNotificationStarts: rowCount,
    peerStarts: rowCount,
    unknownStarts: rowCount
});

const nativeTranscriptHostEvidence = z.strictObject({
    entrypoint: z.literal("claude-desktop"),
    clientPlatform: z.literal("desktop_app").nullable(),
    // The transcript's own runtime versions, not the Desktop application version.
    transcriptVersions: z.array(z.string().regex(CLAUDE_TRANSCRIPT_VERSION_PATTERN)).max(MAX_NATIVE_TRANSCRIPT_VERSIONS),
    desktopAppVersion: z.null()
});

const nativeOperationCategoryCountsSchema = z.strictObject({
    file_read: rowCount,
    file_write: rowCount,
    shell: rowCount,
    search: rowCount,
    web: rowCount,
    mcp: rowCount,
    agent: rowCount,
    planning: rowCount,
    other: rowCount
});

const nativeTurnOperationsEvidenceSchema = z.strictObject({
    coverage: coverageSchema,
    totalOperations: rowCount,
    conflictingOperations: rowCount,
    unidentifiedOperations: rowCount,
    byCategory: nativeOperationCategoryCountsSchema
});

/**
Host-reported Antigravity model invocation boundaries and session-level tool
categories. The hook contract does not link a tool operation to an invocation.
*/
const nativeInvocationSegmentSchema = z.strictObject({
    index: z
        .number()
        .int()
        .nonnegative()
        .max(MAX_NATIVE_TRANSCRIPT_TURNS - 1),
    boundary: nativeInvocationBoundarySchema,
    startedAt: z.iso.datetime().nullable(),
    endedAt: z.iso.datetime().nullable(),
    model: z.string().max(128).nullable()
});

export const nativeInvocationEvidenceSchema = z.strictObject({
    source: z.literal("antigravity_hooks"),
    coverage: coverageSchema,
    totalStarts: rowCount,
    unmatchedEnds: rowCount,
    truncated: z.boolean(),
    operations: nativeTurnOperationsEvidenceSchema,
    segments: z.array(nativeInvocationSegmentSchema).max(MAX_NATIVE_TRANSCRIPT_TURNS)
});

const nativeTurnSegmentSchema = z.strictObject({
    index: z
        .number()
        .int()
        .nonnegative()
        .max(MAX_NATIVE_TRANSCRIPT_TURNS - 1),
    origin: nativeTurnOriginSchema,
    // Explicit start boundary only; never inferred as completed from provider stop_reason.
    boundary: nativeTurnBoundarySchema,
    startedAt: z.iso.datetime().nullable(),
    firstRequestAt: z.iso.datetime().nullable(),
    lastRequestAt: z.iso.datetime().nullable(),
    // Source-confirmed provider identifier only; null when not explicitly confirmed.
    provider: z.string().regex(NATIVE_TRANSCRIPT_PROVIDER_ID_PATTERN).nullable(),
    models: z.array(z.string().regex(NATIVE_TRANSCRIPT_MODEL_ID_PATTERN)).max(MAX_NATIVE_TRANSCRIPT_MODELS_PER_TURN),
    requests: rowCount,
    successfulRequests: rowCount,
    apiErrorRequests: rowCount,
    unknownOutcomeRequests: rowCount,
    usage: nativeUsageEvidence,
    operations: nativeTurnOperationsEvidenceSchema
});

const nativeTranscriptTurnsEvidenceSchema = z.strictObject({
    coverage: coverageSchema,
    totalStarts: rowCount,
    truncated: z.boolean(),
    unattributedRequests: rowCount,
    segments: z.array(nativeTurnSegmentSchema).max(MAX_NATIVE_TRANSCRIPT_TURNS)
});

const nativeTranscriptEvidenceShape = z.strictObject({
    source: z.literal("claude_project_transcript"),
    // Observed means complete for this bounded transcript snapshot, not
    // a claim that all provider work or a completed human turn was recorded.
    status: coverageSchema,
    firstRecordedAt: z.iso.datetime().nullable(),
    lastRecordedAt: z.iso.datetime().nullable(),
    requests: nativeRequestEvidence.nullable(),
    userEvents: nativeUserEventEvidence.nullable(),
    host: nativeTranscriptHostEvidence.nullable(),
    turns: nativeTranscriptTurnsEvidenceSchema.nullable()
});

const observedFleetTokenField = z.strictObject({
    observedRequests: count,
    // Sum of explicitly reported values; null when none was safely observed.
    tokens: count.nullable()
});

const fleetNativeUsageEvidence = z.strictObject({
    coverage: coverageSchema,
    completeRequests: count,
    input: observedFleetTokenField,
    cacheReadInput: observedFleetTokenField,
    cacheCreationInput: observedFleetTokenField,
    output: observedFleetTokenField,
    // Only when all four native components are known for every contributing request
    // and every contributing session snapshot is complete. Not a charge estimate.
    totalTokens: count.nullable()
});

const sessionNativeUsageAggregateShape = z.strictObject({
    coverage: coverageSchema,
    sources: z.array(nativeUsageAggregateSourceSchema).max(NATIVE_USAGE_AGGREGATE_SOURCES.length),
    turnsObserved: rowCount,
    requests: rowCount,
    usage: nativeUsageEvidence
});

const fleetNativeUsageTotalsShape = z.strictObject({
    coverage: coverageSchema,
    sessionsObserved: count,
    sessionsPartial: count,
    sources: z.array(nativeUsageAggregateSourceSchema).max(NATIVE_USAGE_AGGREGATE_SOURCES.length),
    turnsObserved: count,
    requests: count,
    usage: fleetNativeUsageEvidence
});

export type NativeTurnOperationsEvidence = z.infer<typeof nativeTurnOperationsEvidenceSchema>;
export type NativeInvocationEvidence = z.infer<typeof nativeInvocationEvidenceSchema>;
export type NativeTurnSegment = z.infer<typeof nativeTurnSegmentSchema>;
export type NativeTranscriptTurnsEvidence = z.infer<typeof nativeTranscriptTurnsEvidenceSchema>;
export type NativeTranscriptEvidence = z.infer<typeof nativeTranscriptEvidenceShape>;
export type SessionNativeUsageAggregate = z.infer<typeof sessionNativeUsageAggregateShape>;
export type FleetNativeUsageTotals = z.infer<typeof fleetNativeUsageTotalsShape>;

type UsageEvidence = z.infer<typeof nativeUsageEvidence>;
type FleetUsageEvidence = z.infer<typeof fleetNativeUsageEvidence>;
type RequestEvidence = NonNullable<NativeTranscriptEvidence["requests"]>;
type UserEventEvidence = NonNullable<NativeTranscriptEvidence["userEvents"]>;

/**
Canonical native token-total and coverage law, shared by collector and wire validation.
*/
export function resolveNativeTranscriptUsageTotals({
    fields,
    requestCount,
    completeRequests,
    isComplete
}: {
    readonly fields: readonly z.infer<typeof observedTokenField>[];
    readonly requestCount: number;
    readonly completeRequests: number;
    readonly isComplete: boolean;
}): Pick<RequestEvidence["usage"], "totalTokens" | "coverage"> {
    const sum = fields.reduce((total, field) => total + (field.tokens ?? 0), 0);
    const totalTokens =
        isComplete &&
        completeRequests === requestCount &&
        requestCount > 0 &&
        Number.isSafeInteger(sum) &&
        fields.every(({ tokens }) => tokens !== null)
            ? sum
            : null;
    const coverage = totalTokens === null ? (fields.some(({ observedRequests }) => observedRequests > 0) ? "partial" : "unavailable") : "observed";
    return { totalTokens, coverage };
}

function hasConsistentUsageCounts(usage: UsageEvidence | FleetUsageEvidence, requestCount: number, isComplete: boolean): boolean {
    const fields = [usage.input, usage.cacheReadInput, usage.cacheCreationInput, usage.output];
    if (
        fields.some(
            (field) =>
                field.observedRequests > requestCount ||
                usage.completeRequests > field.observedRequests ||
                (field.observedRequests === 0 && field.tokens !== null)
        )
    )
        return false;
    const expected = resolveNativeTranscriptUsageTotals({
        fields,
        requestCount,
        completeRequests: usage.completeRequests,
        isComplete
    });
    return usage.totalTokens === expected.totalTokens && usage.coverage === expected.coverage;
}

function emptyNativeUsageEvidence(): UsageEvidence {
    return {
        coverage: "unavailable",
        completeRequests: 0,
        input: { observedRequests: 0, tokens: null },
        cacheReadInput: { observedRequests: 0, tokens: null },
        cacheCreationInput: { observedRequests: 0, tokens: null },
        output: { observedRequests: 0, tokens: null },
        totalTokens: null
    };
}

/**
Canonical coverage-aware native usage aggregate derived from observed native transcript evidence.
Never invents zero for unknown/unavailable data, never infers charges, and never includes
Codex rollout thread totals or managed Router accounting.
*/
export function summarizeNativeTranscriptUsageAggregate(transcript: NativeTranscriptEvidence | null | undefined): SessionNativeUsageAggregate {
    if (!transcript || transcript.status === "unavailable" || transcript.requests === null) {
        return {
            coverage: "unavailable",
            sources: [],
            turnsObserved: 0,
            requests: 0,
            usage: emptyNativeUsageEvidence()
        };
    }
    const { requests, turns, source } = transcript;
    return {
        coverage: requests.usage.coverage,
        sources: [source],
        turnsObserved: turns?.totalStarts ?? 0,
        requests: requests.requests,
        usage: {
            coverage: requests.usage.coverage,
            completeRequests: requests.usage.completeRequests,
            input: { ...requests.usage.input },
            cacheReadInput: { ...requests.usage.cacheReadInput },
            cacheCreationInput: { ...requests.usage.cacheCreationInput },
            output: { ...requests.usage.output },
            totalTokens: requests.usage.totalTokens
        }
    };
}

function addObservedTokenField(
    target: { observedRequests: number; tokens: number | null; overflowed: boolean },
    field: z.infer<typeof observedFleetTokenField>
): void {
    target.observedRequests += field.observedRequests;
    if (field.observedRequests === 0) return;
    if (field.tokens === null) {
        target.overflowed = true;
        target.tokens = null;
        return;
    }
    if (target.overflowed) return;
    const next = (target.tokens ?? 0) + field.tokens;
    if (!Number.isSafeInteger(next)) {
        target.overflowed = true;
        target.tokens = null;
        return;
    }
    target.tokens = next;
}

/**
Aggregate observed native usage across a bounded fleet cohort.
A partial contributing session makes the fleet totalTokens null (never treating unknown as zero),
while observed-zero sessions remain exact observed zeros.
*/
export function summarizeFleetNativeUsageTotals(rows: readonly (SessionNativeUsageAggregate | undefined)[]): FleetNativeUsageTotals {
    let sessionsObserved = 0;
    let sessionsPartial = 0;
    let turnsObserved = 0;
    let requests = 0;
    let completeRequests = 0;
    const sources = new Set<NativeUsageAggregateSource>();
    const input = { observedRequests: 0, tokens: null as number | null, overflowed: false };
    const cacheReadInput = { observedRequests: 0, tokens: null as number | null, overflowed: false };
    const cacheCreationInput = { observedRequests: 0, tokens: null as number | null, overflowed: false };
    const output = { observedRequests: 0, tokens: null as number | null, overflowed: false };

    for (const row of rows) {
        if (row === undefined || row.coverage === "unavailable") continue;
        if (row.coverage === "observed") sessionsObserved += 1;
        else sessionsPartial += 1;
        turnsObserved += row.turnsObserved;
        requests += row.requests;
        completeRequests += row.usage.completeRequests;
        for (const source of row.sources) sources.add(source);
        addObservedTokenField(input, row.usage.input);
        addObservedTokenField(cacheReadInput, row.usage.cacheReadInput);
        addObservedTokenField(cacheCreationInput, row.usage.cacheCreationInput);
        addObservedTokenField(output, row.usage.output);
    }

    const inputField = { observedRequests: input.observedRequests, tokens: input.tokens };
    const cacheReadField = { observedRequests: cacheReadInput.observedRequests, tokens: cacheReadInput.tokens };
    const cacheCreationField = { observedRequests: cacheCreationInput.observedRequests, tokens: cacheCreationInput.tokens };
    const outputField = { observedRequests: output.observedRequests, tokens: output.tokens };
    const resolved = resolveNativeTranscriptUsageTotals({
        fields: [inputField, cacheReadField, cacheCreationField, outputField],
        requestCount: requests,
        completeRequests,
        isComplete: sessionsObserved > 0 && sessionsPartial === 0
    });

    return {
        coverage: resolved.coverage,
        sessionsObserved,
        sessionsPartial,
        sources: NATIVE_USAGE_AGGREGATE_SOURCES.filter((source) => sources.has(source)),
        turnsObserved,
        requests,
        usage: {
            coverage: resolved.coverage,
            completeRequests,
            input: inputField,
            cacheReadInput: cacheReadField,
            cacheCreationInput: cacheCreationField,
            output: outputField,
            totalTokens: resolved.totalTokens
        }
    };
}

function hasConsistentSessionNativeUsageAggregate(aggregate: SessionNativeUsageAggregate): boolean {
    if (new Set(aggregate.sources).size !== aggregate.sources.length || aggregate.coverage !== aggregate.usage.coverage) return false;
    if (aggregate.sources.length === 0) {
        return (
            aggregate.coverage === "unavailable" &&
            aggregate.turnsObserved === 0 &&
            aggregate.requests === 0 &&
            hasConsistentUsageCounts(aggregate.usage, 0, false)
        );
    }
    if (aggregate.coverage === "observed") return hasConsistentUsageCounts(aggregate.usage, aggregate.requests, true);
    return (
        hasConsistentUsageCounts(aggregate.usage, aggregate.requests, true) || hasConsistentUsageCounts(aggregate.usage, aggregate.requests, false)
    );
}

function hasConsistentFleetNativeUsageTotals(totals: FleetNativeUsageTotals): boolean {
    if (new Set(totals.sources).size !== totals.sources.length || totals.coverage !== totals.usage.coverage) return false;
    const contributing = totals.sessionsObserved + totals.sessionsPartial;
    if (contributing === 0) {
        return (
            totals.coverage === "unavailable" &&
            totals.sources.length === 0 &&
            totals.turnsObserved === 0 &&
            totals.requests === 0 &&
            hasConsistentUsageCounts(totals.usage, 0, false)
        );
    }
    if (totals.sources.length === 0) return false;
    if (totals.sessionsPartial > 0) {
        return totals.coverage !== "observed" && hasConsistentUsageCounts(totals.usage, totals.requests, false);
    }
    return hasConsistentUsageCounts(totals.usage, totals.requests, true);
}

function hasConsistentRequests(requests: RequestEvidence): boolean {
    return (
        requests.assistantRows === requests.requests + requests.repeatedRequestRows + requests.conflictingPairs + requests.unidentifiedRows &&
        requests.requests === requests.successfulRequests + requests.apiErrorRequests + requests.unknownOutcomeRequests &&
        (requests.coverage !== "observed" || (requests.conflictingPairs === 0 && requests.unidentifiedRows === 0)) &&
        hasConsistentUsageCounts(requests.usage, requests.requests, requests.coverage === "observed")
    );
}

function hasConsistentUserEvents(events: UserEventEvidence): boolean {
    return (
        events.userRows === events.events + events.repeatedUserRows + events.conflictingRows + events.unidentifiedRows &&
        events.events ===
            events.humanStarts +
                events.hostSyntheticStarts +
                events.taskNotificationStarts +
                events.peerStarts +
                events.unknownStarts +
                events.toolResultContinuations &&
        (events.coverage !== "observed" || (events.conflictingRows === 0 && events.unidentifiedRows === 0))
    );
}

function hasOrderedWindow(firstAt: string | null, lastAt: string | null): boolean {
    return firstAt === null ? lastAt === null : lastAt !== null && Date.parse(firstAt) <= Date.parse(lastAt);
}

function hasConsistentOperations(operations: NativeTurnOperationsEvidence, isSnapshotComplete: boolean): boolean {
    const categoryTotal = Object.values(operations.byCategory).reduce((sum, value) => sum + value, 0);
    if (categoryTotal !== operations.totalOperations) return false;
    if (operations.coverage === "observed") {
        return isSnapshotComplete && operations.conflictingOperations === 0 && operations.unidentifiedOperations === 0;
    }
    if (operations.coverage === "unavailable") {
        return operations.totalOperations === 0 && operations.conflictingOperations === 0 && operations.unidentifiedOperations === 0;
    }
    return true;
}

/**
Content-free projection of one explicitly completed turn in an authorized
fresh Codex worker interval. Unavailable never means zero observed activity.
*/
const scopedCodexTurnMetricsSchema = z.strictObject({
    requests: rowCount,
    successfulRequests: rowCount,
    apiErrorRequests: rowCount,
    unknownOutcomeRequests: rowCount,
    usage: nativeUsageEvidence,
    operations: nativeTurnOperationsEvidenceSchema,
    investigation: sessionInvestigationSchema
});

export const scopedCodexTurnDiagnosticsSchema = z
    .discriminatedUnion("coverage", [
        z.strictObject({ coverage: z.literal("unavailable"), metrics: z.null() }),
        z.strictObject({ coverage: z.enum(["observed", "partial"]), metrics: scopedCodexTurnMetricsSchema })
    ])
    .superRefine((evidence, context) => {
        if (evidence.coverage === "unavailable") return;
        const { metrics } = evidence;
        const expectedCoverage = metrics.usage.coverage === "observed" && metrics.operations.coverage === "observed" ? "observed" : "partial";
        if (
            metrics.requests !== metrics.successfulRequests + metrics.apiErrorRequests + metrics.unknownOutcomeRequests ||
            !hasConsistentUsageCounts(metrics.usage, metrics.requests, true) ||
            !hasConsistentOperations(metrics.operations, true) ||
            evidence.coverage !== expectedCoverage
        ) {
            context.addIssue({ code: "custom", message: "Inconsistent scoped Codex turn diagnostics" });
        }
    });

export type ScopedCodexTurnDiagnostics = z.infer<typeof scopedCodexTurnDiagnosticsSchema>;

/**
Authoritative shared invariants for one native turn segment: its index, its boundary
shape, its ordered request window, its unique model list, and its request-outcome
accounting. Coverage-aware usage/operations laws stay with the entry point that owns them.
*/
function hasConsistentSegmentInvariants(
    segment: NativeTurnSegment,
    index: number,
    {
        isLastSegment,
        isTruncated,
        turnsCoverage
    }: {
        readonly isLastSegment: boolean;
        readonly isTruncated: boolean;
        readonly turnsCoverage: NativeTranscriptTurnsEvidence["coverage"];
    }
): boolean {
    const isEndedBoundary = !isLastSegment || isTruncated;
    const hasExpectedBoundary = isEndedBoundary
        ? segment.boundary === "ended_by_next_start"
        : segment.boundary !== "ended_by_next_start" && (turnsCoverage !== "observed" || segment.boundary === "open");
    return (
        segment.index === index &&
        hasExpectedBoundary &&
        hasOrderedWindow(segment.firstRequestAt, segment.lastRequestAt) &&
        new Set(segment.models).size === segment.models.length &&
        segment.requests === segment.successfulRequests + segment.apiErrorRequests + segment.unknownOutcomeRequests
    );
}

function hasConsistentTurnSegment(
    segment: NativeTurnSegment,
    index: number,
    {
        isLastSegment,
        isTruncated,
        isSnapshotComplete,
        turnsCoverage
    }: {
        readonly isLastSegment: boolean;
        readonly isTruncated: boolean;
        readonly isSnapshotComplete: boolean;
        readonly turnsCoverage: NativeTranscriptTurnsEvidence["coverage"];
    }
): boolean {
    if (!hasConsistentSegmentInvariants(segment, index, { isLastSegment, isTruncated, turnsCoverage })) {
        return false;
    }
    if (
        segment.requests === 0 &&
        (segment.firstRequestAt !== null ||
            segment.lastRequestAt !== null ||
            segment.models.length > 0 ||
            segment.provider !== null ||
            segment.operations.totalOperations > 0 ||
            segment.operations.conflictingOperations > 0 ||
            segment.operations.unidentifiedOperations > 0)
    ) {
        return false;
    }
    return (
        hasConsistentUsageCounts(segment.usage, segment.requests, isSnapshotComplete) &&
        hasConsistentOperations(segment.operations, isSnapshotComplete)
    );
}

function hasConsistentTurns(turns: NativeTranscriptTurnsEvidence, requests: RequestEvidence, userEvents: UserEventEvidence): boolean {
    const expectedStarts =
        userEvents.humanStarts +
        userEvents.hostSyntheticStarts +
        userEvents.taskNotificationStarts +
        userEvents.peerStarts +
        userEvents.unknownStarts;
    const isExpectedTruncated = turns.totalStarts > MAX_NATIVE_TRANSCRIPT_TURNS;
    if (
        turns.totalStarts !== expectedStarts ||
        turns.truncated !== isExpectedTruncated ||
        turns.segments.length !== Math.min(turns.totalStarts, MAX_NATIVE_TRANSCRIPT_TURNS)
    ) {
        return false;
    }
    const isSnapshotComplete = requests.coverage === "observed" && userEvents.coverage === "observed";
    let segmentRequests = 0;
    for (let index = 0; index < turns.segments.length; index += 1) {
        const segment = turns.segments[index];
        if (
            !segment ||
            !hasConsistentTurnSegment(segment, index, {
                isLastSegment: index === turns.segments.length - 1,
                isTruncated: turns.truncated,
                isSnapshotComplete,
                turnsCoverage: turns.coverage
            })
        ) {
            return false;
        }
        segmentRequests += segment.requests;
    }
    const totalAttributed = turns.unattributedRequests + segmentRequests;
    if (turns.truncated ? totalAttributed > requests.requests : totalAttributed !== requests.requests) return false;
    if (turns.coverage === "observed") {
        return (
            isSnapshotComplete &&
            !turns.truncated &&
            turns.unattributedRequests === 0 &&
            turns.segments.every((segment) => segment.operations.coverage === "observed")
        );
    }
    if (turns.coverage === "unavailable") {
        return turns.totalStarts === 0 && turns.unattributedRequests === 0 && !isSnapshotComplete;
    }
    return true;
}

function hasConsistentTranscript(evidence: NativeTranscriptEvidence): boolean {
    const { requests, userEvents, host, firstRecordedAt, lastRecordedAt, turns } = evidence;
    if (evidence.status === "unavailable") {
        return requests === null && userEvents === null && host === null && firstRecordedAt === null && lastRecordedAt === null && turns === null;
    }
    if (requests === null || userEvents === null || host === null || turns === null) return false;
    const expectedStatus = requests.coverage === "observed" && userEvents.coverage === "observed" ? "observed" : "partial";
    return (
        evidence.status === expectedStatus &&
        hasOrderedWindow(firstRecordedAt, lastRecordedAt) &&
        requests.assistantRows + userEvents.userRows <= MAX_NATIVE_TRANSCRIPT_ROWS &&
        new Set(host.transcriptVersions).size === host.transcriptVersions.length &&
        hasConsistentRequests(requests) &&
        hasConsistentUserEvents(userEvents) &&
        hasConsistentTurns(turns, requests, userEvents)
    );
}

function hasConsistentStandaloneTurnSegment(
    segment: NativeTurnSegment,
    index: number,
    {
        isLastSegment,
        isTruncated,
        turnsCoverage
    }: {
        readonly isLastSegment: boolean;
        readonly isTruncated: boolean;
        readonly turnsCoverage: NativeTranscriptTurnsEvidence["coverage"];
    }
): boolean {
    if (!hasConsistentSegmentInvariants(segment, index, { isLastSegment, isTruncated, turnsCoverage })) {
        return false;
    }
    if (segment.requests === 0 && (segment.firstRequestAt !== null || segment.lastRequestAt !== null)) {
        return false;
    }
    const isUsageValid =
        turnsCoverage === "observed"
            ? hasConsistentUsageCounts(segment.usage, segment.requests, true)
            : hasConsistentUsageCounts(segment.usage, segment.requests, true) || hasConsistentUsageCounts(segment.usage, segment.requests, false);
    const isOperationsValid =
        turnsCoverage === "observed"
            ? hasConsistentOperations(segment.operations, true) && segment.operations.coverage === "observed"
            : hasConsistentOperations(segment.operations, true) || hasConsistentOperations(segment.operations, false);
    return isUsageValid && isOperationsValid;
}

function hasConsistentStandaloneTurns(turns: NativeTranscriptTurnsEvidence): boolean {
    const isExpectedTruncated = turns.totalStarts > MAX_NATIVE_TRANSCRIPT_TURNS;
    if (turns.truncated !== isExpectedTruncated || turns.segments.length !== Math.min(turns.totalStarts, MAX_NATIVE_TRANSCRIPT_TURNS)) {
        return false;
    }
    for (let index = 0; index < turns.segments.length; index += 1) {
        const segment = turns.segments[index];
        if (
            !segment ||
            !hasConsistentStandaloneTurnSegment(segment, index, {
                isLastSegment: index === turns.segments.length - 1,
                isTruncated: turns.truncated,
                turnsCoverage: turns.coverage
            })
        ) {
            return false;
        }
    }
    if (turns.coverage === "observed") return !turns.truncated && turns.unattributedRequests === 0;
    if (turns.coverage === "unavailable") return turns.totalStarts === 0 && turns.unattributedRequests === 0;
    return true;
}

/**
Host-neutral per-turn evidence validator for standalone rollout/transcript adapters.
*/
export const standaloneNativeTranscriptTurnsEvidenceSchema = nativeTranscriptTurnsEvidenceSchema.superRefine((turns, context) => {
    if (!hasConsistentStandaloneTurns(turns)) context.addIssue({ code: "custom", message: "Inconsistent native transcript turns evidence" });
});

/**
Reject impossible evidence combinations, not only invalid field types.
*/
export const nativeTranscriptEvidenceSchema = nativeTranscriptEvidenceShape.superRefine((evidence, context) => {
    if (!hasConsistentTranscript(evidence)) context.addIssue({ code: "custom", message: "Inconsistent native transcript evidence" });
});

/**
Coverage-aware observed native usage aggregate for one session.
*/
export const sessionNativeUsageAggregateSchema = sessionNativeUsageAggregateShape.superRefine((aggregate, context) => {
    if (!hasConsistentSessionNativeUsageAggregate(aggregate)) {
        context.addIssue({ code: "custom", message: "Inconsistent session native usage aggregate" });
    }
});

/**
Coverage-aware observed native usage aggregate across a bounded fleet cohort.
*/
export const fleetNativeUsageTotalsSchema = fleetNativeUsageTotalsShape.superRefine((totals, context) => {
    if (!hasConsistentFleetNativeUsageTotals(totals)) {
        context.addIssue({ code: "custom", message: "Inconsistent fleet native usage totals" });
    }
});
