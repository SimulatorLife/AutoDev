import assert from "node:assert/strict";
import test from "node:test";

import { runMain } from "@simulatorlife/autodev-runtime/cli";

/**
Capture the generated Incur CLI help.
*/
async function capture(argv: string[]): Promise<string> {
    const output: string[] = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
        output.push(String(chunk));
        return true;
    }) as typeof process.stdout.write;
    try {
        await runMain(argv);
    } finally {
        process.stdout.write = originalWrite;
    }
    return output.join("");
}

/**
Parse the command names from Incur's top-level help rows.
*/
function commandNames(help: string): Set<string> {
    const names = new Set<string>();
    for (const line of help.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const name = trimmed.split(/\s+/u, 1)[0];
        if (name !== undefined) names.add(name);
    }
    return names;
}

test("root help is generated from the canonical Incur command groups", async () => {
    const help = await capture(["--help"]);
    const names = commandNames(help);

    for (const command of [
        "check",
        "operations",
        "config",
        "workspaces",
        "render",
        "router",
        "repo",
        "qualify",
        "playtest",
        "install",
        "lease",
        "gateway",
        "xacpx"
    ]) {
        assert.ok(names.has(command), `Incur root help includes the ${command} command group`);
    }

    assert.doesNotMatch(help, /Render target arguments|Lease arguments|Consumer config arguments/u);
});

test("runtime operation help is generated from the canonical operation tree", async () => {
    const help = await capture(["operations", "--help"]);
    const names = commandNames(help);

    assert.ok(names.has("get-runtime-status"));
    assert.ok(names.has("get-control-api-contract"));
    // The canonical operations tree names the Playtesting group `playtesting`;
    // the host-only `playtest` group is a local workflow, not an operation tree.
    assert.ok(names.has("playtesting"), "the operation help includes the playtesting group");
});

test("host workflow help exposes typed commands and options from Incur definitions", async () => {
    const configHelp = await capture(["config", "--help"]);
    const routerHelp = await capture(["router", "--help"]);
    const gatewayHelp = await capture(["gateway", "--help"]);

    assert.ok(commandNames(configHelp).has("show"));
    assert.ok(commandNames(configHelp).has("import"));
    assert.ok(commandNames(routerHelp).has("rollback"));
    assert.ok(commandNames(gatewayHelp).has("check-tasks"));
});
