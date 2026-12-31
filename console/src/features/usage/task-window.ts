/**
The span evidence of one delegated task.

The telemetry store answers per session: it is asked for a session and
returns that session's spans. A delegated task runs in a worker session, and
a worker session may be reused by a later task of the same coordinator, so
the session's spans are not the task's spans.

This module narrows the session's spans to the task's window and reports what
that leaves: the spans inside the window, the totals those spans carry, and
whether the session's full span list was covered. A window that the loaded
page did not cover is reported as partial, because a partial measurement
presented as a complete one is a smaller number that reads as the truth.
*/

import { type UsageSessionEvidence, type UsageSessionSpanSummary } from "@simulatorlife/autodev-core";

/**
The window of a task.
*/
export interface TaskWindow {
    readonly start: string;
    readonly end: string | null;
}

/**
Whether a span falls inside the window.

A span the store dated outside the window belongs to other work. A span the
store did not date cannot be placed, and is kept: dropping it would
understate the task, and the totals are computed from the spans' own
measurements rather than from their count.
*/
function isSpanInWindow(span: UsageSessionSpanSummary, window: TaskWindow): boolean {
    if (window.start.length > 0 && span.timestamp < window.start) return false;
    if (window.end !== null && span.timestamp > window.end) return false;
    return true;
}

/**
The total a set of spans carries for one measurement.

A total is reported when at least one span in the set carries the
measurement. A set in which no span carries it is unknown, not zero.
*/
function totalOf(spans: readonly UsageSessionSpanSummary[], read: (span: UsageSessionSpanSummary) => number | null): number | null {
    let total = 0;
    let isObserved = false;
    for (const span of spans) {
        const value = read(span);
        if (value === null) continue;
        total += value;
        isObserved = true;
    }
    return isObserved ? total : null;
}

/**
The totals a set of spans carries.
*/
export function spanTotals(spans: readonly UsageSessionSpanSummary[]): {
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly cacheReadInputTokens: number | null;
    readonly costUsd: number | null;
} {
    return {
        inputTokens: totalOf(spans, (span) => span.inputTokens),
        outputTokens: totalOf(spans, (span) => span.outputTokens),
        cacheReadInputTokens: totalOf(spans, (span) => span.cacheReadInputTokens),
        costUsd: totalOf(spans, (span) => span.costUsd)
    };
}

/**
The session's spans, narrowed to the task's window.
*/
export function windowedSpanEvidence(evidence: UsageSessionEvidence, window: TaskWindow): UsageSessionEvidence {
    const spans = evidence.spans.filter((span) => isSpanInWindow(span, window));
    const totals = spanTotals(spans);
    // The session's own total is the number of spans the store has for the
    // session. When the loaded page did not cover them all, the window's
    // totals are a lower bound and the evidence says so.
    const sessionTotal = evidence.total;
    const isCovered = sessionTotal !== null && sessionTotal <= evidence.spans.length;
    return {
        total: spans.length,
        limit: evidence.limit,
        offset: evidence.offset,
        hasMore: evidence.hasMore,
        partial: evidence.partial || evidence.hasMore || !isCovered,
        estimatedCostUsd: totals.costUsd,
        spans,
        // The breakdowns are the worker session's whole, not the window's:
        // the store answers them per session. The task page says so.
        toolCalls: evidence.toolCalls,
        toolElapsedMs: evidence.toolElapsedMs,
        skillReads: evidence.skillReads,
        providerToolActivity: evidence.providerToolActivity
    };
}
