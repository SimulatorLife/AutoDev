import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";
import { parse } from "smol-toml";

const repositoryRoot = new URL("../", import.meta.url);

function readToml(relativePath: string): Record<string, unknown> {
    const text = readFileSync(new URL(relativePath, repositoryRoot), "utf8");
    return parse(text) as Record<string, unknown>;
}

function readText(relativePath: string): string {
    return readFileSync(new URL(relativePath, repositoryRoot), "utf8");
}

function mcpServers(role: Record<string, unknown>): Record<string, unknown> {
    const servers = role.mcp_servers;
    assert.ok(servers && typeof servers === "object" && !Array.isArray(servers), "role must declare [mcp_servers.*] tables");
    return servers as Record<string, unknown>;
}

function isServerEnabled(servers: Record<string, unknown>, name: string): boolean {
    const server = servers[name];
    if (!server || typeof server !== "object") return false;
    return (server as Record<string, unknown>).enabled === true;
}

function playtestEnabledTools(servers: Record<string, unknown>): string[] {
    const server = servers.playtest;
    assert.ok(server && typeof server === "object", "expected [mcp_servers.playtest] to be declared");
    const tools = (server as Record<string, unknown>).enabled_tools;
    assert.ok(Array.isArray(tools), "[mcp_servers.playtest].enabled_tools must be an array");
    return tools as string[];
}

function skillEnabled(role: Record<string, unknown>, skillName: string): boolean | undefined {
    const skills = role.skills as { config?: Array<Record<string, unknown>> } | undefined;
    const entry = skills?.config?.find((config) => config.name === skillName);
    return entry?.enabled as boolean | undefined;
}

function mcpEnvironmentVariables(servers: Record<string, unknown>, name: string): string[] {
    const server = servers[name];
    assert.ok(server && typeof server === "object", `expected [mcp_servers.${name}] to be declared`);
    const variables = (server as Record<string, unknown>).env_vars;
    assert.ok(Array.isArray(variables), `[mcp_servers.${name}].env_vars must be an array`);
    return variables as string[];
}

// Source-code-write-capable or delegation-capable MCP servers that neither
// new role may ever enable; both roles are source-read-only and leaf-only.
const FORBIDDEN_SERVERS = ["lsp", "cocoindex-code", "codegraphcontext", "playwright", "context7", "codex_app"];

test("playtester.toml is read-only, leaf-only, and run/read-scoped", () => {
    const role = readToml("agents/roles/playtester.toml");
    const raw = readText("agents/roles/playtester.toml");
    assert.equal(role.name, "playtester");
    assert.equal(role.sandbox_mode, undefined);
    assert.match(raw, /^# role-access: read-only$/mu);
    // Runs on Codex's own account and models; no Router provider or alias.
    assert.equal(role.model, undefined);
    assert.equal(role.model_provider, undefined);

    const servers = mcpServers(role);
    for (const name of FORBIDDEN_SERVERS) {
        assert.equal(isServerEnabled(servers, name), false, `playtester must not enable [mcp_servers.${name}]`);
    }

    assert.equal(isServerEnabled(servers, "playtest"), true);
    const tools = playtestEnabledTools(servers);
    assert.deepEqual(
        [...tools].sort(compareStrings),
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

    assert.equal(skillEnabled(role, "orchestration"), false);
    assert.equal(skillEnabled(role, "game-playtesting"), true);
});

test("playtest-analyst.toml reuses autodev/smart but overrides to read-only, evidence-scoped access", () => {
    const role = readToml("agents/roles/playtest-analyst.toml");
    const raw = readText("agents/roles/playtest-analyst.toml");
    assert.equal(role.name, "playtest-analyst");
    assert.equal(role.sandbox_mode, undefined);
    assert.match(raw, /^# role-access: read-only$/mu);
    // Runs on Codex's own account and models; no Router provider or alias.
    assert.equal(role.model, undefined);
    assert.equal(role.model_provider, undefined);

    const servers = mcpServers(role);
    for (const name of FORBIDDEN_SERVERS) {
        assert.equal(isServerEnabled(servers, name), false, `playtest-analyst must not enable [mcp_servers.${name}]`);
    }
    const tools = role.tools as Record<string, unknown> | undefined;
    assert.equal(tools?.web_search, false);

    assert.equal(isServerEnabled(servers, "playtest"), true);
    const playtestTools = playtestEnabledTools(servers);
    assert.deepEqual(
        [...playtestTools].sort(compareStrings),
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
        assert.equal(playtestTools.includes(forbidden), false, forbidden);
    }

    // The playtest MCP server refuses to start unless the analysis kind reaches
    // it, so the allowlist has to carry the whole analyst session context.
    const playtestEnvironmentVariables = mcpEnvironmentVariables(servers, "playtest");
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
        assert.ok(playtestEnvironmentVariables.includes(required), `playtest-analyst must forward ${required} to the playtest MCP server`);
    }

    assert.equal(skillEnabled(role, "orchestration"), false);
    assert.equal(skillEnabled(role, "playtest-analysis"), true);
});

test("playtester prompt forbids code/issue writes and self-critique", () => {
    const prompt = readText("agents/prompts/roles/playtester.md");
    assert.match(prompt, /playtest\.run/);
    assert.match(prompt, /do not .*edit|source-code read-only/i);
    assert.match(prompt, /GitHub issues?/i);
    assert.match(prompt, /Do not critique your own gameplay/i);
});

test("playtest-analyst prompt forbids run/branch authority and direct issue creation", () => {
    const prompt = readText("agents/prompts/roles/playtest-analyst.md");
    assert.match(prompt, /playtest\.submitReview/);
    assert.match(prompt, /playtest\.submitDiscoveryReview/);
    assert.match(prompt, /Runtime-computed metric aggregation supplied with the task/u);
    assert.match(prompt, /Do not recompute it, average episode percentages/u);
    assert.match(prompt, /never run, branch, or extend gameplay/i);
    assert.match(prompt, /Do not create, comment on, or close a GitHub issue/i);
    assert.match(prompt, /read-only for source code/i);
});
