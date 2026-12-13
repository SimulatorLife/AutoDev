import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    defaultPlaytestRegistryDefaults,
    expandPlaytestRegistry,
    type PlaytestMetricRegistryInput,
    PLAYTESTS_REGISTRY_SCHEMA
} from "@simulatorlife/autodev-core";
import { parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { editWorkspaceConfig } from "@simulatorlife/autodev-data/workspaces";

import { checkPlaytestIntegration, dispatchPlaytestCommand, initPlaytestIntegration, writePlaytestHashes } from "../src/cli/playtest.ts";
import {
    doesObservationSchemaHashMatch,
    observationSchemaHash,
    playtestBenchmarkContentHash,
    playtestManifestHash
} from "../src/playtesting/hash-chain.ts";

const COLLATOR = new Intl.Collator("en");

/**
The temporary roots this file created, removed when the file's tests end.

A fixture that makes a directory owns it: nothing outside this file reads it,
and a test run leaves the temporary directory as it found it.
*/
const createdCheckouts: string[] = [];

test.after(() => {
    for (const root of createdCheckouts) rmSync(root, { recursive: true, force: true });
});

function checkout(): {
    readonly root: string;
} {
    const temporaryDirectory = realpathSync(tmpdir());
    const root = mkdtempSync(path.join(temporaryDirectory, "autodev-playtest-init-"));
    createdCheckouts.push(root);
    return { root };
}

type Subsection = "config" | "binding" | "observation" | "rubric" | "benchmark" | "conformance";

function read(root: string, subsection: Subsection): Record<string, unknown> {
    const document = parseJsoncObject(readFileSync(path.join(root, "autodev.jsonc"), "utf8"));
    return (document.playtest as Record<string, Record<string, unknown>>)[subsection]!;
}

function write(root: string, subsection: Subsection, value: unknown): void {
    editWorkspaceConfig(root, [{ path: ["playtest", subsection], value }]);
}

/**
The binding `init` scaffolds, with the optional methods bound as well.

Derived from the scaffold rather than restated, so these tests cannot drift
out of sync with what `init` actually writes.
*/
function completeBinding(root: string): Record<string, unknown> {
    const binding = read(root, "binding");
    binding.bindings = {
        ...(binding.bindings as Record<string, unknown>),
        invariants: { export: "invariants" },
        snapshot: { export: "snapshot" },
        replay: { export: "replay" },
        fork: { export: "fork" },
        captureEvents: { export: "captureEvents" },
        captureFrame: { export: "captureFrame" },
        cancel: { export: "cancel" }
    };
    return binding;
}

function writeBinding(root: string, binding: Record<string, unknown>): void {
    write(root, "binding", binding);
}

function nonEmptyRegistry(): PlaytestMetricRegistryInput {
    const metric = {
        metricId: "fixture-rate",
        version: 1,
        mechanicKey: "fixture-mechanic",
        exposurePredicate: "fixture-opportunity-v1",
        eventFields: ["fact.value"],
        evaluatorRef: "game/evaluator.ts#fixture-rate",
        evaluatorHash: "f".repeat(64),
        numerator: "successes",
        denominator: "opportunities",
        unit: "proportion",
        polarity: "higher" as const,
        targetBand: [0, 1] as const,
        notObservable: ["unobserved"] as const
    };
    return {
        schemaVersion: 2,
        workspaceId: "fixture/game",
        audience: "fixture-player",
        registryVersion: "fixture-v2",
        eventSchemaHash: "d".repeat(64),
        defaults: defaultPlaytestRegistryDefaults(),
        metricDefinitions: [metric],
        coverageRequirements: [
            {
                coverageMetricId: metric.metricId,
                mechanicKey: metric.mechanicKey,
                phaseId: null,
                scenarioFamily: "tutorial",
                cohort: "novice",
                policy: "fixture-heuristic",
                modality: "headless",
                requiredOpportunities: 1,
                requiredIndependentUnits: 1,
                unsupportedReason: null
            }
        ],
        dimensionRubrics: []
    };
}

test("init writes one inline playtest section into autodev.jsonc", () => {
    const { root } = checkout();
    assert.equal(initPlaytestIntegration(root), 0);
    const document = parseJsoncObject(readFileSync(path.join(root, "autodev.jsonc"), "utf8"));
    assert.equal(document.schema, "autodev-workspace-config-v1");
    assert.deepEqual(Object.keys(document.playtest as object).toSorted(COLLATOR.compare), ["binding", "config", "observation", "rubric"]);
    // init writes no adapter code; nothing but the config file appears.
    assert.deepEqual(readdirSync(root), ["autodev.jsonc"]);
    // A second init is not destructive.
    write(root, "config", { ...read(root, "config"), scenarios: ["edited"] });
    assert.equal(initPlaytestIntegration(root), 0);
    assert.deepEqual(read(root, "config").scenarios, ["edited"]);
});

test("init preserves comments, other sections and existing playtest entries", () => {
    const { root } = checkout();
    const original = [
        "// Operator notes for this workspace.",
        "{",
        '  "schema": "autodev-workspace-config-v1",',
        "  // The run_script allowlist.",
        '  "commands": { "scripts": { "test": { "description": "Run the tests" } } }',
        "}",
        ""
    ].join("\n");
    writeFileSync(path.join(root, "autodev.jsonc"), original, "utf8");
    assert.equal(initPlaytestIntegration(root), 0);
    const text = readFileSync(path.join(root, "autodev.jsonc"), "utf8");
    assert.match(text, /^\/\/ Operator notes for this workspace\./u);
    assert.match(text, /\/\/ The run_script allowlist\./u);
    const document = parseJsoncObject(text);
    assert.deepEqual(document.commands, { scripts: { test: { description: "Run the tests" } } });
    assert.equal(checkPlaytestIntegration(root).problems.filter((problem) => problem.severity === "error").length, 0);
});

test("init refuses an autodev.jsonc that does not parse rather than overwriting it", () => {
    const { root } = checkout();
    writeFileSync(path.join(root, "autodev.jsonc"), "{ not jsonc", "utf8");
    assert.equal(initPlaytestIntegration(root), 1);
    assert.equal(readFileSync(path.join(root, "autodev.jsonc"), "utf8"), "{ not jsonc");
});

test("init writes a digest the checker accepts", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    const contract = read(root, "observation");
    const binding = read(root, "binding");
    const observationSchema = (binding.schemas as Record<string, unknown>).observation as Record<string, unknown>;
    assert.equal(contract.schemaHash, observationSchemaHash(observationSchema));
    assert.ok(doesObservationSchemaHashMatch(contract as never, observationSchema));
    assert.equal(checkPlaytestIntegration(root).problems.filter((problem) => problem.severity === "error").length, 0);
});

test("scaffolding invents no measurement intent", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    // An empty rubric is reported as empty. A generated placeholder registry
    // would be indistinguishable from one the game chose, and would quietly
    // become the game's own stated intent.
    const rubric = read(root, "rubric");
    assert.equal(rubric.schemaVersion, 2);
    assert.deepEqual(rubric.metricDefinitions, []);
    assert.equal("metrics" in rubric, false);
    const report = checkPlaytestIntegration(root);
    assert.ok(
        report.problems.some((problem) => problem.code === "empty-rubric"),
        "an empty rubric must be reported, not silently accepted"
    );
});

test("an empty metricDefinitions array does not hide a malformed registry envelope", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    const rubric = read(root, "rubric");
    rubric.unexpected = true;
    write(root, "rubric", rubric);

    const problems = checkPlaytestIntegration(root).problems;
    assert.ok(problems.some((problem) => problem.code === "invalid-rubric"));
    assert.ok(problems.every((problem) => problem.code !== "empty-rubric"));
});

test("a non-empty Core v2 registry is not reported as an empty rubric", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    const input = nonEmptyRegistry();
    const expanded = expandPlaytestRegistry(input);
    assert.equal(expanded.schema, PLAYTESTS_REGISTRY_SCHEMA);
    write(root, "rubric", input);

    assert.deepEqual(
        checkPlaytestIntegration(root).problems.filter((problem) => problem.code === "empty-rubric"),
        []
    );
});

test("a non-v2 rubric is rejected", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    write(root, "rubric", { schemaVersion: 1, metrics: [] });
    assert.ok(checkPlaytestIntegration(root).problems.some((problem) => problem.code === "invalid-rubric"));
});

test("check detects observation schema drift against its declared binding", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    const binding = read(root, "binding");
    const schemas = binding.schemas as Record<string, Record<string, unknown>>;
    schemas.observation = {
        ...schemas.observation,
        additionalProperties: false
    };
    write(root, "binding", binding);
    const report = checkPlaytestIntegration(root);
    const mismatch = report.problems.find((problem) => problem.code === "hash-mismatch");
    assert.ok(mismatch, "schema drift without regeneration must be detected");
    assert.match(mismatch!.message, /--write-hashes/u);
    assert.equal(mismatch!.section, "playtest.observation");

    // AutoDev regenerates the schema link from the binding it also verifies.
    assert.equal(writePlaytestHashes(root).problems.filter((problem) => problem.severity === "error").length, 0);
    const regenerated = read(root, "observation");
    assert.equal(regenerated.schemaHash, observationSchemaHash(schemas.observation));
});

test("check names missing sections instead of reporting a generic failure", () => {
    const { root } = checkout();
    const absent = checkPlaytestIntegration(root).problems;
    assert.deepEqual(
        absent.map((problem) => [problem.code, problem.section]),
        [["missing-section", "playtest"]]
    );
    assert.match(absent[0]!.message, /playtest init/u);

    writeFileSync(path.join(root, "autodev.jsonc"), JSON.stringify({ schema: "autodev-workspace-config-v1", playtest: {} }), "utf8");
    const missing = checkPlaytestIntegration(root).problems.filter((problem) => problem.code === "missing-section" && problem.severity === "error");
    assert.deepEqual(
        missing.map((problem) => problem.section),
        ["playtest.config", "playtest.binding", "playtest.observation", "playtest.rubric"]
    );
    assert.ok(missing.every((problem) => /playtest init/u.test(problem.message)));
});

test("the schema digest ignores key order but changes with the declared schema", () => {
    const schema = {
        type: "object",
        properties: { room: { type: "string" } }
    };
    const reordered = {
        properties: { room: { type: "string" } },
        type: "object"
    };
    assert.equal(observationSchemaHash(reordered), observationSchemaHash(schema));
    assert.notEqual(
        observationSchemaHash({
            ...reordered,
            properties: { room: { type: "number" } }
        }),
        observationSchemaHash(schema)
    );
});

test("dispatch rejects an unknown subcommand and reports exit codes", () => {
    const { root } = checkout();
    assert.equal(dispatchPlaytestCommand("init", ["--checkout-root", root]), 0);
    assert.equal(dispatchPlaytestCommand("check", ["--checkout-root", root]), 0);
    assert.throws(() => dispatchPlaytestCommand("definitely-not-a-command", []), /unsupported playtest subcommand.*init, check, or conformance/u);
});
test("the benchmark's derived digests are checked, not trusted", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    write(root, "rubric", nonEmptyRegistry());
    write(root, "benchmark", {
        schemaVersion: 1,
        benchmarkId: "fixture",
        // Digests the game wrote once and never revisited.
        rubricHash: "0".repeat(64),
        metricRegistryHash: "0".repeat(64),
        observationSchemaHash: "0".repeat(64)
    });

    const stale = checkPlaytestIntegration(root);
    const mismatches = stale.problems.filter((problem) => problem.code === "hash-mismatch");
    // Registry, observation/action/event schema, and benchmark content digests
    // are all owned by AutoDev rather than hand-maintained in the game.
    assert.equal(mismatches.length, 6);
    assert.ok(
        mismatches.every((problem) => /--write-hashes/u.test(problem.message)),
        "every stale digest must say how to regenerate it"
    );

    // Every derived digest is regenerated. This stub benchmark still lacks the
    // fields a real one declares, which the whole-file validation reports.
    const regenerated = writePlaytestHashes(root).problems.filter((problem) => problem.severity === "error");
    assert.deepEqual(
        regenerated.map((problem) => problem.code),
        ["invalid-workspace-config"]
    );
    assert.match(regenerated[0]!.message, /Benchmark/u);
    const written = read(root, "benchmark") as Record<string, string>;
    assert.doesNotMatch(JSON.stringify(written), /"0{64}"/u);
    // The rubric digest is the canonical JSON of the rubric section.
    assert.equal(written.rubricHash, playtestManifestHash(read(root, "rubric")));
    // The rubric and metric registry are the same registry, so they share a digest.
    assert.equal(written.rubricHash, written.metricRegistryHash);
    assert.equal(written.observationSchemaHash, read(root, "observation").schemaHash);
    const binding = read(root, "binding");
    const schemas = binding.schemas as Record<string, Record<string, unknown>>;
    assert.equal(written.actionSchemaHash, playtestManifestHash(schemas.action));
    assert.equal(written.eventSchemaHash, playtestManifestHash(schemas.event));
    assert.equal(written.contentHash, playtestBenchmarkContentHash(written as never));
});

test("the observation's conformanceFixtureHash is derived from the playtest.conformance section", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    const fixture = { fixtureId: "ui-checkpoints-v1", checkpoints: [{ id: "board", fieldPaths: ["room"] }] };
    write(root, "conformance", fixture);
    const stale = checkPlaytestIntegration(root).problems.find((problem) => problem.code === "hash-mismatch");
    assert.equal(stale?.section, "playtest.observation");
    assert.match(stale!.message, /conformanceFixtureHash/u);

    assert.equal(writePlaytestHashes(root).problems.filter((problem) => problem.severity === "error").length, 0);
    assert.equal(read(root, "observation").conformanceFixtureHash, playtestManifestHash(fixture));
});

test("--write-hashes edits only digest fields and keeps comments", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    const text = readFileSync(path.join(root, "autodev.jsonc"), "utf8");
    writeFileSync(path.join(root, "autodev.jsonc"), `// Keep this note.\n${text}`, "utf8");
    write(root, "conformance", { fixtureId: "ui-checkpoints-v1" });
    writePlaytestHashes(root);
    assert.match(readFileSync(path.join(root, "autodev.jsonc"), "utf8"), /^\/\/ Keep this note\./u);
});

test("a game without a binding is rejected instead of retaining a handwritten protocol path", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    const complete = completeBinding(root);

    // A game that deletes the scaffold still has to hand-write an adapter. That
    // is reported rather than quietly treated as on-board.
    editWorkspaceConfig(root, [{ path: ["playtest", "binding"], value: undefined }]);
    const report = checkPlaytestIntegration(root);
    const missing = report.problems.find((problem) => problem.section === "playtest.binding");
    assert.ok(missing, "a missing binding must be reported");
    assert.equal(missing!.severity, "error");
    assert.equal(missing!.code, "missing-section");

    // Binding every method resolves every gap: a game that declares its protocol
    // surface is onboarded, not still owning the protocol.
    writeBinding(root, complete);
    const bound = checkPlaytestIntegration(root);
    // Binding every method resolves every binding gap. The empty-rubric warning
    // is the scaffold's, not this binding's, so it is excluded rather than
    // tolerated.
    assert.deepEqual(
        bound.problems.filter((problem) => problem.section === "playtest.binding"),
        [],
        "a complete binding reports nothing"
    );
});

test("an unbound optional method is named rather than assumed", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    // The scaffold binds the five methods an episode cannot run without. The rest
    // are this game's choice, and each one it leaves out is named.
    const report = checkPlaytestIntegration(root);
    assert.equal(report.problems.filter((problem) => problem.severity === "error").length, 0, "a binding with every required method is usable");
    const gap = report.problems.find((problem) => problem.code === "incomplete-binding");
    assert.ok(gap, "unbound optional methods must be reported");
    assert.equal(gap!.severity, "warning");
    assert.match(gap!.message, /fork/u);
    // The methods it does bind must not be listed as gaps.
    assert.doesNotMatch(gap!.message, /\bobserve\b/u);
    // AutoDev serves the capability advertisement from the game's own schemas, so
    // a game that binds no `capabilities` is correct, not incomplete. Reporting it
    // would send an operator to write a function nothing ever calls.
    assert.doesNotMatch(gap!.message, /capabilities/u);
});

test("an unusable binding is rejected with a named gap", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    const binding = completeBinding(root);
    // `outcome` is missing: AutoDev will not supply a default for it.
    delete (binding.bindings as Record<string, unknown>).outcome;
    writeBinding(root, binding);

    const report = checkPlaytestIntegration(root);
    const invalid = report.problems.find((problem) => problem.code === "invalid-binding");
    assert.ok(invalid);
    assert.equal(invalid!.severity, "error");
    // Named, so the operator knows what to write rather than meeting an
    // unexplained refusal mid-run.
    assert.match(invalid!.message, /outcome/u);
    assert.match(invalid!.message, /will not supply a default/u);
    // One gap at a time would be the wrong report: a game fixing this one would
    // then meet the next, having been told the binding was otherwise complete.
    assert.doesNotMatch(invalid!.message, /\binvariants\b/u);
});

test("every binding tier requires AutoDev's generic protocol adapter", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    const config = read(root, "config") as {
        adapter: Record<string, unknown>;
    };
    config.adapter.command = ["./my-own-adapter.js"];
    write(root, "config", config);
    for (const tier of ["declarative", "generated-scaffold"] as const) {
        const binding = completeBinding(root);
        binding.tier = tier;
        writeBinding(root, binding);

        const report = checkPlaytestIntegration(root);
        const invalid = report.problems.find((problem) => problem.code === "invalid-config");
        assert.ok(invalid, `${tier} must require AutoDev's adapter`);
        assert.equal(invalid!.severity, "error");
        assert.match(invalid!.message, /generic adapter/u);
    }
});

test("a binding missing a game schema is rejected rather than defaulted", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    const binding = completeBinding(root);
    delete (binding.schemas as Record<string, unknown>).event;
    writeBinding(root, binding);

    const report = checkPlaytestIntegration(root);
    const invalid = report.problems.find((problem) => problem.code === "invalid-binding");
    assert.ok(invalid);
    // The schema is the game's own; an absent one is something only the game can
    // supply, so it is named instead of filled with a guess.
    assert.match(invalid!.message, /event schema/u);
});

test("an invalid RNG version is rejected rather than half-advertised", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    const binding = completeBinding(root);
    binding.rngVersion = "";
    writeBinding(root, binding);

    const invalid = checkPlaytestIntegration(root).problems.find((problem) => problem.code === "invalid-binding");
    assert.ok(invalid, "an empty RNG version must be rejected");
    assert.match(invalid!.message, /rngVersion/u);

    // A named version is the source of the seeded-runs capability.
    binding.rngVersion = "pcg32@1";
    writeBinding(root, binding);
    const accepted = checkPlaytestIntegration(root).problems.filter((problem) => problem.code === "invalid-binding");
    assert.deepEqual(accepted, []);
});

test("a declared policy AutoDev cannot run is caught at onboarding", () => {
    const { root } = checkout();
    initPlaytestIntegration(root);
    const config = read(root, "config") as {
        policies: string[];
    };
    // A game may name any policy string, so nothing in the config stops it
    // declaring one no code path constructs. Without this check the game would
    // pass `check`, be approved, and meet the refusal mid-run.
    config.policies = ["random", "a-policy-nobody-implemented"];
    write(root, "config", config);

    const problem = checkPlaytestIntegration(root).problems.find((entry) => entry.code === "unknown-policy");
    assert.ok(problem, "an unrunnable policy must be reported");
    assert.equal(problem!.severity, "error");
    // Named, with the set that would work, so the operator can fix it in one edit.
    assert.match(problem!.message, /a-policy-nobody-implemented/u);
    assert.match(problem!.message, /random/u);

    // Both advertised policies are accepted.
    config.policies = ["random", "first-legal"];
    write(root, "config", config);
    assert.deepEqual(
        checkPlaytestIntegration(root).problems.filter((entry) => entry.code === "unknown-policy"),
        []
    );
});
