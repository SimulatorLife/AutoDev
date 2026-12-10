/**
Deterministic, explicitly synthetic Usage telemetry fixture for browser
acceptance tests.

It serves the fixed read-only `autodev-openlit-usage-v6` contract that
Data and the Console already speak, so the Console can render a Usage
surface without a live OpenLIT deployment. Only the widgets the acceptance
assertions depend on are observed; the rest answer as unobserved rather
than as zero, because a synthetic fixture that invented zeros would make
the surface look measured when nothing measured it.

Four scopes answer with a failure instead of a snapshot, one for each way
the Usage contract says a read can fail, so the page's failure paths can
be reached at all rather than only described.
*/
import { createServer, type ServerResponse } from "node:http";

const PORT = Number(process.env.AUTODEV_OPENLIT_USAGE_FIXTURE_PORT ?? 4312);
const WORKSPACE_ID = "fixture/game";
const LOGICAL_REQUESTS = 12;
/**
The provider hops the fixture reports: three requests changed provider.
*/
const PROVIDER_HOPS = 3;

/**
The scopes that answer with a failure instead of a snapshot.

The Usage contract distinguishes four ways a read can fail, and the Console
has to say which one happened: the transport failed, the response did not
validate, the service rejected the credential, or the service answered with
an HTTP error. A fixture that only ever answers correctly can only prove
that the Console renders a snapshot; it cannot prove that the Console keeps
metric cards off the page when the read failed, or that it names the
failure rather than reporting an empty interval.

The scopes are chosen by the selection the Console sends, because that is
the only handle the Console's read has on the source: the request body
carries the scope it was asked for. Each one therefore reaches a different
failure path in the same request.
*/
const INVALID_RESPONSE_SCOPE = "7D";
const HTTP_ERROR_SCOPE = "3M";
const UNREACHABLE_SCOPE = "1M";
const UNAUTHORIZED_SCOPE = "CUSTOM";

const fixtureState: { mode: "normal" | "http_503" } = { mode: "normal" };

/**
The workspace filter whose reads the fixture holds until it is told to answer.

A cold Usage read costs the telemetry store's whole fan-out, and the page
must commit without waiting for it. A read the fixture holds is that read:
the page has to render without it, and fill in when it answers. The hold is
keyed to one filter value rather than being a mode, so the acceptance specs
that run beside it keep reading normally.
*/
export const HELD_USAGE_WORKSPACE = "fixture/held-read";
const heldReads: ServerResponse[] = [];

/**
The span id the telemetry source never retained.

The Control fixture's evaluation rows point at it, so the trace lookup has
a span whose absence is the source's own answer rather than a broken read.
*/
const UNOBSERVED_SPAN_ID = "ffffffffffffffff";

/**
The widget set the v6 contract requires, in the contract's own order.
*/
const USAGE_WIDGET_IDS = [
    "logical-requests",
    "requests-by-agent",
    "requests-by-model",
    "requests-by-workspace",
    "input-tokens",
    "output-tokens",
    "cache-rate",
    "p95-latency",
    "p95-provider-queue",
    "p95-provider-site",
    "attempts-by-provider",
    "attempts-by-model",
    "mcp-calls",
    "mcp-duration",
    "mcp-errors",
    "mcp-by-tool",
    "mcp-by-server",
    "attempt-errors-by-provider",
    "context-compactions",
    "context-compactions-over-time",
    "context-compactions-by-workspace",
    "context-compactions-by-model",
    "context-compactions-by-agent",
    "context-compactions-by-provider",
    "git-commits",
    "git-files-changed",
    "git-files-added",
    "git-files-deleted",
    "git-lines-added",
    "git-lines-removed",
    "git-partial-commits",
    "git-commits-by-workspace",
    "git-commits-by-provider",
    "git-commits-by-agent",
    "provider-hops",
    "provider-hops-over-time",
    "provider-hops-by-route",
    "provider-hops-by-provider",
    "provider-hops-by-role",
    "provider-hops-by-workspace",
    "provider-hops-by-reason",
    "agent-launches-root-stages",
    "agent-launches-child-stages",
    "agent-launches-root-rejections",
    "agent-launches-child-rejections",
    "agent-launches-failed-before-start-by-provider",
    "agent-launches-by-role",
    "skill-events-by-event",
    "estimated-cost"
] as const;

interface UsageWidget {
    readonly key: string;
    readonly querySucceeded: boolean;
    readonly observed: boolean;
    readonly partial: boolean;
    readonly rows: readonly unknown[];
    readonly valuePath?: string;
    readonly xAxis?: string;
    readonly yAxis?: string;
    readonly groupAxes?: readonly string[];
}

function unobserved(key: string): UsageWidget {
    return {
        key,
        querySucceeded: false,
        observed: false,
        partial: false,
        rows: []
    };
}

/**
The observed widgets the acceptance assertions read.

`logical-requests` and `requests-by-workspace` agree on the same total, so
the breakdown is internally consistent with the count it sits beside.
*/
function observedWidgets(): readonly UsageWidget[] {
    return [
        {
            // The durable MCP read answered for the range and saw no calls, so a
            // server the live ledger has not served either reads "No calls
            // observed" rather than unobserved.
            key: "mcp-by-server",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [],
            yAxis: "calls",
            groupAxes: ["server", "role"]
        },
        {
            key: "logical-requests",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [{ requests: String(LOGICAL_REQUESTS) }],
            valuePath: "0.requests"
        },
        {
            key: "requests-by-workspace",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [{ g0: WORKSPACE_ID, requests: String(LOGICAL_REQUESTS) }],
            xAxis: "g0",
            yAxis: "requests"
        },
        {
            // The breakdown of the same total, by agent role. The roles sum to the
            // count the card beside the chart reports, so the chart and the card
            // cannot disagree about how many requests were made -- which is the
            // claim a reader makes when they read one and then the other.
            key: "requests-by-agent",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [
                { role: "orchestrator", count: 7 },
                { role: "worker", count: 5 }
            ],
            xAxis: "role",
            yAxis: "count"
        },
        {
            key: "requests-by-model",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [
                { model: "autodev/orchestrator", count: 7 },
                { model: "autodev/worker", count: 5 }
            ],
            xAxis: "model",
            yAxis: "count"
        },
        {
            key: "attempts-by-model",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [
                { model: "claude-sonnet-4-5", count: 9 },
                { model: "gemini-2.5-pro", count: 6 }
            ],
            xAxis: "model",
            yAxis: "count"
        },
        {
            // The hop count and its breakdowns describe the same three hops: two
            // fallbacks away from Claude and one reselection, in one workspace,
            // across two roles.
            key: "provider-hops",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [{ hops: String(PROVIDER_HOPS) }],
            valuePath: "0.hops"
        },
        {
            key: "provider-hops-over-time",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [
                { label: "2026-11-09 09:00", count: 2 },
                { label: "2026-11-09 10:00", count: 1 }
            ],
            xAxis: "label",
            yAxis: "count"
        },
        {
            key: "provider-hops-by-route",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [
                { g0: "claude → minimax", hops: 2 },
                { g0: "claude → antigravity-gemini", hops: 1 }
            ],
            xAxis: "g0",
            yAxis: "hops"
        },
        {
            key: "provider-hops-by-provider",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [
                { g0: "minimax", hops: 2 },
                { g0: "antigravity-gemini", hops: 1 }
            ],
            xAxis: "g0",
            yAxis: "hops"
        },
        {
            key: "provider-hops-by-role",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [
                { g0: "worker", hops: 2 },
                { g0: "orchestrator", hops: 1 }
            ],
            xAxis: "g0",
            yAxis: "hops"
        },
        {
            key: "provider-hops-by-workspace",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [{ g0: WORKSPACE_ID, hops: PROVIDER_HOPS }],
            xAxis: "g0",
            yAxis: "hops"
        },
        {
            key: "provider-hops-by-reason",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [
                { g0: "fallback", hops: 2 },
                { g0: "reselection", hops: 1 }
            ],
            xAxis: "g0",
            yAxis: "hops"
        },
        {
            key: "agent-launches-root-stages",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [
                { name: "attempted", count: 6 },
                { name: "admitted", count: 5 },
                { name: "rejected", count: 1 },
                { name: "started", count: 4 },
                { name: "failed_before_start", count: 1 },
                { name: "succeeded", count: 4 },
                { name: "failed", count: 0 },
                { name: "cancelled", count: 0 }
            ],
            xAxis: "name",
            yAxis: "count"
        },
        {
            key: "agent-launches-child-stages",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [
                { name: "attempted", count: 4 },
                { name: "admitted", count: 2 },
                { name: "rejected", count: 2 },
                { name: "started", count: 2 },
                { name: "failed_before_start", count: 0 },
                { name: "succeeded", count: 1 },
                { name: "failed", count: 0 },
                { name: "cancelled", count: 1 }
            ],
            xAxis: "name",
            yAxis: "count"
        },
        {
            key: "agent-launches-root-rejections",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [{ name: "dispatch_refused", count: 1 }],
            xAxis: "name",
            yAxis: "count"
        },
        {
            key: "agent-launches-child-rejections",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [{ name: "concurrency_limit", count: 2 }],
            xAxis: "name",
            yAxis: "count"
        },
        {
            key: "agent-launches-failed-before-start-by-provider",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [{ name: "codex", count: 1 }],
            xAxis: "name",
            yAxis: "count"
        },
        {
            key: "agent-launches-by-role",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [
                { name: "orchestrator", count: 6 },
                { name: "worker", count: 4 }
            ],
            xAxis: "name",
            yAxis: "count"
        },
        {
            key: "context-compactions",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [{ compactions: "3" }],
            valuePath: "0.compactions"
        },
        {
            key: "context-compactions-over-time",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [
                { label: "2026-11-09 09:00", count: 2 },
                { label: "2026-11-09 10:00", count: 1 }
            ],
            xAxis: "label",
            yAxis: "count"
        },
        {
            key: "context-compactions-by-workspace",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [{ g0: WORKSPACE_ID, compactions: 3 }],
            xAxis: "g0",
            yAxis: "compactions"
        },
        {
            key: "context-compactions-by-model",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [{ g0: "autodev/orchestrator", compactions: 3 }],
            xAxis: "g0",
            yAxis: "compactions"
        },
        {
            key: "context-compactions-by-agent",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [{ g0: "orchestrator", compactions: 3 }],
            xAxis: "g0",
            yAxis: "compactions"
        },
        {
            key: "context-compactions-by-provider",
            querySucceeded: true,
            observed: true,
            partial: false,
            rows: [
                { g0: "claude", compactions: 2 },
                { g0: "codex", compactions: 1 }
            ],
            xAxis: "g0",
            yAxis: "compactions"
        }
    ];
}

function usageResponse(): unknown {
    const observed = new Map(observedWidgets().map((widget) => [widget.key, widget]));
    return {
        schema: "autodev-openlit-usage-v6",
        widgets: USAGE_WIDGET_IDS.map((key) => observed.get(key) ?? unobserved(key)),
        filterOptions: {
            workspace: { supported: true, values: [WORKSPACE_ID] },
            provider: { supported: false, values: [] },
            model: { supported: false, values: [] },
            agent: { supported: false, values: [] },
            skill: { supported: false, values: [] }
        },
        traceList: { kind: "unavailable" }
    };
}

/**
The scope the Console asked for.

The request body carries the whole selection, and the scope is the part of
it that says which failure this read should meet.
*/
function requestedSelection(body: string): { readonly range?: unknown; readonly values?: { readonly workspace?: unknown } } | null {
    try {
        const parsed: unknown = JSON.parse(body);
        if (parsed === null || typeof parsed !== "object") return null;
        const selection = (parsed as { readonly selection?: unknown }).selection;
        return selection === null || typeof selection !== "object" ? null : selection;
    } catch {
        return null;
    }
}

function requestedScope(body: string): string | null {
    const range = requestedSelection(body)?.range;
    return typeof range === "string" ? range : null;
}

function isHeldRead(body: string): boolean {
    const workspace = requestedSelection(body)?.values?.workspace;
    return Array.isArray(workspace) && workspace.includes(HELD_USAGE_WORKSPACE);
}

/**
The answer for one scope.

The three failure scopes each break the read in a different way, because
the three are different facts about the source: a body the contract cannot
validate, an HTTP status the source chose, and a connection that died
before the source answered at all.
*/
function respond(scope: string | null, response: ServerResponse): void {
    if (scope === INVALID_RESPONSE_SCOPE) {
        // A body that is not the Usage contract. The schema is right and the
        // payload is not, so the source answered and the answer is unusable.
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ schema: "autodev-openlit-usage-v6", widgets: "none" }));
        return;
    }
    if (scope === HTTP_ERROR_SCOPE || fixtureState.mode === "http_503") {
        response.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "the usage source is unavailable" }));
        return;
    }
    if (scope === UNAUTHORIZED_SCOPE) {
        // The source answered and refused the server credential. The Console
        // never sends that credential to the browser, so this is a fact about the
        // server-to-server read and nothing the operator can fix in the page.
        response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "the usage credential was refused" }));
        return;
    }
    if (scope === UNREACHABLE_SCOPE) {
        // The connection dies before the source answers, so the Console never
        // learns a status: the read failed in transport, not in the payload.
        response.socket?.destroy();
        return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(usageResponse()));
}

/**
The trace detail for one span.

The trace reader asks for one span and gets the spans around it, so the
panel has a tree to draw: the selected span, the work it asked for, and the
call that work made. The span that was never retained answers with the
not-found code the reader looks for, which is what tells the Console that
the span is absent rather than that the source is broken.
*/
function respondTrace(spanId: string, response: ServerResponse): void {
    if (spanId === UNOBSERVED_SPAN_ID) {
        response.writeHead(404, { "content-type": "application/json" }).end(
            JSON.stringify({
                error: { code: "autodev_usage_trace_not_found", message: "no span" }
            })
        );
        return;
    }
    const suffix = spanId.slice(-8).padStart(8, "1");
    const rootSpanId = `b2b2b2b2${suffix}`;
    const childSpanId = `c3c3c3c3${suffix}`;
    response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
            schema: "autodev-openlit-trace-detail-v1",
            traceId: `d4d4d4d4d4d4d4d4${suffix}d4d4d4d4`,
            selectedSpanId: spanId,
            partial: false,
            spans: [
                {
                    spanId: rootSpanId,
                    parentSpanId: null,
                    spanName: "codex.turn",
                    serviceName: "autodev-codex",
                    timestamp: "2026-02-11T09:29:58.000Z",
                    durationNs: 4_820_000_000,
                    statusCode: "OK"
                },
                {
                    spanId,
                    parentSpanId: rootSpanId,
                    spanName: "agent.orchestrator",
                    serviceName: "autodev-codex",
                    timestamp: "2026-02-11T09:29:58.400Z",
                    durationNs: 3_940_000_000,
                    statusCode: "OK"
                },
                {
                    spanId: childSpanId,
                    parentSpanId: spanId,
                    spanName: "mcp.lsp.goto_definition",
                    serviceName: "autodev-codex",
                    timestamp: "2026-02-11T09:29:59.100Z",
                    durationNs: 940_000_000,
                    statusCode: "ERROR"
                }
            ]
        })
    );
}

/**
The spans one session holds.

The session's span page is paginated, and the point of the pagination is
that a long session is longer than one page: the fixture holds more spans
than a single page holds, so the Console's pager has something to page.
*/
const SESSION_SPAN_COUNT = 250;
const DIAGNOSTICS_SESSION_ID = "01a0ba14-d54c-78f2-9367-3f80e9a8f75f";

/**
One span of the fixture session, with a stable id and timestamp.
*/
function sessionSpan(index: number): Record<string, unknown> {
    const suffix = (index + 1).toString(16).padStart(16, "0");
    return {
        spanId: suffix,
        traceId: `${suffix}${suffix}`,
        parentSpanId: null,
        operationName: index % 2 === 0 ? "chat" : "autodev.routed_request",
        timestamp: new Date(Date.parse("2026-11-10T12:00:00.000Z") + index * 1000).toISOString(),
        durationNs: 1_000_000,
        statusCode: "OK",
        provider: index % 2 === 0 ? "claude" : null,
        conversationId: DIAGNOSTICS_SESSION_ID,
        requestedModel: index % 2 === 0 ? "autodev/worker" : "autodev/orchestrator",
        role: index % 2 === 0 ? "worker" : "orchestrator",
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
    };
}

/**
The session's span page.

The page is a window onto the session's whole span list: it carries the
exact total, whether another page follows, and the session's whole cost
estimate rather than this page's.
*/
function respondSessionUsage(body: string, response: ServerResponse): void {
    let request: { limit?: unknown; offset?: unknown; sortDirection?: unknown; sessionId?: unknown };
    try {
        request = JSON.parse(body) as typeof request;
    } catch {
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "invalid_request" } }));
        return;
    }
    const limit = Number(request.limit ?? 50);
    const offset = Number(request.offset ?? 0);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) {
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "invalid_page" } }));
        return;
    }
    // A session's spans belong to that session: an id the fixture never
    // recorded has no spans, so the Console can tell "no usage" from
    // "this session's usage".
    const spanCount = request.sessionId === DIAGNOSTICS_SESSION_ID ? SESSION_SPAN_COUNT : 0;
    const ordered = Array.from({ length: spanCount }, (_, index) => sessionSpan(index));
    if (request.sortDirection !== "asc") ordered.reverse();
    const page = ordered.slice(offset, offset + limit);
    response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
            schema: "autodev-openlit-session-usage-v5",
            toolCalls: { status: "observed", partial: false, rows: [] },
            skillReads: { status: "observed", partial: false, rows: [] },
            status: "observed",
            partial: false,
            total: spanCount,
            limit,
            offset,
            hasMore: offset + page.length < spanCount,
            estimatedCostUsd: spanCount > 0 ? 0.25 : null,
            spans: page
        })
    );
}

const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/health") {
        response.writeHead(200).end("ok");
        return;
    }
    if (url.pathname === "/fixture/usage/state") {
        if (request.method !== "POST") {
            response.writeHead(405).end();
            return;
        }
        fixtureState.mode = url.searchParams.get("mode") === "http_503" ? "http_503" : "normal";
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ mode: fixtureState.mode }));
        return;
    }
    if (url.pathname === "/fixture/usage/release") {
        if (request.method !== "POST") {
            response.writeHead(405).end();
            return;
        }
        const released = heldReads.splice(0);
        for (const held of released) respond(null, held);
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ released: released.length }));
        return;
    }
    // The exact-session page is its own route: the Console posts the session id
    // and the page it wants, and the source answers with that page.
    if (url.pathname === "/api/autodev/usage/session") {
        if (request.method !== "POST") {
            response.writeHead(405).end();
            return;
        }
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
        });
        request.on("end", () => {
            respondSessionUsage(Buffer.concat(chunks).toString("utf8"), response);
        });
        return;
    }
    // The trace detail is a GET addressed by the span it is about, and it
    // answers before the Usage contract's POST guard: the two are different
    // routes, and a read that arrived on the wrong one would be answered with
    // the wrong contract.
    if (url.pathname.startsWith("/api/autodev/usage/span/")) {
        if (request.method !== "GET") {
            response.writeHead(405).end();
            return;
        }
        respondTrace(decodeURIComponent(url.pathname.slice("/api/autodev/usage/span/".length)), response);
        return;
    }
    // The Usage contract is a POST: the Console sends its selection in the
    // body, and the source answers with the widgets for that selection.
    if (request.method !== "POST") {
        response.writeHead(405).end();
        return;
    }
    if (url.pathname !== "/api/autodev/usage") {
        response.writeHead(404).end();
        return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
    });
    request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (isHeldRead(body)) {
            heldReads.push(response);
            return;
        }
        respond(requestedScope(body), response);
    });
});
server.listen(PORT, "127.0.0.1");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => server.close(() => process.exit(0)));
}
