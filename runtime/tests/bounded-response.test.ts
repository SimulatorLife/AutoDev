import assert from "node:assert/strict";
import test from "node:test";

import {
    OPENCLI_ROLE_TURN_PATH,
    OPENCLI_ROLE_TURNS_PREFIX,
    OPENCLI_ROUTER_AUTH_VARIABLE,
    queryOpencliRoleTurn,
    runOpencliRoleTurn
} from "../src/providers/opencli-role.ts";
import { readBoundedJsonResponse, readBoundedResponseText } from "../src/shared/bounded-response.ts";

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

test("Runtime bounded reader enforces Content-Length, streamed oversize cancellation, timeout, UTF-8, and sanitized diagnostics", async () => {
    const encoder = new TextEncoder();

    const declaredOversized = chunkedResponse([encoder.encode('{"secret":"RUNTIME_SECRET_TOKEN"}')], {
        status: 200,
        headers: { "content-length": "9999" }
    });
    const earlyRefusal = await readBoundedJsonResponse(declaredOversized.response, {
        maxBytes: 128,
        label: "Runtime test response"
    });
    assert.equal(earlyRefusal.kind, "oversized");
    assert.equal(declaredOversized.getPullCount(), 0);
    assert.doesNotMatch(earlyRefusal.message, /RUNTIME_SECRET_TOKEN/u);

    const understated = chunkedResponse([encoder.encode("z".repeat(128)), encoder.encode("z".repeat(128))], {
        status: 200,
        headers: { "content-length": "16" }
    });
    const understatedResult = await readBoundedJsonResponse(understated.response, {
        maxBytes: 150,
        label: "Runtime test response"
    });
    assert.equal(understatedResult.kind, "oversized");
    assert.equal(understated.isCancelled(), true);

    const stalled = stalledResponse({ status: 200 });
    const stalledResult = await readBoundedJsonResponse(stalled.response, {
        maxBytes: 1024,
        timeoutMs: 30,
        label: "Runtime test response"
    });
    assert.equal(stalledResult.kind, "timed-out");
    assert.equal(stalled.isCancelled(), true);

    const invalidUtf8 = new Response(new Uint8Array([0xff, 0xfe]), { status: 200 });
    assert.equal((await readBoundedResponseText(invalidUtf8, { maxBytes: 1024 })).kind, "invalid-utf8");

    const malformed = new Response("SECRET_UNPARSABLE_PAYLOAD", { status: 200 });
    const malformedResult = await readBoundedJsonResponse(malformed, { maxBytes: 1024 });
    assert.equal(malformedResult.kind, "malformed");
    assert.doesNotMatch(malformedResult.message, /SECRET_UNPARSABLE_PAYLOAD/u);

    const validLarge = Response.json({ items: Array.from({ length: 1000 }, (_, index) => ({ index, text: "b".repeat(200) })) });
    assert.equal((await readBoundedJsonResponse(validLarge, { maxBytes: 2 * 1024 * 1024 })).kind, "ok");

    // Iterative reader handles high chunk counts (20,000 tiny chunks) without recursion/stack growth.
    const manyChunks: Uint8Array[] = [encoder.encode('{"value":"')];
    const twoByteChunk = encoder.encode("cd");
    for (let index = 0; index < 20_000; index += 1) manyChunks.push(twoByteChunk);
    manyChunks.push(encoder.encode('"}'));
    const manyChunksResponse = chunkedResponse(manyChunks, { status: 200 });
    const manyChunksResult = await readBoundedJsonResponse(manyChunksResponse.response, { maxBytes: 64 * 1024 });
    assert.equal(manyChunksResult.kind, "ok");
    if (manyChunksResult.kind === "ok") {
        assert.equal((manyChunksResult.data as { readonly value: string }).value.length, 40_000);
    }
});

test("OpenCLI role-turn oversized response never retries POST and recovers via authoritative status lookup", async (t) => {
    const executionId = "11111111-1111-4111-8111-111111111111";
    const savedHost = process.env.CODEX_OPENCLI_PROXY_HOST;
    const savedPort = process.env.CODEX_OPENCLI_PROXY_PORT;
    const savedToken = process.env[OPENCLI_ROUTER_AUTH_VARIABLE];
    process.env.CODEX_OPENCLI_PROXY_HOST = "127.0.0.1";
    process.env.CODEX_OPENCLI_PROXY_PORT = "4103";
    process.env[OPENCLI_ROUTER_AUTH_VARIABLE] = "opencli-test-token";

    const encoder = new TextEncoder();
    let postCount = 0;
    let statusLookupCount = 0;
    let isOversizedCancelled = false;

    try {
        t.mock.method(globalThis, "fetch", (async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            if (method === "POST" && url.endsWith(OPENCLI_ROLE_TURN_PATH)) {
                postCount += 1;
                const bigChunk = encoder.encode("x".repeat(512 * 1024));
                const stream = new ReadableStream<Uint8Array>({
                    pull(controller) {
                        controller.enqueue(bigChunk);
                    },
                    cancel() {
                        isOversizedCancelled = true;
                    }
                });
                return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
            }
            if (method === "GET" && url.includes(`${OPENCLI_ROLE_TURNS_PREFIX}${executionId}`)) {
                statusLookupCount += 1;
                return Response.json({
                    ok: true,
                    durable: true,
                    execution: {
                        executionId,
                        provider: "opencli-chatgpt",
                        role: "worker",
                        model: "opencli-chatgpt/gpt-5",
                        conversationId: "conv-1",
                        state: "completed",
                        settled: true,
                        createdAt: "2026-10-14T12:00:00.000Z",
                        updatedAt: "2026-10-14T12:00:02.000Z",
                        settledAt: "2026-10-14T12:00:02.000Z",
                        settlementReason: "completed",
                        error: null,
                        result: {
                            outputText: "Recovered authoritative answer",
                            exitCode: 0,
                            conversationId: "conv-1"
                        }
                    }
                });
            }
            throw new Error(`Unexpected fetch ${method} ${url}`);
        }) as typeof fetch);

        const recovered = await runOpencliRoleTurn({
            executionId,
            provider: "opencli-chatgpt",
            site: "chatgpt",
            role: "worker",
            model: "opencli-chatgpt/gpt-5",
            sessionId: "sess-1",
            coordinatorSession: "coord-1",
            workspace: "/Users/henrykirk/AutoDev",
            repository: null,
            conversationId: "conv-1",
            mcpApp: null,
            roleBinding: null,
            prompt: "hello",
            timeoutSeconds: 30
        });
        assert.equal(postCount, 1, "oversized POST response must never issue a second POST");
        assert.equal(isOversizedCancelled, true, "oversized stream must be cancelled cleanly");
        assert.equal(statusLookupCount, 1, "uncertain oversized POST must recover from authoritative status endpoint");
        assert.equal(recovered.outputText, "Recovered authoritative answer");

        // Status lookup with oversized body returns sanitized unavailable result.
        t.mock.method(
            globalThis,
            "fetch",
            (async () =>
                new Response("SECRET_STATUS_TOKEN", {
                    status: 200,
                    headers: { "content-length": String(5 * 1024 * 1024) }
                })) as typeof fetch
        );
        const lookup = await queryOpencliRoleTurn(executionId, { environment: process.env });
        assert.equal(lookup.status, "unavailable");
        if (lookup.status === "unavailable") {
            assert.match(lookup.message, /size bound/u);
            assert.doesNotMatch(lookup.message, /SECRET_STATUS_TOKEN/u);
        }
    } finally {
        if (savedHost === undefined) delete process.env.CODEX_OPENCLI_PROXY_HOST;
        else process.env.CODEX_OPENCLI_PROXY_HOST = savedHost;
        if (savedPort === undefined) delete process.env.CODEX_OPENCLI_PROXY_PORT;
        else process.env.CODEX_OPENCLI_PROXY_PORT = savedPort;
        if (savedToken === undefined) delete process.env[OPENCLI_ROUTER_AUTH_VARIABLE];
        else process.env[OPENCLI_ROUTER_AUTH_VARIABLE] = savedToken;
    }
});
