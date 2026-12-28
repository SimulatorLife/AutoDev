import assert from "node:assert/strict";
import test from "node:test";

import { HostPressureSampler } from "../src/shared/host-pressure/host-pressure.ts";

function clock() {
    let time = 0;
    return {
        now: () => time,
        advance: (ms: number) => {
            time += ms;
        }
    };
}

function cpu(user: number, idle: number, sys = 0) {
    return [{ user, idle, sys, nice: 0, irq: 0 }];
}

function mac(swapIn: number, swapOut: number, pageBytes = 16_384) {
    return [
        `Mach Virtual Memory Statistics: (page size of ${pageBytes} bytes)`,
        "Pages free:                                 120.",
        "Pages occupied by compressor:               300.",
        `Swapins:                                    ${swapIn}.`,
        `Swapouts:                                   ${swapOut}.`
    ].join("\n");
}

function psi(some: number, full: number) {
    return `some avg10=0.10 avg60=0.00 avg300=0.00 total=${some}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=${full}\n`;
}

function linux(swapIn: number, swapOut: number, available: number, inputCpu = cpu(100, 100)) {
    return {
        platform: "linux" as const,
        cpu: inputCpu,
        memInfo: `MemFree:     1 kB\nMemAvailable:       ${available} kB\n`,
        vmStat: `pswpin ${swapIn}\npswpout ${swapOut}\n`,
        cpuPressure: psi(500_000, 0),
        memoryPressure: psi(100_000, 40_000)
    };
}

const observed = (value: number) => ({ status: "observed", value });
const unknown = { status: "unknown" };
const unsupported = { status: "unsupported" };

test("macOS reports measured gauges and interval deltas without inventing available memory", () => {
    const timer = clock();
    const sampler = new HostPressureSampler(timer.now);
    assert.equal(sampler.read(), null);
    const initial = sampler.observe({ platform: "darwin", cpu: cpu(100, 100), vmStat: mac(10, 20) });
    assert.deepEqual(initial.cpuBusyFraction, unknown);
    assert.deepEqual(initial.swapInPagesPerSecond, unknown);
    assert.deepEqual(initial.memoryAvailableBytes, unsupported);
    assert.deepEqual(initial.memoryFreeBytes, observed(120 * 16_384));
    assert.deepEqual(initial.memoryCompressedBytes, observed(300 * 16_384));
    assert.deepEqual(initial.memoryStallFraction, unsupported);
    timer.advance(2000);
    const result = sampler.observe({ platform: "darwin", cpu: cpu(220, 150, 30), vmStat: mac(110, 60) });
    assert.deepEqual(result.cpuBusyFraction, observed(0.75));
    assert.deepEqual(result.swapInPagesPerSecond, observed(50));
    assert.deepEqual(result.swapOutPagesPerSecond, observed(20));
    assert.deepEqual(result.swapInBytesPerSecond, observed(819_200));
    assert.deepEqual(result.swapOutBytesPerSecond, observed(327_680));
});

test("Linux reports MemAvailable, page rates and observed CPU/memory stall fractions, not guessed swap byte rates", () => {
    const timer = clock();
    const sampler = new HostPressureSampler(timer.now);
    sampler.observe(linux(150, 200, 900));
    timer.advance(2000);
    const result = sampler.observe({
        ...linux(170, 200, 800, cpu(120, 180)),
        cpuPressure: psi(900_000, 0),
        memoryPressure: psi(700_000, 240_000)
    });
    assert.deepEqual(result.cpuBusyFraction, observed(0.2));
    assert.deepEqual(result.memoryAvailableBytes, observed(819_200));
    assert.deepEqual(result.memoryFreeBytes, unsupported);
    assert.deepEqual(result.swapInPagesPerSecond, observed(10));
    assert.deepEqual(result.swapOutPagesPerSecond, observed(0));
    assert.deepEqual(result.swapInBytesPerSecond, unknown);
    assert.deepEqual(result.cpuStallFraction, observed(0.2));
    assert.deepEqual(result.memoryStallFraction, observed(0.3));
    assert.deepEqual(result.memoryFullStallFraction, observed(0.1));
});

test("a missing, reset or unsupported signal cannot borrow another signal's coverage or an old baseline", () => {
    const timer = clock();
    const sampler = new HostPressureSampler(timer.now);
    sampler.observe(linux(150, 200, 900));
    timer.advance(1000);
    const result = sampler.observe({
        ...linux(10, 205, 0, cpu(150, 200)),
        memInfo: "MemFree: 999 kB",
        cpuPressure: undefined,
        memoryPressure: null
    });
    assert.deepEqual(result.swapInPagesPerSecond, unknown);
    assert.deepEqual(result.swapOutPagesPerSecond, observed(5));
    assert.deepEqual(result.memoryAvailableBytes, unknown);
    assert.deepEqual(result.cpuStallFraction, unsupported);
    assert.deepEqual(result.memoryStallFraction, unknown);
    assert.deepEqual(result.memoryFullStallFraction, unknown);
    timer.advance(1000);
    const next = sampler.observe(linux(15, 207, 0, cpu(200, 300)));
    assert.deepEqual(next.swapInPagesPerSecond, observed(5));
    assert.deepEqual(next.memoryAvailableBytes, observed(0));
    assert.deepEqual(next.cpuStallFraction, unknown);
    assert.deepEqual(next.memoryStallFraction, unknown);
});

test("per-CPU counter reset, hotplug, zero interval and zero CPU ticks are not valid utilization", () => {
    const timer = clock();
    const sampler = new HostPressureSampler(timer.now);
    const first = cpu(100, 100);
    sampler.observe(linux(10, 10, 10, first));
    // The caller may reuse its CPU reading objects; retained counters must be owned by the sampler.
    const firstCore = first[0];
    assert.ok(firstCore);
    firstCore.user = 999;
    timer.advance(1000);
    const increased = linux(10, 10, 10, cpu(120, 180));
    assert.deepEqual(sampler.observe(increased).cpuBusyFraction, observed(0.2));
    timer.advance(1000);
    const reset = linux(10, 10, 10, cpu(1, 1000));
    assert.deepEqual(sampler.observe(reset).cpuBusyFraction, unknown);
    timer.advance(1000);
    const twoCores = [...cpu(10, 1010), ...cpu(10, 10)];
    assert.deepEqual(sampler.observe(linux(10, 10, 10, twoCores)).cpuBusyFraction, unknown);
    assert.deepEqual(sampler.observe(linux(10, 10, 10, twoCores)).cpuBusyFraction, unknown);
    timer.advance(1000);
    assert.deepEqual(sampler.observe(linux(10, 10, 10, twoCores)).cpuBusyFraction, unknown);
});

test("malformed and oversized source text fails closed without invalidating independent readings", () => {
    const timer = clock();
    const sampler = new HostPressureSampler(timer.now);
    sampler.observe(linux(10, 10, 10));
    timer.advance(1000);
    const snapshot = sampler.observe({
        ...linux(20, 30, 20, cpu(130, 170)),
        memInfo: "MemAvailable: 20 kB\nMemAvailable: 300 kB",
        vmStat: "pswpin -1\npswpout 30\n",
        cpuPressure: "untrusted-secret ".repeat(3000),
        memoryPressure: "some avg10=0.0 total=123 total=456\nfull avg10=0.0 total=140000"
    });
    assert.deepEqual(snapshot.cpuBusyFraction, observed(0.3));
    assert.deepEqual(snapshot.memoryAvailableBytes, unknown);
    assert.deepEqual(snapshot.swapInPagesPerSecond, unknown);
    assert.deepEqual(snapshot.swapOutPagesPerSecond, observed(20));
    assert.deepEqual(snapshot.cpuStallFraction, unknown);
    assert.deepEqual(snapshot.memoryStallFraction, unknown);
    assert.deepEqual(snapshot.memoryFullStallFraction, observed(0.1));
    assert.doesNotMatch(JSON.stringify(snapshot), /untrusted-secret/u);
});

test("stale readings lose observed values, keep unsupported/unknown distinct, and cannot seed a fresh long-gap rate", () => {
    const timer = clock();
    const sampler = new HostPressureSampler(timer.now);
    sampler.observe(linux(10, 10, 10));
    timer.advance(1000);
    sampler.observe({ ...linux(20, 30, 20, cpu(130, 170)), cpuPressure: undefined, memoryPressure: null });
    timer.advance(30_000);
    assert.deepEqual(sampler.read()?.memoryAvailableBytes, observed(20_480));
    timer.advance(1);
    const stale = sampler.read();
    assert.deepEqual(stale?.memoryAvailableBytes, { status: "stale" });
    assert.deepEqual(stale?.swapInPagesPerSecond, { status: "stale" });
    assert.deepEqual(stale?.cpuStallFraction, unsupported);
    assert.deepEqual(stale?.memoryStallFraction, unknown);
    const current = sampler.observe(linux(30, 40, 30, cpu(200, 300)));
    assert.deepEqual(current.memoryAvailableBytes, observed(30_720));
    assert.deepEqual(current.cpuBusyFraction, unknown);
    assert.deepEqual(current.swapInPagesPerSecond, unknown);
});

test("page-size changes, platform changes and monotonic-clock resets cannot produce false deltas", () => {
    const timer = clock();
    const sampler = new HostPressureSampler(timer.now);
    sampler.observe({ platform: "darwin", cpu: cpu(100, 100), vmStat: mac(10, 20) });
    timer.advance(1000);
    const changed = sampler.observe({ platform: "darwin", cpu: cpu(150, 150), vmStat: mac(20, 50, 4096) });
    assert.deepEqual(changed.memoryFreeBytes, observed(120 * 4096));
    assert.deepEqual(changed.swapInPagesPerSecond, unknown);
    assert.deepEqual(changed.swapInBytesPerSecond, unknown);
    timer.advance(-2000);
    assert.deepEqual(sampler.read()?.cpuBusyFraction, { status: "stale" });
    assert.deepEqual(sampler.observe(linux(100, 100, 100)).swapInPagesPerSecond, unknown);
    timer.advance(1000);
    const unsupportedHost = sampler.observe({ platform: "unsupported", cpu: cpu(200, 200) });
    assert.deepEqual(unsupportedHost.swapInPagesPerSecond, unsupported);
    assert.deepEqual(unsupportedHost.swapInBytesPerSecond, unsupported);
    assert.deepEqual(unsupportedHost.memoryAvailableBytes, unsupported);
    assert.deepEqual(unsupportedHost.cpuBusyFraction, unknown);
    timer.advance(1000);
    assert.deepEqual(sampler.observe({ platform: "unsupported", cpu: cpu(250, 250) }).cpuBusyFraction, observed(0.5));
});
