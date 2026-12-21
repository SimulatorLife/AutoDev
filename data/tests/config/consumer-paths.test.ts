import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    consumerConfigFilePath,
    resolveSchedulerPolicyFilePath,
    resolveValidationProfilesFilePath,
    resolveWorkspaceCatalogFilePath,
    writableSchedulerPolicyFilePath,
    writableValidationProfilesFilePath,
    writableWorkspaceCatalogFilePath
} from "../../src/config/consumer-paths.ts";

const directPathResolvers = [
    {
        resolve: consumerConfigFilePath,
        environmentVariable: "AUTODEV_CONSUMER_CONFIG_FILE",
        consumerFile: "consumer.json"
    },
    {
        resolve: writableWorkspaceCatalogFilePath,
        environmentVariable: "AUTODEV_WORKSPACES_FILE",
        consumerFile: "workspaces.json"
    },
    {
        resolve: writableSchedulerPolicyFilePath,
        environmentVariable: "AUTODEV_WEIGHTS_FILE",
        consumerFile: "weights.json"
    },
    {
        resolve: writableValidationProfilesFilePath,
        environmentVariable: "AUTODEV_VALIDATION_PROFILES_FILE",
        consumerFile: "validation-profiles.json"
    }
] as const;

const resolvers = [
    {
        resolve: resolveSchedulerPolicyFilePath,
        environmentVariable: "AUTODEV_WEIGHTS_FILE",
        consumerFile: "weights.json",
        repositoryFallback: path.join(".github", "workflows", "weights.json")
    },
    {
        resolve: resolveValidationProfilesFilePath,
        environmentVariable: "AUTODEV_VALIDATION_PROFILES_FILE",
        consumerFile: "validation-profiles.json",
        repositoryFallback: path.join(".github", "ci", "validation-profiles.json")
    }
] as const;

test("consumer policy paths share override, installed file, and repository fallback behavior", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "autodev-consumer-paths-"));
    const repositoryRoot = path.join(root, "repository");
    const configDirectory = path.join(root, "consumer", "config");
    await mkdir(configDirectory, { recursive: true });

    try {
        for (const resolver of resolvers) {
            const consumerPath = path.join(configDirectory, resolver.consumerFile);
            await writeFile(consumerPath, "{}", "utf8");

            const explicitPath = path.join(root, `explicit-${resolver.consumerFile}`);
            const explicitEnvironment: NodeJS.ProcessEnv = {
                AUTODEV_CONFIG_DIR: configDirectory,
                [resolver.environmentVariable]: explicitPath
            };
            assert.equal(resolver.resolve(repositoryRoot, explicitEnvironment), explicitPath);
            assert.equal(resolver.resolve(repositoryRoot, { AUTODEV_CONFIG_DIR: configDirectory }), consumerPath);

            await rm(consumerPath);
            assert.equal(
                resolver.resolve(repositoryRoot, { AUTODEV_CONFIG_DIR: configDirectory }),
                path.join(repositoryRoot, resolver.repositoryFallback)
            );
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("direct consumer config paths support trimmed explicit overrides and default config locations", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "autodev-consumer-direct-paths-"));
    const homeDirectory = path.join(root, "home");
    const configDirectory = path.join(root, "custom-config");

    try {
        for (const resolver of directPathResolvers) {
            const explicitPath = path.join(root, "overrides", `custom-${resolver.consumerFile}`);
            assert.equal(resolver.resolve({ [resolver.environmentVariable]: `  ${explicitPath}  ` }, homeDirectory), path.resolve(explicitPath));
            assert.equal(
                resolver.resolve({ [resolver.environmentVariable]: " \t " }, homeDirectory),
                path.join(homeDirectory, ".autodev", "config", resolver.consumerFile)
            );
            assert.equal(resolver.resolve({ AUTODEV_CONFIG_DIR: configDirectory }, homeDirectory), path.join(configDirectory, resolver.consumerFile));
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("workspace catalog path uses explicit override, existing consumer config directory, or repository fallback", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "autodev-workspace-catalog-path-"));
    const repositoryRoot = path.join(root, "repository");
    const configDirectory = path.join(root, "consumer", "config");
    const explicitPath = path.join(root, "explicit-workspaces.json");

    try {
        assert.equal(
            resolveWorkspaceCatalogFilePath(repositoryRoot, {
                AUTODEV_CONFIG_DIR: configDirectory,
                AUTODEV_WORKSPACES_FILE: `  ${explicitPath}  `
            }),
            path.resolve(explicitPath)
        );

        assert.equal(
            resolveWorkspaceCatalogFilePath(repositoryRoot, { AUTODEV_CONFIG_DIR: configDirectory }),
            path.join(repositoryRoot, "config", "workspaces.json")
        );

        await mkdir(configDirectory, { recursive: true });
        assert.equal(
            resolveWorkspaceCatalogFilePath(repositoryRoot, { AUTODEV_CONFIG_DIR: configDirectory }),
            path.join(configDirectory, "workspaces.json")
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
