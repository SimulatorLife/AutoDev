import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    defaultPlaytestRegistryDefaults,
    playtestBenchmarkHashInput,
    PLAYTESTS_ADAPTER_BINDING_SCHEMA,
    PLAYTESTS_GENERIC_ADAPTER_COMMAND,
    type WorkspacePlaytestApproval
} from "@simulatorlife/autodev-core";

import { ApprovedPlaytestConfigError, loadApprovedPlaytestDefinition } from "../src/playtesting/approved-config.ts";
import { playtestManifestHash } from "../src/playtesting/hash-chain.ts";
import { PLAYTEST_FIXTURE_ROOT, writeFixtureWorkspaceConfig } from "./support/playtest-checkout.ts";

const OBSERVATION_SCHEMA = {
    type: "object",
    additionalProperties: false,
    properties: { room: { type: "string" } },
    required: ["room"]
};

const ADAPTER_BINDING = {
    schema: PLAYTESTS_ADAPTER_BINDING_SCHEMA,
    schemaVersion: 1,
    tier: "declarative",
    entry: "node-fixture-game.mjs",
    factory: "createFixtureGame",
    schemas: {
        observation: OBSERVATION_SCHEMA,
        action: {
            type: "object",
            properties: { actionId: { type: "string" } },
            required: ["actionId"]
        },
        event: {
            type: "object",
            properties: { kind: { type: "string" } },
            required: ["kind"]
        }
    },
    bindings: {
        reset: { export: "reset" },
        observe: { export: "observe" },
        legalActions: { export: "legalActions" },
        step: { export: "step" },
        outcome: { export: "outcome" }
    }
} as const;

const CONFIG = {
    schemaVersion: 1,
    adapter: {
        transport: "stdio-jsonl",
        command: [...PLAYTESTS_GENERIC_ADAPTER_COMMAND]
    },
    modes: ["headless"],
    scenarios: ["tutorial", "edge"],
    scenarioFamilies: { tutorial: "onboarding", edge: "edge-cases" },
    policies: ["random", "heuristic"],
    budget: {
        episodes: 10,
        maxStepsPerEpisode: 30,
        workers: 2,
        wallTimeMinutes: 5
    },
    analysis: {
        critic: "auto",
        maxReviewedSessions: 5,
        reviewSelection: {
            surveillanceSessions: 0,
            discoverySessions: 0,
            discoverySignal: null
        },
        visualCapture: "off",
        counterfactuals: "off",
        understandingProbes: "off",
        learningCohorts: "off",
        humanCalibration: "off"
    },
    reporting: { githubIssues: "disabled" }
} as const;

const RUBRIC = {
        schemaVersion: 2,
        workspaceId: "owner/fixture",
        audience: "synthetic-fixture-only",
        registryVersion: "approved-fixture-rubric-v1",
        eventSchemaHash: playtestManifestHash(ADAPTER_BINDING.schemas.event),
        defaults: defaultPlaytestRegistryDefaults(),
        metricDefinitions: [
            {
                metricId: "legal-action-rejection",
                version: 1,
                mechanicKey: "action-execution",
                aggregationWindow: "phase",
                exposurePredicate: "fresh-legal-request-v1",
                eventFields: ["action.offeredIds", "action.expectedRevision"],
                evaluatorRef: "fixture/legal-action-rejection-v1",
                evaluatorHash: "1".repeat(64),
                numerator: "fresh advertised legal requests rejected by engine",
                denominator: "all fresh advertised legal requests",
                unit: "proportion",
                polarity: "lower",
                targetBand: [0, 0],
                notObservable: ["missing-action-or-revision-events"]
            }
        ],
        coverageRequirements: [
            {
                coverageMetricId: "legal-action-rejection",
                mechanicKey: "action-execution",
                phaseId: "tutorial",
                scenarioFamily: "onboarding",
                cohort: "exploratory",
                policy: "random",
                modality: "headless",
                requiredOpportunities: 10,
                requiredIndependentUnits: 1,
                unsupportedReason: null
            }
        ],
        dimensionRubrics: []
};
const OBSERVATION = {
        schemaVersion: 1,
        schemaHash: playtestManifestHash(OBSERVATION_SCHEMA),
        mode: "headless",
        cohort: "exploratory",
        visibilityMode: "structured",
        fields: [
            {
                fieldPath: "room",
                unit: null,
                displayRounding: null,
                revelationTiming: "before-action",
                playerRuleRef: "fixture/rules/room"
            }
        ],
        uiEquivalence: "unverified",
        conformanceFixtureHash: null
};

function digest(bytes: Uint8Array | string): string {
    return createHash("sha256").update(bytes).digest("hex");
}

function approval(root: string, changes: Partial<WorkspacePlaytestApproval> = {}): WorkspacePlaytestApproval {
    return {
        schema: "autodev-workspace-playtest-approval-v2",
        workspaceId: "owner/fixture",
        revision: 1,
        approvalId: "approval-fixture",
        checkoutRoot: root,
        adapterImageDigest: `ghcr.io/owner/fixture@sha256:${"b".repeat(64)}`,
        workingDirectory: ".",
        adapterCommand: [...PLAYTESTS_GENERIC_ADAPTER_COMMAND],
        allowedScenarios: ["tutorial"],
        allowedPolicies: ["random"],
        limits: {
            cpuCores: 1,
            memoryBytes: 256 * 1024 * 1024,
            processCount: 16,
            wallTimeMs: 30_000,
            artifactBytes: 16 * 1024 * 1024,
            workerCount: 1,
            episodeCount: 3,
            maxStepsPerEpisode: 20,
            critiqueCount: 5
        },
        retentionDays: 7,
        issueReporting: "disabled",
        humanStudyAllowed: false,
        approvedAt: "2026-10-10T00:00:00.000Z",
        approvedBy: "fixture-operator",
        revokedAt: null,
        revokedBy: null,
        revocationReason: null,
        ...changes
    };
}

/**
Load the approval's committed-build snapshot; fixtures stand in for the snapshot root.
*/
function load(approved: WorkspacePlaytestApproval) {
    return loadApprovedPlaytestDefinition(approved, approved.checkoutRoot);
}

type WorkspaceDocument = { schema: string; [section: string]: unknown; playtest: Record<string, any> };

function workspaceDocument(): WorkspaceDocument {
    return {
        schema: "autodev-workspace-config-v1",
        playtest: {
            config: structuredClone(CONFIG),
            binding: structuredClone(ADAPTER_BINDING),
            observation: structuredClone(OBSERVATION),
            rubric: structuredClone(RUBRIC)
        }
    };
}

function writeWorkspace(root: string, document: WorkspaceDocument, prefix = ""): void {
    writeFileSync(path.join(root, "autodev.jsonc"), prefix + JSON.stringify(document, null, 2) + "\n");
}

/**
A target game's checkout: `autodev.jsonc` at the root, adapter code in its own tree.
*/
function setup(edit: (document: WorkspaceDocument) => void = () => {}): { readonly root: string; readonly cleanup: () => void } {
    const temporaryRoot = realpathSync(tmpdir());
    const root = mkdtempSync(path.join(temporaryRoot, "approved-playtest-config-"));
    const document = workspaceDocument();
    edit(document);
    writeWorkspace(root, document);
    writeFileSync(path.join(root, "node-fixture-game.mjs"), "export function createFixtureGame() { return {}; }\n");
    return {
        root,
        cleanup: () => rmSync(root, { recursive: true, force: true })
    };
}

function setupSampleBenchmark(edit?: Parameters<typeof writeFixtureWorkspaceConfig>[1]): {
    readonly root: string;
    readonly cleanup: () => void;
} {
    const temporaryRoot = realpathSync(tmpdir());
    const root = mkdtempSync(path.join(temporaryRoot, "approved-playtest-benchmark-"));
    writeFixtureWorkspaceConfig(root, edit);
    copyFileSync(path.join(PLAYTEST_FIXTURE_ROOT, "node-fixture-game.mjs"), path.join(root, "node-fixture-game.mjs"));
    return {
        root,
        cleanup: () => rmSync(root, { recursive: true, force: true })
    };
}

function sampleApproval(root: string): WorkspacePlaytestApproval {
    return approval(root, {
        adapterCommand: [...PLAYTESTS_GENERIC_ADAPTER_COMMAND],
        allowedScenarios: ["tutorial"],
        allowedPolicies: ["random"],
        limits: { ...approval(root).limits, critiqueCount: 0 }
    });
}

function expectCategory(run: () => unknown, category: ApprovedPlaytestConfigError["category"]): void {
    assert.throws(run, (error: unknown) => {
        assert.ok(error instanceof ApprovedPlaytestConfigError);
        assert.equal(error.category, category);
        return true;
    });
}

function rehashBenchmark(benchmark: Record<string, unknown>, changes: Record<string, unknown>): Record<string, unknown> {
    const updated = { ...benchmark, ...changes };
    delete updated.contentHash;
    return { ...updated, contentHash: digest(playtestBenchmarkHashInput(updated as never)) };
}

test("approved config derives configHash from the canonical playtest.config section without executing", () => {
    const fixture = setup();
    try {
        const result = load(approval(fixture.root));
        assert.equal(result.configHash, playtestManifestHash(CONFIG));
        assert.equal(result.rubricHash, playtestManifestHash(RUBRIC));
        assert.deepEqual(result.configuration.adapter.command, PLAYTESTS_GENERIC_ADAPTER_COMMAND);
        assert.deepEqual(result.configuration.scenarios, ["tutorial", "edge"]);
    } finally {
        fixture.cleanup();
    }
});

test("comments, formatting and the commands section never change a batch's configHash", () => {
    const fixture = setup();
    try {
        const before = load(approval(fixture.root));
        const document = workspaceDocument();
        document.commands = { scripts: { test: { description: "Run the tests" } } };
        writeWorkspace(fixture.root, document, "// Operator notes: a comment above everything.\n");
        const after = load(approval(fixture.root));
        assert.equal(after.configHash, before.configHash);
        assert.equal(after.rubricHash, before.rubricHash);

        document.playtest.config.budget = { ...CONFIG.budget, episodes: 11 };
        writeWorkspace(fixture.root, document);
        assert.notEqual(load(approval(fixture.root)).configHash, before.configHash);
    } finally {
        fixture.cleanup();
    }
});

test("approved runtime refuses handwritten protocol commands even when exactly approved", () => {
    const fixture = setup((document) => {
        document.playtest.config.adapter = { transport: "stdio-jsonl", command: ["node", "adapter.mjs"] };
    });
    try {
        expectCategory(() => load(approval(fixture.root, { adapterCommand: ["node", "adapter.mjs"] })), "command-mismatch");
    } finally {
        fixture.cleanup();
    }
});

test("approved runtime verifies the observation contract against the binding schema", () => {
    const fixture = setup((document) => {
        document.playtest.binding.schemas.observation = { ...OBSERVATION_SCHEMA, properties: { room: { type: "number" } } };
    });
    try {
        expectCategory(() => load(approval(fixture.root)), "manifest-invalid");
    } finally {
        fixture.cleanup();
    }
});

test("approved runtime binds conformanceFixtureHash to the playtest.conformance section", () => {
    const fixture = setup((document) => {
        document.playtest.conformance = { fixtureId: "ui-checkpoints-v1", checkpoints: [] };
    });
    try {
        expectCategory(() => load(approval(fixture.root)), "manifest-invalid");
        const document = workspaceDocument();
        document.playtest.conformance = { fixtureId: "ui-checkpoints-v1", checkpoints: [] };
        document.playtest.observation.conformanceFixtureHash = playtestManifestHash(document.playtest.conformance);
        writeWorkspace(fixture.root, document);
        assert.equal(load(approval(fixture.root)).observationContract.conformanceFixtureHash, playtestManifestHash(document.playtest.conformance));
    } finally {
        fixture.cleanup();
    }
});

test("approved runtime refuses a commit without autodev.jsonc or without a playtest section", () => {
    const fixture = setup();
    try {
        writeFileSync(path.join(fixture.root, "autodev.jsonc"), JSON.stringify({ schema: "autodev-workspace-config-v1" }) + "\n");
        expectCategory(() => load(approval(fixture.root)), "config-unavailable");
        unlinkSync(path.join(fixture.root, "autodev.jsonc"));
        expectCategory(() => load(approval(fixture.root)), "config-unavailable");
    } finally {
        fixture.cleanup();
    }
});

test("approved runtime refuses an absent adapter binding before Docker setup", () => {
    const fixture = setup((document) => {
        delete document.playtest.binding;
    });
    try {
        expectCategory(() => load(approval(fixture.root)), "config-invalid");
    } finally {
        fixture.cleanup();
    }
});

test("approved target bundle loads its rubric registry and content-hashed benchmark", () => {
    const fixture = setupSampleBenchmark();
    try {
        const result = load(sampleApproval(fixture.root));
        assert.equal(result.benchmark?.benchmarkId, "benchmark-synthetic-fixture-v1");
        assert.equal(result.benchmark?.workspaceId, "owner/fixture");
        assert.equal(result.benchmarkHash, result.benchmark?.contentHash);
        assert.equal(result.rubricHash, result.benchmark?.rubricHash);
        assert.deepEqual(
            result.rubric.metricDefinitions.map((metric) => metric.metricId),
            ["legal-action-rejection"]
        );
    } finally {
        fixture.cleanup();
    }
});

test("approved target bundle refuses a stale benchmark content hash", () => {
    const fixture = setupSampleBenchmark((config) => {
        config.playtest.benchmark.contentHash = "f".repeat(64);
    });
    try {
        expectCategory(() => load(sampleApproval(fixture.root)), "manifest-invalid");
    } finally {
        fixture.cleanup();
    }
});

test("approved target bundle rejects a well-hashed benchmark for another workspace", () => {
    const fixture = setupSampleBenchmark((config) => {
        config.playtest.benchmark = rehashBenchmark(config.playtest.benchmark, { workspaceId: "other/workspace" });
    });
    try {
        expectCategory(() => load(sampleApproval(fixture.root)), "benchmark-mismatch");
    } finally {
        fixture.cleanup();
    }
});

test("approved config refuses a symlinked autodev.jsonc and symlink checkout roots", () => {
    const fixture = setup();
    const temporaryRoot = realpathSync(tmpdir());
    const outside = mkdtempSync(path.join(temporaryRoot, "outside-playtest-config-"));
    const outsideFile = path.join(outside, "autodev.jsonc");
    writeWorkspace(outside, workspaceDocument());
    const rootLink = `${fixture.root}-link`;
    try {
        rmSync(path.join(fixture.root, "autodev.jsonc"));
        symlinkSync(outsideFile, path.join(fixture.root, "autodev.jsonc"));
        expectCategory(() => load(approval(fixture.root)), "config-invalid");
        symlinkSync(fixture.root, rootLink, "dir");
        expectCategory(() => load(approval(rootLink)), "checkout-unavailable");
    } finally {
        unlinkSync(rootLink);
        fixture.cleanup();
        rmSync(outside, { recursive: true, force: true });
    }
});

test("approved config rejects command, scenario, policy and budget drift", () => {
    const fixture = setup();
    try {
        const base = approval(fixture.root);
        expectCategory(() => load({ ...base, adapterCommand: ["node", "other.mjs"] }), "command-mismatch");
        expectCategory(() => load({ ...base, allowedScenarios: ["missing"] }), "scenario-mismatch");
        expectCategory(() => load({ ...base, allowedPolicies: ["missing"] }), "policy-mismatch");
        expectCategory(() => load({ ...base, limits: { ...base.limits, workerCount: 3 } }), "budget-mismatch");
        expectCategory(() => load({ ...base, limits: { ...base.limits, wallTimeMs: 5 * 60_000 + 1 } }), "budget-mismatch");
        expectCategory(() => {
            const document = workspaceDocument();
            document.playtest.config.analysis = { ...CONFIG.analysis, maxReviewedSessions: 6 };
            writeWorkspace(fixture.root, document);
            return load(approval(fixture.root));
        }, "budget-mismatch");
    } finally {
        fixture.cleanup();
    }
});

test("approved config fails closed on invalid UTF-8, malformed sections, an invalid rubric and revoked approval", () => {
    const fixture = setup();
    try {
        writeFileSync(path.join(fixture.root, "autodev.jsonc"), Buffer.from([0xff, 0xfe]));
        expectCategory(() => load(approval(fixture.root)), "config-invalid");
        const extra = workspaceDocument();
        extra.playtest.config = { ...CONFIG, extra: true };
        writeWorkspace(fixture.root, extra);
        expectCategory(() => load(approval(fixture.root)), "config-invalid");
        const emptyObservation = workspaceDocument();
        emptyObservation.playtest.observation = {};
        writeWorkspace(fixture.root, emptyObservation);
        expectCategory(() => load(approval(fixture.root)), "config-invalid");
        const foreignRubric = workspaceDocument();
        foreignRubric.playtest.rubric = { ...RUBRIC, workspaceId: "other/workspace" };
        writeWorkspace(fixture.root, foreignRubric);
        expectCategory(() => load(approval(fixture.root)), "manifest-invalid");
        writeWorkspace(fixture.root, workspaceDocument());
        expectCategory(
            () =>
                load(
                    approval(fixture.root, {
                        revokedAt: "2026-10-10T01:00:00.000Z",
                        revokedBy: "fixture-operator",
                        revocationReason: "fixture revoked"
                    })
                ),
            "invalid-approval"
        );
    } finally {
        fixture.cleanup();
    }
});

test("approved config bounds bytes before parsing", () => {
    const fixture = setup();
    try {
        writeFileSync(path.join(fixture.root, "autodev.jsonc"), Buffer.alloc(1024 * 1024 + 1));
        expectCategory(() => load(approval(fixture.root)), "config-invalid");
    } finally {
        fixture.cleanup();
    }
});
