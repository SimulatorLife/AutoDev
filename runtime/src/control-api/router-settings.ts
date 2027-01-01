import {
    CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME,
    CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME,
    CONTROL_API_PROVIDERS_RESET_OPERATION_NAME
} from "@simulatorlife/autodev-core";

import type { RouterSettingsUpdate } from "../shared/router-settings-contract.ts";
import { updateAgentEnablement } from "./agent-mutations.ts";
import { updateRuntimeConcurrency } from "./concurrency-mutations.ts";
import { updateModelEnablement } from "./model-mutations.ts";
import {
    createProviderRoutingRpcHandler,
    resetProviderSettings,
    runProviderCheck,
    updateProviderHost,
    updateProviderLimits
} from "./provider-routing-mutations.ts";

/**
Apply one settings change inside the Router that holds and saves the settings.
*/
export function updateRouterSettings({ operation, options }: RouterSettingsUpdate, actor: string): Promise<unknown> {
    switch (operation) {
        case CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME: {
            return updateProviderLimits(options, actor);
        }
        case CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME: {
            return updateProviderHost(options, actor);
        }
        case CONTROL_API_PROVIDERS_RESET_OPERATION_NAME: {
            return resetProviderSettings(options, actor);
        }
        case CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME: {
            return runProviderCheck(options, actor);
        }
        case CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME: {
            return updateModelEnablement(options, actor);
        }
        case CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME: {
            return updateAgentEnablement(options, actor);
        }
        case CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME: {
            return updateRuntimeConcurrency(options, actor);
        }
        default: {
            return operation satisfies never;
        }
    }
}

/**
The settings changes the Router answers over its orchestration socket.
*/
export function routerSettingsHandlers(readInventory: (role: string) => unknown) {
    return { updateProviderRouting: createProviderRoutingRpcHandler(readInventory), updateRouterSettings };
}
