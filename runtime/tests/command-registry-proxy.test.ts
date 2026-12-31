import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, ServerResponse } from "node:http";
import { type AddressInfo, createConnection } from "node:net";
import test from "node:test";

import { REGISTRY_PROXY_RESPONSE_IDLE_TIMEOUT_MS, REGISTRY_PROXY_UPSTREAM_DEADLINE_MS } from "../src/mcp/commands-registry-paths.ts";
import { startRegistryProxy } from "../src/mcp/commands-registry-proxy.ts";
import { requestThroughRegistryProxy } from "./support/registry-proxy-request.ts";

test("registry proxy keeps the client idle timeout beyond its upstream deadline", async (t) => {
    assert.ok(REGISTRY_PROXY_RESPONSE_IDLE_TIMEOUT_MS > REGISTRY_PROXY_UPSTREAM_DEADLINE_MS);

    const registry = createServer((_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ name: "pkg", versions: {} }));
    });
    registry.listen(0, "127.0.0.1");
    await once(registry, "listening");
    t.after(async () => {
        registry.closeAllConnections();
        await new Promise<void>((resolve) => registry.close(() => resolve()));
    });

    const address = registry.address() as AddressInfo;
    const proxy = await startRegistryProxy({ registry: `http://127.0.0.1:${address.port}` });
    t.after(() => proxy.close());

    const setTimeout = t.mock.method(ServerResponse.prototype, "setTimeout");
    const response = await requestThroughRegistryProxy(proxy.endpoint, "/pkg");
    assert.equal(response.status, 200);

    assert.deepEqual(
        setTimeout.mock.calls.map((call) => call.arguments[0]),
        [REGISTRY_PROXY_RESPONSE_IDLE_TIMEOUT_MS]
    );
});

test("registry proxy serves metadata as large as the biggest published packages and refuses an unbounded one", async (t) => {
    // `next` publishes about 26 MB of abbreviated metadata.
    const large = JSON.stringify({ name: "large", versions: {}, padding: "x".repeat(32 * 1024 * 1024) });
    const registry = createServer((request, response) => {
        if (request.url === "/large") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(large);
            return;
        }
        response.writeHead(200, { "content-type": "application/json", "content-length": 1024 * 1024 * 1024 });
        response.write("{");
    });
    registry.listen(0, "127.0.0.1");
    await once(registry, "listening");
    t.after(async () => {
        registry.closeAllConnections();
        await new Promise<void>((resolve) => registry.close(() => resolve()));
    });
    const address = registry.address() as AddressInfo;
    const proxy = await startRegistryProxy({ registry: `http://127.0.0.1:${address.port}` });
    t.after(() => proxy.close());

    assert.equal((await requestThroughRegistryProxy(proxy.endpoint, "/large")).status, 200);
    assert.equal((await requestThroughRegistryProxy(proxy.endpoint, "/unbounded")).status, 502);
});

test("registry proxy abort owns the exact startup listener", async () => {
    const registry = "http://127.0.0.1:12345";
    const abandoned = new AbortController();
    const opening = startRegistryProxy({ registry, startupSignal: abandoned.signal });
    abandoned.abort();
    await assert.rejects(opening, /startup was cancelled/u);
    const ready = new AbortController();
    const proxy = await startRegistryProxy({ registry, startupSignal: ready.signal });
    try {
        ready.abort();
        await proxy.close();
        const socket = createConnection({ host: "127.0.0.1", port: proxy.port });
        try {
            await assert.rejects(once(socket, "connect"));
        } finally {
            socket.destroy();
        }
    } finally {
        await proxy.close();
    }
});
