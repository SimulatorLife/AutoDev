import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempDisposableSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { identifyProject } from "@simulatorlife/autodev-data/workspaces";

import { resolveCommandsScope } from "../src/mcp/commands-main.ts";
import { effectiveCommands } from "../src/mcp/commands-server.ts";

const MODULE_DIRECTORY = path.resolve(import.meta.dirname, "../src/mcp");

test("physical project attribution keeps genuine linked worktrees together without granting entitlements", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "ad-entitlement-"));
    const home = realpathSync(temporary.path);
    const approved = path.join(home, "approved");
    const linked = path.join(home, "linked");
    const spoof = path.join(home, "spoof");
    const host = path.join(home, "host");
    mkdirSync(host);
    for (const directory of [approved, spoof]) {
        mkdirSync(directory);
        const git = (...arguments_: string[]) => execFileSync("git", ["-C", directory, ...arguments_], { stdio: "ignore" });
        git("init", "--quiet", "--initial-branch=main");
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture");
        git("remote", "add", "origin", "https://github.com/fixture/project.git");
        writeFileSync(path.join(directory, "pnpm-workspace.yaml"), "packages: []\n");
    }
    execFileSync("git", ["-C", approved, "worktree", "add", "--detach", linked], { stdio: "ignore" });
    writeFileSync(path.join(linked, "pnpm-workspace.yaml"), "packages: []\n");
    mkdirSync(path.join(spoof, "scripts"));
    mkdirSync(path.join(spoof, "console"));
    writeFileSync(path.join(spoof, "scripts", "run-scoped-check.ts"), "");
    writeFileSync(path.join(spoof, "knip.jsonc"), "{}");
    writeFileSync(path.join(spoof, "console", "package.json"), "{}");

    const catalogPath = path.join(host, "workspaces.json");
    const declaration = {
        schema: "autodev-workspaces-v1",
        workspaces: [{ id: "fixture/project", localPath: approved, commandProfile: "autodev", baseBranch: "main", enabled: false, agentRoles: null }]
    };
    writeFileSync(catalogPath, JSON.stringify(declaration));
    const environment = {
        ...process.env,
        HOME: home,
        AUTODEV_HOME: host,
        AUTODEV_WORKSPACES_FILE: catalogPath,
        AUTODEV_CONSUMER_CONFIG_FILE: path.join(host, "consumer.json")
    };
    const scope = (workspace: string, { assertions = [], overrides = {} }: { assertions?: string[]; overrides?: NodeJS.ProcessEnv } = {}) =>
        resolveCommandsScope({
            moduleDirectory: MODULE_DIRECTORY,
            env: { ...environment, ...overrides },
            args: ["--role", "orchestrator", "--workspace", workspace, ...assertions]
        });

    // A forged launch assertion was previously accepted even though the
    // exact selected physical checkout was unrelated to the host catalog.
    assert.throws(
        () => scope(spoof, { assertions: ["--workspace-id", "fixture/project", "--command-profile", "autodev"] }),
        /contradicts the host-authorized/u
    );
    const approvedProjectId = identifyProject(approved).projectId;
    const registered = scope(approved);
    assert.equal(registered.workspaceId, "fixture/project");
    assert.equal(registered.observedProjectId, approvedProjectId);
    assert.equal(registered.commandProfile, "autodev");
    assert.equal(registered.isGithubWorkspace, true);
    assert.equal(registered.isAuthorized(), true);
    assert.equal(registered.delivery, "local", "a workspace that says nothing commits to its base branch");
    const pullRequests = { ...declaration, workspaces: [{ ...declaration.workspaces[0], delivery: "github-pr" }] };
    writeFileSync(catalogPath, JSON.stringify(pullRequests));
    assert.equal(registered.isAuthorized(), false, "a grant made under the earlier delivery ends");
    assert.equal(scope(approved).delivery, "github-pr");
    writeFileSync(catalogPath, JSON.stringify(declaration));
    assert.equal(effectiveCommands(registered).get("git_push")?.requiresGitHubPushTransport, true);
    for (const workspace of [linked, spoof]) {
        const ordinary = scope(workspace);
        assert.equal(ordinary.workspaceId, null);
        assert.equal(ordinary.observedProjectId, identifyProject(workspace).projectId);
        assert.equal(ordinary.observedProjectId === approvedProjectId, workspace === linked);
        assert.equal(ordinary.isGithubWorkspace, false);
        assert.equal(ordinary.commandProfile, "pnpm-node");
        assert.equal(ordinary.isAuthorized(), true);
        assert.ok(effectiveCommands(ordinary).has("git_status"));
        assert.throws(() => scope(workspace, { assertions: ["--workspace-id", "fixture/project"] }), /contradicts the host-authorized/u);
        assert.throws(() => scope(workspace, { assertions: ["--command-profile", "autodev"] }), /contradicts the host-authorized/u);
        assert.throws(() => scope(workspace, { overrides: { AUTODEV_MCP_WORKSPACE_ID: "fixture/project" } }), /contradicts the host-authorized/u);
        assert.throws(() => scope(workspace, { overrides: { AUTODEV_MCP_COMMAND_PROFILE: "autodev" } }), /contradicts the host-authorized/u);
    }
    assert.throws(
        () => scope(approved, { assertions: ["--workspace-id", "fixture/project"], overrides: { AUTODEV_MCP_WORKSPACE_ID: "foreign/project" } }),
        /contradicts the host-authorized/u
    );
    const inside = path.join(spoof, "workspaces.json");
    writeFileSync(inside, JSON.stringify({ ...declaration, workspaces: [{ ...declaration.workspaces[0], localPath: spoof }] }));
    assert.equal(scope(spoof, { overrides: { AUTODEV_WORKSPACES_FILE: inside } }).workspaceId, null);
    const symbolic = path.join(host, "catalog-symlink.json");
    const hard = path.join(host, "catalog-hardlink.json");
    symlinkSync(inside, symbolic);
    linkSync(inside, hard);
    for (const alias of [symbolic, hard]) {
        assert.equal(scope(spoof, { overrides: { AUTODEV_WORKSPACES_FILE: alias } }).workspaceId, null);
    }
    writeFileSync(catalogPath, JSON.stringify({ ...declaration, workspaces: [{ ...declaration.workspaces[0], kind: "local" }] }));
    assert.equal(registered.isAuthorized(), false);
    const local = scope(approved);
    assert.equal(local.workspaceId, "fixture/project");
    assert.equal(local.isGithubWorkspace, false);
    writeFileSync(catalogPath, JSON.stringify({ ...declaration, workspaces: [] }));
    assert.equal(local.isAuthorized(), false);
    assert.equal(registered.isAuthorized(), false);
    assert.equal(scope(approved).workspaceId, null);
});
