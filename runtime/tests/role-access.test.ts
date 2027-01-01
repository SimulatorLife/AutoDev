import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

import { getDefaultExecutionContract } from "../src/shared/execution-contract.ts";
import { describeRoleAccess, roleToolRefusal } from "../src/shared/role-access.ts";
import { roleSystemPrompt } from "../src/shared/role-skills.ts";
import { roleSubagent } from "../src/shared/role-subagents.ts";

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
        const access = describeRoleAccess(role, null);
        assert.deepEqual(access.servers.map(({ server }) => server).sort(compareStrings), [...contract.mcp].sort(compareStrings), role);
        for (const { server, tools } of access.servers) {
            assert.deepEqual(tools, contract.mcpTools?.[server] && [...contract.mcpTools[server]].sort(compareStrings), `${role} ${server}`);
        }
        for (const { server, roles: holders } of access.heldByOtherRoles) {
            assert.ok(!contract.mcp.includes(server));
            assert.ok(holders.length > 0 && holders.every((holder) => roles[holder]?.mcp.includes(server)));
        }
    }
    assert.deepEqual(describeRoleAccess("no-such-role", null).servers, []);
});

test("an agent is told which skills its role holds where it works, and where to read them", (t) => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-role-skills-"));
    const previous = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
    t.after(() => {
        for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });
    process.env.HOME = root.path;
    process.env.CODEX_HOME = path.join(root.path, ".codex");
    const workspace = path.join(root.path, "project");
    const directory = path.join(workspace, ".agents", "skills");
    const install = (parent: string, name: string): string => {
        const instructions = path.join(parent, name, "SKILL.md");
        mkdirSync(path.dirname(instructions), { recursive: true });
        writeFileSync(instructions, `---\nname: ${name}\n---\n`);
        return instructions;
    };
    const user = install(path.join(root.path, ".agents", "skills"), "ccc");
    const local = install(directory, "ccc");
    install(directory, "house-style");
    // Another role's list names this one, so it is not open to every role.
    install(directory, "orchestration");

    const elsewhere = describeRoleAccess("explorer", null);
    assert.deepEqual(elsewhere.skills, [
        { name: "architecture-documentation" },
        { name: "ccc", scope: "user", instructions: user },
        { name: "lsp-mcp-server" }
    ]);
    assert.equal(elsewhere.repositorySkills, undefined);
    const access = describeRoleAccess("explorer", workspace);
    assert.deepEqual(access.skills, [
        { name: "architecture-documentation" },
        { name: "ccc", scope: "repo", instructions: local },
        { name: "lsp-mcp-server" }
    ]);
    assert.deepEqual(access.repositorySkills, { directory, names: ["house-style"] });

    // A managed agent reads the same facts in its prompt; a skill it cannot read is not named.
    const prompt = roleSystemPrompt("explorer", workspace);
    assert.ok(prompt.startsWith(roleSubagent("explorer").prompt.trimEnd()));
    assert.ok(prompt.includes(`- ccc: ${local}`));
    assert.ok(prompt.includes(`each at ${directory}/<name>/SKILL.md: house-style.`));
    assert.doesNotMatch(prompt.slice(prompt.indexOf("## Skills")), /lsp-mcp-server|orchestration/u);
    // A role that cannot read files, or is declared to go without, is told nothing.
    for (const role of ["github-worker", "browser-tester"]) assert.equal(roleSystemPrompt(role, workspace), roleSubagent(role).prompt);
});
