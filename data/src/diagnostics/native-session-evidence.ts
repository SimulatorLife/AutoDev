/**
Native lifecycle evidence from the existing rotated router event log.
*/
import { statSync } from "node:fs";

import {
    type ClientSurface,
    isAntigravitySessionClient,
    isCodexNativeSessionClient,
    isCodexNativeThreadId,
    isNativeSessionClient,
    isNativeSessionEvent,
    isRecord,
    MAX_NATIVE_TRANSCRIPT_ROWS,
    MAX_NATIVE_TRANSCRIPT_TURNS,
    mergeNativeWorkspaceObservation,
    type NativeInvocationBoundary,
    type NativeInvocationEvidence,
    type NativeInvocationMarker,
    nativeInvocationMarkerSchema,
    type NativeOperationCategory,
    nativeOperationCategorySchema,
    type NativeSessionEvidence,
    safeAutoDevelopmentSessionId
} from "@simulatorlife/autodev-core";

import { type AppendedLinesCursor, fileIdentity, readAppendedLines } from "../files/appended-lines.ts";
import { routerLogFiles } from "./router-events.ts";

const MAX_LOG_FILES = 4;
const NATIVE_LOG_SERIES_LIMIT = 8;
const OBSERVED_LABEL_PATTERN = /^[A-Za-z0-9_.:/-]{1,128}$/u;
const ROLE_PATTERN = /^[a-z0-9-]{1,64}$/u;
const WORKSPACE_NAME_PATTERN = /^[A-Za-z0-9_. -]{1,128}$/u;
const NATIVE_EVENT_KEY_SEPARATOR = "\0";

export interface ObservedNativeSession extends NativeSessionEvidence {
    readonly id: string;
    readonly clientSurface: ClientSurface;
}

interface ParsedNativeEvent {
    readonly id: string;
    readonly client: ClientSurface;
    readonly event: "start" | "prompt" | "stop" | "end" | "tool_start" | "tool_stop";
    readonly at: string;
    readonly provider: string | null;
    readonly model: string | null;
    readonly role?: string;
    readonly workspace: string | null;
    readonly workspaceBindingObserved?: true;
    readonly turnBoundary?: NativeInvocationMarker;
    readonly operationCategory?: NativeOperationCategory;
    readonly hasIncompleteInvocationMetadata?: true;
}

interface MutableInvocationSegment {
    readonly index: number;
    boundary: NativeInvocationBoundary;
    readonly startedAt: string;
    endedAt: string | null;
    model: string | null;
}

interface MutableInvocationOperations {
    totalOperations: number;
    unidentifiedOperations: number;
    truncated: boolean;
    isPartial: boolean;
    hasEvents: boolean;
    readonly byCategory: Record<NativeOperationCategory, number>;
    readonly pendingByCategory: Record<NativeOperationCategory, number>;
}

interface MutableInvocationEvidence {
    totalStarts: number;
    unmatchedEnds: number;
    truncated: boolean;
    isPartial: boolean;
    segments: MutableInvocationSegment[];
    active: MutableInvocationSegment | null;
    operations: MutableInvocationOperations;
}

interface CachedNativeLog {
    readonly cursor: AppendedLinesCursor;
    readonly events: readonly ParsedNativeEvent[];
}

const nativeLogCache = new Map<string, Map<string, CachedNativeLog>>();

function parseAntigravityInvocationMetadata(
    raw: Readonly<Record<string, unknown>>,
    event: ParsedNativeEvent["event"]
): Pick<ParsedNativeEvent, "turnBoundary" | "operationCategory" | "hasIncompleteInvocationMetadata"> {
    // A stop with no boundary is the end of the whole turn, not of a model call.
    if (event === "stop" && raw.turnBoundary === undefined && raw.operationCategory === undefined) return {};
    if (event === "prompt" || event === "stop") {
        const marker = nativeInvocationMarkerSchema.safeParse(raw.turnBoundary);
        const expectedMarker = event === "prompt" ? "invocation_start" : "invocation_end";
        if (marker.success && marker.data === expectedMarker && raw.operationCategory === undefined) {
            return { turnBoundary: marker.data };
        }
        return { hasIncompleteInvocationMetadata: true };
    }
    if (event === "tool_start" || event === "tool_stop") {
        const category = nativeOperationCategorySchema.safeParse(raw.operationCategory);
        if (category.success && raw.turnBoundary === undefined) return { operationCategory: category.data };
        return { hasIncompleteInvocationMetadata: true };
    }
    if (raw.turnBoundary === undefined && raw.operationCategory === undefined) return {};
    return { hasIncompleteInvocationMetadata: true };
}

function hasChatgptWorkspaceBinding(
    raw: Readonly<Record<string, unknown>>,
    client: ClientSurface,
    event: ParsedNativeEvent["event"],
    workspace: string | null
): boolean {
    return (
        client === "chatgpt" &&
        (event === "tool_start" || event === "tool_stop") &&
        raw.workspaceBindingObserved === true &&
        (raw.workspace === null || workspace !== null)
    );
}

function nativeEvent(line: string): ParsedNativeEvent | null {
    if (!line.includes('"phase":"native_session"')) return null;
    try {
        const raw: unknown = JSON.parse(line);
        if (!isRecord(raw) || raw.schema !== "autodev-router-event-v1" || raw.phase !== "native_session" || raw.origin !== "native_session")
            return null;
        const client = raw.clientSurface;
        if (!isNativeSessionClient(client)) return null;
        const id = safeAutoDevelopmentSessionId(raw.thread);
        if (id === null) return null;
        const isCodex = isCodexNativeSessionClient(client);
        if (isCodex ? !isCodexNativeThreadId(id) : !id.startsWith(`native:${client}:`)) return null;
        const event = raw.outcome;
        if (!isNativeSessionEvent(event) || typeof raw.timestamp !== "string" || !Number.isFinite(Date.parse(raw.timestamp))) return null;
        if (isCodex && (event === "tool_start" || event === "tool_stop" || raw.model !== null || (raw.provider !== "codex" && raw.provider !== null)))
            return null;
        const at = new Date(raw.timestamp).toISOString();
        const provider = typeof raw.provider === "string" && OBSERVED_LABEL_PATTERN.test(raw.provider) ? raw.provider : null;
        const model = typeof raw.model === "string" && OBSERVED_LABEL_PATTERN.test(raw.model) ? raw.model : null;
        const workspace = typeof raw.workspace === "string" && WORKSPACE_NAME_PATTERN.test(raw.workspace) ? raw.workspace : null;
        const invocationMetadata = isAntigravitySessionClient(client) ? parseAntigravityInvocationMetadata(raw, event) : {};
        return {
            id,
            client,
            event,
            at,
            provider,
            model,
            ...(typeof raw.role === "string" && ROLE_PATTERN.test(raw.role) && { role: raw.role }),
            workspace,
            ...invocationMetadata,
            ...(hasChatgptWorkspaceBinding(raw, client, event, workspace) && {
                workspaceBindingObserved: true as const
            })
        };
    } catch {
        return null;
    }
}

function readNativeLogEvents(
    file: string,
    previous: ReadonlyMap<string, CachedNativeLog>,
    next: Map<string, CachedNativeLog>
): readonly ParsedNativeEvent[] {
    let cached: CachedNativeLog | undefined;
    try {
        cached = previous.get(fileIdentity(statSync(file)));
    } catch {
        return [];
    }
    const appended: ParsedNativeEvent[] = [];
    const read = readAppendedLines(file, cached?.cursor ?? null, (line) => {
        const parsed = nativeEvent(line);
        if (parsed) appended.push(parsed);
    });
    if (!read) return [];
    const events = cached && read.wasResumed ? (appended.length > 0 ? [...cached.events, ...appended] : cached.events) : appended;
    next.set(read.cursor.identity, { cursor: read.cursor, events });
    if (read.tail === null) return events;
    const tail = nativeEvent(read.tail);
    return tail ? [...events, tail] : events;
}

/**
A bounded historical window across the rotated router event logs (never
truncated to a 1 MiB tail). Distinguishes first observation from explicit
session creation (`startedAt` stays null when only tool activity was observed).
*/
interface MutableObservedNativeSession {
    id: string;
    clientSurface: ClientSurface;
    firstObservedAt: string;
    startedAt: string | null;
    lastObservedAt: string;
    endedAt: string | null;
    lastEvent: string;
    provider: string | null;
    model: string | null;
    role?: string;
    workspace: string | null;
    workspaceBindingObserved?: true;
    workspaceHistory: string[];
    invocationEvidence: MutableInvocationEvidence | null;
}

function createInvocationEvidence(): MutableInvocationEvidence {
    return {
        totalStarts: 0,
        unmatchedEnds: 0,
        truncated: false,
        isPartial: false,
        segments: [],
        active: null,
        operations: {
            totalOperations: 0,
            unidentifiedOperations: 0,
            truncated: false,
            isPartial: false,
            hasEvents: false,
            byCategory: emptyOperationCategories(),
            pendingByCategory: emptyOperationCategories()
        }
    };
}

function emptyOperationCategories(): Record<NativeOperationCategory, number> {
    return {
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
}

function incrementBounded(value: number): number {
    return Math.min(MAX_NATIVE_TRANSCRIPT_ROWS, value + 1);
}

function applyNativeInvocationEvent(session: MutableObservedNativeSession, observed: ParsedNativeEvent): void {
    if (
        !isAntigravitySessionClient(observed.client) ||
        (observed.turnBoundary === undefined && observed.operationCategory === undefined && observed.hasIncompleteInvocationMetadata !== true)
    )
        return;
    const evidence = (session.invocationEvidence ??= createInvocationEvidence());
    if (observed.hasIncompleteInvocationMetadata) evidence.isPartial = true;

    if (observed.turnBoundary === "invocation_start") {
        evidence.totalStarts = incrementBounded(evidence.totalStarts);
        if (evidence.active) {
            evidence.active.boundary = "ended_by_next_invocation";
            evidence.isPartial = true;
        }
        if (evidence.segments.length >= MAX_NATIVE_TRANSCRIPT_TURNS || evidence.totalStarts >= MAX_NATIVE_TRANSCRIPT_ROWS) {
            evidence.truncated = true;
            evidence.isPartial = true;
            evidence.active = null;
            return;
        }
        const segment: MutableInvocationSegment = {
            index: evidence.segments.length,
            boundary: "open",
            startedAt: observed.at,
            endedAt: null,
            model: observed.model
        };
        evidence.segments.push(segment);
        evidence.active = segment;
        return;
    }

    if (observed.turnBoundary === "invocation_end") {
        if (!evidence.active) {
            evidence.unmatchedEnds = incrementBounded(evidence.unmatchedEnds);
            evidence.isPartial = true;
            return;
        }
        evidence.active.boundary = "ended_by_post_invocation";
        evidence.active.endedAt = observed.at;
        evidence.active.model ??= observed.model;
        evidence.active = null;
        return;
    }

    if (observed.event !== "tool_start" && observed.event !== "tool_stop") return;
    const operations = evidence.operations;
    operations.hasEvents = true;
    if (observed.operationCategory === undefined) {
        operations.isPartial = true;
        operations.unidentifiedOperations = incrementBounded(operations.unidentifiedOperations);
        return;
    }
    if (observed.event === "tool_start") {
        if (operations.totalOperations >= MAX_NATIVE_TRANSCRIPT_ROWS) {
            operations.truncated = true;
            operations.isPartial = true;
            return;
        }
        operations.totalOperations += 1;
        operations.byCategory[observed.operationCategory] += 1;
        operations.pendingByCategory[observed.operationCategory] = incrementBounded(operations.pendingByCategory[observed.operationCategory]);
        return;
    }
    if (operations.pendingByCategory[observed.operationCategory] === 0) operations.isPartial = true;
    else operations.pendingByCategory[observed.operationCategory] -= 1;
}

function hasPendingNativeOperations(operations: MutableInvocationOperations): boolean {
    return Object.values(operations.pendingByCategory).some((count) => count > 0);
}

function nativeOperationCoverage(operations: MutableInvocationOperations): NativeInvocationEvidence["operations"]["coverage"] {
    if (!operations.hasEvents) return "unavailable";
    const hasIncompleteOperations = operations.isPartial || operations.truncated || hasPendingNativeOperations(operations);
    return hasIncompleteOperations ? "partial" : "observed";
}

function hasObservedInvocationActivity(state: MutableInvocationEvidence): boolean {
    return state.totalStarts > 0 || state.unmatchedEnds > 0 || state.operations.hasEvents || state.isPartial;
}

function hasCompleteInvocationEvidence(state: MutableInvocationEvidence, hasObservedActivity: boolean): boolean {
    return (
        hasObservedActivity &&
        state.isPartial === false &&
        state.truncated === false &&
        state.unmatchedEnds === 0 &&
        state.segments.every((segment) => segment.boundary === "ended_by_post_invocation")
    );
}

function summarizeInvocationEvidence(state: MutableInvocationEvidence | null): NativeInvocationEvidence | undefined {
    return state === null ? undefined : buildInvocationEvidence(state);
}

function buildInvocationEvidence(state: MutableInvocationEvidence): NativeInvocationEvidence {
    const segments: NativeInvocationEvidence["segments"] = state.segments.map((segment) => ({
        index: segment.index,
        boundary: segment.boundary,
        startedAt: segment.startedAt,
        endedAt: segment.endedAt,
        model: segment.model
    }));
    const hasObservedActivity = hasObservedInvocationActivity(state);
    const isComplete = hasCompleteInvocationEvidence(state, hasObservedActivity);
    const operations: NativeInvocationEvidence["operations"] = {
        coverage: nativeOperationCoverage(state.operations),
        totalOperations: state.operations.totalOperations,
        conflictingOperations: 0,
        unidentifiedOperations: state.operations.unidentifiedOperations,
        byCategory: { ...state.operations.byCategory }
    };
    return {
        source: "antigravity_hooks",
        coverage: hasObservedActivity ? (isComplete ? "observed" : "partial") : "unavailable",
        totalStarts: state.totalStarts,
        unmatchedEnds: state.unmatchedEnds,
        truncated: state.truncated || state.operations.truncated,
        operations,
        segments
    };
}

function applyObservedNativeEvent(sessions: Map<string, MutableObservedNativeSession>, observed: ParsedNativeEvent): void {
    const previousSession = sessions.get(observed.id);
    const firstObservedAt =
        previousSession === undefined || observed.at < previousSession.firstObservedAt ? observed.at : previousSession.firstObservedAt;
    const workspaceHistory = previousSession ? [...previousSession.workspaceHistory] : [];
    if (observed.workspace && !workspaceHistory.includes(observed.workspace)) {
        workspaceHistory.push(observed.workspace);
    }
    if (previousSession && observed.at < previousSession.lastObservedAt) {
        previousSession.firstObservedAt = firstObservedAt;
        previousSession.workspaceHistory = workspaceHistory;
        return;
    }
    const isOpening = observed.event === "start";
    const isResumed = observed.event === "prompt";
    const endedAt = observed.event === "end" ? observed.at : isOpening || isResumed ? null : (previousSession?.endedAt ?? null);
    const role = observed.role ?? previousSession?.role;
    const nextSession: MutableObservedNativeSession = {
        id: observed.id,
        clientSurface: observed.client,
        firstObservedAt,
        startedAt: isOpening ? observed.at : (previousSession?.startedAt ?? null),
        lastObservedAt: observed.at,
        endedAt,
        lastEvent: observed.event,
        provider: isCodexNativeSessionClient(observed.client) ? observed.provider : (observed.provider ?? previousSession?.provider ?? null),
        model: observed.model ?? previousSession?.model ?? null,
        ...(role && { role }),
        ...mergeNativeWorkspaceObservation(previousSession, observed),
        workspaceHistory,
        invocationEvidence: previousSession?.invocationEvidence ?? null
    };
    applyNativeInvocationEvent(nextSession, observed);
    sessions.set(observed.id, nextSession);
}

interface InvocationEventDeduplication {
    readonly seen: Set<string>;
    didReachLimit: boolean;
}

function hasInvocationData(observed: ParsedNativeEvent): boolean {
    return (
        isAntigravitySessionClient(observed.client) &&
        (observed.turnBoundary !== undefined || observed.operationCategory !== undefined || observed.hasIncompleteInvocationMetadata === true)
    );
}

function invocationEventKey(observed: ParsedNativeEvent): string {
    return [
        observed.id,
        observed.event,
        observed.at,
        observed.turnBoundary ?? "",
        observed.operationCategory ?? "",
        observed.model ?? "",
        observed.hasIncompleteInvocationMetadata ? "incomplete" : ""
    ].join(NATIVE_EVENT_KEY_SEPARATOR);
}

function markDuplicateInvocationEvent(sessions: Map<string, MutableObservedNativeSession>, observed: ParsedNativeEvent): void {
    const evidence = sessions.get(observed.id)?.invocationEvidence;
    if (evidence === null || evidence === undefined) return;
    evidence.isPartial = true;
    if (observed.event === "tool_start" || observed.event === "tool_stop") evidence.operations.isPartial = true;
}

function shouldSkipDuplicateInvocationEvent(
    observed: ParsedNativeEvent,
    deduplication: InvocationEventDeduplication,
    sessions: Map<string, MutableObservedNativeSession>
): boolean {
    if (!hasInvocationData(observed)) return false;
    const key = invocationEventKey(observed);
    if (deduplication.seen.has(key)) {
        markDuplicateInvocationEvent(sessions, observed);
        return true;
    }
    if (deduplication.seen.size < MAX_NATIVE_TRANSCRIPT_ROWS) deduplication.seen.add(key);
    else deduplication.didReachLimit = true;
    return false;
}

function markNativeInvocationEvidencePartial(sessions: Map<string, MutableObservedNativeSession>): void {
    for (const session of sessions.values()) {
        const evidence = session.invocationEvidence;
        if (evidence === null) continue;
        evidence.isPartial = true;
        evidence.operations.isPartial = true;
    }
}

function replaceNativeLogCache(routerLog: string, next: Map<string, CachedNativeLog>): void {
    nativeLogCache.delete(routerLog);
    nativeLogCache.set(routerLog, next);
    while (nativeLogCache.size > NATIVE_LOG_SERIES_LIMIT) {
        const oldest = nativeLogCache.keys().next();
        if (oldest.done) break;
        nativeLogCache.delete(oldest.value);
    }
}

function serializeObservedNativeSession(entry: MutableObservedNativeSession): ObservedNativeSession {
    const invocationEvidence = summarizeInvocationEvidence(entry.invocationEvidence);
    return {
        id: entry.id,
        clientSurface: entry.clientSurface,
        firstObservedAt: entry.firstObservedAt,
        startedAt: entry.startedAt,
        lastObservedAt: entry.lastObservedAt,
        endedAt: entry.endedAt,
        lastEvent: entry.lastEvent,
        ...((entry.provider !== null || isCodexNativeSessionClient(entry.clientSurface)) && { provider: entry.provider }),
        model: entry.model,
        ...(entry.role && { role: entry.role }),
        workspace: entry.workspace,
        ...(entry.workspaceBindingObserved && { workspaceBindingObserved: true as const }),
        ...(entry.workspaceHistory.length > 0 && { workspaceHistory: entry.workspaceHistory }),
        ...(invocationEvidence && { invocationEvidence })
    };
}

export function readNativeSessionEvidence(routerLog: string): ObservedNativeSession[] {
    const previous = nativeLogCache.get(routerLog) ?? new Map<string, CachedNativeLog>();
    const next = new Map<string, CachedNativeLog>();
    const sessions = new Map<string, MutableObservedNativeSession>();
    const availableFiles = routerLogFiles(routerLog);
    const hasOmittedLogFiles = availableFiles.length > MAX_LOG_FILES;
    const files = availableFiles.slice(0, MAX_LOG_FILES).reverse();
    const deduplication: InvocationEventDeduplication = { seen: new Set<string>(), didReachLimit: false };
    for (const file of files) {
        for (const observed of readNativeLogEvents(file, previous, next)) {
            if (shouldSkipDuplicateInvocationEvent(observed, deduplication, sessions)) continue;
            applyObservedNativeEvent(sessions, observed);
        }
    }
    if (hasOmittedLogFiles || deduplication.didReachLimit) markNativeInvocationEvidencePartial(sessions);
    replaceNativeLogCache(routerLog, next);
    return Array.from(sessions.values(), serializeObservedNativeSession);
}
