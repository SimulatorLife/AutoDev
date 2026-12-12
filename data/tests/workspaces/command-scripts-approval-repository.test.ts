import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { parseWorkspaceConfig, WORKSPACE_CONFIG_SCHEMA } from "@simulatorlife/autodev-core";

import { readWorkspaceConfig, WorkspaceCommandScriptsApprovalRepository } from "../../src/workspaces/index.ts";

function temporary(t: test.TestContext, prefix: string): string {
    const created = mkdtempSync(path.join(tmpdir(), prefix));
    const directory = realpathSync(created);
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    return directory;
}

test("a command scripts approval round-trips owner-only and can be revoked", (t) => {
    const root = temporary(t, "autodev-script-approvals-");
    const repository = new WorkspaceCommandScriptsApprovalRepository(path.join(root, "approvals"));
    const scripts = parseWorkspaceConfig({
        schema: WORKSPACE_CONFIG_SCHEMA,
        commands: { scripts: { build: { description: "Build it", timeoutMs: 1000 } } }
    }).commands!.scripts;
    assert.equal(repository.read("owner/repo"), null);
    const approved = repository.approve("owner/repo", scripts, "2026-12-11T00:00:00.000Z");
    assert.deepEqual(repository.read("owner/repo"), approved);
    assert.deepEqual(approved.scripts, scripts);
    assert.equal(statSync(repository.rootDirectory()).mode & 0o777, 0o700);
    assert.equal(repository.read("other/repo"), null);
    assert.equal(repository.revoke("owner/repo"), true);
    assert.equal(repository.read("owner/repo"), null);
    assert.equal(repository.revoke("owner/repo"), false);
    assert.throws(() => repository.read("not-a-workspace-id"), /canonical owner\/repository/u);
});

test("autodev.jsonc is read as JSONC from the workspace root, never through a link", (t) => {
    const workspace = temporary(t, "autodev-workspace-config-");
    assert.deepEqual(readWorkspaceConfig(workspace), { status: "absent" });
    writeFileSync(
        path.join(workspace, "autodev.jsonc"),
        `// comments and trailing commas are fine
        { "schema": "${WORKSPACE_CONFIG_SCHEMA}", "commands": { "scripts": { "build": { "description": "Build it", }, }, }, }`
    );
    const read = readWorkspaceConfig(workspace);
    assert.equal(read.status, "valid");
    assert.equal(read.status === "valid" && read.config.commands?.scripts.build?.executionClass, "workspace_mutation");

    writeFileSync(path.join(workspace, "autodev.jsonc"), `{ "schema": "${WORKSPACE_CONFIG_SCHEMA}", "commandz": {} }`);
    assert.match(JSON.stringify(readWorkspaceConfig(workspace)), /unknown section: commandz/u);

    const elsewhere = temporary(t, "autodev-workspace-config-target-");
    writeFileSync(path.join(elsewhere, "real.jsonc"), `{ "schema": "${WORKSPACE_CONFIG_SCHEMA}" }`);
    rmSync(path.join(workspace, "autodev.jsonc"));
    symlinkSync(path.join(elsewhere, "real.jsonc"), path.join(workspace, "autodev.jsonc"));
    assert.match(JSON.stringify(readWorkspaceConfig(workspace)), /not a symbolic link/u);

    rmSync(path.join(workspace, "autodev.jsonc"));
    writeFileSync(path.join(workspace, "autodev.jsonc"), " ".repeat(1024 * 1024 + 1));
    assert.match(JSON.stringify(readWorkspaceConfig(workspace)), /exceeds/u);
});
