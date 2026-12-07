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
    isAllocationRefusalReason,
    isAllocationVerdictStatus,
    isRecord,
    type SessionRouterEventRow,
    type SessionRouterFailure,
    type SessionRouterSkippedEvent,
    type SessionRouterSummary,
    type SessionThreadTrace
} from "@simulatorlife/autodev-core";

import { type AppendedLinesCursor, fileIdentity, readAppendedLines } from "./appended-lines.ts";
import type { MutableProviderStats } from "./mutable-session-types.ts";

const COLLATOR = new Intl.Collator();
const TIMESTAMP_REGEX = /"timestamp":"([^"]+)"/u;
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
    return result;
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
        ...(typeof event.errorCode === "string" && { errorCode: event.errorCode })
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

/**
The router events that belong to one thread.

Events that name the thread match exactly; older ones that predate the
thread field fall back to the model and the time window.
*/
export function routerEventsForThread(thread: SessionThreadTrace, rows: readonly SessionRouterEventRow[]): SessionRouterEventRow[] {
    const start = thread.start ? shift(thread.start, -5) : "";
    const end = thread.end ? shift(thread.end, 60) : "￿";
    // Decided per event: a log spanning a router upgrade holds both kinds.
    return rows.filter((row) =>
        row.thread === null
            ? row.requestId.length > 0 &&
              row.at >= start &&
              row.at <= end &&
              (!thread.model || !row.requestedModel || row.requestedModel === thread.model)
            : row.thread === thread.id
    );
}

/**
One thread's requests, summarized.

Historical router events preserve pre-ACP provider-hop evidence (matching by
`thread` or legacy `model-window`). When a thread has no router events and an
authoritative ACP session pin owns it, attribution comes directly from that pin.
*/
export function summarizeRouter(
    thread: SessionThreadTrace,
    rows: readonly SessionRouterEventRow[],
    shouldIncludeEvents: boolean,
    acpPin?: AcpPinRecord | null
): SessionRouterSummary {
    const mine = routerEventsForThread(thread, rows);
    if (acpPin && mine.length === 0) {
        return {
            thread: thread.id,
            model: thread.model,
            matchedBy: "acp-pin",
            pinSessionId: acpPin.sessionId,
            pinRole: acpPin.role,
            pinTransport: acpPin.transport,
            requests: 0,
            byProvider: {},
            failures: [],
            providerSequence: [acpPin.provider],
            modelSequence: [acpPin.model],
            ...(shouldIncludeEvents && { events: [] })
        };
    }
    const isGuessed = mine.some((row) => row.thread === null);
    const accumulator: RouterSummaryAccumulator = {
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
    for (const row of mine) recordRouterEvent(row, accumulator);
    return {
        thread: thread.id,
        model: thread.model,
        matchedBy: isGuessed ? "model-window" : "thread",
        requests: accumulator.requests.size,
        byProvider: accumulator.byProvider,
        failures: accumulator.failures,
        providerSequence: accumulator.providerSequence,
        modelSequence: accumulator.modelSequence,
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

/**
Exact router events for a delegated ACP session pin that has no Codex rollout
file (for example Antigravity, Claude, Copilot, or MiniMax ACP workers).
*/
export function routerEventsForPin(pin: AcpPinRecord, rows: readonly SessionRouterEventRow[]): SessionRouterEventRow[] {
    return rows.filter(
        (row) => row.thread !== null && (row.thread === pin.sessionId || (pin.acpSessionId !== null && row.thread === pin.acpSessionId))
    );
}

/**
Summarize exact router events recorded for an ACP session pin without a rollout.
*/
export function summarizeRouterForPin(pin: AcpPinRecord, rows: readonly SessionRouterEventRow[], shouldIncludeEvents: boolean): SessionRouterSummary {
    const mine = routerEventsForPin(pin, rows);
    if (mine.length === 0) {
        return {
            thread: pin.sessionId,
            model: pin.model,
            matchedBy: "acp-pin",
            pinSessionId: pin.sessionId,
            pinRole: pin.role,
            pinTransport: pin.transport,
            requests: 0,
            byProvider: {},
            failures: [],
            providerSequence: [pin.provider],
            modelSequence: [pin.model],
            ...(shouldIncludeEvents && { events: [] })
        };
    }
    const accumulator: RouterSummaryAccumulator = {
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
    for (const row of mine) recordRouterEvent(row, accumulator);
    return {
        thread: pin.sessionId,
        model: pin.model,
        matchedBy: "thread",
        pinSessionId: pin.sessionId,
        pinRole: pin.role,
        pinTransport: pin.transport,
        requests: accumulator.requests.size,
        byProvider: accumulator.byProvider,
        failures: accumulator.failures,
        providerSequence: accumulator.providerSequence.length > 0 ? accumulator.providerSequence : [pin.provider],
        modelSequence: accumulator.modelSequence.length > 0 ? accumulator.modelSequence : [pin.model],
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
