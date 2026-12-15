import assert from "node:assert/strict";
import test from "node:test";

import { LOCAL_CONTROL_API_ACTOR, USAGE_API_SCHEMA } from "@simulatorlife/autodev-core";
import { NextRequest } from "next/server.js";

import { GET as getUsageApi } from "../app/api/usage/route.ts";
import { fetchUsageOperation, type ControlApiConfig } from "../src/lib/server/control-api.ts";
import type { UsageOperationResponse } from "../src/features/usage/usage-contract.ts";

const CONTROL_CONFIG: ControlApiConfig = {
    baseUrl: "http://control.test",
    serviceToken: "usage-operation-test-token"
};

const workspaceUsageResponse: UsageOperationResponse = {
    schema: USAGE_API_SCHEMA,
    scope: "workspace-requests",
    source: { kind: "unavailable" }
};

function incurSuccess(data: unknown): Record<string, unknown> {
    return { ok: true, data };
}

function captureFetch(body: unknown, status = 200): {
    readonly fetchImpl: typeof fetch;
    readonly requests: Request[];
} {
    const requests: Request[] = [];
    return {
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
            requests.push(new Request(input, init));
            return Response.json(body, { status });
        }) as typeof fetch,
        requests
    };
}

const CONTROL_ENVIRONMENT_KEYS = [
    "AUTODEV_CONTROL_API_TOKEN",
    "AUTODEV_CONTROL_API_BASE_URL",
    "AUTODEV_OPENLIT_SECRET_FILE",
    "CODEX_HOME"
] as const;

function withControlEnvironment(configured: boolean): () => void {
    const previous = new Map(CONTROL_ENVIRONMENT_KEYS.map((key) => [key, process.env[key]]));
    if (configured) {
        process.env.AUTODEV_CONTROL_API_TOKEN = CONTROL_CONFIG.serviceToken;
        process.env.AUTODEV_CONTROL_API_BASE_URL = CONTROL_CONFIG.baseUrl;
    } else {
        delete process.env.AUTODEV_CONTROL_API_TOKEN;
        delete process.env.AUTODEV_CONTROL_API_BASE_URL;
    }
    process.env.AUTODEV_OPENLIT_SECRET_FILE = "/nonexistent-usage-operation-secret-file";
    process.env.CODEX_HOME = "/nonexistent-usage-operation-codex-home";
    return () => {
        for (const key of CONTROL_ENVIRONMENT_KEYS) {
            const value = previous.get(key);
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    };
}

test("the generated Usage client invokes the canonical operation with server-owned credentials", async () => {
    const fetch = captureFetch(incurSuccess(workspaceUsageResponse));
    const signal = new AbortController().signal;
    const result = await fetchUsageOperation(
        { scope: "workspace-requests", workspace: ["alpha", "beta"] },
        CONTROL_CONFIG,
        { fetchImpl: fetch.fetchImpl, signal }
    );

    assert.deepEqual(result, { kind: "ok", data: workspaceUsageResponse });
    assert.equal(fetch.requests.length, 1);
    const request = fetch.requests[0]!;
    const url = new URL(request.url);
    assert.equal(url.pathname, "/control/operations/get-usage");
    assert.deepEqual(url.searchParams.getAll("workspace"), ["alpha", "beta"]);
    assert.equal(url.searchParams.get("scope"), "workspace-requests");
    assert.equal(request.method, "GET");
    assert.equal(request.headers.get("authorization"), `Bearer ${CONTROL_CONFIG.serviceToken}`);
    assert.equal(request.headers.get("x-autodev-actor"), LOCAL_CONTROL_API_ACTOR);
    assert.equal(request.signal, signal);
});

test("the same-origin Usage adapter forwards canonical output and ignores browser-supplied auth identity", async (t) => {
    const restoreEnvironment = withControlEnvironment(true);
    try {
        const fetch = captureFetch(incurSuccess(workspaceUsageResponse));
        t.mock.method(globalThis, "fetch", fetch.fetchImpl);

        const response = await getUsageApi(
            new NextRequest("http://console.test/api/usage?scope=workspace-requests&workspace=alpha&workspace=beta", {
                headers: {
                    authorization: "Bearer browser-token",
                    "x-autodev-actor": "operator"
                }
            })
        );

        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.deepEqual(await response.json(), workspaceUsageResponse);
        const request = fetch.requests[0]!;
        assert.equal(new URL(request.url).pathname, "/control/operations/get-usage");
        assert.deepEqual(new URL(request.url).searchParams.getAll("workspace"), ["alpha", "beta"]);
        assert.equal(request.headers.get("authorization"), `Bearer ${CONTROL_CONFIG.serviceToken}`);
        assert.equal(request.headers.get("x-autodev-actor"), LOCAL_CONTROL_API_ACTOR);
    } finally {
        restoreEnvironment();
    }
});

test("the same-origin Usage adapter preserves canonical validation errors", async (t) => {
    const restoreEnvironment = withControlEnvironment(true);
    try {
        const fetch = captureFetch({ error: "Invalid Usage scope." }, 400);
        t.mock.method(globalThis, "fetch", fetch.fetchImpl);

        const response = await getUsageApi(new NextRequest("http://console.test/api/usage?scope=invalid"));

        assert.equal(response.status, 400);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.deepEqual(await response.json(), { error: "Invalid Usage scope." });
        assert.equal(new URL(fetch.requests[0]!.url).pathname, "/control/operations/get-usage");
    } finally {
        restoreEnvironment();
    }
});

test("the same-origin Usage adapter reports missing Control API configuration as a transport failure", async () => {
    const restoreEnvironment = withControlEnvironment(false);
    try {
        const response = await getUsageApi(new NextRequest("http://console.test/api/usage?scope=workspace-requests"));

        assert.equal(response.status, 503);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.deepEqual(await response.json(), {
            error: "The AutoDev Control API service credential is not configured."
        });
    } finally {
        restoreEnvironment();
    }
});
