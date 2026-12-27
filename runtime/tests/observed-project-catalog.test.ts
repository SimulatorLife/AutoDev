import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { recordProjectObservation } from "@simulatorlife/autodev-data/workspaces";

import { readWorkspaceCatalog } from "../src/operations/workspace-catalog.ts";

function setEnvironmentValue(name: string, value: string | undefined): void {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
}

test("the Workspaces read groups observed checkouts by physical project without adding permissions", () => {
    const collator = new Intl.Collator("en");
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observed-workspaces-"));
    const root = realpathSync(temporary.path);
    const repositoryRoot = path.join(root, "runtime");
    const primary = path.join(root, "project");
    const linked = path.join(root, "project-feature");
    const configDirectory = path.join(root, "consumer-config");
    const catalogPath = path.join(configDirectory, "workspaces.json");
    mkdirSync(repositoryRoot);
    mkdirSync(configDirectory, { mode: 0o700 });
    writeFileSync(catalogPath, JSON.stringify({ schema: "autodev-workspaces-v1", workspaces: [] }));
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", primary]);
    execFileSync("git", [
        "-C",
        primary,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "fixture"
    ]);
    execFileSync("git", ["-C", primary, "remote", "add", "origin", "https://github.com/fixture/project.git"]);
    execFileSync("git", ["-C", primary, "worktree", "add", "--quiet", "-b", "feature", linked]);

    const environment = { ...process.env, HOME: root, AUTODEV_CONFIG_DIR: configDirectory, AUTODEV_WORKSPACES_FILE: catalogPath };
    const previous = {
        HOME: process.env.HOME,
        AUTODEV_CONFIG_DIR: process.env.AUTODEV_CONFIG_DIR,
        AUTODEV_WORKSPACES_FILE: process.env.AUTODEV_WORKSPACES_FILE
    };
    try {
        process.env.HOME = root;
        process.env.AUTODEV_CONFIG_DIR = configDirectory;
        process.env.AUTODEV_WORKSPACES_FILE = catalogPath;
        recordProjectObservation(primary, { environment, home: root });
        recordProjectObservation(linked, { environment, home: root });

        const response = readWorkspaceCatalog(repositoryRoot);
        assert.equal(response.catalogStatus, "valid");
        assert.equal(response.totalWorkspaces, 0);
        assert.deepEqual(response.workspaces, []);
        assert.equal(response.observedProjectCatalog.readOnly, true);
        assert.equal(response.observedProjectCatalog.status, "available");
        assert.equal(response.observedProjectCatalog.projects.length, 1);

        const project = response.observedProjectCatalog.projects[0];
        assert.ok(project);
        assert.equal(project.checkouts.length, 2);
        assert.deepEqual(project.repositoryIds, ["fixture/project"]);
        assert.deepEqual(
            project.checkouts
                .map((checkout) => ({ root: checkout.checkoutRoot, branch: checkout.branch }))
                .sort((left, right) => collator.compare(left.root, right.root)),
            [
                { root: realpathSync(primary), branch: "main" },
                { root: realpathSync(linked), branch: "feature" }
            ].sort((left, right) => collator.compare(left.root, right.root))
        );
        assert.equal(Object.hasOwn(project, "agentRoles"), false);
        assert.equal(Object.hasOwn(project, "commandProfile"), false);
    } finally {
        setEnvironmentValue("HOME", previous.HOME);
        setEnvironmentValue("AUTODEV_CONFIG_DIR", previous.AUTODEV_CONFIG_DIR);
        setEnvironmentValue("AUTODEV_WORKSPACES_FILE", previous.AUTODEV_WORKSPACES_FILE);
    }
});

test("the Workspaces read distinguishes an unavailable observed catalog from an available empty catalog", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observed-workspaces-empty-"));
    const root = realpathSync(temporary.path);
    const repositoryRoot = path.join(root, "runtime");
    const configDirectory = path.join(root, "consumer-config");
    const catalogPath = path.join(configDirectory, "workspaces.json");
    mkdirSync(repositoryRoot);
    mkdirSync(configDirectory, { mode: 0o700 });
    mkdirSync(path.join(configDirectory, "observed-projects"), { mode: 0o700 });
    writeFileSync(catalogPath, JSON.stringify({ schema: "autodev-workspaces-v1", workspaces: [] }));

    const previous = {
        HOME: process.env.HOME,
        AUTODEV_CONFIG_DIR: process.env.AUTODEV_CONFIG_DIR,
        AUTODEV_WORKSPACES_FILE: process.env.AUTODEV_WORKSPACES_FILE
    };
    try {
        process.env.HOME = root;
        process.env.AUTODEV_CONFIG_DIR = configDirectory;
        process.env.AUTODEV_WORKSPACES_FILE = catalogPath;
        const response = readWorkspaceCatalog(repositoryRoot);
        assert.equal(response.observedProjectCatalog.status, "available");
        assert.deepEqual(response.observedProjectCatalog.projects, []);
    } finally {
        setEnvironmentValue("HOME", previous.HOME);
        setEnvironmentValue("AUTODEV_CONFIG_DIR", previous.AUTODEV_CONFIG_DIR);
        setEnvironmentValue("AUTODEV_WORKSPACES_FILE", previous.AUTODEV_WORKSPACES_FILE);
    }
});
