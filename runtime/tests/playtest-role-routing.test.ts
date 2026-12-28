import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PLAYTEST_EPISODE_TOOL_NAMES, PLAYTESTS_ANALYST_ROLE } from "@simulatorlife/autodev-core";

import { RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { declaredDelegatedRoleNames } from "../src/shared/execution-contract.ts";
import { roleSubagent } from "../src/shared/role-subagents.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

test("playtester and the Core analyst role are declared as role subagents", () => {
    for (const role of ["playtester", PLAYTESTS_ANALYST_ROLE]) assert.equal(roleSubagent(role, repositoryRoot).kind, "leaf", role);
});

test("router resolves playtest role names, aliases, and dynamic candidates", () => {
    const delegatedRoles = declaredDelegatedRoleNames();
    assert.ok(delegatedRoles.includes("playtester"), "declared delegated roles must include playtester");
    assert.ok(delegatedRoles.includes(PLAYTESTS_ANALYST_ROLE), `declared delegated roles must include ${PLAYTESTS_ANALYST_ROLE}`);

    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile);
    assert.equal(policy.roleForModel("autodev/playtester"), "playtester");
    assert.equal(policy.roleForModel(`autodev/${PLAYTESTS_ANALYST_ROLE}`), PLAYTESTS_ANALYST_ROLE);
    assert.equal(policy.scopeForRole("playtester"), "subagent");
    assert.equal(policy.scopeForRole(PLAYTESTS_ANALYST_ROLE), "subagent");

    policy.setDiscoveredProviderModels("codex", [{ id: "gpt-6-luna", displayName: "GPT-6 Luna", routeability: { status: "supported" } }], {
        status: "observed"
    });

    const playtesterCandidates = policy.roleCandidates("playtester");
    assert.ok(playtesterCandidates.length > 0);

    const analystCandidates = policy.roleCandidates(PLAYTESTS_ANALYST_ROLE);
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
    assert.deepEqual(playtester.mcpTools?.playtest, PLAYTEST_EPISODE_TOOL_NAMES);

    const analyst = contract.roles[PLAYTESTS_ANALYST_ROLE];
    assert.ok(analyst, `${PLAYTESTS_ANALYST_ROLE} must be declared in execution contract`);
    assert.equal(analyst.kind, "leaf");
    assert.equal(analyst.readOnly, true);
    assert.deepEqual(analyst.mcp, ["playtest"]);
    assert.deepEqual(analyst.skills, ["playtest-analysis"]);
    assert.deepEqual(analyst.mcpTools?.playtest, [
        "playtest.listEpisodes",
        "playtest.readEpisode",
        "playtest.readWindow",
        "playtest.prepareReview",
        "playtest.submitDiscoveryReview"
    ]);
    // Ensure smart role does not have playtest MCP server added
    const smart = contract.roles.smart;
    assert.ok(smart, "smart must be declared");
    assert.ok(!smart.mcp.includes("playtest"), "smart must not inherit playtest");
});
