import assert from "node:assert/strict";
import test from "node:test";

import { CONTROL_API_MCP_RUNTIME_OPERATION_NAME } from "@simulatorlife/autodev-core";
import { USAGE_WIDGET_IDS } from "@simulatorlife/autodev-data/usage";
import { NextRequest } from "next/server.js";
import { renderToStaticMarkup } from "react-dom/server";

import { GET as getUsageApi } from "../app/api/usage/route.ts";
import UsagePage from "../app/usage/page.ts";
import { sessionDiagnosticsReport } from "../e2e/session-diagnostics-fixture.ts";
import { parseUsageRefreshPayload } from "../src/features/usage/usage-api.ts";
import { clearUsageTelemetryCacheForTests } from "../src/lib/server/usage-telemetry.ts";

const usageToken = "usage-page-test-token";
const traceSpanId = "0123456789abcdef";
const usageResponse = {
    schema: "autodev-openlit-usage-v7",
    widgets: USAGE_WIDGET_IDS.map((key) => ({
        key,
        querySucceeded: false,
        observed: false,
        partial: false,
        rows: []
    })),
    filterOptions: {
        workspace: { supported: true, values: [] },
        provider: { supported: true, values: ["openai"] },
        model: { supported: true, values: [] },
        agent: { supported: true, values: [] },
        skill: { supported: true, values: [] }
    },
    traceList: {
        kind: "observed",
        partial: false,
        attempts: [
            {
                spanId: traceSpanId,
                timestamp: "2026-10-07T12:00:00.000Z",
                durationNs: 1_250_000,
                statusCode: "OK",
                provider: "openai",
                model: "gpt-6-luna",
                role: "orchestrator"
            }
        ]
    }
};
const traceResponse = {
    schema: "autodev-openlit-trace-detail-v1",
    traceId: "0123456789abcdef0123456789abcdef",
    selectedSpanId: traceSpanId,
    partial: false,
    spans: [
        {
            spanId: traceSpanId,
            parentSpanId: null,
            spanName: "gen_ai.client_operation",
            serviceName: "autodev-router",
            timestamp: "2026-10-07T12:00:00.000Z",
            durationNs: 1_250_000,
            statusCode: "OK"
        }
    ]
};

function requestUrl(input: RequestInfo | URL): string {
    return input instanceof Request ? input.url : String(input);
}

function isControlOperationRequest(url: string, operation: string, query: Readonly<Record<string, string>> = {}): boolean {
    const parsedUrl = new URL(url);
    return (
        parsedUrl.pathname === `/control/operations/${operation}` &&
        Object.entries(query).every(([key, value]) => parsedUrl.searchParams.get(key) === value)
    );
}

function incurSuccessResponse(data: unknown): Response {
    return Response.json({ ok: true, data });
}

function withUsageConfig(): () => void {
    const oldToken = process.env.AUTODEV_OPENLIT_USAGE_TOKEN;
    const oldUrl = process.env.AUTODEV_OPENLIT_USAGE_URL;
    const oldControlToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const oldCodexHome = process.env.CODEX_HOME;
    process.env.AUTODEV_OPENLIT_USAGE_TOKEN = usageToken;
    process.env.AUTODEV_OPENLIT_USAGE_URL = "http://openlit.test";
    delete process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.CODEX_HOME = "/nonexistent-codex-home-for-usage-page-test";
    // The Usage telemetry cache is process-wide, so a read that a previous test
    // answered would otherwise answer this one -- and this file's tests each
    // stub a different response for the same selection.
    clearUsageTelemetryCacheForTests();
    return () => {
        if (oldToken === undefined) delete process.env.AUTODEV_OPENLIT_USAGE_TOKEN;
        else process.env.AUTODEV_OPENLIT_USAGE_TOKEN = oldToken;
        if (oldUrl === undefined) delete process.env.AUTODEV_OPENLIT_USAGE_URL;
        else process.env.AUTODEV_OPENLIT_USAGE_URL = oldUrl;
        if (oldControlToken === undefined) {
            delete process.env.AUTODEV_CONTROL_API_TOKEN;
        } else {
            process.env.AUTODEV_CONTROL_API_TOKEN = oldControlToken;
        }
        if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = oldCodexHome;
        clearUsageTelemetryCacheForTests();
    };
}

type UsagePageParameters = Awaited<Parameters<typeof UsagePage>[0]["searchParams"]>;

async function renderUsagePage(parameters: UsagePageParameters): Promise<string> {
    return renderToStaticMarkup(await UsagePage({ searchParams: Promise.resolve(parameters) }));
}

/**
The browser's read of a pending page's telemetry, as the freshness bar makes it.
*/
async function readDashboard(parameters: Record<string, string>) {
    const search = new URLSearchParams({ ...parameters, scope: "dashboard-read" });
    const response = await getUsageApi(new NextRequest(`http://console.test/api/usage?${search.toString()}`));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const payload = parseUsageRefreshPayload(await response.json());
    assert.ok(payload, "the dashboard read answers with a valid payload");
    return payload;
}

/**
A cold-cache navigation followed by the browser's read and the page refresh
it triggers: the first render is pending, the second renders the answer.
*/
async function renderSettledUsagePage(parameters: Record<string, string>): Promise<{ readonly pending: string; readonly settled: string }> {
    const pending = await renderUsagePage(parameters);
    assert.match(pending, /data-usage-freshness="pending"/u);
    const payload = await readDashboard(parameters);
    assert.equal(payload.status, "ok");
    return { pending, settled: await renderUsagePage(parameters) };
}

test("UsagePage commits a cold-cache navigation as pending and renders the snapshot once the browser's read answers", async (t) => {
    const restore = withUsageConfig();
    try {
        const requests: { url: string; init: RequestInit | undefined }[] = [];
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = requestUrl(input);
            requests.push({ url, init });
            if (url === "http://openlit.test/api/autodev/usage") {
                return Response.json(usageResponse);
            }
            if (url === `http://openlit.test/api/autodev/usage/span/${traceSpanId}`) {
                return Response.json(traceResponse);
            }
            throw new Error(`Unexpected Usage request: ${url}`);
        });

        const parameters = { range: "7D", provider: "openai", spanId: traceSpanId };
        const { pending, settled: markup } = await renderSettledUsagePage(parameters);

        // The pending page is not an empty dashboard: no metric panel, no
        // zero, and the read is named as in progress. The selected trace and
        // the filters do not wait for the telemetry.
        assert.match(pending, /data-usage-telemetry="pending"/u);
        assert.match(pending, /data-usage-observed="false"/u);
        assert.doesNotMatch(pending, /Requests &amp; model usage|Recent provider attempts/u);
        assert.match(pending, /gen_ai\.client_operation/u);
        assert.match(pending, /Selected: openai/u);

        // The page started the read, and the browser's read shared it: one
        // dashboard read in all, and one trace read per render.
        assert.deepEqual(
            requests.map(({ url }) => url),
            [
                "http://openlit.test/api/autodev/usage",
                `http://openlit.test/api/autodev/usage/span/${traceSpanId}`,
                `http://openlit.test/api/autodev/usage/span/${traceSpanId}`
            ]
        );
        assert.match(markup, /data-usage-freshness="current"/u);
        assert.doesNotMatch(markup, /data-usage-telemetry=/u);
        for (const request of requests) {
            assert.equal((request.init?.headers as Record<string, string>).Authorization, `Bearer ${usageToken}`);
        }
        assert.match(markup, /Recent provider attempts/);
        assert.match(markup, /data-feature="usage-trace-detail"/);
        assert.match(markup, /gen_ai\.client_operation/);
        assert.match(markup, /value="openai" selected/);
        assert.match(markup, /data-mcp-inventory-status="unavailable"/);
        assert.match(markup, /autodev_control_api_not_configured/);
        assert.doesNotMatch(markup, new RegExp(usageToken));
    } finally {
        restore();
    }
});

test("UsagePage fails closed on a stale response schema while retaining its filters", async (t) => {
    const restore = withUsageConfig();
    try {
        t.mock.method(globalThis, "fetch", async () => Response.json({ ...usageResponse, schema: "autodev-openlit-usage-v2" }));
        const parameters = { range: "7D", provider: "openai" };

        const markup = await renderUsagePage(parameters);
        assert.match(markup, /data-usage-freshness="pending"/u);
        assert.match(markup, /data-usage-observed="false"/u);
        assert.match(markup, /Selected: openai/u);
        assert.match(markup, /name="provider" value="openai"/u);
        assert.doesNotMatch(markup, /Requests &amp; model usage/u);

        // The browser's read carries the whole unavailable state, which the
        // freshness bar renders in place of the pending notice.
        const payload = await readDashboard(parameters);
        assert.equal(payload.status, "error");
        assert.equal(payload.status === "error" && payload.failureTitle, "Usage telemetry response was invalid");
        assert.match(JSON.stringify(payload), /required AutoDev Usage v6 contract/u);
        assert.match(JSON.stringify(payload), /restart the managed Console/u);

        // A failure is not cached, so the next navigation is pending again
        // rather than rendering a failure that may have ended.
        assert.match(await renderUsagePage(parameters), /data-usage-freshness="pending"/u);
    } finally {
        restore();
    }
});

test("UsagePage maps an unreachable OpenLIT source to the actionable unavailable state", async (t) => {
    const restore = withUsageConfig();
    try {
        t.mock.method(globalThis, "fetch", async () => {
            throw new TypeError("connection refused");
        });
        const parameters = { range: "24H", provider: "openai" };

        const markup = await renderUsagePage(parameters);
        assert.match(markup, /Selected: openai/u);
        assert.match(markup, /data-usage-observed="false"/u);
        assert.doesNotMatch(markup, /Requests &amp; model usage/u);

        const payload = await readDashboard(parameters);
        assert.ok(payload.status === "error");
        assert.equal(payload.failureCode, "autodev_openlit_usage_unreachable");
        assert.match(payload.failureHint ?? "", /Check that OpenLIT is running/u);
    } finally {
        restore();
    }
});

const sessionId = "01a0ba14-d54c-78f2-9367-3f80e9a8f75f";
const threadId = "01a0ba16-d54c-78f2-9367-3f80e9a8f75f";
const controlApiToken = "control-api-test-token";
const sourceDiagnosticsReport = sessionDiagnosticsReport();
const diagnosticsReport = {
    ...sourceDiagnosticsReport,
    threads: (sourceDiagnosticsReport.threads as Record<string, unknown>[]).map((thread) => ({ ...thread, modelProvider: "local_model_router" }))
};

const sessionUsageResponse = {
    schema: "autodev-openlit-session-usage-v5",
    toolCalls: { status: "observed", partial: false, rows: [] },
    skillReads: { status: "observed", partial: false, rows: [] },
    status: "observed",
    partial: false,
    total: 1,
    limit: 50,
    offset: 0,
    hasMore: false,
    estimatedCostUsd: 0.01,
    spans: [
        {
            spanId: traceSpanId,
            traceId: "0123456789abcdef0123456789abcdef",
            parentSpanId: null,
            operationName: "chat",
            timestamp: "2026-11-10T12:00:00.000Z",
            durationNs: 1_000_000,
            statusCode: "OK",
            provider: "claude",
            conversationId: threadId,
            requestedModel: "autodev/worker",
            role: "worker",
            workspace: "SimulatorLife/AutoDev",
            inputTokens: 12,
            outputTokens: 3,
            cacheReadInputTokens: 4,
            costUsd: 0.001,

            compactionProvider: null,
            hopRoute: null,
            hopFrom: null,
            hopTo: null,
            hopReason: null
        }
    ]
};

function withControlApiConfig(): () => void {
    const oldToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const oldUrl = process.env.AUTODEV_CONTROL_API_BASE_URL;
    process.env.AUTODEV_CONTROL_API_TOKEN = controlApiToken;
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://control.test";
    return () => {
        if (oldToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = oldToken;
        if (oldUrl === undefined) delete process.env.AUTODEV_CONTROL_API_BASE_URL;
        else process.env.AUTODEV_CONTROL_API_BASE_URL = oldUrl;
    };
}

test("a session id in the top bar scopes the whole page to that session", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        const requests: string[] = [];
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = requestUrl(input);
            requests.push(url);
            if (isControlOperationRequest(url, "get-session-diagnostics")) {
                return incurSuccessResponse(diagnosticsReport);
            }
            if (url === "http://openlit.test/api/autodev/usage/session") {
                const body = JSON.parse(String(init?.body)) as { limit: number };
                return Response.json({ ...sessionUsageResponse, limit: body.limit });
            }
            throw new Error(`Unexpected Usage request: ${url}`);
        });

        const markup = renderToStaticMarkup(
            await UsagePage({
                searchParams: Promise.resolve({ range: "24H", sessionId })
            })
        );

        assert.ok(
            requests.some((url) => isControlOperationRequest(url, "get-session-diagnostics", { sessionId, includeItems: "false" })),
            "the session's diagnostics are read from the Control API without unrequested rollout items"
        );
        assert.ok(requests.includes("http://openlit.test/api/autodev/usage/session"), "the session's spans are read from the telemetry store");
        assert.equal(
            requests.some((url) => isControlOperationRequest(url, "get-chatgpt-conversation-lookup")),
            false,
            "an observed exact UUID takes precedence"
        );
        assert.ok(!requests.includes("http://openlit.test/api/autodev/usage"), "a session-scoped page must not ask for the fleet-wide snapshot");
        assert.match(markup, /data-usage-session-scoped="true"/);
        assert.match(markup, /name="sessionId"/);
        assert.match(markup, new RegExp(`value="${sessionId}"`));
        assert.match(markup, /Clear session/);
        assert.match(markup, /Overview/);
        assert.ok(
            markup.includes("Routed provider(s)"),
            `provider column missing; thread table: ${markup.includes("Session threads")}, actual provider: ${markup.includes("claude")}`
        );
        assert.match(markup, /claude/);
        assert.doesNotMatch(markup, /local_model_router/);
    } finally {
        restoreControl();
        restore();
    }
});

test("the threads tab requests rollout items only when a thread is selected", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        const requests: string[] = [];
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = requestUrl(input);
            requests.push(url);
            if (isControlOperationRequest(url, "get-session-diagnostics")) {
                return incurSuccessResponse(diagnosticsReport);
            }
            if (url === "http://openlit.test/api/autodev/usage/session") {
                const body = JSON.parse(String(init?.body)) as { limit: number };
                return Response.json({ ...sessionUsageResponse, limit: body.limit });
            }
            throw new Error(`Unexpected Usage request: ${url}`);
        });

        await UsagePage({
            searchParams: Promise.resolve({ range: "24H", sessionId, tab: "threads", threadId: sessionId })
        });

        assert.ok(
            requests.some((url) =>
                isControlOperationRequest(url, "get-session-diagnostics", { sessionId, threadId: sessionId, includeItems: "true" })
            ),
            "selecting a thread on the threads tab requests paginated rollout items for that thread"
        );
    } finally {
        restoreControl();
        restore();
    }
});

test("the session page does not narrate how the typed id matched", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = requestUrl(input);
            if (isControlOperationRequest(url, "get-session-diagnostics")) {
                return incurSuccessResponse(diagnosticsReport);
            }
            if (url === "http://openlit.test/api/autodev/usage/session") {
                const body = JSON.parse(String(init?.body)) as { limit: number };
                return Response.json({ ...sessionUsageResponse, limit: body.limit });
            }
            throw new Error(`Unexpected Usage request: ${url}`);
        });

        const markup = renderToStaticMarkup(
            await UsagePage({
                searchParams: Promise.resolve({ range: "24H", sessionId })
            })
        );

        // The page names the session it is about.
        assert.match(markup, new RegExp(`value="${sessionId}"`));
        // It does not explain how that id was matched, in any wording.
        assert.doesNotMatch(markup, /Matched an observed exact internal session ID/u);
        assert.doesNotMatch(markup, /Matched by/u);
        assert.doesNotMatch(markup, /Resolved from/u);
    } finally {
        restoreControl();
        restore();
    }
});

test("a session id that matched nothing shows a blank page instead of zeroed metrics", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        const unknown = "mvs_ccc0f15d0dcd4c649d6bbe15b7a82511";
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = requestUrl(input);
            if (isControlOperationRequest(url, "get-session-diagnostics")) {
                return incurSuccessResponse({
                    ...diagnosticsReport,
                    found: false,
                    requestedId: unknown,
                    rootSessionId: null,
                    threads: [],
                    router: []
                });
            }
            if (url === "http://openlit.test/api/autodev/usage/session") {
                const body = JSON.parse(String(init?.body)) as { limit: number };
                return Response.json({ ...sessionUsageResponse, total: 0, spans: [], limit: body.limit });
            }
            throw new Error(`Unexpected Usage request: ${url}`);
        });

        const markup = renderToStaticMarkup(await UsagePage({ searchParams: Promise.resolve({ range: "24H", sessionId: unknown }) }));

        // The page says that nothing matched, in a quiet colour, and shows no
        // metrics: a page of zeroes reads as "nothing happened" to an operator
        // who misses the message.
        assert.match(markup, /No matching usage found\./u);
        assert.match(markup, /text-sm text-fg-muted/u);
        assert.doesNotMatch(markup, />Total tokens</u);
        assert.doesNotMatch(markup, />Router requests</u);
        assert.doesNotMatch(markup, /Session threads/u);
        assert.doesNotMatch(markup, /No rollout or retained native lifecycle observation/u);
    } finally {
        restoreControl();
        restore();
    }
});

test("a bare UUID with no exact session evidence resolves through verified enrollment", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        const uuid = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
        const nativeId = "native:chatgpt:0123456789abcdef01234567";
        const requests: string[] = [];
        const sessionIdsRead: string[] = [];
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = requestUrl(input);
            requests.push(url);
            if (isControlOperationRequest(url, "get-session-diagnostics", { sessionId: uuid })) {
                return incurSuccessResponse({ ...diagnosticsReport, found: false });
            }
            if (isControlOperationRequest(url, "get-chatgpt-conversation-lookup", { conversationId: uuid })) {
                return incurSuccessResponse({ status: "resolved", sessionId: nativeId });
            }
            if (isControlOperationRequest(url, "get-session-diagnostics", { sessionId: nativeId })) {
                return incurSuccessResponse(diagnosticsReport);
            }
            if (url === "http://openlit.test/api/autodev/usage/session") {
                const body = JSON.parse(String(init?.body)) as { limit: number; sessionId: string };
                sessionIdsRead.push(body.sessionId);
                if (body.sessionId === uuid) {
                    return Response.json({ ...sessionUsageResponse, total: 0, spans: [], limit: body.limit });
                }
                assert.equal(body.sessionId, nativeId);
                return Response.json({ ...sessionUsageResponse, limit: body.limit });
            }
            throw new Error(`Unexpected request: ${url}`);
        });

        const markup = renderToStaticMarkup(await UsagePage({ searchParams: Promise.resolve({ sessionId: uuid }) }));

        assert.deepEqual(sessionIdsRead, [uuid, nativeId], "empty exact telemetry evidence allows the verified alias lookup");
        assert.ok(
            requests.some((url) => isControlOperationRequest(url, "get-session-diagnostics", { sessionId: uuid })),
            "exact UUID evidence is checked first"
        );
        assert.ok(requests.some((url) => isControlOperationRequest(url, "get-chatgpt-conversation-lookup", { conversationId: uuid })));
        assert.ok(requests.some((url) => isControlOperationRequest(url, "get-session-diagnostics", { sessionId: nativeId })));
        assert.equal(
            requests.some((url) => url === "http://openlit.test/api/autodev/usage/session" && url.includes(uuid)),
            false
        );
        assert.match(markup, /value="native:chatgpt:0123456789abcdef01234567"/u);
        assert.doesNotMatch(markup, /Matched an observed exact internal session ID/u);
    } finally {
        restoreControl();
        restore();
    }
});

test("a host session id is read for the identity the session was recorded under", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        // The id a Claude Code conversation is filed under, and the namespaced
        // identity AutoDev records that session under.
        const hostId = "d6452fe9-3a51-4701-bc27-bb67cf607ff8";
        const recordedId = `native:claude_code:${hostId}`;
        const sessionIdsRead: string[] = [];
        const diagnosticsRead: string[] = [];
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = requestUrl(input);
            if (isControlOperationRequest(url, "get-session-diagnostics")) {
                diagnosticsRead.push(url);
                return incurSuccessResponse({
                    ...diagnosticsReport,
                    found: true,
                    requestedId: hostId,
                    rootSessionId: recordedId,
                    clientSurface: "claude_code",
                    threads: [],
                    router: [],
                    acpPins: [],
                    delegatedTasks: [],
                    nativeSession: {
                        startedAt: "2026-12-10T03:34:06.604Z",
                        lastObservedAt: "2026-12-10T03:44:53.731Z",
                        endedAt: null,
                        model: null,
                        workspace: "AutoDev"
                    }
                });
            }
            if (url === "http://openlit.test/api/autodev/usage/session") {
                const body = JSON.parse(String(init?.body)) as { limit: number; sessionId: string };
                sessionIdsRead.push(body.sessionId);
                return Response.json({ ...sessionUsageResponse, limit: body.limit });
            }
            throw new Error(`Unexpected request: ${url}`);
        });

        const markup = renderToStaticMarkup(await UsagePage({ searchParams: Promise.resolve({ sessionId: hostId }) }));

        // The telemetry store is keyed by the identity the session was
        // recorded under, so the span page is read for that identity and not
        // for the text the operator pasted.
        assert.deepEqual(sessionIdsRead, [recordedId]);
        assert.ok(
            diagnosticsRead.some((url) => isControlOperationRequest(url, "get-session-diagnostics", { sessionId: hostId })),
            "the diagnostics are read for the id the operator pasted"
        );
        assert.ok(
            diagnosticsRead.every((url) => !isControlOperationRequest(url, "get-session-diagnostics", { sessionId: recordedId })),
            "the resolved identity needs no second diagnostics read"
        );
        // The page is about the session, under the identity it is recorded
        // under.
        assert.match(markup, new RegExp(`value="${recordedId}"`));
        assert.match(markup, /Claude Code/u);
        // The page's own links carry that identity, so a tab the operator
        // opens is the same session.
        assert.match(markup, new RegExp(`sessionId=${encodeURIComponent(recordedId)}`));
    } finally {
        restoreControl();
        restore();
    }
});

test("an Antigravity IDE conversation UUID reads usage under its observed native identity", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        const hostId = "8f699f76-2237-4d71-9b0c-54d3b617efa5";
        const recordedId = `native:antigravity_ide:${hostId}`;
        const sessionIdsRead: string[] = [];
        const diagnosticsRead: string[] = [];
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = requestUrl(input);
            if (isControlOperationRequest(url, "get-session-diagnostics", { sessionId: hostId })) {
                diagnosticsRead.push(url);
                return incurSuccessResponse({
                    ...diagnosticsReport,
                    found: true,
                    requestedId: hostId,
                    rootSessionId: recordedId,
                    clientSurface: "antigravity_ide",
                    threads: [],
                    router: [],
                    acpPins: [],
                    delegatedTasks: [],
                    nativeSession: {
                        startedAt: "2026-12-14T14:00:00.000Z",
                        lastObservedAt: "2026-12-14T14:05:00.000Z",
                        endedAt: null,
                        model: "gemini-fixture",
                        workspace: "AutoDev"
                    }
                });
            }
            if (url === "http://openlit.test/api/autodev/usage/session") {
                const body = JSON.parse(String(init?.body)) as { limit: number; sessionId: string };
                sessionIdsRead.push(body.sessionId);
                return Response.json({ ...sessionUsageResponse, limit: body.limit });
            }
            throw new Error(`Unexpected request: ${url}`);
        });

        const markup = renderToStaticMarkup(await UsagePage({ searchParams: Promise.resolve({ sessionId: hostId }) }));

        assert.deepEqual(sessionIdsRead, [recordedId]);
        assert.equal(diagnosticsRead.length, 1);
        assert.match(markup, new RegExp(`value="${recordedId}"`, "u"));
        assert.match(markup, /Antigravity IDE/u);
        assert.match(markup, new RegExp(`sessionId=${encodeURIComponent(recordedId)}`, "u"));
    } finally {
        restoreControl();
        restore();
    }
});

test("a host session id with no observed evidence says no session matched", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        const hostId = "06549874-b574-4153-9f4d-3d4cf1954dff";
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = requestUrl(input);
            if (isControlOperationRequest(url, "get-session-diagnostics", { sessionId: hostId })) {
                return incurSuccessResponse({ ...diagnosticsReport, found: false, requestedId: hostId, rootSessionId: null });
            }
            if (isControlOperationRequest(url, "get-chatgpt-conversation-lookup", { conversationId: hostId })) {
                return incurSuccessResponse({ status: "unresolved" });
            }
            if (url === "http://openlit.test/api/autodev/usage/session") {
                const body = JSON.parse(String(init?.body)) as { limit: number };
                return Response.json({ ...sessionUsageResponse, total: 0, spans: [], limit: body.limit });
            }
            throw new Error(`Unexpected request: ${url}`);
        });

        const markup = renderToStaticMarkup(await UsagePage({ searchParams: Promise.resolve({ sessionId: hostId }) }));

        // The page states the session lookup's own answer first: nothing was
        // observed under this id. The ChatGPT mapping is offered as what else
        // the id could name, not asserted to be what it is.
        assert.match(markup, /No observed AutoDev session matches this id\./u);
        assert.match(markup, /A host-native session is observed only where the host/u);
        assert.match(markup, /No retained verified ChatGPT conversation mapping/u);
        assert.match(markup, /Verify conversation identity/u);
    } finally {
        restoreControl();
        restore();
    }
});

test("an explicit ChatGPT URL resolves to the verified native session and preserves custom dates", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        const uuid = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
        const nativeId = "native:chatgpt:0123456789abcdef01234567";
        const requests: string[] = [];
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = requestUrl(input);
            requests.push(url);
            if (isControlOperationRequest(url, "get-chatgpt-conversation-lookup", { conversationId: uuid })) {
                return incurSuccessResponse({ status: "resolved", sessionId: nativeId });
            }
            if (isControlOperationRequest(url, "get-session-diagnostics", { sessionId: nativeId })) {
                return incurSuccessResponse(diagnosticsReport);
            }
            if (url === "http://openlit.test/api/autodev/usage/session") {
                const body = JSON.parse(String(init?.body)) as { limit: number };
                assert.match(String(init?.body), /native:chatgpt:0123456789abcdef01234567/u);
                return Response.json({ ...sessionUsageResponse, limit: body.limit });
            }
            throw new Error(`Unexpected request: ${url}`);
        });
        const markup = renderToStaticMarkup(
            await UsagePage({
                searchParams: Promise.resolve({
                    sessionId: `https://chatgpt.com/c/${uuid}`,
                    range: "CUSTOM",
                    startDate: "2026-11-10",
                    endDate: "2026-11-11"
                })
            })
        );
        assert.equal(requests.filter((url) => isControlOperationRequest(url, "get-chatgpt-conversation-lookup")).length, 1);
        assert.ok(requests.some((url) => url.includes(encodeURIComponent(nativeId))));
        assert.equal(
            requests.some((url) => isControlOperationRequest(url, "get-session-diagnostics", { sessionId: uuid })),
            false
        );
        assert.match(markup, /value="native:chatgpt:0123456789abcdef01234567"/u);
        assert.match(markup, /startDate=2026-11-10&amp;endDate=2026-11-11/u);
    } finally {
        restoreControl();
        restore();
    }
});

test("explicit ChatGPT lookup distinguishes unresolved, conflict and unavailable without reading spans", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        const uuid = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
        for (const [result, expected] of [
            [incurSuccessResponse({ status: "unresolved" }), /No retained verified ChatGPT conversation mapping/u],
            [incurSuccessResponse({ status: "conflict" }), /Conflicting verified enrollment/u],
            [incurSuccessResponse({ status: "resolved", sessionId: "untrusted" }), /lookup is unavailable/u],
            [Response.json({}, { status: 503 }), /lookup is unavailable/u]
        ] as const) {
            const requests: string[] = [];
            t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
                requests.push(requestUrl(input));
                return result;
            });
            const markup = renderToStaticMarkup(
                await UsagePage({
                    searchParams: Promise.resolve({ sessionId: `https://chatgpt.com/c/${uuid}` })
                })
            );
            assert.equal(requests.length, 1);
            assert.ok(isControlOperationRequest(requests[0] ?? "", "get-chatgpt-conversation-lookup"));
            assert.match(markup, expected);
        }
    } finally {
        restoreControl();
        restore();
    }
});

test("native ChatGPT session with delegated ACP child pins renders full diagnostics tabs and native disclaimer", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        const nativeId = "native:chatgpt:0123456789abcdef01234567";
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
            const url = requestUrl(input);
            if (isControlOperationRequest(url, "get-session-diagnostics")) {
                return incurSuccessResponse({
                    ...diagnosticsReport,
                    found: true,
                    requestedId: nativeId,
                    rootSessionId: nativeId,
                    clientSurface: "chatgpt",
                    threads: [],
                    router: [],
                    nativeSession: {
                        startedAt: null,
                        lastObservedAt: "2026-12-07T15:38:47.724Z",
                        endedAt: null,
                        model: null,
                        workspace: "AutoDev"
                    },
                    acpPins: [
                        {
                            sessionId: "child-worker-e5403b0b",
                            parentSessionId: "chatgpt:orchestrator:AutoDev:jB-se0R9fFtLm_NvWrtnPcZx",
                            acpSessionId: "2975879b-f2d8-4704-b86c-b4b4bab0c6d6",
                            role: "worker",
                            provider: "antigravity-gemini",
                            model: "gemini-4-neon-medium",
                            reasoningEffort: null,
                            transport: "acp",
                            cwd: "/workspace/AutoDev",
                            createdAt: "2026-12-07T15:36:44.000Z",
                            updatedAt: "2026-12-07T15:38:00.000Z",
                            closedAt: null
                        }
                    ]
                });
            }
            return Response.json(sessionUsageResponse);
        });
        const markup = renderToStaticMarkup(
            await UsagePage({
                searchParams: Promise.resolve({ sessionId: nativeId, range: "24H" })
            })
        );
        assert.match(markup, /ACP session pins/u);
        assert.match(markup, /child-worker-e5403b0b/u);
        assert.match(markup, /antigravity-gemini/u);
        assert.match(markup, /Native session transcript, host model usage and turn completion are not observed/u);
    } finally {
        restoreControl();
        restore();
    }
});

test("unresolved ChatGPT UUID renders truthful unresolved notice and diagnostics-only verification action", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        const uuid = "6b16ca76-a258-83ea-bf02-179343a1e025";
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
            const url = requestUrl(input);
            if (isControlOperationRequest(url, "get-chatgpt-conversation-lookup")) {
                return incurSuccessResponse({ status: "unresolved" });
            }
            if (isControlOperationRequest(url, "get-session-diagnostics")) {
                return incurSuccessResponse({ ...diagnosticsReport, found: false, threads: [], router: [] });
            }
            return Response.json({ ...sessionUsageResponse, total: 0, spans: [] });
        });
        const markup = renderToStaticMarkup(
            await UsagePage({
                searchParams: Promise.resolve({ sessionId: uuid, range: "24H" })
            })
        );
        assert.match(markup, /No retained verified ChatGPT conversation mapping/u);
        assert.match(markup, /Verify conversation identity/u);
        assert.match(markup, /operations begin-chatgpt-conversation-verification --conversation-id 6b16ca76-a258-83ea-bf02-179343a1e025/u);
    } finally {
        restoreControl();
        restore();
    }
});

test("native ChatGPT session renders direct MCP activity, measured child usage, delegated tasks, linked goals, browser turns, and custom date bounds", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        const nativeId = "native:chatgpt:0123456789abcdef01234567";
        const goalId = "11111111-2222-4333-8444-555555555555";
        const goalUsageQueries: Array<Record<string, unknown>> = [];
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = requestUrl(input);
            if (isControlOperationRequest(url, "get-session-diagnostics")) {
                return incurSuccessResponse({
                    ...diagnosticsReport,
                    found: true,
                    requestedId: nativeId,
                    rootSessionId: nativeId,
                    clientSurface: "chatgpt",
                    threads: [],
                    router: [],
                    nativeSession: {
                        firstObservedAt: "2026-12-07T15:00:00.000Z",
                        startedAt: null,
                        lastObservedAt: "2026-12-07T15:38:47.724Z",
                        endedAt: null,
                        model: null,
                        workspace: "ProjectB",
                        workspaceHistory: ["ProjectA", "ProjectB"],
                        observedTurns: [
                            {
                                turnKey: "inst-1:1:prompt-1",
                                startedAt: "2026-12-07T15:01:00.000Z",
                                endedAt: "2026-12-07T15:01:12.000Z",
                                durationMs: 12_000,
                                interTurnMs: null,
                                outcome: "completed",
                                goalId,
                                continuationDispatchId: null,
                                observedAt: "2026-12-07T15:01:18.000Z"
                            }
                        ]
                    },
                    acpPins: [
                        {
                            sessionId: "child-worker-e5403b0b",
                            parentSessionId: "chatgpt:orchestrator:ProjectA:jB-se0R9fFtLm_NvWrtnPcZx",
                            acpSessionId: "2975879b-f2d8-4704-b86c-b4b4bab0c6d6",
                            role: "worker",
                            provider: "antigravity-gemini",
                            model: "gemini-4-neon-medium",
                            reasoningEffort: null,
                            transport: "acp",
                            cwd: "/workspace/ProjectA",
                            createdAt: "2026-12-07T15:36:44.000Z",
                            updatedAt: "2026-12-07T15:38:00.000Z",
                            closedAt: null
                        }
                    ],
                    delegatedTasks: [
                        {
                            taskId: "task-5bd04a9a-74e",
                            coordinatorSession: "chatgpt:orchestrator:ProjectA:jB-se0R9fFtLm_NvWrtnPcZx",
                            groupId: null,
                            role: "worker",
                            agent: null,
                            status: "completed",
                            workspace: "ProjectA",
                            workerSession: "child-worker-e5403b0b",
                            createdAt: "2026-12-07T15:36:44.000Z",
                            updatedAt: "2026-12-07T15:38:00.000Z",
                            goalId
                        }
                    ],
                    peerRequests: [
                        {
                            requestId: "peer-1",
                            coordinatorSession: "chatgpt:orchestrator:ProjectA:jB-se0R9fFtLm_NvWrtnPcZx",
                            originatorAlias: "orchestrator",
                            targetAlias: "validator",
                            status: "completed",
                            targetTransportSession: null,
                            createdAt: "2026-12-07T15:37:00.000Z",
                            updatedAt: "2026-12-07T15:37:30.000Z",
                            goalId
                        }
                    ],
                    linkedGoalsStatus: "observed",
                    linkedGoals: [
                        {
                            goalId,
                            status: "completed",
                            workspace: "ProjectA",
                            progressPercent: 100,
                            stopCode: null,
                            createdAt: "2026-12-07T15:01:00.000Z",
                            updatedAt: "2026-12-07T15:38:00.000Z",
                            budget: {
                                continuationsDispatched: 1,
                                maxContinuations: 5,
                                activeElapsedMs: 60_000,
                                maxWallTimeMinutes: 120,
                                consecutiveNoProgress: 0,
                                maxNoProgressContinuations: 3
                            },
                            latestAttemptObserved: true,
                            latestAttempt: {
                                status: "acknowledged",
                                mode: "automatic",
                                requestedAt: "2026-12-07T15:37:00.000Z",
                                claimedAt: "2026-12-07T15:37:01.000Z",
                                settledAt: "2026-12-07T15:37:30.000Z",
                                deliveryEvidence: "acknowledgment"
                            },
                            verificationChecks: {
                                total: 2,
                                passed: 2,
                                failed: 0,
                                pending: 0,
                                interrupted: 0,
                                unavailable: 0,
                                unknown: 0,
                                blocked: 0,
                                stale: 0
                            }
                        }
                    ]
                });
            }
            if (url === "http://openlit.test/api/autodev/usage/goal") {
                goalUsageQueries.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
                return Response.json({
                    schema: "autodev-openlit-goal-usage-v1",
                    status: "observed",
                    partial: false,
                    calls: 4,
                    diagnosticCalls: 1,
                    operationCalls: 2,
                    unclassifiedCalls: 1,
                    errors: 0
                });
            }
            const parsedBody = init?.body ? (JSON.parse(String(init.body)) as { sessionId?: string }) : {};
            if (parsedBody.sessionId === "child-worker-e5403b0b") {
                return Response.json({
                    schema: "autodev-openlit-session-usage-v5",
                    toolCalls: { status: "observed", partial: false, rows: [] },
                    skillReads: { status: "observed", partial: false, rows: [] },
                    status: "observed",
                    partial: false,
                    total: 1,
                    limit: 200,
                    offset: 0,
                    hasMore: false,
                    estimatedCostUsd: 0.12,
                    spans: [
                        {
                            ...sessionUsageResponse.spans[0],
                            operationName: "chat",
                            provider: "antigravity-gemini",
                            inputTokens: 12_000,
                            outputTokens: 3400,
                            cacheReadInputTokens: 6000,
                            costUsd: 0.12
                        }
                    ]
                });
            }
            return Response.json({
                schema: "autodev-openlit-session-usage-v5",
                toolCalls: {
                    status: "observed",
                    partial: false,
                    rows: [
                        { server: "commands", tool: "test", calls: 12, errors: 1 },
                        { server: "filesystem", tool: "read_text_file", calls: 30, errors: 0 },
                        { server: "filesystem", tool: "list_directory", calls: 5, errors: 0 }
                    ]
                },
                skillReads: { status: "observed", partial: false, rows: [{ skill: "bug-fix", reads: 2, errors: 0 }] },
                status: "observed",
                partial: false,
                total: 1,
                limit: 50,
                offset: 0,
                hasMore: false,
                estimatedCostUsd: null,
                spans: [
                    {
                        ...sessionUsageResponse.spans[0],
                        spanId: "aaaaaaaaaaaaaaaa",
                        operationName: "execute_tool",
                        toolName: "orchestrator.commands__test",
                        goalId,
                        provider: null,
                        requestedModel: null,
                        inputTokens: null,
                        outputTokens: null,
                        cacheReadInputTokens: null,
                        costUsd: null
                    }
                ]
            });
        });
        const overviewMarkup = renderToStaticMarkup(
            await UsagePage({
                searchParams: Promise.resolve({
                    sessionId: nativeId,
                    range: "CUSTOM",
                    startDate: "2026-12-01",
                    endDate: "2026-12-07"
                })
            })
        );
        // The session's MCP activity is its whole breakdown, not the one
        // loaded span: 47 calls over three tools on two servers.
        //
        // The label and the value are read as text: the markup between them
        // is tags, and a regex over "a label, then some tags, then a value"
        // is the nested-quantifier shape `security/detect-unsafe-regex`
        // refuses.
        const overviewText = overviewMarkup.replaceAll(/<[^>]*>/gu, " ").replaceAll(/\s+/gu, " ");
        assert.match(overviewText, /MCP tool activity/u);
        assert.match(overviewText, /MCP tool calls 47/u);
        assert.match(overviewText, /Distinct tools 3/u);
        assert.match(overviewMarkup, /Across 2 MCP server\(s\)/u);
        assert.match(overviewMarkup, /read_text_file/u);
        assert.match(overviewMarkup, /list_directory/u);
        assert.ok(overviewMarkup.includes('href="/mcps/commands"'));
        assert.ok(overviewMarkup.includes('href="/tools/mcp__commands__test"'));
        assert.match(overviewMarkup, /Skill reads/u);
        assert.ok(overviewMarkup.includes('href="/skills/bug-fix"'));
        assert.match(overviewMarkup, /Delegated child model usage/u);
        assert.match(overviewMarkup, /\$0\.12/u);
        assert.match(overviewMarkup, /Delegated tasks/u);
        assert.match(overviewMarkup, /task-5bd04a9a-74e/u);
        assert.match(overviewMarkup, /Peer requests/u);
        assert.match(overviewMarkup, /Associated goals/u);
        assert.match(overviewMarkup, /MCP calls in session/u);
        assert.match(overviewMarkup, /4 calls/u);
        assert.match(overviewMarkup, /2 operations/u);
        assert.deepEqual(goalUsageQueries[0], {
            goalId,
            sessionId: nativeId,
            range: "CUSTOM",
            customRange: { startDate: "2026-12-01", endDate: "2026-12-07" }
        });
        assert.match(overviewMarkup, /ProjectA → ProjectB/u);
        assert.match(overviewMarkup, /startDate=2026-12-01/u);
        assert.doesNotMatch(overviewMarkup, /Session tokens/u);

        const threadsMarkup = renderToStaticMarkup(
            await UsagePage({
                searchParams: Promise.resolve({
                    sessionId: nativeId,
                    range: "24H",
                    tab: "threads"
                })
            })
        );
        assert.match(threadsMarkup, /Browser-observed native turns/u);
        assert.match(threadsMarkup, /inst-1:1:prompt-1/u);
        assert.deepEqual(goalUsageQueries[1], { goalId, sessionId: nativeId, range: "24H" });
    } finally {
        restoreControl();
        restore();
    }
});

test("an invalid session id is refused before anything is read", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        const requests: string[] = [];
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
            requests.push(requestUrl(input));
            throw new Error("nothing should be read");
        });

        const markup = renderToStaticMarkup(
            await UsagePage({
                searchParams: Promise.resolve({
                    range: "24H",
                    sessionId: "process-fallback"
                })
            })
        );

        assert.deepEqual(requests, []);
        assert.match(markup, /not a valid AutoDev session identity/u);
        assert.match(markup, /data-usage-session-scoped="true"/);
    } finally {
        restoreControl();
        restore();
    }
});

test("UsagePage loads Control API MCP inventory and runtime observations server-side", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        const requests: string[] = [];
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
            const url = requestUrl(input);
            requests.push(url);
            if (url === "http://openlit.test/api/autodev/usage") {
                return Response.json(usageResponse);
            }
            if (url === "http://control.test/control/operations/get-mcp-catalog") {
                return incurSuccessResponse({
                    schema: "autodev-control-mcps-v3",
                    source: ".rulesync/mcp.jsonc",
                    gateway: {
                        label: "com.codex.autodev-mcp-gateway",
                        installed: true,
                        ready: true,
                        port: 3312,
                        readinessUrl: "http://127.0.0.1:3312/readyz",
                        generation: "generation-1",
                        workspace: "/workspace",
                        role: "orchestrator",
                        roles: ["orchestrator"],
                        surfaceUrl: "http://127.0.0.1:3312/chatgpt/mcp",
                        reviewed: { lsp: ["lsp_hover"] },
                        grants: { lsp: ["lsp_hover"] },
                        error: null
                    },
                    revision: "rev-1",
                    readOnly: false,
                    valid: true,
                    issues: [],
                    servers: [
                        {
                            name: "playwright",
                            declared: true,
                            enabled: true,
                            transport: "stdio",
                            targetOverrides: [],
                            roles: ["orchestrator"]
                        },
                        {
                            name: "lsp",
                            declared: true,
                            enabled: true,
                            transport: "stdio",
                            targetOverrides: [],
                            roles: ["worker"]
                        }
                    ]
                });
            }
            if (isControlOperationRequest(url, CONTROL_API_MCP_RUNTIME_OPERATION_NAME)) {
                return incurSuccessResponse({
                    schema: "autodev-control-mcp-runtime-v4",
                    source: "runtime.telemetry",
                    publishedAt: null,
                    inFlight: null,
                    nativeTasks: null,
                    nativeTaskScopes: null,
                    observedServers: 1,
                    health: { ready: 1, error: 0, stale: 0, configured: 0, observed: 0 },
                    servers: [
                        {
                            name: "playwright",
                            health: "ready",
                            lastSeenAt: "2026-11-21T09:00:00.000Z",
                            lastStatus: "ready",
                            initAttempts: null,
                            toolDiscoveryAttempts: null,
                            toolCalls: 4,
                            failures: 0,
                            averageDurationMs: 25,
                            roles: [],
                            tools: []
                        }
                    ]
                });
            }
            throw new Error(`Unexpected UsagePage request: ${url}`);
        });

        const { pending, settled: markup } = await renderSettledUsagePage({ range: "7D" });

        // The inventory renders inside the historical metrics, so the pending
        // page does not read it.
        assert.doesNotMatch(pending, /data-mcp-inventory-status/u);
        assert.ok(requests.includes("http://control.test/control/operations/get-mcp-catalog"));
        assert.ok(requests.some((url) => isControlOperationRequest(url, CONTROL_API_MCP_RUNTIME_OPERATION_NAME)));
        assert.match(markup, /data-mcp-inventory-status="observed"/u);
        assert.match(markup, /playwright/u);
        assert.match(markup, /data-mcp-usage-state="used"/u);
        assert.match(markup, /lsp/u);
        // The durable per-server breakdown did not answer, and the live
        // ledger never saw lsp, so the panel reports no observation rather
        // than claiming the server was never used.
        assert.match(markup, /data-mcp-usage-state="not-observed"/u);
        assert.doesNotMatch(markup, /data-mcp-usage-state="no-calls-observed"/u);
    } finally {
        restoreControl();
        restore();
    }
});

test("UsagePage renders explicit unavailable MCP inventory when Control API returns an error", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    try {
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
            const url = requestUrl(input);
            if (url === "http://openlit.test/api/autodev/usage") {
                return Response.json(usageResponse);
            }
            if (
                url === "http://control.test/control/operations/get-mcp-catalog" ||
                isControlOperationRequest(url, CONTROL_API_MCP_RUNTIME_OPERATION_NAME)
            ) {
                return new Response("unavailable", { status: 503 });
            }
            throw new Error(`Unexpected UsagePage request: ${url}`);
        });

        const { settled: markup } = await renderSettledUsagePage({ range: "7D" });

        assert.match(markup, /data-mcp-inventory-status="unavailable"/u);
        assert.match(markup, /MCP server inventory is unavailable/u);
        assert.doesNotMatch(markup, /No MCP servers are configured or observed/u);
    } finally {
        restoreControl();
        restore();
    }
});

test("UsagePage Active Sessions loads nativeTaskScopes and degrades independently when get-mcp-runtime fails", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    const runtimePayload = {
        schema: "autodev-control-runtime-v3",
        routerInstanceId: "test-router",
        lifecycle: {
            state: "ready",
            draining: false,
            changedAt: "2026-11-29T12:00:00.000Z",
            activeResponseRequests: 1
        },
        concurrency: {
            scope: "test",
            configSource: "config_file",
            configFileSource: "default_codex_home",
            configFileExists: true,
            maxConcurrentThreadsPerSession: 4,
            effectivePerSessionLimit: 4,
            activeSubagentThreads: 1,
            activeSessions: 1
        },
        inFlightRequestCount: 1,
        liveSessions: {
            identifiedSessionCount: 1,
            partial: false,
            unattributedLiveActivityCount: 0,
            identitiesObserved: [
                {
                    sessionId: "sess-live-1122334455",
                    state: "active",
                    provider: "claude",
                    model: "claude-opus-5-5",
                    role: "orchestrator",
                    clientSurface: "codex_desktop",
                    lastActivityAt: Date.parse("2026-11-29T12:00:00.000Z")
                }
            ]
        },
        liveAgents: null
    };

    try {
        const fetchMock = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
            const url = requestUrl(input);
            if (isControlOperationRequest(url, "get-runtime-status")) {
                return incurSuccessResponse(runtimePayload);
            }
            if (isControlOperationRequest(url, CONTROL_API_MCP_RUNTIME_OPERATION_NAME)) {
                return incurSuccessResponse({
                    schema: "autodev-control-mcp-runtime-v4",
                    source: "mcp-gateway",
                    publishedAt: "2026-11-29T12:00:05.000Z",
                    inFlight: { scopes: [], overflowCalls: 0 },
                    nativeTasks: {
                        working: 1,
                        input_required: 0,
                        completed: 0,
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
                                sessionId: "sess-live-1122334455",
                                status: "working",
                                count: 1
                            }
                        ],
                        overflowTasks: 0
                    },
                    observedServers: 0,
                    health: { ready: 0, error: 0, stale: 0, configured: 0, observed: 0 },
                    servers: []
                });
            }
            throw new Error(`Unexpected UsagePage request: ${url}`);
        });

        const observedMarkup = renderToStaticMarkup(
            await UsagePage({
                searchParams: Promise.resolve({ range: "ACTIVE_SESSIONS" })
            })
        );
        assert.match(observedMarkup, /data-session-native-tasks="sess-liv…4455">1 active<\/span>/u);
        assert.match(
            observedMarkup.replaceAll(/<[^>]+>/gu, ""),
            /commands \/ test — 1 working \(last reported\); role: validator; workspace: owner\/repository; session: sess-liv…4455/u
        );

        fetchMock.mock.mockImplementation(async (input: RequestInfo | URL) => {
            const url = requestUrl(input);
            if (isControlOperationRequest(url, "get-runtime-status")) {
                return incurSuccessResponse(runtimePayload);
            }
            if (isControlOperationRequest(url, CONTROL_API_MCP_RUNTIME_OPERATION_NAME)) {
                return new Response("unavailable", { status: 503 });
            }
            throw new Error(`Unexpected UsagePage request: ${url}`);
        });

        const degradedMarkup = renderToStaticMarkup(
            await UsagePage({
                searchParams: Promise.resolve({ range: "ACTIVE_SESSIONS" })
            })
        );
        assert.match(degradedMarkup, /Active Sessions/u);
        assert.match(degradedMarkup, /data-session-native-tasks="sess-liv…4455">Not observed<\/span>/u);
        assert.doesNotMatch(degradedMarkup, /Working \(last reported\)/u);
    } finally {
        restoreControl();
        restore();
    }
});

test("typed and explicit delegated task lookups show the task in the shared session page without fleet reads", async (t) => {
    const restore = withUsageConfig();
    const restoreControl = withControlApiConfig();
    const taskId = "task-fc1d24ba-803";
    const workerSession = "child-explorer-9f2c1ab3";
    const parentSession = "local:orchestrator:01a0ba14-d54c-78f2-9367-3f80e9a8f75f";
    try {
        const requests: string[] = [];
        t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
            const url = requestUrl(input);
            requests.push(url);
            if (isControlOperationRequest(url, "get-delegated-task-lookup")) {
                return incurSuccessResponse({
                    status: "resolved",
                    task: {
                        taskId,
                        agent: "explorer",
                        role: "explorer",
                        status: "completed",
                        coordinatorSession: parentSession,
                        workerSession,
                        workspace: "AutoDev",
                        groupId: null,
                        goalId: null,
                        admittedAt: "2026-12-03T12:00:00.000Z",
                        createdAt: "2026-12-03T12:00:00.000Z",
                        updatedAt: "2026-12-03T12:01:00.000Z",
                        endedAt: "2026-12-03T12:01:00.000Z",
                        durationMs: 60_000,
                        sharedWorker: false,
                        events: [{ seq: 1, at: "2026-12-03T12:00:00.000Z", type: "created", status: "running" }]
                    }
                });
            }
            if (isControlOperationRequest(url, "get-session-diagnostics", { sessionId: workerSession })) {
                return incurSuccessResponse(sessionDiagnosticsReport());
            }
            throw new Error(`Unexpected UsagePage request: ${url}`);
        });
        for (const parameters of [{ taskId }, { sessionId: taskId, lookup: "1" }]) {
            const markup = renderToStaticMarkup(await UsagePage({ searchParams: Promise.resolve(parameters) }));
            const header = markup.slice(markup.indexOf("<header"), markup.indexOf("</header>"));
            assert.match(header, /aria-label="Breadcrumb"/u);
            assert.match(header, /href="\/usage"/u);
            assert.ok(header.includes(taskId));
            // The task page is the session page: it carries the task's own
            // record, its parent session, and the shared diagnostics tabs.
            assert.match(markup, /data-task-scope="true"/u);
            assert.match(markup, /completed/u);
            assert.match(markup, new RegExp(String.raw`href="/usage\?[^"]*sessionId=${encodeURIComponent(parentSession)}`, "u"));
            assert.match(markup, /Threads &amp; Turns/u);
        }
        // No fleet read: the task page reads the task, the task's own session
        // and that session's spans, and nothing else.
        const taskLookups = requests.filter((url) => isControlOperationRequest(url, "get-delegated-task-lookup"));
        const sessionReads = requests.filter((url) => isControlOperationRequest(url, "get-session-diagnostics"));
        assert.equal(taskLookups.length, 2);
        assert.deepEqual(
            sessionReads.map((url) => new URL(url).searchParams.get("sessionId")),
            [workerSession, workerSession]
        );
        assert.equal(requests.filter((url) => isControlOperationRequest(url, "get-runtime-status") || url.includes("/usage/metrics")).length, 0);
    } finally {
        restoreControl();
        restore();
    }
});
