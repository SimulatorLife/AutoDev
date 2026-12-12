import assert from "node:assert/strict";
import test from "node:test";

import { fetchMcpToolInventory } from "../src/lib/server/control-api.ts";

const CONFIG = {
    baseUrl: "http://runtime.test",
    serviceToken: "mcp-tool-inventory-client-test-token"
};

test("MCP tool inventory client uses the generated Incur operation behind the authenticated gateway", async () => {
    const requests: Request[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requests.push(request);
        return Response.json({
            ok: true,
            data: {
                schema: "autodev-control-mcp-tool-inventory-v1",
                server: "lsp",
                observedAt: null,
                coverage: "unavailable",
                roles: [{ role: "orchestrator", status: "unavailable", reason: "gateway_unavailable", tools: [] }]
            }
        });
    };

    const result = await fetchMcpToolInventory("lsp", CONFIG, { fetchImpl });
    if (result.kind !== "ok") assert.fail(`Expected inventory, got ${result.kind}`);

    assert.equal(result.data.server, "lsp");
    assert.equal(result.data.coverage, "unavailable");
    assert.equal(requests.length, 1);

    const request = requests[0]!;
    const url = new URL(request.url);
    assert.equal(url.pathname, "/control/operations/get-mcp-tool-inventory");
    assert.equal(url.searchParams.get("server"), "lsp");
    assert.equal(request.method, "GET");
    assert.equal(request.body, null);
    assert.equal(request.headers.get("authorization"), "Bearer mcp-tool-inventory-client-test-token");
    assert.equal(request.headers.get("x-autodev-actor"), "autodev-local");
});
