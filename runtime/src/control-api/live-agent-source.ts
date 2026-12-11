import type { ControlApiLiveAgentCounts, ControlApiLiveSessions } from "@simulatorlife/autodev-core";

export type ControlApiLiveAgentCountsSource = (now: number) => ControlApiLiveAgentCounts;
export type ControlApiLiveSessionsSource = (now: number) => ControlApiLiveSessions;

let liveAgentCountsSource: ControlApiLiveAgentCountsSource | null = null;
let liveSessionsSource: ControlApiLiveSessionsSource | null = null;

export function setControlApiLiveAgentCountsSource(source: ControlApiLiveAgentCountsSource | null): void {
    liveAgentCountsSource = source;
}

export function readControlApiLiveAgentCounts(now: number): ControlApiLiveAgentCounts | null {
    return liveAgentCountsSource?.(now) ?? null;
}

/**
Register the source-confirmed, bounded live-session projection.
*/
export function setControlApiLiveSessionsSource(source: ControlApiLiveSessionsSource | null): void {
    liveSessionsSource = source;
}

export function readControlApiLiveSessions(now: number): ControlApiLiveSessions | null {
    return liveSessionsSource?.(now) ?? null;
}
