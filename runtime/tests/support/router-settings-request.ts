import assert from "node:assert/strict";

import { updateRouterSettings } from "../../src/control-api/router-settings.ts";
import { createAutoDevelopmentCli } from "../../src/operations/autodev.ts";
import {
    ROUTER_SETTINGS_UPDATE_RPC_METHOD,
    RouterSettingsMutationError,
    routerSettingsUpdateRpcSchema
} from "../../src/shared/router-settings-contract.ts";
import { XacpxOrchestrationError } from "../../src/xacpx/orchestration-client.ts";

/**
Answer a settings change as the running Router does, without a socket: the
request and the reply are copies, and a refusal keeps its code.
*/
export async function requestRouterSettings(_socketPath: string, method: string, parameters: Record<string, unknown>): Promise<unknown> {
    if (method === "coordinator.register_external") return null;
    assert.equal(method, ROUTER_SETTINGS_UPDATE_RPC_METHOD);
    const { operatorActor, update } = routerSettingsUpdateRpcSchema.parse(structuredClone(parameters));
    assert.ok(operatorActor, "an operator makes the change");
    try {
        return structuredClone(await updateRouterSettings(update, operatorActor));
    } catch (error) {
        if (error instanceof RouterSettingsMutationError) throw new XacpxOrchestrationError(error.code, error.message);
        throw error;
    }
}

/**
The Control API's operations with their settings changes answered in process.
*/
export function routerSettingsOperationsCli(
    environment: NodeJS.ProcessEnv,
    actor: { readonly actor: string; readonly role: string }
): ReturnType<typeof createAutoDevelopmentCli> {
    return createAutoDevelopmentCli({
        environment,
        operatorActor: actor.role === "operator" ? actor.actor : null,
        request: requestRouterSettings
    });
}
