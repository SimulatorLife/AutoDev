/**
Summarize only allowlisted metadata from decoded Claude Desktop transcript
rows for one already-authorized exact session. This pure reader neither
opens files nor returns request identifiers, prompts, tool names or payloads.
*/
import {
    CLAUDE_TRANSCRIPT_VERSION_PATTERN,
    isRecord,
    MAX_NATIVE_TRANSCRIPT_MODELS_PER_TURN,
    MAX_NATIVE_TRANSCRIPT_ROWS,
    MAX_NATIVE_TRANSCRIPT_TURNS,
    MAX_NATIVE_TRANSCRIPT_VERSIONS,
    NATIVE_TRANSCRIPT_MODEL_ID_PATTERN,
    NATIVE_TRANSCRIPT_PROVIDER_ID_PATTERN,
    type NativeOperationCategory,
    type NativeTranscriptEvidence,
    type NativeTranscriptTurnsEvidence,
    type NativeTurnBoundary,
    type NativeTurnOperationsEvidence,
    type NativeTurnOrigin,
    type NativeTurnSegment,
    normalizeNativeTranscriptTimestamp,
    resolveNativeTranscriptUsageTotals
} from "@simulatorlife/autodev-core";

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export function isClaudeTranscriptSessionId(value: string): boolean {
    return SESSION_UUID.test(value);
}
const BOUNDED_ID = /^[A-Za-z0-9_-]{1,256}$/u;
const TERMINAL_STOP_REASONS = new Set(["end_turn", "tool_use", "max_tokens", "stop_sequence", "pause_turn", "refusal"]);
const TOKEN_FIELDS = {
    input: "input_tokens",
    cacheReadInput: "cache_read_input_tokens",
    cacheCreationInput: "cache_creation_input_tokens",
    output: "output_tokens"
} as const;
const TOOL_CATEGORY_BY_NAME = new Map<string, NativeOperationCategory>([
    ["read", "file_read"],
    ["notebookread", "file_read"],
    ["ls", "file_read"],
    ["view", "file_read"],
    ["edit", "file_write"],
    ["multiedit", "file_write"],
    ["write", "file_write"],
    ["notebookedit", "file_write"],
    ["bash", "shell"],
    ["bashoutput", "shell"],
    ["killbash", "shell"],
    ["killshell", "shell"],
    ["shell", "shell"],
    ["glob", "search"],
    ["grep", "search"],
    ["toolsearch", "search"],
    ["webfetch", "web"],
    ["websearch", "web"],
    ["task", "agent"],
    ["agent", "agent"],
    ["taskoutput", "agent"],
    ["taskstop", "agent"],
    ["sendmessage", "agent"],
    ["todowrite", "planning"],
    ["todoread", "planning"],
    ["taskcreate", "planning"],
    ["taskupdate", "planning"],
    ["tasklist", "planning"],
    ["taskget", "planning"],
    ["enterplanmode", "planning"],
    ["exitplanmode", "planning"],
    ["askuserquestion", "planning"],
    ["skill", "planning"]
]);
type TokenField = keyof typeof TOKEN_FIELDS;
type RequestUsage = Record<TokenField, number | null>;
type UserEventKind = "toolResultContinuations" | "humanStarts" | "hostSyntheticStarts" | "taskNotificationStarts" | "peerStarts" | "unknownStarts";
type ToolUseEntry = NativeOperationCategory | "conflict";

interface RequestObservation {
    readonly usage: RequestUsage;
    readonly stopReason: string | null;
    readonly apiError: boolean | null;
    readonly model: string | null;
    readonly provider: string | null;
    readonly firstRecordedAt: string | null;
    readonly lastRecordedAt: string | null;
}

interface RequestPair {
    readonly requestId: string;
    readonly messageId: string;
    readonly startId: string | null;
    readonly toolUses: Map<string, ToolUseEntry>;
    unidentifiedToolUses: number;
    observation: RequestObservation;
    conflict: boolean;
    hasStartConflict: boolean;
}

interface TurnStartEntry {
    readonly id: string;
    readonly origin: NativeTurnOrigin;
    startedAt: string | null;
    hasTimestampConflict: boolean;
}

function safeId(value: unknown): string | null {
    return typeof value === "string" && BOUNDED_ID.test(value) ? value : null;
}

function tokenCount(value: unknown): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function normalizeProviderId(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const normalized = value.trim().toLowerCase();
    return NATIVE_TRANSCRIPT_PROVIDER_ID_PATTERN.test(normalized) ? normalized : null;
}

function readConfirmedProvider(row: Record<string, unknown>, message: Record<string, unknown>): { value: string | null; hasConflict: boolean } {
    const rowProvider = normalizeProviderId(row.provider);
    const messageProvider = normalizeProviderId(message.provider);
    if (rowProvider !== null && messageProvider !== null && rowProvider !== messageProvider) {
        return { value: null, hasConflict: true };
    }
    return { value: rowProvider ?? messageProvider, hasConflict: false };
}

function classifyNativeToolUse(name: unknown): NativeOperationCategory | null {
    if (typeof name !== "string") return null;
    const normalized = name.trim().toLowerCase();
    if (normalized.length === 0) return null;
    if (normalized === "call_mcp_tool" || normalized.startsWith("mcp__")) return "mcp";
    return TOOL_CATEGORY_BY_NAME.get(normalized) ?? "other";
}

function collectToolUses(message: Record<string, unknown>, target: Map<string, ToolUseEntry>): number {
    if (!Array.isArray(message.content)) return 0;
    let unidentified = 0;
    for (const block of message.content) {
        const record = isRecord(block) ? block : null;
        if (record === null || record.type !== "tool_use") continue;
        const toolUseId = safeId(record.id);
        const category = classifyNativeToolUse(record.name);
        if (toolUseId === null || category === null) {
            unidentified = Math.min(MAX_NATIVE_TRANSCRIPT_ROWS, unidentified + 1);
            continue;
        }
        const existing = target.get(toolUseId);
        if (existing === undefined) {
            if (target.size < MAX_NATIVE_TRANSCRIPT_ROWS) target.set(toolUseId, category);
            else unidentified = Math.min(MAX_NATIVE_TRANSCRIPT_ROWS, unidentified + 1);
        } else if (existing !== category) {
            target.set(toolUseId, "conflict");
        }
    }
    return unidentified;
}

function readRequestObservation(
    row: Record<string, unknown>,
    message: Record<string, unknown>
): { observation: RequestObservation; hasProviderConflict: boolean } {
    const rawUsage = isRecord(message.usage) ? message.usage : {};
    const usage = Object.fromEntries(
        Object.entries(TOKEN_FIELDS).map(([field, nativeField]) => [field, tokenCount(rawUsage[nativeField])])
    ) as RequestUsage;
    const stopReason = typeof message.stop_reason === "string" && TERMINAL_STOP_REASONS.has(message.stop_reason) ? message.stop_reason : null;
    const provider = readConfirmedProvider(row, message);
    const recordedAt = normalizeNativeTranscriptTimestamp(row.timestamp);
    return {
        hasProviderConflict: provider.hasConflict,
        observation: {
            usage,
            stopReason,
            apiError: typeof row.isApiErrorMessage === "boolean" ? row.isApiErrorMessage : stopReason === null ? null : false,
            model: typeof message.model === "string" && NATIVE_TRANSCRIPT_MODEL_ID_PATTERN.test(message.model) ? message.model : null,
            provider: provider.value,
            firstRecordedAt: recordedAt,
            lastRecordedAt: recordedAt
        }
    };
}

function mergeTimestampMin(left: string | null, right: string | null): string | null {
    if (left === null) return right;
    if (right === null) return left;
    return right < left ? right : left;
}

function mergeTimestampMax(left: string | null, right: string | null): string | null {
    if (left === null) return right;
    if (right === null) return left;
    return right > left ? right : left;
}

function mergeRequestObservation(pair: RequestPair, next: RequestObservation): void {
    // Repeated blocks may supply the same metadata or fill in a previously
    // absent field. Two different observed values are not safely additive.
    const previous = pair.observation;
    const merge = <T>(left: T | null, right: T | null): T | null => {
        if (left !== null && right !== null && left !== right) pair.conflict = true;
        return left ?? right;
    };
    const usage = Object.fromEntries(
        (Object.keys(TOKEN_FIELDS) as TokenField[]).map((field) => [field, merge(previous.usage[field], next.usage[field])])
    ) as RequestUsage;
    pair.observation = {
        usage,
        stopReason: merge(previous.stopReason, next.stopReason),
        apiError: merge(previous.apiError, next.apiError),
        model: merge(previous.model, next.model),
        provider: merge(previous.provider, next.provider),
        firstRecordedAt: mergeTimestampMin(previous.firstRecordedAt, next.firstRecordedAt),
        lastRecordedAt: mergeTimestampMax(previous.lastRecordedAt, next.lastRecordedAt)
    };
}

function isToolResultRow(message: Record<string, unknown>): boolean {
    return Array.isArray(message.content) && message.content.some((block) => isRecord(block) && block.type === "tool_result");
}

function readUserEvent(row: Record<string, unknown>, message: Record<string, unknown>): UserEventKind {
    if (isToolResultRow(message)) return "toolResultContinuations";
    switch (row.turnOrigin) {
        case "human": {
            return "humanStarts";
        }
        case "host_synthetic": {
            return "hostSyntheticStarts";
        }
        case "task_notification": {
            return "taskNotificationStarts";
        }
        case "peer": {
            return "peerStarts";
        }
        default: {
            return "unknownStarts";
        }
    }
}

const USER_KIND_TO_ORIGIN: Record<UserEventKind, NativeTurnOrigin | null> = {
    humanStarts: "human",
    hostSyntheticStarts: "host_synthetic",
    taskNotificationStarts: "task_notification",
    peerStarts: "peer",
    unknownStarts: "unknown",
    toolResultContinuations: null
};

function mergeStartTimestamp(start: TurnStartEntry | undefined, recordedAt: string | null): void {
    if (!start || recordedAt === null) return;
    if (start.startedAt === null && !start.hasTimestampConflict) start.startedAt = recordedAt;
    else if (start.startedAt !== recordedAt) {
        start.startedAt = null;
        start.hasTimestampConflict = true;
    }
}

function unavailableTranscript(): NativeTranscriptEvidence {
    return {
        source: "claude_project_transcript",
        status: "unavailable",
        firstRecordedAt: null,
        lastRecordedAt: null,
        requests: null,
        userEvents: null,
        host: null,
        turns: null
    };
}

function recordIdentity(map: Map<string, Set<string>>, id: string, other: string): void {
    const matches = map.get(id) ?? new Set<string>();
    matches.add(other);
    map.set(id, matches);
}

function summarizeRequestUsage(requests: readonly RequestPair[], isComplete: boolean) {
    const fieldTotal = (field: TokenField) => {
        let observedRequests = 0;
        let tokens: number | null = 0;
        for (const { observation } of requests) {
            const value = observation.usage[field];
            if (value === null) continue;
            observedRequests += 1;
            if (tokens === null) continue;
            const next: number = tokens + value;
            tokens = Number.isSafeInteger(next) ? next : null;
        }
        return { observedRequests, tokens: observedRequests > 0 ? tokens : null };
    };
    const input = fieldTotal("input");
    const cacheReadInput = fieldTotal("cacheReadInput");
    const cacheCreationInput = fieldTotal("cacheCreationInput");
    const output = fieldTotal("output");
    const completeRequests = requests.filter(({ observation }) => Object.values(observation.usage).every((value) => value !== null)).length;
    const totals = resolveNativeTranscriptUsageTotals({
        fields: [input, cacheReadInput, cacheCreationInput, output],
        requestCount: requests.length,
        completeRequests,
        isComplete
    });
    return { ...totals, completeRequests, input, cacheReadInput, cacheCreationInput, output };
}

class RequestEvidenceCollector {
    private readonly pairs = new Map<string, RequestPair>();
    private readonly requestIds = new Map<string, Set<string>>();
    private readonly messageIds = new Map<string, Set<string>>();
    private assistantRows = 0;
    private unidentifiedRows = 0;
    private repeatedRequestRows = 0;

    accept(row: Record<string, unknown>, activeStartId: string | null): void {
        this.assistantRows += 1;
        const message = isRecord(row.message) ? row.message : null;
        const requestId = safeId(row.requestId);
        const messageId = safeId(message?.id);
        if (message === null || requestId === null || messageId === null) {
            this.unidentifiedRows += 1;
            return;
        }
        const key = JSON.stringify([requestId, messageId]);
        const { observation, hasProviderConflict } = readRequestObservation(row, message);
        const previous = this.pairs.get(key);
        if (previous) {
            this.repeatedRequestRows += 1;
            if (hasProviderConflict) previous.conflict = true;
            if (previous.startId !== activeStartId) previous.hasStartConflict = true;
            mergeRequestObservation(previous, observation);
            const unidentified = collectToolUses(message, previous.toolUses);
            previous.unidentifiedToolUses = Math.min(MAX_NATIVE_TRANSCRIPT_ROWS, previous.unidentifiedToolUses + unidentified);
        } else {
            recordIdentity(this.requestIds, requestId, messageId);
            recordIdentity(this.messageIds, messageId, requestId);
            const toolUses = new Map<string, ToolUseEntry>();
            const unidentifiedToolUses = collectToolUses(message, toolUses);
            this.pairs.set(key, {
                requestId,
                messageId,
                startId: activeStartId,
                toolUses,
                unidentifiedToolUses,
                observation,
                conflict: hasProviderConflict,
                hasStartConflict: false
            });
        }
    }

    acceptedPairs(): readonly RequestPair[] {
        return this.pairs
            .values()
            .filter(
                ({ conflict, requestId, messageId }) =>
                    !conflict && this.requestIds.get(requestId)?.size === 1 && this.messageIds.get(messageId)?.size === 1
            )
            .toArray();
    }

    summarize(isComplete: boolean, accepted = this.acceptedPairs()) {
        const conflictingPairs = this.pairs.size - accepted.length;
        const hasCompleteCoverage = isComplete && this.unidentifiedRows === 0 && conflictingPairs === 0;
        const apiErrorRequests = accepted.filter(({ observation }) => observation.apiError === true).length;
        const successfulRequests = accepted.filter(({ observation }) => observation.apiError !== true && observation.stopReason !== null).length;
        return {
            coverage: hasCompleteCoverage ? ("observed" as const) : ("partial" as const),
            assistantRows: this.assistantRows,
            requests: accepted.length,
            successfulRequests,
            apiErrorRequests,
            unknownOutcomeRequests: accepted.length - apiErrorRequests - successfulRequests,
            repeatedRequestRows: this.repeatedRequestRows,
            conflictingPairs,
            unidentifiedRows: this.unidentifiedRows,
            usage: summarizeRequestUsage(accepted, hasCompleteCoverage)
        };
    }
}

class UserEvidenceCollector {
    private readonly events = new Map<string, UserEventKind>();
    private readonly conflictingUsers = new Set<string>();
    private readonly starts = new Map<string, TurnStartEntry>();
    private userRows = 0;
    private unidentifiedRows = 0;
    private repeatedUserRows = 0;

    accept(row: Record<string, unknown>, activeStartId: string | null): string | null {
        this.userRows += 1;
        const id = safeId(row.uuid);
        const message = isRecord(row.message) ? row.message : null;
        if (id === null || message === null || (!Array.isArray(message.content) && typeof message.content !== "string")) {
            this.unidentifiedRows += 1;
            return null;
        }
        const kind = readUserEvent(row, message);
        const origin = USER_KIND_TO_ORIGIN[kind];
        const recordedAt = normalizeNativeTranscriptTimestamp(row.timestamp);
        const previous = this.events.get(id);
        if (previous === undefined) {
            this.events.set(id, kind);
            if (origin === null) return activeStartId;
            this.starts.set(id, { id, origin, startedAt: recordedAt, hasTimestampConflict: false });
            return id;
        }
        this.repeatedUserRows += 1;
        if (previous !== kind) {
            this.conflictingUsers.add(id);
            return activeStartId === id ? null : activeStartId;
        }
        if (origin !== null) {
            mergeStartTimestamp(this.starts.get(id), recordedAt);
            return activeStartId === id && this.conflictingUsers.has(id) ? null : activeStartId;
        }
        return activeStartId;
    }

    validStarts(): readonly TurnStartEntry[] {
        return this.starts
            .values()
            .filter(({ id }) => !this.conflictingUsers.has(id))
            .toArray();
    }

    summarize(isComplete: boolean) {
        const counts: Record<UserEventKind, number> = {
            toolResultContinuations: 0,
            humanStarts: 0,
            hostSyntheticStarts: 0,
            taskNotificationStarts: 0,
            peerStarts: 0,
            unknownStarts: 0
        };
        for (const [id, kind] of this.events) if (!this.conflictingUsers.has(id)) counts[kind] += 1;
        const hasCompleteCoverage = isComplete && this.conflictingUsers.size === 0 && this.unidentifiedRows === 0;
        return {
            coverage: hasCompleteCoverage ? ("observed" as const) : ("partial" as const),
            userRows: this.userRows,
            events: this.events.size - this.conflictingUsers.size,
            repeatedUserRows: this.repeatedUserRows,
            conflictingRows: this.conflictingUsers.size,
            unidentifiedRows: this.unidentifiedRows,
            ...counts
        };
    }
}

function summarizeTurnOperations(requests: readonly RequestPair[], isSnapshotComplete: boolean): NativeTurnOperationsEvidence {
    const merged = new Map<string, ToolUseEntry>();
    let unidentifiedOperations = 0;
    for (const pair of requests) {
        unidentifiedOperations = Math.min(MAX_NATIVE_TRANSCRIPT_ROWS, unidentifiedOperations + pair.unidentifiedToolUses);
        for (const [toolUseId, entry] of pair.toolUses) {
            const existing = merged.get(toolUseId);
            if (existing === undefined) {
                if (merged.size < MAX_NATIVE_TRANSCRIPT_ROWS) merged.set(toolUseId, entry);
                else unidentifiedOperations = Math.min(MAX_NATIVE_TRANSCRIPT_ROWS, unidentifiedOperations + 1);
            } else if (existing !== entry) {
                merged.set(toolUseId, "conflict");
            }
        }
    }
    const byCategory: NativeTurnOperationsEvidence["byCategory"] = {
        file_read: 0,
        file_write: 0,
        shell: 0,
        search: 0,
        web: 0,
        mcp: 0,
        agent: 0,
        planning: 0,
        other: 0
    };
    let totalOperations = 0;
    let conflictingOperations = 0;
    for (const entry of merged.values()) {
        if (entry === "conflict") conflictingOperations += 1;
        else {
            byCategory[entry] += 1;
            totalOperations += 1;
        }
    }
    const coverage: NativeTurnOperationsEvidence["coverage"] =
        isSnapshotComplete && conflictingOperations === 0 && unidentifiedOperations === 0
            ? "observed"
            : totalOperations > 0 || conflictingOperations > 0 || unidentifiedOperations > 0 || requests.length > 0
              ? "partial"
              : "unavailable";
    return {
        coverage,
        totalOperations,
        conflictingOperations,
        unidentifiedOperations,
        byCategory
    };
}

function summarizeTurnModelsAndProvider(requests: readonly RequestPair[]): {
    models: string[];
    provider: string | null;
    hasTruncatedModels: boolean;
} {
    const models = new Set<string>();
    const providers = new Set<string>();
    let confirmedProviderRequests = 0;
    let hasTruncatedModels = false;
    for (const { observation } of requests) {
        if (observation.provider !== null) {
            providers.add(observation.provider);
            confirmedProviderRequests += 1;
        }
        if (observation.model === null || models.has(observation.model)) continue;
        if (models.size < MAX_NATIVE_TRANSCRIPT_MODELS_PER_TURN) models.add(observation.model);
        else hasTruncatedModels = true;
    }
    return {
        models: models.values().toArray(),
        provider:
            requests.length > 0 && confirmedProviderRequests === requests.length && providers.size === 1
                ? (providers.values().next().value ?? null)
                : null,
        hasTruncatedModels
    };
}

function buildTurnSegment(
    start: TurnStartEntry,
    index: number,
    requests: readonly RequestPair[],
    boundary: NativeTurnBoundary,
    isSnapshotComplete: boolean
): { segment: NativeTurnSegment; hasTruncatedModels: boolean } {
    let firstRequestAt: string | null = null;
    let lastRequestAt: string | null = null;
    for (const { observation } of requests) {
        firstRequestAt = mergeTimestampMin(firstRequestAt, observation.firstRecordedAt);
        lastRequestAt = mergeTimestampMax(lastRequestAt, observation.lastRecordedAt);
    }
    const apiErrorRequests = requests.filter(({ observation }) => observation.apiError === true).length;
    const successfulRequests = requests.filter(({ observation }) => observation.apiError !== true && observation.stopReason !== null).length;
    const { models, provider, hasTruncatedModels } = summarizeTurnModelsAndProvider(requests);
    return {
        hasTruncatedModels,
        segment: {
            index,
            origin: start.origin,
            boundary,
            startedAt: start.startedAt,
            firstRequestAt,
            lastRequestAt,
            provider,
            models,
            requests: requests.length,
            successfulRequests,
            apiErrorRequests,
            unknownOutcomeRequests: requests.length - apiErrorRequests - successfulRequests,
            usage: summarizeRequestUsage(requests, isSnapshotComplete),
            operations: summarizeTurnOperations(requests, isSnapshotComplete)
        }
    };
}

function partitionRequestsByStart(
    validStarts: readonly TurnStartEntry[],
    acceptedRequests: readonly RequestPair[],
    visibleCount: number
): { requestsBySegment: RequestPair[][]; unattributedRequests: number } {
    const startIndexById = new Map<string, number>();
    for (const [index, start] of validStarts.entries()) startIndexById.set(start.id, index);
    const requestsBySegment: RequestPair[][] = Array.from({ length: visibleCount }, () => []);
    let unattributedRequests = 0;
    for (const pair of acceptedRequests) {
        const startIndex = pair.startId === null || pair.hasStartConflict ? undefined : startIndexById.get(pair.startId);
        if (startIndex === undefined) {
            unattributedRequests += 1;
            continue;
        }
        const bucket = requestsBySegment[startIndex];
        if (bucket) bucket.push(pair);
    }
    return { requestsBySegment, unattributedRequests };
}

function resolveTurnsCoverage({
    totalStarts,
    unattributedRequests,
    isSnapshotComplete,
    isTruncated,
    hasTruncatedModels,
    segments
}: {
    readonly totalStarts: number;
    readonly unattributedRequests: number;
    readonly isSnapshotComplete: boolean;
    readonly isTruncated: boolean;
    readonly hasTruncatedModels: boolean;
    readonly segments: readonly NativeTurnSegment[];
}): NativeTranscriptTurnsEvidence["coverage"] {
    if (!isSnapshotComplete && totalStarts === 0 && unattributedRequests === 0) return "unavailable";
    if (
        isSnapshotComplete &&
        !isTruncated &&
        unattributedRequests === 0 &&
        !hasTruncatedModels &&
        segments.every((segment) => segment.operations.coverage === "observed")
    ) {
        return "observed";
    }
    return "partial";
}

function summarizeTurns(
    validStarts: readonly TurnStartEntry[],
    acceptedRequests: readonly RequestPair[],
    isSnapshotComplete: boolean
): NativeTranscriptTurnsEvidence {
    const visibleCount = Math.min(validStarts.length, MAX_NATIVE_TRANSCRIPT_TURNS);
    const { requestsBySegment, unattributedRequests } = partitionRequestsByStart(validStarts, acceptedRequests, visibleCount);
    const isTruncated = validStarts.length > MAX_NATIVE_TRANSCRIPT_TURNS;
    const segments: NativeTurnSegment[] = [];
    let hasTruncatedModels = false;
    for (const [index, start] of validStarts.slice(0, visibleCount).entries()) {
        const boundary: NativeTurnBoundary = index < validStarts.length - 1 ? "ended_by_next_start" : isSnapshotComplete ? "open" : "unknown";
        const built = buildTurnSegment(start, index, requestsBySegment[index] ?? [], boundary, isSnapshotComplete);
        if (built.hasTruncatedModels) hasTruncatedModels = true;
        segments.push(built.segment);
    }
    const coverage = resolveTurnsCoverage({
        totalStarts: validStarts.length,
        unattributedRequests,
        isSnapshotComplete,
        isTruncated,
        hasTruncatedModels,
        segments
    });
    return {
        coverage,
        totalStarts: validStarts.length,
        truncated: isTruncated,
        unattributedRequests,
        segments
    };
}

class HostEvidenceCollector {
    private readonly versions = new Set<string>();
    private hasDesktopPlatform = false;
    private firstRecordedAt: string | null = null;
    private lastRecordedAt: string | null = null;

    accept(row: Record<string, unknown>): boolean {
        this.hasDesktopPlatform ||= row.clientPlatform === "desktop_app";
        const at = normalizeNativeTranscriptTimestamp(row.timestamp);
        if (at !== null) {
            if (this.firstRecordedAt === null || at < this.firstRecordedAt) this.firstRecordedAt = at;
            if (this.lastRecordedAt === null || at > this.lastRecordedAt) this.lastRecordedAt = at;
        }
        const version = row.version;
        if (typeof version !== "string" || !CLAUDE_TRANSCRIPT_VERSION_PATTERN.test(version) || this.versions.has(version)) return true;
        if (this.versions.size >= MAX_NATIVE_TRANSCRIPT_VERSIONS) return false;
        this.versions.add(version);
        return true;
    }

    summarize() {
        return {
            firstRecordedAt: this.firstRecordedAt,
            lastRecordedAt: this.lastRecordedAt,
            host: {
                entrypoint: "claude-desktop" as const,
                clientPlatform: this.hasDesktopPlatform ? ("desktop_app" as const) : null,
                transcriptVersions: this.versions.values().toArray(),
                desktopAppVersion: null
            }
        };
    }
}

function isMainDesktopRow(row: Record<string, unknown>, sessionId: string): boolean {
    return row.sessionId === sessionId && row.entrypoint === "claude-desktop" && row.isSidechain === false && row.agentId === undefined;
}

/**
A complete scan covers a fixed transcript snapshot. Its observed counts never
claim a complete conversation or completed logical turns. Unknown or malformed
rows and an interrupted scan explicitly reduce coverage. The accumulator keeps
only normalized metadata needed to merge requests and user starts across append
batches; it never retains transcript content.
*/
export class ClaudeNativeTranscriptAccumulator {
    private readonly requestEvidence = new RequestEvidenceCollector();
    private readonly userEvidence = new UserEvidenceCollector();
    private readonly hostEvidence = new HostEvidenceCollector();
    private hasMatchingRows = false;
    private hasCompleteRows = true;
    private rowsRead = 0;
    private rowLimitReached = false;
    private activeStartId: string | null = null;
    private readonly sessionId: string;

    constructor(sessionId: string) {
        this.sessionId = sessionId;
    }

    append(raw: unknown): void {
        if (!isClaudeTranscriptSessionId(this.sessionId)) {
            this.hasCompleteRows = false;
            return;
        }
        if (this.rowLimitReached) return;
        if (this.rowsRead === MAX_NATIVE_TRANSCRIPT_ROWS) {
            this.rowsRead += 1;
            this.rowLimitReached = true;
            this.hasCompleteRows = false;
            return;
        }
        this.rowsRead += 1;
        if (!isRecord(raw) || typeof raw.type !== "string") {
            this.hasCompleteRows = false;
            return;
        }
        if (raw.type !== "assistant" && raw.type !== "user") return;
        if (!isMainDesktopRow(raw, this.sessionId)) {
            this.hasCompleteRows = false;
            return;
        }
        this.hasMatchingRows = true;
        if (!this.hostEvidence.accept(raw)) this.hasCompleteRows = false;
        if (raw.type === "assistant") this.requestEvidence.accept(raw, this.activeStartId);
        else this.activeStartId = this.userEvidence.accept(raw, this.activeStartId);
    }

    appendMany(rows: Iterable<unknown>): void {
        for (const row of rows) {
            this.append(row);
            if (this.rowLimitReached) break;
        }
    }

    summarize(isFileSnapshotComplete = true): NativeTranscriptEvidence {
        if (!isClaudeTranscriptSessionId(this.sessionId) || !this.hasMatchingRows) return unavailableTranscript();
        const isComplete = this.hasCompleteRows && isFileSnapshotComplete;
        const acceptedRequests = this.requestEvidence.acceptedPairs();
        const requests = this.requestEvidence.summarize(isComplete, acceptedRequests);
        const userEvents = this.userEvidence.summarize(isComplete);
        const isSnapshotComplete = requests.coverage === "observed" && userEvents.coverage === "observed";
        const turns = summarizeTurns(this.userEvidence.validStarts(), acceptedRequests, isSnapshotComplete);
        return {
            source: "claude_project_transcript",
            status: isSnapshotComplete ? "observed" : "partial",
            requests,
            userEvents,
            turns,
            ...this.hostEvidence.summarize()
        };
    }
}

export function summarizeClaudeNativeTranscript(rows: Iterable<unknown>, sessionId: string, isComplete = true): NativeTranscriptEvidence {
    const accumulator = new ClaudeNativeTranscriptAccumulator(sessionId);
    accumulator.appendMany(rows);
    return accumulator.summarize(isComplete);
}
