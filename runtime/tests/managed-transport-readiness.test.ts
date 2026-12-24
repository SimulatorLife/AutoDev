import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { readControlApiRoutingView } from "../src/control-api/routing-view.ts";
import { ManagedTransportReadiness } from "../src/router/managed-transport-readiness.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";

test("transport observations are local, shared by OpenCLI sites, expire and recover without probing external routes", async () => {
    let now = 0;
    let status = 503;
    let calls = 0;
    const server = createServer((_request, response) => {
        calls += 1;
        response.writeHead(status, { "content-type": "application/json" });
        response.end(
            JSON.stringify(
                status === 503
                    ? { status: "unhealthy", provider: "opencli", error: "Browser Bridge no-extension." }
                    : { status: "ok", provider: "opencli" }
            )
        );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const chatgpt = { provider: "opencli-chatgpt", baseUrl: url, healthUrl: url + "/health/liveliness?provider=opencli-chatgpt" };
    const gemini = { provider: "opencli-gemini", baseUrl: url, healthUrl: url + "/health/liveliness?provider=opencli-gemini" };
    const remote = { provider: "codex", baseUrl: "https://example.invalid", healthUrl: "https://example.invalid/health" };
    const unsafe = { ...chatgpt, healthUrl: remote.healthUrl };
    const health = new ManagedTransportReadiness(fetch, () => now);
    try {
        await Promise.all([health.refresh([chatgpt, gemini, remote, unsafe]), health.refresh([chatgpt])]);
        assert.equal(calls, 1);
        assert.equal(health.blocker(chatgpt), "Browser Bridge no-extension.");
        assert.equal(health.blocker(gemini), "Browser Bridge no-extension.");
        assert.equal(health.blocker(remote), null);
        assert.match(health.blocker(unsafe) ?? "", /no verified local health endpoint/u);
        status = 200;
        await health.refresh([chatgpt]);
        assert.equal(calls, 1);
        assert.equal(health.blocker(chatgpt), "Browser Bridge no-extension.");
        now += 5000;
        assert.match(health.blocker(chatgpt, true) ?? "", /no recent local observation/u);
        await health.refresh([chatgpt, gemini]);
        assert.equal(calls, 2);
        assert.equal(health.blocker(chatgpt), null);
        assert.equal(health.blocker(gemini), null);
        status = 500;
        now += 5000;
        await health.refresh([chatgpt]);
        assert.match(health.blocker(chatgpt) ?? "", /readiness unverified \(HTTP 500\)/u);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test("the actual Control API routing view refreshes transport observations before advertising candidates", async () => {
    let now = Date.now();
    let isConnected = false;
    const observer = new ManagedTransportReadiness(
        async () => {
            if (!isConnected) throw new Error("fixture local health timeout");
            return Response.json({ status: "ok", provider: "opencli" });
        },
        () => now
    );
    const provider = "opencli-chatgpt";
    const model = "opencli-chatgpt-advanced";
    ROUTING_POLICY.setManagedTransportReadiness(observer);
    try {
        ROUTING_POLICY.setDiscoveredProviderModels(provider, [{ id: model, displayName: "Advanced", routeability: { status: "supported" } }], {
            status: "observed"
        });
        ROUTING_POLICY.setProviderAssignment(provider, "orchestrator", { priority: 1, model });
        ROUTING_POLICY.setProviderAssignment("claude", "orchestrator", { priority: 2, model: "sonnet" });
        const candidate = async () =>
            (await readControlApiRoutingView(Date.now())).allocation
                .find((row) => row.role === "orchestrator")
                ?.candidates.find((row) => row.provider === provider);
        const unavailable = await candidate();
        assert.equal(unavailable?.status, "excluded");
        assert.equal(unavailable?.reason, "candidate_unavailable");
        assert.match(unavailable?.detail ?? "", /readiness unverified/u);
        isConnected = true;
        now += 5000;
        const available = await candidate();
        assert.notEqual(available?.status, "excluded");
        assert.equal(available?.reason, null);
    } finally {
        ROUTING_POLICY.setManagedTransportReadiness(null);
    }
});
