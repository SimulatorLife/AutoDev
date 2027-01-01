import assert from "node:assert/strict";
import test from "node:test";

import type { UsageFilterSelection } from "@simulatorlife/autodev-core";

import {
    normalizeSessionSpanPagination,
    OPENLIT_QUERY_TIMEOUT_MS,
    OpenLITUsageClient,
    REQUEST_TIMEOUT_MS
} from "../../src/usage/openlit-usage-client.ts";
import { verifyUsageContract } from "../../src/usage/verify-usage-contract.ts";

const selection: UsageFilterSelection = {
    range: "7D",
    values: { provider: ["openai"], skill: ["agent-skill"] }
};
const supportedSelection: UsageFilterSelection = {
    range: "7D",
    values: {
        workspace: ["repo-a"]
    }
};

function response(body: unknown, status = 200): Response {
    return Response.json(body, {
        status,
        headers: { "Content-Type": "application/json" }
    });
}

function sessionSpan(index: number) {
    return {
        spanId: (index + 1).toString(16).padStart(16, "0"),
        traceId: "0123456789abcdef0123456789abcdef",
        parentSpanId: null,
        operationName: "chat",
        timestamp: new Date(Date.UTC(2026, 10, 10, 12, 0, index)).toISOString(),
        durationNs: 1_000_000,
        statusCode: "OK",
        provider: null,
        conversationId: null,
        requestedModel: null,
        reasoningEffort: null,
        role: null,
        workspace: null,
        inputTokens: null,
        outputTokens: null,
        cacheReadInputTokens: null,
        firstOutputMs: null,
        costUsd: null,
        compactionProvider: null
    };
}

type UsageWidgetFixture = {
    key: string;
    querySucceeded: boolean;
    observed: boolean;
    partial: boolean;
    rows: unknown[];
    [key: string]: unknown;
};

function makeWidget(key: string, overrides: Record<string, unknown> = {}): UsageWidgetFixture {
    return {
        key,
        querySucceeded: true,
        observed: false,
        partial: false,
        rows: [],
        ...overrides
    };
}

const partialPayload = {
    schema: "autodev-openlit-usage-v7",
    widgets: [
        makeWidget("logical-requests", {
            observed: true,
            rows: [{ requests: "12" }],
            valuePath: "0.requests"
        }),
        makeWidget("requests-by-agent", {
            observed: true,
            rows: [],
            xAxis: "role",
            yAxis: "requests"
        }),
        makeWidget("requests-by-model", {
            observed: true,
            rows: [{ g0: "gpt-6-luna", requests: "12" }],
            xAxis: "g0",
            yAxis: "requests"
        }),
        makeWidget("requests-by-workspace", {
            observed: true,
            rows: [{ g0: "repo-a", requests: "12" }],
            xAxis: "g0",
            yAxis: "requests"
        }),
        makeWidget("input-tokens", { valuePath: "0.input_tokens" }),
        makeWidget("output-tokens", {
            observed: true,
            rows: [{ output_tokens: "200" }],
            valuePath: "0.output_tokens"
        }),
        makeWidget("cache-rate", {
            observed: true,
            rows: [{ cached: "3", input: "4" }],
            ratio: { numerator: "0.cached", denominator: "0.input", multiplier: 100 }
        }),
        makeWidget("p95-latency", {
            observed: true,
            rows: [{ p95_seconds: "1.425" }],
            valuePath: "0.p95_seconds"
        }),
        makeWidget("p95-provider-queue", {
            observed: true,
            rows: [{ p95_queue_seconds: "12.5" }],
            valuePath: "0.p95_queue_seconds"
        }),
        makeWidget("p95-provider-site"),
        makeWidget("attempts-by-provider", {
            observed: true,
            rows: [{ provider: "openai", attempts: "5" }],
            xAxis: "provider",
            yAxis: "attempts"
        }),
        makeWidget("attempts-by-model", {
            observed: true,
            rows: [{ g0: "gpt-6-luna-2026", attempts: "4" }],
            xAxis: "g0",
            yAxis: "attempts"
        }),
        makeWidget("mcp-calls", {
            observed: true,
            rows: [{ calls: "22" }],
            valuePath: "0.calls"
        }),
        makeWidget("mcp-duration", {
            observed: true,
            rows: [{ p95_seconds: "0.042" }],
            valuePath: "0.p95_seconds"
        }),
        makeWidget("mcp-errors", {
            observed: true,
            rows: [{ errors: "3" }],
            valuePath: "0.errors"
        }),
        makeWidget("mcp-by-server", {
            observed: true,
            rows: [
                { g0: "filesystem", g1: "orchestrator", calls: "12" },
                { g0: "filesystem", g1: "worker", calls: "3" },
                { g0: "lsp", g1: "", calls: "1" }
            ],
            xAxis: "g0",
            yAxis: "calls",
            groupAxes: ["g0", "g1"]
        }),
        makeWidget("mcp-tool-calls-by-server-and-tool", {
            observed: true,
            rows: [
                { g0: "filesystem", g1: "read_text_file", calls: "13", p50_seconds: "0.02", p95_seconds: "0.055" },
                { g0: "xacpx", g1: "task_list", calls: "8", p50_seconds: "0.005", p95_seconds: "0.015" },
                { g0: "playtest", g1: "playtest.readEpisode", calls: "1", p50_seconds: "0.1", p95_seconds: "0.1" }
            ],
            xAxis: "g0",
            yAxis: "calls",
            groupAxes: ["g0", "g1"]
        }),
        makeWidget("mcp-tool-errors-by-server-and-tool", {
            observed: true,
            rows: [
                { g0: "filesystem", g1: "read_text_file", errors: "2" },
                { g0: "xacpx", g1: "task_list", errors: "1" }
            ],
            xAxis: "g0",
            yAxis: "errors",
            groupAxes: ["g0", "g1"]
        }),
        makeWidget("attempt-errors-by-provider", {
            observed: true,
            rows: [{ provider: "openai", failures: "2" }],
            xAxis: "provider",
            yAxis: "failures"
        }),
        makeWidget("context-compactions", {
            observed: true,
            rows: [{ compactions: "3" }],
            valuePath: "0.compactions"
        }),
        makeWidget("context-compactions-over-time", {
            observed: true,
            rows: [
                { label: "10/06 00:00", count: "1" },
                { label: "10/07 00:00", count: "2" }
            ],
            xAxis: "label",
            yAxis: "count"
        }),
        makeWidget("context-compactions-by-workspace", {
            observed: true,
            rows: [{ g0: "repo-a", compactions: "3" }],
            xAxis: "g0",
            yAxis: "compactions"
        }),
        makeWidget("context-compactions-by-model", {
            observed: true,
            partial: true,
            rows: [{ g0: "gpt-6-luna", compactions: "3" }],
            xAxis: "g0",
            yAxis: "compactions"
        }),
        makeWidget("context-compactions-by-agent", {
            observed: true,
            rows: [{ g0: "orchestrator", compactions: "3" }],
            xAxis: "g0",
            yAxis: "compactions"
        }),
        makeWidget("context-compactions-by-provider", {
            observed: true,
            rows: [{ g0: "anthropic", compactions: "3" }],
            xAxis: "g0",
            yAxis: "compactions"
        }),
        makeWidget("git-commits", {
            observed: true,
            rows: [{ commits: "2" }],
            valuePath: "0.commits"
        }),
        makeWidget("git-commits-over-time", {
            observed: true,
            rows: Array.from({ length: 12 }, (_, index) => ({
                bucket: new Date(Date.UTC(2026, 9, 1) + Math.floor((7 * 24 * 60 * 60 * 1000 * index) / 12)).toISOString(),
                count: index === 1 || index === 10 ? "1" : "0"
            })),
            xAxis: "bucket",
            yAxis: "count"
        }),
        makeWidget("git-files-changed", {
            observed: true,
            rows: [{ files_changed: "4" }],
            valuePath: "0.files_changed"
        }),
        makeWidget("git-files-added", {
            observed: true,
            rows: [{ files_added: "2" }],
            valuePath: "0.files_added"
        }),
        makeWidget("git-files-deleted", {
            observed: true,
            rows: [{ files_deleted: "1" }],
            valuePath: "0.files_deleted"
        }),
        makeWidget("git-lines-added", {
            observed: true,
            rows: [{ lines_added: "20" }],
            valuePath: "0.lines_added"
        }),
        makeWidget("git-lines-removed", {
            observed: true,
            rows: [{ lines_removed: "5" }],
            valuePath: "0.lines_removed"
        }),
        makeWidget("git-partial-commits", {
            observed: true,
            rows: [{ partial_commits: "1" }],
            valuePath: "0.partial_commits"
        }),
        makeWidget("git-commits-by-workspace", {
            observed: true,
            rows: [{ g0: "repo-a", commits: "2" }],
            xAxis: "g0",
            yAxis: "commits"
        }),
        makeWidget("git-commits-by-provider", {
            observed: true,
            rows: [{ g0: "codex", commits: "2" }],
            xAxis: "g0",
            yAxis: "commits"
        }),
        makeWidget("git-commits-by-agent", {
            observed: true,
            rows: [{ g0: "worker", commits: "2" }],
            xAxis: "g0",
            yAxis: "commits"
        }),
        makeWidget("agent-launches-root-stages", {
            observed: true,
            rows: [
                { name: "attempted", count: 6 },
                { name: "admitted", count: 5 },
                { name: "rejected", count: 1 },
                { name: "started", count: 4 },
                { name: "failed_before_start", count: 1 },
                { name: "succeeded", count: 3 },
                { name: "failed", count: 1 },
                { name: "cancelled", count: 0 }
            ],
            xAxis: "name",
            yAxis: "count"
        }),
        makeWidget("agent-launches-child-stages", {
            observed: true,
            rows: [
                { name: "attempted", count: 4 },
                { name: "admitted", count: 2 },
                { name: "rejected", count: 2 },
                { name: "started", count: 2 },
                { name: "failed_before_start", count: 0 },
                { name: "succeeded", count: 1 },
                { name: "cancelled", count: 1 }
            ],
            xAxis: "name",
            yAxis: "count"
        }),
        makeWidget("agent-launches-root-rejections", {
            observed: true,
            rows: [{ name: "dispatch_refused", count: 1 }],
            xAxis: "name",
            yAxis: "count"
        }),
        makeWidget("agent-launches-child-rejections", {
            observed: true,
            rows: [{ name: "concurrency_limit", count: 2 }],
            xAxis: "name",
            yAxis: "count"
        }),
        makeWidget("agent-launches-failed-before-start-by-provider", {
            observed: true,
            rows: [{ name: "codex", count: 1 }],
            xAxis: "name",
            yAxis: "count"
        }),
        makeWidget("agent-launches-by-role", {
            observed: true,
            rows: [
                { name: "orchestrator", count: 6 },
                { name: "worker", count: 4 }
            ],
            xAxis: "name",
            yAxis: "count"
        }),
        makeWidget("skill-events-by-event", {
            observed: true,
            rows: [{ event: "used", events: "4" }],
            xAxis: "event",
            yAxis: "events"
        }),
        makeWidget("estimated-cost", {
            observed: true,
            rows: [{ estimated_cost: "0.0081", costed_attempts: "2" }],
            valuePath: "0.estimated_cost"
        })
    ],
    filterOptions: {
        workspace: { supported: true, values: ["repo-a"] },
        provider: { supported: true, values: ["openai"] },
        model: { supported: false, values: [] },
        agent: { supported: true, values: [] },
        skill: { supported: true, values: ["agent-skill"] }
    },
    traceList: { kind: "unavailable" }
};

test("OpenLITUsageClient sends typed URL filter state with server credentials", async () => {
    let requestedUrl = "";
    let requestedInit: RequestInit | undefined;
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local/",
        serviceToken: "secret",
        fetchImpl: async (input, init) => {
            requestedUrl = String(input);
            requestedInit = init;
            return response(partialPayload);
        }
    });

    const result = await client.query(supportedSelection);
    assert.equal(result.kind, "ok");
    assert.equal(requestedUrl, "http://openlit.local/api/autodev/usage");
    assert.equal(requestedInit?.method, "POST");
    assert.equal((requestedInit?.headers as Record<string, string>).Authorization, "Bearer secret");
    assert.deepEqual(JSON.parse(String(requestedInit?.body)), {
        selection: supportedSelection
    });
    if (result.kind !== "ok") return;
    assert.equal(result.data.metrics.logicalRequests, 12);
    assert.equal(result.data.metrics.cacheReadRate, 75);
    assert.equal(result.data.metrics.totalInputTokens, null);
    assert.equal(result.data.metrics.p95LatencyMs, 1425);
    // Phase percentiles are read from their own widgets; one with no rows stays
    // unobserved rather than becoming zero.
    assert.equal(result.data.metrics.p95ProviderQueueMs, 12_500);
    assert.equal(result.data.metrics.p95ProviderSiteMs, null);
    assert.equal(result.data.metrics.p95McpDurationMs, 42);
    assert.equal(result.data.metrics.failedAttempts, 2);
    assert.deepEqual(result.data.metrics.attemptErrorsByProvider, [{ provider: "openai", count: 2 }]);
    assert.equal(result.data.metrics.contextCompactions, 3);
    assert.equal(result.data.metrics.contextCompactionRatePercent, 25);
    assert.equal(result.data.metrics.contextCompactionsBreakdownsPartial, true);
    assert.deepEqual(result.data.metrics.contextCompactionsOverTime, [
        { bucket: "10/06 00:00", count: 1 },
        { bucket: "10/07 00:00", count: 2 }
    ]);
    assert.deepEqual(result.data.metrics.contextCompactionsByWorkspace, [{ name: "repo-a", count: 3 }]);
    assert.deepEqual(result.data.metrics.contextCompactionsByModel, [{ name: "gpt-6-luna", count: 3 }]);
    assert.deepEqual(result.data.metrics.contextCompactionsByAgent, [{ name: "orchestrator", count: 3 }]);
    assert.deepEqual(result.data.metrics.contextCompactionsByProvider, [{ name: "anthropic", count: 3 }]);
    assert.deepEqual(result.data.metrics.contextCompactionsUnsupportedFilters, []);
    assert.equal(result.data.metrics.contextCompactionsBreakdownsPartial, true);
    // The per-server breakdown carries the server and the role each call
    // was admitted under. A call with no verified role belongs to no role
    // that can be named, so its role is an absence rather than a placeholder.
    assert.deepEqual(result.data.metrics.mcpCallsByServer, [
        { server: "filesystem", role: "orchestrator", count: 12 },
        { server: "filesystem", role: "worker", count: 3 },
        { server: "lsp", role: null, count: 1 }
    ]);
    // The server/role rows account for 16 of 22 global calls, so they
    // remain useful lower bounds but cannot claim complete coverage.
    assert.equal(result.data.metrics.mcpCallsByServerPartial, true);
    assert.deepEqual(result.data.metrics.mcpToolCallsByServerAndTool, [
        { server: "filesystem", tool: "read_text_file", calls: 13, p50DurationMs: 20, p95DurationMs: 55 },
        { server: "xacpx", tool: "task_list", calls: 8, p50DurationMs: 5, p95DurationMs: 15 },
        { server: "playtest", tool: "playtest.readEpisode", calls: 1, p50DurationMs: 100, p95DurationMs: 100 }
    ]);
    assert.equal(result.data.metrics.mcpToolCallsByServerAndToolPartial, false);
    assert.deepEqual(result.data.metrics.mcpToolErrorsByServerAndTool, [
        { server: "filesystem", tool: "read_text_file", errors: 2 },
        { server: "xacpx", tool: "task_list", errors: 1 }
    ]);
    assert.equal(result.data.metrics.mcpToolErrorsByServerAndToolPartial, false);
    assert.deepEqual(result.data.metrics.skillEventsByEvent, [{ event: "used", count: 4 }]);
    assert.equal(result.data.metrics.estimatedCostUsd, 0.0081);
    assert.deepEqual(result.data.metrics.gitChanges, {
        status: "observed",
        notApplicableReason: null,
        unsupportedFilters: [],
        partial: true,
        breakdownsPartial: false,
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
    });
    assert.deepEqual(result.data.metrics.requestsByRole, []);
    assert.deepEqual(result.data.metrics.requestsByModel, [{ model: "gpt-6-luna", count: 12 }]);
    assert.deepEqual(result.data.metrics.requestsByWorkspace, {
        rows: [{ workspace: "repo-a", count: 12 }],
        partial: false
    });
    assert.deepEqual(result.data.metrics.attemptsByModel, [{ model: "gpt-6-luna-2026", count: 4 }]);
    assert.deepEqual(result.data.filterOptions.workspace, ["repo-a"]);
    assert.equal(result.data.filterOptions.model, null);
    assert.deepEqual(result.data.filterOptions.agent, []);
    assert.deepEqual(result.data.filterOptions.skill, ["agent-skill"]);
    assert.deepEqual(result.data.traceList, { kind: "unavailable" });
});

test("OpenLITUsageClient retains valid MCP groups and reconciles server rows with global calls", async () => {
    const payload = structuredClone(partialPayload);
    const callsWidget = payload.widgets.find((candidate) => candidate.key === "mcp-tool-calls-by-server-and-tool");
    const serverWidget = payload.widgets.find((candidate) => candidate.key === "mcp-by-server");
    const totalCallsWidget = payload.widgets.find((candidate) => candidate.key === "mcp-calls");
    assert.ok(callsWidget);
    assert.ok(serverWidget);
    assert.ok(totalCallsWidget);
    callsWidget.rows.push({ g0: "filesystem", g1: "", calls: "2", p95_seconds: "0.04" });
    serverWidget.rows.push({ g0: "", g1: "orchestrator", calls: "2" });
    totalCallsWidget.rows = [{ calls: "24" }];

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(payload)
    });
    const result = await client.query(supportedSelection);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;

    assert.deepEqual(result.data.metrics.mcpToolCallsByServerAndTool, [
        { server: "filesystem", tool: "read_text_file", calls: 13, p50DurationMs: 20, p95DurationMs: 55 },
        { server: "xacpx", tool: "task_list", calls: 8, p50DurationMs: 5, p95DurationMs: 15 },
        { server: "playtest", tool: "playtest.readEpisode", calls: 1, p50DurationMs: 100, p95DurationMs: 100 }
    ]);
    assert.equal(result.data.metrics.mcpToolCallsByServerAndToolPartial, true);
    assert.deepEqual(result.data.metrics.mcpCallsByServer, [
        { server: "filesystem", role: "orchestrator", count: 12 },
        { server: "filesystem", role: "worker", count: 3 },
        { server: "lsp", role: null, count: 1 }
    ]);
    assert.equal(result.data.metrics.mcpCallsByServerPartial, true);

    const completePayload = structuredClone(partialPayload);
    const completeTotal = completePayload.widgets.find((candidate) => candidate.key === "mcp-calls");
    assert.ok(completeTotal);
    completeTotal.rows = [{ calls: "16" }];
    const completeClient = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(completePayload)
    });
    const completeResult = await completeClient.query(supportedSelection);
    assert.equal(completeResult.kind, "ok");
    if (completeResult.kind !== "ok") return;
    assert.equal(completeResult.data.metrics.mcpCallsByServerPartial, false);
});

test("OpenLITUsageClient maps unobserved and empty model breakdowns honestly without fallback", async () => {
    const payload = structuredClone(partialPayload);
    const requestModel = payload.widgets.find((candidate) => candidate.key === "requests-by-model");
    const attModel = payload.widgets.find((candidate) => candidate.key === "attempts-by-model");
    assert.ok(requestModel);
    assert.ok(attModel);
    requestModel.observed = true;
    requestModel.rows = [];
    attModel.observed = false;
    attModel.rows = [];

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(payload)
    });
    const result = await client.query(supportedSelection);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.deepEqual(result.data.metrics.requestsByModel, []);
    assert.equal(result.data.metrics.attemptsByModel, null);
});

test("OpenLITUsageClient keeps unattributed requests out of every workspace without losing the breakdown", async () => {
    // The workspace attribute is absent on a request that carried no workspace,
    // so the source groups those requests under an empty key. That group is a
    // real measurement that belongs to no workspace, and it must not take the
    // attributed workspaces down with it.
    const payload = structuredClone(partialPayload);
    const widget = payload.widgets.find((candidate) => candidate.key === "requests-by-workspace");
    assert.ok(widget);
    widget.rows = [
        { g0: "repo-a", requests: "9" },
        { g0: "", requests: "3" }
    ];

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(payload)
    });
    const result = await client.query(supportedSelection);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.deepEqual(result.data.metrics.requestsByWorkspace, {
        rows: [
            { workspace: "repo-a", count: 9 },
            { workspace: null, count: 3 }
        ],
        partial: false
    });
});

test("OpenLITUsageClient keeps a compaction with no published provider out of every provider", async () => {
    // A compaction served before the router published its provider carries no
    // provider attribute, so the source groups it under an empty key. That group
    // is a real measurement that belongs to no provider, and it must not be
    // folded into a provider that did serve other compactions.
    const payload = structuredClone(partialPayload);
    const widget = payload.widgets.find((candidate) => candidate.key === "context-compactions-by-provider");
    assert.ok(widget);
    widget.rows = [
        { g0: "anthropic", compactions: "2" },
        { g0: "", compactions: "1" }
    ];

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(payload)
    });
    const result = await client.query(supportedSelection);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.deepEqual(result.data.metrics.contextCompactionsByProvider, [
        { name: "anthropic", count: 2 },
        { name: "", count: 1 }
    ]);
});

test("OpenLITUsageClient reports a truncated workspace breakdown as partial", async () => {
    // The source's row limit truncated the breakdown, so a workspace missing
    // from it is not reported rather than measured at zero.
    const payload = structuredClone(partialPayload);
    const widget = payload.widgets.find((candidate) => candidate.key === "requests-by-workspace");
    assert.ok(widget);
    widget.partial = true;

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(payload)
    });
    const result = await client.query(supportedSelection);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.data.metrics.requestsByWorkspace?.partial, true);
});

test("OpenLITUsageClient does not read an empty workspace breakdown as zero requests", async () => {
    // The breakdown came back empty while the logical request total says twelve
    // requests happened. Those two facts cannot both be true, so the breakdown
    // is not observed -- reading it as "no requests" would contradict the total
    // it sits beside.
    const payload = structuredClone(partialPayload);
    const widget = payload.widgets.find((candidate) => candidate.key === "requests-by-workspace");
    assert.ok(widget);
    widget.rows = [];

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(payload)
    });
    const result = await client.query(supportedSelection);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.data.metrics.requestsByWorkspace, null);
});

test("OpenLITUsageClient reads an empty workspace breakdown against a zero total as an observed empty breakdown", async () => {
    const payload = structuredClone(partialPayload);
    const requests = payload.widgets.find((candidate) => candidate.key === "logical-requests");
    assert.ok(requests);
    requests.rows = [{ requests: "0" }];
    const widget = payload.widgets.find((candidate) => candidate.key === "requests-by-workspace");
    assert.ok(widget);
    widget.rows = [];

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(payload)
    });
    const result = await client.query(supportedSelection);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.deepEqual(result.data.metrics.requestsByWorkspace, {
        rows: [],
        partial: false
    });
});

test("OpenLITUsageClient rejects a workspace breakdown with an unusable count", async () => {
    const payload = structuredClone(partialPayload);
    const widget = payload.widgets.find((candidate) => candidate.key === "requests-by-workspace");
    assert.ok(widget);
    widget.rows = [{ g0: "repo-a", requests: "many" }];

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(payload)
    });
    const result = await client.query(supportedSelection);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.data.metrics.requestsByWorkspace, null);
});

test("OpenLITUsageClient does not claim compaction metrics for provider or skill filters", async () => {
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(partialPayload)
    });
    const result = await client.query(selection);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.data.metrics.logicalRequests, 12);
    assert.equal(result.data.metrics.contextCompactions, null);
    assert.equal(result.data.metrics.contextCompactionRatePercent, null);
    assert.equal(result.data.metrics.contextCompactionsOverTime, null);
    assert.equal(result.data.metrics.contextCompactionsByWorkspace, null);
    assert.equal(result.data.metrics.contextCompactionsByModel, null);
    assert.equal(result.data.metrics.contextCompactionsByAgent, null);
    assert.deepEqual(result.data.metrics.contextCompactionsUnsupportedFilters, ["provider", "skill"]);
    assert.deepEqual(result.data.metrics.gitChanges, {
        status: "not-applicable",
        notApplicableReason: "unsupported-filter",
        unsupportedFilters: ["skill"],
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
    });
});

test("Git commit time series is withheld when its bucket total does not reconcile", async () => {
    const payload = structuredClone(partialPayload);
    const timeSeries = payload.widgets.find((widget) => widget.key === "git-commits-over-time");
    assert.ok(timeSeries);
    const rows = timeSeries.rows as Record<string, unknown>[];
    rows[0] = { ...rows[0], count: "2" };

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(payload)
    });
    const result = await client.query(supportedSelection);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.data.metrics.gitChanges.commits, 2);
    assert.equal(result.data.metrics.gitChanges.commitsOverTime, null);
    assert.equal(result.data.metrics.gitChanges.commitsOverTimePartial, true);
});

test("Git Usage distinguishes a source-confirmed zero from no observed metric", async () => {
    // The Git widgets answer from a metric query, and their `observed` flag
    // means "the query matched a data point" rather than "the source answered
    // the question". A query that succeeded and matched nothing is a count of
    // zero, and reading it as an absence of evidence is what made a scoped
    // view whose filter matched no commit render every Git panel as
    // unobserved.
    const noObservation = structuredClone(partialPayload);
    const commits = noObservation.widgets.find((widget) => widget.key === "git-commits");
    assert.ok(commits);
    commits.observed = false;
    commits.rows = [];
    for (const id of ["git-commits-by-workspace", "git-commits-by-provider", "git-commits-by-agent"]) {
        const breakdown = noObservation.widgets.find((widget) => widget.key === id);
        assert.ok(breakdown);
        breakdown.observed = false;
        breakdown.rows = [];
    }

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(noObservation)
    });
    const matchedNothing = await client.query(supportedSelection);
    assert.equal(matchedNothing.kind, "ok");
    if (matchedNothing.kind === "ok") {
        assert.equal(matchedNothing.data.metrics.gitChanges.status, "observed");
        assert.equal(matchedNothing.data.metrics.gitChanges.commits, 0);
        assert.deepEqual(matchedNothing.data.metrics.gitChanges.commitsByWorkspace, []);
    }

    // A query the source could not answer is the unobserved case.
    const failed = structuredClone(partialPayload);
    for (const id of ["git-commits", "git-commits-by-workspace", "git-commits-by-provider", "git-commits-by-agent"]) {
        const widget = failed.widgets.find((candidate) => candidate.key === id);
        assert.ok(widget);
        widget.querySucceeded = false;
        widget.observed = false;
        widget.rows = [];
    }
    const failedClient = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(failed)
    });
    const unobserved = await failedClient.query(supportedSelection);
    assert.equal(unobserved.kind, "ok");
    if (unobserved.kind === "ok") {
        assert.equal(unobserved.data.metrics.gitChanges.status, "unavailable");
        assert.equal(unobserved.data.metrics.gitChanges.commits, null);
    }

    commits.observed = true;
    commits.rows = [{ commits: "0" }];
    for (const id of ["git-files-changed", "git-files-added", "git-files-deleted", "git-lines-added", "git-lines-removed", "git-partial-commits"]) {
        const count = noObservation.widgets.find((widget) => widget.key === id);
        assert.ok(count);
        count.observed = true;
        count.rows = [{ value: "0" }];
        count.valuePath = "0.value";
    }
    const emptyClient = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(noObservation)
    });
    const empty = await emptyClient.query(supportedSelection);
    assert.equal(empty.kind, "ok");
    if (empty.kind !== "ok") {
        return;
    }

    assert.equal(empty.data.metrics.gitChanges.status, "observed");
    assert.equal(empty.data.metrics.gitChanges.commits, 0);
    assert.deepEqual(empty.data.metrics.gitChanges.commitsByWorkspace, []);
});

test("Git partial-diff query failures do not become a complete zero", async () => {
    const malformed = structuredClone(partialPayload);
    const partial = malformed.widgets.find((widget) => widget.key === "git-partial-commits");
    assert.ok(partial);
    partial.observed = true;
    partial.rows = [{ partial_commits: "invalid" }];
    partial.valuePath = "0.partial_commits";

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(malformed)
    });
    const result = await client.query(supportedSelection);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.data.metrics.gitChanges.status, "observed");
    assert.equal(result.data.metrics.gitChanges.partialCommits, null);
    assert.equal(result.data.metrics.gitChanges.partial, null);
    assert.equal(result.data.metrics.gitChanges.linesAdded, null);
    assert.equal(result.data.metrics.gitChanges.linesRemoved, null);
    assert.equal(result.data.metrics.gitChanges.filesChanged, 4);
});

test("Git partial-diff truncation does not establish a complete zero", async () => {
    const truncated = structuredClone(partialPayload);
    const partial = truncated.widgets.find((widget) => widget.key === "git-partial-commits");
    assert.ok(partial);
    partial.observed = false;
    partial.partial = true;
    partial.rows = [];

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(truncated)
    });
    const result = await client.query(supportedSelection);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.data.metrics.gitChanges.status, "observed");
    assert.equal(result.data.metrics.gitChanges.partialCommits, null);
    assert.equal(result.data.metrics.gitChanges.partial, null);
    assert.equal(result.data.metrics.gitChanges.linesAdded, null);
    assert.equal(result.data.metrics.gitChanges.linesRemoved, null);
    assert.equal(result.data.metrics.gitChanges.filesChanged, 4);
});

test("Git Usage is not applicable to the live Active Sessions scope", async () => {
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(partialPayload)
    });
    const result = await client.query({ range: "ACTIVE_SESSIONS", values: {} });
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") {
        return;
    }

    assert.equal(result.data.metrics.gitChanges.status, "not-applicable");
    assert.equal(result.data.metrics.gitChanges.notApplicableReason, "active-sessions");
    assert.equal(result.data.metrics.gitChanges.commits, null);
});

test("Git line totals stay unobserved when partial-diff coverage failed", async () => {
    const incomplete = structuredClone(partialPayload);
    const partialWidget = incomplete.widgets.find((widget) => widget.key === "git-partial-commits");
    assert.ok(partialWidget);
    partialWidget.querySucceeded = false;
    partialWidget.observed = false;
    partialWidget.rows = [];

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(incomplete)
    });
    const result = await client.query(supportedSelection);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.data.metrics.gitChanges.status, "observed");
    assert.equal(result.data.metrics.gitChanges.commits, 2);
    assert.equal(result.data.metrics.gitChanges.partial, null);
    assert.equal(result.data.metrics.gitChanges.partialCommits, null);
    assert.equal(result.data.metrics.gitChanges.filesChanged, 4);
    assert.equal(result.data.metrics.gitChanges.linesAdded, null);
    assert.equal(result.data.metrics.gitChanges.linesRemoved, null);
});

test("OpenLITUsageClient distinguishes a successful empty series from a failed query", async () => {
    const empty = structuredClone(partialPayload);
    const compactions = empty.widgets.find((widget) => widget.key === "context-compactions");
    assert.ok(compactions);
    compactions.observed = true;
    compactions.rows = [{ compactions: "0" }];
    for (const key of [
        "context-compactions-over-time",
        "context-compactions-by-workspace",
        "context-compactions-by-model",
        "context-compactions-by-agent",
        "context-compactions-by-provider"
    ]) {
        const widget = empty.widgets.find((item) => item.key === key);
        assert.ok(widget);
        widget.querySucceeded = true;
        widget.observed = false;
        widget.rows = [];
    }

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(empty)
    });
    // The source observed the compaction signal and its series was empty, so
    // the Runtime declares the signal published: a zero here is a measured
    // zero, not a signal nobody looked for.
    const result = await client.query(supportedSelection, {
        observationSignals: {
            signals: [{ id: "context-compaction", availability: "published", reason: null }]
        }
    });
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.data.metrics.contextCompactions, 0);
    assert.equal(result.data.metrics.contextCompactionRatePercent, 0);
    assert.deepEqual(result.data.metrics.contextCompactionsOverTime, []);
    assert.deepEqual(result.data.metrics.contextCompactionsByWorkspace, []);

    const failed = structuredClone(empty);
    const failedSeries = failed.widgets.find((widget) => widget.key === "context-compactions-over-time");
    assert.ok(failedSeries);
    failedSeries.querySucceeded = false;
    const failedClient = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(failed)
    });
    const failedResult = await failedClient.query(supportedSelection, {
        observationSignals: {
            signals: [{ id: "context-compaction", availability: "published", reason: null }]
        }
    });
    assert.equal(failedResult.kind, "ok");
    if (failedResult.kind !== "ok") return;
    assert.equal(failedResult.data.metrics.contextCompactions, 0);
    assert.equal(failedResult.data.metrics.contextCompactionsOverTime, null);
});

test("OpenLITUsageClient keeps the recent trace list bounded and privacy-filtered", async () => {
    const payload = {
        ...partialPayload,
        traceList: {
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
                    role: "orchestrator",
                    spanAttributes: { prompt: "must not reach the Usage page" }
                }
            ]
        }
    };
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(payload)
    });

    const result = await client.query({ range: "24H", values: {} });
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.deepEqual(result.data.traceList, {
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
    });
    assert.equal(JSON.stringify(result.data.traceList).includes("must not reach"), false);
});

test("OpenLITUsageClient keeps authentication and HTTP failures explicit", async () => {
    const unauthorized = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response({}, 401)
    });
    assert.deepEqual(await unauthorized.query(selection), {
        kind: "unauthorized",
        status: 401
    });

    const unreachable = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => {
            throw new TypeError("connection refused");
        }
    });
    assert.deepEqual(await unreachable.query(selection), { kind: "unreachable" });

    const invalidSchema = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response({ schema: "wrong" })
    });
    assert.deepEqual(await invalidSchema.query(selection), {
        kind: "invalid-response"
    });

    const previousSchema = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response({ ...partialPayload, schema: "autodev-openlit-usage-v3" })
    });
    assert.deepEqual(await previousSchema.query(selection), {
        kind: "invalid-response"
    });

    const invalidJson = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => new Response("upstream html")
    });
    assert.deepEqual(await invalidJson.query(selection), {
        kind: "invalid-response"
    });
});

test("OpenLITUsageClient rejects duplicate widgets and keeps invalid ratios unavailable", async () => {
    const duplicate = structuredClone(partialPayload);
    duplicate.widgets.push(duplicate.widgets[0]!);
    const duplicateClient = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(duplicate)
    });
    assert.deepEqual(await duplicateClient.query(selection), {
        kind: "invalid-response"
    });

    const invalidRatio = structuredClone(partialPayload);
    const cacheWidget = invalidRatio.widgets.find((widget) => widget.key === "cache-rate");
    assert.ok(cacheWidget);
    cacheWidget.rows = [{ cached: "3", input: "0" }];
    const ratioClient = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(invalidRatio)
    });
    const ratioResult = await ratioClient.query(selection);
    assert.equal(ratioResult.kind, "ok");
    if (ratioResult.kind === "ok") {
        assert.equal(ratioResult.data.metrics.cacheReadRate, null);
    }
});

test("OpenLITUsageClient rejects malformed metric rows without fabricating values", async () => {
    const malformed = structuredClone(partialPayload);
    const logicalRequests = malformed.widgets.find((widget) => widget.key === "logical-requests");
    assert.ok(logicalRequests);
    logicalRequests.rows = [{ requests: "NaN" }];
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(malformed)
    });
    const result = await client.query(selection);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.data.metrics.logicalRequests, null);
    assert.equal(result.data.metrics.physicalAttempts, 5);
});

test("OpenLITUsageClient distinguishes an unpriced empty cost sum from observed zero cost", async () => {
    const emptyCost = structuredClone(partialPayload);
    const emptyWidget = emptyCost.widgets.find((widget) => widget.key === "estimated-cost");
    assert.ok(emptyWidget);
    emptyWidget.observed = false;
    emptyWidget.rows = [{ estimated_cost: "0", costed_attempts: "0" }];

    const emptyClient = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(emptyCost)
    });
    const emptyResult = await emptyClient.query(selection);
    assert.equal(emptyResult.kind, "ok");
    if (emptyResult.kind === "ok") {
        assert.equal(emptyResult.data.metrics.estimatedCostUsd, null);
    }

    const freeCost = structuredClone(emptyCost);
    const freeWidget = freeCost.widgets.find((widget) => widget.key === "estimated-cost");
    assert.ok(freeWidget);
    freeWidget.observed = true;
    freeWidget.rows = [{ estimated_cost: "0", costed_attempts: "2" }];
    const freeClient = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(freeCost)
    });
    const freeResult = await freeClient.query(selection);
    assert.equal(freeResult.kind, "ok");
    if (freeResult.kind === "ok") {
        assert.equal(freeResult.data.metrics.estimatedCostUsd, 0);
    }
});

test("OpenLITUsageClient fetches a bounded, typed trace summary with server credentials", async () => {
    const selectedSpanId = "0123456789abcdef";
    const traceId = "0123456789abcdef0123456789abcdef";
    let requestedUrl = "";
    let requestedInit: RequestInit | undefined;
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local/",
        serviceToken: "secret",
        fetchImpl: async (input, init) => {
            requestedUrl = String(input);
            requestedInit = init;
            return response({
                schema: "autodev-openlit-trace-detail-v1",
                traceId,
                selectedSpanId,
                spans: [
                    {
                        spanId: selectedSpanId,
                        parentSpanId: null,
                        spanName: "gen_ai.client_operation",
                        serviceName: "autodev-router",
                        timestamp: "2026-10-05T12:00:00.000Z",
                        durationNs: 1_250_000,
                        statusCode: "OK",
                        spanAttributes: { prompt: "must not reach the Console view" }
                    }
                ],
                partial: false
            });
        }
    });

    const result = await client.queryTrace(selectedSpanId);
    assert.equal(requestedUrl, `http://openlit.local/api/autodev/usage/span/${selectedSpanId}`);
    assert.equal(requestedInit?.method, "GET");
    assert.equal((requestedInit?.headers as Record<string, string>).Authorization, "Bearer secret");
    assert.equal(requestedInit?.body, undefined);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") {
        return;
    }

    assert.deepEqual(result.data, {
        schema: "autodev-openlit-trace-detail-v1",
        traceId,
        selectedSpanId,
        spans: [
            {
                spanId: selectedSpanId,
                parentSpanId: null,
                spanName: "gen_ai.client_operation",
                serviceName: "autodev-router",
                timestamp: "2026-10-05T12:00:00.000Z",
                durationNs: 1_250_000,
                statusCode: "OK"
            }
        ],
        partial: false
    });
    assert.equal(JSON.stringify(result.data).includes("must not reach"), false);
});

test("OpenLITUsageClient rejects invalid trace IDs before fetch and preserves not-found", async () => {
    let fetchCount = 0;
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => {
            fetchCount += 1;
            return response({ error: { code: "autodev_usage_trace_not_found" } }, 404);
        }
    });

    assert.deepEqual(await client.queryTrace("span-id with query?x=1"), {
        kind: "invalid-span-id"
    });
    assert.equal(fetchCount, 0);
    assert.deepEqual(await client.queryTrace("0123456789abcdef"), {
        kind: "not-found"
    });
    assert.equal(fetchCount, 1);

    const genericNotFound = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response({ error: "route not found" }, 404)
    });
    assert.deepEqual(await genericNotFound.queryTrace("0123456789abcdef"), {
        kind: "http-error",
        status: 404
    });
});

test("OpenLITUsageClient treats malformed or over-limit trace detail as unavailable", async () => {
    const invalidDetails: unknown[] = [
        {
            schema: "wrong",
            traceId: "0123456789abcdef0123456789abcdef",
            selectedSpanId: "0123456789abcdef",
            spans: [],
            partial: false
        },
        {
            schema: "autodev-openlit-trace-detail-v1",
            traceId: "0123456789abcdef0123456789abcdef",
            selectedSpanId: "ffffffffffffffff",
            spans: [
                {
                    spanId: "0123456789abcdef",
                    parentSpanId: null,
                    spanName: "span",
                    serviceName: "svc",
                    timestamp: "2026-10-05T12:00:00.000Z",
                    durationNs: 1,
                    statusCode: "OK"
                }
            ],
            partial: false
        },
        {
            schema: "autodev-openlit-trace-detail-v1",
            traceId: "0123456789abcdef0123456789abcdef",
            selectedSpanId: "0123456789abcdef",
            spans: [
                {
                    spanId: "0123456789abcdef",
                    parentSpanId: null,
                    spanName: "span-a",
                    serviceName: "svc",
                    timestamp: "2026-10-05T12:00:00.000Z",
                    durationNs: 1,
                    statusCode: "OK"
                },
                {
                    spanId: "0123456789abcdef",
                    parentSpanId: null,
                    spanName: "span-b",
                    serviceName: "svc",
                    timestamp: "2026-10-05T12:00:01.000Z",
                    durationNs: 2,
                    statusCode: "OK"
                }
            ],
            partial: false
        }
    ];
    const overLimit = {
        schema: "autodev-openlit-trace-detail-v1",
        traceId: "0123456789abcdef0123456789abcdef",
        selectedSpanId: "0123456789abcdef",
        spans: Array.from({ length: 201 }, (_, index) => ({
            spanId: index.toString(16).padStart(16, "0"),
            parentSpanId: null,
            spanName: "span",
            serviceName: "svc",
            timestamp: "2026-10-05T12:00:00.000Z",
            durationNs: 1,
            statusCode: "OK"
        })),
        partial: true
    };
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(invalidDetails.shift() ?? overLimit)
    });

    assert.deepEqual(await client.queryTrace("0123456789abcdef"), {
        kind: "unreachable"
    });
    assert.deepEqual(await client.queryTrace("0123456789abcdef"), {
        kind: "unreachable"
    });
    assert.deepEqual(await client.queryTrace("0123456789abcdef"), {
        kind: "unreachable"
    });
    assert.deepEqual(await client.queryTrace("0123456789abcdef"), {
        kind: "unreachable"
    });
});

test("the Usage client waits longer than the OpenLIT service does", () => {
    assert.ok(
        REQUEST_TIMEOUT_MS > OPENLIT_QUERY_TIMEOUT_MS,
        "the client must not give up at the same instant as the service, or a range the service is about to answer is reported as unreachable"
    );
    assert.ok(
        REQUEST_TIMEOUT_MS >= OPENLIT_QUERY_TIMEOUT_MS * 1.5,
        "the client must leave room for the API's own fan-out and for the answer to travel back"
    );
});

test("OpenLITUsageClient reads a bounded exact-session span view without metric dimensions", async () => {
    const sessionId = "01a0ba14-d54c-78f2-9367-3f80e9a8f75f";
    let requestUrl = "";
    let requestInit: RequestInit | undefined;
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "session-secret",
        fetchImpl: async (input, init) => {
            requestUrl = String(input);
            requestInit = init;
            return response({
                schema: "autodev-openlit-session-usage-v9",
                toolCalls: { status: "observed", partial: false, rows: [] },
                providerToolActivity: { status: "not-reported" },
                toolElapsedMs: 5900,
                skillReads: { status: "observed", partial: false, rows: [] },
                status: "observed",
                partial: false,
                total: 438,
                limit: 50,
                offset: 0,
                hasMore: true,
                estimatedCostUsd: 1.25,
                spans: [
                    {
                        spanId: "0123456789abcdef",
                        traceId: "0123456789abcdef0123456789abcdef",
                        parentSpanId: null,
                        operationName: "chat",
                        timestamp: "2026-11-10T12:00:00.000Z",
                        durationNs: 1_000_000,
                        statusCode: "OK",
                        provider: "claude",
                        conversationId: "codex-thread-123",
                        toolName: "workspace__set_goal",
                        goalId: "45ea1579-ef8a-4706-a3d9-b251e65fccd3",
                        requestedModel: "autodev/orchestrator",
                        reasoningEffort: "high",
                        role: "orchestrator",
                        workspace: "SimulatorLife/AutoDev",
                        inputTokens: 12,
                        outputTokens: 3,
                        cacheReadInputTokens: 4,
                        firstOutputMs: 1850,
                        costUsd: 0.001,
                        compactionProvider: "claude"
                    }
                ]
            });
        }
    });

    const result = await client.querySession(sessionId, { range: "7D" });
    assert.equal(result.kind, "ok");
    assert.equal(requestUrl, "http://openlit.local/api/autodev/usage/session");
    assert.equal(requestInit?.method, "POST");
    assert.deepEqual(JSON.parse(String(requestInit?.body)), {
        sessionId,
        range: "7D",
        limit: 50,
        offset: 0,
        sortDirection: "desc"
    });
    assert.deepEqual(requestInit?.headers, {
        Authorization: "Bearer session-secret",
        Accept: "application/json",
        "Content-Type": "application/json"
    });
    assert.equal(requestInit?.cache, "no-store");
    if (result.kind !== "ok") {
        return;
    }

    assert.equal(result.data.spans[0]?.role, "orchestrator");
    assert.equal(result.data.spans[0]?.provider, "claude");
    assert.equal(result.data.spans[0]?.conversationId, "codex-thread-123");
    assert.equal(result.data.spans[0]?.toolName, "workspace__set_goal");
    assert.equal(result.data.spans[0]?.goalId, "45ea1579-ef8a-4706-a3d9-b251e65fccd3");
    assert.equal(result.data.spans[0]?.reasoningEffort, "high");
    assert.equal(result.data.spans[0]?.firstOutputMs, 1850);
    assert.equal(Object.hasOwn(result.data, "sessionId"), false);
    assert.equal(result.data.total, 438);
    assert.equal(result.data.limit, 50);
    assert.equal(result.data.offset, 0);
    assert.equal(result.data.hasMore, true);
    assert.equal(result.data.estimatedCostUsd, 1.25);
});

test("OpenLIT session evidence keeps unknown conversation identity distinct", async () => {
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "session-secret",
        fetchImpl: async () =>
            response({
                schema: "autodev-openlit-session-usage-v9",
                toolCalls: { status: "observed", partial: false, rows: [] },
                providerToolActivity: { status: "not-reported" },
                toolElapsedMs: 5900,
                skillReads: { status: "observed", partial: false, rows: [] },
                status: "observed",
                partial: false,
                total: 1,
                limit: 50,
                offset: 0,
                hasMore: false,
                estimatedCostUsd: null,
                spans: [sessionSpan(0)]
            })
    });
    const result = await client.querySession("01a0ba14-d54c-78f2-9367-3f80e9a8f75f", { range: "7D" });
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") {
        return;
    }

    assert.equal(result.data.spans[0]?.provider, null);
    assert.equal(result.data.spans[0]?.conversationId, null);
    assert.equal(result.data.spans[0]?.toolName, undefined);
    assert.equal(result.data.spans[0]?.goalId, undefined);
});

test("OpenLITUsageClient asks for the requested page of a session's spans", async () => {
    const sessionId = "01a0ba14-d54c-78f2-9367-3f80e9a8f75f";
    let requestInit: RequestInit | undefined;
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "session-secret",
        fetchImpl: async (_input, init) => {
            requestInit = init;
            return response({
                schema: "autodev-openlit-session-usage-v9",
                toolCalls: { status: "observed", partial: false, rows: [] },
                providerToolActivity: { status: "not-reported" },
                toolElapsedMs: 5900,
                skillReads: { status: "observed", partial: false, rows: [] },
                status: "observed",
                partial: false,
                total: 250,
                limit: 50,
                offset: 200,
                hasMore: false,
                estimatedCostUsd: 1.25,
                spans: Array.from({ length: 50 }, (_, index) => sessionSpan(200 + index))
            });
        }
    });

    const result = await client.querySession(sessionId, { range: "7D" }, { limit: 50, offset: 200, sortDirection: "asc" });
    assert.equal(result.kind, "ok");
    assert.deepEqual(JSON.parse(String(requestInit?.body)), {
        sessionId,
        range: "7D",
        limit: 50,
        offset: 200,
        sortDirection: "asc"
    });
    if (result.kind !== "ok") {
        return;
    }

    assert.equal(result.data.total, 250);
    assert.equal(result.data.hasMore, false);
    assert.equal(result.data.estimatedCostUsd, 1.25);
    assert.equal(result.data.spans.length, 50);
    assert.equal(result.data.spans[0]?.spanId, sessionSpan(200).spanId);
    assert.equal(result.data.spans.at(-1)?.spanId, sessionSpan(249).spanId);
});

test("OpenLITUsageClient rejects malformed or contradictory v7 session pages", async () => {
    const sessionId = "01a0ba14-d54c-78f2-9367-3f80e9a8f75f";
    const valid = {
        schema: "autodev-openlit-session-usage-v9",
        toolCalls: { status: "observed", partial: false, rows: [] },
        providerToolActivity: { status: "not-reported" },
        toolElapsedMs: 5900,
        skillReads: { status: "observed", partial: false, rows: [] },
        status: "observed",
        partial: false,
        total: 1,
        limit: 50,
        offset: 0,
        hasMore: false,
        estimatedCostUsd: 0.001,
        spans: [sessionSpan(0)]
    };
    const malformed: readonly Record<string, unknown>[] = [
        { ...valid, schema: "autodev-openlit-session-usage-v1" },
        { ...valid, limit: 0 },
        { ...valid, limit: 51 },
        { ...valid, offset: 1 },
        { ...valid, offset: 100_001 },
        { ...valid, total: -1 },
        { ...valid, total: 0 },
        { ...valid, total: 2, hasMore: false },
        { ...valid, hasMore: true },
        { ...valid, estimatedCostUsd: -0.5 },
        { ...valid, estimatedCostUsd: "Infinity" },
        {
            ...valid,
            spans: Array.from({ length: 51 }, (_, index) => sessionSpan(index))
        },
        { ...valid, spans: [{ ...sessionSpan(0), spanId: "invalid" }] },
        {
            ...valid,
            spans: [{ ...sessionSpan(0), prompt: "private prompt content" }]
        },
        { ...valid, spans: [{ ...sessionSpan(0), operationName: "chat\nforged" }] },
        { ...valid, spans: [{ ...sessionSpan(0), goalId: "private objective" }] },
        { ...valid, spans: [{ ...sessionSpan(0), toolName: "private arguments" }] },
        { ...valid, status: "unavailable" },
        { ...valid, status: "unavailable", total: null, spans: [] },
        { ...valid, toolCalls: undefined },
        { ...valid, providerToolActivity: undefined },
        {
            ...valid,
            providerToolActivity: {
                status: "reported",
                partial: false,
                reportingAttempts: 1,
                observedCalls: 1,
                completedCalls: 0,
                failedCalls: 0,
                cancelledCalls: 0,
                unknownOutcomes: 0,
                unmatchedCalls: 0,
                runningMs: 3000,
                waitingMs: 4000,
                attemptMs: 24_500
            }
        },
        { ...valid, providerToolActivity: { status: "not-reported", observedCalls: 0 } },
        {
            ...valid,
            toolCalls: {
                status: "observed",
                partial: false,
                rows: [
                    {
                        server: "filesystem",
                        tool: "read_text_file",
                        calls: 2,
                        errors: 3,
                        totalDurationMs: 4,
                        slowestDurationMs: 2,
                        firstCalledAt: "2026-12-03T12:00:30.000Z"
                    }
                ]
            }
        },
        {
            ...valid,
            toolCalls: {
                status: "observed",
                partial: false,
                rows: [
                    {
                        server: "filesystem",
                        tool: "private arguments",
                        calls: 1,
                        errors: 0,
                        totalDurationMs: 4,
                        slowestDurationMs: 2,
                        firstCalledAt: "2026-12-03T12:00:30.000Z"
                    }
                ]
            }
        },
        {
            ...valid,
            toolCalls: {
                status: "observed",
                partial: false,
                rows: [
                    {
                        server: "filesystem",
                        tool: "read_text_file",
                        calls: 0,
                        errors: 0,
                        totalDurationMs: 4,
                        slowestDurationMs: 2,
                        firstCalledAt: "2026-12-03T12:00:30.000Z"
                    }
                ]
            }
        },
        ...[
            { totalDurationMs: 1, slowestDurationMs: 2, firstCalledAt: "2026-12-03T12:00:30.000Z" },
            { totalDurationMs: 4, slowestDurationMs: null, firstCalledAt: null },
            { totalDurationMs: -1, slowestDurationMs: -1, firstCalledAt: "2026-12-03T12:00:30.000Z" },
            {}
        ].map((durations) => ({
            ...valid,
            toolCalls: { status: "observed", partial: false, rows: [{ server: null, tool: "echo", calls: 2, errors: 0, ...durations }] }
        })),
        { ...valid, toolCalls: { status: "unavailable", rows: [] } },
        { ...valid, toolElapsedMs: -1 },
        { ...valid, toolElapsedMs: undefined },
        { ...valid, skillReads: { status: "observed", partial: false, rows: [{ skill: "../private/SKILL.md", reads: 1, errors: 0 }] } },
        { ...valid, skillReads: { status: "observed", rows: [] } },
        { ...valid, skillReads: { status: "observed", partial: false, rows: [{ skill: "bug-fix", reads: 1 }] } },
        { ...valid, skillReads: { status: "observed", partial: false, rows: [{ skill: "bug-fix", reads: 0, errors: 0 }] } }
    ];
    for (const body of malformed) {
        const client = new OpenLITUsageClient({
            baseUrl: "http://openlit.local",
            serviceToken: "session-secret",
            fetchImpl: async () => response(body)
        });
        assert.deepEqual(await client.querySession(sessionId, { range: "24H" }), { kind: "invalid-response" }, JSON.stringify(body).slice(0, 150));
    }
});

test("OpenLITUsageClient reads the separate session-wide MCP, skill, and provider-reported tool activity", async () => {
    const body = {
        schema: "autodev-openlit-session-usage-v9",
        status: "observed",
        partial: false,
        total: 1,
        limit: 50,
        offset: 0,
        hasMore: false,
        estimatedCostUsd: null,
        spans: [sessionSpan(0)],
        toolCalls: {
            status: "observed",
            partial: true,
            rows: [
                {
                    server: "filesystem",
                    tool: "read_text_file",
                    calls: 9,
                    errors: 2,
                    totalDurationMs: 7400,
                    slowestDurationMs: 4000,
                    firstCalledAt: "2026-12-03T12:00:30.000Z"
                },
                { server: null, tool: "echo", calls: 1, errors: 0, totalDurationMs: null, slowestDurationMs: null, firstCalledAt: null }
            ]
        },
        providerToolActivity: {
            status: "reported",
            partial: true,
            reportingAttempts: 3,
            observedCalls: 8,
            completedCalls: 2,
            failedCalls: 2,
            cancelledCalls: 1,
            unknownOutcomes: 3,
            unmatchedCalls: 1,
            runningMs: null,
            waitingMs: null,
            attemptMs: 24_500
        },
        toolElapsedMs: 5900,
        skillReads: { status: "observed", partial: false, rows: [{ skill: "bug-fix", reads: 2, errors: 1 }] }
    };
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "session-secret",
        fetchImpl: async () => response(body)
    });
    const result = await client.querySession("01a0ba14-d54c-78f2-9367-3f80e9a8f75f", { range: "24H" });
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.deepEqual(result.data.toolCalls, body.toolCalls);
    assert.deepEqual(result.data.skillReads, body.skillReads);
    assert.deepEqual(result.data.providerToolActivity, body.providerToolActivity);
});

test("the session page is bounded, so an oversized page is clamped to the endpoint's own bound", () => {
    assert.deepEqual(normalizeSessionSpanPagination(undefined), {
        limit: 50,
        offset: 0,
        sortDirection: "desc"
    });
    assert.deepEqual(
        normalizeSessionSpanPagination({
            limit: 500,
            offset: -1,
            sortDirection: "desc"
        }),
        { limit: 200, offset: 0, sortDirection: "desc" }
    );
    assert.deepEqual(
        normalizeSessionSpanPagination({
            limit: 200,
            offset: 100,
            sortDirection: "asc"
        }),
        { limit: 200, offset: 100, sortDirection: "asc" }
    );
});

test("OpenLITUsageClient rejects invalid session identities before network access", async () => {
    let isCalled = false;
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "session-secret",
        fetchImpl: async () => {
            isCalled = true;
            return response({});
        }
    });
    const result = await client.querySession("process-fallback", {
        range: "7D"
    });
    assert.deepEqual(result, { kind: "invalid-session-id" });
    assert.equal(isCalled, false);
});

test("OpenLITUsageClient distinguishes an observed empty session from an unavailable read", async () => {
    const sessionId = "01a0ba14-d54c-78f2-9367-3f80e9a8f75f";
    const emptyClient = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "session-secret",
        fetchImpl: async () =>
            response({
                schema: "autodev-openlit-session-usage-v9",
                toolCalls: { status: "observed", partial: false, rows: [] },
                providerToolActivity: { status: "not-reported" },
                toolElapsedMs: 5900,
                skillReads: { status: "observed", partial: false, rows: [] },
                status: "observed",
                partial: false,
                total: 0,
                limit: 50,
                offset: 0,
                hasMore: false,
                estimatedCostUsd: null,
                spans: []
            })
    });
    const empty = await emptyClient.querySession(sessionId, { range: "24H" });
    assert.equal(empty.kind, "ok");
    if (empty.kind === "ok") {
        assert.deepEqual(empty.data.spans, []);
        assert.equal(empty.data.total, 0);
        assert.equal(empty.data.hasMore, false);
    }

    const unavailableClient = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "session-secret",
        fetchImpl: async () =>
            response(
                {
                    schema: "autodev-openlit-session-usage-v9",
                    toolCalls: { status: "observed", partial: false, rows: [] },
                    providerToolActivity: { status: "unavailable" },
                    toolElapsedMs: 5900,
                    skillReads: { status: "observed", partial: false, rows: [] },
                    status: "unavailable",
                    partial: false,
                    total: null,
                    limit: 50,
                    offset: 0,
                    hasMore: false,
                    estimatedCostUsd: null,
                    spans: []
                },
                503
            )
    });
    assert.deepEqual(await unavailableClient.querySession(sessionId, { range: "24H" }), { kind: "unavailable" });
});

test("OpenLITUsageClient and verifyUsageContract honor bounded per-request timeoutMs", async () => {
    let observedSignal: AbortSignal | undefined;
    const hangingFetch: typeof fetch = (_input, init) => {
        observedSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
    };

    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "usage-secret",
        fetchImpl: hangingFetch
    });
    const startedAt = Date.now();
    const queryResult = await client.query(selection, { timeoutMs: 25 });
    assert.deepEqual(queryResult, { kind: "unreachable" });
    assert.equal(observedSignal?.aborted, true);
    assert.ok(Date.now() - startedAt < 2000);

    const verifyResult = await verifyUsageContract({
        baseUrl: "http://openlit.local",
        serviceToken: "usage-secret",
        timeoutMs: 25,
        fetchImpl: hangingFetch
    });
    assert.deepEqual(verifyResult, { kind: "unreachable" });
});

test("Agent launch Usage keeps root and child separate and enforces pre-selection filter limits", async () => {
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "secret",
        fetchImpl: async () => response(partialPayload)
    });

    const unfiltered = await client.query(supportedSelection);
    assert.equal(unfiltered.kind, "ok");
    if (unfiltered.kind === "ok") {
        const launches = unfiltered.data.metrics.agentLaunches;
        assert.equal(launches.status, "observed");
        assert.equal(launches.preSelectionApplicable, true);
        assert.deepEqual(launches.preSelectionUnsupportedFilters, []);
        assert.equal(launches.root.attempted, 6);
        assert.equal(launches.root.admitted, 5);
        assert.equal(launches.root.rejected, 1);
        assert.equal(launches.root.started, 4);
        assert.equal(launches.root.failedBeforeStart, 1);
        assert.equal(launches.root.resolved, 6);
        assert.equal(launches.root.unresolvedInRange, 0);
        assert.equal(launches.root.launchSuccessRatePercent, (4 / 6) * 100);
        assert.equal(launches.root.succeeded, 3);
        assert.equal(launches.root.failed, 1);
        assert.equal(launches.root.cancelled, 0);
        assert.deepEqual(launches.root.rejectionReasons, [{ name: "dispatch_refused", count: 1 }]);
        assert.equal(launches.child.attempted, 4);
        assert.equal(launches.child.rejected, 2);
        assert.equal(launches.child.launchSuccessRatePercent, 50);
        assert.deepEqual(launches.child.rejectionReasons, [{ name: "concurrency_limit", count: 2 }]);
        assert.deepEqual(launches.failedBeforeStartByProvider, [{ name: "codex", count: 1 }]);
        assert.deepEqual(launches.attemptsByRole, [
            { name: "orchestrator", count: 6 },
            { name: "worker", count: 4 }
        ]);
    }

    const providerFiltered = await client.query({
        range: "7D",
        values: { provider: ["codex"] }
    });
    assert.equal(providerFiltered.kind, "ok");
    if (providerFiltered.kind === "ok") {
        const launches = providerFiltered.data.metrics.agentLaunches;
        assert.equal(launches.status, "observed");
        assert.equal(launches.preSelectionApplicable, false);
        assert.deepEqual(launches.preSelectionUnsupportedFilters, ["provider"]);
        assert.equal(launches.root.attempted, null);
        assert.equal(launches.root.rejected, null);
        assert.equal(launches.root.launchSuccessRatePercent, null);
        assert.equal(launches.root.rejectionReasons, null);
        assert.equal(launches.root.admitted, 5);
        assert.equal(launches.root.started, 4);
        assert.equal(launches.root.failedBeforeStart, 1);
        assert.equal(launches.attemptsByRole, null);
        assert.deepEqual(launches.failedBeforeStartByProvider, [{ name: "codex", count: 1 }]);
    }

    const skillFiltered = await client.query({
        range: "7D",
        values: { skill: ["dry"] }
    });
    assert.equal(skillFiltered.kind, "ok");
    if (skillFiltered.kind !== "ok") {
        return;
    }

    assert.equal(skillFiltered.data.metrics.agentLaunches.status, "not-applicable");
    assert.equal(skillFiltered.data.metrics.agentLaunches.notApplicableReason, "unsupported-filter");
    assert.deepEqual(skillFiltered.data.metrics.agentLaunches.unsupportedFilters, ["skill"]);
});

test("OpenLITUsageClient reads fixed, goal-scoped MCP counts and keeps unknown classifications visible", async () => {
    const goalId = "45ea1579-ef8a-4706-a3d9-b251e65fccd3";
    let requestUrl = "";
    let requestInit: RequestInit | undefined;
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "goal-usage-secret",
        fetchImpl: async (input, init) => {
            requestUrl = String(input);
            requestInit = init;
            return response({
                schema: "autodev-openlit-goal-usage-v1",
                status: "observed",
                partial: true,
                calls: 9,
                diagnosticCalls: 2,
                operationCalls: 5,
                unclassifiedCalls: 2,
                errors: 1
            });
        }
    });

    const result = await client.queryGoal(
        { goalId },
        {
            range: "CUSTOM",
            customRange: { startDate: "2026-12-01", endDate: "2026-12-10" }
        }
    );
    assert.equal(result.kind, "ok");
    assert.equal(requestUrl, "http://openlit.local/api/autodev/usage/goal");
    assert.equal(requestInit?.method, "POST");
    assert.deepEqual(JSON.parse(String(requestInit?.body)), {
        goalId,
        range: "CUSTOM",
        customRange: { startDate: "2026-12-01", endDate: "2026-12-10" }
    });
    assert.equal(requestInit?.cache, "no-store");
    assert.deepEqual(requestInit?.headers, {
        Authorization: "Bearer goal-usage-secret",
        Accept: "application/json",
        "Content-Type": "application/json"
    });
    if (result.kind !== "ok") return;
    assert.deepEqual(result.data, {
        status: "observed",
        partial: true,
        calls: 9,
        diagnosticCalls: 2,
        operationCalls: 5,
        unclassifiedCalls: 2,
        errors: 1
    });
    assert.equal(Object.hasOwn(result.data, "goalId"), false);
});

test("OpenLIT goal usage can be narrowed to a validated session", async () => {
    const goalId = "45ea1579-ef8a-4706-a3d9-b251e65fccd3";
    const sessionId = "native:chatgpt:0123456789abcdef01234567";
    let requestBody = "";
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "goal-usage-secret",
        fetchImpl: async (_input, init) => {
            requestBody = String(init?.body);
            return response({
                schema: "autodev-openlit-goal-usage-v1",
                status: "observed",
                partial: false,
                calls: 1,
                diagnosticCalls: 0,
                operationCalls: 1,
                unclassifiedCalls: 0,
                errors: 0
            });
        }
    });

    const result = await client.queryGoal({ goalId, sessionId }, { range: "24H" });
    assert.equal(result.kind, "ok");
    assert.deepEqual(JSON.parse(requestBody), { goalId, sessionId, range: "24H" });
    if (result.kind !== "ok") return;
    assert.equal(Object.hasOwn(result.data, "sessionId"), false);
});

test("OpenLIT goal usage rejects malformed identities and inconsistent fixed summaries", async () => {
    let fetches = 0;
    let responseBody: unknown = {
        schema: "autodev-openlit-goal-usage-v1",
        status: "observed",
        partial: false,
        calls: 4,
        diagnosticCalls: 1,
        operationCalls: 2,
        unclassifiedCalls: 0,
        errors: 0
    };
    const client = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "goal-usage-secret",
        fetchImpl: async () => {
            fetches += 1;
            return response(responseBody);
        }
    });
    assert.deepEqual(await client.queryGoal({ goalId: "private objective" }, { range: "24H" }), { kind: "invalid-goal-id" });
    assert.deepEqual(await client.queryGoal({ goalId: "45ea1579-ef8a-4706-a3d9-b251e65fccd3", sessionId: "process-fallback" }, { range: "24H" }), {
        kind: "invalid-session-id"
    });
    assert.equal(fetches, 0);

    assert.deepEqual(await client.queryGoal({ goalId: "45ea1579-ef8a-4706-a3d9-b251e65fccd3" }, { range: "24H" }), { kind: "invalid-response" });
    responseBody = { schema: "autodev-openlit-goal-usage-v1", status: "unavailable" };
    assert.deepEqual(await client.queryGoal({ goalId: "45ea1579-ef8a-4706-a3d9-b251e65fccd3" }, { range: "24H" }), { kind: "unavailable" });

    let customResponse = Response.json({ schema: "autodev-openlit-goal-usage-v1", status: "unavailable" }, { status: 503 });
    const statusClient = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "goal-usage-secret",
        fetchImpl: async () => customResponse
    });
    assert.deepEqual(await statusClient.queryGoal({ goalId: "45ea1579-ef8a-4706-a3d9-b251e65fccd3" }, { range: "24H" }), {
        kind: "unavailable"
    });
    customResponse = new Response("not-json", { status: 500 });
    assert.deepEqual(await statusClient.queryGoal({ goalId: "45ea1579-ef8a-4706-a3d9-b251e65fccd3" }, { range: "24H" }), {
        kind: "http-error",
        status: 500
    });
    customResponse = new Response("{}", { status: 403 });
    assert.deepEqual(await statusClient.queryGoal({ goalId: "45ea1579-ef8a-4706-a3d9-b251e65fccd3" }, { range: "24H" }), {
        kind: "unauthorized",
        status: 403
    });
    const rejectingClient = new OpenLITUsageClient({
        baseUrl: "http://openlit.local",
        serviceToken: "goal-usage-secret",
        fetchImpl: async () => {
            throw new Error("network down");
        }
    });
    assert.deepEqual(await rejectingClient.queryGoal({ goalId: "45ea1579-ef8a-4706-a3d9-b251e65fccd3" }, { range: "24H" }), {
        kind: "unavailable"
    });
});
