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
The agents each provider is running, from the authority that admits new ones.
*/
export type ControlApiAgentOccupancySource = () => Promise<AgentOccupancy>;

const agentOccupancySource = createSourceSlot<ControlApiAgentOccupancySource>();

export function setControlApiAgentOccupancySource(source: ControlApiAgentOccupancySource | null): void {
    agentOccupancySource.current = source;
}

/**
Null when no authority is published or it does not answer: the rest of the
provider view is still true without it.
*/
export async function controlApiAgentOccupancy(): Promise<AgentOccupancy | null> {
    try {
        return (await agentOccupancySource.current?.()) ?? null;
    } catch {
        return null;
    }
}
