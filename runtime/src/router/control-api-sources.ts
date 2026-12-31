/**
The in-process sources the Control API reads: the live agent counts and session
counts, the provider model and CLI-version catalogues, the quota report, the
provider health check and live health projection, and the router status the
diagnostics report quotes.

The worker installs the sources once its services exist and removes them when
it retires, so a Control API request never reads a source the worker no
longer owns.
*/
import { agentActivity } from "@simulatorlife/autodev-runtime/agents";
import { getDefaultUsageTracker } from "@simulatorlife/autodev-runtime/router/usage";

import { setControlApiLiveAgentCountsSource, setControlApiLiveSessionsSource } from "../control-api/live-agent-source.ts";
import { setControlApiProviderModelDiscoverySource } from "../control-api/model-catalog.ts";
import { setControlApiProviderCliVersionSource, setControlApiProviderQuotaAxiSource } from "../control-api/provider-catalog.ts";
import { setControlApiAgentOccupancySource, setControlApiProviderHealthSource } from "../control-api/provider-health.ts";
import { setControlApiProviderCheckSource } from "../control-api/provider-routing-mutations.ts";
import { checkProvider, controlApiLiveAgentCounts, controlApiProviderHealth, getRouterStatus } from "./http.ts";
import { ROUTING_POLICY } from "./routing-state.ts";
import { setRouterStatusSource } from "./status-client.ts";

export interface ControlApiSourceBindings {
    readonly modelDiscovery: Parameters<typeof setControlApiProviderModelDiscoverySource>[0];
    readonly modelDiscoveryRefresh: Parameters<typeof checkProvider>[1];
    readonly cliVersions: Parameters<typeof setControlApiProviderCliVersionSource>[0];
    readonly quotaReport: Parameters<typeof setControlApiProviderQuotaAxiSource>[0];
}

/**
Publish the worker's sources to the Control API. A source the worker does not
own stays unpublished rather than publishing an empty answer.
*/
export function installControlApiSources(bindings: ControlApiSourceBindings): void {
    if (bindings.modelDiscovery) setControlApiProviderModelDiscoverySource(bindings.modelDiscovery);
    if (bindings.cliVersions) setControlApiProviderCliVersionSource(bindings.cliVersions);
    if (bindings.quotaReport) setControlApiProviderQuotaAxiSource(bindings.quotaReport);
    setControlApiProviderCheckSource((provider) => checkProvider(provider, bindings.modelDiscoveryRefresh));
    setControlApiProviderHealthSource(controlApiProviderHealth);
    setControlApiAgentOccupancySource(() => ROUTING_POLICY.inspectAgentOccupancy());
    setControlApiLiveAgentCountsSource(controlApiLiveAgentCounts);
    setControlApiLiveSessionsSource((now) => getDefaultUsageTracker().listLiveSessions(now, agentActivity)!);
    setRouterStatusSource(getRouterStatus);
}

/**
Withdraw every published source. A request that arrives after this answers
from the worker's absence rather than from a stale snapshot.
*/
export function removeControlApiSources(): void {
    setControlApiProviderModelDiscoverySource(null);
    setControlApiProviderCliVersionSource(null);
    setControlApiProviderQuotaAxiSource(null);
    setControlApiProviderCheckSource(null);
    setControlApiProviderHealthSource(null);
    setControlApiAgentOccupancySource(null);
    setControlApiLiveAgentCountsSource(null);
    setControlApiLiveSessionsSource(null);
    setRouterStatusSource(null);
}
