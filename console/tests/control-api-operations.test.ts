import assert from "node:assert/strict";
import test from "node:test";

import {
    CHANGE_ATTRIBUTION_PAGE_DEFAULT,
    SESSION_EVENTS_PAGE_DEFAULT,
    SESSION_ITEMS_PAGE_DEFAULT
} from "@simulatorlife/autodev-core";

import { DIAGNOSTICS_SESSION_ID, fleetScanResponse, hookDenialsResponse, sessionDiagnosticsReport } from "../e2e/session-diagnostics-fixture.ts";
import { fetchFleetSessionScan, fetchHookDenials, fetchSessionDiagnostics } from "../src/lib/server/control-api.ts";

const CONFIG = {
    baseUrl: "http://127.0.0.1:4101",
    serviceToken: "control-api-operations-test-token"
};

type CapturedRequest = {
    readonly request: Request;
};

function stubbedFetch(body: unknown, status = 200): { readonly fetchImpl: typeof fetch; readonly requests: CapturedRequest[] } {
    const requests: CapturedRequest[] = [];
    return {
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init);
            requests.push({ request });
            return Response.json(body, { status });
        }) as typeof fetch,
        requests
    };
}

function incurSuccess(data: unknown): Record<string, unknown> {
    return { ok: true, data, meta: { operation: "test" } };
}

test("diagnostics reads use the generated Incur paths, schemas, authentication and defaults", async () => {
    const scanFetch = stubbedFetch(incurSuccess(fleetScanResponse()));
    const scan = await fetchFleetSessionScan(3, CONFIG, { fetchImpl: scanFetch.fetchImpl });
    assert.equal(scan.kind, "ok");
    assert.equal(scanFetch.requests.length, 1);
    const scanRequest = scanFetch.requests[0]!.request;
    const scanUrl = new URL(scanRequest.url);
    assert.equal(scanUrl.pathname, "/control/operations/get-recent-session-scan");
    assert.equal(scanUrl.searchParams.get("limit"), "3");

    const hookFetch = stubbedFetch(incurSuccess(hookDenialsResponse()));
    const hooks = await fetchHookDenials(4, CONFIG, { fetchImpl: hookFetch.fetchImpl });
    assert.equal(hooks.kind, "ok");
    const hookRequest = hookFetch.requests[0]!.request;
    const hookUrl = new URL(hookRequest.url);
    assert.equal(hookUrl.pathname, "/control/operations/list-hook-denials");
    assert.equal(hookUrl.searchParams.get("sinceDays"), "4");

    const diagnosticsFetch = stubbedFetch(incurSuccess(sessionDiagnosticsReport()));
    const diagnostics = await fetchSessionDiagnostics(
        DIAGNOSTICS_SESSION_ID,
        { includeEfficiency: true, includeEvents: true, taskScope: "task-123" },
        CONFIG,
        { fetchImpl: diagnosticsFetch.fetchImpl }
    );
    assert.equal(diagnostics.kind, "ok");
    const diagnosticsRequest = diagnosticsFetch.requests[0]!.request;
    const diagnosticsUrl = new URL(diagnosticsRequest.url);
    assert.equal(diagnosticsUrl.pathname, "/control/operations/get-session-diagnostics");
    assert.equal(diagnosticsUrl.searchParams.get("sessionId"), DIAGNOSTICS_SESSION_ID);
    assert.equal(diagnosticsUrl.searchParams.get("includeEfficiency"), "true");
    assert.equal(diagnosticsUrl.searchParams.get("includeFailures"), "false");
    assert.equal(diagnosticsUrl.searchParams.get("allFailures"), "false");
    assert.equal(diagnosticsUrl.searchParams.get("includeItems"), "false");
    assert.equal(diagnosticsUrl.searchParams.get("itemsLimit"), String(SESSION_ITEMS_PAGE_DEFAULT));
    assert.equal(diagnosticsUrl.searchParams.get("itemsOffset"), "0");
    assert.equal(diagnosticsUrl.searchParams.get("includeEvents"), "true");
    assert.equal(diagnosticsUrl.searchParams.get("eventsLimit"), String(SESSION_EVENTS_PAGE_DEFAULT));
    assert.equal(diagnosticsUrl.searchParams.get("eventsOffset"), "0");
    assert.equal(diagnosticsUrl.searchParams.get("changesLimit"), String(CHANGE_ATTRIBUTION_PAGE_DEFAULT));
    assert.equal(diagnosticsUrl.searchParams.get("changesOffset"), "0");
    assert.equal(diagnosticsUrl.searchParams.get("taskScope"), "task-123");
    assert.equal(diagnosticsUrl.searchParams.get("offline"), "false");

    for (const { request } of [...scanFetch.requests, ...hookFetch.requests, ...diagnosticsFetch.requests]) {
        assert.equal(request.method, "GET");
        assert.equal(request.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
        assert.equal(request.headers.get("x-autodev-actor"), "autodev-local");
        assert.equal(request.headers.get("accept"), "application/json");
        assert.equal(request.cache, "no-store");
    }
});

test("Incur operation errors retain Control API error classification and are not retried", async () => {
    const failed = stubbedFetch(
        { ok: false, error: { code: "autodev_control_api_forbidden", message: "An operator role is required." } },
        403
    );
    const result = await fetchHookDenials(7, CONFIG, { fetchImpl: failed.fetchImpl, maxRetries: 3 });
    assert.deepEqual(result, {
        kind: "unauthorized",
        status: 403,
        code: "autodev_control_api_forbidden",
        message: "An operator role is required."
    });
    assert.equal(failed.requests.length, 1);
});

test("Incur operation requests follow caller cancellation through the shared deadline policy", async () => {
    const caller = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
        markStarted = resolve;
    });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        upstreamSignal = request.signal;
        markStarted();
        return new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
        });
    }) as typeof fetch;

    const pending = fetchFleetSessionScan(3, CONFIG, {
        fetchImpl,
        signal: caller.signal,
        timeoutMs: 60_000,
        maxRetries: 0
    });
    await started;
    caller.abort();
    const result = await pending;

    assert.equal(upstreamSignal?.aborted, true);
    assert.equal(result.kind, "unreachable");
    assert.ok(result.kind === "unreachable" && result.timedOut !== true, "caller cancellation is not classified as the Console deadline");
});
