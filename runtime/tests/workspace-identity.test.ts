import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { identifyProject } from "@simulatorlife/autodev-data/workspaces";

import { workspaceTelemetryKey } from "../src/telemetry/otel-resource-context.ts";
import { safeAutoDevelopmentWorkspaceKey } from "../src/telemetry/resource-context/index.ts";

function initializeRepository(directory: string): void {
    mkdirSync(directory, { recursive: true });
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", directory]);
    execFileSync("git", [
        "-C",
        directory,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "fixture"
    ]);
    execFileSync("git", ["-C", directory, "remote", "add", "origin", "https://github.com/fixture/shared.git"]);
}

test("nested Git paths and linked worktrees use the physical project identity", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-workspace-identity-"));
    const root = realpathSync(temporary.path);
    const repository = path.join(root, "project");
    const linked = path.join(root, "project-linked");
    initializeRepository(repository);
    execFileSync("git", ["-C", repository, "worktree", "add", "--quiet", "-b", "feature", linked]);
    const nested = path.join(repository, "src", "runtime");
    mkdirSync(nested, { recursive: true });

    const expected = identifyProject(repository).projectId;
    assert.match(expected, /^project-[0-9a-f]{64}$/u);
    assert.equal(workspaceTelemetryKey(repository), expected);
    assert.equal(workspaceTelemetryKey(nested), expected);
    assert.equal(workspaceTelemetryKey(linked), expected);
    assert.equal(safeAutoDevelopmentWorkspaceKey(expected), expected);
});

test("independent clones and same-basename non-Git directories remain distinct", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-workspace-identity-"));
    const root = realpathSync(temporary.path);
    const firstClone = path.join(root, "first", "same");
    const secondClone = path.join(root, "second", "same");
    initializeRepository(firstClone);
    initializeRepository(secondClone);

    const firstDirectory = path.join(root, "directory-one", "shared");
    const secondDirectory = path.join(root, "directory-two", "shared");
    mkdirSync(firstDirectory, { recursive: true });
    mkdirSync(secondDirectory, { recursive: true });

    assert.notEqual(workspaceTelemetryKey(firstClone), workspaceTelemetryKey(secondClone));
    assert.notEqual(workspaceTelemetryKey(firstDirectory), workspaceTelemetryKey(secondDirectory));
    assert.equal(workspaceTelemetryKey(firstDirectory), identifyProject(firstDirectory).projectId);
});

test("missing workspace paths stay unattributed instead of falling back to a basename", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-workspace-identity-"));
    const missing = path.join(realpathSync(temporary.path), "not-created");
    assert.equal(workspaceTelemetryKey(missing), null);
    assert.equal(safeAutoDevelopmentWorkspaceKey(`project-${"a".repeat(64)}`), `project-${"a".repeat(64)}`);
    assert.equal(safeAutoDevelopmentWorkspaceKey(`project-${"A".repeat(64)}`), null);
});
