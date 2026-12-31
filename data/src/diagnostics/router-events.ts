/**
The router log reader.

The router writes one structured event per request to its stderr log, and
launchd rotates that log: the live file becomes empty and the events move
to `.err.log.1`, then `.2`, and so on. Reading only the live file therefore
reads as "the router saw no request at all" for exactly the sessions that
are worth investigating.

This module reads the rotated series and summarizes it per thread.
*/

import { existsSync, statSync } from "node:fs";
import path from "node:path";

import {
    type AcpPinRecord,
    type AllocationCandidateVerdict,
    type ClientSurface,
    isAllocationRefusalReason,
    isAllocationVerdictStatus,
    isClientOwnBuild,
    isClientSurface,
    isClientVersion,
    isRecord,
    type ObservedClientVersion,
    type SessionRouterEventRow,
    type SessionRouterFailure,
    type SessionRouterSkippedEvent,
    type SessionRouterSummary,
    type SessionThreadTrace
} from "@simulatorlife/autodev-core";

import { type AppendedLinesCursor, fileIdentity, readAppendedLines } from "../files/appended-lines.ts";
import { isExactThreadAcpPin } from "./acp-pins.ts";
import type { MutableProviderStats } from "./mutable-session-types.ts";

const COLLATOR = new Intl.Collator();
const TIMESTAMP_REGEX = /"timestamp":"([^"]+)"/u;
const MAX_ISO_SENTINEL = "\u{FFFF}";
const UNKNOWN_LABEL = "unknown";
/**
The router-event fields this module projects into the per-thread summary.
*/
interface RouterEventFields {
    requestId?: string;
    thread?: string;
    phase?: string;
    role?: string;
    requestedModel?: string;
    provider?: string;
    model?: string;
    outcome?: string;
    status?: number;
    failureClass?: string;
    reason?: string;
    spawnFailureReason?: string;
    denialReason?: string;
    elapsedMs?: number;
    toolCalls?: number;
    selection?: string;
    allocation?: AllocationCandidateVerdict[];
    errorName?: string;
    errorCode?: string;
    clientSurface?: ClientSurface;
    clientVersion?: string;
}

/**
The allocation verdict an event carries, read defensively.

An event written before the verdict existed carries none, and a verdict
written by another version may carry a reason this one does not know. The
reader keeps the candidates it can read and drops the rest, because a log
line must never break the report that reads it.
*/
function parseAllocation(raw: unknown): AllocationCandidateVerdict[] {
    if (!Array.isArray(raw)) return [];
    const verdicts: AllocationCandidateVerdict[] = [];
    for (const entry of raw) {
        if (!isRecord(entry)) continue;
        const status = entry.status;
        if (typeof entry.provider !== "string" || !entry.provider || !isAllocationVerdictStatus(status)) {
            continue;
        }
        const reason = entry.reason;
        const knownReason = isAllocationRefusalReason(reason) ? reason : null;
        verdicts.push({
            provider: entry.provider,
            model: typeof entry.model === "string" ? entry.model : null,
            status,
            reason: knownReason,
            detail: typeof entry.detail === "string" ? entry.detail : null
        });
    }
    return verdicts;
}

function parseRouterEvent(raw: unknown): RouterEventFields | null {
    if (!isRecord(raw)) return null;
    const result: RouterEventFields = {};
    if (typeof raw.requestId === "string") result.requestId = raw.requestId;
    if (typeof raw.thread === "string") result.thread = raw.thread;
    if (typeof raw.phase === "string") result.phase = raw.phase;
    if (typeof raw.role === "string") result.role = raw.role;
    if (typeof raw.requestedModel === "string") result.requestedModel = raw.requestedModel;
    if (typeof raw.provider === "string") result.provider = raw.provider;
    if (typeof raw.model === "string") result.model = raw.model;
    if (typeof raw.outcome === "string") result.outcome = raw.outcome;
    if (typeof raw.status === "number") result.status = raw.status;
    if (typeof raw.failureClass === "string") result.failureClass = raw.failureClass;
    if (typeof raw.reason === "string") result.reason = raw.reason;
    if (typeof raw.spawnFailureReason === "string") result.spawnFailureReason = raw.spawnFailureReason;
    if (typeof raw.denialReason === "string") result.denialReason = raw.denialReason;
    if (typeof raw.elapsedMs === "number") result.elapsedMs = raw.elapsedMs;
    if (typeof raw.toolCalls === "number") result.toolCalls = raw.toolCalls;
    if (typeof raw.selection === "string") result.selection = raw.selection;
    const allocation = parseAllocation(raw.allocation);
    if (allocation.length > 0) result.allocation = allocation;
    if (typeof raw.errorName === "string") result.errorName = raw.errorName;
    if (typeof raw.errorCode === "string") result.errorCode = raw.errorCode;
    Object.assign(result, parseClientEvidence(raw));
    return result;
}

/**
The client surface an event names and, beside it, the version reported for
that surface. A version is evidence only beside the surface it belongs to.
*/
function parseClientEvidence(raw: Record<string, unknown>): Pick<RouterEventFields, "clientSurface" | "clientVersion"> {
    if (!isClientSurface(raw.clientSurface)) return {};
    return isClientVersion(raw.clientVersion)
        ? { clientSurface: raw.clientSurface, clientVersion: raw.clientVersion }
        : { clientSurface: raw.clientSurface };
}

function stringOrNull(value: unknown): string | null {
    return typeof value === "string" ? value : null;
}

function numberOrNull(value: unknown): number | null {
    return typeof value === "number" ? value : null;
}

/**
The router event one log line carries, if it carries one.
*/
function routerEventFromLine(line: string): SessionRouterEventRow | null {
    if (!line.includes("autodev-router-event-v1")) return null;
    const stamp = TIMESTAMP_REGEX.exec(line)?.[1];
    if (!stamp) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(line);
    } catch {
        return null;
    }
    const event = parseRouterEvent(parsed);
    if (!event) return null;
    return {
        at: stamp,
        requestId: stringOrNull(event.requestId) ?? "",
        thread: stringOrNull(event.thread),
        phase: stringOrNull(event.phase) ?? "",
        role: stringOrNull(event.role),
        requestedModel: stringOrNull(event.requestedModel),
        provider: stringOrNull(event.provider),
        model: stringOrNull(event.model),
        outcome: stringOrNull(event.outcome),
        status: numberOrNull(event.status),
        failureClass: stringOrNull(event.failureClass),
        ...(typeof event.reason === "string" && { reason: event.reason }),
        spawnFailureReason: stringOrNull(event.spawnFailureReason),
        denialReason: stringOrNull(event.denialReason),
        elapsedMs: numberOrNull(event.elapsedMs),
        toolCalls: numberOrNull(event.toolCalls),
        selection: stringOrNull(event.selection),
        ...(event.allocation && { allocation: event.allocation }),
        ...(typeof event.errorName === "string" && { errorName: event.errorName }),
        ...(typeof event.errorCode === "string" && { errorCode: event.errorCode }),
        ...(event.clientSurface && { clientSurface: event.clientSurface }),
        ...(event.clientVersion && { clientVersion: event.clientVersion })
    };
}

/**
Every log that can hold the router's events, newest first.

launchd rotates the router's stderr log: the live file becomes empty and
the events move to `.err.log.1`, then `.2`, and so on.
*/
export function routerLogFiles(logFile: string): string[] {
    if (!existsSync(logFile)) return [];
    const directory = path.dirname(logFile);
    const base = path.basename(logFile);
    const files = [logFile];
    let index = 1;
    for (;;) {
        const rotated = path.join(directory, `${base}.${index}`);
        if (!existsSync(rotated)) break;
        files.push(rotated);
        index += 1;
    }
    return files;
}

interface CachedRouterLog {
    cursor: AppendedLinesCursor;
    rows: readonly SessionRouterEventRow[];
}

/**
The events already read from each router log series, by the live log's path
and then by each log's identity.

Keyed by identity rather than path, so when launchd rotates the live log to
`.err.log.1` the events read from it are kept rather than read again.
*/
const routerLogCache = new Map<string, Map<string, CachedRouterLog>>();

/**
The most router log series kept; a process reads one, tests read many.
*/
const ROUTER_LOG_SERIES_LIMIT = 8;

/**
Forget every cached router log.
*/
export function clearRouterEventCache(): void {
    routerLogCache.clear();
}

function collectRouterEvent(line: string, rows: SessionRouterEventRow[]): void {
    const event = routerEventFromLine(line);
    if (event) rows.push(event);
}

/**
Every event one log holds, reading only the lines appended since the last
read of the same file.
*/
function routerLogEvents(
    file: string,
    previous: ReadonlyMap<string, CachedRouterLog>,
    next: Map<string, CachedRouterLog>
): readonly SessionRouterEventRow[] {
    let cached: CachedRouterLog | undefined;
    try {
        cached = previous.get(fileIdentity(statSync(file)));
    } catch {
        return [];
    }
    const appended: SessionRouterEventRow[] = [];
    const read = readAppendedLines(file, cached?.cursor ?? null, (line) => collectRouterEvent(line, appended));
    if (!read) return [];
    const rows = cached && read.wasResumed ? (appended.length > 0 ? [...cached.rows, ...appended] : cached.rows) : appended;
    next.set(read.cursor.identity, { cursor: read.cursor, rows });
    if (read.tail === null) return rows;
    // A line the router may still be writing is read, but not cached.
    const tail = routerEventFromLine(read.tail);
    return tail ? [...rows, tail] : rows;
}

/**
Every router event in a time window, across the live and rotated logs.

Each log's events are cached by the log's identity and extended with only
the lines appended since, so a read costs the new lines rather than the
whole rotated series. A log that has left the series is dropped from the
cache, so a long-lived process holds only the logs launchd still keeps.
*/
export function readRouterEvents(logFile: string, start: string, end: string): SessionRouterEventRow[] {
    const previous = routerLogCache.get(logFile) ?? new Map<string, CachedRouterLog>();
    const next = new Map<string, CachedRouterLog>();
    const rows: SessionRouterEventRow[] = [];
    for (const file of routerLogFiles(logFile)) {
        for (const row of routerLogEvents(file, previous, next)) {
            if (row.at >= start && row.at <= end) rows.push(row);
        }
    }
    routerLogCache.delete(logFile);
    routerLogCache.set(logFile, next);
    while (routerLogCache.size > ROUTER_LOG_SERIES_LIMIT) {
        const oldest = routerLogCache.keys().next();
        if (oldest.done) break;
        routerLogCache.delete(oldest.value);
    }
    rows.sort((a, b) => COLLATOR.compare(a.at, b.at));
    return rows;
}

/**
The client surface the session's own router requests reported.

A managed session has no rollout to name its client, so the surface the peer
host reported with the request that opened it is the only evidence. Rows are
ordered oldest first, so the newest request wins.
*/
export function observedClientSurface(
    rows: readonly SessionRouterEventRow[],
    threadIds: readonly (string | null | undefined)[]
): ClientSurface | null {
    const ids = new Set(threadIds.filter((id): id is string => typeof id === "string" && id.length > 0));
    if (ids.size === 0) return null;
    const row = rows.findLast((candidate) => candidate.thread !== null && ids.has(candidate.thread) && isClientSurface(candidate.clientSurface));
    return row?.clientSurface ?? null;
}

/**
The client version the session's own router requests reported for the client
surface the session resolved to.

Only a request on exactly one of the session's own threads, carrying exactly
this surface, is evidence; the newest such request wins so a client upgraded
mid-session reports the build now in use. Rows are ordered oldest first.
*/
export function observedClientVersion(
    rows: readonly SessionRouterEventRow[],
    threadIds: readonly (string | null | undefined)[],
    clientSurface: ClientSurface | null
): ObservedClientVersion | undefined {
    const ids = new Set(threadIds.filter((id): id is string => typeof id === "string" && id.length > 0));
    const row =
        isClientOwnBuild(clientSurface, "http_user_agent") && ids.size > 0
            ? rows.findLast(
                  (candidate) =>
                      candidate.thread !== null &&
                      ids.has(candidate.thread) &&
                      candidate.clientSurface === clientSurface &&
                      candidate.clientVersion !== undefined
              )
            : undefined;
    return row?.clientVersion === undefined ? undefined : { version: row.clientVersion, source: "http_user_agent" };
}

interface RouterSummaryAccumulator {
    requests: Set<string>;
    providerSequence: string[];
    modelSequence: string[];
    byProvider: Record<string, MutableProviderStats>;
    failures: SessionRouterFailure[];
    skipped: SessionRouterSkippedEvent[];
    retries: number;
    exhaustionWaitCount: number;
    exhaustionWaitMs: number;
    transportErrors: number;
}

function recordRouterResult(row: SessionRouterEventRow, accumulator: RouterSummaryAccumulator): void {
    const entry = (accumulator.byProvider[row.provider ?? "?"] ??= {
        requests: 0,
        failures: 0,
        elapsedMs: 0,
        toolCalls: 0
    });
    entry.requests += 1;
    entry.elapsedMs += row.elapsedMs ?? 0;
    entry.toolCalls += row.toolCalls ?? 0;
    if (row.outcome !== "failure") {
        return;
    }

    entry.failures += 1;
    accumulator.failures.push({
        at: row.at,
        requestId: row.requestId,
        provider: row.provider,
        status: row.status,
        failureClass: row.failureClass ?? row.denialReason ?? null,
        elapsedMs: row.elapsedMs
    });
}

function recordRouterEvent(row: SessionRouterEventRow, accumulator: RouterSummaryAccumulator): void {
    switch (row.phase) {
        case "selected": {
            accumulator.requests.add(row.requestId);
            const provider = row.provider ?? "?";
            if (accumulator.providerSequence.at(-1) !== provider) accumulator.providerSequence.push(provider);
            if (row.model && accumulator.modelSequence.at(-1) !== row.model) accumulator.modelSequence.push(row.model);
            return;
        }
        case "spawn_failed": {
            accumulator.failures.push({
                at: row.at,
                requestId: row.requestId,
                provider: row.provider,
                status: row.status,
                failureClass: row.failureClass ?? row.spawnFailureReason ?? "spawn_failed",
                elapsedMs: row.elapsedMs,
                ...(row.spawnFailureReason && {
                    spawnFailureReason: row.spawnFailureReason
                })
            });
            return;
        }
        case "skipped": {
            accumulator.skipped.push({
                at: row.at,
                requestId: row.requestId,
                provider: row.provider,
                reason: row.failureClass ?? row.reason ?? row.denialReason ?? UNKNOWN_LABEL,
                elapsedMs: row.elapsedMs
            });
            return;
        }
        case "retry": {
            accumulator.retries += 1;
            return;
        }
        case "exhaustion_wait": {
            accumulator.exhaustionWaitCount += 1;
            accumulator.exhaustionWaitMs += row.elapsedMs ?? 0;
            return;
        }
        case "transport_error": {
            accumulator.transportErrors += 1;
            return;
        }
        case "result": {
            recordRouterResult(row, accumulator);
            break;
        }
        default: {
            break;
        }
    }
}

/**
Shift an ISO timestamp by a number of seconds.
*/
export function shift(iso: string, seconds: number): string {
    return new Date(Date.parse(iso) + seconds * 1000).toISOString();
}

interface RouterEventIndex {
    readonly rowsLength: number;
    readonly byThread: Map<string, SessionRouterEventRow[]>;
    readonly unthreaded: readonly { readonly row: SessionRouterEventRow; readonly order: number }[];
    readonly namedOrders: WeakMap<SessionRouterEventRow, number>;
}

const routerEventIndexCache = new WeakMap<readonly SessionRouterEventRow[], RouterEventIndex>();

function compareAtOrder(leftAt: string, leftOrder: number, rightAt: string, rightOrder: number): number {
    if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1;
    return leftOrder - rightOrder;
}

function getRouterEventIndex(rows: readonly SessionRouterEventRow[]): RouterEventIndex {
    const existing = routerEventIndexCache.get(rows);
    if (existing && existing.rowsLength === rows.length) return existing;

    const byThread = new Map<string, SessionRouterEventRow[]>();
    const unthreaded: { readonly row: SessionRouterEventRow; readonly order: number }[] = [];
    const namedOrders = new WeakMap<SessionRouterEventRow, number>();
    let isUnthreadedSorted = true;
    let previousUnthreadedAt = "";

    for (const [index, row] of rows.entries()) {
        if (row.thread === null) {
            if (row.requestId.length > 0) {
                if (unthreaded.length > 0 && row.at < previousUnthreadedAt) {
                    isUnthreadedSorted = false;
                }
                previousUnthreadedAt = row.at;
                unthreaded.push({ row, order: index });
            }
            continue;
        }
        namedOrders.set(row, index);
        const list = byThread.get(row.thread);
        if (list) list.push(row);
        else byThread.set(row.thread, [row]);
    }

    if (!isUnthreadedSorted) {
        unthreaded.sort((left, right) => compareAtOrder(left.row.at, left.order, right.row.at, right.order));
    }

    const built: RouterEventIndex = { rowsLength: rows.length, byThread, unthreaded, namedOrders };
    routerEventIndexCache.set(rows, built);
    return built;
}

function lowerBoundByAt(entries: readonly { readonly row: SessionRouterEventRow; readonly order: number }[], start: string): number {
    let low = 0;
    let high = entries.length;
    while (low < high) {
        const mid = (low + high) >> 1;
        if (entries[mid]!.row.at < start) low = mid + 1;
        else high = mid;
    }
    return low;
}

function mergeOrderedRows(
    named: readonly SessionRouterEventRow[],
    unthreaded: readonly { readonly row: SessionRouterEventRow; readonly order: number }[],
    namedOrders: WeakMap<SessionRouterEventRow, number>
): SessionRouterEventRow[] {
    if (unthreaded.length === 0) return [...named];
    if (named.length === 0) return unthreaded.map((entry) => entry.row);
    const merged: SessionRouterEventRow[] = [];
    let namedIndex = 0;
    let unthreadedIndex = 0;
    while (namedIndex < named.length && unthreadedIndex < unthreaded.length) {
        const namedRow = named[namedIndex]!;
        const unthreadedEntry = unthreaded[unthreadedIndex]!;
        if ((namedOrders.get(namedRow) ?? 0) < unthreadedEntry.order) {
            merged.push(namedRow);
            namedIndex += 1;
        } else {
            merged.push(unthreadedEntry.row);
            unthreadedIndex += 1;
        }
    }
    while (namedIndex < named.length) {
        merged.push(named[namedIndex]!);
        namedIndex += 1;
    }
    while (unthreadedIndex < unthreaded.length) {
        merged.push(unthreaded[unthreadedIndex]!.row);
        unthreadedIndex += 1;
    }
    return merged;
}

/**
The router events that belong to one thread.

Events that name the thread match exactly; older ones that predate the
thread field fall back to the model and the time window.
*/
export function routerEventsForThread(
    thread: SessionThreadTrace,
    rows: readonly SessionRouterEventRow[],
    acpPin: AcpPinRecord | null = null
): SessionRouterEventRow[] {
    const index = getRouterEventIndex(rows);
    // The Runtime pin ID and transport session ID are verified aliases of one
    // physical Router session, even if the rollout uses only the latter.
    const named = acpPin !== null && isExactThreadAcpPin(thread, acpPin) ? routerEventsForPin(acpPin, rows) : (index.byThread.get(thread.id) ?? []);
    if (index.unthreaded.length === 0) {
        return [...named];
    }
    const start = thread.start ? shift(thread.start, -5) : "";
    const end = thread.end ? shift(thread.end, 60) : MAX_ISO_SENTINEL; /* "￿"*/
    const matchedUnthreaded: { readonly row: SessionRouterEventRow; readonly order: number }[] = [];
    for (let position = lowerBoundByAt(index.unthreaded, start); position < index.unthreaded.length; position += 1) {
        const entry = index.unthreaded[position]!;
        if (entry.row.at > end) break;
        if (!thread.model || !entry.row.requestedModel || entry.row.requestedModel === thread.model) {
            matchedUnthreaded.push(entry);
        }
    }
    if (matchedUnthreaded.length > 1) {
        matchedUnthreaded.sort((left, right) => left.order - right.order);
    }
    // Decided per event: a log spanning a router upgrade holds both kinds.
    return mergeOrderedRows(named, matchedUnthreaded, index.namedOrders);
}

/**
One thread's requests, summarized.

Historical router events preserve pre-ACP provider-hop evidence (matching by
`thread` or legacy `model-window`). When a thread has no router events and an
authoritative ACP session pin owns it, attribution comes directly from that pin.
*/
interface RouterSummaryTarget {
    readonly thread: string;
    readonly model: string | null;
    readonly matchedBy: SessionRouterSummary["matchedBy"];
    readonly pin?: AcpPinRecord;
    readonly emptyPinFallback?: AcpPinRecord | null;
}

function pinSummaryMetadata(pin: AcpPinRecord) {
    return {
        pinSessionId: pin.sessionId,
        pinRole: pin.role,
        pinTransport: pin.transport
    };
}

function createRouterSummaryAccumulator(): RouterSummaryAccumulator {
    return {
        requests: new Set<string>(),
        providerSequence: [],
        modelSequence: [],
        byProvider: {},
        failures: [],
        skipped: [],
        retries: 0,
        exhaustionWaitCount: 0,
        exhaustionWaitMs: 0,
        transportErrors: 0
    };
}

function summarizeMatchedEvents(
    target: RouterSummaryTarget,
    mine: readonly SessionRouterEventRow[],
    shouldIncludeEvents: boolean
): SessionRouterSummary {
    const { thread, model, matchedBy, pin, emptyPinFallback } = target;
    if (emptyPinFallback && mine.length === 0) {
        return {
            thread,
            model,
            matchedBy: "acp-pin",
            ...pinSummaryMetadata(emptyPinFallback),
            requests: 0,
            byProvider: {},
            failures: [],
            providerSequence: [emptyPinFallback.provider],
            modelSequence: [emptyPinFallback.model],
            ...(shouldIncludeEvents && { events: [] })
        };
    }

    const accumulator = createRouterSummaryAccumulator();
    for (const row of mine) recordRouterEvent(row, accumulator);

    return {
        thread,
        model,
        matchedBy,
        ...(pin && pinSummaryMetadata(pin)),
        requests: accumulator.requests.size,
        byProvider: accumulator.byProvider,
        failures: accumulator.failures,
        providerSequence: pin && accumulator.providerSequence.length === 0 ? [pin.provider] : accumulator.providerSequence,
        modelSequence: pin && accumulator.modelSequence.length === 0 ? [pin.model] : accumulator.modelSequence,
        ...(accumulator.skipped.length > 0 && { skipped: accumulator.skipped }),
        ...(accumulator.retries > 0 && { retries: accumulator.retries }),
        ...(accumulator.exhaustionWaitCount > 0 && {
            exhaustionWaits: {
                count: accumulator.exhaustionWaitCount,
                totalMs: accumulator.exhaustionWaitMs
            }
        }),
        ...(accumulator.transportErrors > 0 && {
            transportErrors: accumulator.transportErrors
        }),
        ...(shouldIncludeEvents && { events: mine })
    };
}

export function summarizeRouter(
    thread: SessionThreadTrace,
    rows: readonly SessionRouterEventRow[],
    shouldIncludeEvents: boolean,
    acpPin?: AcpPinRecord | null
): SessionRouterSummary {
    const mine = routerEventsForThread(thread, rows, acpPin ?? null);
    const isGuessed = mine.some((row) => row.thread === null);
    return summarizeMatchedEvents(
        {
            thread: thread.id,
            model: thread.model,
            matchedBy: isGuessed ? "model-window" : "thread",
            emptyPinFallback: acpPin ?? null
        },
        mine,
        shouldIncludeEvents
    );
}

/**
Exact router events for a delegated ACP session pin that has no Codex rollout
file (for example Antigravity, Claude, Copilot, or MiniMax ACP workers).
*/
export function routerEventsForPin(pin: AcpPinRecord, rows: readonly SessionRouterEventRow[]): SessionRouterEventRow[] {
    const index = getRouterEventIndex(rows);
    const sessionRows = index.byThread.get(pin.sessionId) ?? [];
    if (pin.acpSessionId === null || pin.acpSessionId === pin.sessionId) {
        return [...sessionRows];
    }
    const acpRows = index.byThread.get(pin.acpSessionId) ?? [];
    if (sessionRows.length === 0) return [...acpRows];
    if (acpRows.length === 0) return [...sessionRows];
    const combined = [...sessionRows, ...acpRows];
    combined.sort((left, right) => (index.namedOrders.get(left) ?? 0) - (index.namedOrders.get(right) ?? 0));
    const seen = new Set<string>();
    return combined.filter((row) => {
        const key = `${row.at}\0${row.requestId}\0${row.phase}\0${row.provider ?? ""}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/**
Summarize exact router events recorded for an ACP session pin without a rollout.
*/
export function summarizeRouterForPin(pin: AcpPinRecord, rows: readonly SessionRouterEventRow[], shouldIncludeEvents: boolean): SessionRouterSummary {
    const mine = routerEventsForPin(pin, rows);
    return summarizeMatchedEvents(
        {
            thread: pin.sessionId,
            model: pin.model,
            matchedBy: "thread",
            pin,
            emptyPinFallback: pin
        },
        mine,
        shouldIncludeEvents
    );
}
