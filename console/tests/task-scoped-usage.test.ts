/**
The task-scoped Usage view.

A delegated task's page is the session's page, narrowed to the task: the
same component, the same tabs and the same metrics, with the task's own
record above it and its parent session linked.
*/

import assert from "node:assert/strict";
import test from "node:test";

import {
    CHANGE_ATTRIBUTION_REPORT_SCHEMA,
    emptyChangeAttributionScopeCounts,
    isSessionDiagnosticsReport,
    type UsageSessionEvidence,
    type UsageSessionSpanSummary
} from "@simulatorlife/autodev-core";
import { renderToStaticMarkup } from "react-dom/server";

import { DIAGNOSTICS_SESSION_ID, sessionDiagnosticsReport } from "../e2e/session-diagnostics-fixture.ts";
import { SessionDiagnosticsView, type SessionDiagnosticsViewState } from "../src/features/usage/SessionDiagnosticsView.ts";
import { windowedSpanEvidence } from "../src/features/usage/task-window.ts";
import { taskDetailScope, usageScopeHref } from "../src/lib/routes.ts";

const TASK_ID = "task-fc1d24ba-803";
const WORKER_SESSION = "child-explorer-9f2c1ab3";
const PARENT_SESSION = "local:orchestrator:01a0ba14-d54c-78f2-9367-3f80e9a8f75f";

const TASK = {
    taskId: TASK_ID,
    agent: "explorer",
    role: "explorer",
    status: "completed" as const,
    coordinatorSession: PARENT_SESSION,
    workerSession: WORKER_SESSION,
    workspace: "AutoDev",
    groupId: null,
    goalId: null,
    admittedAt: "2026-12-03T12:00:00.000Z",
    createdAt: "2026-12-03T12:00:00.000Z",
    updatedAt: "2026-12-03T12:01:00.000Z",
    endedAt: "2026-12-03T12:01:00.000Z",
    durationMs: 60_000,
    sharedWorker: false,
    failureKind: null,
    events: []
};

function span(timestamp: string): UsageSessionSpanSummary {
    return {
        spanId: `span-${timestamp}`,
        traceId: "trace-1",
        parentSpanId: null,
        operationName: "chat",
        timestamp,
        durationNs: 1_000_000,
        statusCode: "OK",
        provider: "claude",
        conversationId: null,
        requestedModel: "autodev/worker",
        reasoningEffort: null,
        role: "worker",
        workspace: "AutoDev",
        inputTokens: 100,
        outputTokens: 20,
        cacheReadInputTokens: 0,
        firstOutputMs: null,
        costUsd: 0.01,

        compactionProvider: null
    };
}

function evidence(spans: readonly UsageSessionSpanSummary[], total: number | null = spans.length): UsageSessionEvidence {
    return {
        total,
        limit: 200,
        offset: 0,
        hasMore: false,
        partial: false,
        estimatedCostUsd: 0.03,
        spans,
        toolCalls: {
            status: "observed",
            partial: false,
            rows: [
                {
                    server: "filesystem",
                    tool: "read_text_file",
                    calls: 3,
                    errors: 1,
                    totalDurationMs: 90,
                    slowestDurationMs: 60,
                    firstCalledAt: "2026-12-03T12:00:30.000Z"
                }
            ]
        },
        providerToolActivity: { status: "not-reported" },
        toolElapsedMs: 5900,
        skillReads: { status: "observed", partial: false, rows: [{ skill: "bug-fix", reads: 2, errors: 0 }] }
    };
}

/**
How many times a fragment appears in a rendered page.
*/
function countOccurrences(markup: string, fragment: string): number {
    return markup.split(fragment).length - 1;
}

test("a task's spans are the worker session's spans inside the task's window", () => {
    const window = { start: "2026-12-03T12:00:10.000Z", end: "2026-12-03T12:00:50.000Z" };
    const scoped = windowedSpanEvidence(
        evidence([
            span("2026-12-03T12:00:00.000Z"),
            span("2026-12-03T12:00:20.000Z"),
            span("2026-12-03T12:00:40.000Z"),
            span("2026-12-03T12:05:00.000Z")
        ]),
        window
    );
    assert.equal(scoped.spans.length, 2);
    assert.equal(scoped.total, 2);
    assert.equal(scoped.estimatedCostUsd, 0.02);
    // The session's other spans are not the task's.
    assert.equal(
        scoped.spans.every((entry) => entry.timestamp >= window.start && entry.timestamp <= window.end),
        true
    );
});

test("a window the loaded page did not cover is partial rather than a smaller complete total", () => {
    const scoped = windowedSpanEvidence(evidence([span("2026-12-03T12:00:20.000Z")], 40), {
        start: "2026-12-03T12:00:00.000Z",
        end: null
    });
    assert.equal(scoped.partial, true);
    assert.equal(scoped.total, 1);
});

test("a task scope keeps every link inside the task", () => {
    const scope = taskDetailScope(TASK_ID, WORKER_SESSION);
    const href = usageScopeHref(scope, { range: "24H", tab: "threads" }, { threadId: "thread-1" });
    const parameters = new URL(href, "https://console.invalid").searchParams;
    assert.equal(parameters.get("taskId"), TASK_ID);
    assert.equal(parameters.get("sessionId"), null);
    assert.equal(parameters.get("threadId"), "thread-1");
    assert.equal(parameters.get("tab"), "threads");
});

const TASK_STATE: SessionDiagnosticsViewState = {
    scope: taskDetailScope(TASK_ID, WORKER_SESSION),
    sessionId: WORKER_SESSION,
    range: "24H",
    tab: "overview",
    spanOffset: 0,
    spanLimit: 50,
    spanSort: "desc",
    eventsOffset: 0,
    eventsLimit: 50,
    itemsOffset: 0,
    itemsLimit: 50,
    threadId: undefined,
    failureCategory: undefined
};

test("the task page is the session page with the task's record and its parent session", () => {
    const base = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(base));
    const markup = renderToStaticMarkup(
        SessionDiagnosticsView({
            state: TASK_STATE,
            report: {
                ...base,
                nativeSession: {
                    startedAt: null,
                    lastObservedAt: "2026-12-27T12:00:00.000Z",
                    endedAt: null,
                    model: null,
                    workspace: null,
                    workspaceBindingObserved: true
                },
                threads: base.threads.map((thread) => (thread.parentId === null ? { ...thread, cwd: "/repo/historical-task" } : thread))
            },
            observedProjectCatalog: {
                readOnly: true,
                status: "available",
                projects: [
                    {
                        projectId: "historical_task_project",
                        configuredWorkspaceIds: [],
                        repositoryIds: [],
                        checkouts: [
                            {
                                checkoutId: "historical_task_checkout",
                                checkoutRoot: "/repo/historical-task",
                                branch: "main",
                                identityKind: "git"
                            }
                        ]
                    }
                ]
            },
            diagnosticsFailure: null,
            spans: null,
            spansFailure: null,
            childUsage: null,
            task: TASK,
            spanHrefFor: () => "/usage"
        })
    );
    // The task's own record, and a link to the session that delegated it.
    assert.match(markup, /data-task-scope="true"/u);
    assert.match(markup, /data-observed-project-state="matched"/u);
    assert.match(markup, /data-observed-project="historical_task_project"/u);
    assert.match(markup, /Parent session/u);
    assert.match(markup, new RegExp(`sessionId=${encodeURIComponent(PARENT_SESSION)}`, "u"));
    // The shared session page's own tabs and metrics.
    assert.match(markup, /Threads &amp; Turns/u);
    assert.match(markup, /Router Requests/u);
    // The report the task scope read is rendered whole: the session's own
    // header is still there, above the task's own record.
    assert.match(markup, new RegExp(DIAGNOSTICS_SESSION_ID, "u"));
});

test("a shared worker session is stated rather than left to the reader", () => {
    const state: SessionDiagnosticsViewState = {
        scope: taskDetailScope(TASK_ID, WORKER_SESSION),
        sessionId: WORKER_SESSION,
        range: "24H",
        tab: "overview",
        spanOffset: 0,
        spanLimit: 50,
        spanSort: "desc",
        eventsOffset: 0,
        eventsLimit: 50,
        itemsOffset: 0,
        itemsLimit: 50,
        threadId: undefined,
        failureCategory: undefined
    };
    const markup = renderToStaticMarkup(
        SessionDiagnosticsView({
            state,
            report: sessionDiagnosticsReport() as never,
            diagnosticsFailure: null,
            spans: {
                ...evidence([]),
                providerToolActivity: {
                    status: "reported",
                    partial: false,
                    reportingAttempts: 1,
                    observedCalls: 3,
                    completedCalls: 2,
                    failedCalls: 1,
                    cancelledCalls: 0,
                    unknownOutcomes: 0,
                    unmatchedCalls: 0,
                    runningMs: 3000,
                    waitingMs: 4000,
                    attemptMs: 24_500
                }
            },
            spansFailure: null,
            childUsage: null,
            task: { ...TASK, sharedWorker: true },
            spanHrefFor: () => "/usage"
        })
    );
    assert.match(markup, /also carried another delegated task/u);
    assert.match(markup, /Counts cover the entire worker session, including other tasks/u);
    assert.match(markup, /Time in tools.*?>3 s<.*?Waiting for the model.*?>4 s<.*?Model output and setup.*?>17\.5 s</su);
    // A single delegated task records no group; that is the record, not a gap.
    assert.match(markup, /None \(single task\)/u);
});

test("the task's scope, id and lineage are stated once, in the task's own record", () => {
    const state: SessionDiagnosticsViewState = {
        scope: taskDetailScope(TASK_ID, WORKER_SESSION),
        sessionId: WORKER_SESSION,
        range: "24H",
        tab: "overview",
        spanOffset: 0,
        spanLimit: 50,
        spanSort: "desc",
        eventsOffset: 0,
        eventsLimit: 50,
        itemsOffset: 0,
        itemsLimit: 50,
        threadId: undefined,
        failureCategory: undefined
    };
    const markup = renderToStaticMarkup(
        SessionDiagnosticsView({
            state,
            report: sessionDiagnosticsReport() as never,
            diagnosticsFailure: null,
            spans: null,
            spansFailure: null,
            childUsage: null,
            task: TASK,
            spanHrefFor: () => "/usage"
        })
    );
    // The task's own record owns the task's facts: each is stated once.
    assert.equal(countOccurrences(markup, ">Task ID</dt>"), 1);
    assert.equal(countOccurrences(markup, ">Parent session</dt>"), 1);
    assert.equal(countOccurrences(markup, ">Worker session</dt>"), 1);
    // The scope header that repeated them is gone.
    assert.doesNotMatch(markup, />Scope</u);
    assert.doesNotMatch(markup, />Task window</u);
});

test("the task page says how long the worker took to change its first file, and no more than the records show", () => {
    const base = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(base));
    const counts = emptyChangeAttributionScopeCounts();
    const shown = (firstMutationAt: string | null, retainedSince: string | null, status: "partial" | "unavailable" = "partial") => {
        const direct = { ...counts, firstMutationAt };
        const markup = renderToStaticMarkup(
            SessionDiagnosticsView({
                state: TASK_STATE,
                report: {
                    ...base,
                    changeAttribution: {
                        schema: CHANGE_ATTRIBUTION_REPORT_SCHEMA,
                        coverage: { status, capturedPaths: [], gaps: [], observedAt: TASK.endedAt, retainedSince, truncated: false },
                        direct,
                        inclusive: direct,
                        delegated: counts,
                        eventsPage: { items: [], total: 0, offset: 0, limit: 50, hasMore: false }
                    }
                },
                observedProjectCatalog: { readOnly: true, status: "available", projects: [] },
                diagnosticsFailure: null,
                spans: null,
                spansFailure: null,
                childUsage: null,
                task: TASK,
                spanHrefFor: () => "/usage"
            })
        );
        const [, value = ""] = /First file change<\/dt><dd[^>]*>(.*?)<\/dd>/u.exec(markup) ?? [];
        return value.replaceAll(/<[^>]*>/gu, "");
    };
    const [before, after] = ["2026-12-01T00:00:00.000Z", "2026-12-03T12:00:10.000Z"];
    assert.equal(shown("2026-12-03T12:00:42.000Z", before), "After 42 s");
    assert.equal(shown("2026-12-03T12:00:42.000Z", after), "Within 42 s", "an earlier change may have been rotated out");
    assert.equal(shown(null, before), "None recorded");
    assert.equal(shown(null, after), "–Unknown");
    assert.equal(shown(null, null, "unavailable"), "–Unknown");
    assert.equal(shown("2026-12-03T12:45:00.000Z", before), "None recorded", "the session changed a file after the task ended");
    assert.equal(shown("2026-12-03T11:59:00.000Z", before), "–Unknown", "an earlier task's change hides this one's");
});

test("the task page says how long the worker took to run its first test, and leaves out another task's", () => {
    const base = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(base));
    const shown = (firstCalledAt: string | null, { since = "2026-12-01T00:00:00.000Z", tool = "test", partial = false } = {}) => {
        const markup = renderToStaticMarkup(
            SessionDiagnosticsView({
                state: TASK_STATE,
                report: base,
                observedProjectCatalog: { readOnly: true, status: "available", projects: [] },
                diagnosticsFailure: null,
                spans: {
                    ...evidence([]),
                    toolCalls: {
                        status: "observed",
                        partial,
                        rows: [{ server: "commands", tool, calls: 1, errors: 0, totalDurationMs: 5, slowestDurationMs: 5, firstCalledAt }]
                    }
                },
                spansFailure: null,
                childUsage: null,
                task: TASK,
                spansSince: since,
                spanHrefFor: () => "/usage"
            })
        );
        const [, value = ""] = /First test run<\/dt><dd[^>]*>(.*?)<\/dd>/u.exec(markup) ?? [];
        return value.replaceAll(/<[^>]*>/gu, "");
    };
    const during = "2026-12-03T12:00:42.000Z";
    assert.equal(shown(during), "After 42 s");
    assert.equal(shown(during, { since: "2026-12-03T12:00:10.000Z" }), "Within 42 s", "the page's period starts after the task");
    assert.equal(shown(during, { tool: "typecheck" }), "None recorded");
    assert.equal(shown(during, { tool: "typecheck", partial: true }), "–Unknown");
    assert.equal(shown("2026-12-02T00:00:00.000Z"), "–Unknown", "an earlier task's test hides this one's");
    assert.equal(shown("2027-01-01T00:00:00.000Z"), "None recorded", "a later task ran it");
    assert.equal(shown(null), "–Unknown");
});

test("the task page says how much of the task the gateway's tools were running, only when the time is this task's", () => {
    const base = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(base));
    const shown = (
        toolElapsedMs: number | null,
        task: { durationMs?: number | null; sharedWorker?: boolean } = {},
        since = "2026-12-01T00:00:00.000Z"
    ) => {
        const markup = renderToStaticMarkup(
            SessionDiagnosticsView({
                state: TASK_STATE,
                report: base,
                observedProjectCatalog: { readOnly: true, status: "available", projects: [] },
                diagnosticsFailure: null,
                spans: { ...evidence([]), toolElapsedMs },
                spansFailure: null,
                childUsage: null,
                task: { ...TASK, durationMs: 60_000, sharedWorker: false, ...task },
                spansSince: since,
                spanHrefFor: () => "/usage"
            })
        );
        const [, value = ""] = /Time in MCP tools<\/dt><dd[^>]*>(.*?)<\/dd>/u.exec(markup) ?? [];
        return value.replaceAll(/<[^>]*>/gu, "");
    };
    assert.equal(shown(15_000), "15 s (25%)");
    assert.equal(shown(15_000, { durationMs: null }), "15 s", "a running task has no whole to compare with");
    assert.equal(shown(15_000, { sharedWorker: true }), "–Unknown");
    assert.equal(shown(null), "–Unknown");
    const late = "2026-12-20T00:00:00.000Z";
    assert.equal(shown(15_000, {}, late), "At least 15 s");
    assert.equal(shown(0, {}, late), "–Unknown");
});
