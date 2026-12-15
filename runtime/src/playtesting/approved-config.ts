/**
Load one committed build's `autodev.jsonc` `playtest` section under a
Workspaces approval.
*/
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

import {
    assertWorkspacePlaytestApproval,
    expandPlaytestRegistry,
    isGenericPlaytestAdapter,
    type PlaytestAdapterBinding,
    type PlaytestBenchmark,
    type PlaytestGameConfig,
    type PlaytestJsonSchema,
    type PlaytestMetricRegistry,
    type PlaytestObservationContract,
    PLAYTESTS_MEASUREMENT_VERSION,
    WORKSPACE_CONFIG_FILE,
    type WorkspacePlaytestApproval,
    type WorkspacePlaytestSection
} from "@simulatorlife/autodev-core";
import { readWorkspaceConfig } from "@simulatorlife/autodev-data/workspaces";

import { errorMessage } from "../shared/error-message.ts";
import { observationSchemaHash, playtestBenchmarkContentHash, playtestManifestHash, playtestSectionDigests } from "./hash-chain.ts";

const MANIFEST_INVALID = "manifest-invalid" as const;

export type ApprovedConfigFailure =
    | "invalid-approval"
    | "checkout-unavailable"
    | "config-unavailable"
    | "config-invalid"
    | "manifest-invalid"
    | "command-mismatch"
    | "scenario-mismatch"
    | "policy-mismatch"
    | "budget-mismatch"
    | "benchmark-mismatch";

export class ApprovedPlaytestConfigError extends Error {
    readonly category: ApprovedConfigFailure;

    constructor(category: ApprovedConfigFailure, message: string) {
        super(message);
        this.name = "ApprovedPlaytestConfigError";
        this.category = category;
    }
}

export interface ApprovedPlaytestDefinition {
    readonly configuration: PlaytestGameConfig;
    readonly configHash: string;
    readonly observationContract: PlaytestObservationContract;
    readonly rubric: PlaytestMetricRegistry;
    readonly rubricHash: string;
    readonly benchmark: PlaytestBenchmark | null;
    readonly benchmarkHash: string | null;
}

function fail(category: ApprovedConfigFailure, message: string): never {
    throw new ApprovedPlaytestConfigError(category, message);
}

function assertMatchesApproval(config: PlaytestGameConfig, approval: WorkspacePlaytestApproval): void {
    if (!isGenericPlaytestAdapter(config.adapter.command)) {
        fail("command-mismatch", "Approved Playtesting requires AutoDev's generic adapter; game-written protocol adapters are not supported.");
    }
    if (
        config.adapter.command.length !== approval.adapterCommand.length ||
        config.adapter.command.some((argument, index) => argument !== approval.adapterCommand[index])
    ) {
        fail("command-mismatch", "The config adapter command differs from the exact operator approval.");
    }
    if (approval.allowedScenarios.some((scenario) => !config.scenarios.includes(scenario))) {
        fail("scenario-mismatch", "Approval includes a scenario absent from the checked-in config.");
    }
    if (approval.allowedPolicies.some((policy) => !config.policies.includes(policy))) {
        fail("policy-mismatch", "Approval includes a policy absent from the checked-in config.");
    }
    if (
        approval.limits.episodeCount > config.budget.episodes ||
        approval.limits.maxStepsPerEpisode > config.budget.maxStepsPerEpisode ||
        approval.limits.workerCount > config.budget.workers ||
        approval.limits.wallTimeMs > config.budget.wallTimeMinutes * 60_000 ||
        config.analysis.maxReviewedSessions > approval.limits.critiqueCount
    ) {
        fail("budget-mismatch", "The target critique plan exceeds the approved workspace critique budget.");
    }
}

function assertObservationMatchesSection(section: WorkspacePlaytestSection, conformanceFixtureHash: string | null): void {
    const { observation, binding, config } = section;
    if (!config.modes.includes(observation.mode)) {
        fail(MANIFEST_INVALID, "The observation contract's mode is not enabled by playtest.config.");
    }
    const expected = observationSchemaHash(binding.schemas.observation as PlaytestJsonSchema);
    if (observation.schemaHash.toLowerCase() !== expected.toLowerCase()) {
        fail(MANIFEST_INVALID, "The observation contract schemaHash does not match the adapter binding's observation schema.");
    }
    if ((observation.conformanceFixtureHash?.toLowerCase() ?? null) !== conformanceFixtureHash) {
        fail(MANIFEST_INVALID, "The observation contract conformanceFixtureHash does not match the playtest.conformance section.");
    }
}

function assertBenchmarkMatchesTarget(input: {
    readonly benchmark: PlaytestBenchmark;
    readonly approval: WorkspacePlaytestApproval;
    readonly configuration: PlaytestGameConfig;
    readonly binding: PlaytestAdapterBinding;
    readonly observationContract: PlaytestObservationContract;
    readonly rubric: PlaytestMetricRegistry;
    readonly rubricHash: string;
}): void {
    const { benchmark, approval, configuration, binding, observationContract, rubric, rubricHash } = input;
    const configMetrics = new Set([
        ...rubric.metricDefinitions.map((metric) => metric.metricId),
        ...rubric.dimensionRubrics.map((dimension) => dimension.dimensionId)
    ]);
    if (
        benchmark.workspaceId !== approval.workspaceId ||
        benchmark.measurementVersion !== PLAYTESTS_MEASUREMENT_VERSION ||
        benchmark.rubricHash !== rubricHash ||
        benchmark.metricRegistryHash !== rubricHash ||
        benchmark.observationSchemaHash !== observationContract.schemaHash ||
        benchmark.actionSchemaHash !== playtestManifestHash(binding.schemas.action) ||
        benchmark.eventSchemaHash !== playtestManifestHash(binding.schemas.event) ||
        !configuration.modes.includes(benchmark.captureMode) ||
        benchmark.scenarioInventory.some(
            (scenario) =>
                !configuration.scenarios.includes(scenario.scenarioId) || configuration.scenarioFamilies[scenario.scenarioId] !== scenario.family
        ) ||
        Object.keys(benchmark.policyVersions).some((policyId) => !configuration.policies.includes(policyId)) ||
        [...benchmark.primaryMetricIds, ...benchmark.guardrailMetricIds].some((metricId) => !configMetrics.has(metricId))
    ) {
        fail("benchmark-mismatch", "The benchmark does not match the approved workspace, target configuration, and measurement sources.");
    }
}

/**
The committed-build snapshot must be a real, non-symlinked directory.
*/
function resolveSnapshotRoot(snapshotRoot: string): string {
    try {
        const root = path.resolve(snapshotRoot);
        const rootInfo = lstatSync(root);
        if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
            fail("checkout-unavailable", "Approved checkout root must be a real directory.");
        }
        if (realpathSync(root) !== root) {
            fail("checkout-unavailable", "Approved checkout root must not resolve through a symlink.");
        }
        return root;
    } catch (error) {
        if (error instanceof ApprovedPlaytestConfigError) throw error;
        throw fail("checkout-unavailable", "Approved checkout root is unavailable.");
    }
}

/**
The commit's `playtest` section. The snapshot holds exactly the commit's
tracked files, so an absent file means the commit does not track
`autodev.jsonc`.
*/
function readCommittedPlaytestSection(root: string): WorkspacePlaytestSection {
    const read = readWorkspaceConfig(root);
    if (read.status === "absent") {
        fail("config-unavailable", `The approved commit does not track ${WORKSPACE_CONFIG_FILE}.`);
    } else if (read.status === "invalid") {
        fail("config-invalid", `The committed ${WORKSPACE_CONFIG_FILE} is invalid: ${read.message}`);
    }
    if (read.config.playtest === null) {
        fail("config-unavailable", `The committed ${WORKSPACE_CONFIG_FILE} has no playtest section.`);
    }
    return read.config.playtest;
}

function loadApprovedRubric(section: WorkspacePlaytestSection, approval: WorkspacePlaytestApproval): PlaytestMetricRegistry {
    try {
        const rubric = expandPlaytestRegistry(section.rubric);
        if (rubric.workspaceId !== approval.workspaceId) {
            throw new TypeError("The metric registry belongs to another workspace.");
        }
        if (rubric.eventSchemaHash !== playtestManifestHash(section.binding.schemas.event)) {
            throw new TypeError("The metric registry event schema hash does not match the adapter binding.");
        }
        return rubric;
    } catch (error) {
        throw fail(MANIFEST_INVALID, "The playtest.rubric section is invalid: " + errorMessage(error));
    }
}

function loadApprovedBenchmark(input: {
    readonly section: WorkspacePlaytestSection;
    readonly approval: WorkspacePlaytestApproval;
    readonly rubric: PlaytestMetricRegistry;
    readonly rubricHash: string;
}): { benchmark: PlaytestBenchmark | null; benchmarkHash: string | null } {
    const { section, approval, rubric, rubricHash } = input;
    const benchmark = section.benchmark;
    if (benchmark === null) return { benchmark: null, benchmarkHash: null };
    const contentHash = playtestBenchmarkContentHash(benchmark);
    if (contentHash !== benchmark.contentHash.toLowerCase()) {
        fail(MANIFEST_INVALID, "The playtest.benchmark section's contentHash is invalid.");
    }
    assertBenchmarkMatchesTarget({
        benchmark,
        approval,
        configuration: section.config,
        binding: section.binding,
        observationContract: section.observation,
        rubric,
        rubricHash
    });
    return { benchmark, benchmarkHash: contentHash };
}

/**
Read the `playtest` section of one committed-build snapshot, validate it
against the operator approval, and derive the section digests that build's
provenance carries. This performs no execution.
*/
export function loadApprovedPlaytestDefinition(approval: WorkspacePlaytestApproval, snapshotRoot: string): ApprovedPlaytestDefinition {
    try {
        assertWorkspacePlaytestApproval(approval);
    } catch {
        fail("invalid-approval", "Workspace playtesting approval is invalid.");
    }
    if (approval.revokedAt !== null) {
        fail("invalid-approval", "Workspace playtesting approval has been revoked.");
    }

    const section = readCommittedPlaytestSection(resolveSnapshotRoot(snapshotRoot));
    assertMatchesApproval(section.config, approval);
    const { configHash, rubricHash, conformanceFixtureHash } = playtestSectionDigests(section);
    assertObservationMatchesSection(section, conformanceFixtureHash);
    const rubric = loadApprovedRubric(section, approval);
    const { benchmark, benchmarkHash } = loadApprovedBenchmark({ section, approval, rubric, rubricHash });

    return {
        configuration: section.config,
        configHash,
        observationContract: section.observation,
        rubric,
        rubricHash,
        benchmark,
        benchmarkHash
    };
}
