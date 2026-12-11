import {
    CONTROL_API_RUNTIME_SCHEMA_ID,
    RUNTIME_OBSERVATION_SIGNAL_INVENTORY,
    controlApiRuntimeResponseSchema,
    type ControlApiRuntimeResponse
} from "@simulatorlife/autodev-core";
import { getDefaultConcurrencyManager } from "@simulatorlife/autodev-runtime/router/concurrency";
import { getDefaultRouterLifecycle } from "@simulatorlife/autodev-runtime/router/lifecycle";

import { ROUTER_INSTANCE_ID } from "../router/proxy.ts";
import { readControlApiLiveAgentCounts, readControlApiLiveSessions } from "./live-agent-source.ts";

/**
Read the Runtime's source-backed health and activity projection.
*/
export function readControlApiRuntimeStatus(now: number): ControlApiRuntimeResponse {
    const runtime = getDefaultRouterLifecycle();
    return controlApiRuntimeResponseSchema.parse({
        schema: CONTROL_API_RUNTIME_SCHEMA_ID,
        routerInstanceId: ROUTER_INSTANCE_ID,
        lifecycle: runtime.getLifecycleStatus(),
        concurrency: getDefaultConcurrencyManager().concurrencyStatus(now),
        inFlightRequestCount: runtime.activeRequestCount,
        liveAgents: readControlApiLiveAgentCounts(now),
        liveSessions: readControlApiLiveSessions(now),
        telemetry: RUNTIME_OBSERVATION_SIGNAL_INVENTORY
    });
}
