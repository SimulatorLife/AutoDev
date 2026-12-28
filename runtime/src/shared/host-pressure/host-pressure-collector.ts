import { createReadStream } from "node:fs";
import { cpus } from "node:os";
import type { Readable } from "node:stream";

import type { runCommand } from "@simulatorlife/autodev-data/subprocess";

import { type HostCounters, MAX_SOURCE_BYTES } from "./host-pressure.ts";

const COLLECTION_TIMEOUT_MS = 1000;
const KILL_GRACE_MS = 200;
const READ_CHUNK_BYTES = 4096;

interface SourceOptions {
    readonly start: 0;
    readonly end: number;
    readonly highWaterMark: number;
    readonly autoClose: true;
    readonly emitClose: true;
    readonly signal: AbortSignal;
}

interface CollectorOptions {
    readonly signal?: AbortSignal;
    readonly platform?: NodeJS.Platform;
    readonly readCpu?: () => HostCounters["cpu"];
    readonly run?: typeof runCommand;
    readonly openSource?: (file: string, options: SourceOptions) => Readable;
    readonly deadline?: (milliseconds: number) => AbortSignal;
}

function readCpuTimes(): HostCounters["cpu"] {
    const times = cpus().map((cpu) => cpu.times);
    return times.length === 0 ? null : times;
}

function readAvailableCpu(readCpu: () => HostCounters["cpu"]): HostCounters["cpu"] {
    try {
        const result = readCpu();
        return result && result.length > 0 ? result : null;
    } catch {
        return null;
    }
}

async function collectMacVmStat(signal: AbortSignal, injectedRun?: typeof runCommand): Promise<string | null> {
    try {
        // Only the Darwin adapter needs the shared subprocess owner. Linux and
        // unsupported hosts never load it; deterministic fixtures inject it.
        const subprocess = injectedRun ? null : await import("@simulatorlife/autodev-data/subprocess");
        const run = injectedRun ?? subprocess?.runCommand;
        if (!run) return null;
        signal.throwIfAborted();
        const result = await run("/usr/bin/vm_stat", [], {
            env: { LC_ALL: "C", LANG: "C" },
            stdio: ["ignore", "pipe", "ignore"],
            timeoutMs: COLLECTION_TIMEOUT_MS,
            signal,
            maxOutput: { stdout: MAX_SOURCE_BYTES },
            encoding: "buffer",
            killGraceMs: KILL_GRACE_MS
        });
        if (signal.aborted || result.status !== 0 || Buffer.byteLength(result.stdout) > MAX_SOURCE_BYTES) return null;
        return result.stdout;
    } catch {
        return null;
    }
}

function isMissingOptionalSource(error: unknown): boolean {
    return !!error && typeof error === "object" && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

/**
Resolve only after close, but capture the result at the terminal read event.
A deadline delivered after a complete end event must not discard independent
finished observations just because their async consumer has not resumed yet.
*/
function readLinuxStream(stream: Readable, isOptional: boolean, signal: AbortSignal): Promise<string | null | undefined> {
    if (stream.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let isSettled = false;
        let result: string | null | undefined = null;

        const settle = (value: string | null | undefined): void => {
            if (isSettled) return;
            isSettled = true;
            result = value;
            stream.destroy();
        };
        const onAbort = (): void => settle(null);
        const onData = (chunk: unknown): void => {
            if (isSettled) return;
            if (signal.aborted || !Buffer.isBuffer(chunk)) {
                settle(null);
                return;
            }
            size += chunk.byteLength;
            if (size > MAX_SOURCE_BYTES) {
                settle(null);
                return;
            }
            chunks.push(chunk);
        };
        const onEnd = (): void => settle(signal.aborted ? null : Buffer.concat(chunks, size).toString("utf8"));
        const onError = (error: unknown): void => {
            settle(isOptional && size === 0 && !signal.aborted && isMissingOptionalSource(error) ? undefined : null);
        };
        const onClose = (): void => {
            signal.removeEventListener("abort", onAbort);
            stream.off("data", onData);
            stream.off("end", onEnd);
            stream.off("error", onError);
            resolve(result);
        };
        stream.once("close", onClose);
        stream.once("end", onEnd);
        stream.on("error", onError);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted || stream.readableEnded) settle(null);
        else stream.on("data", onData);
    });
}

/**
Read the actual byte stream rather than using stat.size: procfs files commonly
report zero sizes. Read no more than the allowed bytes plus one to detect
overflow, and do not release ownership until the opened stream is closed.
*/
async function collectLinuxSource(
    file: string,
    isOptional: boolean,
    signal: AbortSignal,
    openSource: NonNullable<CollectorOptions["openSource"]>
): Promise<string | null | undefined> {
    try {
        signal.throwIfAborted();
        const stream = openSource(file, {
            start: 0,
            end: MAX_SOURCE_BYTES,
            highWaterMark: READ_CHUNK_BYTES,
            autoClose: true,
            emitClose: true,
            signal
        });
        return await readLinuxStream(stream, isOptional, signal);
    } catch (error) {
        return isOptional && !signal.aborted && isMissingOptionalSource(error) ? undefined : null;
    }
}

async function collectLinuxCounters(
    cpu: HostCounters["cpu"],
    signal: AbortSignal,
    openSource: NonNullable<CollectorOptions["openSource"]>
): Promise<HostCounters> {
    const [memInfo, vmStat, cpuPressure, memoryPressure] = await Promise.all([
        collectLinuxSource("/proc/meminfo", false, signal, openSource),
        collectLinuxSource("/proc/vmstat", false, signal, openSource),
        collectLinuxSource("/proc/pressure/cpu", true, signal, openSource),
        collectLinuxSource("/proc/pressure/memory", true, signal, openSource)
    ]);
    return { platform: "linux", cpu, memInfo: memInfo ?? null, vmStat: vmStat ?? null, cpuPressure, memoryPressure };
}

/**
One bounded read-only acquisition. Caller cancellation discards the frame;
the independent collection deadline can produce partial observations. The
ingress owner must keep a single acquisition in flight through cleanup,
discard over-age frames, and avoid publishing after its own stop/generation
change. This function neither schedules repeated collection nor owns policy.
*/
export async function collectHostPressureCounters(options: CollectorOptions = {}): Promise<HostCounters | null> {
    if (options.signal?.aborted) return null;
    const timeout = (options.deadline ?? AbortSignal.timeout)(COLLECTION_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const platform = options.platform ?? process.platform;
    const cpu = readAvailableCpu(options.readCpu ?? readCpuTimes);
    let counters: HostCounters;
    if (platform === "darwin") {
        counters = { platform, cpu, vmStat: await collectMacVmStat(signal, options.run) };
    } else if (platform === "linux") {
        counters = await collectLinuxCounters(cpu, signal, options.openSource ?? createReadStream);
    } else {
        counters = { platform: "unsupported", cpu };
    }
    return options.signal?.aborted ? null : counters;
}
