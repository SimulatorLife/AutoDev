import assert from "node:assert/strict";
import test from "node:test";

import { refreshProvider, resetProviderSettings, updateProviderHost, updateProviderLimits } from "../src/lib/server/control-api.ts";

const CONFIG = {
    baseUrl: "http://runtime.test",
    serviceToken: "provider-operation-client-test-token"
};

test("provider mutation clients use their generated operation paths, methods, and input bodies", async () => {
    type CapturedOperationRequest = {
        readonly path: string;
        readonly method: string;
        readonly body: unknown;
        readonly authorization: string | null;
        readonly actor: string | null;
    };

    const requests: CapturedOperationRequest[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requests.push({
            path: new URL(request.url).pathname,
            method: request.method,
            body: await request.clone().json(),
            authorization: request.headers.get("authorization"),
            actor: request.headers.get("x-autodev-actor")
        });
        return Response.json({ ok: true, data: {} });
    };

    const results = await Promise.all([
        refreshProvider({ provider: "claude" }, CONFIG, { fetchImpl }),
        updateProviderLimits({ provider: "claude", perSession: 2, acrossSessions: null }, CONFIG, { fetchImpl }),
        updateProviderHost({ provider: "claude", host: null }, CONFIG, { fetchImpl }),
        resetProviderSettings(CONFIG, { fetchImpl })
    ]);

    assert.deepEqual(
        results.map((result) => result.kind),
        ["invalid-response", "invalid-response", "invalid-response", "invalid-response"]
    );

    const requestsByPath = new Map(requests.map((request) => [request.path, request]));
    assert.equal(requestsByPath.size, 4);
    assert.deepEqual(requestsByPath.get("/control/operations/refresh-provider"), {
        path: "/control/operations/refresh-provider",
        method: "POST",
        body: { provider: "claude" },
        authorization: "Bearer provider-operation-client-test-token",
        actor: "autodev-local"
    });
    assert.deepEqual(requestsByPath.get("/control/operations/update-provider-limits"), {
        path: "/control/operations/update-provider-limits",
        method: "PATCH",
        body: { provider: "claude", perSession: 2, acrossSessions: null },
        authorization: "Bearer provider-operation-client-test-token",
        actor: "autodev-local"
    });
    assert.deepEqual(requestsByPath.get("/control/operations/update-provider-host"), {
        path: "/control/operations/update-provider-host",
        method: "PATCH",
        body: { provider: "claude", host: null },
        authorization: "Bearer provider-operation-client-test-token",
        actor: "autodev-local"
    });
    assert.deepEqual(requestsByPath.get("/control/operations/reset-provider-settings"), {
        path: "/control/operations/reset-provider-settings",
        method: "POST",
        body: { confirm: true },
        authorization: "Bearer provider-operation-client-test-token",
        actor: "autodev-local"
    });
});
