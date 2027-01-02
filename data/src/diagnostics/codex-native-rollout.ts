/**
Incremental, metadata-only Codex rollout adapter producing host-neutral
`NativeTranscriptTurnsEvidence`.

Only explicit `task_started` boundaries, deduplicated `token_count` deltas,
source-confirmed providers/models, and redacted tool-call operation categories
are retained. Never emits prompts, tool names, call IDs, arguments, or outputs,
and never fabricates turns when `session_meta` or canonical identity is absent.
*/
import {
    type ExactCodexTurnModel,
    isRecord,
    MAX_NATIVE_TRANSCRIPT_MODELS_PER_TURN,
    MAX_NATIVE_TRANSCRIPT_ROWS,
    MAX_NATIVE_TRANSCRIPT_TURNS,
    NATIVE_TRANSCRIPT_MODEL_ID_PATTERN,
    NATIVE_TRANSCRIPT_PROVIDER_ID_PATTERN,
    type NativeOperationCategory,
    type NativeTranscriptTurnsEvidence,
    type NativeTurnBoundary,
    type NativeTurnOperationsEvidence,
    type NativeTurnOrigin,
    type NativeTurnSegment,
    normalizeNativeTranscriptTimestamp,
    resolveNativeTranscriptUsageTotals,
    type ScopedCodexTurnDiagnostics,
    scopedCodexTurnDiagnosticsSchema
} from "@simulatorlife/autodev-core";

import { createInvestigationState, foldInvestigationRecord, type InvestigationState } from "./investigation.ts";

const BOUNDED_ID = /^[A-Za-z0-9_.:-]{1,256}$/u;

const EXPLICIT_ORIGINS = new Set<NativeTurnOrigin>(["human", "host_synthetic", "task_notification", "peer", "unknown"]);

const CODEX_TOOL_CATEGORY_BY_NAME = new Map<string, NativeOperationCategory>([
    ["read_file", "file_read"],
    ["read_text_file", "file_read"],
    ["read_media_file", "file_read"],
    ["read_multiple_files", "file_read"],
    ["view_image", "file_read"],
    ["list_directory", "file_read"],
    ["apply_patch", "file_write"],
    ["edit_file", "file_write"],
    ["write_file", "file_write"],
    ["append_file", "file_write"],
    ["create_directory", "file_write"],
    ["move_file", "file_write"],
    ["copy_file", "file_write"],
    ["delete_file", "file_write"],
    ["exec", "shell"],
    ["shell", "shell"],
    ["shell_command", "shell"],
    ["exec_command", "shell"],
    ["write_stdin", "shell"],
    ["bash", "shell"],
    ["grep", "search"],
    ["glob", "search"],
    ["search_files", "search"],
    ["find_files", "search"],
    ["web_search", "web"],
    ["web_fetch", "web"],
    ["spawn_agent", "agent"],
    ["send_input", "agent"],
    ["wait", "agent"],
    ["close_agent", "agent"],
    ["resume_agent", "agent"],
    ["update_plan", "planning"],
    ["request_user_input", "planning"]
]);

type ToolUseEntry = NativeOperationCategory | "conflict";

interface MutableTokenField {
    observedRequests: number;
    tokens: number | null;
}

interface MutableTokenTotals {
    completeRequests: number;
    input: MutableTokenField;
    cacheReadInput: MutableTokenField;
    cacheCreationInput: MutableTokenField;
    output: MutableTokenField;
}

interface CodexTurnSegmentState {
    readonly id: string;
    origin: NativeTurnOrigin;
    startedAt: string | null;
    hasTimestampConflict: boolean;
    firstRequestAt: string | null;
    lastRequestAt: string | null;
    readonly providers: Set<string>;
    confirmedProviderRequests: number;
    readonly models: Set<string>;
    hasTruncatedModels: boolean;
    requests: number;
    successfulRequests: number;
    apiErrorRequests: number;
    unknownOutcomeRequests: number;
    readonly usage: MutableTokenTotals;
    readonly toolUses: Map<string, ToolUseEntry>;
    unidentifiedOperations: number;
}

interface CumulativeTokenCursor {
    hasPrev: boolean;
    total: number | null;
    input: number | null;
    cached: number | null;
    creation: number | null;
    output: number | null;
}

/**
StructuredClone-safe incremental accumulator for one Codex rollout file.
*/
export interface CodexRolloutTurnState {
    rowsRead: number;
    isComplete: boolean;
    hasMeta: boolean;
    hasIdentityConflict: boolean;
    metaThreadId: string | null;
    metaSessionId: string | null;
    defaultOrigin: NativeTurnOrigin;
    defaultProvider: string | null;
    activeModel: string | null;
    activeProvider: string | null;
    activeTurnId: string | null;
    hasUnidentifiedStart: boolean;
    hasConflictingStart: boolean;
    totalStarts: number;
    unattributedRequests: number;
    readonly startsById: Map<string, CodexTurnSegmentState>;
    readonly startOrder: string[];
    readonly cumulative: CumulativeTokenCursor;
}

export interface CodexRolloutIdentityExpectation {
    readonly threadId: string;
    readonly sessionId?: string | undefined;
}

function safeId(value: unknown): string | null {
    return typeof value === "string" && BOUNDED_ID.test(value) ? value : null;
}

function nonNegInt(value: unknown): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function normalizeModelId(value: unknown): string | null {
    return typeof value === "string" && NATIVE_TRANSCRIPT_MODEL_ID_PATTERN.test(value) ? value : null;
}

function normalizeProviderId(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const normalized = value.trim().toLowerCase();
    return NATIVE_TRANSCRIPT_PROVIDER_ID_PATTERN.test(normalized) ? normalized : null;
}

/**
Observe only a context explicitly naming the exact current turn. Never infer from neighboring history.
*/
export function projectExactCodexTurnModel(rows: Iterable<unknown>, turnId: string): ExactCodexTurnModel {
    let model: string | null = null;
    for (const row of rows) {
        if (!isRecord(row)) return { kind: "conflict" };
        if (row.type !== "turn_context" || !isRecord(row.payload) || row.payload.turn_id !== turnId) continue;
        const candidate = normalizeModelId(row.payload.model);
        const explicitProvider = row.payload.model_provider ?? row.payload.provider;
        if (
            candidate === null ||
            normalizeNativeTranscriptTimestamp(row.timestamp) === null ||
            (explicitProvider !== undefined && normalizeProviderId(explicitProvider) !== "openai") ||
            (model !== null && model !== candidate)
        )
            return { kind: "conflict" };
        model = candidate;
    }
    return model === null ? { kind: "none" } : { kind: "model", model };
}

function parseExplicitOrigin(value: unknown): NativeTurnOrigin | null {
    return typeof value === "string" && EXPLICIT_ORIGINS.has(value as NativeTurnOrigin) ? (value as NativeTurnOrigin) : null;
}

function originFromThreadSource(value: unknown): NativeTurnOrigin {
    if (typeof value !== "string") return "unknown";
    const normalized = value.trim().toLowerCase();
    if (normalized === "user") return "human";
    if (normalized === "subagent") return "task_notification";
    if (normalized === "peer") return "peer";
    if (["host_synthetic", "system", "automated"].includes(normalized)) return "host_synthetic";
    return "unknown";
}

function classifyCodexToolName(name: unknown): NativeOperationCategory | null {
    if (typeof name !== "string") return null;
    const normalized = name.trim().toLowerCase();
    if (normalized.length === 0) return null;
    if (normalized === "call_mcp_tool" || normalized.startsWith("mcp__")) return "mcp";
    if (normalized.startsWith("multi_agent")) return "agent";
    return CODEX_TOOL_CATEGORY_BY_NAME.get(normalized) ?? "other";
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

function createMutableTokenField(): MutableTokenField {
    return { observedRequests: 0, tokens: null };
}

function createTurnSegmentState(id: string, origin: NativeTurnOrigin, startedAt: string | null): CodexTurnSegmentState {
    return {
        id,
        origin,
        startedAt,
        hasTimestampConflict: false,
        firstRequestAt: null,
        lastRequestAt: null,
        providers: new Set<string>(),
        confirmedProviderRequests: 0,
        models: new Set<string>(),
        hasTruncatedModels: false,
        requests: 0,
        successfulRequests: 0,
        apiErrorRequests: 0,
        unknownOutcomeRequests: 0,
        usage: {
            completeRequests: 0,
            input: createMutableTokenField(),
            cacheReadInput: createMutableTokenField(),
            cacheCreationInput: createMutableTokenField(),
            output: createMutableTokenField()
        },
        toolUses: new Map<string, ToolUseEntry>(),
        unidentifiedOperations: 0
    };
}

export function createCodexRolloutTurnState(): CodexRolloutTurnState {
    return {
        rowsRead: 0,
        isComplete: true,
        hasMeta: false,
        hasIdentityConflict: false,
        metaThreadId: null,
        metaSessionId: null,
        defaultOrigin: "unknown",
        defaultProvider: null,
        activeModel: null,
        activeProvider: null,
        activeTurnId: null,
        hasUnidentifiedStart: false,
        hasConflictingStart: false,
        totalStarts: 0,
        unattributedRequests: 0,
        startsById: new Map<string, CodexTurnSegmentState>(),
        startOrder: [],
        cumulative: { hasPrev: false, total: null, input: null, cached: null, creation: null, output: null }
    };
}

function unavailableCodexTurns(): NativeTranscriptTurnsEvidence {
    return {
        coverage: "unavailable",
        totalStarts: 0,
        truncated: false,
        unattributedRequests: 0,
        segments: []
    };
}

function applySessionMeta(state: CodexRolloutTurnState, payload: Record<string, unknown>): void {
    const threadId = safeId(payload.id);
    const sessionId = safeId(payload.session_id) ?? threadId;
    if (state.hasMeta) {
        if (threadId !== state.metaThreadId || sessionId !== state.metaSessionId) {
            state.hasIdentityConflict = true;
        }
        return;
    }
    state.hasMeta = true;
    state.metaThreadId = threadId;
    state.metaSessionId = sessionId;
    state.defaultOrigin = originFromThreadSource(payload.thread_source);
    state.defaultProvider = normalizeProviderId(payload.model_provider);
}

function recordModelOnSegment(segment: CodexTurnSegmentState, model: string | null): void {
    if (model === null || segment.models.has(model)) return;
    if (segment.models.size < MAX_NATIVE_TRANSCRIPT_MODELS_PER_TURN) segment.models.add(model);
    else segment.hasTruncatedModels = true;
}

function applyTurnContext(state: CodexRolloutTurnState, payload: Record<string, unknown>): void {
    const model = normalizeModelId(payload.model);
    const provider = normalizeProviderId(payload.model_provider ?? payload.provider);
    if (model !== null) state.activeModel = model;
    if (provider !== null) state.activeProvider = provider;
    if (state.activeTurnId === null) return;
    const segment = state.startsById.get(state.activeTurnId);
    if (segment && model !== null) recordModelOnSegment(segment, model);
}

function applyTaskStarted(state: CodexRolloutTurnState, payload: Record<string, unknown>, at: string | null): void {
    const turnId = safeId(payload.turn_id);
    if (turnId === null) {
        state.hasUnidentifiedStart = true;
        state.activeTurnId = null;
        return;
    }
    const origin = parseExplicitOrigin(payload.turn_origin ?? payload.origin) ?? state.defaultOrigin;
    const existing = state.startsById.get(turnId);
    if (existing) {
        if (existing.origin !== origin) {
            existing.origin = "unknown";
            state.hasConflictingStart = true;
        }
        if (at !== null) {
            if (existing.startedAt === null && !existing.hasTimestampConflict) existing.startedAt = at;
            else if (existing.startedAt !== at) {
                existing.startedAt = null;
                existing.hasTimestampConflict = true;
            }
        }
        return;
    }
    state.totalStarts += 1;
    state.activeTurnId = turnId;
    if (state.startOrder.length >= MAX_NATIVE_TRANSCRIPT_TURNS) return;
    const segment = createTurnSegmentState(turnId, origin, at);
    if (state.activeModel !== null) recordModelOnSegment(segment, state.activeModel);
    state.startsById.set(turnId, segment);
    state.startOrder.push(turnId);
}

interface TokenSample {
    readonly isDuplicate: boolean;
    readonly hasUsageInfo: boolean;
    readonly input: number | null;
    readonly cacheReadInput: number | null;
    readonly cacheCreationInput: number | null;
    readonly output: number | null;
    readonly isInvalidDelta: boolean;
}

function computeDelta(raw: number | null, previous: number | null, isReset: boolean): number | null {
    if (raw === null) return null;
    if (isReset || previous === null) return raw;
    return raw >= previous ? raw - previous : null;
}

function splitInclusiveInput(
    inclusiveInput: number | null,
    cachedInput: number | null,
    creationInput: number | null,
    output: number | null,
    reportedTotal: number | null
): Omit<TokenSample, "isDuplicate" | "hasUsageInfo"> {
    if (inclusiveInput !== null && cachedInput !== null && cachedInput > inclusiveInput) {
        return { input: null, cacheReadInput: null, cacheCreationInput: null, output: null, isInvalidDelta: true };
    }
    const input = inclusiveInput === null || cachedInput === null ? null : inclusiveInput - cachedInput;
    const cacheReadInput = cachedInput;
    const hasConfirmedZeroCreation =
        input !== null && cacheReadInput !== null && output !== null && (reportedTotal === null || reportedTotal === input + cacheReadInput + output);
    const cacheCreationInput = creationInput === null ? (hasConfirmedZeroCreation ? 0 : null) : creationInput;
    return { input, cacheReadInput, cacheCreationInput, output, isInvalidDelta: false };
}

function readTokenSample(cursor: CumulativeTokenCursor, info: Record<string, unknown> | null): TokenSample {
    const totalUsage = info && isRecord(info.total_token_usage) ? info.total_token_usage : null;
    if (totalUsage !== null) {
        const rawTotal = nonNegInt(totalUsage.total_tokens);
        const rawIn = nonNegInt(totalUsage.input_tokens);
        const rawCached = nonNegInt(totalUsage.cached_input_tokens);
        const rawCreate = nonNegInt(totalUsage.cache_creation_input_tokens);
        const rawOut = nonNegInt(totalUsage.output_tokens);
        if (
            cursor.hasPrev &&
            rawTotal === cursor.total &&
            rawIn === cursor.input &&
            rawCached === cursor.cached &&
            rawCreate === cursor.creation &&
            rawOut === cursor.output
        ) {
            return {
                isDuplicate: true,
                hasUsageInfo: true,
                input: null,
                cacheReadInput: null,
                cacheCreationInput: null,
                output: null,
                isInvalidDelta: false
            };
        }
        const isReset =
            cursor.hasPrev &&
            ((rawTotal !== null && cursor.total !== null && rawTotal < cursor.total) ||
                (rawIn !== null && cursor.input !== null && rawIn < cursor.input) ||
                (rawOut !== null && cursor.output !== null && rawOut < cursor.output));
        const deltaIn = computeDelta(rawIn, cursor.input, isReset);
        const deltaCached = computeDelta(rawCached, cursor.cached, isReset);
        const deltaCreate = computeDelta(rawCreate, cursor.creation, isReset);
        const deltaOut = computeDelta(rawOut, cursor.output, isReset);
        const deltaTotal = computeDelta(rawTotal, cursor.total, isReset);
        cursor.hasPrev = true;
        cursor.total = rawTotal;
        cursor.input = rawIn;
        cursor.cached = rawCached;
        cursor.creation = rawCreate;
        cursor.output = rawOut;
        return {
            isDuplicate: false,
            hasUsageInfo: true,
            ...splitInclusiveInput(deltaIn, deltaCached, deltaCreate, deltaOut, deltaTotal)
        };
    }
    const lastUsage = info && isRecord(info.last_token_usage) ? info.last_token_usage : null;
    if (lastUsage !== null) {
        return {
            isDuplicate: false,
            hasUsageInfo: true,
            ...splitInclusiveInput(
                nonNegInt(lastUsage.input_tokens),
                nonNegInt(lastUsage.cached_input_tokens),
                nonNegInt(lastUsage.cache_creation_input_tokens),
                nonNegInt(lastUsage.output_tokens),
                nonNegInt(lastUsage.total_tokens)
            )
        };
    }
    return {
        isDuplicate: false,
        hasUsageInfo: false,
        input: null,
        cacheReadInput: null,
        cacheCreationInput: null,
        output: null,
        isInvalidDelta: false
    };
}

function addTokenField(field: MutableTokenField, value: number | null): void {
    if (value === null) return;
    field.observedRequests += 1;
    if (field.observedRequests === 1) {
        field.tokens = value;
        return;
    }
    if (field.tokens === null) return;
    const next = field.tokens + value;
    field.tokens = Number.isSafeInteger(next) ? next : null;
}

function applyTokenCount(state: CodexRolloutTurnState, payload: Record<string, unknown>, at: string | null): void {
    const info = isRecord(payload.info) ? payload.info : null;
    const sample = readTokenSample(state.cumulative, info);
    if (sample.isDuplicate) return;
    if (sample.isInvalidDelta) state.isComplete = false;
    if (state.activeTurnId === null) {
        state.unattributedRequests += 1;
        return;
    }
    const segment = state.startsById.get(state.activeTurnId);
    if (!segment) return;
    segment.requests += 1;
    if (sample.hasUsageInfo && !sample.isInvalidDelta) segment.successfulRequests += 1;
    else segment.unknownOutcomeRequests += 1;
    segment.firstRequestAt = mergeTimestampMin(segment.firstRequestAt, at);
    segment.lastRequestAt = mergeTimestampMax(segment.lastRequestAt, at);
    recordModelOnSegment(segment, state.activeModel);
    const confirmedProvider = state.activeProvider ?? state.defaultProvider;
    if (confirmedProvider !== null) {
        segment.providers.add(confirmedProvider);
        segment.confirmedProviderRequests += 1;
    }
    addTokenField(segment.usage.input, sample.input);
    addTokenField(segment.usage.cacheReadInput, sample.cacheReadInput);
    addTokenField(segment.usage.cacheCreationInput, sample.cacheCreationInput);
    addTokenField(segment.usage.output, sample.output);
    if (sample.input !== null && sample.cacheReadInput !== null && sample.cacheCreationInput !== null && sample.output !== null) {
        segment.usage.completeRequests += 1;
    }
}

function applyToolCall(state: CodexRolloutTurnState, payload: Record<string, unknown>): void {
    if (state.activeTurnId === null) return;
    const segment = state.startsById.get(state.activeTurnId);
    if (!segment) return;
    const callId = safeId(payload.call_id ?? payload.id);
    const category = classifyCodexToolName(payload.name);
    if (callId === null || category === null) {
        segment.unidentifiedOperations = Math.min(MAX_NATIVE_TRANSCRIPT_ROWS, segment.unidentifiedOperations + 1);
        return;
    }
    const existing = segment.toolUses.get(callId);
    if (existing === undefined) {
        if (segment.toolUses.size < MAX_NATIVE_TRANSCRIPT_ROWS) segment.toolUses.set(callId, category);
        else segment.unidentifiedOperations = Math.min(MAX_NATIVE_TRANSCRIPT_ROWS, segment.unidentifiedOperations + 1);
    } else if (existing !== category) {
        segment.toolUses.set(callId, "conflict");
    }
}

/**
Advance only the cumulative token baseline for records before a task window,
without attributing pre-window starts, requests, or operations to the window.
*/
export function foldCodexRolloutBaselineRecord(state: CodexRolloutTurnState, raw: unknown): void {
    if (!isRecord(raw) || typeof raw.type !== "string" || !isRecord(raw.payload)) return;
    if (raw.type === "session_meta") {
        applySessionMeta(state, raw.payload);
        return;
    }
    if (raw.type === "turn_context") {
        const model = normalizeModelId(raw.payload.model);
        const provider = normalizeProviderId(raw.payload.model_provider ?? raw.payload.provider);
        if (model !== null) state.activeModel = model;
        if (provider !== null) state.activeProvider = provider;
        return;
    }
    if (raw.type !== "event_msg" || raw.payload.type !== "token_count") return;
    const info = isRecord(raw.payload.info) ? raw.payload.info : null;
    readTokenSample(state.cumulative, info);
}

/**
Fold one decoded Codex rollout JSONL line into incremental per-turn state.
*/
export function foldCodexRolloutTurnRecord(state: CodexRolloutTurnState, raw: unknown): void {
    state.rowsRead += 1;
    if (state.rowsRead > MAX_NATIVE_TRANSCRIPT_ROWS) {
        state.isComplete = false;
        return;
    }
    if (!isRecord(raw) || typeof raw.type !== "string") {
        state.isComplete = false;
        return;
    }
    const payload = isRecord(raw.payload) ? raw.payload : null;
    if (payload === null) return;
    const at = normalizeNativeTranscriptTimestamp(raw.timestamp);
    switch (raw.type) {
        case "session_meta": {
            applySessionMeta(state, payload);
            break;
        }
        case "turn_context": {
            applyTurnContext(state, payload);
            break;
        }
        case "event_msg": {
            if (payload.type === "task_started") applyTaskStarted(state, payload, at);
            else if (payload.type === "token_count") applyTokenCount(state, payload, at);
            break;
        }
        case "response_item": {
            if (payload.type === "function_call" || payload.type === "custom_tool_call") applyToolCall(state, payload);
            break;
        }
        default: {
            break;
        }
    }
}

function summarizeSegmentOperations(segment: CodexTurnSegmentState, isSnapshotComplete: boolean): NativeTurnOperationsEvidence {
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
    for (const entry of segment.toolUses.values()) {
        if (entry === "conflict") conflictingOperations += 1;
        else {
            byCategory[entry] += 1;
            totalOperations += 1;
        }
    }
    const unidentifiedOperations = segment.unidentifiedOperations;
    const coverage: NativeTurnOperationsEvidence["coverage"] =
        isSnapshotComplete && conflictingOperations === 0 && unidentifiedOperations === 0
            ? "observed"
            : totalOperations > 0 || conflictingOperations > 0 || unidentifiedOperations > 0 || segment.requests > 0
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

function buildSegment(segment: CodexTurnSegmentState, index: number, boundary: NativeTurnBoundary, isSnapshotComplete: boolean): NativeTurnSegment {
    const fields = [segment.usage.input, segment.usage.cacheReadInput, segment.usage.cacheCreationInput, segment.usage.output];
    const totals = resolveNativeTranscriptUsageTotals({
        fields,
        requestCount: segment.requests,
        completeRequests: segment.usage.completeRequests,
        isComplete: isSnapshotComplete
    });
    const provider =
        segment.requests > 0 && segment.confirmedProviderRequests === segment.requests && segment.providers.size === 1
            ? (segment.providers.values().next().value ?? null)
            : null;
    return {
        index,
        origin: segment.origin,
        boundary,
        startedAt: segment.startedAt,
        firstRequestAt: segment.firstRequestAt,
        lastRequestAt: segment.lastRequestAt,
        provider,
        models: segment.models.values().toArray(),
        requests: segment.requests,
        successfulRequests: segment.successfulRequests,
        apiErrorRequests: segment.apiErrorRequests,
        unknownOutcomeRequests: segment.unknownOutcomeRequests,
        usage: {
            ...totals,
            completeRequests: segment.usage.completeRequests,
            input: { ...segment.usage.input },
            cacheReadInput: { ...segment.usage.cacheReadInput },
            cacheCreationInput: { ...segment.usage.cacheCreationInput },
            output: { ...segment.usage.output }
        },
        operations: summarizeSegmentOperations(segment, isSnapshotComplete)
    };
}

function hasAuthoritativeIdentity(state: CodexRolloutTurnState, expected: CodexRolloutIdentityExpectation | undefined): boolean {
    if (!state.hasMeta || state.metaThreadId === null || state.hasIdentityConflict) return false;
    if (expected === undefined) return true;
    if (state.metaThreadId !== expected.threadId) return false;
    return expected.sessionId === undefined || state.metaSessionId === expected.sessionId;
}

/**
Finalize an incremental Codex rollout state into host-neutral per-turn evidence.
Returns `unavailable` whenever `session_meta` or canonical identity does not match.
*/
export function summarizeCodexRolloutTurnState(
    state: CodexRolloutTurnState,
    expected?: CodexRolloutIdentityExpectation
): NativeTranscriptTurnsEvidence {
    if (!hasAuthoritativeIdentity(state, expected)) return unavailableCodexTurns();
    const isSnapshotComplete = state.isComplete && !state.hasUnidentifiedStart && !state.hasConflictingStart;
    const isTruncated = state.totalStarts > MAX_NATIVE_TRANSCRIPT_TURNS;
    const segments: NativeTurnSegment[] = [];
    let hasTruncatedModels = false;
    for (const [index, turnId] of state.startOrder.entries()) {
        const segmentState = state.startsById.get(turnId);
        if (!segmentState) continue;
        if (segmentState.hasTruncatedModels) hasTruncatedModels = true;
        const boundary: NativeTurnBoundary = index < state.totalStarts - 1 ? "ended_by_next_start" : isSnapshotComplete ? "open" : "unknown";
        segments.push(buildSegment(segmentState, index, boundary, isSnapshotComplete));
    }
    const coverage: NativeTranscriptTurnsEvidence["coverage"] =
        !isSnapshotComplete && state.totalStarts === 0 && state.unattributedRequests === 0
            ? "unavailable"
            : isSnapshotComplete &&
                !isTruncated &&
                !hasTruncatedModels &&
                state.unattributedRequests === 0 &&
                segments.every((segment) => segment.operations.coverage === "observed")
              ? "observed"
              : "partial";
    return {
        coverage,
        totalStarts: state.totalStarts,
        truncated: isTruncated,
        unattributedRequests: state.unattributedRequests,
        segments
    };
}

/**
Pure single-pass summary over decoded Codex rollout rows for one expected thread/session.
*/
export function summarizeCodexRolloutTurns(
    rows: Iterable<unknown>,
    expected?: CodexRolloutIdentityExpectation,
    isComplete = true
): NativeTranscriptTurnsEvidence {
    const state = createCodexRolloutTurnState();
    state.isComplete = isComplete;
    for (const raw of rows) foldCodexRolloutTurnRecord(state, raw);
    return summarizeCodexRolloutTurnState(state, expected);
}

/**
The caller must prove a fresh worker's exact physical transcript identity
independently of its contents. This fold does not authorize a file read or
infer identity from a filename, task timestamp, or provider/model.
*/
interface ScopedCodexRolloutExpectation {
    readonly threadId: string;
    readonly sessionId: string;
    readonly cwd: string;
    readonly startExclusive: string;
    readonly endExclusive: string;
    readonly freshSession: true;
}

function unavailableScopedCodexTurn(): ScopedCodexTurnDiagnostics {
    return { coverage: "unavailable", metrics: null };
}

/**
The ordinary operator adapter accepts resets and last-only samples. With a
fresh scoped session we can count only a complete, monotonic cumulative
series: a missing component or reset would make its baseline ambiguous.
The existing fold remains the sole delta/operation accumulator.
*/
function hasScopedCumulativeBaseline(state: CodexRolloutTurnState, payload: Record<string, unknown>): boolean {
    const info = isRecord(payload.info) ? payload.info : null;
    const usage = info && isRecord(info.total_token_usage) ? info.total_token_usage : null;
    if (!usage) return false;
    const input = nonNegInt(usage.input_tokens);
    const cached = nonNegInt(usage.cached_input_tokens);
    const output = nonNegInt(usage.output_tokens);
    const total = nonNegInt(usage.total_tokens);
    const creation = usage.cache_creation_input_tokens === undefined ? null : nonNegInt(usage.cache_creation_input_tokens);
    if (
        input === null ||
        cached === null ||
        output === null ||
        total === null ||
        (creation === null && usage.cache_creation_input_tokens !== undefined) ||
        // Native Codex also emits cache_write_input_tokens. Zero is compatible
        // with the existing token projection; nonzero or malformed values
        // have no verified accounting law here and must not become zero.
        (usage.cache_write_input_tokens !== undefined && (usage.cache_write_input_tokens !== 0 || (creation !== null && creation !== 0))) ||
        cached > input ||
        total !== input + output + (creation ?? 0)
    )
        return false;
    const previous = state.cumulative;
    return (
        !previous.hasPrev ||
        (previous.input !== null &&
            previous.cached !== null &&
            previous.output !== null &&
            previous.total !== null &&
            input >= previous.input &&
            cached >= previous.cached &&
            output >= previous.output &&
            total >= previous.total &&
            (creation === null ? previous.creation === null : previous.creation !== null && creation >= previous.creation))
    );
}

type ScopedCodexRow = Readonly<{ raw: Record<string, unknown>; type: string; payload: Record<string, unknown>; at: string }>;

type ScopedTurnWindow =
    | Readonly<{ stage: "waiting" }>
    | Readonly<{ stage: "complete"; id: string }>
    | { readonly stage: "active"; readonly id: string; readonly startedAt: string; lastMetricAt: string | null };

function parseScopedCodexRow(raw: unknown, previousAt: string | null): ScopedCodexRow | null {
    if (!isRecord(raw) || typeof raw.type !== "string" || !isRecord(raw.payload)) return null;
    const at = normalizeNativeTranscriptTimestamp(raw.timestamp);
    if (at === null || (previousAt !== null && at < previousAt)) return null;
    return { raw, type: raw.type, payload: raw.payload, at };
}

function hasScopedRolloutHeader(row: ScopedCodexRow, expected: ScopedCodexRolloutExpectation): boolean {
    const { type, payload, at } = row;
    const { threadId, sessionId, cwd, startExclusive, endExclusive } = expected;
    // The native payload timestamp is session creation, whereas the outer
    // envelope is emitted when its rollout materializes (often on the first
    // prompt). Both must be within the authorized task, in that order.
    const createdAt = payload.timestamp === undefined ? at : normalizeNativeTranscriptTimestamp(payload.timestamp);
    // A genuine first header may omit session_id only when the expected
    // canonical session and thread are the same identity.
    return (
        type === "session_meta" &&
        at > startExclusive &&
        at < endExclusive &&
        payload.id === threadId &&
        (payload.session_id === undefined ? threadId : payload.session_id) === sessionId &&
        payload.cwd === cwd &&
        createdAt !== null &&
        createdAt > startExclusive &&
        createdAt <= at
    );
}

/**
Verify the first decoded record before the scoped reader may touch its body.
*/
export function hasMatchingScopedCodexRolloutHeader(raw: unknown, expected: ScopedCodexRolloutExpectation): boolean {
    const row = parseScopedCodexRow(raw, null);
    return row !== null && hasValidScopedExpectation(expected) && hasScopedRolloutHeader(row, expected);
}

function isScopedRolloutIdentityConsistent(row: ScopedCodexRow, expected: ScopedCodexRolloutExpectation): boolean {
    return (
        row.at > expected.startExclusive &&
        row.at < expected.endExclusive &&
        (row.payload.session_id === undefined || row.payload.session_id === expected.sessionId) &&
        (row.payload.thread_id === undefined || row.payload.thread_id === expected.threadId)
    );
}

function finishScopedTurn(window: ScopedTurnWindow, row: ScopedCodexRow): ScopedTurnWindow | null {
    if (
        window.stage !== "active" ||
        row.payload.turn_id !== window.id ||
        (row.payload.error !== undefined && row.payload.error !== null) ||
        row.at <= window.startedAt ||
        (window.lastMetricAt !== null && row.at <= window.lastMetricAt)
    )
        return null;
    return { stage: "complete", id: window.id };
}

function foldScopedTurnRow(
    state: CodexRolloutTurnState,
    investigation: InvestigationState,
    window: ScopedTurnWindow,
    row: ScopedCodexRow
): ScopedTurnWindow | null {
    const { raw, payload, at, type } = row;
    const event = type === "event_msg" ? payload.type : null;
    if (event === "turn_aborted") return null;
    if (event === "task_started") {
        const id = safeId(payload.turn_id);
        if (id === null || window.stage !== "waiting") return null;
        foldCodexRolloutTurnRecord(state, raw);
        return { stage: "active", id, startedAt: at, lastMetricAt: null };
    }
    if (event === "task_complete") return finishScopedTurn(window, row);
    const id = window.stage === "waiting" ? null : window.id;
    if (payload.turn_id !== undefined && payload.turn_id !== id) return null;
    if (window.stage === "active") foldInvestigationRecord(investigation, type, at, payload);
    const isMetric =
        event === "token_count" || (type === "response_item" && (payload.type === "function_call" || payload.type === "custom_tool_call"));
    if (!isMetric) return window;
    if (window.stage !== "active" || at <= window.startedAt) return null;
    if (event === "token_count" && !hasScopedCumulativeBaseline(state, payload)) return null;
    window.lastMetricAt = at;
    foldCodexRolloutTurnRecord(state, raw);
    return window;
}

function hasValidScopedExpectation(expected: ScopedCodexRolloutExpectation): boolean {
    const { threadId, sessionId, cwd, startExclusive, endExclusive } = expected;
    return (
        expected.freshSession === true &&
        cwd.length > 0 &&
        startExclusive < endExclusive &&
        safeId(threadId) === threadId &&
        safeId(sessionId) === sessionId &&
        normalizeNativeTranscriptTimestamp(startExclusive) === startExclusive &&
        normalizeNativeTranscriptTimestamp(endExclusive) === endExclusive
    );
}

/**
Conservative first scoped projection. Admit one complete fresh-session turn,
strictly inside the verified journal interval. Do not reuse the permissive
operator time-window baseline: preceding usage or turns contradict freshness.
Rows after the exclusive end do not reach the accumulator. All decoded rows
must be placeable in monotone source order, within the fixed row budget.
A physical reader must independently establish the full snapshot and identity.
*/
export function summarizeScopedCodexRolloutTurn(
    rows: Iterable<unknown>,
    expected: ScopedCodexRolloutExpectation,
    isComplete: boolean
): ScopedCodexTurnDiagnostics {
    if (!isComplete || !hasValidScopedExpectation(expected)) return unavailableScopedCodexTurn();
    const state = createCodexRolloutTurnState();
    const investigation = createInvestigationState(expected.cwd);
    let rowsRead = 0;
    let previousAt: string | null = null;
    let window: ScopedTurnWindow = { stage: "waiting" };
    for (const raw of rows) {
        if (++rowsRead > MAX_NATIVE_TRANSCRIPT_ROWS) return unavailableScopedCodexTurn();
        const row = parseScopedCodexRow(raw, previousAt);
        if (row === null) return unavailableScopedCodexTurn();
        previousAt = row.at;
        if (rowsRead === 1) {
            if (!hasScopedRolloutHeader(row, expected)) return unavailableScopedCodexTurn();
            foldCodexRolloutBaselineRecord(state, raw);
            continue;
        }
        // A second header is ambiguous even if it lies beyond the interval.
        if (row.type === "session_meta") return unavailableScopedCodexTurn();
        if (row.at > expected.endExclusive) continue;
        if (!isScopedRolloutIdentityConsistent(row, expected)) return unavailableScopedCodexTurn();
        const next = foldScopedTurnRow(state, investigation, window, row);
        if (next === null) return unavailableScopedCodexTurn();
        window = next;
    }
    if (window.stage !== "complete") return unavailableScopedCodexTurn();
    return projectScopedNumericEvidence(state, investigation, expected);
}

function projectScopedNumericEvidence(
    state: CodexRolloutTurnState,
    investigation: InvestigationState,
    expected: ScopedCodexRolloutExpectation
): ScopedCodexTurnDiagnostics {
    const result = summarizeCodexRolloutTurnState(state, expected);
    const segment = result.segments[0];
    if (!segment || result.totalStarts !== 1 || result.unattributedRequests !== 0 || result.truncated || !state.isComplete)
        return unavailableScopedCodexTurn();
    const metrics = {
        requests: segment.requests,
        successfulRequests: segment.successfulRequests,
        apiErrorRequests: segment.apiErrorRequests,
        unknownOutcomeRequests: segment.unknownOutcomeRequests,
        usage: segment.usage,
        operations: segment.operations,
        investigation: investigation.counts
    };
    const evidence = scopedCodexTurnDiagnosticsSchema.safeParse({
        coverage: metrics.usage.coverage === "observed" && metrics.operations.coverage === "observed" ? "observed" : "partial",
        metrics
    });
    return evidence.success ? evidence.data : unavailableScopedCodexTurn();
}
