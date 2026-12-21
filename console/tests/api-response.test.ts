import assert from "node:assert/strict";
import test from "node:test";

import { NextRequest } from "next/server.js";

import { controlApiFailureStatus, doesAcceptJson, jsonErrorResponse, sendNoStoreJson } from "../src/lib/server/api-response.ts";

test("Console API errors share an uncached JSON envelope", async () => {
    const response = jsonErrorResponse(409, "conflict", "Try again.");

    assert.equal(response.status, 409);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.deepEqual(await response.json(), {
        kind: "error",
        code: "conflict",
        message: "Try again."
    });
});

test("shared HTTP response helpers normalize accept detection, cache headers, and Control API failure statuses", async () => {
    assert.equal(doesAcceptJson(new NextRequest("https://console.test/api/test", { headers: { accept: "application/json" } })), true);
    assert.equal(doesAcceptJson(new NextRequest("https://console.test/api/test", { headers: { accept: "text/html" } })), false);

    const response = sendNoStoreJson({ kind: "ok" }, 201);
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { kind: "ok" });

    assert.equal(controlApiFailureStatus({ kind: "http-error", status: 409, code: "conflict", message: "conflict" }), 409);
    assert.equal(controlApiFailureStatus({ kind: "unauthorized", status: 403, code: "forbidden", message: "forbidden" }), 403);
    assert.equal(controlApiFailureStatus({ kind: "unreachable", message: "down" }), 503);
    assert.equal(controlApiFailureStatus({ kind: "invalid-response", code: "bad", message: "invalid" }), 502);
});
