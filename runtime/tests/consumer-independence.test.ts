import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { updateConsumerConfig, upsertWorkspaceCatalogEntry } from "@simulatorlife/autodev-data";

import { githubWorkflowsView, setGithubActionsAdapterForTests } from "../src/control-api/github.ts";
import { parseCommandCatalogueText, resolveProfileCommands } from "../src/mcp/commands-catalogue.ts";
import { detectWorkspaceCommandProfile } from "../src/mcp/commands-main.ts";
import { createExternalProjectPolicy } from "../src/mcp/external-project-policy.ts";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

function initGitRepository(directory: string, remoteUrl?: string): void {
    mkdirSync(directory, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: directory });
    if (remoteUrl) {
        execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: directory });
    }
}

test("external project policy disambiguates duplicate short names across unrelated GitHub owners", () => {
    const createdTemporary = mkdtempSync(path.join(tmpdir(), "autodev-multi-owner-policy-"));
    const temporary = realpathSync(createdTemporary);
    const home = path.join(temporary, "home");
    const codexHome = path.join(temporary, "codex");
    const customRoot = path.join(home, "custom-work");
    const aliceApp = path.join(customRoot, "alice-app");
    const acmeApp = path.join(customRoot, "acme-app");
    const duplicateAlice = path.join(customRoot, "org-a", "app");
    const duplicateAcme = path.join(customRoot, "org-b", "app");
    const localNotes = path.join(customRoot, "local-notes");
    try {
        mkdirSync(home, { recursive: true });
        mkdirSync(codexHome, { recursive: true });
        initGitRepository(duplicateAlice, "https://github.com/alice/app.git");
        initGitRepository(duplicateAcme, "git@github.com:acme-org/app.git");
        initGitRepository(localNotes);
        writeFileSync(path.join(duplicateAlice, "package.json"), JSON.stringify({ name: "app" }), "utf8");
        writeFileSync(path.join(duplicateAcme, "package.json"), JSON.stringify({ name: "app" }), "utf8");
        writeFileSync(path.join(localNotes, "package.json"), JSON.stringify({ name: "local-notes" }), "utf8");
        void aliceApp;
        void acmeApp;

        const previousAutodevHome = process.env.AUTODEV_HOME;
        process.env.AUTODEV_HOME = path.join(temporary, "autodev-home");
        try {
            updateConsumerConfig({ discovery: { roots: [customRoot], includeDefaultDirectories: false } }, { environment: process.env, home });
            const policy = createExternalProjectPolicy({ home, codexHome, repositoryRoot });
            const listed = policy.list();
            assert.ok(listed.some((entry) => entry.id === "alice/app" && entry.name === "app" && entry.workspace === duplicateAlice));
            assert.ok(listed.some((entry) => entry.id === "acme-org/app" && entry.name === "app" && entry.workspace === duplicateAcme));
            assert.ok(listed.some((entry) => entry.id === undefined && entry.name === "local-notes" && entry.workspace === localNotes));

            assert.throws(() => policy.resolve("app"), /ambiguous/u);
            assert.equal(policy.resolve("alice/app"), duplicateAlice);
            assert.equal(policy.resolve("acme-org/app"), duplicateAcme);
            assert.equal(policy.resolve("local-notes"), localNotes);
        } finally {
            if (previousAutodevHome === undefined) delete process.env.AUTODEV_HOME;
            else process.env.AUTODEV_HOME = previousAutodevHome;
        }
    } finally {
        rmSync(temporary, { recursive: true, force: true });
    }
});

test("command profile auto-detection keeps AutoDev scripts isolated from consumer workspaces", () => {
    const temporary = mkdtempSync(path.join(tmpdir(), "autodev-profiles-detect-"));
    try {
        const catalogue = parseCommandCatalogueText(
            execFileSync("cat", [path.join(repositoryRoot, "config", "commands.json")], { encoding: "utf8" })
        );
        assert.equal(detectWorkspaceCommandProfile(repositoryRoot, catalogue), "pnpm-node");

        const npmRepository = path.join(temporary, "npm-repo");
        mkdirSync(npmRepository, { recursive: true });
        writeFileSync(path.join(npmRepository, "package.json"), JSON.stringify({ name: "consumer-npm" }), "utf8");
        assert.equal(detectWorkspaceCommandProfile(npmRepository, catalogue), "npm-node");

        const pnpmRepository = path.join(temporary, "pnpm-repo");
        mkdirSync(pnpmRepository, { recursive: true });
        writeFileSync(path.join(pnpmRepository, "package.json"), JSON.stringify({ name: "consumer-pnpm", packageManager: "pnpm@12.0.0" }), "utf8");
        assert.equal(detectWorkspaceCommandProfile(pnpmRepository, catalogue), "pnpm-node");

        const pyRepository = path.join(temporary, "py-repo");
        mkdirSync(pyRepository, { recursive: true });
        writeFileSync(path.join(pyRepository, "pyproject.toml"), '[project]\nname = "consumer-py"\n', "utf8");
        assert.equal(detectWorkspaceCommandProfile(pyRepository, catalogue), "python-uv");

        const rustRepository = path.join(temporary, "rust-repo");
        mkdirSync(rustRepository, { recursive: true });
        writeFileSync(path.join(rustRepository, "Cargo.toml"), '[package]\nname = "consumer-rust"\n', "utf8");
        assert.equal(detectWorkspaceCommandProfile(rustRepository, catalogue), "rust-cargo");

        const goRepository = path.join(temporary, "go-repo");
        mkdirSync(goRepository, { recursive: true });
        writeFileSync(path.join(goRepository, "go.mod"), "module example.com/consumer\n", "utf8");
        assert.equal(detectWorkspaceCommandProfile(goRepository, catalogue), "go");

        const plainRepository = path.join(temporary, "plain-repo");
        mkdirSync(plainRepository, { recursive: true });
        assert.equal(detectWorkspaceCommandProfile(plainRepository, catalogue), "none");

        const pyCommands = resolveProfileCommands(catalogue, "python-uv");
        assert.equal(pyCommands.test?.executable, "uv");
        assert.equal(Object.hasOwn(pyCommands, "knip"), false);
        assert.equal(Object.hasOwn(pyCommands, "duplicates"), false);
    } finally {
        rmSync(temporary, { recursive: true, force: true });
    }
});

test("the GitHub workflow view supports consumer automationRepository while rejecting unconfigured or local-only repos", async () => {
    const temporary = mkdtempSync(path.join(tmpdir(), "autodev-github-consumer-"));
    const previousAutodevHome = process.env.AUTODEV_HOME;
    const previousRepositoryEnvironment = process.env.AUTODEV_GITHUB_REPOSITORY;
    const previousGithubRepository = process.env.GITHUB_REPOSITORY;
    const previousToken = process.env.AUTODEV_GITHUB_TOKEN;
    try {
        const autodevHome = path.join(temporary, "autodev-home");
        process.env.AUTODEV_HOME = autodevHome;
        delete process.env.AUTODEV_GITHUB_REPOSITORY;
        delete process.env.GITHUB_REPOSITORY;
        process.env.AUTODEV_GITHUB_TOKEN = "ghp_consumer_test_token";

        upsertWorkspaceCatalogEntry(
            path.join(autodevHome, "config", "workspaces.json"),
            {
                id: "local/notes",
                baseBranch: "main",
                enabled: true,
                agentRoles: null,
                kind: "local",
                visibility: "local"
            },
            null
        );
        updateConsumerConfig({ github: { automationRepository: "acme-org/autodev-ops" } }, { environment: process.env, home: temporary });

        let requestedRepository: string | null = null;
        setGithubActionsAdapterForTests({
            fetchRuntimeSnapshot: async (owner: string, repository: string) => {
                requestedRepository = `${owner}/${repository}`;
                return {
                    workflows: [],
                    runs: [],
                    stats: {
                        totalRuns: 0,
                        successfulRuns: 0,
                        failedRuns: 0,
                        inProgressRuns: 0,
                        cancelledRuns: 0,
                        successRate: null
                    }
                };
            },
            setWorkflowEnabled: async () => {
                throw new Error("not used");
            }
        } as unknown as Parameters<typeof setGithubActionsAdapterForTests>[0]);

        const boundView = await githubWorkflowsView(repositoryRoot, { actorRole: "viewer" });
        assert.equal(boundView.runtimeStatus, "available");
        assert.equal(boundView.repository, "acme-org/autodev-ops");
        assert.equal(requestedRepository, "acme-org/autodev-ops");

        const localView = await githubWorkflowsView(repositoryRoot, {
            actorRole: "viewer",
            repository: "local/notes"
        });
        assert.equal(localView.runtimeStatus, "invalid");
        assert.match(localView.runtimeMessage ?? "", /local-only/u);
    } finally {
        setGithubActionsAdapterForTests(null);
        if (previousAutodevHome === undefined) delete process.env.AUTODEV_HOME;
        else process.env.AUTODEV_HOME = previousAutodevHome;
        if (previousRepositoryEnvironment === undefined) delete process.env.AUTODEV_GITHUB_REPOSITORY;
        else process.env.AUTODEV_GITHUB_REPOSITORY = previousRepositoryEnvironment;
        if (previousGithubRepository === undefined) delete process.env.GITHUB_REPOSITORY;
        else process.env.GITHUB_REPOSITORY = previousGithubRepository;
        if (previousToken === undefined) delete process.env.AUTODEV_GITHUB_TOKEN;
        else process.env.AUTODEV_GITHUB_TOKEN = previousToken;
        rmSync(temporary, { recursive: true, force: true });
    }
});
