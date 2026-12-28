import { randomUUID } from "node:crypto";

import { type HostCounters, HostPressureSampler } from "./host-pressure.ts";
import { collectHostPressureCounters } from "./host-pressure-collector.ts";

const SAMPLE_INTERVAL_MS = 10_000;
// A stalled reader cannot turn an arbitrarily old acquisition into a fresh
// one. The collector owns its shorter deadline and physical resource cleanup.
const MAX_FRAME_DURATION_MS = 2000;

export interface HostPressureReading {
    readonly scope: "host";
    readonly publisherInstanceId: string;
    readonly sequence: number;
    readonly observedAt: string;
    readonly sampleDurationMs: number;
    readonly snapshot: NonNullable<ReturnType<HostPressureSampler["read"]>>;
}

interface MonitorOptions {
    readonly collect?: (signal: AbortSignal) => Promise<HostCounters | null>;
    readonly monotonicNow?: () => number;
    readonly wallNow?: () => number;
    readonly publisherInstanceId?: string;
    readonly schedule?: (callback: () => void, delayMs: number) => () => void;
}

function scheduleUnref(callback: () => void, delayMs: number): () => void {
    const timer = setTimeout(callback, delayMs);
    timer.unref();
    return () => clearTimeout(timer);
}

/**
One stable ingress-lifetime advisory observer. Reads cannot trigger sampling;
the next acquisition is scheduled only after the current collector has released
its owned resources. Nothing in this owner changes admission or scheduling policy.
*/
export class HostPressureMonitor {
    private readonly collect: NonNullable<MonitorOptions["collect"]>;
    private readonly monotonicNow: () => number;
    private readonly wallNow: () => number;
    private readonly publisherInstanceId: string;
    private readonly schedule: NonNullable<MonitorOptions["schedule"]>;
    private readonly sampler: HostPressureSampler;
    private readonly lifetime = new AbortController();
    private started = false;
    private cancelTimer: (() => void) | null = null;
    private pending: Promise<void> | null = null;
    private latest: Omit<HostPressureReading, "snapshot"> | null = null;

    constructor(options: MonitorOptions = {}) {
        this.collect = options.collect ?? ((signal) => collectHostPressureCounters({ signal }));
        this.monotonicNow = options.monotonicNow ?? (() => performance.now());
        this.wallNow = options.wallNow ?? Date.now;
        this.publisherInstanceId = options.publisherInstanceId ?? randomUUID();
        this.schedule = options.schedule ?? scheduleUnref;
        this.sampler = new HostPressureSampler(this.monotonicNow);
    }

    private scheduleSample(delayMs: number): void {
        try {
            this.cancelTimer = this.schedule(() => {
                this.cancelTimer = null;
                if (this.lifetime.signal.aborted) return;
                this.pending = this.acquireAfterTurn();
            }, delayMs);
        } catch {
            // Observation scheduling is advisory, even during ingress startup.
            // Do not spin/retry if the timer itself could not be scheduled.
            this.cancelTimer = null;
        }
    }

    private async acquireAfterTurn(): Promise<void> {
        await Promise.resolve();
        await this.acquire();
    }

    private async acquire(): Promise<void> {
        try {
            if (this.lifetime.signal.aborted) return;
            const startedAt = this.monotonicNow();
            const counters = await this.collect(this.lifetime.signal);
            const durationMs = this.monotonicNow() - startedAt;
            if (
                counters === null ||
                this.lifetime.signal.aborted ||
                durationMs < 0 ||
                durationMs > MAX_FRAME_DURATION_MS ||
                !Number.isFinite(durationMs)
            ) {
                return;
            }
            const observedAt = new Date(this.wallNow()).toISOString();
            this.sampler.observe(counters);
            this.latest = Object.freeze({
                scope: "host",
                publisherInstanceId: this.publisherInstanceId,
                sequence: (this.latest?.sequence ?? 0) + 1,
                observedAt,
                sampleDurationMs: Math.round(durationMs)
            });
        } catch {
            // An observation failure must not affect ingress readiness or renew
            // an old sample's time. Its existing evidence naturally becomes stale.
        } finally {
            this.pending = null;
            if (!this.lifetime.signal.aborted) this.scheduleSample(SAMPLE_INTERVAL_MS);
        }
    }

    start(): void {
        if (this.started || this.lifetime.signal.aborted) return;
        this.started = true;
        this.scheduleSample(0);
    }

    read(): HostPressureReading | null {
        if (this.lifetime.signal.aborted || this.latest === null) return null;
        try {
            const snapshot = this.sampler.read();
            return snapshot === null ? null : Object.freeze({ ...this.latest, snapshot });
        } catch {
            return null;
        }
    }

    stop(): Promise<void> {
        this.lifetime.abort();
        this.cancelTimer?.();
        this.cancelTimer = null;
        return this.pending ?? Promise.resolve();
    }
}

export type HostPressureObservationOwner = Pick<HostPressureMonitor, "start" | "read" | "stop">;
