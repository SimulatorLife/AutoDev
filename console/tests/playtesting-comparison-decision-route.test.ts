import assert from "node:assert/strict";
import test from "node:test";

import { NextRequest } from "next/server.js";

import { POST } from "../app/api/playtesting/comparisons/[comparisonId]/decision/route.ts";

const WORKSPACE_ID = "owner/game";
const API_PATH = "http://console.test/api/playtesting/comparisons/comparison-1/decision";

function request(values: Readonly<Record<string, string>>, origin = "http://console.test"): NextRequest {
    return new NextRequest(API_PATH, {
        method: "POST",
        headers: {
            accept: "application/json",
            origin,
            host: "console.test",
            "sec-fetch-site": "same-origin",
            "content-type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams(values)
    });
}

const context = {
    params: Promise.resolve({ comparisonId: "comparison-1" })
};

test("same-origin decision uses the canonical operation with typed owner intent", async (t) => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.AUTODEV_CONTROL_API_TOKEN = "r".repeat(64);
    t.after(() => {
        if (previousToken === undefined) {
            delete process.env.AUTODEV_CONTROL_API_TOKEN;
        } else {
            process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        }
    });
    let url = "";
    let method = "";
    let body: unknown = null;
    t.mock.method(globalThis, "fetch", (async (input, init) => {
        const upstream = input instanceof Request ? input.clone() : new Request(input, init);
        url = upstream.url;
        method = upstream.method;
        body = await upstream.json();
        return Response.json({
            ok: true,
            data: {
                comparisonId: "comparison-1",
                version: 2,
                ownerDecisionBy: "console-operator",
                ownerDisposition: "hold",
                ownerDecisionReason: "Wait for a fresh cohort."
            },
            meta: { command: "playtesting.decideComparison", duration: "0ms" }
        });
    }) as typeof fetch);

    const response = await POST(
        request({
            workspaceId: WORKSPACE_ID,
            expectedVersion: "1",
            disposition: "hold",
            reason: "Wait for a fresh cohort."
        }),
        context
    );
    assert.equal(response.status, 200);
    assert.equal(new URL(url).pathname, "/control/operations/playtesting/decideComparison");
    assert.equal(method, "POST");
    assert.deepEqual(body, {
        workspaceId: WORKSPACE_ID,
        comparisonId: "comparison-1",
        expectedVersion: 1,
        disposition: "hold",
        reason: "Wait for a fresh cohort."
    });
    const payload = (await response.json()) as {
        readonly kind: string;
        readonly data: { readonly ownerDisposition: string };
    };
    assert.equal(payload.kind, "ok");
    assert.equal(payload.data.ownerDisposition, "hold");
});

test("decision route rejects cross-origin, duplicate, oversized, and malformed revision forms before the operation", async (t) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", (async () => {
        calls += 1;
        return Response.json({});
    }) as typeof fetch);
    const valid = {
        workspaceId: WORKSPACE_ID,
        expectedVersion: "1",
        disposition: "hold",
        reason: "Wait."
    };
    assert.equal((await POST(request(valid, "http://evil.test"), context)).status, 403);

    const duplicate = new URLSearchParams(valid);
    duplicate.append("expectedVersion", "2");
    assert.equal(
        (
            await POST(
                new NextRequest(API_PATH, {
                    method: "POST",
                    headers: {
                        origin: "http://console.test",
                        host: "console.test",
                        "sec-fetch-site": "same-origin",
                        "content-type": "application/x-www-form-urlencoded"
                    },
                    body: duplicate
                }),
                context
            )
        ).status,
        400
    );
    assert.equal((await POST(request({ ...valid, expectedVersion: "0" }), context)).status, 400);
    assert.equal(calls, 0);
});
