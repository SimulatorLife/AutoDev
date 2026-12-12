import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkspaceCatalogValidationError } from "@simulatorlife/autodev-data";

import { resolveWorkspaceCatalogEntryDefaults } from "../src/operations/workspace-catalog.ts";

const temporaryRoots: string[] = [];

test.after(() => {
    for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
});

test("workspace catalog defaults infer branch and profiles from a local checkout", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-workspace-defaults-"));
    temporaryRoots.push(root);
    const repositoryRoot = path.join(root, "runtime");
    const localPath = path.join(root, "project");
    mkdirSync(repositoryRoot, { recursive: true });
    mkdirSync(localPath, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "release"], { cwd: localPath });
    writeFileSync(path.join(localPath, "package.json"), JSON.stringify({ name: "project" }), "utf8");

    const entry = resolveWorkspaceCatalogEntryDefaults(repositoryRoot, {
        id: "local/project",
        localPath
    });

    assert.equal(entry.baseBranch, "release");
    assert.equal(entry.commandProfile, "npm-node");
    assert.equal(entry.validationProfile, "npm-node");
    assert.equal(entry.kind, "local");
    assert.equal(entry.visibility, "local");
    assert.equal(entry.enabled, true);
    assert.equal(entry.agentRoles, null);
});

test("workspace catalog defaults reject a relative local path", () => {
    assert.throws(
        () => resolveWorkspaceCatalogEntryDefaults("/tmp/autodev", { id: "local/project", localPath: "project" }),
        WorkspaceCatalogValidationError
    );
});
