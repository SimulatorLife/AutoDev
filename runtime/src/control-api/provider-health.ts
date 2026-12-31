import type { AgentOccupancy, ControlApiProviderHealth } from "@simulatorlife/autodev-core";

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

/**
What holds provider capacity, from the authority that admits new managed turns;
null while that authority cannot be read.
*/
export type ControlApiAgentOccupancySource = () => AgentOccupancy | null;

const agentOccupancySource = createSourceSlot<ControlApiAgentOccupancySource>();

export function setControlApiAgentOccupancySource(source: ControlApiAgentOccupancySource | null): void {
    agentOccupancySource.current = source;
}

export function controlApiAgentOccupancy(): AgentOccupancy | null {
    return agentOccupancySource.current?.() ?? null;
}
