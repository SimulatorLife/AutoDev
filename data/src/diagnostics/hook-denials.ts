/**
The hook-denial reader.

The hooks runtime records every `PreToolUse` decision in
`$CODEX_HOME/hooks/hooks.log` as one structured line. This module
streams and aggregates those denials within bounded byte, line, and
aggregate-cardinality budgets without assuming timestamp order, and
reports explicit partial coverage whenever a budget prevents full evidence.
*/

import path from "node:path";

import {
    HOOK_DENIAL_POLICIES,
    type HookDenialCoverage,
    type HookDenialPartialReason,
    type HookDenialPolicy,
    type HookDenialSummary,
    isRecord,
    SESSION_HOOK_DENIALS_SCHEMA,
    type SessionHookDenialsResponse,
    type TaskHookDenials
} from "@simulatorlife/autodev-core";

import {
    type BoundedLogFilesystem,
    type BoundedLogScanOptions,
    DEFAULT_LOG_SCAN_MAX_BYTES,
    DEFAULT_LOG_SCAN_MAX_LINE_BYTES,
    scanBoundedLogLines
} from "../files/bounded-log.ts";

const MS_PER_DAY = 86_400_000;
const UNKNOWN_LABEL = "unknown";
const REASON_LIMIT = 15;
const COMMAND_LIMIT = 15;

export const DEFAULT_HOOK_DENIALS_MAX_BYTES = DEFAULT_LOG_SCAN_MAX_BYTES;
export const DEFAULT_HOOK_DENIALS_MAX_LINES = 500_000;
export const DEFAULT_HOOK_DENIALS_MAX_LINE_BYTES = DEFAULT_LOG_SCAN_MAX_LINE_BYTES;
export const DEFAULT_HOOK_DENIALS_MAX_AGGREGATE_ENTRIES = 4096;

export interface SummarizeHookDenialsOptions {
    readonly sinceDays?: number;
    readonly nowMs?: number;
    readonly maxBytes?: number;
    readonly maxLines?: number;
    readonly maxLineBytes?: number;
    readonly maxAggregateEntries?: number;
    readonly filesystem?: BoundedLogFilesystem;
}

interface HookDenialAccumulator {
    totalLines: number;
    preToolUseDenials: number;
    byPolicy: Map<string, number>;
    byRole: Map<string, number>;
    reasonCounts: Map<string, number>;
    commandCounts: Map<string, { commandHead: string; policy: string; count: number }>;
    aggregateBudgetExceeded: boolean;
}

function incrementBoundedCount(map: Map<string, number>, key: string, maxEntries: number, accumulator: HookDenialAccumulator): void {
    const existing = map.get(key);
    if (existing !== undefined) {
        map.set(key, existing + 1);
        return;
    }
    if (map.size >= maxEntries) {
        accumulator.aggregateBudgetExceeded = true;
        return;
    }
    map.set(key, 1);
}

function recordHookLogLine(line: string, cutoff: string, maxAggregateEntries: number, accumulator: HookDenialAccumulator): void {
    if (!line) return;
    accumulator.totalLines += 1;
    let parsed: unknown;
    try {
        parsed = JSON.parse(line);
    } catch {
        return;
    }
    if (!isRecord(parsed) || typeof parsed.time !== "string" || parsed.time < cutoff || parsed.event !== "PreToolUse" || parsed.decision !== "deny")
        return;
    accumulator.preToolUseDenials += 1;
    const policy = typeof parsed.policy === "string" ? parsed.policy : UNKNOWN_LABEL;
    const role = typeof parsed.role === "string" ? parsed.role : UNKNOWN_LABEL;
    const reason = typeof parsed.reason === "string" ? parsed.reason : UNKNOWN_LABEL;
    incrementBoundedCount(accumulator.byPolicy, policy, maxAggregateEntries, accumulator);
    incrementBoundedCount(accumulator.byRole, role, maxAggregateEntries, accumulator);
    incrementBoundedCount(accumulator.reasonCounts, reason, maxAggregateEntries, accumulator);
    if (typeof parsed.commandHead !== "string" || !parsed.commandHead) return;
    const key = `${policy}\0${parsed.commandHead}`;
    const previous = accumulator.commandCounts.get(key);
    if (previous) {
        previous.count += 1;
    } else if (accumulator.commandCounts.size >= maxAggregateEntries) {
        accumulator.aggregateBudgetExceeded = true;
    } else {
        accumulator.commandCounts.set(key, {
            commandHead: parsed.commandHead,
            policy,
            count: 1
        });
    }
}

function hookLogFile(codexHome: string): string {
    return path.join(codexHome, "hooks", "hooks.log");
}

/**
Count one managed Runtime session's refused tool calls inside exclusive
bounds, by policy alone. The caller supplies the independently verified
Runtime session, role and interval. Native-thread IDs are not interchangeable
with managed session IDs. A best-effort denial-only log cannot establish that
a session had zero denials; without a qualifying row the count is unavailable.
*/
export function countSessionHookDenials(
    codexHome: string,
    {
        session,
        role,
        startExclusive,
        endExclusive
    }: { readonly session: string; readonly role: string; readonly startExclusive: string; readonly endExclusive: string },
    options: BoundedLogScanOptions = {}
): TaskHookDenials {
    const byPolicy: Partial<Record<HookDenialPolicy, number>> = {};
    let hasEarlierRow = false;
    let hasUnreadRow = false;
    const scan = scanBoundedLogLines(
        hookLogFile(codexHome),
        (line) => {
            if (!line) return;
            let row: unknown;
            try {
                row = JSON.parse(line);
            } catch {
                hasUnreadRow = true;
                return;
            }
            if (!isRecord(row) || typeof row.time !== "string" || !Number.isFinite(Date.parse(row.time))) {
                hasUnreadRow = true;
                return;
            }
            const time = new Date(Date.parse(row.time)).toISOString();
            if (time <= startExclusive) hasEarlierRow = true;
            else if (time < endExclusive && row.session === session && row.event === "PreToolUse" && row.decision === "deny") {
                // A reported child role or unmanaged host sharing the same ID
                // is not independent evidence of this managed role's denial.
                if (row.origin !== "runtime" || row.role !== role) {
                    hasUnreadRow = true;
                    return;
                }
                const policy = HOOK_DENIAL_POLICIES.find((known) => known === row.policy);
                if (policy) byPolicy[policy] = (byPolicy[policy] ?? 0) + 1;
                else hasUnreadRow = true;
            }
        },
        { ...options, maxLines: options.maxLines ?? DEFAULT_HOOK_DENIALS_MAX_LINES }
    );
    if (scan.status !== "ok" || Object.keys(byPolicy).length === 0) return { coverage: "unavailable", byPolicy: null };
    // The generic scan cannot distinguish append-only growth from a rewrite.
    // Keep the observed lower bound but do not certify complete coverage.
    const isWhole =
        hasEarlierRow &&
        !hasUnreadRow &&
        !scan.truncatedByLines &&
        !scan.changedDuringRead &&
        scan.oversizedLines === 0 &&
        scan.endOffset === scan.fileBytes;
    return { coverage: isWhole ? "observed" : "partial", byPolicy };
}

/**
Aggregate the structured `PreToolUse` denial entries in the hook log with
explicit scan and cardinality budgets.
*/
export function summarizeHookDenials(codexHome: string, options: SummarizeHookDenialsOptions = {}): HookDenialSummary {
    const logFile = hookLogFile(codexHome);
    const sinceDays = options.sinceDays ?? 7;
    const nowMs = options.nowMs ?? Date.now();
    const cutoff = new Date(nowMs - sinceDays * MS_PER_DAY).toISOString();
    const maxBytes = options.maxBytes ?? DEFAULT_HOOK_DENIALS_MAX_BYTES;
    const maxLines = options.maxLines ?? DEFAULT_HOOK_DENIALS_MAX_LINES;
    const maxLineBytes = options.maxLineBytes ?? DEFAULT_HOOK_DENIALS_MAX_LINE_BYTES;
    const maxAggregateEntries = options.maxAggregateEntries ?? DEFAULT_HOOK_DENIALS_MAX_AGGREGATE_ENTRIES;

    const accumulator: HookDenialAccumulator = {
        totalLines: 0,
        preToolUseDenials: 0,
        byPolicy: new Map(),
        byRole: new Map(),
        reasonCounts: new Map(),
        commandCounts: new Map(),
        aggregateBudgetExceeded: false
    };

    const scan = scanBoundedLogLines(logFile, (line) => recordHookLogLine(line, cutoff, maxAggregateEntries, accumulator), {
        maxBytes,
        maxLines,
        maxLineBytes,
        ...(options.filesystem !== undefined && { filesystem: options.filesystem })
    });

    const reasons: HookDenialPartialReason[] = [];
    if (scan.status === "unreadable") reasons.push("unreadable");
    if (scan.truncatedByBytes) reasons.push("byte_budget");
    if (scan.truncatedByLines) reasons.push("line_budget");
    if (scan.oversizedLines > 0) reasons.push("oversized_line");
    if (accumulator.aggregateBudgetExceeded) reasons.push("aggregate_cardinality_budget");
    if (scan.changedDuringRead) reasons.push("file_changed_during_read");

    const coverageStatus: HookDenialCoverage["status"] = scan.status === "missing" ? "missing" : reasons.length === 0 ? "complete" : "partial";

    const coverage: HookDenialCoverage = {
        status: coverageStatus,
        fileBytes: scan.fileBytes,
        startOffset: scan.startOffset,
        endOffset: scan.endOffset,
        scannedBytes: scan.scannedBytes,
        oversizedLines: scan.oversizedLines,
        reasons
    };

    return {
        logFile,
        sinceDays,
        cutoff,
        totalLines: accumulator.totalLines,
        preToolUseDenials: accumulator.preToolUseDenials,
        byPolicy: Object.fromEntries(accumulator.byPolicy),
        byRole: Object.fromEntries(accumulator.byRole),
        byReason: accumulator.reasonCounts
            .entries()
            .toArray()
            .sort((a, b) => b[1] - a[1])
            .slice(0, REASON_LIMIT)
            .map(([reason, count]) => ({ reason, count })),
        topCommands: accumulator.commandCounts
            .values()
            .toArray()
            .sort((a, b) => b.count - a.count)
            .slice(0, COMMAND_LIMIT),
        coverage
    };
}

/**
The hook-denial summary, in the shape the Control API publishes.
*/
export function hookDenialsResponse(codexHome: string, options: SummarizeHookDenialsOptions = {}): SessionHookDenialsResponse {
    return {
        schema: SESSION_HOOK_DENIALS_SCHEMA,
        summary: summarizeHookDenials(codexHome, options)
    };
}
