import {
    CONTROL_API_RUNTIME_SCHEMA_ID,
    type ControlApiRuntimeResponse,
    controlApiRuntimeResponseSchema,
    type HostPressureReading,
    hostPressureReadingSchema,
    RUNTIME_OBSERVATION_SIGNAL_INVENTORY
} from "@simulatorlife/autodev-core";
import { getDefaultConcurrencyManager } from "@simulatorlife/autodev-runtime/router/concurrency";
import { getDefaultRouterLifecycle } from "@simulatorlife/autodev-runtime/router/lifecycle";

import { ROUTER_INSTANCE_ID } from "../router/proxy.ts";
import { operatorCodexHome } from "../shared/codex-login.ts";
import { ingressControlSocketPath, queryIngressStatus, readIngressControlSecret } from "../shared/router-ingress-client.ts";
import { readControlApiLiveAgentCounts, readControlApiLiveSessions } from "./live-agent-source.ts";

/**
The status read is polled, so a silent ingress may not hold it up for long.
*/
const HOST_PRESSURE_TIMEOUT_MS = 500;

/**
The host reading the Router's ingress last published. Asking takes no new
sample. There is none without an installed ingress, before its first sample,
or when its answer does not match the contract.
*/
export async function readHostPressure(codexHome: string): Promise<HostPressureReading | null> {
    const token = readIngressControlSecret(codexHome);
    if (!token) return null;
    const status = await queryIngressStatus(ingressControlSocketPath(codexHome), token, HOST_PRESSURE_TIMEOUT_MS);
    return hostPressureReadingSchema.safeParse(status?.hostPressure).data ?? null;
}

/**
Read this process's own health and activity projection. Only the Router holds
the real one; every other process asks it.
*/
export function readControlApiRuntimeStatus(now: number, hostPressure: HostPressureReading | null = null): ControlApiRuntimeResponse {
    const runtime = getDefaultRouterLifecycle();
    return controlApiRuntimeResponseSchema.parse({
        schema: CONTROL_API_RUNTIME_SCHEMA_ID,
        routerInstanceId: ROUTER_INSTANCE_ID,
        lifecycle: runtime.getLifecycleStatus(),
        concurrency: getDefaultConcurrencyManager().concurrencyStatus(now),
        inFlightRequestCount: runtime.activeRequestCount,
        liveAgents: readControlApiLiveAgentCounts(now),
        liveSessions: readControlApiLiveSessions(now),
        telemetry: RUNTIME_OBSERVATION_SIGNAL_INVENTORY,
        ...(hostPressure && { hostPressure })
    });
}

/**
The projection the Router publishes, with the host reading its ingress holds.
*/
export async function readRouterRuntimeStatus(environment: NodeJS.ProcessEnv = process.env): Promise<ControlApiRuntimeResponse> {
    const hostPressure = await readHostPressure(operatorCodexHome(environment));
    return readControlApiRuntimeStatus(Date.now(), hostPressure);
}
