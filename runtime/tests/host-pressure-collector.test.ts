import assert from "node:assert/strict";
import { createReadStream, mkdtempSync, type ReadStream, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addAbortSignal, Readable } from "node:stream";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

import { HostPressureSampler, MAX_SOURCE_BYTES } from "../src/shared/host-pressure/host-pressure.ts";
import { collectHostPressureCounters } from "../src/shared/host-pressure/host-pressure-collector.ts";

const cpu = [{ user: 100, idle: 100, nice: 0, irq: 0, sys: 0 }];
const macVmStat = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 120.\nSwapins: 10.\nSwapouts: 20.";

test("Darwin acquisition uses the canonical bounded subprocess contract and returns independent CPU counters", async () => {
    const deadline = new AbortController();
    const counters = await collectHostPressureCounters({
        platform: "darwin",
        readCpu: () => cpu,
        deadline: (milliseconds) => {
            assert.equal(milliseconds, 1000);
            return deadline.signal;
        },
        run: async (command, arguments_, options) => {
            assert.equal(command, "/usr/bin/vm_stat");
            assert.deepEqual(arguments_, []);
            assert.deepEqual(options, {
                env: { LC_ALL: "C", LANG: "C" },
                stdio: ["ignore", "pipe", "ignore"],
                timeoutMs: 1000,
                signal: deadline.signal,
                maxOutput: { stdout: MAX_SOURCE_BYTES },
                encoding: "buffer",
                killGraceMs: 200
            });
            return { status: 0, stdout: macVmStat, stderr: "private diagnostics must not propagate" };
        }
    });
    assert.deepEqual(counters, { platform: "darwin", cpu, vmStat: macVmStat });
    assert.doesNotMatch(JSON.stringify(counters), /private diagnostics/u);
});

test("Darwin timeout, oversized stdout and nonzero exit cannot produce fabricated readings", async () => {
    const deadline = new AbortController();
    const common = { platform: "darwin" as const, readCpu: () => cpu };
    const timedOut = await collectHostPressureCounters({
        ...common,
        deadline: () => deadline.signal,
        run: async () => {
            deadline.abort();
            return { status: 0, stdout: macVmStat, stderr: "" };
        }
    });
    assert.deepEqual(timedOut, { platform: "darwin", cpu, vmStat: null });
    const oversized = await collectHostPressureCounters({
        ...common,
        run: async () => ({ status: 0, stdout: "a".repeat(MAX_SOURCE_BYTES + 1), stderr: "" })
    });
    assert.deepEqual(oversized, { platform: "darwin", cpu, vmStat: null });
    const failed = await collectHostPressureCounters({
        ...common,
        run: async () => ({ status: 1, stdout: macVmStat, stderr: "untrusted error" })
    });
    assert.deepEqual(failed, { platform: "darwin", cpu, vmStat: null });
});

test("Linux collection uses only fixed proc sources with independent optional unsupported and read-error states", async () => {
    const seen = new Set<string>();
    const deadline = new AbortController();
    const counters = await collectHostPressureCounters({
        platform: "linux",
        readCpu: () => cpu,
        deadline: () => deadline.signal,
        openSource: (file, options) => {
            assert.equal(options.signal, deadline.signal);
            assert.equal(options.start, 0);
            assert.equal(options.end, MAX_SOURCE_BYTES);
            assert.equal(options.highWaterMark, 4096);
            assert.equal(options.autoClose, true);
            assert.equal(options.emitClose, true);
            seen.add(file);
            switch (file) {
                case "/proc/meminfo": {
                    return Readable.from([Buffer.from("MemAvailable: 200 kB\n")]);
                }
                case "/proc/vmstat": {
                    return Readable.from([Buffer.from("pswpin 10\npswpout 20\n")]);
                }
                case "/proc/pressure/cpu": {
                    throw Object.assign(new Error("missing"), { code: "ENOENT" });
                }
                case "/proc/pressure/memory": {
                    throw Object.assign(new Error("denied"), { code: "EACCES" });
                }
                default: {
                    throw new Error("Unexpected source");
                }
            }
        }
    });
    assert.deepEqual(
        [...seen].sort(compareStrings),
        ["/proc/meminfo", "/proc/pressure/cpu", "/proc/pressure/memory", "/proc/vmstat"].sort(compareStrings)
    );
    assert.ok(counters);
    const snapshot = new HostPressureSampler(() => 0).observe(counters);
    assert.deepEqual(snapshot.memoryAvailableBytes, { status: "observed", value: 204_800 });
    assert.deepEqual(snapshot.cpuStallFraction, { status: "unsupported" });
    assert.deepEqual(snapshot.memoryStallFraction, { status: "unknown" });
    assert.doesNotMatch(JSON.stringify(snapshot), /missing|denied|MemAvailable/u);
});

test("bounded Linux reads close the real descriptor at the cap plus one byte and reject overflow", async () => {
    const root = mkdtempSync(join(tmpdir(), "autodev-host-pressure-"));
    const exact = join(root, "exact");
    const oversized = join(root, "oversized");
    const small = join(root, "small");
    writeFileSync(exact, " ".repeat(MAX_SOURCE_BYTES));
    writeFileSync(oversized, " ".repeat(MAX_SOURCE_BYTES + 8192));
    writeFileSync(small, "some total=0\n");
    const streams = new Map<string, ReadStream>();
    try {
        const counters = await collectHostPressureCounters({
            platform: "linux",
            readCpu: () => cpu,
            openSource: (file, options) => {
                const source = file === "/proc/meminfo" ? exact : file === "/proc/vmstat" ? oversized : small;
                const stream = createReadStream(source, options);
                streams.set(file, stream);
                return stream;
            }
        });
        assert.ok(counters && counters.platform === "linux");
        assert.equal(counters.memInfo?.length, MAX_SOURCE_BYTES);
        assert.equal(counters.vmStat, null);
        assert.equal(counters.cpuPressure, "some total=0\n");
        assert.equal(streams.get("/proc/meminfo")?.bytesRead, MAX_SOURCE_BYTES);
        assert.equal(streams.get("/proc/vmstat")?.bytesRead, MAX_SOURCE_BYTES + 1);
        assert.equal(
            streams.values().every((stream) => stream.closed),
            true
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("all Linux reads share the collection deadline and retain ownership until a delayed close settles", async () => {
    const deadline = new AbortController();
    const ready = Promise.withResolvers<void>();
    const closedFast = Promise.withResolvers<void>();
    const destroyStarted = Promise.withResolvers<() => void>();
    let opened = 0;
    let fastClosed = 0;
    const acquisition = collectHostPressureCounters({
        platform: "linux",
        readCpu: () => cpu,
        deadline: (milliseconds) => {
            assert.equal(milliseconds, 1000);
            return deadline.signal;
        },
        openSource: (file, options) => {
            assert.equal(options.signal, deadline.signal);
            opened += 1;
            if (opened === 4) ready.resolve();
            if (file === "/proc/pressure/memory") {
                const pending = new Readable({
                    read() {},
                    destroy(error, callback) {
                        destroyStarted.resolve(() => callback(error));
                    }
                });
                return addAbortSignal(options.signal, pending);
            }
            const stream = Readable.from([Buffer.from("some total=0\n")]);
            stream.once("close", () => {
                fastClosed += 1;
                if (fastClosed === 3) closedFast.resolve();
            });
            return addAbortSignal(options.signal, stream);
        }
    });
    await ready.promise;
    await closedFast.promise;
    deadline.abort();
    const finishClose = await destroyStarted.promise;
    let isSettled = false;
    const markSettled = async () => {
        await acquisition;
        isSettled = true;
    };
    void markSettled();
    await Promise.resolve();
    assert.equal(isSettled, false, "a cancelled acquisition must not relinquish its still-closing stream owner");
    finishClose();
    const counters = await acquisition;
    assert.ok(counters && counters.platform === "linux");
    assert.equal(counters.cpuPressure, "some total=0\n");
    assert.equal(counters.memoryPressure, null);
    assert.deepEqual(counters.cpu, cpu);
});

test("Linux must reject valid-looking but incomplete prefixes, premature close, and a missing-source error after bytes", async () => {
    const deadline = new AbortController();
    const receivedPrefix = Promise.withResolvers<void>();
    const closedPrematurely = Promise.withResolvers<void>();
    const closedAfterError = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<void>();
    const acquisition = collectHostPressureCounters({
        platform: "linux",
        readCpu: () => cpu,
        deadline: () => deadline.signal,
        openSource: (file, options) => {
            if (file === "/proc/meminfo") {
                let isSent = false;
                const pending = new Readable({
                    read() {
                        if (isSent) return;
                        isSent = true;
                        // The complete-looking first line is not an EOF witness.
                        pending.push(Buffer.from("MemAvailable: 900 kB\n"));
                    }
                });
                pending.once("data", () => receivedPrefix.resolve());
                return addAbortSignal(options.signal, pending);
            }
            if (file === "/proc/vmstat") {
                const truncated = new Readable({
                    read() {
                        truncated.push(Buffer.from("pswpin 90\npswpout 90\n"));
                        truncated.destroy();
                    }
                });
                truncated.once("close", () => closedPrematurely.resolve());
                return addAbortSignal(options.signal, truncated);
            }
            if (file === "/proc/pressure/cpu") {
                let isSent = false;
                const broken = new Readable({
                    read() {
                        if (isSent) return;
                        isSent = true;
                        broken.push(Buffer.from("some total=999\n"));
                    }
                });
                // Let the collector consume the prefix before reporting a read
                // error with ENOENT; that is not evidence PSI was unsupported.
                broken.once("data", () => {
                    queueMicrotask(() => broken.destroy(Object.assign(new Error("error after opening source"), { code: "ENOENT" })));
                });
                broken.once("close", () => closedAfterError.resolve());
                return addAbortSignal(options.signal, broken);
            }
            const finished = Readable.from([Buffer.from("some total=20\n")]);
            finished.once("close", () => completed.resolve());
            return addAbortSignal(options.signal, finished);
        }
    });
    await Promise.all([receivedPrefix.promise, closedPrematurely.promise, closedAfterError.promise, completed.promise]);
    deadline.abort();
    const counters = await acquisition;
    assert.ok(counters && counters.platform === "linux");
    assert.equal(counters.memInfo, null);
    assert.equal(counters.vmStat, null);
    assert.equal(counters.cpuPressure, null);
    assert.equal(counters.memoryPressure, "some total=20\n");
});

test("caller cancellation discards the frame and unsupported hosts never start OS readers", async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const never = () => {
        throw new Error("Unexpected reader");
    };
    assert.equal(await collectHostPressureCounters({ platform: "linux", signal: cancelled.signal, readCpu: never, openSource: never }), null);
    assert.deepEqual(await collectHostPressureCounters({ platform: "win32", readCpu: () => cpu, openSource: never, run: never }), {
        platform: "unsupported",
        cpu
    });

    const active = new AbortController();
    assert.equal(
        await collectHostPressureCounters({
            platform: "darwin",
            signal: active.signal,
            readCpu: () => cpu,
            run: async () => {
                active.abort();
                return { status: 0, stdout: macVmStat, stderr: "" };
            }
        }),
        null
    );
});
