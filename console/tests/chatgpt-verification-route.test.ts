import assert from "node:assert/strict";
import test from "node:test";

import { NextRequest } from "next/server.js";

import { POST } from "../app/api/mcp-gateway/conversation-verification/route.ts";

const UUID = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const RECEIPT = {
    mode: "explicit_tab",
    verificationId: "b7c3a71e-19c5-4fc7-97d2-df1fd193149c",
    browserConversationId: UUID,
    expiresAt: "2027-01-02T07:25:00.000Z",
    submitted: true
};

function request(body: object, origin = "http://console.test"): NextRequest {
    return new NextRequest("http://console.test/api/mcp-gateway/conversation-verification", {
        method: "POST",
        headers: { origin, host: "console.test", "sec-fetch-site": "same-origin", "content-type": "application/json" },
        body: JSON.stringify(body)
    });
}

test("same-origin explicit verification forwards one exact target, with no retry or implicit submission", async (t) => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousBase = process.env.AUTODEV_CONTROL_API_BASE_URL;
    process.env.AUTODEV_CONTROL_API_TOKEN = "a".repeat(64);
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:7654";
    const sent: unknown[] = [];
    let data: unknown = RECEIPT;
    let isUnavailable = false;
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const outbound = new Request(input, init);
        sent.push(await outbound.json());
        return isUnavailable ? Response.json({}, { status: 503 }) : Response.json({ ok: true, data, meta: { operation: "test" } });
    });
    try {
        const explicit = await POST(request({ conversationId: UUID, submit: true }));
        assert.equal(explicit.status, 200);
        assert.deepEqual(await explicit.json(), RECEIPT);
        assert.deepEqual(sent, [{ conversationId: UUID, submit: true }]);
        data = {
            mode: "manual",
            verificationId: RECEIPT.verificationId,
            browserConversationId: UUID,
            expiresAt: RECEIPT.expiresAt,
            challenge: "test-challenge",
            prompt: "test prompt"
        };
        assert.equal((await POST(request({ conversationId: UUID }))).status, 200);
        assert.deepEqual(sent[1], { conversationId: UUID });
        assert.equal((await POST(request({ conversationId: UUID, submit: "true" }))).status, 400);
        assert.equal((await POST(request({ conversationId: UUID, submit: true }, "http://other.test"))).status, 403);
        const oversizedBody = { conversationId: UUID, padding: "x".repeat(5000) };
        assert.equal((await POST(request(oversizedBody))).status, 413);
        assert.equal(sent.length, 2);
        isUnavailable = true;
        assert.equal((await POST(request({ conversationId: UUID, submit: true }))).status, 503);
        assert.equal(sent.length, 3, "an uncertain browser submission is not retried");
    } finally {
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousBase === undefined) delete process.env.AUTODEV_CONTROL_API_BASE_URL;
        else process.env.AUTODEV_CONTROL_API_BASE_URL = previousBase;
    }
});
