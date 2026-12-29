import assert from "node:assert/strict";
import test from "node:test";

import { CONTROL_API_AGENTS_SCHEMA_ID } from "@simulatorlife/autodev-core";

import { readBoundedJsonResponse, readBoundedResponseText } from "../src/lib/bounded-response.ts";
import { fetchAgents, updateAgentEnablement } from "../src/lib/server/control-api.ts";

const CONFIG = {
    baseUrl: "http://127.0.0.1:4101",
    serviceToken: "control-api-bounded-response-token"
};

function chunkedResponse(
    chunks: readonly Uint8Array[],
    init?: ResponseInit
): {
    readonly response: Response;
    readonly getPullCount: () => number;
    readonly isCancelled: () => boolean;
} {
    let index = 0;
    let pullCount = 0;
    let isCancelled = false;
    const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
            pullCount += 1;
            const next = chunks[index++];
            if (next === undefined) {
                controller.close();
                return;
            }
            controller.enqueue(next);
        },
        cancel() {
            isCancelled = true;
        }
    });
    return {
        response: new Response(stream, init),
        getPullCount: () => pullCount,
        isCancelled: () => isCancelled
    };
}

function stalledResponse(init?: ResponseInit): {
    readonly response: Response;
    readonly isCancelled: () => boolean;
} {
    let isCancelled = false;
    const stream = new ReadableStream<Uint8Array>({
        pull() {
            // Never resolves unless cancelled.
            return new Promise<void>(() => {});
        },
        cancel() {
            isCancelled = true;
        }
    });
    return {
        response: new Response(stream, init),
        isCancelled: () => isCancelled
    };
}

test("Console bounded reader enforces Content-Length early refusal, chunked/understated oversize with cancellation, timeout, UTF-8, and sanitized diagnostics", async () => {
    const encoder = new TextEncoder();

    // 1. Early refusal on declared Content-Length without pulling chunks.
    const declaredOversized = chunkedResponse([encoder.encode('{"secret":"SECRET_BODY_TOKEN"}')], {
        status: 200,
        headers: { "content-length": "4096" }
    });
    const earlyRefusal = await readBoundedJsonResponse(declaredOversized.response, {
        maxBytes: 128,
        label: "Test API response"
    });
    assert.equal(earlyRefusal.kind, "oversized");
    assert.equal(declaredOversized.getPullCount(), 0);
    assert.doesNotMatch(earlyRefusal.message, /SECRET_BODY_TOKEN/u);

    // 2. Missing Content-Length + chunked oversize cancels stream.
    const chunk = encoder.encode("x".repeat(64));
    const missingLength = chunkedResponse([chunk, chunk, chunk], { status: 200 });
    const missingLengthResult = await readBoundedJsonResponse(missingLength.response, {
        maxBytes: 100,
        label: "Test API response"
    });
    assert.equal(missingLengthResult.kind, "oversized");
    assert.equal(missingLength.isCancelled(), true);

    // 3. Understated Content-Length still enforced at stream level.
    const understated = chunkedResponse([encoder.encode('{"token":"SECRET_TOKEN_LEAK","pad":"' + "a".repeat(200) + '"}')], {
        status: 200,
        headers: { "content-length": "12" }
    });
    const understatedResult = await readBoundedJsonResponse(understated.response, {
        maxBytes: 64,
        label: "Test API response"
    });
    assert.equal(understatedResult.kind, "oversized");
    assert.equal(understated.isCancelled(), true);
    assert.doesNotMatch(understatedResult.message, /SECRET_TOKEN_LEAK/u);

    // 4. Stalled body triggers local read deadline and cancels reader.
    const stalled = stalledResponse({ status: 200 });
    const stalledResult = await readBoundedJsonResponse(stalled.response, {
        maxBytes: 1024,
        timeoutMs: 30,
        label: "Test API response"
    });
    assert.equal(stalledResult.kind, "timed-out");
    assert.equal(stalled.isCancelled(), true);

    // 5. Invalid UTF-8 and malformed JSON return sanitized malformed outcomes.
    const invalidUtf8 = new Response(new Uint8Array([0xff, 0xfe, 0xfd]), { status: 200 });
    const utf8Text = await readBoundedResponseText(invalidUtf8, { maxBytes: 1024, label: "Test API response" });
    assert.equal(utf8Text.kind, "invalid-utf8");

    const malformedJson = new Response("SECRET_RAW_BODY_NOT_JSON", { status: 200 });
    const malformedResult = await readBoundedJsonResponse(malformedJson, { maxBytes: 1024, label: "Test API response" });
    assert.equal(malformedResult.kind, "malformed");
    assert.doesNotMatch(malformedResult.message, /SECRET_RAW_BODY_NOT_JSON/u);

    // 6. Legitimate large paginated payload succeeds within budget.
    const largeItems = Array.from({ length: 1200 }, (_, index) => ({
        id: `session-${String(index)}`,
        summary: "a".repeat(200)
    }));
    const largeResponse = Response.json({ ok: true, items: largeItems });
    const largeResult = await readBoundedJsonResponse(largeResponse, { maxBytes: 4 * 1024 * 1024 });
    assert.equal(largeResult.kind, "ok");

    // 7. Missing response.body never bypasses to unbounded response.json(); returns unavailable.
    let wasUnboundedJsonCalled = false;
    const missingBodyResponse = {
        status: 200,
        headers: new Headers(),
        json: async () => {
            wasUnboundedJsonCalled = true;
            return { leaked: true };
        }
    } as unknown as Response;
    const missingBodyResult = await readBoundedJsonResponse(missingBodyResponse, { maxBytes: 1024, label: "Test API response" });
    assert.equal(missingBodyResult.kind, "unavailable");
    assert.equal(wasUnboundedJsonCalled, false);

    // 8. Iterative reader handles high chunk counts (20,000 tiny chunks) without recursion/stack growth.
    const manyChunks: Uint8Array[] = [encoder.encode('{"value":"')];
    const twoByteChunk = encoder.encode("ab");
    for (let index = 0; index < 20_000; index += 1) manyChunks.push(twoByteChunk);
    manyChunks.push(encoder.encode('"}'));
    const manyChunksResponse = chunkedResponse(manyChunks, { status: 200 });
    const manyChunksResult = await readBoundedJsonResponse(manyChunksResponse.response, { maxBytes: 64 * 1024 });
    assert.equal(manyChunksResult.kind, "ok");
    if (manyChunksResult.kind === "ok") {
        assert.equal((manyChunksResult.data as { readonly value: string }).value.length, 40_000);
    }
});

test("Console Control API operations bound openapi-fetch JSON, preserve authoritative HTTP errors, and never retry uncertain mutations", async () => {
    const encoder = new TextEncoder();

    // Oversized 200 response on openapi-fetch seam fails closed with invalid-response and cancels stream without retrying.
    let readAttempts = 0;
    let isStreamCancelled = false;
    const oversizedRead = await fetchAgents(CONFIG, {
        maxRetries: 2,
        retryDelayMs: 1,
        maxResponseBytes: 128,
        fetchImpl: (async () => {
            readAttempts += 1;
            const stream = chunkedResponse([encoder.encode("x".repeat(256))], {
                status: 200,
                headers: { "content-type": "application/json", "content-length": "10" }
            });
            return new Response(
                new ReadableStream<Uint8Array>({
                    async pull(controller) {
                        const reader = stream.response.body!.getReader();
                        const { done, value } = await reader.read();
                        reader.releaseLock();
                        if (done) controller.close();
                        else controller.enqueue(value);
                    },
                    cancel() {
                        isStreamCancelled = true;
                    }
                }),
                { status: 200, headers: { "content-type": "application/json", "content-length": "10" } }
            );
        }) as typeof fetch
    });
    assert.equal(readAttempts, 1);
    assert.equal(isStreamCancelled, true);
    assert.equal(oversizedRead.kind, "invalid-response");
    if (oversizedRead.kind === "invalid-response") {
        assert.equal(oversizedRead.code, "autodev_control_api_response_too_large");
    }

    // Oversized or malformed HTTP error body keeps HTTP status authoritative.
    const errorStatusResult = await fetchAgents(CONFIG, {
        maxRetries: 0,
        fetchImpl: (async () =>
            new Response("x".repeat(128 * 1024), {
                status: 503,
                headers: { "content-type": "application/json" }
            })) as typeof fetch
    });
    assert.equal(errorStatusResult.kind, "http-error");
    if (errorStatusResult.kind === "http-error") {
        assert.equal(errorStatusResult.status, 503);
        assert.equal(errorStatusResult.code, "autodev_control_api_503");
    }

    // Stalled 200 body respects the Control API deadline.
    const stalledRead = await fetchAgents(CONFIG, {
        maxRetries: 0,
        timeoutMs: 60,
        fetchImpl: (async () => stalledResponse({ status: 200, headers: { "content-type": "application/json" } }).response) as typeof fetch
    });
    assert.equal(stalledRead.kind, "unreachable");
    if (stalledRead.kind === "unreachable") {
        assert.equal(stalledRead.timedOut, true);
    }

    // Uncertain mutation with oversized 200 body is never retried.
    let mutationAttempts = 0;
    const mutationResult = await updateAgentEnablement({ role: "worker", enabled: true, expectedRevision: "a".repeat(64) }, CONFIG, {
        maxRetries: 5,
        maxResponseBytes: 64,
        fetchImpl: (async () => {
            mutationAttempts += 1;
            return Response.json({
                ok: true,
                data: {
                    schema: CONTROL_API_AGENTS_SCHEMA_ID,
                    padding: "p".repeat(512)
                }
            });
        }) as typeof fetch
    });
    assert.equal(mutationAttempts, 1);
    assert.equal(mutationResult.kind, "invalid-response");
});
