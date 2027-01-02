import "./support/isolate-autodev-state.ts";

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createQuotaPeriodicRead, QUOTA_READ_INTERVAL_MS } from "../src/router/quota-periodic-read.ts";
import { QUOTA_POLL, QuotaPoll } from "../src/router/quota-poll.ts";
import { SharedRouterStateServer } from "../src/router/shared-state-ipc.ts";
import { createWorkerPeriodicReads } from "../src/router/worker-periodic-reads.ts";

test("quota timer is single flight, cancels its own reader and waits before releasing ownership", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    let reads = 0;
    let receipts = 0;
    const owner = createQuotaPeriodicRead(
        new QuotaPoll(),
        () => {
            receipts += 1;
        },
        async (_poll, signal, accepted) => {
            reads += 1;
            entered.resolve(signal);
            await release.promise;
            // Deliberately late publication attempt from the injected dependency.
            accepted();
        }
    );
    owner.start();
    owner.start();
    const signal = await entered.promise;
    t.mock.timers.tick(QUOTA_READ_INTERVAL_MS * 3);
    await Promise.resolve();
    assert.equal(reads, 1, "even missed ticks during a live reader do not start another");
    owner.stop();
    assert.equal(signal.aborted, true);
    let isSettled = false;
    const closing = (async () => {
        await owner.settled();
        isSettled = true;
    })();
    await Promise.resolve();
    assert.equal(isSettled, false);
    release.resolve();
    await closing;
    assert.equal(isSettled, true);
    assert.equal(receipts, 0, "a cancelled receipt cannot be published");
    owner.start();
    t.mock.timers.tick(QUOTA_READ_INTERVAL_MS * 2);
    await Promise.resolve();
    assert.equal(reads, 1, "stopped owner cannot start again");
});

test("ingress closes only after its reader settles and the next authority restores its accepted quota", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ad-quota-owner-"));
    const options = { socketPath: path.join(root, "state.sock"), stateFile: () => path.join(root, "state.json") };
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const previous = new SharedRouterStateServer({
        ...options,
        quotaReader: async (poll, signal, accepted) => {
            const at = Date.now();
            const read = poll.beginRead(at);
            assert.ok(read);
            read.accept(
                {
                    generatedAt: new Date(at).toISOString(),
                    schemaVersion: 5,
                    providers: [
                        {
                            provider: "agy",
                            windows: [],
                            state: { status: "fresh", stale: false }
                        }
                    ]
                },
                at
            );
            accepted();
            entered.resolve(signal);
            await release.promise;
        }
    });
    const restored = new SharedRouterStateServer(options);
    try {
        await previous.listen();
        const signal = await entered.promise;
        const expected = previous.snapshot().persistedSections.quotaPoll;
        let isClosed = false;
        const closing = (async () => {
            await previous.close();
            isClosed = true;
        })();
        assert.equal(signal.aborted, true);
        await Promise.resolve();
        assert.equal(isClosed, false);
        release.resolve();
        await closing;
        assert.equal(isClosed, true);
        await restored.listen();
        assert.deepEqual(restored.snapshot().persistedSections.quotaPoll, expected);
    } finally {
        release.resolve();
        await previous.close();
        await restored.close();
        await rm(root, { recursive: true, force: true });
    }
});

test("a serving or draining managed worker never schedules the process-local quota collector", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const beginRead = t.mock.method(QUOTA_POLL, "beginRead", () => null);
    const managed = createWorkerPeriodicReads(() => assert.fail("managed quota publication"), false);
    const standalone = createWorkerPeriodicReads(() => assert.fail("empty quota publication"), true);
    try {
        managed.start();
        t.mock.timers.tick(QUOTA_READ_INTERVAL_MS * 2);
        assert.equal(beginRead.mock.callCount(), 0);
        standalone.start();
        assert.equal(beginRead.mock.callCount(), 1, "standalone worker still owns its own quota");
    } finally {
        managed.stop();
        standalone.stop();
        await Promise.all([managed.settled(), standalone.settled()]);
    }
});
