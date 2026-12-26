import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { compareStrings, PLAYTEST_EPISODE_TOOL_NAMES } from "@simulatorlife/autodev-core";

import { externalMcpBackend } from "../src/mcp/chatgpt-filesystem-sandbox.ts";
import { resolveReviewedFromRoleContract } from "../src/platform/mcp-gateway-discovery.ts";
import { roleContract } from "../src/shared/execution-contract.ts";

const REPOSITORY_ROOT = path.resolve(import.meta.dirname, "../..");

/**
Every server a gateway could offer, each answering discovery with a tool of
its own, so what a role is offered shows which servers it reached.
*/
const CATALOGUE: Record<string, Record<string, unknown>> = Object.fromEntries(
    ["filesystem", "lsp", "cocoindex-code", "code-graph", "commands", "playwright", "playtest"].map((server) => [
        server,
        { command: "fixture-" + server }
    ])
);

async function reviewed(role: string): Promise<Record<string, string[]>> {
    const codexHome = mkdtempSync(path.join(tmpdir(), "episode-discovery-"));
    try {
        const result = await resolveReviewedFromRoleContract(
            { repositoryRoot: REPOSITORY_ROOT, home: codexHome, codexHome },
            CATALOGUE,
            role,
            REPOSITORY_ROOT,
            process.execPath,
            {},
            {},
            {
                backend: externalMcpBackend,
                hasSecret: () => true,
                commandCatalogue: () => "fixture-catalogue",
                discoverTools: (server) => Promise.resolve([server + ".tool"])
            },
            path.join(REPOSITORY_ROOT, "runtime/src")
        );
        return result.reviewed;
    } finally {
        rmSync(codexHome, { recursive: true, force: true });
    }
}

test("the shared gateway offers the playtester no workspace server: no files, no shell, no general browser", async () => {
    assert.deepEqual(roleContract("playtester").mcp, ["playtest"]);
    assert.deepEqual(await reviewed("playtester"), {});
    // The same discovery reaches a browser-testing role's general browser, so
    // the playtester's empty surface is its role's scope and not a fixture gap.
    assert.ok(Object.keys(await reviewed("browser-tester")).length > 0);
});

test("the playtester's role grant names the episode tools and nothing else", () => {
    const contract = roleContract("playtester");
    const granted = (contract.mcpTools as Record<string, readonly string[]> | undefined)?.playtest ?? [];
    assert.deepEqual(granted.toSorted(compareStrings), PLAYTEST_EPISODE_TOOL_NAMES.toSorted(compareStrings));
    assert.equal(contract.shell, false);
    assert.equal(contract.readOnly, true);
});
