/**
The process-wide binding of the canonical routing policy.

`routing.ts` owns the policy itself: the class, the configuration schema, and
the loader that validates the static JSONC provider registry. This module owns
the *binding* -- the one policy this process serves, and the values derived
from it.

The split is deliberate. Importing the policy must not require a routing
configuration to exist on disk: the Runtime's ingress imports the policy to
admit a specialized allocation, and the ingress has to boot to serve worker
generations whether or not a configuration has been rendered yet. A module that
reads configuration at import time turns a missing file into a dead control
plane instead of a diagnosable error on the one request that needs it.
*/
import { agentActivity } from "@simulatorlife/autodev-runtime/agents";

import { loadRoutingConfig, RoutingPolicy } from "./routing.ts";

const loadedRouting = loadRoutingConfig();

export const ROUTING_CONFIG_FILE = loadedRouting.file;
export const ROUTING_POLICY = new RoutingPolicy(loadedRouting.config, loadedRouting.file);
ROUTING_POLICY.setObservedTurns(() => agentActivity.listObservedTurns().filter((turn) => turn.isActive));
agentActivity.setRunningAgentsSource(() => ROUTING_POLICY.agentOccupancy()?.running ?? []);
export const ROUTING_CONFIG = ROUTING_POLICY.config;
export const ROUTES = ROUTING_POLICY.routes;
export const ORCHESTRATOR_ALIAS = "autodev/orchestrator";
