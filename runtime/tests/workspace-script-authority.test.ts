import assert from "node:assert/strict";
import test from "node:test";

import { parseWorkspaceConfig, WORKSPACE_CONFIG_SCHEMA } from "@simulatorlife/autodev-core";

import { workspaceScriptCommands } from "../src/mcp/command-scripts.ts";
import { parseCommandCatalogue, parseCommandDefinition } from "../src/mcp/commands-catalogue.ts";
import { effectiveCommands } from "../src/mcp/commands-server.ts";
import { setExecutionContractForTests } from "../src/shared/execution-contract.ts";

const scriptEntry = { description: "Run a browser smoke check", executionClass: "validation" };

function workspaceConfig(entry: object) {
    return { schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts: { "test:single": entry } } };
}

test("a repository script cannot declare or inherit a blanket local IPC entitlement", () => {
    assert.throws(
        () => parseWorkspaceConfig(workspaceConfig({ ...scriptEntry, allowsLocalListening: true })),
        /unknown field: allowsLocalListening/u
    );
    const entry = parseWorkspaceConfig(workspaceConfig(scriptEntry)).commands?.scripts["test:single"];
    assert.ok(entry);

    const runner = parseCommandDefinition({
        description: "Run a workspace script",
        executable: "pnpm",
        args: ["run", "{script}"],
        parameters: { script: { type: "string", description: "Script", minLength: 1, maxLength: 128, forbidLeadingDash: true } },
        timeoutMs: 30_000,
        executionClass: "workspace_mutation",
        concurrency: "exclusive",
        allowsLocalListening: true
    });
    const synthesized = workspaceScriptCommands(runner, "/w", () => parseWorkspaceConfig(workspaceConfig(scriptEntry))).get("test:single")!;
    assert.equal(synthesized.allowsLocalListening, undefined);
    assert.equal(synthesized.executionClass, "validation");
    assert.equal(synthesized.parameters.script?.type === "string" && synthesized.parameters.script.enum?.[0], "test:single");
});

test("a fixed trusted local IPC command requires both its role grant and its exact workspace eligibility", (t) => {
    t.after(() => setExecutionContractForTests(null));
    const command = "local_ipc_check";
    const workspace = "owner/repository";
    setExecutionContractForTests({
        roles: {
            orchestrator: { mcp: ["commands"], mcpTools: { commands: [command] } },
            worker: { mcp: ["commands"], mcpTools: { commands: [] } }
        },
        providers: {}
    });
    const catalogue = parseCommandCatalogue({
        version: 1,
        commands: {
            [command]: {
                description: "Run one reviewed local IPC check",
                executable: "pnpm",
                args: ["run", "test:ipc"],
                timeoutMs: 30_000,
                executionClass: "validation",
                concurrency: "exclusive",
                allowsLocalListening: true,
                workspaces: [workspace]
            }
        }
    });
    const exposed = (role: string, workspaceId: string | null) =>
        effectiveCommands({ role, workspaceId, commandProfile: null, catalogue }).get(command);
    const approved = exposed("orchestrator", workspace);
    assert.ok(approved);
    assert.equal(approved.allowsLocalListening, true);
    assert.deepEqual(approved.args, ["run", "test:ipc"]);
    assert.deepEqual(approved.parameters, {});
    assert.equal(exposed("orchestrator", "owner/other"), undefined);
    assert.equal(exposed("orchestrator", null), undefined);
    assert.equal(exposed("worker", workspace), undefined);
});
