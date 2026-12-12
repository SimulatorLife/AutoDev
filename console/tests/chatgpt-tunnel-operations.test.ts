import assert from "node:assert/strict";
import test from "node:test";

import {
    CHATGPT_TUNNEL_SCHEMA_ID,
    CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME,
    CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME,
    type ChatgptTunnelStatus
} from "@simulatorlife/autodev-core";

import { fetchChatgptTunnel, updateChatgptTunnel } from "../src/lib/server/control-api.ts";

const CONFIG = {
    baseUrl: "http://runtime.test",
    serviceToken: "chatgpt-tunnel-operation-test-token"
};
const STATUS: ChatgptTunnelStatus = {
    schema: CHATGPT_TUNNEL_SCHEMA_ID,
    revision: "b".repeat(64),
    configured: true,
    enabled: false,
    ready: false,
    roles: ["orchestrator"],
    tunnelId: "tunnel-fixture"
};
const MUTATION = {
    action: "disable",
    expectedRevision: "a".repeat(64)
} as const;

test("ChatGPT tunnel Console fetchers use the generated operation paths and canonical contracts", async () => {
    const requests: Request[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push(request);
        return Response.json({ ok: true, data: STATUS, meta: { operation: "chatgpt-tunnel-test" } });
    }) as typeof fetch;

    const read = await fetchChatgptTunnel(CONFIG, { fetchImpl });
    assert.deepEqual(read, { kind: "ok", data: STATUS });
    assert.equal(requests.length, 1);
    assert.equal(new URL(requests[0]!.url).pathname, "/control/operations/" + CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME);
    assert.equal(requests[0]!.method, "GET");
    assert.equal(requests[0]!.headers.get("authorization"), "Bearer " + CONFIG.serviceToken);
    assert.equal(requests[0]!.headers.get("x-autodev-actor"), "autodev-local");

    const update = await updateChatgptTunnel(MUTATION, CONFIG, { fetchImpl });
    assert.deepEqual(update, { kind: "ok", data: STATUS });
    assert.equal(requests.length, 2, "a tunnel mutation is sent once");
    assert.equal(new URL(requests[1]!.url).pathname, "/control/operations/" + CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME);
    assert.equal(requests[1]!.method, "PATCH");
    assert.deepEqual(await requests[1]!.clone().json(), MUTATION);
    assert.equal(requests[1]!.headers.get("authorization"), "Bearer " + CONFIG.serviceToken);
    assert.equal(requests[1]!.headers.get("x-autodev-actor"), "autodev-local");
});
