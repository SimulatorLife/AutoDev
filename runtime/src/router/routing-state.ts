/**
The process-wide binding of the canonical routing policy.

`routing.ts` owns the policy itself: the class, the configuration schema, and
the loader that validates a configuration document. This module owns the
*binding* -- the one policy this process serves, and the values derived from
it.

The split is deliberate. Importing the policy must not require a routing
configuration to exist on disk: the Runtime's ingress imports the policy to
admit a specialized allocation, and the ingress has to boot to serve worker
generations whether or not a configuration has been rendered yet. A module that
reads configuration at import time turns a missing file into a dead control
plane instead of a diagnosable error on the one request that needs it.
*/
import { loadRoutingConfig, RoutingPolicy } from "./routing.ts";

const loadedRouting = loadRoutingConfig();

export const ROUTING_CONFIG_FILE = loadedRouting.file;
export const ROUTING_POLICY = new RoutingPolicy(
  loadedRouting.config,
  loadedRouting.file
);
export const ROUTING_CONFIG = ROUTING_POLICY.config;
export const ROUTES = ROUTING_POLICY.routes;
export const ORCHESTRATOR_ALIAS = ROUTING_CONFIG.orchestrator.alias.trim();
export const ORCHESTRATOR_TIER = ROUTING_CONFIG.orchestrator.tier;
export const ORCHESTRATOR_REASONING_EFFORT = Object.freeze({
  ...ROUTING_CONFIG.orchestrator.reasoningEffort
});
export const CONFIGURED_ORCHESTRATOR_MODEL = ROUTING_POLICY.orchestratorModel;
export const CONFIGURED_SMART_MODEL = ROUTING_POLICY.smartModel;
