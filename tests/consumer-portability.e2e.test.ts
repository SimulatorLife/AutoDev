import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigRepository, readConsumerConfig } from "@simulatorlife/autodev-data";

import { resolveCommandsScope } from "../runtime/src/mcp/commands-main.ts";
import { installCommandCatalogue } from "../runtime/src/platform/command-catalogue-install.ts";
import { reconcileConsumerConfigHome } from "../runtime/src/platform/install-materializer.ts";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

/**
Run the canonical AutoDev CLI.

Every consumer command lives in the one CLI entrypoint, so the consumer's
own commands are the same operations the Runtime serves.
*/
function runAutodevCli(
    arguments_: readonly string[],
    environment: Record<string, string | undefined>,
    cwd?: string
): { status: number; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, [path.join(repositoryRoot, "runtime", "src", "cli", "autodev.ts"), ...arguments_], {
        ...(cwd && { cwd }),
        env: { ...process.env, ...environment },
        encoding: "utf8"
    });
    if (result.error) throw result.error;
    return {
        status: result.status ?? 1,
        stdout: result.stdout,
        stderr: result.stderr
    };
}

function initGitProject(directory: string, remoteUrl?: string): void {
    mkdirSync(directory, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: directory });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: directory });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: directory });
    writeFileSync(path.join(directory, "README.md"), "# Project\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: directory });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: directory });
    if (remoteUrl) {
        execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: directory });
    }
}

test("end-to-end clean install, multi-owner onboarding, multi-toolchain profile isolation, and upgrade persistence", () => {
    const createdRoot = mkdtempSync(path.join(tmpdir(), "autodev-e2e-portability-"));
    const root = realpathSync(createdRoot);
    const home = path.join(root, "home");
    const autodevHome = path.join(home, ".autodev");
    const codexHome = path.join(home, ".codex");
    const projectsRoot = path.join(home, "work-repos");
    const legacyRootsDirectory = path.join(codexHome, "mcp-gateway");
    mkdirSync(home, { recursive: true });
    mkdirSync(legacyRootsDirectory, { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });

    const aliceApp = path.join(projectsRoot, "personal", "app");
    const acmeApp = path.join(projectsRoot, "client", "app");
    const localNotes = path.join(projectsRoot, "scratch");
    initGitProject(aliceApp, "https://github.com/alice/app.git");
    writeFileSync(path.join(aliceApp, "package.json"), JSON.stringify({ name: "app" }), "utf8");
    initGitProject(acmeApp, "git@github.com:acme-org/app.git");
    writeFileSync(path.join(acmeApp, "pyproject.toml"), '[project]\nname = "acme-app"\n', "utf8");
    initGitProject(localNotes);

    // Pre-seed legacy discovery roots to verify automatic consolidation into consumer.json.
    writeFileSync(path.join(legacyRootsDirectory, "external-workspace-roots.json"), JSON.stringify({ version: 1, roots: [projectsRoot] }), "utf8");

    const previousAutodevHome = process.env.AUTODEV_HOME;
    const previousDisableKeychain = process.env.AUTODEV_DISABLE_KEYCHAIN;
    try {
        process.env.AUTODEV_DISABLE_KEYCHAIN = "1";
        process.env.AUTODEV_HOME = autodevHome;
        const checkoutDigest = `sha256:${createHash("sha256")
            .update(readFileSync(path.join(repositoryRoot, "config", "commands.json"), "utf8"))
            .digest("hex")}`;

        // 1. Clean installation materializes safe empty defaults and installs the commands catalogue.
        reconcileConsumerConfigHome({ home, codexHome, autodevHome });
        const [installed] = installCommandCatalogue(repositoryRoot, [autodevHome]);
        assert.equal(installed?.digest, checkoutDigest);

        const initialConsumer = readConsumerConfig({ environment: { AUTODEV_HOME: autodevHome }, home });
        assert.equal(initialConsumer.status, "valid");
        assert.equal(initialConsumer.config.github.automationRepository, null);
        assert.equal(initialConsumer.config.openlit.organisationName, "AutoDev");
        assert.deepEqual(initialConsumer.config.discovery.roots, [projectsRoot]);

        const initialRepository = new ConfigRepository(repositoryRoot, { environment: { AUTODEV_HOME: autodevHome }, home });
        const initialCatalog = initialRepository.readWorkspaceCatalog();
        assert.equal(initialCatalog.status, "valid");
        assert.deepEqual(initialCatalog.workspaces, []);

        // 2. Consumer configures GitHub automation + OpenLIT label + discovers multi-owner & local workspaces via CLI.
        const cliEnvironment = { HOME: home, AUTODEV_HOME: autodevHome, CODEX_HOME: codexHome };
        const initResult = runAutodevCli(
            ["config", "init", "--automation-repo", "acme-org/autodev-ops", "--org-name", "Acme Ops", "--org-slug", "acme-ops"],
            cliEnvironment
        );
        assert.equal(initResult.status, 0, `${initResult.stdout}\n${initResult.stderr}`);
        // Discovery lists the candidates; registering them is a write to the
        // canonical catalog, so each entry is written through the canonical
        // operation under the revision the catalog publishes.
        const discover = runAutodevCli(["workspaces", "discover", "--root", projectsRoot, "--json"], cliEnvironment);
        assert.equal(discover.status, 0, discover.stderr);
        const discovered = JSON.parse(discover.stdout) as { workspaces: Array<Record<string, unknown>> };
        assert.deepEqual(
            discovered.workspaces.map((entry) => entry.id),
            ["acme-org/app", "alice/app", "local/scratch"]
        );
        for (const entry of discovered.workspaces) {
            const catalog = runAutodevCli(["operations", "list-workspace-catalog", "--json"], cliEnvironment, repositoryRoot);
            assert.equal(catalog.status, 0, `${catalog.stdout}\n${catalog.stderr}`);
            const { revision } = JSON.parse(catalog.stdout) as { revision: string | null };
            assert.ok(revision, "the canonical catalog read publishes the revision a write is compared against");
            const registered = runAutodevCli(
                ["operations", "upsert-workspace-catalog-entry", "--entry", JSON.stringify(entry), "--expected-revision", revision, "--json"],
                cliEnvironment,
                repositoryRoot
            );
            assert.equal(registered.status, 0, `${registered.stdout}\n${registered.stderr}`);
        }

        const listed = runAutodevCli(["operations", "list-workspace-catalog", "--json"], cliEnvironment, repositoryRoot);
        assert.equal(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
        const parsedList = JSON.parse(listed.stdout) as {
            catalogStatus: string;
            revision: string | null;
            workspaces: Array<{
                id: string;
                kind?: string;
                commandProfile?: string;
                validationProfile?: string;
                enabled: boolean;
            }>;
        };
        assert.equal(parsedList.catalogStatus, "valid");
        const expectedRevision = parsedList.revision;
        assert.ok(expectedRevision, "canonical catalog read provides the revision for writes");
        assert.deepEqual(
            parsedList.workspaces.map((entry) => entry.id),
            ["acme-org/app", "alice/app", "local/scratch"]
        );
        assert.equal(parsedList.workspaces.find((w) => w.id === "acme-org/app")?.commandProfile, "python-uv");
        assert.equal(parsedList.workspaces.find((w) => w.id === "alice/app")?.commandProfile, "npm-node");
        assert.equal(parsedList.workspaces.find((w) => w.id === "local/scratch")?.kind, "local");

        // Update one workspace through Incur using the revision returned by the canonical read.
        const disabled = runAutodevCli(
            [
                "operations",
                "update-workspace-catalog-entry",
                "--workspace-id",
                "alice/app",
                "--expected-revision",
                expectedRevision,
                "--enabled",
                "false",
                "--json"
            ],
            cliEnvironment,
            repositoryRoot
        );
        assert.equal(disabled.status, 0, `${disabled.stdout}\n${disabled.stderr}`);
        const disabledResponse = JSON.parse(disabled.stdout) as { workspace: { enabled: boolean } };
        assert.equal(disabledResponse.workspace.enabled, false);
        const validated = runAutodevCli(["config", "validate", "--json"], cliEnvironment);
        assert.equal(validated.status, 0, validated.stderr);
        assert.equal((JSON.parse(validated.stdout) as { ok: boolean }).ok, true);

        // 3. Commands MCP isolation per consumer workspace profile against the installed catalogue.
        const runtimeMcpDirectory = path.join(autodevHome, "src", "mcp");
        mkdirSync(runtimeMcpDirectory, { recursive: true });
        const acmeScope = resolveCommandsScope({
            moduleDirectory: runtimeMcpDirectory,
            env: { HOME: home, AUTODEV_HOME: autodevHome },
            home,
            args: ["--role", "worker", "--workspace", acmeApp, "--workspace-id", "acme-org/app"]
        });
        assert.equal(acmeScope.commandProfile, "python-uv");

        // 4. Reinstall / upgrade preserves custom consumer config and disabled workspace state.
        reconcileConsumerConfigHome({ home, codexHome, autodevHome });
        const afterUpgradeConsumer = readConsumerConfig({ environment: { AUTODEV_HOME: autodevHome }, home });
        assert.equal(afterUpgradeConsumer.status, "valid");
        assert.equal(afterUpgradeConsumer.config.github.automationRepository, "acme-org/autodev-ops");
        assert.equal(afterUpgradeConsumer.config.openlit.organisationName, "Acme Ops");

        const afterUpgradeCatalog = new ConfigRepository(repositoryRoot, {
            environment: { AUTODEV_HOME: autodevHome },
            home
        }).readWorkspaceCatalog();
        assert.equal(afterUpgradeCatalog.status, "valid");
        assert.equal(afterUpgradeCatalog.workspaces.find((w) => w.id === "alice/app")?.enabled, false);
        assert.equal(afterUpgradeCatalog.workspaces.find((w) => w.id === "acme-org/app")?.enabled, true);

        // 5. Ordinary SimulatorLife deployment imports through the exact same consumer config mechanism.
        const migratedHome = path.join(root, "migrated-autodev");
        const bundleFile = path.join(root, "bundle.json");
        writeFileSync(
            bundleFile,
            JSON.stringify({
                consumer: {
                    github: { automationRepository: "SimulatorLife/AutoDev", defaultOwner: "SimulatorLife" },
                    openlit: { organisationName: "AutoDev", organisationSlug: "autodev" }
                },
                workspaces: [
                    {
                        id: "SimulatorLife/AutoDev",
                        baseBranch: "main",
                        enabled: true,
                        agentRoles: null,
                        commandProfile: "autodev",
                        validationProfile: "pnpm-monorepo"
                    },
                    {
                        id: "SimulatorLife/RacingGame",
                        baseBranch: "main",
                        enabled: true,
                        agentRoles: null,
                        commandProfile: "pnpm-node",
                        validationProfile: "pnpm-node"
                    }
                ]
            }),
            "utf8"
        );
        const imported = runAutodevCli(["config", "import", "--file", bundleFile], {
            HOME: home,
            AUTODEV_HOME: migratedHome,
            CODEX_HOME: codexHome
        });
        assert.equal(imported.status, 0, imported.stderr);
        assert.equal(existsSync(path.join(migratedHome, "config", "workspaces.json")), true);
        const migratedRepository = new ConfigRepository(repositoryRoot, { environment: { AUTODEV_HOME: migratedHome }, home });
        assert.deepEqual(
            migratedRepository.readWorkspaceCatalog().workspaces.map((w) => w.id),
            ["SimulatorLife/AutoDev", "SimulatorLife/RacingGame"]
        );
    } finally {
        if (previousAutodevHome === undefined) delete process.env.AUTODEV_HOME;
        else process.env.AUTODEV_HOME = previousAutodevHome;
        if (previousDisableKeychain === undefined) delete process.env.AUTODEV_DISABLE_KEYCHAIN;
        else process.env.AUTODEV_DISABLE_KEYCHAIN = previousDisableKeychain;
        rmSync(root, { recursive: true, force: true });
    }
});

test("CI validation-profiles.json resolves reusable toolchain profiles and per-repo overrides cleanly", () => {
    const profiles = JSON.parse(readFileSync(path.join(repositoryRoot, ".github", "ci", "validation-profiles.json"), "utf8")) as {
        profiles: Record<
            string,
            {
                packageManager: string;
                install?: string;
                commands: Array<{ name: string; run: string }>;
                optionalCommands?: Array<{ name: string; run: string }>;
            }
        >;
        repositories: Record<string, unknown>;
    };
    assert.deepEqual(profiles.repositories, {});
    for (const [name, expectedPm] of [
        ["pnpm-monorepo", "pnpm"],
        ["pnpm-node", "pnpm"],
        ["pnpm-node-unit", "pnpm"],
        ["pnpm-node-js", "pnpm"],
        ["npm-node", "npm"],
        ["python-uv", "uv"],
        ["rust-cargo", "cargo"],
        ["go", "go"],
        ["none", "none"]
    ] as const) {
        assert.equal(profiles.profiles[name]?.packageManager, expectedPm);
    }
    const racingGame = profiles.profiles["pnpm-node-unit"];
    assert.ok(racingGame?.install?.includes("dwebp"));
    assert.ok(racingGame?.install?.includes("mkdir -p node_modules/.cache"));
    assert.ok(racingGame?.commands.some((command) => command.run === "pnpm run test:unit"));
    assert.ok(racingGame?.optionalCommands?.some((command) => command.run.includes("test:e2e")));
});
