import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { resolveDurationMs } from "@simulatorlife/autodev-core";
import {
    defaultOpencliEnsureDependencies,
    didEnsureOpencliProxy,
    OPENCLI_PROXY_LABEL,
    type OpencliEnsureDependencies,
    resolveOpencliEnsureOptions
} from "@simulatorlife/autodev-runtime/platform/opencli-ensure";

function dependencies(overrides: Partial<OpencliEnsureDependencies> = {}): OpencliEnsureDependencies {
    return {
        launchd: {
            isLoaded: () => false,
            kickstart: () => {},
            bootstrap: () => {}
        },
        probe: async () => false,
        sleep: async () => {},
        startFallback: () => {},
        ...overrides
    };
}

test("resolver derives the opencli launchd paths and finds the pinned opencli dependency", () => {
    const options = resolveOpencliEnsureOptions({
        HOME: "/home/test",
        CODEX_HOME: "/home/test/.codex"
    });
    assert.equal(options.label, OPENCLI_PROXY_LABEL);
    assert.equal(options.host, "127.0.0.1");
    assert.equal(options.port, 4004);
    assert.equal(options.readyTimeoutMs, 5000);
    assert.equal(options.launcher, "/home/test/.codex/hooks/run-autodev-opencli-proxy.sh");
    assert.equal(options.plist, "/home/test/Library/LaunchAgents/com.codex.opencli-proxy.plist");
    // opencli is a Runtime package dependency, so the lockfile install has it.
    assert.equal(options.available, true);
});

test("OpenCLI listener port, host, and readiness timeout use explicit defaults and strict bounds", () => {
    const defaults = resolveOpencliEnsureOptions({ HOME: "/home/test", CODEX_HOME: "/home/test/.codex" });
    const empty = resolveOpencliEnsureOptions({
        HOME: "/home/test",
        CODEX_HOME: "/home/test/.codex",
        CODEX_OPENCLI_PROXY_HOST: "",
        CODEX_OPENCLI_PROXY_PORT: "",
        CODEX_OPENCLI_READY_TIMEOUT_MS: ""
    });
    assert.equal(defaults.port, 4004);
    assert.equal(defaults.readyTimeoutMs, 5000);
    assert.equal(empty.host, "127.0.0.1");
    assert.equal(empty.port, 4004);
    assert.equal(empty.readyTimeoutMs, 5000);

    assert.equal(resolveOpencliEnsureOptions({ CODEX_OPENCLI_PROXY_PORT: "1" }).port, 1);
    assert.equal(resolveOpencliEnsureOptions({ CODEX_OPENCLI_PROXY_PORT: "65535" }).port, 65_535);
    for (const value of ["0", "65536", "4100abc", "0x1004", "+4100", "4100.5", "4.1e3", " 4100", "4100 "]) {
        assert.throws(() => resolveOpencliEnsureOptions({ CODEX_OPENCLI_PROXY_PORT: value }), RangeError, value);
    }

    assert.equal(resolveOpencliEnsureOptions({ CODEX_OPENCLI_PROXY_HOST: "[::1]" }).host, "::1");
    for (const host of ["https://localhost", "localhost:4100", "localhost/health", " badhost"]) {
        assert.throws(() => resolveOpencliEnsureOptions({ CODEX_OPENCLI_PROXY_HOST: host }), RangeError, host);
    }

    assert.equal(resolveOpencliEnsureOptions({ CODEX_OPENCLI_READY_TIMEOUT_MS: "0" }).readyTimeoutMs, 0);
    assert.equal(resolveOpencliEnsureOptions({ CODEX_OPENCLI_READY_TIMEOUT_MS: "2147483647" }).readyTimeoutMs, 2_147_483_647);
    for (const value of ["5000ms", "1.5", "1e3", "+10", "-1", "2147483648"]) {
        assert.throws(() => resolveOpencliEnsureOptions({ CODEX_OPENCLI_READY_TIMEOUT_MS: value }), RangeError, value);
    }
});

test("OpenCLI health probe formats raw IPv6 hosts in bracketed URLs", async () => {
    const options = resolveOpencliEnsureOptions({
        CODEX_OPENCLI_PROXY_HOST: "::1",
        CODEX_OPENCLI_PROXY_PORT: "4004"
    });
    let requestedUrl = "";
    const fetchMock = mock.method(globalThis, "fetch", async (input: unknown) => {
        requestedUrl = String(input);
        return new Response(null, { status: 204 });
    });
    try {
        assert.equal(await defaultOpencliEnsureDependencies(options).probe(), true);
    } finally {
        fetchMock.mock.restore();
    }
    assert.equal(requestedUrl, "http://[::1]:4004/health/liveliness");
});

test("an explicit OPENCLI_BIN that is not executable makes opencli unavailable", () => {
    const options = resolveOpencliEnsureOptions({
        HOME: "/home/test",
        OPENCLI_BIN: "/nonexistent/opencli"
    });
    assert.equal(options.available, false);
});

test("missing opencli is an optional no-op and a loaded agent is kickstarted", async () => {
    const unavailable = resolveOpencliEnsureOptions({
        HOME: "/home/test",
        OPENCLI_BIN: "/nonexistent/opencli"
    });
    assert.equal(await didEnsureOpencliProxy(unavailable, dependencies()), true);

    const calls: string[] = [];
    let probes = 0;
    const ready = await didEnsureOpencliProxy(
        { ...unavailable, available: true, readyTimeoutMs: resolveDurationMs(20, { name: "test OpenCLI timeout", fallback: 20, maximum: 1000 }) },
        dependencies({
            launchd: {
                isLoaded: () => true,
                kickstart: (label) => {
                    calls.push(`kickstart ${label}`);
                },
                bootstrap: () => {
                    calls.push("bootstrap");
                }
            },
            probe: async () => ++probes > 1
        })
    );
    assert.equal(ready, true);
    assert.deepEqual(calls, [`kickstart ${OPENCLI_PROXY_LABEL}`]);
});
