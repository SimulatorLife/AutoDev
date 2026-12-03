import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { withClickHouseConnectionRetry } from "../../src/clickhouse/retry.ts";

test("ClickHouse transport retries wait for each linear backoff", async (context) => {
    const { timers } = context.mock;
    timers.enable({ apis: ["setTimeout"] });
    const reset = new Error("Connection reset", {
        cause: { code: "ECONNRESET" }
    });
    const attempts: number[] = [];
    const result = withClickHouseConnectionRetry(
        async (attempt) => {
            attempts.push(attempt);
            if (attempt < 2) throw reset;
            return "connected";
        },
        { baseDelayMs: 20 }
    );

    // Let each attempt settle so its retry timer has been scheduled.
    await setImmediate();
    timers.tick(19);
    await setImmediate();
    assert.deepEqual(attempts, [0]);
    timers.tick(1);
    await setImmediate();
    assert.deepEqual(attempts, [0, 1]);

    timers.tick(39);
    await setImmediate();
    assert.deepEqual(attempts, [0, 1]);
    timers.tick(1);
    await setImmediate();
    assert.deepEqual(attempts, [0, 1, 2]);
    assert.equal(await result, "connected");
});

test("a failure that is not a transport error is surfaced at once", async () => {
    const failure = new Error("Statement failed", { cause: { code: "ENOENT" } });
    let attempts = 0;
    await assert.rejects(
        withClickHouseConnectionRetry(async () => {
            attempts += 1;
            throw failure;
        }),
        (error: unknown) => error === failure
    );
    assert.equal(attempts, 1);
});

test("the retries are exhausted and the last failure is surfaced", async () => {
    const reset = new Error("Connection reset", {
        cause: { code: "ECONNRESET" }
    });
    let attempts = 0;
    await assert.rejects(
        withClickHouseConnectionRetry(
            async () => {
                attempts += 1;
                throw reset;
            },
            { maxRetries: 2, baseDelayMs: 1 }
        ),
        (error: unknown) => error === reset
    );
    assert.equal(attempts, 3);
});
