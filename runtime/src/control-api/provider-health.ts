import type { ControlApiProviderHealth } from "@simulatorlife/autodev-core";

import { createSourceSlot } from "../shared/source-slot.ts";

/**
Live provider-health evidence published by the Router.
*/
export type ControlApiProviderHealthSource = (now: number) => Readonly<Record<string, ControlApiProviderHealth>>;

const providerHealthSource = createSourceSlot<ControlApiProviderHealthSource>();

export function setControlApiProviderHealthSource(source: ControlApiProviderHealthSource | null): void {
    providerHealthSource.current = source;
}

export function controlApiProviderHealth(now: number): Readonly<Record<string, ControlApiProviderHealth>> | null {
    return providerHealthSource.current?.(now) ?? null;
}
