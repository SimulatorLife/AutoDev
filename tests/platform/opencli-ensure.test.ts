import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { mock } from "node:test";

import { resolveDurationMs } from "@simulatorlife/autodev-core";
import {
    defaultOpencliEnsureDependencies,
    didEnsureOpencliProxy,
    OPENCLI_PROXY_LABEL,
    type OpencliEnsureDependencies,
    resolveOpencliEnsureOptions
} from "@simulatorlife/autodev-runtime/platform/opencli-ensure";

import { observed, unavailable as unobserved } from "../../runtime/src/shared/os-observation.ts";

function dependencies(overrides: Partial<OpencliEnsureDependencies> = {}): OpencliEnsureDependencies {
    return {
        launchd: {
            isLoaded: () => false,
            start: () => {},
            bootstrap: () => {}
        },
        probe: async () => false,
        observeListeners: () => observed([]),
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

test("missing opencli is an optional no-op and a loaded agent is started without replacing it", async () => {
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
                start: (label) => {
                    calls.push(`start ${label}`);
                },
                bootstrap: () => {
                    calls.push("bootstrap");
                }
            },
            probe: async () => ++probes > 1
        })
    );
    assert.equal(ready, true);
    assert.deepEqual(calls, [`start ${OPENCLI_PROXY_LABEL}`]);
});

test("an unhealthy service is never replaced or joined by a second copy", async (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "opencli-ensure-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const plist = path.join(directory, "service.plist");
    const launcher = path.join(directory, "launcher.sh");
    for (const file of [plist, launcher]) writeFileSync(file, "");
    const ensureOptions = {
        ...resolveOpencliEnsureOptions({ HOME: directory, CODEX_OPENCLI_READY_TIMEOUT_MS: "0" }),
        available: true,
        plist,
        launcher
    };
    const attempt = async (overrides: {
        isLoaded?: () => boolean;
        bootstrap?: () => void;
        observeListeners?: OpencliEnsureDependencies["observeListeners"];
    }): Promise<string[]> => {
        const calls: string[] = [];
        const isReady = await didEnsureOpencliProxy(
            ensureOptions,
            dependencies({
                launchd: {
                    isLoaded: overrides.isLoaded ?? (() => false),
                    start: () => {
                        calls.push("start");
                    },
                    bootstrap: () => {
                        calls.push("bootstrap");
                        overrides.bootstrap?.();
                    }
                },
                ...(overrides.observeListeners && { observeListeners: overrides.observeListeners }),
                startFallback: () => {
                    calls.push("fallback");
                }
            })
        );
        assert.equal(isReady, false);
        return calls;
    };
    const refuse = (): never => {
        throw new Error("launchd refused");
    };

    assert.deepEqual(await attempt({ observeListeners: () => observed([42]) }), []);
    assert.deepEqual(await attempt({ observeListeners: () => unobserved("timeout", "fixture") }), []);
    assert.deepEqual(await attempt({}), ["bootstrap"], "a slow bootstrap is not followed by a second copy");
    assert.deepEqual(await attempt({ bootstrap: refuse }), ["bootstrap", "fallback"]);
    let isLoaded = false;
    const refuseAfterLoading = (): never => {
        isLoaded = true;
        return refuse();
    };
    assert.deepEqual(await attempt({ isLoaded: () => isLoaded, bootstrap: refuseAfterLoading }), ["bootstrap"]);
});
