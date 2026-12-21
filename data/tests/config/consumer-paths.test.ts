import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveSchedulerPolicyFilePath, resolveValidationProfilesFilePath } from "../../src/config/consumer-paths.ts";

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
