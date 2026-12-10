import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { compareStrings } from "@simulatorlife/autodev-core";
import { readRuleSyncSubagent, type RuleSyncSubagent, SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";

const subagentsDirectory = fileURLToPath(new URL(`../${SUBAGENTS_SOURCE}/`, import.meta.url));

function role(name: string): RuleSyncSubagent {
    return readRuleSyncSubagent(subagentsDirectory, name);
}

function playtestTools(subagent: RuleSyncSubagent): string[] {
    const tools = subagent.mcp.playtest?.tools;
    assert.ok(tools, `${subagent.name} must grant an allowlisted playtest MCP server`);
    return [...tools];
}

// Source-code-write-capable or delegation-capable MCP servers that neither
// role may ever be granted; both roles are source-read-only and leaf-only.
const FORBIDDEN_SERVERS = ["lsp", "cocoindex-code", "codegraphcontext", "playwright", "context7", "xacpx", "github"];

function assertBoundedPlaytestRole(subagent: RuleSyncSubagent): void {
    assert.equal(subagent.kind, "leaf");
    assert.equal(subagent.readOnly, true);
    assert.equal(subagent.shell, false);
    assert.equal(subagent.hooks, false);
    assert.equal(subagent.webResearch, undefined);
    assert.deepEqual(Object.keys(subagent.mcp), ["playtest"]);
    for (const name of FORBIDDEN_SERVERS) assert.equal(Object.hasOwn(subagent.mcp, name), false, `${subagent.name} must not be granted ${name}`);
    assert.equal(subagent.skills.includes("orchestration"), false);
}

test("the playtester role is read-only, leaf-only, and run/read-scoped", () => {
    const playtester = role("playtester");
    assertBoundedPlaytestRole(playtester);
    const tools = playtestTools(playtester);
    assert.deepEqual(
        tools.sort(compareStrings),
        [
            "playtest.activeRuns",
            "playtest.cancel",
            "playtest.capabilities",
            "playtest.listEpisodes",
            "playtest.lookupRequest",
            "playtest.readEpisode",
            "playtest.readWindow",
            "playtest.run",
            "playtest.wait"
        ].sort(compareStrings)
    );
    // Run-only/result-read authority: never evidence-review, compare, or
    // findings/issue-write commands reserved for playtest-analyst/root.
    for (const forbidden of [
        "playtest.metrics",
        "playtest.compare",
        "playtest.prepareReview",
        "playtest.submitReview",
        "playtest.branch",
        "playtest.findings"
    ]) {
        assert.equal(tools.includes(forbidden), false, forbidden);
    }
    assert.deepEqual(playtester.skills, ["game-playtesting"]);
});

test("the playtest-analyst role is read-only and evidence-scoped", () => {
    const analyst = role("playtest-analyst");
    assertBoundedPlaytestRole(analyst);
    const tools = playtestTools(analyst);
    assert.deepEqual(
        tools.sort(compareStrings),
        [
            "playtest.compare",
            "playtest.listEpisodes",
            "playtest.metrics",
            "playtest.prepareReview",
            "playtest.readEpisode",
            "playtest.readWindow",
            "playtest.submitReview",
            "playtest.submitDiscoveryReview",
            "playtest.submitCrossSessionSynthesis"
        ].sort(compareStrings)
    );
    // Evidence/review authority only: never run/branch gameplay or write
    // findings/issues directly.
    for (const forbidden of ["playtest.run", "playtest.branch", "playtest.capabilities", "playtest.findings"]) {
        assert.equal(tools.includes(forbidden), false, forbidden);
    }

    // The playtest MCP server refuses to start unless the analysis kind reaches
    // it, so the allowlist has to carry the whole analyst session context.
    const environmentVariables = analyst.mcp.playtest?.envVars ?? [];
    for (const required of [
        "AUTODEV_PLAYTEST_ROLE",
        "AUTODEV_PLAYTEST_WORKSPACE_ID",
        "AUTODEV_PLAYTEST_ACTOR_ID",
        "AUTODEV_PLAYTEST_TASK_ID",
        "AUTODEV_PLAYTEST_RUN_ID",
        "AUTODEV_PLAYTEST_ANALYSIS_ID",
        "AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS",
        "AUTODEV_PLAYTEST_ANALYSIS_KIND",
        "AUTODEV_PLAYTEST_REPOSITORY_ROOT"
    ]) {
        assert.ok(environmentVariables.includes(required), `playtest-analyst must forward ${required} to the playtest MCP server`);
    }
    assert.deepEqual(analyst.skills, ["playtest-analysis"]);
});

test("the playtester prompt forbids code/issue writes and self-critique", () => {
    const { prompt } = role("playtester");
    assert.match(prompt, /playtest\.run/);
    assert.match(prompt, /do not .*edit|source-code read-only/i);
    assert.match(prompt, /GitHub issues?/i);
    assert.match(prompt, /Do not critique your own gameplay/i);
});

test("the playtest-analyst prompt forbids run/branch authority and direct issue creation", () => {
    const { prompt } = role("playtest-analyst");
    assert.match(prompt, /playtest\.submitReview/);
    assert.match(prompt, /playtest\.submitDiscoveryReview/);
    assert.match(prompt, /Runtime-computed metric aggregation supplied with the task/u);
    assert.match(prompt, /Do not recompute it, average episode percentages/u);
    assert.match(prompt, /never run, branch, or extend gameplay/i);
    assert.match(prompt, /Do not create, comment on, or close a GitHub issue/i);
    assert.match(prompt, /read-only for source code/i);
});
