import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { fetchRouterStatus, getRouterStatusSource, setRouterStatusSource } from "../src/router/status-client.ts";

test("router status client rejects malformed client-address ports before fetching", async () => {
    const previousSource = getRouterStatusSource();
    let fetches = 0;
    setRouterStatusSource(null);
    const fetchMock = mock.method(globalThis, "fetch", async () => {
        fetches += 1;
        throw new Error("unexpected fetch");
    });

    try {
        await assert.rejects(fetchRouterStatus({ CODEX_MODEL_ROUTER_PORT: "4100abc" }), /CODEX_MODEL_ROUTER_PORT must be a whole decimal number/u);
        await assert.rejects(fetchRouterStatus({ CODEX_MODEL_ROUTER_PORT: "0" }), /no in-process source for this dynamically bound worker/u);
        assert.equal(fetches, 0);
    } finally {
        fetchMock.mock.restore();
        setRouterStatusSource(previousSource);
    }
});

test("router status client formats a configured IPv6 endpoint", async () => {
    const previousSource = getRouterStatusSource();
    let observedEndpoint = "";
    setRouterStatusSource(null);
    const fetchMock = mock.method(globalThis, "fetch", async (input: unknown) => {
        observedEndpoint = String(input);
        throw new Error("fixture offline");
    });

    try {
        await assert.rejects(
            fetchRouterStatus({ CODEX_MODEL_ROUTER_HOST: "[::1]", CODEX_MODEL_ROUTER_PORT: "4100" }),
            /Unable to reach router status endpoint/u
        );
        assert.equal(observedEndpoint, "http://[::1]:4100/status");
    } finally {
        fetchMock.mock.restore();
        setRouterStatusSource(previousSource);
    }
});
