import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createKeyedSerialQueue, createSerialQueue } from "../src/shared/serial-queue.ts";

test("createSerialQueue runs operations one at a time in call order", async () => {
    const serialize = createSerialQueue();
    const events: string[] = [];
    let active = 0;
    let peak = 0;
    const operation = (name: string, milliseconds: number) => async () => {
        active += 1;
        peak = Math.max(peak, active);
        events.push(`start ${name}`);
        await delay(milliseconds);
        events.push(`end ${name}`);
        active -= 1;
        return name;
    };

    const results = await Promise.all([serialize(operation("a", 6)), serialize(operation("b", 1)), serialize(operation("c", 3))]);

    assert.deepEqual(results, ["a", "b", "c"]);
    assert.equal(peak, 1);
    assert.deepEqual(events, ["start a", "end a", "start b", "end b", "start c", "end c"]);
});

test("createSerialQueue waits for active and queued operations to finish", async () => {
    const serialize = createSerialQueue();
    const { promise: hold, resolve: release } = Promise.withResolvers<void>();
    let wasFirstFinished = false;
    const first = serialize(async () => {
        await hold;
        wasFirstFinished = true;
    });
    const second = serialize(async () => {
        assert.equal(wasFirstFinished, true);
    });
    const idlePromise = serialize.onIdle();
    const stillWaiting = Symbol("still-waiting");
    const idleState = await Promise.race([idlePromise, new Promise<typeof stillWaiting>((resolve) => setImmediate(() => resolve(stillWaiting)))]);
    assert.equal(idleState, stillWaiting);

    release();
    await Promise.all([first, second, idlePromise]);
});

test("createSerialQueue rejects only the failed caller and keeps serving the rest", async () => {
    const serialize = createSerialQueue();
    const failed = serialize(async () => {
        await delay(1);
        throw new Error("rollback restored the previous state");
    });
    const next = serialize(async () => "applied after the failure");

    await assert.rejects(failed, /rollback restored the previous state/u);
    assert.equal(await next, "applied after the failure");
    assert.equal(await serialize(async () => 42), 42);
});

test("separate serial queues do not wait on each other", async () => {
    const first = createSerialQueue();
    const second = createSerialQueue();
    const { promise: hold, resolve: release } = Promise.withResolvers<void>();
    const held = first(() => hold);

    assert.equal(await second(async () => "independent"), "independent");
    release();
    await held;
});

test("createKeyedSerialQueue serializes each key while independent keys proceed", async () => {
    const serialize = createKeyedSerialQueue();
    const { promise: hold, resolve: release } = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();
    const events: string[] = [];
    let isSecondStarted = false;

    const first = serialize("same", async () => {
        events.push("first:start");
        firstStarted.resolve();
        await hold;
        events.push("first:end");
        return "first";
    });
    await firstStarted.promise;

    const second = serialize("same", async () => {
        isSecondStarted = true;
        events.push("second");
        return "second";
    });
    const independent = serialize("other", async () => {
        events.push("other");
        return "other";
    });

    assert.equal(await independent, "other");
    assert.equal(isSecondStarted, false);
    release();

    assert.deepEqual(await Promise.all([first, second]), ["first", "second"]);
    assert.deepEqual(events, ["first:start", "other", "first:end", "second"]);
});

test("createKeyedSerialQueue reports a failed operation and continues that key", async () => {
    const serialize = createKeyedSerialQueue();
    const failure = new Error("repository write failed");

    await assert.rejects(
        serialize("finding", async () => {
            throw failure;
        }),
        (error) => error === failure
    );
    assert.equal(await serialize("finding", async () => "next revision"), "next revision");
});

test("createSerialQueue and createKeyedSerialQueue handle synchronous returns and throws", async () => {
    const serialize = createSerialQueue();
    const keyed = createKeyedSerialQueue();
    const boom = new Error("sync failure");

    assert.equal(await serialize(() => "sync ok"), "sync ok");
    await assert.rejects(
        serialize(() => {
            throw boom;
        }),
        (error) => error === boom
    );
    assert.equal(await serialize(() => "recovered"), "recovered");

    assert.equal(await keyed("k", () => 123), 123);
    await assert.rejects(
        keyed("k", () => {
            throw boom;
        }),
        (error) => error === boom
    );
    assert.equal(await keyed("k", () => 456), 456);
});
