import assert from "node:assert/strict";
import { test } from "node:test";

import { Cli } from "incur";

import { createAutoDevelopmentRootCli } from "../src/cli/root.ts";

function commandNames(cli: Cli.Cli): string[] {
    const commands = Cli.toCommands.get(cli);
    assert.ok(commands, "the CLI has a command map");
    return commands.keys().toArray();
}

async function captureHelp(cli: Cli.Cli): Promise<string> {
    let output = "";
    await cli.serve(["gateway", "--help"], {
        stdout: (chunk) => {
            output += chunk;
        }
    });
    return output;
}

test("selected root command mounts only its group and preserves generated help", async () => {
    const fullRoot = await createAutoDevelopmentRootCli();
    const gatewayRoot = await createAutoDevelopmentRootCli(process.env, process.cwd(), "gateway");

    const fullCommandNames = commandNames(fullRoot);
    assert.ok(fullCommandNames.includes("operations"), "the full root exposes service operations");
    assert.ok(fullCommandNames.includes("gateway"), "the full root exposes host workflows");
    for (const commandName of fullCommandNames) {
        const selectedRoot = await createAutoDevelopmentRootCli(process.env, process.cwd(), commandName);
        assert.deepEqual(commandNames(selectedRoot), [commandName], `selected command ${commandName} mounts only its own group`);
    }
    assert.deepEqual(commandNames(gatewayRoot), ["gateway"]);

    const fullHelp = await captureHelp(fullRoot);
    const selectedHelp = await captureHelp(gatewayRoot);
    assert.match(selectedHelp, /Usage: autodev gateway/u);
    assert.equal(selectedHelp, fullHelp);
});
