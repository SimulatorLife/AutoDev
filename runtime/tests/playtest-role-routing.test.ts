import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { declaredDelegatedRoleNames } from "../src/shared/execution-contract.ts";
import { roleSubagent } from "../src/shared/role-subagents.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

test("playtester and playtest-analyst are declared as role subagents", () => {
    for (const role of ["playtester", "playtest-analyst"]) assert.equal(roleSubagent(role, repositoryRoot).kind, "leaf", role);
});

test("router resolves playtest role names, aliases, and dynamic candidates", () => {
    const delegatedRoles = declaredDelegatedRoleNames();
    assert.ok(delegatedRoles.includes("playtester"), "declared delegated roles must include playtester");
    assert.ok(delegatedRoles.includes("playtest-analyst"), "declared delegated roles must include playtest-analyst");

    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile);
    assert.equal(policy.roleForModel("autodev/playtester"), "playtester");
    assert.equal(policy.roleForModel("autodev/playtest-analyst"), "playtest-analyst");
    assert.equal(policy.scopeForRole("playtester"), "subagent");
    assert.equal(policy.scopeForRole("playtest-analyst"), "subagent");

    policy.setDiscoveredProviderModels("codex", [{ id: "gpt-6-luna", displayName: "GPT-6 Luna", routeability: { status: "supported" } }], {
        status: "observed"
    });

    const playtesterCandidates = policy.roleCandidates("playtester");
    assert.ok(playtesterCandidates.length > 0);

    const analystCandidates = policy.roleCandidates("playtest-analyst");
    assert.ok(analystCandidates.length > 0);
});

test("execution contract defines read-only playtest roles with scoped tools", () => {
    const contractPath = join(repositoryRoot, "config/execution-contract.json");
    const contract = JSON.parse(readFileSync(contractPath, "utf8")) as {
        roles: Record<
            string,
            {
                kind: string;
                readOnly: boolean;
                mcp: string[];
                skills: string[];
                mcpTools?: Record<string, string[]>;
                mcpEnvVars?: Record<string, string[]>;
            }
        >;
    };

    const playtester = contract.roles.playtester;
    assert.ok(playtester, "playtester must be declared in execution contract");
    assert.equal(playtester.kind, "leaf");
    assert.equal(playtester.readOnly, true);
    assert.deepEqual(playtester.mcp, ["playtest"]);
    assert.deepEqual(playtester.skills, ["game-playtesting"]);
    assert.deepEqual(playtester.mcpTools?.playtest, [
        "playtest.capabilities",
        "playtest.run",
        "playtest.lookupRequest",
        "playtest.wait",
        "playtest.activeRuns",
        "playtest.cancel",
        "playtest.listEpisodes",
        "playtest.readEpisode",
        "playtest.readWindow"
    ]);

    const analyst = contract.roles["playtest-analyst"];
    assert.ok(analyst, "playtest-analyst must be declared in execution contract");
    assert.equal(analyst.kind, "leaf");
    assert.equal(analyst.readOnly, true);
    assert.deepEqual(analyst.mcp, ["playtest"]);
    assert.deepEqual(analyst.skills, ["playtest-analysis"]);
    assert.deepEqual(analyst.mcpTools?.playtest, [
        "playtest.listEpisodes",
        "playtest.readEpisode",
        "playtest.readWindow",
        "playtest.prepareReview",
        "playtest.metrics",
        "playtest.compare",
        "playtest.submitReview",
        "playtest.submitDiscoveryReview",
        "playtest.submitCrossSessionSynthesis"
    ]);
    // The analyst MCP server refuses to start without the analysis kind, so the
    // allowlist has to carry it through to the child process.
    assert.ok(
        contract.roles["playtest-analyst"]?.mcpEnvVars?.playtest?.includes("AUTODEV_PLAYTEST_ANALYSIS_KIND"),
        "playtest-analyst must forward AUTODEV_PLAYTEST_ANALYSIS_KIND to the playtest MCP server"
    );

    // Ensure smart role does not have playtest MCP server added
    const smart = contract.roles.smart;
    assert.ok(smart, "smart must be declared");
    assert.ok(!smart.mcp.includes("playtest"), "smart must not inherit playtest");
});
