import assert from "node:assert/strict";
import test from "node:test";

import {
    CHANGE_ATTRIBUTION_REPORT_SCHEMA,
    emptyChangeAttributionScopeCounts,
    isSessionDiagnosticsReport,
    type SessionChangeAttributionReport
} from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { sessionDiagnosticsReport } from "../e2e/session-diagnostics-fixture.ts";
import { ChangeAttributionPanel } from "../src/features/usage/ChangeAttributionPanel.ts";
import { SessionDiagnosticsView } from "../src/features/usage/SessionDiagnosticsView.ts";
import { sessionDetailScope } from "../src/lib/routes.ts";
import { changeAttributionWindowForSelection, usageViewStateFromSearchParameters } from "../src/lib/server/usage-page-state.ts";

function sampleReport(overrides?: Partial<SessionChangeAttributionReport>): SessionChangeAttributionReport {
    return {
        schema: CHANGE_ATTRIBUTION_REPORT_SCHEMA,
        coverage: {
            status: "partial",
            capturedPaths: ["mcp_filesystem (edit_file)", "mcp_commands (git_commit)"],
            gaps: ["direct_shell_outside_mcp_gateway"],
            observedAt: "2026-12-08T12:00:00.000Z",
            truncated: false
        },
        direct: {
            ...emptyChangeAttributionScopeCounts(),
            distinctFilesTouched: 1,
            mutationEvents: 1,
            filesModified: 1,
            linesAdded: 12,
            linesRemoved: 3,
            lineMeasurementStatus: "complete",
            uncommittedFilesTouched: 1
        },
        delegated: {
            ...emptyChangeAttributionScopeCounts(),
            commits: 1,
            distinctFilesTouched: 1,
            mutationEvents: 1,
            filesAdded: 1,
            linesAdded: null,
            linesRemoved: null,
            lineMeasurementStatus: "partial",
            committedFilesChanged: 1
        },
        inclusive: {
            ...emptyChangeAttributionScopeCounts(),
            commits: 1,
            distinctFilesTouched: 2,
            mutationEvents: 2,
            filesAdded: 1,
            filesModified: 1,
            linesAdded: null,
            linesRemoved: null,
            lineMeasurementStatus: "partial",
            committedFilesChanged: 1,
            uncommittedFilesTouched: 1
        },
        eventsPage: {
            items: [
                {
                    eventId: "evt-1",
                    kind: "file_mutation",
                    timestamp: "2026-12-08T11:30:00.000Z",
                    scopeRelation: "delegated",
                    workspaceKey: "AutoDev",
                    worktreeId: "fedcba9876543210fedcba9876543210",
                    source: "mcp_filesystem",
                    tool: "edit_file",
                    operation: "modified",
                    path: "console/src/features/usage/ChangeAttributionPanel.ts",
                    previousPath: null,
                    commitSha: null,
                    isAmend: null,
                    filesChanged: null,
                    linesAdded: 12,
                    linesRemoved: 3,
                    lineStatus: "measured",
                    partial: false,
                    role: "worker",
                    provider: "claude",
                    model: "claude-sonnet",
                    commitActorRole: null,
                    commitActorProvider: null,
                    attribution: null,
                    sessionId: "child-worker-1",
                    taskId: "task-12345678-90",
                    parentSessionId: "root-session-1",
                    goalId: null
                }
            ],
            total: 120,
            offset: 50,
            limit: 50,
            hasMore: true
        },
        ...overrides
    };
}

test("commit evidence keeps the short SHA visible and offers the exact SHA for copying", () => {
    const fullSha = "0123456789abcdef0123456789abcdef01234567";
    const base = sampleReport();
    const fileEvent = base.eventsPage.items[0];
    assert.ok(fileEvent);
    const report = sampleReport({
        eventsPage: {
            ...base.eventsPage,
            items: [
                {
                    ...fileEvent,
                    eventId: "commit-1",
                    kind: "git_commit",
                    source: "mcp_commands",
                    tool: "git_commit",
                    operation: "commit",
                    path: null,
                    previousPath: null,
                    commitSha: fullSha,
                    isAmend: false,
                    filesChanged: 2,
                    linesAdded: null,
                    linesRemoved: null
                }
            ]
        }
    });
    const markup = renderToStaticMarkup(React.createElement(ChangeAttributionPanel, { report }));

    assert.ok(markup.includes(fullSha.slice(0, 12)));
    assert.equal(markup.includes(fullSha), false);
    assert.match(markup, /aria-label="Copy exact commit SHA"/u);
});

test("changeAttributionWindowForSelection resolves preset ranges from now and expands custom date-only bounds inclusively", () => {
    const now = new Date("2026-12-08T12:00:00.000Z");

    const preset24h = usageViewStateFromSearchParameters({ range: "24H" }, now).selection;
    assert.deepEqual(changeAttributionWindowForSelection(preset24h, now), {
        since: "2026-12-07T12:00:00.000Z",
        until: "2026-12-08T12:00:00.000Z"
    });

    const custom = usageViewStateFromSearchParameters({ range: "CUSTOM", startDate: "2026-12-01", endDate: "2026-12-08" }, now).selection;
    assert.deepEqual(changeAttributionWindowForSelection(custom, now), {
        since: "2026-12-01T00:00:00.000Z",
        until: "2026-12-08T23:59:59.999Z"
    });

    const active = usageViewStateFromSearchParameters({ range: "ACTIVE_SESSIONS" }, now).selection;
    assert.deepEqual(changeAttributionWindowForSelection(active, now), {});
});

test("ChangeAttributionPanel renders partial line semantics, lineage breakdown, pagination, and customRange links", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ChangeAttributionPanel, {
            report: sampleReport(),
            range: "CUSTOM",
            customRange: { startDate: "2026-12-01", endDate: "2026-12-08" },
            pageHrefFor: (offset) => `/usage?range=CUSTOM&changesOffset=${offset}`
        })
    );
    assert.match(markup, /data-change-attribution-panel="partial"/u);
    assert.match(markup, /Partial coverage/u);
    assert.match(markup, /≥ 1 commits/u);
    assert.match(markup, /Unavailable \(partial\)/u);
    assert.match(markup, /Direct \(this scope only\)/u);
    assert.match(markup, /Delegated \(verified descendants\)/u);
    assert.match(markup, /Inclusive \(deduplicated union\)/u);
    assert.match(markup, /changesOffset=100/u);
    assert.match(markup, /startDate=2026-12-01/u);
    assert.match(markup, /endDate=2026-12-08/u);
});

test("the file breakdown and the line totals are read in the colours a diff is read in", () => {
    const markup = renderToStaticMarkup(React.createElement(ChangeAttributionPanel, { report: sampleReport() }));

    // The breakdown card: one added, one modified, none deleted, none renamed.
    assert.match(markup, /<span class="text-diff-added" title="Added files">\+1<\/span>/u);
    assert.match(markup, /<span class="text-diff-modified" title="Modified files">~1<\/span>/u);
    assert.match(markup, /<span class="text-diff-removed" title="Deleted files">-0<\/span>/u);
    assert.match(markup, /<span class="text-diff-renamed" title="Renamed files">R0<\/span>/u);
    // The direct scope's measured lines: twelve added, three removed.
    assert.match(markup, /<span class="text-diff-added" title="Added lines">\+12<\/span>/u);
    assert.match(markup, /<span class="text-diff-removed" title="Removed lines">-3<\/span>/u);
});

test("ChangeAttributionPanel renders explicit unavailable and zero-activity states", () => {
    const unavailable = renderToStaticMarkup(
        React.createElement(ChangeAttributionPanel, {
            report: null,
            unavailableMessage: "Control API credential is not configured."
        })
    );
    assert.match(unavailable, /data-change-attribution-panel="unavailable"/u);
    assert.match(unavailable, /Control API credential is not configured\./u);

    const emptyReport = sampleReport({
        direct: emptyChangeAttributionScopeCounts(),
        delegated: emptyChangeAttributionScopeCounts(),
        inclusive: emptyChangeAttributionScopeCounts(),
        eventsPage: { items: [], total: 0, offset: 0, limit: 50, hasMore: false }
    });
    const empty = renderToStaticMarkup(React.createElement(ChangeAttributionPanel, { report: emptyReport }));
    assert.match(empty, /Observed zero source-confirmed file mutations or commits in this scope\./u);
    // No mutation to measure is a measured zero lines, not a missing reading.
    assert.match(empty, /Lines changed<\/dt>[\s\S]{0,300}?>None</u);
    assert.doesNotMatch(empty, /Lines: <!-- -->Not observed/u);
});

test("SessionDiagnosticsView Changes tab renders ChangeAttributionPanel with tab-preserving pagination hrefs", () => {
    const baseReport = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(baseReport));
    const report = {
        ...baseReport,
        changeAttribution: sampleReport()
    };
    const markup = renderToStaticMarkup(
        React.createElement(SessionDiagnosticsView, {
            state: {
                scope: sessionDetailScope("session-root-1"),
                sessionId: "session-root-1",
                range: "24H",
                tab: "changes",
                spanOffset: 0,
                spanLimit: 50,
                spanSort: "desc",
                eventsOffset: 0,
                eventsLimit: 50,
                itemsOffset: 0,
                itemsLimit: 50,
                changesOffset: 50,
                threadId: undefined,
                failureCategory: undefined
            },
            report,
            diagnosticsFailure: null,
            spans: null,
            spansFailure: null,
            spanHrefFor: (offset) => `/usage?sessionId=session-root-1&tab=spans&spanOffset=${offset}`
        })
    );
    assert.match(markup, /data-change-attribution-panel="partial"/u);
    assert.match(markup, /tab=changes/u);
    assert.match(markup, /changesOffset=100/u);
});
