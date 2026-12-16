import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import {
    REGISTRY_PROXY_RESPONSE_IDLE_TIMEOUT_MS,
    REGISTRY_PROXY_UPSTREAM_DEADLINE_MS,
    startRegistryProxy
} from "../src/mcp/commands-registry-proxy.ts";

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

    const observedTimeouts: number[] = [];
    const originalSetTimeout = ServerResponse.prototype.setTimeout;
    ServerResponse.prototype.setTimeout = function (milliseconds, callback) {
        observedTimeouts.push(milliseconds ?? 0);
        return originalSetTimeout.call(this, milliseconds, callback);
    };

    try {
        const response = await fetch(`${proxy.endpoint}/pkg`);
        assert.equal(response.status, 200);
        await response.arrayBuffer();
    } finally {
        ServerResponse.prototype.setTimeout = originalSetTimeout;
    }

    assert.deepEqual(observedTimeouts, [REGISTRY_PROXY_RESPONSE_IDLE_TIMEOUT_MS]);
});
