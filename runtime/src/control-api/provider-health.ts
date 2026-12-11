import type { ControlApiProviderHealth } from "@simulatorlife/autodev-core";

/**
Live provider-health evidence published by the Router.
*/
export type ControlApiProviderHealthSource = (now: number) => Readonly<Record<string, ControlApiProviderHealth>>;

let providerHealthSource: ControlApiProviderHealthSource | null = null;

export function setControlApiProviderHealthSource(source: ControlApiProviderHealthSource | null): void {
    providerHealthSource = source;
}

export function controlApiProviderHealth(now: number): Readonly<Record<string, ControlApiProviderHealth>> | null {
    return providerHealthSource?.(now) ?? null;
}
