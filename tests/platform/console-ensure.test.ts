import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { resolveDurationMs, resolveServiceHost, resolveServicePort } from "@simulatorlife/autodev-core";
// console-ensure runs as a script entrypoint (scripts/ensure-autodev-console.sh
// dispatches to it), so it is deliberately absent from the platform barrel.
import {
    type ConsoleEnsureDependencies,
    type ConsoleEnsureOptions,
    ensureConsole,
    resolveConsoleEnsureOptions,
    resolveConsolePort
} from "@simulatorlife/autodev-runtime/platform/console-ensure";

function options(overrides: Partial<ConsoleEnsureOptions> = {}): ConsoleEnsureOptions {
    return {
        host: resolveServiceHost("127.0.0.1", "127.0.0.1", "test console host"),
        port: resolveServicePort(3300, {
            kind: "listener",
            name: "test console port",
            fallback: 3300,
            minimum: 1,
            maximum: 65_535
        }),
        label: "com.codex.autodev-console",
        plist: "/tmp/console.plist",
        launcher: "/tmp/console.sh",
        nodeBin: "/usr/bin/node",
        readyTimeoutMs: resolveDurationMs(20, { name: "test console timeout", fallback: 20, maximum: 1000 }),
        logPath: "/tmp/console.log",
        ...overrides
    };
}

function dependencies(overrides: Partial<ConsoleEnsureDependencies> = {}): ConsoleEnsureDependencies {
    let isLoaded = false;
    return {
        launchd: {
            isLoaded: () => isLoaded,
            kickstart: () => {
                isLoaded = true;
            },
            bootstrap: () => {
                isLoaded = true;
            }
        },
        launchdAvailable: () => true,
        probe: async () => false,
        sleep: async () => {},
        plistExists: () => false,
        launcherExists: () => true,
        startFallback: () => {},
        ...overrides
    };
}

test("resolver derives the Console LaunchAgent and runtime paths", () => {
    const result = resolveConsoleEnsureOptions({
        HOME: "/home/test",
        CODEX_HOME: "/home/test/.codex",
        AUTODEV_CONSOLE_PORT: "4400"
    });
    assert.equal(result.host, "127.0.0.1");
    assert.equal(result.port, 4400);
    assert.equal(result.readyTimeoutMs, 5000);
    assert.equal(result.nodeBin, process.execPath);
    assert.equal(result.plist, "/home/test/Library/LaunchAgents/com.codex.autodev-console.plist");
    assert.equal(result.launcher, "/home/test/.codex/hooks/run-autodev-console.sh");
    assert.equal(result.logPath, "/home/test/.codex/run/autodev-console.fallback.log");
});

test("Console listener port and readiness timeout use explicit defaults and strict bounds", () => {
    const defaults = resolveConsoleEnsureOptions({ HOME: "/home/test", CODEX_HOME: "/home/test/.codex" });
    const empty = resolveConsoleEnsureOptions({
        HOME: "/home/test",
        CODEX_HOME: "/home/test/.codex",
        AUTODEV_CONSOLE_PORT: "",
        AUTODEV_CONSOLE_READY_TIMEOUT_MS: ""
    });
    assert.equal(defaults.port, 3300);
    assert.equal(defaults.readyTimeoutMs, 5000);
    assert.equal(empty.port, 3300);
    assert.equal(empty.readyTimeoutMs, 5000);

    assert.equal(resolveConsolePort("1"), 1);
    assert.equal(resolveConsolePort("65535"), 65_535);
    assert.throws(() => resolveConsolePort("0"), RangeError);
    assert.throws(() => resolveConsolePort("65536"), RangeError);
    for (const value of ["4100abc", "0x1004", "+4100", "4100.5", "4.1e3", " 4100", "4100 "]) {
        assert.throws(() => resolveConsolePort(value), RangeError, value);
    }

    assert.equal(resolveConsoleEnsureOptions({ AUTODEV_CONSOLE_READY_TIMEOUT_MS: "0" }).readyTimeoutMs, 0);
    assert.equal(resolveConsoleEnsureOptions({ AUTODEV_CONSOLE_READY_TIMEOUT_MS: "2147483647" }).readyTimeoutMs, 2_147_483_647);
    for (const value of ["5000ms", "1.5", "1e3", "+10", "-1", "2147483648"]) {
        assert.throws(() => resolveConsoleEnsureOptions({ AUTODEV_CONSOLE_READY_TIMEOUT_MS: value }), RangeError, value);
    }
});

test("Console default health probe uses the formatted service endpoint URL", async () => {
    let requestedUrl = "";
    const fetchMock = mock.method(globalThis, "fetch", async (input: unknown) => {
        requestedUrl = String(input);
        return new Response(null, { status: 204 });
    });
    try {
        assert.equal(await ensureConsole(resolveConsoleEnsureOptions({ HOME: "/home/test" })), 0);
    } finally {
        fetchMock.mock.restore();
    }
    assert.equal(requestedUrl, "http://127.0.0.1:3300/api/health");
});

test("a healthy Console is left untouched", async () => {
    let isStarted = false;
    const status = await ensureConsole(
        options(),
        dependencies({
            probe: async () => true,
            startFallback: () => {
                isStarted = true;
            }
        })
    );
    assert.equal(status, 0);
    assert.equal(isStarted, false);
});

test("the fallback launcher is awaited through the shared readiness wait", async () => {
    // Console now shares didWaitForProbe, which takes a timeout rather than a
    // pre-computed deadline. Passing a deadline where a timeout is expected would
    // place the deadline in the past and fail every Console start instantly, so
    // a launcher that becomes ready must still be observed.
    const calls: string[] = [];
    const status = await ensureConsole(
        options({ readyTimeoutMs: resolveDurationMs(1000, { name: "test console timeout", fallback: 1000, maximum: 1000 }) }),
        dependencies({
            launchdAvailable: () => false,
            probe: (() => {
                let count = 0;
                return async () => ++count > 1;
            })(),
            startFallback: (launcher, logPath) => {
                calls.push(`${launcher}:${logPath}`);
            }
        })
    );
    assert.equal(status, 0);
    assert.deepEqual(calls, ["/tmp/console.sh:/tmp/console.log"]);
});

test("a Console that never becomes ready fails only after its timeout", async () => {
    const started = Date.now();
    const status = await ensureConsole(
        options({ readyTimeoutMs: resolveDurationMs(40, { name: "test console timeout", fallback: 40, maximum: 1000 }) }),
        dependencies({ launchdAvailable: () => false, probe: async () => false })
    );
    assert.equal(status, 1);
    assert.ok(Date.now() - started >= 35, "the readiness wait must consume its timeout before reporting failure");
});
