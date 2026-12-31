import type { ControlApiLiveAgentCounts, ControlApiLiveSessions } from "@simulatorlife/autodev-core";

import { createSourceSlot } from "../shared/source-slot.ts";

export type ControlApiLiveAgentCountsSource = (now: number) => ControlApiLiveAgentCounts | null;
export type ControlApiLiveSessionsSource = (now: number) => ControlApiLiveSessions;

const liveAgentCountsSource = createSourceSlot<ControlApiLiveAgentCountsSource>();
const liveSessionsSource = createSourceSlot<ControlApiLiveSessionsSource>();

export function setControlApiLiveAgentCountsSource(source: ControlApiLiveAgentCountsSource | null): void {
    liveAgentCountsSource.current = source;
}

export function readControlApiLiveAgentCounts(now: number): ControlApiLiveAgentCounts | null {
    return liveAgentCountsSource.current?.(now) ?? null;
}

/**
Register the source-confirmed, bounded live-session projection.
*/
export function setControlApiLiveSessionsSource(source: ControlApiLiveSessionsSource | null): void {
    liveSessionsSource.current = source;
}

export function readControlApiLiveSessions(now: number): ControlApiLiveSessions | null {
    return liveSessionsSource.current?.(now) ?? null;
}
