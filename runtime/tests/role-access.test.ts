import assert from "node:assert/strict";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

import { getDefaultExecutionContract } from "../src/shared/execution-contract.ts";
import { describeRoleAccess, roleToolRefusal } from "../src/shared/role-access.ts";

test("a refused tool names the roles that hold it and the handoff the refused role can make", () => {
    assert.equal(
        roleToolRefusal("orchestrator", "context7", "query-docs"),
        "context7__query-docs is not available to the orchestrator role. Roles that have it: docs-researcher, explorer. Delegate the work that needs it to one of those roles."
    );
    // A worker cannot delegate, so it is never told to.
    assert.equal(
        roleToolRefusal("worker", "xacpx", "delegate_request"),
        "xacpx__delegate_request is not available to the worker role. Roles that have it: orchestrator. Report what needs it to whoever gave you this task."
    );
});

test("a tool withheld by name is not attributed to roles that only hold its server", () => {
    // Smart holds the Commands server, but not its git_commit tool.
    const refusal = roleToolRefusal("smart", "commands", "git_commit");
    assert.match(refusal, /Roles that have it: .*worker/u);
    assert.doesNotMatch(refusal, /have it:[^.]*\b(?:smart|default)\b/u);
});

test("a tool no role holds is refused without inventing a handoff", () => {
    assert.equal(roleToolRefusal("worker", "commands", "no_such_tool"), "commands__no_such_tool is not available to the worker role.");
});

test("a role's access is exactly its contract, and every server it lacks names its holders", () => {
    const { roles } = getDefaultExecutionContract();
    for (const [role, contract] of Object.entries(roles)) {
        const access = describeRoleAccess(role);
        assert.deepEqual(access.servers.map(({ server }) => server).sort(compareStrings), [...contract.mcp].sort(compareStrings), role);
        for (const { server, tools } of access.servers) {
            assert.deepEqual(tools, contract.mcpTools?.[server] && [...contract.mcpTools[server]].sort(compareStrings), `${role} ${server}`);
        }
        for (const { server, roles: holders } of access.heldByOtherRoles) {
            assert.ok(!contract.mcp.includes(server));
            assert.ok(holders.length > 0 && holders.every((holder) => roles[holder]?.mcp.includes(server)));
        }
    }
    assert.deepEqual(describeRoleAccess("no-such-role").servers, []);
});
