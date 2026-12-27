import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { ControlApiWorkspacesResponse } from "@simulatorlife/autodev-core";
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

        // Two real remote aliases in one physical project stay visible per
        // checkout. A configured label is independently verified and does not
        // rename a fork-tracking checkout or group another clone by its URL.
        execFileSync("git", ["-C", primary, "remote", "add", "fork", "https://github.com/fork/project.git"]);
        execFileSync("git", ["-C", primary, "config", "branch.main.remote", "origin"]);
        execFileSync("git", ["-C", primary, "config", "branch.main.merge", "refs/heads/main"]);
        execFileSync("git", ["-C", primary, "config", "branch.feature.remote", "fork"]);
        execFileSync("git", ["-C", primary, "config", "branch.feature.merge", "refs/heads/feature"]);
        const unrelated = path.join(root, "unrelated");
        execFileSync("git", ["init", "--quiet", "--initial-branch=main", unrelated]);
        execFileSync("git", ["-C", unrelated, "remote", "add", "origin", "https://github.com/fixture/project.git"]);
        const unrelatedProject = recordProjectObservation(unrelated, { environment, home: root });
        const entry = {
            id: "fixture/project",
            baseBranch: "main",
            enabled: false,
            agentRoles: null,
            kind: "github",
            localPath: primary
        };
        writeFileSync(catalogPath, JSON.stringify({ schema: "autodev-workspaces-v1", workspaces: [entry] }));
        const configured = readWorkspaceCatalog(repositoryRoot).observedProjectCatalog;
        assert.equal(configured.status, "available");
        assert.equal(configured.projects.length, 2);
        const same = configured.projects.find((candidate) => candidate.projectId === project.projectId);
        assert.ok(same);
        assert.equal(same.configuredRepositoryId, "fixture/project");
        assert.deepEqual(same.repositoryIds, ["fixture/project", "fork/project"]);
        assert.equal(same.checkouts.find((checkout) => checkout.checkoutRoot === realpathSync(primary))?.remoteRepositoryId, "fixture/project");
        assert.equal(same.checkouts.find((checkout) => checkout.checkoutRoot === realpathSync(linked))?.remoteRepositoryId, "fork/project");
        assert.equal(
            configured.projects.find((candidate) => candidate.projectId === unrelatedProject.project.projectId)?.configuredRepositoryId,
            undefined
        );
        // A configured label that is not an actual alias cannot be guessed,
        // and two exact physical configured aliases are not a unique label.
        for (const entries of [[{ ...entry, id: "unrelated/label" }], [entry, { ...entry, id: "fork/project", localPath: linked }]]) {
            writeFileSync(catalogPath, JSON.stringify({ schema: "autodev-workspaces-v1", workspaces: entries }));
            const ambiguous: ControlApiWorkspacesResponse["observedProjectCatalog"]["projects"][number] | undefined = readWorkspaceCatalog(
                repositoryRoot
            ).observedProjectCatalog.projects.find((candidate) => candidate.projectId === project.projectId);
            assert.equal(ambiguous?.configuredRepositoryId, undefined);
            assert.deepEqual(ambiguous?.repositoryIds, ["fixture/project", "fork/project"]);
        }
        execFileSync("git", ["-C", primary, "remote", "set-url", "origin", "https://gitlab.example.invalid/fixture/project.git"]);
        writeFileSync(catalogPath, JSON.stringify({ schema: "autodev-workspaces-v1", workspaces: [entry] }));
        const otherHost = readWorkspaceCatalog(repositoryRoot).observedProjectCatalog.projects.find(
            (candidate) => candidate.projectId === project.projectId
        );
        assert.equal(otherHost?.configuredRepositoryId, undefined, "same owner/repository at another host is not GitHub evidence");
        assert.deepEqual(otherHost?.repositoryIds, ["fixture/project", "fork/project"]);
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
