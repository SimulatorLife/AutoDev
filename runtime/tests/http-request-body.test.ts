import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, request as httpRequest, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { handlePlaytestEpisodeToolRequest } from "../src/control-api/playtesting-episode-tools.ts";
import { PlaytestEpisodeToolRegistry } from "../src/playtesting/episode-tools/episode-tool-registry.ts";
import type { PlaytestEpisodeToolSession } from "../src/playtesting/episode-tools/episode-tool-session.ts";
import { HttpRequestBodyError, readHttpRequestBody } from "../src/shared/http-request-body.ts";

interface HttpResult {
    readonly status: number;
    readonly body: string;
    readonly connection: string | undefined;
}

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>): Promise<{
    readonly server: Server;
    readonly port: number;
}> {
    const server = createServer((request, response) => {
        void handler(request, response).catch(() => {
            if (!response.headersSent && !response.destroyed) response.writeHead(500).end();
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return { server, port: (address as AddressInfo).port };
}

async function close(server: Server): Promise<void> {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
    });
}

function sendChunked(port: number, chunks: readonly Buffer[], headers: Record<string, string> = {}): Promise<HttpResult> {
    return new Promise((resolve, reject) => {
        const request = httpRequest(
            {
                host: "127.0.0.1",
                port,
                path: "/",
                method: "POST",
                headers: { "transfer-encoding": "chunked", ...headers }
            },
            (response) => {
                const parts: Buffer[] = [];
                response.on("data", (chunk: Buffer) => {
                    parts.push(Buffer.from(chunk));
                });
                response.once("end", () =>
                    resolve({
                        status: response.statusCode ?? 0,
                        body: Buffer.concat(parts).toString("utf8"),
                        connection: response.headers.connection
                    })
                );
            }
        );
        request.once("error", reject);
        for (const chunk of chunks) request.write(chunk);
        request.end();
    });
}

test("bounded HTTP body reads preserve UTF-8 when a chunk boundary splits a code point", async (t) => {
    const { server, port } = await listen(async (request, response) => {
        const body = await readHttpRequestBody(request, response, { maxBytes: 2 });
        response.writeHead(200).end(body.toString("utf8"));
    });
    t.after(() => close(server));

    const encoded = Buffer.from("é", "utf8");
    const result = await sendChunked(port, [encoded.subarray(0, 1), encoded.subarray(1)]);

    assert.equal(result.status, 200);
    assert.equal(result.body, "é");
});

test("an oversized chunked body fails before the handler can act and closes the connection", async (t) => {
    let actions = 0;
    const { server, port } = await listen(async (request, response) => {
        try {
            await readHttpRequestBody(request, response, { maxBytes: 3 });
            actions += 1;
            response.writeHead(200).end("accepted");
        } catch (error) {
            assert.ok(error instanceof HttpRequestBodyError);
            assert.equal(error.reason, "too_large");
            response.writeHead(413).end("too_large");
        }
    });
    t.after(() => close(server));

    const result = await sendChunked(port, [Buffer.from("abc"), Buffer.from("d")]);

    assert.equal(result.status, 413);
    assert.equal(result.body, "too_large");
    assert.equal(result.connection, "close");
    assert.equal(actions, 0);
});

test("a slow body reaches an absolute deadline without dispatching the request", async (t) => {
    let actions = 0;
    const { server, port } = await listen(async (request, response) => {
        try {
            await readHttpRequestBody(request, response, { maxBytes: 100, timeoutMs: 25 });
            actions += 1;
            response.writeHead(200).end("accepted");
        } catch (error) {
            assert.ok(error instanceof HttpRequestBodyError);
            assert.equal(error.reason, "deadline_exceeded");
            response.writeHead(408).end("deadline_exceeded");
        }
    });
    t.after(() => close(server));

    const resultPromise = new Promise<HttpResult>((resolve, _reject) => {
        const request = httpRequest(
            {
                host: "127.0.0.1",
                port,
                path: "/",
                method: "POST",
                headers: { "transfer-encoding": "chunked" }
            },
            (response) => {
                const parts: Buffer[] = [];
                response.on("data", (chunk: Buffer) => {
                    parts.push(Buffer.from(chunk));
                });
                response.once("end", () =>
                    resolve({
                        status: response.statusCode ?? 0,
                        body: Buffer.concat(parts).toString("utf8"),
                        connection: response.headers.connection
                    })
                );
            }
        );
        request.once("error", () => undefined);
        request.write("partial");
    });
    const result = await resultPromise;

    assert.equal(result.status, 408);
    assert.equal(result.body, "deadline_exceeded");
    assert.equal(result.connection, "close");
    assert.equal(actions, 0);
});

test("a client disconnect is reported without dispatching the partial request", async (t) => {
    const observedDisconnect = Promise.withResolvers<string>();
    const { server, port } = await listen(async (request, response) => {
        try {
            await readHttpRequestBody(request, response, { maxBytes: 100 });
        } catch (error) {
            observedDisconnect.resolve(error instanceof HttpRequestBodyError ? error.reason : "unknown");
            if (!response.destroyed && !response.headersSent) response.writeHead(400).end();
        }
    });
    t.after(() => close(server));

    const request = httpRequest({
        host: "127.0.0.1",
        port,
        path: "/",
        method: "POST",
        headers: { "transfer-encoding": "chunked" }
    });
    request.once("error", () => undefined);
    request.write("partial", () => request.destroy());

    assert.equal(await observedDisconnect.promise, "client_disconnected");
});

test("the authenticated Control API episode route enforces its exact chunked body limit before dispatch", async (t) => {
    let calls = 0;
    const registry = new PlaytestEpisodeToolRegistry();
    const session = {
        tools: () => [],
        call: async () => {
            calls += 1;
            return null as never;
        }
    } as unknown as PlaytestEpisodeToolSession;
    const grant = registry.register(session);
    const { server, port } = await listen((request, response) => handlePlaytestEpisodeToolRequest(request, response, registry));
    t.after(() => close(server));

    const nearLimitTemplate = { method: "list", padding: "" };
    const nearLimitPadding = "p".repeat(65_536 - Buffer.byteLength(JSON.stringify(nearLimitTemplate), "utf8"));
    const nearLimitBody = Buffer.from(JSON.stringify({ ...nearLimitTemplate, padding: nearLimitPadding }), "utf8");
    assert.equal(nearLimitBody.length, 65_536);
    const headers = {
        "content-type": "application/json",
        "x-autodev-playtest-episode": grant.capability
    };
    const nearLimit = await sendChunked(port, [nearLimitBody.subarray(0, 32_768), nearLimitBody.subarray(32_768)], headers);
    assert.equal(nearLimit.status, 200);

    const oversizedBody = Buffer.from(JSON.stringify({ method: "call", tool: "fixture", arguments: { padding: "p".repeat(65_537) } }), "utf8");
    const oversized = await sendChunked(port, [oversizedBody.subarray(0, 32_768), oversizedBody.subarray(32_768)], headers);

    assert.equal(oversized.status, 413);
    assert.match(oversized.body, /autodev_control_api_payload_too_large/u);
    assert.equal(calls, 0);
});
