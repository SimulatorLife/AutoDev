/**
Summarize only allowlisted metadata from decoded Claude Desktop transcript
rows for one already-authorized exact session. This pure reader neither
opens files nor returns request identifiers, prompts, tool names or payloads.
*/
import {
    CLAUDE_TRANSCRIPT_VERSION_PATTERN,
    isRecord,
    MAX_NATIVE_TRANSCRIPT_ROWS,
    MAX_NATIVE_TRANSCRIPT_VERSIONS,
    type NativeTranscriptEvidence,
    normalizeNativeTranscriptTimestamp,
    resolveNativeTranscriptUsageTotals
} from "@simulatorlife/autodev-core";

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export function isClaudeTranscriptSessionId(value: string): boolean {
    return SESSION_UUID.test(value);
}
const BOUNDED_ID = /^[A-Za-z0-9_-]{1,256}$/u;
const MODEL_ID = /^[A-Za-z0-9_.:/-]{1,128}$/u;
const TERMINAL_STOP_REASONS = new Set(["end_turn", "tool_use", "max_tokens", "stop_sequence", "pause_turn", "refusal"]);
const TOKEN_FIELDS = {
    input: "input_tokens",
    cacheReadInput: "cache_read_input_tokens",
    cacheCreationInput: "cache_creation_input_tokens",
    output: "output_tokens"
} as const;
type TokenField = keyof typeof TOKEN_FIELDS;
type RequestUsage = Record<TokenField, number | null>;
type UserEventKind = "toolResultContinuations" | "humanStarts" | "hostSyntheticStarts" | "taskNotificationStarts" | "peerStarts" | "unknownStarts";

interface RequestObservation {
    readonly usage: RequestUsage;
    readonly stopReason: string | null;
    readonly apiError: boolean | null;
    readonly model: string | null;
}

interface RequestPair {
    readonly requestId: string;
    readonly messageId: string;
    observation: RequestObservation;
    conflict: boolean;
}

function safeId(value: unknown): string | null {
    return typeof value === "string" && BOUNDED_ID.test(value) ? value : null;
}

function tokenCount(value: unknown): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function readRequestObservation(row: Record<string, unknown>, message: Record<string, unknown>): RequestObservation {
    const rawUsage = isRecord(message.usage) ? message.usage : {};
    const usage = Object.fromEntries(
        Object.entries(TOKEN_FIELDS).map(([field, nativeField]) => [field, tokenCount(rawUsage[nativeField])])
    ) as RequestUsage;
    const stopReason = typeof message.stop_reason === "string" && TERMINAL_STOP_REASONS.has(message.stop_reason) ? message.stop_reason : null;
    return {
        usage,
        stopReason,
        apiError: typeof row.isApiErrorMessage === "boolean" ? row.isApiErrorMessage : stopReason === null ? null : false,
        model: typeof message.model === "string" && MODEL_ID.test(message.model) ? message.model : null
    };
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
        model: merge(previous.model, next.model)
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

function unavailableTranscript(): NativeTranscriptEvidence {
    return {
        source: "claude_project_transcript",
        status: "unavailable",
        firstRecordedAt: null,
        lastRecordedAt: null,
        requests: null,
        userEvents: null,
        host: null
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

    accept(row: Record<string, unknown>): void {
        this.assistantRows += 1;
        const message = isRecord(row.message) ? row.message : null;
        const requestId = safeId(row.requestId);
        const messageId = safeId(message?.id);
        if (message === null || requestId === null || messageId === null) {
            this.unidentifiedRows += 1;
            return;
        }
        const key = JSON.stringify([requestId, messageId]);
        const observation = readRequestObservation(row, message);
        const previous = this.pairs.get(key);
        if (previous) {
            this.repeatedRequestRows += 1;
            mergeRequestObservation(previous, observation);
        } else {
            recordIdentity(this.requestIds, requestId, messageId);
            recordIdentity(this.messageIds, messageId, requestId);
            this.pairs.set(key, { requestId, messageId, observation, conflict: false });
        }
    }

    summarize(isComplete: boolean) {
        const accepted = this.pairs
            .values()
            .filter(
                ({ conflict, requestId, messageId }) =>
                    !conflict && this.requestIds.get(requestId)?.size === 1 && this.messageIds.get(messageId)?.size === 1
            )
            .toArray();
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
    private userRows = 0;
    private unidentifiedRows = 0;
    private repeatedUserRows = 0;

    accept(row: Record<string, unknown>): void {
        this.userRows += 1;
        const id = safeId(row.uuid);
        const message = isRecord(row.message) ? row.message : null;
        if (id === null || message === null || (!Array.isArray(message.content) && typeof message.content !== "string")) {
            this.unidentifiedRows += 1;
            return;
        }
        const kind = readUserEvent(row, message);
        const previous = this.events.get(id);
        if (previous === undefined) {
            this.events.set(id, kind);
        } else {
            this.repeatedUserRows += 1;
            if (previous !== kind) this.conflictingUsers.add(id);
        }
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
rows and an interrupted scan explicitly reduce coverage.
*/
export function summarizeClaudeNativeTranscript(rows: Iterable<unknown>, sessionId: string, isComplete = true): NativeTranscriptEvidence {
    if (!isClaudeTranscriptSessionId(sessionId)) return unavailableTranscript();
    const requestEvidence = new RequestEvidenceCollector();
    const userEvidence = new UserEvidenceCollector();
    const hostEvidence = new HostEvidenceCollector();
    let hasMatchingRows = false;
    let rowsRead = 0;
    for (const raw of rows) {
        rowsRead += 1;
        if (rowsRead > MAX_NATIVE_TRANSCRIPT_ROWS) {
            isComplete = false;
            break;
        }
        if (!isRecord(raw) || typeof raw.type !== "string") {
            isComplete = false;
            continue;
        }
        if (raw.type !== "assistant" && raw.type !== "user") continue;
        if (!isMainDesktopRow(raw, sessionId)) {
            isComplete = false;
            continue;
        }
        hasMatchingRows = true;
        if (!hostEvidence.accept(raw)) isComplete = false;
        if (raw.type === "assistant") requestEvidence.accept(raw);
        else userEvidence.accept(raw);
    }
    if (!hasMatchingRows) return unavailableTranscript();
    const requests = requestEvidence.summarize(isComplete);
    const userEvents = userEvidence.summarize(isComplete);
    return {
        source: "claude_project_transcript",
        status: requests.coverage === "observed" && userEvents.coverage === "observed" ? "observed" : "partial",
        requests,
        userEvents,
        ...hostEvidence.summarize()
    };
}
