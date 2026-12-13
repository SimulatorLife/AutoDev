import assert from "node:assert/strict";
import test from "node:test";

import type { UsageFilterSelection } from "@simulatorlife/autodev-core";
import { USAGE_WIDGET_IDS } from "@simulatorlife/autodev-data/usage";

import type { ConsoleUsageResult } from "../src/lib/server/openlit-usage.ts";
import {
    clearUsageTelemetryCacheForTests,
    peekUsageTelemetry,
    readUsageTelemetry,
    readUsageTelemetryWithTimestamp,
    USAGE_TELEMETRY_TTL_MS,
    usageTelemetryCacheKey
} from "../src/lib/server/usage-telemetry.ts";

const SELECTION: UsageFilterSelection = { range: "24H", values: {} };

/**
A read that answers with a snapshot the test can recognise.

The Console's Usage reads are expensive because of the fan-out behind
them, so the thing under test here is how many times that fan-out is
asked for. A loader that counts its calls answers that question
directly.
*/
function countingLoader(
    calls: { count: number },
    kind: "ok" | "unreachable" = "ok"
): (selection: UsageFilterSelection) => Promise<ConsoleUsageResult> {
    return async () => {
        calls.count += 1;
        if (kind === "unreachable") return { kind: "unreachable" };
        return { kind: "ok", data: { marker: calls.count } as never };
    };
}

test("a second read inside the window is served from the cache", async () => {
    clearUsageTelemetryCacheForTests();
    const calls = { count: 0 };
    const load = countingLoader(calls);

    const first = await readUsageTelemetry(SELECTION, { load });
    const second = await readUsageTelemetry(SELECTION, { load });

    assert.equal(calls.count, 1, "the read happened once, not twice");
    assert.deepEqual(second, first, "the second caller got the first read's answer");
});

test("the window is five minutes", () => {
    assert.equal(USAGE_TELEMETRY_TTL_MS, 300_000);
});

test("two concurrent reads share one read", async () => {
    clearUsageTelemetryCacheForTests();
    const calls = { count: 0 };
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const load = async (_selection: UsageFilterSelection): Promise<ConsoleUsageResult> => {
        calls.count += 1;
        await gate;
        return { kind: "ok", data: { marker: calls.count } as never };
    };

    const both = Promise.all([readUsageTelemetry(SELECTION, { load }), readUsageTelemetry(SELECTION, { load })]);
    release();
    const [first, second] = await both;

    assert.equal(calls.count, 1, "the fan-out behind the read ran once for two concurrent callers");
    assert.deepEqual(first, second);
});

test("an expired entry is read again", async () => {
    clearUsageTelemetryCacheForTests();
    const calls = { count: 0 };
    const load = countingLoader(calls);
    let clock = 1000;
    const now = (): number => clock;

    await readUsageTelemetry(SELECTION, { load, now, ttlMs: 5000 });
    clock = 4000;
    await readUsageTelemetry(SELECTION, { load, now, ttlMs: 5000 });
    assert.equal(calls.count, 1, "the entry is still inside its window");

    clock = 6001;
    await readUsageTelemetry(SELECTION, { load, now, ttlMs: 5000 });
    assert.equal(calls.count, 2, "the entry past its window was read again");
});

test("a failed read is not cached", async () => {
    clearUsageTelemetryCacheForTests();
    const calls = { count: 0 };
    const load = countingLoader(calls, "unreachable");

    const first = await readUsageTelemetry(SELECTION, { load });
    const second = await readUsageTelemetry(SELECTION, { load });

    assert.equal(first.kind, "unreachable");
    assert.equal(second.kind, "unreachable");
    assert.equal(calls.count, 2, "the failure was not kept: a source that answers now must be read now");
});

test("concurrent callers share one failed read", async () => {
    clearUsageTelemetryCacheForTests();
    const calls = { count: 0 };
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const load = async (): Promise<ConsoleUsageResult> => {
        calls.count += 1;
        await gate;
        return { kind: "unreachable" };
    };

    const both = Promise.all([readUsageTelemetry(SELECTION, { load }), readUsageTelemetry(SELECTION, { load })]);
    release();
    const [first, second] = await both;

    assert.equal(calls.count, 1, "the failure was shared, not repeated");
    assert.equal(first.kind, "unreachable");
    assert.equal(second.kind, "unreachable");
});

test("the cache can be cleared for tests", async () => {
    clearUsageTelemetryCacheForTests();
    const calls = { count: 0 };
    const load = countingLoader(calls);

    await readUsageTelemetry(SELECTION, { load });
    clearUsageTelemetryCacheForTests();
    await readUsageTelemetry(SELECTION, { load });

    assert.equal(calls.count, 2, "the cleared entry was read again");
});

test("the cache key is the canonical form of the selection", () => {
    const one: UsageFilterSelection = {
        range: "7D",
        values: { provider: ["claude", "codex"] }
    };
    const other: UsageFilterSelection = {
        range: "7D",
        values: { provider: ["codex", "claude"] }
    };

    assert.equal(usageTelemetryCacheKey(one), usageTelemetryCacheKey(other), "the order of the values within one axis is not part of the question");
    assert.notEqual(
        usageTelemetryCacheKey(one),
        usageTelemetryCacheKey({
            range: "24H",
            values: { provider: ["claude", "codex"] }
        }),
        "a different window is a different question"
    );
    assert.notEqual(
        usageTelemetryCacheKey(one),
        usageTelemetryCacheKey({
            range: "7D",
            values: { provider: ["claude", "codex"], workspace: ["a/b"] }
        }),
        "a different axis is a different question"
    );
});

test("two different selections are read separately", async () => {
    clearUsageTelemetryCacheForTests();
    const calls = { count: 0 };
    const load = countingLoader(calls);

    await readUsageTelemetry(SELECTION, { load });
    await readUsageTelemetry({ range: "7D", values: { provider: ["claude"] } }, { load });

    assert.equal(calls.count, 2);
});

test("readUsageTelemetryWithTimestamp records observedAt and supports forceRefresh", async () => {
    clearUsageTelemetryCacheForTests();
    const calls = { count: 0 };
    const load = countingLoader(calls);
    let clock = Date.parse("2026-11-27T12:00:00.000Z");
    const now = (): number => clock;

    const first = await readUsageTelemetryWithTimestamp(SELECTION, { load, now });
    assert.equal(first.observedAt, "2026-11-27T12:00:00.000Z");

    clock += 30_000;
    const cached = await readUsageTelemetryWithTimestamp(SELECTION, {
        load,
        now
    });
    assert.equal(cached.observedAt, "2026-11-27T12:00:00.000Z");
    assert.equal(calls.count, 1);

    const forced = await readUsageTelemetryWithTimestamp(SELECTION, {
        load,
        now,
        forceRefresh: true
    });
    assert.equal(forced.observedAt, "2026-11-27T12:00:30.000Z");
    assert.equal(calls.count, 2);
});

test("a peek never waits: it answers from the cache or starts the read the next caller shares", async () => {
    clearUsageTelemetryCacheForTests();
    const calls = { count: 0 };
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const load = async (_selection: UsageFilterSelection): Promise<ConsoleUsageResult> => {
        calls.count += 1;
        await gate;
        return { kind: "ok", data: { marker: calls.count } as never };
    };
    let clock = 1000;
    const now = (): number => clock;

    assert.equal(peekUsageTelemetry(SELECTION, { load, now }), null, "a cold cache is pending, not an answer");
    assert.equal(calls.count, 1, "the peek started the read");
    assert.equal(peekUsageTelemetry(SELECTION, { load, now }), null, "a running read is still pending");
    const shared = readUsageTelemetryWithTimestamp(SELECTION, { load, now });
    release();
    const snapshot = await shared;
    assert.equal(calls.count, 1, "the browser's read shared the read the peek started");

    assert.deepEqual(peekUsageTelemetry(SELECTION, { load, now }), {
        data: { marker: 1 },
        observedAt: snapshot.observedAt
    });
    clock += 300_000;
    assert.equal(peekUsageTelemetry(SELECTION, { load, now }), null, "an expired entry is pending again");
    assert.equal(calls.count, 2);
});

test("a peek whose read fails reports nothing and leaves no unhandled rejection", async () => {
    clearUsageTelemetryCacheForTests();
    const calls = { count: 0 };
    const load = countingLoader(calls, "unreachable");

    assert.equal(peekUsageTelemetry(SELECTION, { load }), null);
    await readUsageTelemetry(SELECTION, { load });
    assert.equal(peekUsageTelemetry(SELECTION, { load }), null, "a failure is not cached, so the next peek reads again");
    assert.equal(calls.count, 2);

    const throwing = async (): Promise<ConsoleUsageResult> => {
        throw new Error("store fell over");
    };
    assert.equal(peekUsageTelemetry({ range: "7D", values: {} }, { load: throwing }), null);
    await new Promise((resolve) => setImmediate(resolve));
});

/**
The Console's own Usage read asks the Runtime what it observes.

A count panel reads the same aggregate whether the event never happened or
the producer never published the signal, so the Runtime's declaration is
what separates them. The read below serves both services: the Runtime
projection and the Usage snapshot.
*/
test("the Console's Usage read honours the Runtime's observation declaration", async () => {
    clearUsageTelemetryCacheForTests();
    const previousFetch = fetch;
    const previousControlToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousControlUrl = process.env.AUTODEV_CONTROL_API_BASE_URL;
    const previousUsageToken = process.env.AUTODEV_OPENLIT_USAGE_TOKEN;
    const previousUsageUrl = process.env.AUTODEV_OPENLIT_USAGE_URL;
    process.env.AUTODEV_CONTROL_API_TOKEN = "control-token";
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
    process.env.AUTODEV_OPENLIT_USAGE_TOKEN = "usage-token";
    process.env.AUTODEV_OPENLIT_USAGE_URL = "http://127.0.0.1:3000";
    const mockedFetch = async (input: string | URL | Request) => {
        const url = String(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (new URL(url).pathname === "/control/operations/get-runtime-status") {
            return Response.json({
                ok: true,
                data: {
                    schema: "autodev-control-runtime-v3",
                    routerInstanceId: "router-test",
                    lifecycle: { state: "ready", draining: false, changedAt: "2026-11-27T08:00:00Z", activeResponseRequests: 0 },
                    concurrency: {},
                    inFlightRequestCount: 0,
                    liveAgents: null,
                    liveSessions: null,
                    telemetry: {
                        signals: [{ id: "context-compaction", availability: "not-published", reason: "The agent owns its context." }]
                    }
                }
            });
        }
        return Response.json({
            schema: "autodev-openlit-usage-v7",
            widgets: USAGE_WIDGET_IDS.map((id) => ({
                key: id,
                querySucceeded: true,
                observed: true,
                partial: false,
                rows: id === "context-compactions" ? [{ compactions: "0" }] : [],
                ...(id === "context-compactions" && { valuePath: "0.compactions" })
            })),
            filterOptions: {
                workspace: { supported: true, values: [] },
                provider: { supported: true, values: [] },
                model: { supported: true, values: [] },
                agent: { supported: true, values: [] },
                skill: { supported: true, values: [] }
            },
            traceList: { kind: "not-applicable", reason: "skill-filter" }
        });
    };
    Object.defineProperty(globalThis, "fetch", { value: mockedFetch, configurable: true, writable: true });
    try {
        const result = await readUsageTelemetry(SELECTION);
        assert.equal(result.kind, "ok");
        if (result.kind !== "ok") return;
        // The Usage service answered with an observed zero. The Runtime
        // declares that it publishes no compaction signal, so the zero is not
        // a measurement.
        assert.equal(result.data.metrics.contextCompactions, null);
        const compaction = result.data.metrics.unobservedSignals.find((entry) => entry.signal === "context-compaction");
        assert.deepEqual(compaction, { signal: "context-compaction", reason: "The agent owns its context." });
    } finally {
        Object.defineProperty(globalThis, "fetch", { value: previousFetch, configurable: true, writable: true });
        if (previousControlToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousControlToken;
        if (previousControlUrl === undefined) delete process.env.AUTODEV_CONTROL_API_BASE_URL;
        else process.env.AUTODEV_CONTROL_API_BASE_URL = previousControlUrl;
        if (previousUsageToken === undefined) delete process.env.AUTODEV_OPENLIT_USAGE_TOKEN;
        else process.env.AUTODEV_OPENLIT_USAGE_TOKEN = previousUsageToken;
        if (previousUsageUrl === undefined) delete process.env.AUTODEV_OPENLIT_USAGE_URL;
        else process.env.AUTODEV_OPENLIT_USAGE_URL = previousUsageUrl;
        clearUsageTelemetryCacheForTests();
    }
});
