/**
Bounded, content-free transcript evidence. Native requests and user event
starts are not managed Router requests, ChatGPT browser turns, or billing.
*/
import { z } from "zod";

export const CLAUDE_TRANSCRIPT_VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,5}$/u;
export const MAX_NATIVE_TRANSCRIPT_VERSIONS = 64;
export const MAX_NATIVE_TRANSCRIPT_ROWS = 65_536;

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
    usage: z.strictObject({
        coverage: coverageSchema,
        completeRequests: rowCount,
        input: observedTokenField,
        cacheReadInput: observedTokenField,
        cacheCreationInput: observedTokenField,
        output: observedTokenField,
        // Only when all four native components are known for every request
        // and request evidence is complete. Not a charge estimate.
        totalTokens: count.nullable()
    })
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

const nativeTranscriptEvidenceShape = z.strictObject({
    source: z.literal("claude_project_transcript"),
    // Observed means complete for this bounded transcript snapshot, not
    // a claim that all provider work or a completed human turn was recorded.
    status: coverageSchema,
    firstRecordedAt: z.iso.datetime().nullable(),
    lastRecordedAt: z.iso.datetime().nullable(),
    requests: nativeRequestEvidence.nullable(),
    userEvents: nativeUserEventEvidence.nullable(),
    host: nativeTranscriptHostEvidence.nullable()
});

export type NativeTranscriptEvidence = z.infer<typeof nativeTranscriptEvidenceShape>;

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

function hasConsistentUsage(requests: RequestEvidence): boolean {
    const { usage } = requests;
    const fields = [usage.input, usage.cacheReadInput, usage.cacheCreationInput, usage.output];
    if (
        fields.some(
            (field) =>
                field.observedRequests > requests.requests ||
                usage.completeRequests > field.observedRequests ||
                (field.observedRequests === 0 && field.tokens !== null)
        )
    )
        return false;
    const expected = resolveNativeTranscriptUsageTotals({
        fields,
        requestCount: requests.requests,
        completeRequests: usage.completeRequests,
        isComplete: requests.coverage === "observed"
    });
    return usage.totalTokens === expected.totalTokens && usage.coverage === expected.coverage;
}

function hasConsistentRequests(requests: RequestEvidence): boolean {
    return (
        requests.assistantRows === requests.requests + requests.repeatedRequestRows + requests.conflictingPairs + requests.unidentifiedRows &&
        requests.requests === requests.successfulRequests + requests.apiErrorRequests + requests.unknownOutcomeRequests &&
        (requests.coverage !== "observed" || (requests.conflictingPairs === 0 && requests.unidentifiedRows === 0)) &&
        hasConsistentUsage(requests)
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

function hasConsistentTranscript(evidence: NativeTranscriptEvidence): boolean {
    const { requests, userEvents, host, firstRecordedAt, lastRecordedAt } = evidence;
    if (evidence.status === "unavailable") {
        return requests === null && userEvents === null && host === null && firstRecordedAt === null && lastRecordedAt === null;
    }
    if (requests === null || userEvents === null || host === null) return false;
    const expectedStatus = requests.coverage === "observed" && userEvents.coverage === "observed" ? "observed" : "partial";
    const hasValidTimes =
        firstRecordedAt === null ? lastRecordedAt === null : lastRecordedAt !== null && Date.parse(firstRecordedAt) <= Date.parse(lastRecordedAt);
    return (
        evidence.status === expectedStatus &&
        hasValidTimes &&
        requests.assistantRows + userEvents.userRows <= MAX_NATIVE_TRANSCRIPT_ROWS &&
        new Set(host.transcriptVersions).size === host.transcriptVersions.length &&
        hasConsistentRequests(requests) &&
        hasConsistentUserEvents(userEvents)
    );
}

/**
Reject impossible evidence combinations, not only invalid field types.
*/
export const nativeTranscriptEvidenceSchema = nativeTranscriptEvidenceShape.superRefine((evidence, context) => {
    if (!hasConsistentTranscript(evidence)) context.addIssue({ code: "custom", message: "Inconsistent native transcript evidence" });
});
