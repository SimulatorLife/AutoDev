import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defaultConsumerConfig } from "@simulatorlife/autodev-core";

import { ConfigRepository } from "../../src/config/config-repository.ts";
import {
    ConsumerConfigError,
    ensureConsumerConfigFile,
    loadEffectiveConsumerConfig,
    readConsumerConfig,
    updateConsumerConfig,
    writeConsumerConfig
} from "../../src/config/consumer-config.ts";
import { readGithubSchedulingPolicy } from "../../src/github/github-scheduler-policy.ts";
import { resolveOpenlitOrganisationIdentity } from "../../src/openlit/sync-workspace-catalogue.ts";

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));

test("consumer config provides safe generic defaults and preserves existing file on ensure", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "autodev-consumer-defaults-"));
    const environment = { AUTODEV_HOME: home };
    try {
        const missing = readConsumerConfig({ environment: environment, home });
        assert.equal(missing.status, "unavailable");
        assert.deepEqual(missing.config, defaultConsumerConfig());
        assert.equal(missing.config.openlit.organisationName, "AutoDev");
        assert.equal(missing.config.openlit.organisationSlug, "autodev");
        assert.equal(missing.config.github.automationRepository, null);

        const created = ensureConsumerConfigFile({ environment: environment, home });
        assert.equal(created.created, true);

        updateConsumerConfig(
            {
                github: { automationRepository: "acme-org/autodev-ops", defaultOwner: "acme-org" },
                discovery: { roots: [path.join(home, "custom-repos")] },
                openlit: { organisationName: "Acme Engineering", organisationSlug: "acme-eng" }
            },
            { environment: environment, home }
        );

        const preserved = ensureConsumerConfigFile({ environment: environment, home });
        assert.equal(preserved.created, false);
        assert.equal(preserved.config.github.automationRepository, "acme-org/autodev-ops");
        assert.equal(preserved.config.openlit.organisationName, "Acme Engineering");

        const openlitOrg = resolveOpenlitOrganisationIdentity(environment);
        assert.deepEqual(openlitOrg, { name: "Acme Engineering", slug: "acme-eng" });
    } finally {
        await rm(home, { recursive: true, force: true });
    }
});

test("consumer config fails closed on malformed values and corrupted JSON", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "autodev-consumer-invalid-"));
    const environment = { AUTODEV_HOME: home };
    try {
        assert.throws(
            () =>
                writeConsumerConfig(
                    {
                        ...defaultConsumerConfig(),
                        github: {
                            ...defaultConsumerConfig().github,
                            automationRepository: "invalid-no-slash"
                        }
                    },
                    { environment: environment, home }
                ),
            ConsumerConfigError
        );
        assert.throws(
            () =>
                writeConsumerConfig(
                    {
                        ...defaultConsumerConfig(),
                        discovery: {
                            roots: ["relative/path"],
                            includeDefaultDirectories: true
                        }
                    },
                    { environment: environment, home }
                ),
            ConsumerConfigError
        );

        const configPath = path.join(home, "config", "consumer.json");
        await mkdir(path.dirname(configPath), { recursive: true });
        await writeFile(configPath, "{broken", "utf8");
        const read = readConsumerConfig({ environment: environment, home });
        assert.equal(read.status, "invalid");
        assert.throws(() => loadEffectiveConsumerConfig({ environment: environment, home }), ConsumerConfigError);
    } finally {
        await rm(home, { recursive: true, force: true });
    }
});

test("a consumer config written before lsp.servers existed reads with no extra language servers, and updates keep registered ones", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "autodev-consumer-lsp-"));
    const environment = { AUTODEV_HOME: home };
    try {
        const { lsp: _lsp, ...withoutLsp } = defaultConsumerConfig();
        await mkdir(path.join(home, "config"), { recursive: true });
        await writeFile(path.join(home, "config", "consumer.json"), JSON.stringify(withoutLsp));
        assert.deepEqual(loadEffectiveConsumerConfig({ environment, home }).lsp, { servers: [] });
        const server = { id: "gopls", extensions: [".go"], languageIds: ["go"], command: "gopls", args: [] };
        updateConsumerConfig({ lsp: { servers: [server] } }, { environment, home });
        updateConsumerConfig({ commandProfile: "default" }, { environment, home });
        assert.deepEqual(loadEffectiveConsumerConfig({ environment, home }).lsp.servers, [server]);
    } finally {
        await rm(home, { recursive: true, force: true });
    }
});

test("ConfigRepository applies deterministic precedence and excludes local-only workspaces from GitHub scheduler policy", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "autodev-policy-precedence-"));
    const autodevHome = path.join(root, ".autodev");
    const environment = { AUTODEV_HOME: autodevHome };
    try {
        await mkdir(path.join(autodevHome, "config"), { recursive: true });
        await writeFile(
            path.join(autodevHome, "config", "workspaces.json"),
            JSON.stringify({
                schema: "autodev-workspaces-v1",
                workspaces: [
                    { id: "alice/web", baseBranch: "main", enabled: true, agentRoles: null, kind: "github" },
                    { id: "local/scratch", baseBranch: "main", enabled: true, agentRoles: null, kind: "local", visibility: "local" }
                ]
            }),
            "utf8"
        );
        await writeFile(
            path.join(autodevHome, "config", "weights.json"),
            JSON.stringify({
                agents: [{ name: "codex", weight: 1, cadenceTicks: 1, category: ["code"] }],
                prompts: [{ name: "dry", path: ".rulesync/commands/dry.md", weight: 1, category: "code", complexity: 1 }],
                repositories: [
                    { workspaceId: "alice/web", weight: 1 },
                    { workspaceId: "local/scratch", weight: 1 }
                ],
                jobs: []
            }),
            "utf8"
        );

        const codexHome = path.join(root, ".codex");
        await mkdir(path.join(codexHome, "config"), { recursive: true });
        const installed = new ConfigRepository(repositoryRoot, { environment: { HOME: root, CODEX_HOME: codexHome } });
        assert.equal(installed.workspaceCatalogPath(), path.join(autodevHome, "config", "workspaces.json"));
        assert.equal(installed.readWorkspaceCatalog().status, "valid");

        const configRepository = new ConfigRepository(repositoryRoot, { environment, home: root });
        assert.equal(configRepository.workspaceCatalogPath(), path.join(autodevHome, "config", "workspaces.json"));
        assert.equal(configRepository.schedulerPolicyPath(), path.join(autodevHome, "config", "weights.json"));

        const previous = process.env.AUTODEV_HOME;
        process.env.AUTODEV_HOME = autodevHome;
        try {
            const policy = readGithubSchedulingPolicy(repositoryRoot, []);
            assert.equal(policy.status, "valid");
            const webSchedule = policy.repositories.find((entry) => entry.workspaceId === "alice/web");
            const localSchedule = policy.repositories.find((entry) => entry.workspaceId === "local/scratch");
            assert.equal(webSchedule?.eligibility, "eligible");
            assert.equal(localSchedule?.eligibility, "local_only");
            assert.equal(localSchedule?.weight, null);
        } finally {
            if (previous === undefined) delete process.env.AUTODEV_HOME;
            else process.env.AUTODEV_HOME = previous;
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
