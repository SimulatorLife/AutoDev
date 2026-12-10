import assert from "node:assert/strict";
import test from "node:test";

import type { SessionDiagnosticsReport } from "@simulatorlife/autodev-core";

import { readAutoDevelopmentDiagnostics } from "../src/mcp/autodev-diagnostics.ts";
import type { AutoDevelopmentDiagnosticsQuery } from "../src/operations/autodev.ts";
import { compareSessionInvestigations } from "../src/mcp/autodev-investigation-compare.ts";

const CONTROL_API_BASE_URL = "http://127.0.0.1:4101";

function fakeFetch(responseBody: unknown) {
    const calls: Array<{ readonly url: URL; readonly headers: Headers }> = [];
    const fetcher: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        calls.push({ url, headers: new Headers(init?.headers) });
        return Response.json(responseBody);
    };
    return { calls, fetcher };
}

test("AutoDev diagnostics reads use the authenticated loopback Control API and its shared report schema", async () => {
    const responseBody = {
        schema: "autodev-session-recent-v1",
        limit: 4,
        sessions: []
    };
    const { calls, fetcher } = fakeFetch(responseBody);
    const result = await readAutoDevelopmentDiagnostics(
        { kind: "recent", limit: 4 },
        {
            environment: {
                AUTODEV_CONTROL_API_TOKEN: "unit-test-token",
                AUTODEV_CONTROL_API_BASE_URL: CONTROL_API_BASE_URL
            },
            fetcher
        }
    );

    assert.deepEqual(result, responseBody);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url.pathname, "/control/diagnostics/sessions/recent");
    assert.equal(calls[0]?.url.searchParams.get("limit"), "4");
    assert.equal(calls[0]?.url.searchParams.get("format"), "json");
    assert.equal(calls[0]?.headers.get("authorization"), "Bearer unit-test-token");
    assert.equal(calls[0]?.headers.get("x-autodev-actor"), "autodev-local");
});

test("AutoDev diagnostics encodes session ids and preserves report options", async () => {
    const { calls, fetcher } = fakeFetch({ wrong: "contract" });
    await assert.rejects(
        readAutoDevelopmentDiagnostics(
            {
                kind: "session",
                sessionId: "session/id",
                includeEfficiency: true,
                includeFailures: false,
                allFailures: true,
                includeItems: true,
                includeEvents: false
            },
            {
                environment: {
                    AUTODEV_CONTROL_API_TOKEN: "unit-test-token",
                    AUTODEV_CONTROL_API_BASE_URL: CONTROL_API_BASE_URL
                },
                fetcher
            }
        ),
        /invalid session report/u
    );

    assert.equal(calls[0]?.url.pathname, "/control/diagnostics/sessions/session%2Fid");
    assert.equal(calls[0]?.url.searchParams.get("includeEfficiency"), "1");
    assert.equal(calls[0]?.url.searchParams.get("includeFailures"), "1");
    assert.equal(calls[0]?.url.searchParams.get("allFailures"), "1");
    assert.equal(calls[0]?.url.searchParams.get("includeItems"), "1");
    assert.equal(calls[0]?.url.searchParams.get("includeEvents"), "0");
});

test("AutoDev diagnostics refuses missing credentials and non-loopback API URLs before fetching", async () => {
    let fetchCalls = 0;
    const fetcher: typeof fetch = async () => {
        fetchCalls += 1;
        return new Response("{}");
    };

    await assert.rejects(readAutoDevelopmentDiagnostics({ kind: "recent", limit: 1 }, { environment: {}, fetcher }), /credentials are unavailable/u);
    await assert.rejects(
        readAutoDevelopmentDiagnostics(
            { kind: "recent", limit: 1 },
            {
                environment: {
                    AUTODEV_CONTROL_API_TOKEN: "unit-test-token",
                    AUTODEV_CONTROL_API_BASE_URL: "https://example.com"
                },
                fetcher
            }
        ),
        /loopback Control API URL/u
    );
    assert.equal(fetchCalls, 0);
});

test("AutoDev diagnostics validates hook-denial response contracts", async () => {
    const { fetcher } = fakeFetch({ schema: "invalid-hook-report" });
    await assert.rejects(
        readAutoDevelopmentDiagnostics(
            { kind: "hooks", sinceDays: 7 },
            {
                environment: {
                    AUTODEV_CONTROL_API_TOKEN: "unit-test-token",
                    AUTODEV_CONTROL_API_BASE_URL: CONTROL_API_BASE_URL
                },
                fetcher
            }
        ),
        /invalid hook-denial report/u
    );
});

test("investigation comparisons preserve missingness and report descriptive deltas", () => {
    const before = {
        threads: [
            {
                investigation: {
                    observed: true,
                    toolCalls: 8,
                    tokens: 100,
                    filesRead: 3,
                    repeatedReads: 1,
                    searches: 4,
                    repeatedSearches: 1,
                    context: { ccc: 2, cgc: 1, lsp: 0 }
                }
            },
            { investigation: { observed: false } }
        ]
    } as unknown as SessionDiagnosticsReport;
    const after = {
        threads: [
            {
                investigation: {
                    observed: true,
                    toolCalls: 5,
                    tokens: 80,
                    filesRead: 3,
                    repeatedReads: 0,
                    searches: 2,
                    repeatedSearches: 0,
                    context: { ccc: 1, cgc: 1, lsp: 0 }
                }
            }
        ]
    } as unknown as SessionDiagnosticsReport;

    const result = compareSessionInvestigations(before, after);
    assert.equal(result.before.threads, 2);
    assert.equal(result.before.unavailableThreads, 1);
    assert.equal(result.before.metrics.toolCalls.missing, 1);
    assert.equal(result.deltas.toolCalls.total, -3);
    assert.equal(result.deltas.tokens.mean, -20);
    assert.equal(result.deltas.lsp.total, 0);
    assert.match(result.note, /do not establish causation/u);
});

test("diagnostic MCP inputs preserve exact report operations", () => {
    const queries: AutoDevelopmentDiagnosticsQuery[] = [
        { kind: "recent", limit: 10 },
        { kind: "scan", limit: 10 },
        { kind: "hooks", sinceDays: 7 },
        { kind: "session", sessionId: "session-1", includeFailures: true }
    ];
    assert.deepEqual(
        queries.map((query) => query.kind),
        ["recent", "scan", "hooks", "session"]
    );
});
