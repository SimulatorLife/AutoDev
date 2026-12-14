import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { NextRequest } from "next/server.js";

import { GET, POST } from "../app/api/playtesting/readiness/route.ts";

const WORKSPACE_ID = "owner/game";
const API_PATH = "http://console.test/api/playtesting/readiness";
const TOKEN = "server-only-readiness-token";

function request(method: "GET" | "POST", origin = "http://console.test") {
    return new NextRequest(`${API_PATH}?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`, {
        method,
        headers: {
            accept: "application/json",
            origin,
            host: "console.test",
            "sec-fetch-site": origin === "http://console.test" ? "same-origin" : "cross-site"
        }
    });
}

function restore(name: string, value: string | undefined): void {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
}

async function withControlApi<T>(run: () => Promise<T>): Promise<T> {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousBase = process.env.AUTODEV_CONTROL_API_BASE_URL;
    process.env.AUTODEV_CONTROL_API_TOKEN = TOKEN;
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
    try {
        return await run();
    } finally {
        restore("AUTODEV_CONTROL_API_TOKEN", previousToken);
        restore("AUTODEV_CONTROL_API_BASE_URL", previousBase);
    }
}

test("readiness proxy keeps the service token server-side and forwards current state", async () => {
    await withControlApi(async () => {
        let requested = "";
        let authorization = "";
        const fetchMock = mock.method(globalThis, "fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
            const upstreamRequest = input instanceof Request ? input : new Request(input, init);
            requested = upstreamRequest.url;
            authorization = upstreamRequest.headers.get("authorization") ?? "";
            return Response.json({
                ok: true,
                data: {
                    schema: "autodev-control-playtesting-readiness-v1",
                    workspaceId: WORKSPACE_ID,
                    status: "initializing"
                },
                meta: { command: "playtesting.readDataReadiness", duration: "1ms" }
            });
        }) as typeof fetch);

        try {
            const response = await GET(request("GET"));
            assert.equal(response.status, 200);
            const upstreamUrl = new URL(requested);
            assert.equal(upstreamUrl.pathname, "/control/operations/playtesting/readDataReadiness");
            assert.equal(upstreamUrl.searchParams.get("workspaceId"), WORKSPACE_ID);
            assert.equal(authorization, `Bearer ${TOKEN}`);
            const body = (await response.json()) as {
                data: { status: string };
            };
            assert.equal(body.data.status, "initializing");
            assert.equal(response.headers.get("cache-control"), "no-store");
            assert.equal(response.headers.get("authorization"), null);
        } finally {
            fetchMock.mock.restore();
        }
    });
});

test("readiness retry is same-origin and reaches Runtime as an operator mutation", async () => {
    await withControlApi(async () => {
        let method = "";
        let requested = "";
        let body = "";
        const fetchMock = mock.method(globalThis, "fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
            const upstreamRequest = input instanceof Request ? input : new Request(input, init);
            requested = upstreamRequest.url;
            method = upstreamRequest.method;
            body = await upstreamRequest.clone().text();
            return Response.json({
                ok: true,
                data: {
                    schema: "autodev-control-playtesting-readiness-v1",
                    workspaceId: WORKSPACE_ID,
                    status: "initializing"
                },
                meta: { command: "playtesting.initializeData", duration: "1ms" }
            });
        }) as typeof fetch);

        try {
            const rejected = await POST(request("POST", "http://attacker.test"));
            assert.equal(rejected.status, 403);
            assert.equal(method, "");

            const response = await POST(request("POST"));
            assert.equal(response.status, 200);
            assert.equal(method, "POST");
            assert.equal(new URL(requested).pathname, "/control/operations/playtesting/initializeData");
            assert.deepEqual(JSON.parse(body), { workspaceId: WORKSPACE_ID });
        } finally {
            fetchMock.mock.restore();
        }
    });
});
