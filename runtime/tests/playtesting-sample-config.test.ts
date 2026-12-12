import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
    expandPlaytestRegistry,
    isGenericPlaytestAdapter,
    playtestBenchmarkHashInput,
    PLAYTESTS_GENERIC_ADAPTER_COMMAND,
    PLAYTESTS_MEASUREMENT_VERSION
} from "@simulatorlife/autodev-core";

import { playtestManifestHash, playtestSectionDigests } from "../src/playtesting/hash-chain.ts";
import { sha256 } from "./support/hash.ts";
import { PLAYTEST_FIXTURE_ROOT, readFixturePlaytestSection } from "./support/playtest-checkout.ts";

function readJson(name: string): unknown {
    return JSON.parse(readFileSync(join(PLAYTEST_FIXTURE_ROOT, name), "utf8"));
}

test("checked-in synthetic playtest section binds a valid rubric, observation, and immutable benchmark", () => {
    // Parsing the fixture's autodev.jsonc runs every section validator.
    const { config, binding, observation, rubric, benchmark, conformance } = readFixturePlaytestSection();
    const goldenCapabilities = readJson("golden-capabilities-response.json") as {
        result: Record<string, unknown>;
    };
    const adapterBytes = readFileSync(join(PLAYTEST_FIXTURE_ROOT, "node-fixture-adapter.mjs"));
    const registry = expandPlaytestRegistry(rubric);
    const digests = playtestSectionDigests({ config, rubric, conformance });

    assert.ok(isGenericPlaytestAdapter(config.adapter.command));
    assert.deepEqual(config.adapter.command, PLAYTESTS_GENERIC_ADAPTER_COMMAND);
    assert.ok(registry.metricDefinitions.length > 0);
    assert.ok(benchmark);
    assert.equal(conformance, null);
    assert.equal(observation.conformanceFixtureHash, null);
    assert.equal(observation.mode, "headless");
    assert.equal(observation.schemaHash, goldenCapabilities.result.observationSchemaHash);
    assert.equal(observation.schemaHash, playtestManifestHash(binding.schemas.observation));
    assert.equal(benchmark.benchmarkId, "benchmark-synthetic-fixture-v1");
    assert.equal(benchmark.workspaceId, registry.workspaceId);
    assert.equal(
        benchmark.referenceBuildSha,
        createHash("sha1").update(adapterBytes).digest("hex"),
        "the synthetic build alias resolves to exact immutable adapter fixture bytes"
    );
    assert.deepEqual(
        benchmark.scenarioInventory.map((scenario) => scenario.scenarioId),
        config.scenarios
    );
    assert.deepEqual(Object.keys(benchmark.policyVersions), config.policies);
    assert.equal(benchmark.actionSchemaHash, goldenCapabilities.result.actionSchemaHash);
    assert.equal(benchmark.eventSchemaHash, goldenCapabilities.result.eventSchemaHash);
    assert.equal(benchmark.actionSchemaHash, playtestManifestHash(binding.schemas.action));
    assert.equal(benchmark.eventSchemaHash, playtestManifestHash(binding.schemas.event));
    assert.equal(benchmark.metricRegistryHash, digests.rubricHash);
    assert.equal(benchmark.rubricHash, digests.rubricHash);
    assert.equal(benchmark.measurementVersion, PLAYTESTS_MEASUREMENT_VERSION);
    assert.equal(
        benchmark.contentHash,
        sha256(playtestBenchmarkHashInput(benchmark)),
        "benchmark content hash is reproducible from the canonical hash projection"
    );

    for (const adapterFixture of ["node-fixture-adapter.mjs", "python-stdio-adapter.py"]) {
        assert.ok(readFileSync(join(PLAYTEST_FIXTURE_ROOT, adapterFixture)).byteLength > 0);
    }
});
