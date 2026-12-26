import assert from "node:assert/strict";

import type { SessionConfigOption, SetSessionConfigOptionRequest } from "@agentclientprotocol/sdk";

import type { AcpProviderLaunchSpec } from "../../src/acp/provider-profiles.ts";

/**
A successful test adapter's session options, reflecting the launch's actual
allocated model and effort. Claude's versioned models require the fresh
native verification request and return the matching proof; initial picker
options never prove a versioned model. Negative admission cases should use
explicit refused or omitted configuration instead of this successful stub.
*/
export function acpAdapterSessionConfig(launch: AcpProviderLaunchSpec) {
    const vendor = launch.routingProvider === "minimax" ? "minimax" : `custom_provider:${launch.routingProvider}`;
    const model = launch.provider === "mcode" ? `${vendor}/${launch.model}` : launch.model;
    let currentModel = model;
    let currentEffort: string | null = launch.reasoningEffort ?? null;
    let isVerified = false;
    const options = (): SessionConfigOption[] => [
        {
            id: "model",
            name: "Model",
            type: "select",
            currentValue: currentModel,
            options: [{ value: model, name: model }],
            ...(isVerified && { _meta: { autodev: { appliedModel: currentModel, source: "cli_get_settings" } } })
        },
        ...(currentEffort === null
            ? []
            : [
                  {
                      id: "reasoning_effort",
                      name: "Effort",
                      type: "select" as const,
                      currentValue: currentEffort,
                      options: [{ value: currentEffort, name: currentEffort }]
                  }
              ])
    ];
    return {
        options,
        confirm: (parameters: Pick<SetSessionConfigOptionRequest, "configId" | "value" | "_meta">) => {
            const value = String(parameters.value);
            if (parameters.configId === "model") {
                assert.equal(value, model);
                currentModel = value;
                isVerified = launch.provider === "claude" && model.startsWith("claude-");
                if (isVerified) assert.deepEqual(parameters._meta?.autodev, { requireExactModel: true });
            } else if (parameters.configId === "reasoning_effort") currentEffort = value;
            return options();
        }
    };
}
