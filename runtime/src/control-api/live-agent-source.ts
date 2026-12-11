import type { ControlApiLiveAgentCounts } from "@simulatorlife/autodev-core";

export type ControlApiLiveAgentCountsSource = (now: number) => ControlApiLiveAgentCounts;

let liveAgentCountsSource: ControlApiLiveAgentCountsSource | null = null;

export function setControlApiLiveAgentCountsSource(source: ControlApiLiveAgentCountsSource | null): void {
    liveAgentCountsSource = source;
}

export function readControlApiLiveAgentCounts(now: number): ControlApiLiveAgentCounts | null {
    return liveAgentCountsSource?.(now) ?? null;
}
