// Host observations are advisory and are not a measure of AutoDev's own workload.
// Collection and publication belong to the ingress owner; this accumulator never
// reads the OS, starts a timer, retains raw input, or changes scheduling.

export const MAX_SOURCE_BYTES = 32 * 1024;
const STALE_AFTER_MS = 30_000;

type Observation = { readonly status: "observed"; readonly value: number } | { readonly status: "unknown" | "unsupported" | "stale" };

interface CpuTimes {
    user: number;
    nice: number;
    sys: number;
    idle: number;
    irq: number;
}

export type HostCounters = {
    cpu: readonly CpuTimes[] | null;
} & (
    | { platform: "darwin"; vmStat: string | null }
    | {
          platform: "linux";
          memInfo: string | null;
          vmStat: string | null;
          // undefined = known unsupported; null = collection failed or unknown.
          cpuPressure: string | null | undefined;
          memoryPressure: string | null | undefined;
      }
    | { platform: "unsupported" }
);

interface HostPressureSnapshot {
    readonly platform: HostCounters["platform"];
    readonly cpuBusyFraction: Observation;
    readonly memoryAvailableBytes: Observation;
    readonly memoryFreeBytes: Observation;
    readonly memoryCompressedBytes: Observation;
    readonly swapInPagesPerSecond: Observation;
    readonly swapOutPagesPerSecond: Observation;
    readonly swapInBytesPerSecond: Observation;
    readonly swapOutBytesPerSecond: Observation;
    readonly cpuStallFraction: Observation;
    readonly memoryStallFraction: Observation;
    readonly memoryFullStallFraction: Observation;
}

type ParsedCounters = {
    cpu: readonly CpuTimes[] | null;
    platform: HostCounters["platform"];
    pageBytes: number | null;
    availableBytes: Observation;
    freeBytes: Observation;
    compressedBytes: Observation;
    swapIn: Observation;
    swapOut: Observation;
    cpuStall: Observation;
    memoryStall: Observation;
    memoryFullStall: Observation;
};

const unknown: Observation = Object.freeze({ status: "unknown" });
const unsupported: Observation = Object.freeze({ status: "unsupported" });
const staleObservation: Observation = Object.freeze({ status: "stale" });

function observed(value: number | null): Observation {
    return value !== null && Number.isFinite(value) && value >= 0 ? Object.freeze({ status: "observed", value }) : unknown;
}

function readBounded(raw: string | null | undefined): string | null {
    return raw != null && Buffer.byteLength(raw) <= MAX_SOURCE_BYTES ? raw : null;
}

const INTEGER_PATTERN = /^\d+$/u;
const LINE_BREAK_PATTERN = /\r?\n/u;
const PSI_TOTAL_PATTERN = /(?:^|[ \t])total=(\d+)(?=[ \t]|$)/gu;

function parseInteger(raw: string | undefined): number | null {
    if (raw === undefined || !INTEGER_PATTERN.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) ? value : null;
}

function readUnique(raw: string | null, pattern: RegExp): number | null {
    if (raw === null) return null;
    const matches = raw.matchAll(pattern).toArray();
    return matches.length === 1 ? parseInteger(matches[0]?.[1]) : null;
}

function scaled(value: number | null, units: number | null): Observation {
    if (value === null || units === null) return unknown;
    const bytes = value * units;
    return Number.isSafeInteger(bytes) ? observed(bytes) : unknown;
}

function parseMac(raw: string | null) {
    const source = readBounded(raw);
    const pageBytes = readUnique(source, /^Mach Virtual Memory Statistics: \(page size of (\d+) bytes\)\r?$/gmu);
    const actualPageBytes = pageBytes !== null && pageBytes > 0 ? pageBytes : null;
    const freePages = readUnique(source, /^Pages free:[ \t]+(\d+)\.\r?$/gmu);
    const compressedPages = readUnique(source, /^Pages occupied by compressor:[ \t]+(\d+)\.\r?$/gmu);
    return {
        pageBytes: actualPageBytes,
        freeBytes: scaled(freePages, actualPageBytes),
        compressedBytes: scaled(compressedPages, actualPageBytes),
        swapIn: observed(readUnique(source, /^Swapins:[ \t]+(\d+)\.\r?$/gmu)),
        swapOut: observed(readUnique(source, /^Swapouts:[ \t]+(\d+)\.\r?$/gmu))
    };
}

function parseLinux(input: Extract<HostCounters, { platform: "linux" }>) {
    const memInfo = readBounded(input.memInfo);
    const vmStat = readBounded(input.vmStat);
    return {
        availableBytes: scaled(readUnique(memInfo, /^MemAvailable:[ \t]+(\d+)[ \t]+kB\r?$/gmu), 1024),
        swapIn: observed(readUnique(vmStat, /^pswpin[ \t]+(\d+)\r?$/gmu)),
        swapOut: observed(readUnique(vmStat, /^pswpout[ \t]+(\d+)\r?$/gmu)),
        cpuStall: parsePsi(input.cpuPressure, "some"),
        memoryStall: parsePsi(input.memoryPressure, "some"),
        memoryFullStall: parsePsi(input.memoryPressure, "full")
    };
}

function parsePsi(raw: string | null | undefined, kind: "some" | "full"): Observation {
    if (raw === undefined) return unsupported;
    const source = readBounded(raw);
    if (source === null) return unknown;
    const lines = source.split(LINE_BREAK_PATTERN).filter((line) => line.startsWith(`${kind} `));
    if (lines.length !== 1) return unknown;
    const totals = (lines[0] ?? "").matchAll(PSI_TOTAL_PATTERN).toArray();
    return observed(totals.length === 1 ? parseInteger(totals[0]?.[1]) : null);
}

function parseCounters(input: HostCounters): ParsedCounters {
    const platform = input.platform;
    return {
        cpu: input.cpu?.map((times) => ({ ...times })) ?? null,
        platform,
        pageBytes: null,
        availableBytes: platform === "linux" ? unknown : unsupported,
        freeBytes: platform === "darwin" ? unknown : unsupported,
        compressedBytes: platform === "darwin" ? unknown : unsupported,
        swapIn: platform === "unsupported" ? unsupported : unknown,
        swapOut: platform === "unsupported" ? unsupported : unknown,
        cpuStall: unsupported,
        memoryStall: unsupported,
        memoryFullStall: unsupported,
        ...(platform === "darwin" ? parseMac(input.vmStat) : platform === "linux" ? parseLinux(input) : {})
    };
}

function cpuBusyFraction(previous: readonly CpuTimes[] | null, current: readonly CpuTimes[] | null): Observation {
    if (!previous || !current || current.length === 0 || previous.length !== current.length) return unknown;
    let idle = 0;
    let total = 0;
    for (const [index, times] of current.entries()) {
        const prior = previous[index];
        if (!prior) return unknown;
        for (const key of ["user", "nice", "sys", "idle", "irq"] as const) {
            const before = prior[key];
            const after = times[key];
            if (!Number.isSafeInteger(before) || before < 0 || !Number.isSafeInteger(after) || after < before) return unknown;
            const delta = after - before;
            total += delta;
            if (key === "idle") idle += delta;
        }
    }
    return total > 0 && Number.isSafeInteger(total) ? observed((total - idle) / total) : unknown;
}

function rate(previous: Observation, current: Observation, elapsedSeconds: number): Observation {
    if (current.status !== "observed") return current;
    if (previous.status !== "observed" || elapsedSeconds <= 0 || current.value < previous.value) return unknown;
    return observed((current.value - previous.value) / elapsedSeconds);
}

function psiFraction(previous: Observation, current: Observation, elapsedSeconds: number): Observation {
    const result = rate(previous, current, elapsedSeconds * 1_000_000);
    return result.status === "observed" && result.value > 1 ? unknown : result;
}

function bytesRate(pages: Observation, pageBytes: number | null, platform: HostCounters["platform"]): Observation {
    // Linux's vmstat counters are pages; this input does not establish Linux page size.
    if (platform === "unsupported") return unsupported;
    if (pageBytes === null) return unknown;
    return pages.status === "observed" ? observed(pages.value * pageBytes) : pages;
}

function project(previous: ParsedCounters | null, current: ParsedCounters, elapsedSeconds: number): HostPressureSnapshot {
    const isSamePageUnit = previous?.pageBytes === current.pageBytes;
    const prior = previous?.platform === current.platform && elapsedSeconds > 0 && elapsedSeconds * 1000 <= STALE_AFTER_MS ? previous : null;
    const swapIn = rate(isSamePageUnit ? (prior?.swapIn ?? unknown) : unknown, current.swapIn, elapsedSeconds);
    const swapOut = rate(isSamePageUnit ? (prior?.swapOut ?? unknown) : unknown, current.swapOut, elapsedSeconds);
    return Object.freeze({
        platform: current.platform,
        cpuBusyFraction: cpuBusyFraction(prior?.cpu ?? null, current.cpu),
        memoryAvailableBytes: current.availableBytes,
        memoryFreeBytes: current.freeBytes,
        memoryCompressedBytes: current.compressedBytes,
        swapInPagesPerSecond: swapIn,
        swapOutPagesPerSecond: swapOut,
        swapInBytesPerSecond: bytesRate(swapIn, current.pageBytes, current.platform),
        swapOutBytesPerSecond: bytesRate(swapOut, current.pageBytes, current.platform),
        cpuStallFraction: psiFraction(prior?.cpuStall ?? unknown, current.cpuStall, elapsedSeconds),
        memoryStallFraction: psiFraction(prior?.memoryStall ?? unknown, current.memoryStall, elapsedSeconds),
        memoryFullStallFraction: psiFraction(prior?.memoryFullStall ?? unknown, current.memoryFullStall, elapsedSeconds)
    });
}

function stale(value: Observation): Observation {
    return value.status === "observed" ? staleObservation : value;
}

/**
Owns at most one previous numeric reading and one projected snapshot. The caller supplies a monotonic clock.
*/
export class HostPressureSampler {
    private readonly now: () => number;
    private previous: { time: number; counters: ParsedCounters; snapshot: HostPressureSnapshot } | null = null;

    constructor(monotonicNow: () => number) {
        this.now = monotonicNow;
    }

    observe(input: HostCounters): HostPressureSnapshot {
        const time = this.now();
        const counters = parseCounters(input);
        const elapsedSeconds = this.previous === null ? 0 : (time - this.previous.time) / 1000;
        const snapshot = project(this.previous?.counters ?? null, counters, elapsedSeconds);
        this.previous = { time, counters, snapshot };
        return snapshot;
    }

    read(): HostPressureSnapshot | null {
        if (!this.previous) return null;
        const { snapshot, time } = this.previous;
        const age = this.now() - time;
        if (age >= 0 && age <= STALE_AFTER_MS) return snapshot;
        const { platform, ...metrics } = snapshot;
        return Object.freeze({
            platform,
            ...Object.fromEntries(Object.entries(metrics).map(([key, value]) => [key, stale(value)]))
        }) as HostPressureSnapshot;
    }
}
