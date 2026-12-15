import assert from "node:assert/strict";
import test from "node:test";

import type { UsageFilterSelection, UsageSnapshot } from "@simulatorlife/autodev-core";
import type { OpenLITUsageResult } from "@simulatorlife/autodev-data/usage";

import {
    createUsageOperationDefinition,
    USAGE_TELEMETRY_TTL_MS,
    UsageTelemetryReader,
    usageOperationOptionsSchema,
    usageOperationResponseSchema
} from "../src/operations/usage.ts";

const selection: UsageFilterSelection = {
    range: "7D",
    values: { provider: ["openai"] }
};

const successfulRead: OpenLITUsageResult = {
    kind: "ok",
    data: {} as UsageSnapshot
};

function deferred<T>(): {
    readonly promise: Promise<T>;
    readonly resolve: (value: T) => void;
} {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

test("get-usage defaults range, filters, and wait behavior from its canonical schema", () => {
    const options = usageOperationOptionsSchema.parse({
        scope: "dashboard-refresh",
        range: "not-a-range"
    });

    assert.equal(options.range, "24H");
    assert.equal(options.waitForResult, true);
    assert.deepEqual(options.workspace, []);
    assert.deepEqual(options.provider, []);
    assert.equal(USAGE_TELEMETRY_TTL_MS, 300_000);
});

test("get-usage validates provider identity and tool date bounds", () => {
    assert.equal(
        usageOperationOptionsSchema.safeParse({
            scope: "provider-usage",
            provider: ["invalid provider"]
        }).success,
        false
    );
    assert.equal(
        usageOperationOptionsSchema.safeParse({
            scope: "provider-usage",
            provider: ["p".repeat(129)]
        }).success,
        false
    );
    assert.equal(
        usageOperationOptionsSchema.safeParse({
            scope: "tool-usage",
            startDate: "2026-12-1",
            endDate: "2026-12-01"
        }).success,
        false
    );
    assert.equal(
        usageOperationOptionsSchema.safeParse({
            scope: "tool-usage",
            startDate: "2026-12-01",
            endDate: "2026-12-31"
        }).success,
        true
    );
});

test("get-usage returns a schema-valid unavailable envelope for an OpenLIT source failure", async () => {
    const reader = new UsageTelemetryReader(
        async () => ({ kind: "unreachable" }),
        () => Date.parse("2026-12-14T12:00:00.000Z")
    );
    const operation = createUsageOperationDefinition({ reader, now: () => Date.parse("2026-12-14T12:00:00.000Z") });
    const options = usageOperationOptionsSchema.parse({ scope: "snapshot" });

    const result = await operation.run({ options });

    assert.equal(usageOperationResponseSchema.safeParse(result).success, true);
    if (result.scope !== "snapshot" || result.status !== "error") {
        assert.fail("an unavailable OpenLIT snapshot returns the canonical snapshot error envelope");
    }
    assert.equal(result.failureCode, "autodev_openlit_usage_unreachable");
    assert.match(result.failureMessage, /configured OpenLIT Usage endpoint/u);
    assert.doesNotMatch(JSON.stringify(result), /usage-page-test-token|secret-value/u);
});

test("UsageTelemetryReader deduplicates concurrent reads and caches success for five minutes", async () => {
    let now = 1_000;
    let loads = 0;
    const gate = deferred<void>();
    const reader = new UsageTelemetryReader(
        async () => {
            loads += 1;
            if (loads === 1) await gate.promise;
            return successfulRead;
        },
        () => now
    );

    const first = reader.read(selection);
    const second = reader.read(selection);
    await Promise.resolve();
    assert.equal(loads, 1, "concurrent readers share one source query");

    gate.resolve();
    const [firstSnapshot, secondSnapshot] = await Promise.all([first, second]);
    assert.deepEqual(firstSnapshot, secondSnapshot);

    await reader.read(selection);
    assert.equal(loads, 1, "a successful query is served from the process reader cache");

    now += USAGE_TELEMETRY_TTL_MS;
    await reader.read(selection);
    assert.equal(loads, 2, "the successful cache entry expires at five minutes");
});

test("get-usage propagates Incur request cancellation to the shared telemetry read", async () => {
    let observedSignal: AbortSignal | undefined;
    const reader = new UsageTelemetryReader(
        (_selection, signal) =>
            new Promise((_resolve, reject) => {
                observedSignal = signal;
                signal.addEventListener("abort", () => reject(signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" })), {
                    once: true
                });
            })
    );
    const operation = createUsageOperationDefinition({ reader });
    const options = usageOperationOptionsSchema.parse({ scope: "dashboard-read" });
    const controller = new AbortController();
    const request = new Request("http://runtime.test/control/operations/get-usage", { signal: controller.signal });

    const result = operation.run({ options, request });
    await Promise.resolve();
    controller.abort();

    await assert.rejects(result, (error: unknown) => error instanceof Error && error.name === "AbortError");
    assert.ok(observedSignal?.aborted, "the handler forwards the Incur request signal to the source reader");
});
