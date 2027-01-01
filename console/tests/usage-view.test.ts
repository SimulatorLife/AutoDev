import assert from "node:assert/strict";
import test from "node:test";

import type {
    ControlApiMcpRuntimeResponse,
    McpServerResource,
    UsageFilterSelection,
    UsageMetricsData,
    UsageTraceDetail,
    UsageTraceList
} from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { liveSessionColumns } from "../src/components/tables/live-session-columns.ts";
import { formatLatencyMs } from "../src/components/ui/metrics.ts";
import { formatCacheRate, type UsageMcpInventory, UsageView } from "../src/features/usage/UsageView.ts";

const selection: UsageFilterSelection = {
    range: "7D",
    values: { provider: ["openai"], skill: ["agent-skill"] }
};
const compactionSelection: UsageFilterSelection = {
    range: "7D",
    values: {
        workspace: ["repo-a"],
        model: ["gpt-6-luna"],
        agent: ["orchestrator"]
    }
};

const unobservedGitChanges: UsageMetricsData["gitChanges"] = {
    status: "not-observed",
    notApplicableReason: null,
    unsupportedFilters: [],
    partial: null,
    breakdownsPartial: false,
    commitsOverTime: null,
    commitsOverTimePartial: false,
    commits: null,
    filesChanged: null,
    filesAdded: null,
    filesDeleted: null,
    linesAdded: null,
    linesRemoved: null,
    partialCommits: null,
    commitsByWorkspace: null,
    commitsByProvider: null,
    commitsByAgent: null
};

const unobservedAgentLaunchSummary: UsageMetricsData["agentLaunches"]["root"] = {
    attempted: null,
    admitted: null,
    rejected: null,
    started: null,
    failedBeforeStart: null,
    resolved: null,
    unresolvedInRange: null,
    launchSuccessRatePercent: null,
    succeeded: null,
    failed: null,
    cancelled: null,
    rejectionReasons: null
};

const unobservedAgentLaunches: UsageMetricsData["agentLaunches"] = {
    status: "not-observed",
    notApplicableReason: null,
    unsupportedFilters: [],
    preSelectionApplicable: true,
    preSelectionUnsupportedFilters: [],
    breakdownsPartial: false,
    root: unobservedAgentLaunchSummary,
    child: unobservedAgentLaunchSummary,
    failedBeforeStartByProvider: null,
    attemptsByRole: null
};

const observedMetrics: UsageMetricsData = {
    logicalRequests: 42,
    unobservedSignals: [],
    totalInputTokens: 1200,
    totalOutputTokens: 300,
    cacheReadRate: 25,
    p95LatencyMs: 1250,
    p95ProviderQueueMs: null,
    p95ProviderSiteMs: null,
    estimatedCostUsd: 0.0081,
    physicalAttempts: 48,
    mcpCalls: 5,
    p95McpDurationMs: 30,
    mcpErrors: 0,
    failedAttempts: 2,
    attemptErrorsByProvider: [{ provider: "openai", count: 2 }],
    contextCompactions: 3,
    contextCompactionRatePercent: (3 / 42) * 100,
    contextCompactionsOverTime: [
        { bucket: "10/06 00:00", count: 1 },
        { bucket: "10/07 00:00", count: 2 }
    ],
    contextCompactionsByWorkspace: [{ name: "repo-a", count: 3 }],
    contextCompactionsByModel: [{ name: "gpt-6-luna", count: 3 }],
    contextCompactionsByAgent: [{ name: "orchestrator", count: 3 }],
    contextCompactionsByProvider: [{ name: "anthropic", count: 3 }],
    contextCompactionsUnsupportedFilters: [],
    contextCompactionsBreakdownsPartial: false,
    gitChanges: {
        status: "observed",
        notApplicableReason: null,
        unsupportedFilters: [],
        partial: true,
        breakdownsPartial: true,
        commitsOverTime: Array.from({ length: 12 }, (_, index) => ({
            bucket: new Date(Date.UTC(2026, 9, 1) + Math.floor((7 * 24 * 60 * 60 * 1000 * index) / 12)).toISOString(),
            count: index === 1 || index === 10 ? 1 : 0
        })),
        commitsOverTimePartial: false,
        commits: 2,
        filesChanged: 4,
        filesAdded: 2,
        filesDeleted: 1,
        linesAdded: null,
        linesRemoved: null,
        partialCommits: 1,
        commitsByWorkspace: [{ name: "repo-a", count: 2 }],
        commitsByProvider: [{ name: "codex", count: 2 }],
        commitsByAgent: [{ name: "worker", count: 2 }]
    },
    skillEventsByEvent: [{ event: "used", count: 4 }],
    requestsByRole: [{ role: "Default", count: 42 }],
    requestsByModel: [
        { model: "autodev/orchestrator", count: 28 },
        { model: "autodev/worker", count: 14 }
    ],
    requestsByWorkspace: {
        rows: [{ workspace: "repo-a", count: 42 }],
        partial: false
    },
    agentLaunches: {
        status: "observed",
        notApplicableReason: null,
        unsupportedFilters: [],
        preSelectionApplicable: true,
        preSelectionUnsupportedFilters: [],
        breakdownsPartial: false,
        root: {
            attempted: 6,
            admitted: 5,
            rejected: 1,
            started: 4,
            failedBeforeStart: 1,
            resolved: 6,
            unresolvedInRange: 0,
            launchSuccessRatePercent: (4 / 6) * 100,
            succeeded: 3,
            failed: 1,
            cancelled: 0,
            rejectionReasons: [{ name: "dispatch_refused", count: 1 }]
        },
        child: {
            attempted: 4,
            admitted: 2,
            rejected: 2,
            started: 2,
            failedBeforeStart: 0,
            resolved: 4,
            unresolvedInRange: 0,
            launchSuccessRatePercent: 50,
            succeeded: 1,
            failed: 0,
            cancelled: 1,
            rejectionReasons: [{ name: "concurrency_limit", count: 2 }]
        },
        failedBeforeStartByProvider: [{ name: "codex", count: 1 }],
        attemptsByRole: [
            { name: "orchestrator", count: 6 },
            { name: "worker", count: 4 }
        ]
    },
    attemptsByProvider: [{ provider: "openai", count: 48 }],
    attemptsByModel: [
        { model: "gpt-5.4", count: 36 },
        { model: "claude-sonnet-4-5", count: 12 }
    ],
    mcpCallsByServer: null,
    mcpCallsByServerPartial: false,
    mcpToolCallsByServerAndTool: [{ server: "playwright", tool: "browser_snapshot", calls: 5, p50DurationMs: 12, p95DurationMs: 30 }],
    mcpToolCallsByServerAndToolPartial: false,
    mcpToolErrorsByServerAndTool: [],
    mcpToolErrorsByServerAndToolPartial: false
};

test("Usage renders Git output without double-counting file subsets or hiding partial diffs", () => {
    const markup = renderToStaticMarkup(React.createElement(UsageView, { metrics: observedMetrics }));

    assert.match(markup, /data-git-change-output="observed"/u);
    assert.match(markup, /Agent Commits/u);
    assert.match(markup, /Agent Commits Over Time/u);
    assert.match(markup, /Files Changed/u);
    assert.match(markup, /Subset of files changed/u);
    assert.match(markup, /Partial diff measurements were recorded for 1 commit/u);
    assert.match(markup, /line totals are unavailable/u);
    assert.match(markup, /Lines Added \/ Removed<\/dt>[\s\S]{0,400}?data-stat-unobserved="true"/u);
    assert.match(markup, /reached its result limit/u);
    assert.match(markup, /Commits by workspace/u);
    assert.match(markup, /Commits by provider/u);
    assert.match(markup, /Commits by agent role/u);
    // The file counts carry their direction in the colour that direction wears.
    assert.match(markup, /<span class="text-diff-added" title="Added files">\+2<\/span>/u);
    assert.match(markup, /<span class="text-diff-removed" title="Deleted files">-1<\/span>/u);
});

test("Usage shows the cached share of the prompt, and leaves it unobserved when no cache read was reported", () => {
    const markup = renderToStaticMarkup(React.createElement(UsageView, { metrics: observedMetrics }));
    const at = markup.indexOf("Cache-read Rate");
    assert.ok(at !== -1, "the cache-read rate card");
    assert.ok(markup.slice(at, at + 400).includes(formatCacheRate(25)), "the card shows the cached share of the prompt");

    // A window whose evidence carries no cache read leaves the rate unobserved:
    // a prompt nobody read from a cache is not a prompt with a zero cache read.
    const unobserved = renderToStaticMarkup(React.createElement(UsageView, { metrics: { ...observedMetrics, cacheReadRate: null } }));
    assert.match(unobserved, /Cache-read Rate[\s\S]*?Unknown/u);
});

test("Usage splits attempt latency into the provider queue wait and the time on it", () => {
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: {
                ...observedMetrics,
                p95ProviderQueueMs: 12_500,
                p95ProviderSiteMs: 101_400
            }
        })
    );
    assert.match(markup, /Attempt latency/u);
    for (const [title, ms] of [
        ["P95 Provider Queue", 12_500],
        ["P95 Provider On-site", 101_400]
    ] as const) {
        const at = markup.indexOf(title);
        assert.ok(at !== -1, title);
        assert.ok(markup.slice(at, at + 600).includes(formatLatencyMs(ms)), `${title} shows ${formatLatencyMs(ms)}`);
    }

    // An attempt that reports no phases leaves the cards unobserved, not zero.
    const unreported = renderToStaticMarkup(React.createElement(UsageView, { metrics: observedMetrics }));
    assert.match(unreported, /P95 Provider Queue[\s\S]*?Unknown/u);
});

test("Usage carries the session scope in the top bar, not in a metric filter", () => {
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: observedMetrics,
            selection: { range: "7D", values: {} }
        })
    );

    // The session id is a view scope carried by the page's own filter form, so
    // the scope is addressable and the page's answer is server-rendered. The
    // same field is the Usage ID search, so it also names the task and goal IDs
    // it accepts (target state: "Free-form search").
    assert.match(markup, /data-text-field="usage-session-id"/u);
    assert.match(markup, /name="sessionId"/u);
    assert.match(markup, /placeholder="Search session, goal, task, workspace, provider, model, role…"/u);
    assert.match(markup, /action="\/usage"/u);
    assert.doesNotMatch(markup, /data-feature="usage-session-lookup"/u);
    assert.doesNotMatch(markup, /action="\/api\/usage\/session"/u);
    // The session is a scope, not a filter option: no select offers it, and the
    // bounded filter dimensions stay the ones the telemetry source knows.
    assert.doesNotMatch(markup, /<select[^>]*name="session/u);
    for (const dimension of ["workspace", "provider", "model", "agent", "skill"]) {
        assert.match(markup, new RegExp(`name="${dimension}[^"]*"`, "u"));
    }
});

test("a session scope replaces the fleet body and offers a way back", () => {
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: observedMetrics,
            selection: { range: "7D", values: {} },
            sessionScope: {
                sessionId: "01a0ba14-d54c-78f2-9367-3f80e9a8f75f",
                invalid: false,
                rawSessionId: "01a0ba14-d54c-78f2-9367-3f80e9a8f75f"
            },
            sessionView: React.createElement("p", null, "session diagnostics")
        })
    );

    assert.match(markup, /data-usage-session-scoped="true"/u);
    assert.match(markup, /session diagnostics/u);
    assert.match(markup, /Clear session/u);
    // The fleet's own metrics are a different question, and they are gone.
    assert.doesNotMatch(markup, /Requests &amp; model usage/u);
});

test("Active Sessions does not present an historical session query", () => {
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: observedMetrics,
            selection: { range: "ACTIVE_SESSIONS", values: {} }
        })
    );

    assert.doesNotMatch(markup, /data-feature="usage-session-lookup"/u);
});

test("Usage links provider and role labels without guessing unknown workspace identities", () => {
    const metrics: UsageMetricsData = {
        ...observedMetrics,
        contextCompactionsByWorkspace: [{ name: "SimulatorLife/FixtureGame", count: 3 }],
        requestsByRole: [{ role: "orchestrator", count: 42 }],
        gitChanges: {
            ...observedMetrics.gitChanges,
            commitsByWorkspace: [{ name: "SimulatorLife/FixtureGame", count: 2 }],
            commitsByProvider: [{ name: "openai", count: 2 }],
            commitsByAgent: [{ name: "orchestrator", count: 2 }]
        }
    };
    const markup = renderToStaticMarkup(React.createElement(UsageView, { metrics }));

    assert.ok(markup.includes('href="/providers/openai"'));
    const projectCommits = markup.slice(markup.indexOf("Commits by workspace"), markup.indexOf("Commits by provider"));
    assert.match(projectCommits, /Unknown workspace/u);
    assert.doesNotMatch(projectCommits, /SimulatorLife\/FixtureGame/u);
    assert.doesNotMatch(projectCommits, /href="\/workspaces\//u);
    assert.ok(markup.includes('href="/agents/orchestrator"'));
    assert.ok(!markup.includes('href="/workspaces/repo-a'));
    assert.ok(!markup.includes('href="/workspaces/autodev'));
});

test("a panel whose signal cannot answer the selection is not reported as unobserved", () => {
    // The source observed the signal; the selected filter is what rules it
    // out. Reporting that as "not observed" tells the reader a capture is
    // missing when it is there -- which is exactly how a working metric gets
    // mistaken for a broken one.
    const metrics: UsageMetricsData = {
        ...observedMetrics,
        contextCompactions: null,
        contextCompactionRatePercent: null,
        contextCompactionsOverTime: null,
        contextCompactionsByWorkspace: null,
        contextCompactionsByModel: null,
        contextCompactionsByAgent: null,
        contextCompactionsByProvider: null,
        contextCompactionsUnsupportedFilters: ["provider"]
    };
    const markup = renderToStaticMarkup(React.createElement(UsageView, { metrics }));

    assert.doesNotMatch(markup, /breakdown not observed/u);
    assert.doesNotMatch(markup, /data unavailable/u);
    assert.match(markup, /Agent-role compaction breakdown is unavailable for the selected provider filter/u);
    assert.match(markup, /Requested-model compaction breakdown is unavailable for the selected provider filter/u);
    // The counts are ruled out by the selection, not missing from the source.
    assert.match(markup, /Not applicable/u);
});

test("a signal the Runtime does not publish says so, and why", () => {
    // The Runtime declares the signals it cannot observe. A panel that counts
    // one of them must say that the signal was never recorded here -- with
    // the reason -- rather than showing the zero the aggregate carries.
    const metrics: UsageMetricsData = {
        ...observedMetrics,
        contextCompactions: null,
        contextCompactionRatePercent: null,
        contextCompactionsOverTime: null,
        contextCompactionsByWorkspace: null,
        contextCompactionsByModel: null,
        contextCompactionsByAgent: null,
        contextCompactionsByProvider: null,
        unobservedSignals: [
            {
                signal: "context-compaction",
                reason: "A context compaction happens inside the agent that owns the context."
            }
        ]
    };
    const markup = renderToStaticMarkup(React.createElement(UsageView, { metrics }));

    assert.match(markup, /data-observation-signal="context-compaction"/u);
    assert.match(markup, /Context compaction data is unavailable here: A context compaction happens inside the agent/u);
    // The zero the aggregate carries is never rendered as a count.
    assert.doesNotMatch(markup, />3</u);
});

test("an unobserved signal is still reported as unobserved", () => {
    // The opposite failure: a signal that really was not observed must not
    // borrow the wording that belongs to a filter the signal cannot answer.
    const metrics: UsageMetricsData = {
        ...observedMetrics,
        contextCompactionsByAgent: null,
        contextCompactionsUnsupportedFilters: []
    };
    const markup = renderToStaticMarkup(React.createElement(UsageView, { metrics }));

    assert.match(markup, /Agent-role compaction breakdown is unavailable/u);
});

test("unobserved Git status alone does not make the Usage page look observed", () => {
    const metrics: UsageMetricsData = {
        ...observedMetrics,
        logicalRequests: null,
        totalInputTokens: null,
        totalOutputTokens: null,
        cacheReadRate: null,
        p95LatencyMs: null,
        p95ProviderQueueMs: null,
        p95ProviderSiteMs: null,
        estimatedCostUsd: null,
        physicalAttempts: null,
        mcpCalls: null,
        p95McpDurationMs: null,
        mcpErrors: null,
        failedAttempts: null,
        attemptErrorsByProvider: null,
        contextCompactions: null,
        contextCompactionRatePercent: null,
        contextCompactionsOverTime: null,
        contextCompactionsByWorkspace: null,
        contextCompactionsByModel: null,
        contextCompactionsByAgent: null,
        contextCompactionsByProvider: null,
        skillEventsByEvent: null,
        requestsByRole: null,
        requestsByModel: null,
        requestsByWorkspace: null,
        attemptsByProvider: null,
        attemptsByModel: null,
        mcpToolCallsByServerAndTool: null,
        mcpToolErrorsByServerAndTool: null,
        agentLaunches: unobservedAgentLaunches,
        gitChanges: unobservedGitChanges
    };
    const markup = renderToStaticMarkup(React.createElement(UsageView, { metrics }));

    assert.match(markup, /data-usage-observed="false"/u);
    assert.match(markup, /No source-confirmed AutoDev commits were recorded/u);
});

test("Usage active-session stats and detail use the shared section spacing", () => {
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            selection: { range: "ACTIVE_SESSIONS", values: {} },
            activeSessions: {
                schema: "autodev-usage-active-sessions-v4",
                lifecycle: "ready",
                lifecycleChangedAt: "2026-10-01T12:00:00.000Z",
                identifiedSessionCount: 4,
                activeSubagentThreads: 1,
                inFlightRequests: 0,
                sessionIdentities: [
                    {
                        sessionId: "session-fixture-a",
                        state: "active",
                        lastActivityAt: 1_760_000_000_000,
                        provider: "claude",
                        model: "opus",
                        role: "orchestrator",
                        clientSurface: "codex_desktop"
                    },
                    {
                        sessionId: "session-fixture-b",
                        state: "tool_wait",
                        lastActivityAt: 1_760_000_001_000,
                        provider: null,
                        model: null,
                        role: null,
                        clientSurface: null
                    },
                    {
                        sessionId: "abc",
                        state: "resumed",
                        lastActivityAt: 1_760_000_002_000,
                        provider: null,
                        model: null,
                        role: null,
                        clientSurface: "codex_exec"
                    },
                    {
                        sessionId: "native:chatgpt:aaaaaaaaaaaaaaaaaaaaaaaa",
                        state: "user_wait",
                        lastActivityAt: 1_760_000_003_000,
                        provider: "opencli-chatgpt",
                        model: null,
                        role: null,
                        clientSurface: "chatgpt"
                    }
                ],
                sessionIdentitiesPartial: false,
                unattributedLiveActivityCount: 0
            }
        })
    );

    assert.match(markup, /Active Sessions<\/h2><div class="flex flex-col gap-6 [^"]*"><div class="[^"]*" data-stat-grid="3">/u);
    assert.match(markup, /session-…re-a/u);
    assert.match(markup, /••••/u);
    // The rendered identity stays masked; the link carries it, because the
    // session scope is addressable and a link that cannot name its session
    // cannot open it.
    assert.doesNotMatch(markup, />session-fixture-a</u);
    assert.doesNotMatch(markup, />abc</u);
    assert.match(markup, /sessionId=session-fixture-a/u);
    assert.match(markup, /aria-label="Active sessions"/u);
    assert.match(markup, /ChatGPT \(plugin\)/u);
    // One count, of the sessions the list shows.
    assert.match(markup, /Active Sessions<\/dt><\/div><dd[^>]*><div[^>]*><span[^>]*>4</u);
    for (const activity of ["Working", "Running a tool", "Resumed", "No tool running"]) assert.ok(markup.includes(`>${activity}<`), activity);
    assert.match(markup, /opencli-chatgpt/u);
    for (const value of ["Client", "Provider", "Model", "Role", "Codex app", "codex exec", "claude", "opus", "orchestrator"]) {
        assert.match(markup, new RegExp(value, "u"));
    }
    assert.match(markup, /Unknown/u);
    assert.ok(markup.includes('href="/providers/claude"'));
    assert.ok(markup.includes('href="/providers/claude/models/opus"'));
    assert.ok(markup.includes('href="/agents/orchestrator"'));
});

test("only a session you drive reads as waiting for you", () => {
    const column = liveSessionColumns().find(({ id }) => id === "activity");
    const activity = (role: string | null) => {
        const original = {
            sessionId: "session-between-turns",
            state: "user_wait",
            lastActivityAt: 1_760_000_003_000,
            provider: "claude",
            model: null,
            role,
            clientSurface: "claude_code"
        };
        return (column?.cell as (context: unknown) => string)({ row: { original } });
    };
    assert.equal(activity("orchestrator"), "Waiting for you");
    assert.equal(activity(null), "Waiting for you");
    assert.equal(activity("worker"), "Waiting for its next turn");
});

test("UsageView keeps scope filters but omits metrics until a snapshot is validated", () => {
    const markup = renderToStaticMarkup(React.createElement(UsageView, { selection }));

    assert.match(markup, /Usage scope:/);
    assert.match(markup, /Provider:/);
    assert.match(markup, /value="openai"/);
    assert.match(markup, /Skill:/);
    assert.match(markup, /value="agent-skill"/);
    assert.match(markup, /data-usage-observed="false"/);
    assert.doesNotMatch(markup, /Requests &amp; model usage/);
    assert.doesNotMatch(markup, /Each counted once, however many attempts it took/);
    assert.doesNotMatch(markup, /Requests by Agent Role/);
    assert.doesNotMatch(markup, /Calls by server and backend tool/);
});

test("Usage labels the telemetry dimension Workspace while keeping its workspace query key", () => {
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: observedMetrics,
            selection: compactionSelection
        })
    );

    assert.match(markup, /Workspace:/u);
    assert.match(markup, /name="workspace" value="repo-a"/u);
    assert.match(markup, /Context Compactions by Workspace/u);
    assert.doesNotMatch(markup, /Context Compactions by Project/u);
});

test("UsageView groups validated request, reliability, skill, and MCP metrics with shared components", () => {
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: observedMetrics,
            selection: compactionSelection
        })
    );

    assert.match(markup, /Requests &amp; model usage/);
    assert.match(markup, /Estimated Cost/);
    assert.match(markup, /\$0\.0081/);
    assert.match(markup, /Each counted once, however many attempts it took/);
    assert.match(markup, />42</);
    assert.match(markup, /Requests by Agent Role/);
    assert.match(markup, /MCP tool activity/);
    assert.match(markup, /Calls by server and backend tool/);
    assert.match(markup, /Failed Provider Attempts/);
    assert.match(markup, /Context Compactions/);
    assert.match(markup, /Compactions per Request/);
    assert.match(markup, /Context Compactions Over Time/);
    assert.match(markup, /Context Compactions by Workspace/);
    assert.match(markup, /Context Compactions by Requested Model/);
    assert.match(markup, /Context Compactions by Agent Role/);
    assert.match(markup, /Context Compactions by Provider/);
    assert.match(markup, /anthropic/);
    assert.match(markup, /Failed attempts by provider/);
    assert.match(markup, /Skill activity by event/);
    assert.doesNotMatch(markup, /Shim-owned/);
    assert.match(markup, /data-usage-observed="true"/);

    const reliabilityStart = markup.indexOf("Reliability &amp; context");
    const skillActivityStart = markup.indexOf("Skill activity", reliabilityStart);
    const reliabilitySection = markup.slice(reliabilityStart, skillActivityStart);
    // The section heading is an `h2`: the shell's own `h1` names the page, and
    // the Usage page used to start at `h3`, so its outline skipped a level
    // before anything was said about the page.
    assert.match(
        reliabilitySection,
        /<\/h2><div class="flex flex-col gap-6 [^"]*"><div class="[^"]*" data-stat-grid="4">[\s\S]*Failed attempts by provider/u
    );
});

test("UsageView fails compaction widgets closed for unsupported provider and skill scopes", () => {
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: {
                ...observedMetrics,
                contextCompactions: null,
                contextCompactionRatePercent: null,
                contextCompactionsOverTime: null,
                contextCompactionsByWorkspace: null,
                contextCompactionsByModel: null,
                contextCompactionsByAgent: null,
                contextCompactionsByProvider: null,
                contextCompactionsUnsupportedFilters: ["provider", "skill"]
            },
            selection
        })
    );
    assert.match(markup, /data-context-compaction-scope="not-applicable"/u);
    assert.match(markup, /provider and skill filters/u);
    assert.match(markup, /Context compaction data is unavailable/u);
    // The panels say the selection rules the signal out. They do not claim the
    // source never reported it -- that is a different fact, and reporting it
    // as a missing capture sends the reader after a metric that is there.
    assert.match(markup, /Compaction time-series data is unavailable for the selected provider and skill filters/u);
    assert.doesNotMatch(markup, /Compaction time-series data unavailable/u);
});

test("UsageView shows the bounded recent-attempt table and preserves filters when opening a trace", () => {
    const traceList: UsageTraceList = {
        kind: "observed",
        partial: true,
        attempts: [
            {
                spanId: "0123456789abcdef",
                timestamp: "2026-10-07T12:00:00.000Z",
                durationNs: 1_250_000,
                statusCode: "ERROR",
                provider: "openai",
                model: "gpt-6-luna",
                role: "orchestrator"
            }
        ]
    };
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: {
                ...observedMetrics,
                contextCompactions: null,
                contextCompactionRatePercent: null,
                contextCompactionsOverTime: null,
                contextCompactionsByWorkspace: null,
                contextCompactionsByModel: null,
                contextCompactionsByAgent: null,
                contextCompactionsByProvider: null,
                contextCompactionsUnsupportedFilters: ["provider", "skill"]
            },
            traceList,
            selection
        })
    );

    assert.match(markup, /Recent provider attempts/);
    assert.match(markup, /This list is partial/);
    assert.match(markup, /Time/);
    assert.doesNotMatch(markup, /Time \(UTC\)/);
    assert.match(markup, /gpt-6-luna/);
    assert.match(markup, /data-trace-status="ERROR"/);
    assert.match(
        markup,
        /href="\/usage\?range=7D&amp;provider=openai&amp;skill=agent-skill&amp;spanId=0123456789abcdef&amp;attempt=0123456789abcdef"/
    );
});

test("UsageView renders bounded trace detail with an explicit way back to recent attempts", () => {
    const detail: UsageTraceDetail = {
        schema: "autodev-openlit-trace-detail-v1",
        traceId: "0123456789abcdef0123456789abcdef",
        selectedSpanId: "0123456789abcdef",
        partial: true,
        spans: [
            {
                spanId: "fedcba9876543210",
                parentSpanId: null,
                spanName: "autodev.logical_request",
                serviceName: "autodev-router",
                timestamp: "2026-10-07T11:59:59.000Z",
                durationNs: 2_000_000,
                statusCode: "OK"
            },
            {
                spanId: "0123456789abcdef",
                parentSpanId: "fedcba9876543210",
                spanName: "gen_ai.client_operation",
                serviceName: "autodev-router",
                timestamp: "2026-10-07T12:00:00.000Z",
                durationNs: 1_250_000,
                statusCode: "ERROR"
            }
        ]
    };
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            selection,
            traceLookup: { kind: "observed", detail }
        })
    );

    assert.match(markup, /data-feature="usage-trace-detail"/);
    assert.match(markup, /Trace ID:.*0123456789abcdef0123456789abcdef/);
    assert.match(markup, /Trace is partial/);
    assert.match(markup, /gen_ai\.client_operation/);
    assert.match(markup, /aria-current="true" data-trace-selected="true"/);
    assert.match(markup, /Close trace detail/);
    const closesAt = (anchor: string): RegExp =>
        new RegExp(String.raw`href="/usage\?range=7D&amp;provider=openai&amp;skill=agent-skill#${anchor}"[^>]*>Close trace detail`, "u");
    // The list was not read, so its heading is the way back. It has to be there, without calling the list empty.
    assert.match(markup, closesAt("usage-recent-attempts-heading"));
    assert.match(markup, /<h2[^>]*id="usage-recent-attempts-heading"[^>]*tabindex="-1"/u);
    assert.match(markup, /data-trace-list-state="pending"/u);
    assert.doesNotMatch(markup, /No attempts were recorded/u);

    const attempt = {
        spanId: "fedcba9876543210",
        timestamp: "2026-10-07T11:59:59.000Z",
        durationNs: 2_000_000,
        statusCode: "OK" as const,
        provider: "openai",
        model: null,
        role: null
    };
    // The operator moved to a child span, and the attempt they came from is still listed.
    const listed = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: observedMetrics,
            selection,
            traceLookup: { kind: "observed", detail },
            traceList: { kind: "observed", partial: false, attempts: [attempt] }
        })
    );
    assert.match(listed, closesAt("usage-attempt-fedcba9876543210"));
    assert.match(listed, /<a[^>]*id="usage-attempt-fedcba9876543210"/u);
    assert.match(listed, /<h2[^>]*id="usage-recent-attempts-heading"[^>]*tabindex="-1"/u);

    // Both spans are listed attempts: the one the operator opened wins over the one now selected.
    const openedFrom = (origin: string, attempts = [attempt, { ...attempt, spanId: detail.selectedSpanId }]): string =>
        renderToStaticMarkup(
            React.createElement(UsageView, {
                metrics: observedMetrics,
                selection,
                traceLookup: { kind: "observed", detail },
                traceOriginSpanId: origin,
                traceList: { kind: "observed", partial: false, attempts }
            })
        );
    assert.match(openedFrom(attempt.spanId), closesAt(`usage-attempt-${attempt.spanId}`));
    assert.match(openedFrom(attempt.spanId), /spanId=0123456789abcdef&amp;attempt=fedcba9876543210/u);
    assert.match(openedFrom("aaaaaaaaaaaaaaaa"), closesAt(`usage-attempt-${detail.selectedSpanId}`));
    assert.match(openedFrom(attempt.spanId, []), closesAt("usage-recent-attempts-heading"));
});

test("UsageView distinguishes unavailable and inapplicable recent attempts from an empty list", () => {
    const unavailable = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: observedMetrics,
            traceList: { kind: "unavailable" },
            selection
        })
    );
    assert.match(unavailable, /Recent provider attempts are unavailable/);
    assert.doesNotMatch(unavailable, /No attempts were recorded/);

    const notApplicable = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: observedMetrics,
            traceList: { kind: "not-applicable", reason: "skill-filter" },
            selection
        })
    );
    assert.match(notApplicable, /cannot safely attribute provider attempts to a skill/);
    assert.doesNotMatch(notApplicable, /No attempts were recorded/);

    const emptyTraceList: UsageTraceList = {
        kind: "observed",
        partial: false,
        attempts: []
    };
    const empty = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: observedMetrics,
            traceList: emptyTraceList,
            selection
        })
    );
    assert.match(empty, /Recent provider attempts/u);
    assert.match(empty, /No attempts were recorded\./u);
});

test("UsageView keeps aggregate metrics visible when a selected trace is unavailable", () => {
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: observedMetrics,
            selection,
            traceLookup: { kind: "not-found" }
        })
    );

    assert.match(markup, /data-trace-state="not-found"/);
    assert.match(markup, /OpenLIT no longer has this span/);
    assert.match(markup, /Each counted once, however many attempts it took/);
    assert.match(markup, /Back to recent attempts/);
});

test("UsageView renders Requests by Model and Attempts by Model beside role and provider charts", () => {
    const observed = renderToStaticMarkup(React.createElement(UsageView, { metrics: observedMetrics }));
    assert.match(observed, /Requests by Model/u);
    assert.match(observed, /autodev\/orchestrator/u);
    assert.match(observed, /autodev\/worker/u);
    assert.match(observed, /Attempts by Model/u);
    assert.match(observed, /gpt-5\.4/u);
    assert.match(observed, /claude-sonnet-4-5/u);
    assert.equal(observed.includes('href="/providers/openai/models/autodev%2Forchestrator"'), false);

    const providerScoped = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: {
                ...observedMetrics,
                requestsByModel: [{ model: "gpt-5.4", count: 2 }],
                attemptsByModel: [{ model: "gpt-5.4", count: 1 }],
                contextCompactionsByModel: [{ name: "gpt-5.4", count: 3 }]
            },
            selection: { range: "7D", values: { provider: ["openai"] } }
        })
    );
    const requestedModelStart = providerScoped.indexOf("Requests by Model");
    const physicalModelStart = providerScoped.indexOf("Attempts by Model");
    const compactionModelStart = providerScoped.indexOf("Context Compactions by Requested Model");
    const compactionRoleStart = providerScoped.indexOf("Context Compactions by Agent Role");
    const requestedModelChart = providerScoped.slice(requestedModelStart, physicalModelStart);
    const compactionModelChart = providerScoped.slice(compactionModelStart, compactionRoleStart);
    const servedModelHref = 'href="/providers/openai/models/gpt-5.4"';
    assert.doesNotMatch(requestedModelChart, /href="\/providers\/openai\/models\/gpt-5\.4"/u);
    assert.doesNotMatch(compactionModelChart, /href="\/providers\/openai\/models\/gpt-5\.4"/u);
    assert.ok(providerScoped.includes(servedModelHref));

    const unobserved = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: {
                ...observedMetrics,
                requestsByModel: null,
                attemptsByModel: null
            }
        })
    );
    assert.match(unobserved, /Requested model telemetry unavailable\./u);
    assert.match(unobserved, /Served model attempt telemetry unavailable\./u);
});

const sampleMcpServers: readonly McpServerResource[] = [
    {
        name: "playwright",
        declared: true,
        enabled: true,
        transport: "stdio",
        targetOverrides: [],
        roles: ["orchestrator", "worker"]
    },
    {
        name: "lsp",
        declared: true,
        enabled: true,
        transport: "stdio",
        targetOverrides: [],
        roles: ["worker"]
    },
    {
        name: "legacy-disabled",
        declared: true,
        enabled: false,
        transport: "http",
        targetOverrides: [],
        roles: ["worker"]
    }
];

const sampleMcpRuntime: ControlApiMcpRuntimeResponse = {
    schema: "autodev-control-mcp-runtime-v4",
    source: "mcp-gateway",
    publishedAt: null,
    inFlight: null,
    nativeTasks: null,
    nativeTaskScopes: null,
    observedServers: 2,
    health: { ready: 1, error: 1, stale: 0, configured: 0, observed: 0 },
    servers: [
        {
            name: "playwright",
            health: "error",
            lastSeenAt: "2026-11-21T09:00:00.000Z",
            lastStatus: "error",
            initAttempts: null,
            toolDiscoveryAttempts: null,
            toolCalls: 12,
            failures: 2,
            averageDurationMs: 42,
            roles: [
                {
                    role: "worker",
                    health: "error",
                    lastSeenAt: "2026-11-21T09:00:00.000Z",
                    lastStatus: "error"
                }
            ],
            tools: [{ name: "browser_click", count: 12, errors: 2 }]
        },
        {
            name: "ephemeral-mcp",
            health: "ready",
            lastSeenAt: "2026-11-21T09:05:00.000Z",
            lastStatus: "ready",
            initAttempts: null,
            toolDiscoveryAttempts: null,
            toolCalls: 3,
            failures: 0,
            averageDurationMs: 10,
            roles: [],
            tools: []
        }
    ]
};

test("UsageView states a target-only server's default rather than leaving it unobserved", () => {
    const mcpInventory: UsageMcpInventory = {
        kind: "observed",
        servers: [
            {
                name: "codex_app",
                declared: true,
                enabled: null,
                transport: "stdio",
                targetOverrides: [{ target: "codexcli", enabled: false }],
                roles: []
            }
        ],
        sourceValidity: true,
        validationIssues: [],
        runtime: sampleMcpRuntime,
        runtimeFailure: null
    };
    const markup = renderToStaticMarkup(React.createElement(UsageView, { metrics: observedMetrics, mcpInventory }));
    assert.match(markup, /Target only: codexcli \(disabled\)/u);
    // A server only the gateway reported has no declaration to state.
    assert.match(markup, /Not declared/u);
});

test("UsageView renders MCP servers with the durable per-server evidence beside the live gateway ledger", () => {
    const mcpInventory: UsageMcpInventory = {
        kind: "observed",
        servers: sampleMcpServers,
        sourceValidity: true,
        validationIssues: [],
        runtime: sampleMcpRuntime,
        runtimeFailure: null
    };
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: {
                ...observedMetrics,
                // lsp was called before the gateway restarted, so the live
                // ledger never saw it. The durable telemetry did.
                mcpCallsByServer: [{ server: "lsp", role: "worker", count: 812 }],
                mcpCallsByServerPartial: false
            },
            mcpInventory
        })
    );

    assert.match(markup, /Calls by server and backend tool/u);
    assert.match(markup, /MCP Tool Calls/u);
    assert.doesNotMatch(markup, /MCP tool-call round trip/u);
    assert.doesNotMatch(markup, /Errored MCP tool calls/u);
    assert.match(markup, /data-mcp-tool-breakdown="observed"/u);
    assert.match(markup, /browser_snapshot/u);
    assert.match(markup, /data-mcp-inventory-status="observed"/u);
    assert.match(markup, /Calls in the selected range come from durable MCP telemetry/u);
    assert.match(markup, /3 configured · 2 exposed · 3 used · 0 no calls observed/u);
    assert.match(markup, /playwright/u);
    assert.match(markup, /data-mcp-usage-state="used-with-errors"/u);
    assert.match(markup, /Used \(errors\)/u);
    // lsp is used: the durable telemetry observed its calls even though the
    // live ledger for this gateway process never saw them.
    assert.match(markup, /lsp/u);
    assert.match(markup, /data-mcp-usage-state="used"/u);
    assert.match(markup, /812/u);
    assert.match(markup, /legacy-disabled/u);
    assert.match(markup, /data-mcp-usage-state="disabled"/u);
    assert.match(markup, /ephemeral-mcp/u);
    assert.match(markup, /data-mcp-usage-state="observed-unconfigured"/u);
    // Exposure and use per role are separate facts: playwright is exposed to
    // orchestrator and worker, but only worker's calls reached it.
    const exposedRoles = markup
        .matchAll(/data-chips="usage-mcp-roles"[^>]*>(.*?)<\/ul>/gu)
        .map((match) => match[1] ?? "")
        .toArray();
    assert.ok(exposedRoles.some((roles) => roles.includes('href="/agents/orchestrator"')));
    assert.ok(exposedRoles.some((roles) => roles.includes('href="/agents/worker"')));
    const usedByRoles = markup
        .matchAll(/data-chips="usage-mcp-used-by-roles"[^>]*>(.*?)<\/ul>/gu)
        .map((match) => match[1] ?? "")
        .toArray();
    assert.equal(usedByRoles.length, 2);
    assert.match(usedByRoles[0] ?? "", /href="\/agents\/worker"[^>]*>worker<\/a>/u);
    assert.doesNotMatch(usedByRoles[0] ?? "", /orchestrator/u);
    // lsp's durable calls were admitted under the worker role.
    assert.match(usedByRoles[1] ?? "", /href="\/agents\/worker"[^>]*>worker<\/a>/u);
    assert.doesNotMatch(usedByRoles[1] ?? "", /orchestrator/u);
    // No role was observed for legacy-disabled or for the unconfigured
    // server, so both read as not observed rather than as a role nobody
    // called.
    assert.doesNotMatch(markup, /No verified role/u);
});

test("UsageView does not call an MCP server unused when no source observed it", () => {
    const mcpInventory: UsageMcpInventory = {
        kind: "observed",
        servers: sampleMcpServers,
        sourceValidity: true,
        validationIssues: [],
        runtime: sampleMcpRuntime,
        runtimeFailure: null
    };
    // Without the durable breakdown, the panel has no evidence about lsp:
    // the live ledger only covers this gateway process. That is an absence
    // of evidence, not a measured zero.
    const unobserved = renderToStaticMarkup(
        React.createElement(UsageView, { metrics: { ...observedMetrics, mcpCallsByServer: null }, mcpInventory })
    );
    assert.match(unobserved, /data-mcp-usage-state="not-observed"/u);
    assert.doesNotMatch(unobserved, /Exposed, never used/u);
    assert.doesNotMatch(unobserved, /data-mcp-usage-state="no-calls-observed"/u);

    // A complete breakdown that does not mention lsp measured zero calls
    // for it, which is a different fact from having looked and found none.
    const measured = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: { ...observedMetrics, mcpCallsByServer: [], mcpCallsByServerPartial: false },
            mcpInventory
        })
    );
    assert.match(measured, /data-mcp-usage-state="no-calls-observed"/u);
    assert.match(measured, /No calls recorded/u);
    assert.match(measured, /3 configured · 2 exposed · 2 used · 1 no calls observed/u);

    // A truncated breakdown does not establish a zero for the servers it
    // does not mention.
    const truncated = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: { ...observedMetrics, mcpCallsByServer: [], mcpCallsByServerPartial: true },
            mcpInventory
        })
    );
    assert.doesNotMatch(truncated, /data-mcp-usage-state="no-calls-observed"/u);
    assert.match(truncated, /data-mcp-usage-state="not-observed"/u);
});

test("UsageView renders explicit unavailable state when Control API MCP inventory or runtime observations fail", () => {
    const unavailable = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: observedMetrics,
            mcpInventory: {
                kind: "unavailable",
                code: "autodev_control_api_unreachable",
                message: "Control API timed out."
            }
        })
    );
    assert.match(unavailable, /data-mcp-inventory-status="unavailable"/u);
    assert.match(unavailable, /MCP server inventory is unavailable/u);
    assert.match(unavailable, /autodev_control_api_unreachable/u);
    assert.doesNotMatch(unavailable, /No MCP servers are configured or observed/u);

    const runtimeUnavailable = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: observedMetrics,
            mcpInventory: {
                kind: "observed",
                servers: sampleMcpServers,
                sourceValidity: true,
                validationIssues: [],
                runtime: null,
                runtimeFailure: {
                    code: "autodev_control_api_http_503",
                    message: "Current activity endpoint returned 503."
                }
            }
        })
    );
    assert.match(runtimeUnavailable, /data-mcp-inventory-status="runtime-unavailable"/u);
    assert.match(runtimeUnavailable, /MCP activity is unavailable \(autodev_control_api_http_503\)/u);
    assert.match(runtimeUnavailable, /data-mcp-usage-state="not-observed"/u);
    assert.doesNotMatch(runtimeUnavailable, /data-mcp-usage-state="exposed-never-used"/u);

    const staleRuntime: ControlApiMcpRuntimeResponse = {
        ...sampleMcpRuntime,
        health: { ready: 0, error: 0, stale: 2, configured: 0, observed: 0 },
        servers: sampleMcpRuntime.servers.map((server) => ({
            ...server,
            health: "stale"
        }))
    };
    const staleMarkup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: observedMetrics,
            mcpInventory: {
                kind: "observed",
                servers: sampleMcpServers,
                sourceValidity: true,
                validationIssues: [],
                runtime: staleRuntime,
                runtimeFailure: null
            }
        })
    );
    assert.match(staleMarkup, /data-mcp-runtime-stale="true"/u);
    assert.match(staleMarkup, /data-mcp-usage-state="stale"/u);
    assert.match(staleMarkup, /Stale/u);
    assert.match(staleMarkup, /3 configured · 2 exposed · 2 used · 0 no calls observed · 2 stale/u);
});

test("UsageView separates root launches from child delegations and marks pre-selection metrics not applicable under provider/model filters", () => {
    const fullMarkup = renderToStaticMarkup(React.createElement(UsageView, { metrics: observedMetrics }));
    assert.match(fullMarkup, /data-agent-launches="observed"/u);
    assert.match(fullMarkup, /data-agent-launches-kind="root"/u);
    assert.match(fullMarkup, /data-agent-launches-kind="child"/u);
    assert.match(fullMarkup, /Root agent launches/u);
    assert.match(fullMarkup, /Child agent delegations/u);
    assert.match(fullMarkup, /dispatch_refused/u);
    assert.match(fullMarkup, /concurrency_limit/u);
    assert.match(fullMarkup, /Failed Before Start by Provider/iu);
    assert.match(fullMarkup, /Launch Attempts by Role/u);

    const filteredMetrics: UsageMetricsData = {
        ...observedMetrics,
        agentLaunches: {
            ...observedMetrics.agentLaunches,
            preSelectionApplicable: false,
            preSelectionUnsupportedFilters: ["provider"],
            root: {
                ...observedMetrics.agentLaunches.root,
                attempted: null,
                rejected: null,
                resolved: null,
                unresolvedInRange: null,
                launchSuccessRatePercent: null,
                rejectionReasons: null
            },
            child: {
                ...observedMetrics.agentLaunches.child,
                attempted: null,
                rejected: null,
                resolved: null,
                unresolvedInRange: null,
                launchSuccessRatePercent: null,
                rejectionReasons: null
            },
            attemptsByRole: null
        }
    };
    const filteredMarkup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: filteredMetrics,
            selection: { range: "7D", values: { provider: ["codex"] } }
        })
    );
    assert.match(filteredMarkup, /data-agent-launches-preselection="not-applicable"/u);
    assert.match(filteredMarkup, /Not applicable: pre-selection provider filter is active/u);
});

test("UsageView Active Sessions consumes nativeTaskScopes per session with masked IDs and fails closed on partial or unavailable evidence", () => {
    const activeSessions = {
        schema: "autodev-usage-active-sessions-v4" as const,
        lifecycle: "ready" as const,
        lifecycleChangedAt: "2026-11-29T12:00:00.000Z",
        identifiedSessionCount: 2,
        activeSubagentThreads: 1,
        inFlightRequests: 1,
        sessionIdentities: [
            {
                sessionId: "sess-alpha-1234567890",
                state: "active" as const,
                provider: "claude",
                model: "claude-opus-5-5",
                role: "orchestrator",
                clientSurface: "codex_desktop" as const,
                lastActivityAt: Date.parse("2026-11-29T12:00:00.000Z")
            },
            {
                sessionId: "sess-beta-9876543210",
                state: "active" as const,
                provider: "codex",
                model: "gpt-6-luna",
                role: "worker",
                clientSurface: "codex_cli" as const,
                lastActivityAt: Date.parse("2026-11-29T11:59:00.000Z")
            }
        ],
        sessionIdentitiesPartial: false,
        unattributedLiveActivityCount: 0
    };
    const completeRuntime: ControlApiMcpRuntimeResponse = {
        ...sampleMcpRuntime,
        publishedAt: "2026-11-29T12:00:05.000Z",
        nativeTasks: {
            working: 2,
            input_required: 0,
            completed: 1,
            failed: 0,
            cancelled: 0,
            terminal_unknown: 0,
            uncertainBackends: 0
        },
        nativeTaskScopes: {
            scopes: [
                {
                    server: "commands",
                    tool: "test",
                    role: "validator",
                    workspace: "owner/repository",
                    sessionId: "sess-alpha-1234567890",
                    status: "working",
                    count: 2
                },
                {
                    server: "lsp",
                    tool: "hover",
                    role: null,
                    workspace: null,
                    sessionId: null,
                    status: "completed",
                    count: 1
                }
            ],
            overflowTasks: 0
        }
    };

    const observedMarkup = renderToStaticMarkup(
        React.createElement(UsageView, {
            selection: { range: "ACTIVE_SESSIONS", values: {} },
            activeSessions,
            activeMcpRuntime: completeRuntime
        })
    );
    assert.match(observedMarkup, /Native Tasks/u);
    assert.match(observedMarkup, /data-session-native-tasks="sess-alp…7890">2 active<\/span>/u);
    assert.match(observedMarkup, /data-session-native-tasks="sess-bet…3210">0<\/span>/u);
    // Scope labels remain readable across their linked entities, while the live session ID stays masked.
    const readableScopeMarkup = observedMarkup.replaceAll(/<[^>]*>/gu, "").replaceAll(/\s+/gu, " ");
    assert.match(
        readableScopeMarkup,
        /commands \/ test — 2 working \(last reported\); role: validator; workspace: owner\/repository; session: sess-alp…7890/u
    );
    assert.ok(observedMarkup.includes('href="/mcps/commands"'));
    assert.ok(observedMarkup.includes('href="/tools/mcp__commands__test"'));
    assert.ok(observedMarkup.includes('href="/agents/validator"'));
    assert.ok(!observedMarkup.includes('href="/workspaces/owner/repository"'));
    assert.doesNotMatch(observedMarkup, /session: sess-alpha-1234567890/u);

    const partialRuntime: ControlApiMcpRuntimeResponse = {
        ...completeRuntime,
        nativeTasks: {
            ...completeRuntime.nativeTasks!,
            completed: 2,
            uncertainBackends: 1
        },
        nativeTaskScopes: {
            scopes: completeRuntime.nativeTaskScopes!.scopes,
            overflowTasks: 1
        }
    };
    const partialMarkup = renderToStaticMarkup(
        React.createElement(UsageView, {
            selection: { range: "ACTIVE_SESSIONS", values: {} },
            activeSessions,
            activeMcpRuntime: partialRuntime
        })
    );
    assert.match(partialMarkup, /data-session-native-tasks="sess-alp…7890">At least 2 active<\/span>/u);
    assert.match(partialMarkup, /data-session-native-tasks="sess-bet…3210">Partial: unknown<\/span>/u);
    assert.match(partialMarkup, /Partial coverage: uncertain creation/u);
    assert.match(partialMarkup, /Partial scope coverage: 1 retained Task lacked a retained scope/u);

    const unavailableMarkup = renderToStaticMarkup(
        React.createElement(UsageView, {
            selection: { range: "ACTIVE_SESSIONS", values: {} },
            activeSessions,
            activeMcpRuntime: null
        })
    );
    assert.match(unavailableMarkup, /data-session-native-tasks="sess-alp…7890">Unknown<\/span>/u);
    assert.match(unavailableMarkup, /data-session-native-tasks="sess-bet…3210">Unknown<\/span>/u);
});

test("unidentified commit chart does not guess a workspace link", () => {
    const markup = renderToStaticMarkup(React.createElement(UsageView, { metrics: observedMetrics }));
    const start = markup.indexOf("Commits by workspace");
    const end = markup.indexOf("Commits by provider");
    assert.ok(start !== -1 && end > start);
    const chart = markup.slice(start, end);
    assert.match(chart, /Unknown workspace/u);
    assert.doesNotMatch(chart, />repo-a</u);
    assert.doesNotMatch(chart, /href="\/workspaces\/repo-a/u);
});

test("workspace compaction and commit charts share verified names, counts and filter IDs", () => {
    const known = "project_0123456789abcdef";
    const unknown = "project_aaaaaaaaaaaaaaaa";
    const catalog = {
        readOnly: true,
        status: "available",
        projects: [
            {
                projectId: known,
                configuredWorkspaceIds: [],
                repositoryIds: ["SimulatorLife/CreatureLab"],
                checkouts: [
                    { checkoutId: "checkout_1111111111111111", checkoutRoot: "/repo/CreatureLab", branch: "main", identityKind: "git" },
                    { checkoutId: "checkout_2222222222222222", checkoutRoot: "/repo/CreatureLab-feature", branch: "feature", identityKind: "git" }
                ]
            }
        ]
    } as const;
    assert.equal(observedMetrics.gitChanges.status, "observed");
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            observedProjectCatalog: catalog,
            metrics: {
                ...observedMetrics,
                contextCompactionsByWorkspace: [
                    { name: known, count: 7 },
                    { name: unknown, count: 2 }
                ],
                gitChanges: { ...observedMetrics.gitChanges, commitsByWorkspace: [{ name: known, count: 3 }] }
            },
            filterOptions: { workspace: [known, unknown], provider: [], model: [], agent: [], skill: [] },
            selection: { range: "7D", values: { workspace: [known] } }
        })
    );
    const chartStart = markup.indexOf("Context Compactions by Workspace");
    const chartEnd = markup.indexOf("Context Compactions by Requested Model");
    const chart = markup.slice(chartStart, chartEnd);
    assert.match(chart, /SimulatorLife\/CreatureLab/u);
    assert.match(chart, /Unknown workspace/u);
    assert.match(chart, />7</u);
    assert.match(chart, />2</u);
    assert.equal((chart.match(/>SimulatorLife\/CreatureLab</gu) ?? []).length, 1);
    assert.match(chart, /workspace=project_0123456789abcdef/u);
    assert.doesNotMatch(chart, /project_aaaaaaaaaaaaaaaa/u);
    assert.match(markup, /value="project_0123456789abcdef"[^>]*>SimulatorLife\/CreatureLab</u);
    assert.match(markup, /value="project_aaaaaaaaaaaaaaaa"[^>]*>Unknown workspace</u);
    assert.doesNotMatch(markup, />project_[0-9a-f]+</u);
});
