import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import type { HostCounters } from "../src/shared/host-pressure/host-pressure.ts";
import { HostPressureMonitor } from "../src/shared/host-pressure/host-pressure-monitor.ts";

function counters(user: number, idle: number, available: number): HostCounters {
    return {
        platform: "linux",
        cpu: [{ user, idle, nice: 0, irq: 0, sys: 0 }],
        memInfo: `MemAvailable: ${available} kB`,
        vmStat: "pswpin 2\npswpout 2",
        cpuPressure: undefined,
        memoryPressure: null
    };
}

function fixture(collect: (signal: AbortSignal) => Promise<HostCounters | null>) {
    let time = 0;
    let wall = 0;
    let timer: { callback: () => void } | null = null;
    const scheduled: number[] = [];
    const monitor = new HostPressureMonitor({
        collect,
        monotonicNow: () => time,
        wallNow: () => wall,
        publisherInstanceId: "fixture-ingress",
        schedule: (callback, delayMs) => {
            assert.equal(timer, null, "at most one sample timer may exist");
            const current = { callback };
            timer = current;
            scheduled.push(delayMs);
            return () => {
                if (timer === current) timer = null;
            };
        }
    });
    return {
        monitor,
        scheduled,
        advance: (ms: number) => {
            time += ms;
            wall += ms;
        },
        setWall: (ms: number) => {
            wall = ms;
        },
        runTimer() {
            assert.ok(timer);
            const current = timer;
            timer = null;
            current.callback();
        }
    };
}

test("one ingress owner samples without awaiting readiness; reads never trigger collection or overlapping work", async () => {
    const first = Promise.withResolvers<HostCounters>();
    const second = Promise.withResolvers<HostCounters>();
    const calls: AbortSignal[] = [];
    const { monitor, scheduled, advance, runTimer } = fixture((signal) => {
        calls.push(signal);
        return calls.length === 1 ? first.promise : second.promise;
    });

    monitor.start();
    monitor.start();
    assert.deepEqual(scheduled, [0]);
    assert.equal(monitor.read(), null);
    assert.equal(calls.length, 0);
    runTimer();
    await nextTurn();
    assert.equal(calls.length, 1);
    advance(50);
    assert.equal(monitor.read(), null);
    assert.deepEqual(scheduled, [0], "no timer while collection still owns resources");
    first.resolve(counters(100, 100, 200));
    await nextTurn();
    assert.deepEqual(scheduled, [0, 10_000]);
    const initial = monitor.read();
    assert.ok(initial);
    assert.equal(initial.scope, "host");
    assert.equal(initial.publisherInstanceId, "fixture-ingress");
    assert.equal(initial.sequence, 1);
    assert.equal(initial.observedAt, new Date(50).toISOString());
    assert.equal(initial.sampleDurationMs, 50);
    assert.deepEqual(initial.snapshot.cpuBusyFraction, { status: "unknown" });
    assert.deepEqual(monitor.read(), initial);
    assert.equal(calls.length, 1);

    advance(10_000);
    runTimer();
    await nextTurn();
    second.resolve(counters(150, 150, 300));
    await nextTurn();
    assert.equal(calls.length, 2);
    assert.deepEqual(scheduled, [0, 10_000, 10_000]);
    assert.equal(monitor.read()?.sequence, 2);
    assert.deepEqual(monitor.read()?.snapshot.cpuBusyFraction, { status: "observed", value: 0.5 });
    await monitor.stop();
    assert.equal(monitor.read(), null);
    assert.equal(calls[0]?.aborted, true);
    assert.equal(calls[1]?.aborted, true);
});

test("failed and over-age acquisitions do not renew old evidence; freshness uses monotonic time", async () => {
    const first = Promise.withResolvers<HostCounters>();
    const late = Promise.withResolvers<HostCounters>();
    let calls = 0;
    const { monitor, advance, runTimer, setWall } = fixture(() => {
        calls += 1;
        if (calls === 1) return first.promise;
        if (calls === 2) return late.promise;
        return Promise.reject(new Error("synthetic collector failure"));
    });
    monitor.start();
    runTimer();
    await nextTurn();
    first.resolve(counters(100, 100, 200));
    await nextTurn();
    const initial = monitor.read();
    assert.ok(initial);

    advance(10_000);
    runTimer();
    await nextTurn();
    advance(2001);
    late.resolve(counters(200, 200, 900));
    await nextTurn();
    assert.deepEqual(monitor.read(), initial, "over-age acquisition is never marked current");

    advance(10_000);
    runTimer();
    await nextTurn();
    assert.deepEqual(monitor.read(), initial, "failure does not advance observation sequence");
    setWall(-10_000);
    advance(10_000);
    const stale = monitor.read();
    assert.equal(stale?.sequence, 1);
    assert.equal(stale?.observedAt, initial.observedAt);
    assert.deepEqual(stale?.snapshot.memoryAvailableBytes, { status: "stale" });
    assert.deepEqual(stale?.snapshot.cpuStallFraction, { status: "unsupported" });
    await monitor.stop();
});

test("stop revokes publication immediately and waits for the admitted acquisition's cleanup", async () => {
    const collected = Promise.withResolvers<HostCounters>();
    const signals: AbortSignal[] = [];
    const { monitor, scheduled, runTimer } = fixture((ownedSignal) => {
        signals.push(ownedSignal);
        return collected.promise;
    });
    monitor.start();
    runTimer();
    await nextTurn();
    assert.equal(signals.length, 1);
    let isStopped = false;
    const stop = async () => {
        await monitor.stop();
        isStopped = true;
    };
    const stopping = stop();
    await nextTurn();
    assert.equal(isStopped, false);
    assert.equal(signals[0]?.aborted, true);
    collected.resolve(counters(100, 100, 200));
    await stopping;
    monitor.start();
    assert.equal(monitor.read(), null);
    assert.deepEqual(scheduled, [0], "no late publication or follow-up timer after stop");
});

test("stop before dispatch cancels the first timer without starting an OS acquisition", async () => {
    let calls = 0;
    const { monitor, scheduled } = fixture(async () => {
        calls += 1;
        return counters(100, 100, 200);
    });
    monitor.start();
    await monitor.stop();
    monitor.start();
    await nextTurn();
    assert.equal(calls, 0);
    assert.equal(monitor.read(), null);
    assert.deepEqual(scheduled, [0]);
});

test("observer timer failure does not fail ingress startup or invent an observation", async () => {
    const monitor = new HostPressureMonitor({
        collect: async () => {
            throw new Error("must not collect without the timer");
        },
        schedule: () => {
            throw new Error("synthetic timer failure");
        }
    });
    assert.doesNotThrow(() => monitor.start());
    assert.equal(monitor.read(), null);
    await monitor.stop();
});
