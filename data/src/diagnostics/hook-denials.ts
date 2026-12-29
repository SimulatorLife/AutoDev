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
    type HookDenialCoverage,
    type HookDenialPartialReason,
    type HookDenialSummary,
    isRecord,
    SESSION_HOOK_DENIALS_SCHEMA,
    type SessionHookDenialsResponse
} from "@simulatorlife/autodev-core";

import { type BoundedLogFilesystem, DEFAULT_LOG_SCAN_MAX_BYTES, DEFAULT_LOG_SCAN_MAX_LINE_BYTES, scanBoundedLogLines } from "../files/bounded-log.ts";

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

/**
Aggregate the structured `PreToolUse` denial entries in the hook log with
explicit scan and cardinality budgets.
*/
export function summarizeHookDenials(codexHome: string, options: SummarizeHookDenialsOptions = {}): HookDenialSummary {
    const logFile = path.join(codexHome, "hooks", "hooks.log");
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
