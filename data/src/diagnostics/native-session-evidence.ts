/**
Native lifecycle evidence from the existing rotated router event log.
*/
import { statSync } from "node:fs";

import {
    type ClientSurface,
    isNativeSessionClient,
    isNativeSessionEvent,
    isRecord,
    mergeNativeWorkspaceObservation,
    type NativeSessionEvidence,
    safeAutoDevelopmentSessionId
} from "@simulatorlife/autodev-core";

import { type AppendedLinesCursor, fileIdentity, readAppendedLines } from "./appended-lines.ts";
import { routerLogFiles } from "./router-events.ts";

const MAX_LOG_FILES = 4;
const NATIVE_LOG_SERIES_LIMIT = 8;
const OBSERVED_LABEL_PATTERN = /^[A-Za-z0-9_.:/-]{1,128}$/u;
const WORKSPACE_NAME_PATTERN = /^[A-Za-z0-9_. -]{1,128}$/u;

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
    readonly workspace: string | null;
    readonly workspaceBindingObserved?: true;
}

interface CachedNativeLog {
    readonly cursor: AppendedLinesCursor;
    readonly events: readonly ParsedNativeEvent[];
}

const nativeLogCache = new Map<string, Map<string, CachedNativeLog>>();

function nativeEvent(line: string): ParsedNativeEvent | null {
    if (!line.includes('"phase":"native_session"')) return null;
    try {
        const raw: unknown = JSON.parse(line);
        if (!isRecord(raw) || raw.schema !== "autodev-router-event-v1" || raw.phase !== "native_session" || raw.origin !== "native_session")
            return null;
        const client = raw.clientSurface;
        if (!isNativeSessionClient(client)) return null;
        const id = safeAutoDevelopmentSessionId(raw.thread);
        if (!id?.startsWith(`native:${client}:`)) return null;
        const event = raw.outcome;
        if (!isNativeSessionEvent(event) || typeof raw.timestamp !== "string" || !Number.isFinite(Date.parse(raw.timestamp))) return null;
        const at = new Date(raw.timestamp).toISOString();
        const provider = typeof raw.provider === "string" && OBSERVED_LABEL_PATTERN.test(raw.provider) ? raw.provider : null;
        const model = typeof raw.model === "string" && OBSERVED_LABEL_PATTERN.test(raw.model) ? raw.model : null;
        const workspace = typeof raw.workspace === "string" && WORKSPACE_NAME_PATTERN.test(raw.workspace) ? raw.workspace : null;
        return {
            id,
            client,
            event,
            at,
            provider,
            model,
            workspace,
            ...(client === "chatgpt" &&
                (event === "tool_start" || event === "tool_stop") &&
                raw.workspaceBindingObserved === true &&
                (raw.workspace === null || workspace !== null) && {
                    workspaceBindingObserved: true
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
    workspace: string | null;
    workspaceBindingObserved?: true;
    workspaceHistory: string[];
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
    sessions.set(observed.id, {
        id: observed.id,
        clientSurface: observed.client,
        firstObservedAt,
        startedAt: isOpening ? observed.at : (previousSession?.startedAt ?? null),
        lastObservedAt: observed.at,
        endedAt,
        lastEvent: observed.event,
        provider: observed.provider ?? previousSession?.provider ?? null,
        model: observed.model ?? previousSession?.model ?? null,
        ...mergeNativeWorkspaceObservation(previousSession, observed),
        workspaceHistory
    });
}

export function readNativeSessionEvidence(routerLog: string): ObservedNativeSession[] {
    const previous = nativeLogCache.get(routerLog) ?? new Map<string, CachedNativeLog>();
    const next = new Map<string, CachedNativeLog>();
    const sessions = new Map<string, MutableObservedNativeSession>();
    const files = routerLogFiles(routerLog).slice(0, MAX_LOG_FILES).reverse();
    for (const file of files) {
        for (const observed of readNativeLogEvents(file, previous, next)) {
            applyObservedNativeEvent(sessions, observed);
        }
    }
    nativeLogCache.delete(routerLog);
    nativeLogCache.set(routerLog, next);
    while (nativeLogCache.size > NATIVE_LOG_SERIES_LIMIT) {
        const oldest = nativeLogCache.keys().next();
        if (oldest.done) break;
        nativeLogCache.delete(oldest.value);
    }
    return sessions
        .values()
        .map((entry) => ({
            id: entry.id,
            clientSurface: entry.clientSurface,
            firstObservedAt: entry.firstObservedAt,
            startedAt: entry.startedAt,
            lastObservedAt: entry.lastObservedAt,
            endedAt: entry.endedAt,
            lastEvent: entry.lastEvent,
            ...(entry.provider !== null && { provider: entry.provider }),
            model: entry.model,
            workspace: entry.workspace,
            ...(entry.workspaceBindingObserved && { workspaceBindingObserved: true as const }),
            ...(entry.workspaceHistory.length > 0 && { workspaceHistory: entry.workspaceHistory })
        }))
        .toArray();
}
