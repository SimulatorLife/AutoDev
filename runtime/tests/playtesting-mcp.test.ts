import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
    aggregatePlaytestCrossSessionMetrics,
    assertPlaytestCrossSessionMetricAggregation,
    assertPlaytestEvidencePacket,
    buildPlaytestCoverageManifestDraft,
    buildPlaytestEvidencePacket,
    buildPlaytestFindingIdentity,
    canonicalPlaytestJson,
    PLAYTEST_LAUNCH_REQUEST_SCHEMA,
    type PlaytestAdapterBatch,
    playtestAssignmentManifestHashInput,
    type PlaytestAssignmentOutcome,
    type PlaytestBatch,
    type PlaytestBatchAssignment,
    type PlaytestCapabilityAdvertisement,
    type PlaytestComparison,
    type PlaytestCompletionCounts,
    type PlaytestCoverageManifest,
    playtestCoverageManifestHashInput,
    playtestCoveragePlanForRegistry,
    playtestCrossSessionInventoryHashInput,
    type PlaytestCrossSessionSynthesis,
    type PlaytestDimensionRubric,
    type PlaytestEpisode,
    type PlaytestEvidenceTraceStep,
    type PlaytestFinding,
    playtestFindingIdentityHashInput,
    type PlaytestLaunchRequest,
    playtestReviewOutcomeKey,
    type PlaytestRunAssignmentOutcome,
    PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
    PLAYTESTS_BATCH_SCHEMA,
    PLAYTESTS_COMPARISON_SCHEMA,
    PLAYTESTS_CROSS_SESSION_METRIC_AGGREGATION_SCHEMA,
    PLAYTESTS_CROSS_SESSION_SYNTHESIS_SCHEMA,
    PLAYTESTS_EPISODE_SCHEMA,
    PLAYTESTS_EVIDENCE_PACKET_MEDIA_TYPE,
    PLAYTESTS_MEASUREMENT_VERSION,
    type PlaytestSessionReview,
    selectPlaytestBatchReviews,
    type WorkspacePlaytestApproval,
    type WorkspaceVisualPlaytestTargetApproval
} from "@simulatorlife/autodev-core";
import type { WorkspaceCatalogRead } from "@simulatorlife/autodev-data";
import { type PlaytestLaunchIntent, PlaytestSourceUnavailableError } from "@simulatorlife/autodev-data/playtesting";
import { WorkspacePlaytestApprovalRepository, WorkspaceVisualPlaytestTargetRepository } from "@simulatorlife/autodev-data/workspaces";

import type { PlaytestAnalystProcess, PlaytestAnalystProcessResult } from "../src/playtesting/analyst-process.ts";
import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { PlaytestSandboxUnavailableError, type PreparedPlaytestSandbox } from "../src/playtesting/docker-sandbox.ts";
import type { PlaytestEpisodeRunOptions } from "../src/playtesting/episode-runner.ts";
import { type PlaytestMcpOptions } from "../src/playtesting/mcp.ts";
import {
    assertPlaytestStdioSessionBinding,
    playtestMcpSessionProvider,
    playtestStdioConfig,
    playtestWorkspaceCatalogRoot
} from "../src/playtesting/mcp-main.ts";
import { createSeededRandomPlaytestPolicy } from "../src/playtesting/policies.ts";
import {
    assertVisualLaunchLimitsWithinApprovedTarget,
    createPlaytestRunControl,
    type PlaytestingRepositoryOps,
    type PlaytestMcpSession,
    type PlaytestRunControl,
    type PlaytestRunOwner
} from "../src/playtesting/run-control.ts";
import { inMemoryPlaytestLaunchIntentRepository } from "./support/playtesting-launch-intents.ts";
import { createPlaytestMcpServer, type PlaytestMcpServer } from "./support/playtesting-mcp.ts";
import { fixturePlaytestMetricRegistry } from "./support/playtesting-metric-registry.ts";

/**
The version the Runtime reports: its own package manifest's version, or the
repository root's version for a package manifest that declares none.
*/
const expectedRuntimeVersion =
    (JSON.parse(readFileSync(new URL("../../runtime/package.json", import.meta.url), "utf8")) as { readonly version?: string }).version ??
    (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { readonly version?: string }).version ??
    "unknown";

const launchRequestCounter = { value: 0 };

function nextLaunchRequestId(): string {
    launchRequestCounter.value += 1;
    return `test-request-${String(launchRequestCounter.value)}`;
}

function batchLaunch(input: {
    readonly workspaceId?: string;
    readonly requestId?: string;
    readonly assignments: readonly {
        readonly scenario: string;
        readonly policy: string;
        readonly seed: string;
        readonly goal?: string;
        readonly maxSteps?: number;
    }[];
}): PlaytestLaunchRequest {
    return {
        schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
        mode: "adapter-accelerated",
        workspaceId: input.workspaceId ?? WORKSPACE_ID,
        requestId: input.requestId ?? nextLaunchRequestId(),
        capabilityRevision: "d".repeat(64),
        operation: { kind: "batch", assignments: input.assignments }
    };
}

function branchLaunch(input: {
    readonly workspaceId?: string;
    readonly requestId?: string;
    readonly parentEpisodeId: string;
    readonly branchStep: number;
    readonly alternativeActionId: string;
    readonly policy?: string;
    readonly maxSteps?: number;
}): PlaytestLaunchRequest {
    const { workspaceId, requestId, ...operation } = input;
    return {
        schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
        mode: "adapter-accelerated",
        workspaceId: workspaceId ?? WORKSPACE_ID,
        requestId: requestId ?? nextLaunchRequestId(),
        capabilityRevision: "d".repeat(64),
        operation: { kind: "branch", ...operation }
    };
}

const WORKSPACE_ID = "owner/game";

function createTemporaryRoot(prefix: string): string {
    const temporaryDirectory = mkdtempSync(path.join(tmpdir(), prefix));
    return realpathSync(temporaryDirectory);
}

type AdapterEpisodeForTest = PlaytestEpisode & {
    readonly executionProvenance: PlaytestEpisode["executionProvenance"] & {
        readonly mode: "adapter-accelerated";
    };
    readonly scenarioFamily: string;
    readonly policyCohort: string;
    readonly identity: PlaytestEpisode["identity"] & {
        readonly repository: string;
        readonly buildSha: string;
        readonly gameBuild: string;
        readonly scenarioId: string;
        readonly configHash: string;
        readonly seed: string;
        readonly protocolVersion: 1;
        readonly observationSchemaHash: string;
        readonly actionSchemaHash: string;
        readonly eventSchemaHash: string;
    };
};

function adapterExecutionProvenance(repository: string, buildSha: string) {
    const isRevisionVerified = /^(?:[a-f\d]{40}|[a-f\d]{64})$/iu.test(buildSha);
    return {
        mode: "adapter-accelerated" as const,
        source: {
            kind: "repo-checkout" as const,
            repository,
            revision: isRevisionVerified ? buildSha : null,
            revisionConfidence: isRevisionVerified ? ("verified" as const) : ("unknown" as const),
            checkoutState: isRevisionVerified ? ("clean" as const) : ("unknown" as const),
            artifactFingerprint: null,
            targetId: null,
            targetOrigin: null
        },
        observationSource: "engine-adapter" as const,
        actionSource: "engine-policy" as const,
        derivedFrom: null
    };
}

function compareEpisodeIds(left: string, right: string): number {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
}

function analystMetricAggregation(episodeIds: readonly string[]) {
    const sourcePackets = episodeIds
        .map((episodeId, index) => ({
            episodeId,
            batchId: `batch-${String(index + 1)}`,
            packetId: `packet-${String(index + 1)}`
        }))
        .sort((left, right) => compareEpisodeIds(left.episodeId, right.episodeId));
    return {
        schema: PLAYTESTS_CROSS_SESSION_METRIC_AGGREGATION_SCHEMA,
        workspaceId: WORKSPACE_ID,
        analysisId: "analysis-1",
        status: episodeIds.length >= 2 ? ("no-applicable-metrics" as const) : ("insufficient-packets" as const),
        method: "ratio-of-sums-within-identical-stratum-v1" as const,
        sourcePackets,
        rows: [],
        omittedMetrics: [],
        reason: episodeIds.length >= 2 ? ("no-applicable-metric-rows" as const) : ("fewer-than-two-packets" as const)
    };
}

function singleAssignmentRequest(scenario = "tutorial", policy = "random", seed = "seed-1", maxSteps?: number) {
    return batchLaunch({
        assignments: [
            {
                scenario,
                policy,
                seed,
                ...(maxSteps !== undefined && { maxSteps })
            }
        ]
    });
}

type TestPlaytestMcpOptions = Omit<PlaytestMcpOptions, "playtestRunControl"> & {
    readonly playtestRunControl?: PlaytestRunControl | null;
};

type TestPlaytestMcpServerWithControl = Omit<PlaytestMcpServer, "playtestRunControl"> & {
    readonly playtestRunControl: PlaytestRunControl;
};
type TestPlaytestMcpServerWithoutControl = Omit<PlaytestMcpServer, "playtestRunControl"> & {
    readonly playtestRunControl: null;
};

function createTestPlaytestMcpServer(options: Omit<TestPlaytestMcpOptions, "playtestRunControl">): TestPlaytestMcpServerWithControl;
function createTestPlaytestMcpServer(
    options: TestPlaytestMcpOptions & {
        readonly playtestRunControl: PlaytestRunControl;
    }
): TestPlaytestMcpServerWithControl;
function createTestPlaytestMcpServer(options: TestPlaytestMcpOptions & { readonly playtestRunControl: null }): TestPlaytestMcpServerWithoutControl;
function createTestPlaytestMcpServer(options: TestPlaytestMcpOptions): TestPlaytestMcpServerWithControl | TestPlaytestMcpServerWithoutControl;
function createTestPlaytestMcpServer(options: TestPlaytestMcpOptions): TestPlaytestMcpServerWithControl | TestPlaytestMcpServerWithoutControl {
    const configured = {
        ...options,
        launchIntentRepository: options.launchIntentRepository ?? inMemoryPlaytestLaunchIntentRepository()
    };
    const playtestRunControl = configured.playtestRunControl === undefined ? createPlaytestRunControl(configured) : configured.playtestRunControl;
    const server = createPlaytestMcpServer({
        ...configured,
        playtestRunControl
    });
    return playtestRunControl === null ? (server as TestPlaytestMcpServerWithoutControl) : (server as TestPlaytestMcpServerWithControl);
}

/**
The committed build the fixture sandbox resolves for every batch.
*/
const FIXTURE_BUILD = {
    buildSha: "a".repeat(40),
    gameBuild: "fixture-build-1",
    configHash: "b".repeat(64)
} as const;

function createApproval(overrides: Partial<WorkspacePlaytestApproval> = {}): WorkspacePlaytestApproval {
    return {
        schema: "autodev-workspace-playtest-approval-v2",
        revision: 1,
        approvalId: "approval-fixture-1",
        workspaceId: WORKSPACE_ID,
        approvedBy: "operator@example.com",
        approvedAt: "2026-10-10T00:00:00.000Z",
        checkoutRoot: "/tmp/fixture-checkout",
        adapterImageDigest: "sha256:" + "c".repeat(64),
        workingDirectory: "server",
        adapterCommand: ["./server", "--playtest"],
        allowedScenarios: ["tutorial", "boss-fight"],
        allowedPolicies: ["random", "heuristic-v1"],
        limits: {
            cpuCores: 2,
            memoryBytes: 512 * 1024 * 1024,
            processCount: 16,
            wallTimeMs: 60_000,
            artifactBytes: 64 * 1024 * 1024,
            workerCount: 2,
            episodeCount: 10,
            maxStepsPerEpisode: 50,
            critiqueCount: 5
        },
        retentionDays: 30,
        issueReporting: "review",
        humanStudyAllowed: true,
        revokedAt: null,
        revocationReason: null,
        revokedBy: null,
        ...overrides
    };
}

function enabledWorkspaceCatalog(): () => WorkspaceCatalogRead {
    return () => ({
        status: "valid",
        workspaces: [
            {
                id: WORKSPACE_ID,
                baseBranch: "main",
                enabled: true,
                agentRoles: null
            }
        ]
    });
}

function parsedMcpError(result: any): Record<string, unknown> {
    assert.equal(result.isError, true);
    const payload = JSON.parse(result.content[0].text);
    assert.equal(typeof payload.error?.code, "string", JSON.stringify(result));
    assert.equal(typeof payload.error?.category, "string");
    assert.equal(typeof payload.error?.retryable, "boolean");
    return payload.error;
}

function assertIncurValidationError(result: any): Record<string, unknown> {
    assert.equal(result.isError, true);
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.code, "VALIDATION_ERROR", JSON.stringify(result));
    assert.ok(Array.isArray(payload.fieldErrors) && payload.fieldErrors.length > 0);
    return payload;
}

function fixturePreparedSandbox(approval: WorkspacePlaytestApproval): PreparedPlaytestSandbox {
    return {
        workspaceId: approval.workspaceId,
        sourceCheckoutRoot: approval.checkoutRoot,
        checkoutRoot: approval.checkoutRoot,
        build: FIXTURE_BUILD,
        imageDigest: approval.adapterImageDigest,
        workingDirectory: approval.workingDirectory,
        command: approval.adapterCommand,
        limits: approval.limits,
        configuration: {
            schemaVersion: 1,
            adapter: { transport: "stdio-jsonl", command: approval.adapterCommand },
            modes: ["headless"],
            scenarios: approval.allowedScenarios,
            scenarioFamilies: {
                tutorial: "tutorial-family",
                "boss-fight": "boss-family"
            },
            policies: approval.allowedPolicies,
            budget: {
                episodes: 10,
                maxStepsPerEpisode: 50,
                workers: 2,
                wallTimeMinutes: 60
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
        },
        observationContract: {
            schemaVersion: 1,
            schemaHash: "d".repeat(64),
            mode: "headless",
            cohort: "standard",
            visibilityMode: "structured",
            fields: [],
            uiEquivalence: "verified",
            conformanceFixtureHash: null
        },
        benchmark: null,
        benchmarkHash: null,
        rubric: fixturePlaytestMetricRegistry(approval.workspaceId),
        rubricHash: "e".repeat(64)
    };
}

function makeCoverageManifest(input: Parameters<typeof buildPlaytestCoverageManifestDraft>[0]): PlaytestCoverageManifest {
    const draft = buildPlaytestCoverageManifestDraft(input);
    return {
        ...draft,
        contentHash: createHash("sha256").update(playtestCoverageManifestHashInput(draft)).digest("hex")
    };
}

function capabilitiesForRun(options: PlaytestEpisodeRunOptions): PlaytestCapabilityAdvertisement {
    return {
        protocolVersion: 1,
        schemaHashAlgorithm: "sha256-canonical-json-v1",
        engineBuild: options.build.gameBuild,
        modes: [options.observationContract.mode],
        scenarioIds: options.approval.allowedScenarios,
        observationSchema: { type: "object" },
        actionSchema: { type: "object" },
        eventSchema: { type: "object" },
        observationSchemaHash: options.observationContract.schemaHash,
        actionSchemaHash: "a".repeat(64),
        eventSchemaHash: "c".repeat(64),
        optionalOperations: [],
        quotas: {
            maxMessageBytes: 1_048_576,
            maxQueuedRequests: 32,
            ordinaryCallTimeoutMs: 10_000,
            resetReplayTimeoutMs: 60_000
        },
        deterministic: {
            seededRuns: true,
            rngVersion: "fixture-rng-v1",
            traceReplayable: true
        }
    };
}

function episodeForRun(
    options: Pick<
        PlaytestEpisodeRunOptions,
        | "approval"
        | "build"
        | "repository"
        | "batchId"
        | "assignmentId"
        | "scenarioId"
        | "scenarioFamily"
        | "seed"
        | "policy"
        | "observationContract"
        | "runtimeVersion"
        | "environmentHash"
    >,
    status: "completed" | "cancelled" = "cancelled"
): AdapterEpisodeForTest {
    const timestamp = new Date().toISOString();
    return {
        schema: PLAYTESTS_EPISODE_SCHEMA,
        episodeId: "ep-cancel-fixture",
        revision: 1,
        batchId: options.batchId,
        assignmentId: options.assignmentId,
        branchLineage: null,
        executionProvenance: adapterExecutionProvenance(options.repository, options.build.buildSha),
        playerDebrief: {
            schema: "autodev-playtest-player-debrief-v1",
            status: "not-applicable",
            reason: "non-reflective-policy"
        },
        identity: {
            workspaceId: options.repository,
            repository: options.repository,
            buildSha: options.build.buildSha,
            gameBuild: options.build.gameBuild,
            scenarioId: options.scenarioId,
            configHash: options.build.configHash,
            seed: options.seed,
            rngInitialStateHash: null,
            rngAlgorithm: "fixture-rng",
            rngVersion: "1",
            policyId: options.policy.id,
            policyVersion: options.policy.version,
            modelId: null,
            modelRevision: null,
            observationSchemaHash: options.observationContract.schemaHash,
            actionSchemaHash: "a".repeat(64),
            eventSchemaHash: "c".repeat(64),
            protocolVersion: 1,
            runtimeVersion: options.runtimeVersion,
            environmentHash: options.environmentHash
        },
        scenarioFamily: options.scenarioFamily,
        policyCohort: options.policy.cohort,
        strategy: options.policy.strategy,
        status,
        termination: {
            reason: status === "completed" ? "game-terminal" : "cancelled",
            step: null
        },
        outcome: status === "completed" ? "win" : "unknown",
        outcomeMetrics: {},
        completionCounts: {
            assigned: 1,
            started: 1,
            completed: status === "completed" ? 1 : 0,
            crashed: 0,
            infrastructureFailed: 0,
            cancelled: status === "cancelled" ? 1 : 0,
            budgetTruncated: 0,
            reviewed: 0,
            eligible: status === "completed" ? 1 : 0
        },
        replayStatus: "trace-replayable",
        trace: null,
        frames: [],
        stepCount: 0,
        metrics: [],
        findingIds: [],
        assignedAt: timestamp,
        startedAt: timestamp,
        completedAt: timestamp,
        simulationWallMs: 1,
        logicalTicks: 0,
        policyInferenceMs: 0,
        nativeDurationMs: null,
        completeness: status === "completed" ? "complete" : "partial",
        missingReasons: status === "cancelled" ? ["cancelled"] : []
    };
}

function fixtureSandbox(runId: string) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const onExit = () => {};
    return {
        runId,
        containerName: "test-container-" + runId,
        stdin,
        stdout,
        stderr,
        onExit,
        streams: { stdin, stdout, stderr, onExit },
        cancel: async () => {},
        result: Promise.resolve({
            runId,
            containerName: "test-container-" + runId,
            exitCode: 0,
            signal: null,
            timedOut: false,
            cancelled: false,
            durationMs: 1,
            stdoutTail: [],
            stderrTail: [],
            stagingDirectory: null,
            artifacts: []
        }),
        cleanup: async () => {}
    };
}

async function waitForActiveRun(server: any): Promise<{ batchId: string }> {
    let active: { batchId: string } | undefined;
    for (let attempt = 0; active === undefined && attempt < 100; attempt += 1) {
        const result = await server._registeredTools["playtest.activeRuns"].handler({});
        const payload = JSON.parse(result.content[0].text);
        assert.ok(Array.isArray(payload.runs), result.content[0].text);
        active = payload.runs[0];
        if (active === undefined) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(active?.batchId);
    return active;
}

async function triggerCancellation(
    trigger: "cancel" | "revoke" | "disable",
    server: any,
    approvalRepository: WorkspacePlaytestApprovalRepository,
    disableWorkspace: () => void,
    batchId: string
): Promise<void> {
    if (trigger === "cancel") {
        const result = await server._registeredTools["playtest.cancel"].handler({
            batchId
        });
        assert.equal(JSON.parse(result.content[0].text).cancellationRequested, true);
    } else if (trigger === "revoke") {
        approvalRepository.revoke(WORKSPACE_ID, "approval-fixture-1", 1, "2026-10-10T02:00:00.000Z", "operator@example.com", "approval withdrawn");
    } else {
        disableWorkspace();
    }
}

test("playtest stdio requires explicit trusted session context", async () => {
    assert.throws(() => playtestStdioConfig({}), /session context/);
    assert.throws(
        () =>
            playtestStdioConfig({
                AUTODEV_PLAYTEST_WORKSPACE_ID: WORKSPACE_ID,
                AUTODEV_PLAYTEST_ROLE: "playtester",
                AUTODEV_PLAYTEST_ACTOR_ID: "actor-1",
                AUTODEV_PLAYTEST_TASK_ID: "task-1"
            }),
        /session context/
    );
    const validEnvironment = {
        AUTODEV_PLAYTEST_WORKSPACE_ID: WORKSPACE_ID,
        AUTODEV_PLAYTEST_ROLE: "playtester",
        AUTODEV_PLAYTEST_ACTOR_ID: "actor-1",
        AUTODEV_PLAYTEST_TASK_ID: "task-1",
        AUTODEV_PLAYTEST_RUN_ID: "run-1"
    };
    const analystEnvironment = {
        ...validEnvironment,
        AUTODEV_PLAYTEST_ROLE: "playtest-analyst",
        AUTODEV_PLAYTEST_ANALYSIS_ID: "analysis-1",
        AUTODEV_PLAYTEST_ANALYSIS_KIND: "confirmatory",
        AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS: JSON.stringify(["episode-1"]),
        AUTODEV_PLAYTEST_ANALYSIS_METRIC_AGGREGATION: JSON.stringify(analystMetricAggregation(["episode-1"]))
    };
    assert.throws(
        () =>
            playtestStdioConfig({
                ...analystEnvironment,
                AUTODEV_PLAYTEST_ANALYSIS_ID: undefined
            }),
        /session context/
    );
    const analystConfig = playtestStdioConfig(analystEnvironment);
    assert.deepEqual(analystConfig.selectedEpisodeIds, ["episode-1"]);
    assert.equal(analystConfig.analysisId, "analysis-1");
    assert.equal(analystConfig.analysisKind, "confirmatory");
    assert.deepEqual(analystConfig.metricAggregation, analystMetricAggregation(["episode-1"]));
    const analystSession = await Promise.resolve(playtestMcpSessionProvider(analystConfig).current());
    assert.deepEqual(analystSession.selectedEpisodeIds, ["episode-1"]);
    assert.equal(analystSession.analysisId, "analysis-1");
    assert.equal(analystSession.analysisKind, "confirmatory");
    assert.deepEqual(analystSession.metricAggregation, analystMetricAggregation(["episode-1"]));
    assert.throws(
        () =>
            playtestStdioConfig({
                ...analystEnvironment,
                AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS: undefined
            }),
        /analyst session selection/
    );
    assert.throws(
        () =>
            playtestStdioConfig({
                ...analystEnvironment,
                AUTODEV_PLAYTEST_ANALYSIS_METRIC_AGGREGATION: undefined
            }),
        /analyst session selection/
    );
    const discoveryConfig = playtestStdioConfig({
        ...analystEnvironment,
        AUTODEV_PLAYTEST_ANALYSIS_KIND: "discovery",
        AUTODEV_PLAYTEST_ANALYSIS_METRIC_AGGREGATION: undefined
    });
    assert.equal(discoveryConfig.analysisKind, "discovery");
    assert.equal(discoveryConfig.metricAggregation, undefined);
    const discoverySession = await Promise.resolve(playtestMcpSessionProvider(discoveryConfig).current());
    assert.equal(discoverySession.analysisKind, "discovery");
    assert.equal(discoverySession.metricAggregation, undefined);
    for (const selectedEpisodeIds of [
        "not-json",
        JSON.stringify([]),
        JSON.stringify(["episode-1", "episode-1"]),
        JSON.stringify(["episode with spaces"]),
        JSON.stringify(Array.from({ length: 41 }, (_, index) => `episode-${String(index)}`))
    ]) {
        assert.throws(
            () =>
                playtestStdioConfig({
                    ...analystEnvironment,
                    AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS: selectedEpisodeIds
                }),
            /analyst session selection/
        );
    }
    const maximumSelection = Array.from({ length: 40 }, (_, index) => {
        const prefix = `episode-${String(index)}-`;
        return `${prefix}${"x".repeat(256 - prefix.length)}`;
    });
    const serializedMaximumSelection = JSON.stringify(maximumSelection);
    const metricAggregation = analystMetricAggregation(maximumSelection);
    const serializedMetricAggregation = JSON.stringify(metricAggregation);
    assert.deepEqual(
        playtestStdioConfig({
            ...analystEnvironment,
            AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS: serializedMaximumSelection,
            AUTODEV_PLAYTEST_ANALYSIS_METRIC_AGGREGATION: serializedMetricAggregation
        }).selectedEpisodeIds,
        maximumSelection
    );
    assert.throws(
        () =>
            assertPlaytestStdioSessionBinding(
                { ...analystConfig, selectedEpisodeIds: ["episode-1", "episode-1"] },
                {
                    status: "valid",
                    workspaces: [
                        {
                            id: WORKSPACE_ID,
                            baseBranch: "main",
                            enabled: true,
                            agentRoles: null
                        }
                    ]
                },
                new Set(["playtest-analyst"])
            ),
        /analyst session selection/
    );
    const config = playtestStdioConfig(validEnvironment);
    assert.deepEqual(config, {
        workspaceId: WORKSPACE_ID,
        role: "playtester",
        actor: "actor-1",
        taskId: "task-1",
        runId: "run-1",
        repositoryRoot: null
    });
    assert.deepEqual(playtestMcpSessionProvider(config).current(), {
        workspaceId: WORKSPACE_ID,
        role: "playtester",
        actor: "actor-1",
        taskId: "task-1",
        runId: "run-1",
        repositoryRoot: null
    });
    assert.throws(
        () =>
            playtestStdioConfig({
                ...validEnvironment,
                AUTODEV_PLAYTEST_WORKSPACE_ID: "owner"
            }),
        /session context/
    );
    assert.throws(
        () =>
            playtestStdioConfig({
                ...validEnvironment,
                AUTODEV_PLAYTEST_ACTOR_ID: "bad actor"
            }),
        /session context/
    );
    assert.throws(
        () =>
            playtestStdioConfig({
                ...validEnvironment,
                AUTODEV_PLAYTEST_ROLE: "not a role"
            }),
        /session context/
    );
    const canonical = {
        status: "valid" as const,
        workspaces: [{ id: WORKSPACE_ID, baseBranch: "main", enabled: true, agentRoles: null }]
    };
    assert.throws(
        () => assertPlaytestStdioSessionBinding({ ...config, role: "unknown-role" }, canonical, new Set(["playtester"])),
        /role is invalid/
    );
    assert.throws(() => assertPlaytestStdioSessionBinding(config, { status: "valid", workspaces: [] }, new Set(["playtester"])), /canonical catalog/);
    assert.throws(
        () =>
            assertPlaytestStdioSessionBinding(
                config,
                {
                    status: "valid",
                    workspaces: [
                        {
                            id: WORKSPACE_ID,
                            baseBranch: "main",
                            enabled: true,
                            agentRoles: ["playtest-analyst"]
                        }
                    ]
                },
                new Set(["playtester", "playtest-analyst"])
            ),
        /role is invalid/
    );
    assert.doesNotThrow(() => assertPlaytestStdioSessionBinding(config, canonical, new Set(["playtester"])));
    assert.doesNotThrow(() =>
        assertPlaytestStdioSessionBinding(
            config,
            {
                status: "valid",
                workspaces: [
                    {
                        id: WORKSPACE_ID,
                        baseBranch: "main",
                        enabled: false,
                        agentRoles: null
                    }
                ]
            },
            new Set(["playtester"])
        )
    );
    for (const role of ["root", "operator"]) {
        assert.doesNotThrow(() =>
            assertPlaytestStdioSessionBinding(
                { ...config, role },
                {
                    status: "valid",
                    workspaces: [
                        {
                            id: WORKSPACE_ID,
                            baseBranch: "main",
                            enabled: true,
                            agentRoles: ["playtest-analyst"]
                        }
                    ]
                },
                new Set(["playtester"])
            )
        );
    }
});

test("Playtest MCP loads its canonical workspace catalog from AutoDev, not the game checkout", () => {
    assert.equal(
        playtestWorkspaceCatalogRoot(
            {
                AUTODEV_REPO_ROOT: "/opt/AutoDev",
                AUTODEV_PLAYTEST_REPOSITORY_ROOT: "/Users/test/RacingGame"
            },
            "/opt/AutoDev/runtime/src/playtesting"
        ),
        "/opt/AutoDev"
    );
});

test("playtest MCP server: capabilities reports active or absent workspace approval without leaking host checkout paths", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-test-");
    const artifactsDirectory = path.join(temporaryRoot, "artifacts");
    const approvalsDirectory = path.join(temporaryRoot, "approvals");
    mkdirSync(artifactsDirectory, { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: artifactsDirectory
    });
    const approvalRepository = new WorkspacePlaytestApprovalRepository(approvalsDirectory);

    try {
        let isWorkspaceEnabled = true;
        const currentSession: PlaytestMcpSession = {
            workspaceId: WORKSPACE_ID,
            role: "playtester",
            actor: "runner-1"
        };
        const prepareSandboxWithinTargetBudget = (approval: WorkspacePlaytestApproval): PreparedPlaytestSandbox => {
            const prepared = fixturePreparedSandbox(approval);
            return {
                ...prepared,
                configuration: {
                    ...prepared.configuration,
                    budget: { ...prepared.configuration.budget, episodes: 4 }
                }
            };
        };

        const server = createTestPlaytestMcpServer({
            sessionProvider: { current: () => currentSession },
            artifactStoreForWorkspace: () => artifacts,
            approvalRepository: approvalRepository,
            prepareSandboxHandler: prepareSandboxWithinTargetBudget,
            readWorkspaceCatalog: () => ({
                status: "valid",
                workspaces: [
                    {
                        id: WORKSPACE_ID,
                        baseBranch: "main",
                        enabled: isWorkspaceEnabled,
                        agentRoles: null
                    }
                ]
            })
        });

        // 1. Initially unapproved
        const unapprovedResult = await (server as any)._registeredTools["playtest.capabilities"].handler({});
        const unapproved = JSON.parse(unapprovedResult.content[0].text);
        assert.equal(unapproved.approved, false);
        assert.equal(unapproved.workspaceId, WORKSPACE_ID);

        // 2. Save active approval
        const approval = createApproval();
        approvalRepository.approve(approval, null);

        const approvedResult = await (server as any)._registeredTools["playtest.capabilities"].handler({});
        assert.equal("isError" in approvedResult, false);
        const approvedText = approvedResult.content[0].text as string;
        const approved = JSON.parse(approvedText);
        assert.equal(approved.approved, true);
        assert.equal(approved.maxBatchAssignments, 4);
        assert.equal(approved.buildSha, "a".repeat(40));
        assert.deepEqual(approved.allowedScenarios, ["tutorial", "boss-fight"]);
        assert.deepEqual(approved.approvedPolicies, ["random", "heuristic-v1"]);
        // `first-legal` joins the runnable set: it is AutoDev-owned, consults no
        // RNG, and so needs no game code. `heuristic-v1` stays unsupported, which
        // is what this fixture exists to prove.
        assert.deepEqual(approved.supportedPolicies, ["random", "first-legal"]);
        // Runnable is supported *and* approved. This approval permits `random` and
        // `heuristic-v1`, so `first-legal` is supported but not runnable here —
        // the distinction the fixture exists to prove.
        assert.deepEqual(approved.runnablePolicies, ["random"]);
        assert.deepEqual(approved.unsupportedApprovedPolicies, ["heuristic-v1"]);
        assert.equal(approved.limits.maxStepsPerEpisode, 50);
        // Adversarial: the host filesystem checkout path must never be returned.
        assert.equal("checkoutRoot" in approved, false);
        assert.equal(approvedText.includes(approval.checkoutRoot), false);

        // 3. Revoked approval
        approvalRepository.revoke(WORKSPACE_ID, "approval-fixture-1", 1, "2026-10-10T01:00:00.000Z", "operator@example.com", "build defect");
        isWorkspaceEnabled = false;

        const revokedResult = await (server as any)._registeredTools["playtest.capabilities"].handler({});
        const revoked = JSON.parse(revokedResult.content[0].text);
        assert.equal(revoked.approved, false);
        assert.equal(revoked.revokedAt, "2026-10-10T01:00:00.000Z");
        assert.equal(revoked.workspaceEnabled, false);
        assert.equal(revoked.maxBatchAssignments, 0);
        assert.deepEqual(revoked.runnablePolicies, []);
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("playtest MCP server: cross-workspace access is denied for non-root caller", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-test-");
    mkdirSync(path.join(temporaryRoot, "artifacts"), { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: path.join(temporaryRoot, "artifacts")
    });
    const approvalRepository = new WorkspacePlaytestApprovalRepository(path.join(temporaryRoot, "approvals"));

    try {
        const session: PlaytestMcpSession = {
            workspaceId: WORKSPACE_ID,
            role: "playtester",
            actor: "runner-1"
        };

        const server = createTestPlaytestMcpServer({
            sessionProvider: { current: () => session },
            artifactStoreForWorkspace: () => artifacts,
            approvalRepository: approvalRepository
        });

        const result = await (server as any)._registeredTools["playtest.capabilities"].handler({ workspaceId: "other/repo" });

        assert.equal(parsedMcpError(result).code, "playtest_forbidden");
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("playtest MCP server: playtest.run rejects an unenabled canonical workspace even with an active approval", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-test-");
    mkdirSync(path.join(temporaryRoot, "artifacts"), { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: path.join(temporaryRoot, "artifacts")
    });
    const approvalRepository = new WorkspacePlaytestApprovalRepository(path.join(temporaryRoot, "approvals"));
    approvalRepository.approve(createApproval(), null);

    try {
        const server = createTestPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE_ID,
                    role: "playtester",
                    actor: "runner-1"
                })
            },
            artifactStoreForWorkspace: () => artifacts,
            approvalRepository: approvalRepository,
            readWorkspaceCatalog: () => ({ status: "valid", workspaces: [] })
        });

        const result = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: singleAssignmentRequest("tutorial", "random", "seed-1")
        });
        assert.equal(parsedMcpError(result).code, "playtest_forbidden");
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("playtest MCP server: playtest.run enforces role permissions, approval boundaries, explicit seed and real adapter observation contract", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-test-");
    mkdirSync(path.join(temporaryRoot, "artifacts"), { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: path.join(temporaryRoot, "artifacts")
    });
    const approvalRepository = new WorkspacePlaytestApprovalRepository(path.join(temporaryRoot, "approvals"));

    try {
        let currentRole = "playtest-analyst";
        let selectedEpisodeIds: readonly string[] = [];
        let isMismatchNegotiatedSchemaHash = false;
        let isMalformedTraceEventStep = false;
        let isMalformedFrameStep = false;
        let isUnverifiedObservationStep = false;
        const insertedEpisodes: PlaytestEpisode[] = [];
        const insertedBatches: any[] = [];
        let capturedObservationContract: unknown = null;
        let capturedScenarioFamily: string | null = null;
        let capturedSeed: string | null = null;
        let capturedMeasurementVersion: string | null = null;
        let capturedEnvironmentHash: string | null = null;
        let capturedRuntimeVersion: string | null = null;
        const analystDispatch: {
            input?: Parameters<NonNullable<PlaytestMcpOptions["launchAnalystProcess"]>>[0];
            finish?: (result: PlaytestAnalystProcessResult) => void;
        } = {};
        const latestReviews = new Map<string, PlaytestSessionReview>();
        const launchIntentRepository = inMemoryPlaytestLaunchIntentRepository();

        const mockRepository: PlaytestingRepositoryOps = {
            getBatch: async (_workspaceId, batchId) => insertedBatches.findLast((batch) => batch.batchId === batchId) ?? null,
            listBatches: async () => {
                const latest = new Map<string, any>();
                for (const batch of insertedBatches) {
                    const current = latest.get(batch.batchId);
                    if (!current || current.revision < batch.revision) {
                        latest.set(batch.batchId, batch);
                    }
                }
                const rows = latest.values().toArray();
                return { rows, total: rows.length, nextCursor: null };
            },
            listEpisodes: async () => ({
                rows: insertedEpisodes,
                total: insertedEpisodes.length,
                nextCursor: null
            }),
            listFindings: async () => ({ rows: [], total: 0, nextCursor: null }),
            listComparisons: async () => ({ rows: [], total: 0, nextCursor: null }),
            listBenchmarks: async () => ({ rows: [], total: 0, nextCursor: null }),
            listExperiments: async () => ({ rows: [], total: 0, nextCursor: null }),
            listHumanStudies: async () => ({ rows: [], total: 0, nextCursor: null }),
            getEpisode: async (_ws, epId) => insertedEpisodes.find((episode) => episode.episodeId === epId) ?? null,
            getLatestReviewForEpisode: async (_workspaceId, episodeId) => latestReviews.get(episodeId) ?? null,
            getLatestDiscoveryReviewForEpisode: async () => null,
            insertDiscoveryReview: async () => {},
            getFinding: async () => null,
            getLatestFindingByFingerprint: async () => null,
            getLatestReview: async () => null,
            getLatestComparison: async () => null,
            insertComparison: async () => {},
            insertBatch: async (batch) => {
                insertedBatches.push(batch);
            },
            insertEpisode: async (episode) => {
                insertedEpisodes.push(episode);
            },
            insertCrossSessionSynthesis: async () => {},
            getCrossSessionSynthesisForAnalysis: async () => null,
            listCrossSessionSyntheses: async () => ({
                rows: [],
                total: 0,
                nextCursor: null
            }),
            insertReview: async () => {},
            insertFinding: async () => {}
        };

        const server = createTestPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE_ID,
                    role: currentRole,
                    actor: "actor-1",
                    selectedEpisodeIds
                })
            },
            artifactStoreForWorkspace: () => artifacts,
            approvalRepository: approvalRepository,
            playtestRepository: mockRepository,
            launchIntentRepository,
            readWorkspaceCatalog: enabledWorkspaceCatalog(),
            launchAnalystProcess: (input) => {
                analystDispatch.input = input;
                return {
                    completion: new Promise((resolve) => {
                        analystDispatch.finish = resolve;
                    }),
                    terminate() {
                        analystDispatch.finish?.({
                            exitCode: null,
                            signal: "SIGTERM",
                            timedOut: false,
                            launchFailed: false,
                            diagnostic: null
                        });
                    }
                } satisfies PlaytestAnalystProcess;
            },
            prepareSandboxHandler: (approval) => {
                const prepared = fixturePreparedSandbox(approval);
                return {
                    ...prepared,
                    observationContract: {
                        ...prepared.observationContract,
                        uiEquivalence: isUnverifiedObservationStep ? "unverified" : prepared.observationContract.uiEquivalence
                    },
                    configuration: {
                        ...prepared.configuration,
                        analysis: {
                            ...prepared.configuration.analysis,
                            reviewSelection: {
                                surveillanceSessions: 1,
                                discoverySessions: 0,
                                discoverySignal: null
                            }
                        }
                    }
                };
            },
            runEpisodeHandler: async (options) => {
                capturedObservationContract = options.observationContract;
                capturedScenarioFamily = options.scenarioFamily;
                capturedSeed = options.seed;
                capturedMeasurementVersion = options.measurementVersion;
                capturedEnvironmentHash = options.environmentHash;
                capturedRuntimeVersion = options.runtimeVersion;
                const traceReference = artifacts.writeWindow({
                    entries: Array.from({ length: 15 }, (_, step) => ({
                        step,
                        phaseId: "tutorial",
                        revisionBefore: step,
                        revisionAfter: step + 1,
                        observationVisibility: isUnverifiedObservationStep && step === 7 ? "unverified" : "structured",
                        visibleObservation: { step },
                        legalActionIds: ["advance", "wait"],
                        selectedActionId: "advance",
                        preActionPrediction: null,
                        authoritativeOutcome: null,
                        events:
                            step === 7
                                ? [
                                      {
                                          eventId: "packet-event-7",
                                          type: "tutorial-step",
                                          phaseId: "tutorial",
                                          step: isMalformedTraceEventStep && step === 7 ? step - 1 : step,
                                          revision: step + 1
                                      }
                                  ]
                                : [],
                        frameRefs: []
                    }))
                }).reference;
                return {
                    capabilities: capabilitiesForRun(options),
                    episode: {
                        schema: PLAYTESTS_EPISODE_SCHEMA,
                        episodeId: options.seed === "seed-exact-1" ? "ep-run-1" : `ep-run-${options.seed}`,
                        revision: 1,
                        batchId: options.batchId,
                        assignmentId: options.assignmentId,
                        branchLineage: null,
                        executionProvenance: adapterExecutionProvenance(options.repository, options.build.buildSha),
                        playerDebrief: {
                            schema: "autodev-playtest-player-debrief-v1",
                            status: "not-applicable",
                            reason: "non-reflective-policy"
                        },
                        identity: {
                            workspaceId: options.repository,
                            repository: options.repository,
                            buildSha: options.build.buildSha,
                            gameBuild: options.build.gameBuild,
                            scenarioId: options.scenarioId,
                            configHash: options.build.configHash,
                            seed: options.seed,
                            rngInitialStateHash: null,
                            rngAlgorithm: null,
                            rngVersion: null,
                            policyId: options.policy.id,
                            policyVersion: options.policy.version,
                            modelId: null,
                            modelRevision: null,
                            observationSchemaHash: options.observationContract.schemaHash,
                            actionSchemaHash: isMismatchNegotiatedSchemaHash ? "f".repeat(64) : "a".repeat(64),
                            eventSchemaHash: "c".repeat(64),
                            protocolVersion: 1,
                            runtimeVersion: options.runtimeVersion,
                            environmentHash: options.environmentHash
                        },
                        scenarioFamily: options.scenarioFamily,
                        policyCohort: options.policy.cohort,
                        strategy: options.policy.strategy,
                        status: "completed",
                        termination: { reason: "game-terminal", step: 8 },
                        outcome: "win",
                        outcomeMetrics: {},
                        completionCounts: {
                            assigned: 1,
                            started: 1,
                            completed: 1,
                            crashed: 0,
                            infrastructureFailed: 0,
                            cancelled: 0,
                            budgetTruncated: 0,
                            reviewed: 0,
                            eligible: 1
                        },
                        replayStatus: "trace-replayable",
                        trace: {
                            kind: "replay-segment",
                            id: traceReference.artifactId
                        },
                        frames: [
                            {
                                kind: "frame",
                                id: isMalformedFrameStep ? "out-of-range-frame" : "missing-frame-7",
                                frameIndex: 0,
                                step: isMalformedFrameStep ? 15 : 7
                            }
                        ],
                        stepCount: 15,
                        metrics: [],
                        findingIds: [],
                        assignedAt: new Date().toISOString(),
                        startedAt: new Date().toISOString(),
                        completedAt: new Date().toISOString(),
                        simulationWallMs: 1200,
                        logicalTicks: 50,
                        policyInferenceMs: 100,
                        nativeDurationMs: null,
                        completeness: "complete",
                        missingReasons: []
                    },
                    steps: [],
                    traceReference,
                    sandboxResult: null,
                    failure: null,
                    loopDetectedAtStep: null
                };
            },
            launchSandboxHandler: async (prepared) => {
                assert.equal(prepared.workspaceId, WORKSPACE_ID);
                assert.equal(prepared.build.buildSha, FIXTURE_BUILD.buildSha);
                const stdin = new PassThrough();
                const stdout = new PassThrough();
                const stderr = new PassThrough();
                const onExit = () => {};
                return {
                    runId: "run-fixture-1",
                    containerName: "test-container",
                    stdin,
                    stdout,
                    stderr,
                    onExit,
                    streams: { stdin, stdout, stderr, onExit },
                    cancel: async () => {},
                    result: Promise.resolve({
                        runId: "run-fixture-1",
                        containerName: "test-container",
                        exitCode: 0,
                        signal: null,
                        timedOut: false,
                        cancelled: false,
                        durationMs: 100,
                        stdoutTail: [],
                        stderrTail: [],
                        stagingDirectory: null,
                        artifacts: []
                    }),
                    cleanup: async () => {}
                };
            }
        });

        // 1. playtest-analyst is blocked from running episodes
        const analystRun = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: singleAssignmentRequest("tutorial", "random", "seed-1")
        });
        assert.equal(parsedMcpError(analystRun).code, "playtest_forbidden");

        // Switch to playtester role
        currentRole = "playtester";

        // 2. Fails when unapproved
        const unapprovedRun = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: singleAssignmentRequest("tutorial", "random", "seed-1")
        });
        assert.equal(parsedMcpError(unapprovedRun).code, "playtest_approval_required");

        // Save active approval
        const boundedApproval = createApproval({ checkoutRoot: temporaryRoot });
        approvalRepository.approve(
            {
                ...boundedApproval,
                limits: { ...boundedApproval.limits, episodeCount: 6 }
            },
            null
        );

        // 3. Fails when scenario is unapproved
        const badScenarioRun = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: singleAssignmentRequest("unapproved-scenario", "random", "seed-1")
        });
        assert.equal(parsedMcpError(badScenarioRun).code, "playtest_invalid_request");

        // 4. Adversarial: approved-but-unsupported policy is rejected, not
        // fabricated through a generic hash-based heuristic.
        const unsupportedPolicyRun = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: singleAssignmentRequest("tutorial", "heuristic-v1", "seed-1")
        });
        assert.equal(parsedMcpError(unsupportedPolicyRun).code, "playtest_invalid_request");

        const overBudgetRun = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: singleAssignmentRequest("tutorial", "random", "seed-1", 51)
        });
        assert.equal(parsedMcpError(overBudgetRun).code, "playtest_invalid_request");

        // 5. Successful run with an explicit seed, real scenario family and
        // real adapter observation contract (never a fabricated empty one).
        const callerChosenBatch = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: {
                ...singleAssignmentRequest("tutorial", "random", "seed-exact-1"),
                batchId: "model-chosen-batch"
            }
        });
        assertIncurValidationError(callerChosenBatch);

        const successfulLaunchRequest = batchLaunch({
            requestId: "run-retry-acceptance-1",
            assignments: [
                {
                    scenario: "tutorial",
                    policy: "random",
                    seed: "seed-exact-1",
                    maxSteps: 25
                },
                {
                    scenario: "tutorial",
                    policy: "random",
                    seed: "seed-exact-2",
                    maxSteps: 25
                }
            ]
        });
        const [successRun, concurrentRetry] = await Promise.all([
            (server as any)._registeredTools["playtest.run"].handler({
                launchRequest: successfulLaunchRequest
            }),
            (server as any)._registeredTools["playtest.run"].handler({
                launchRequest: successfulLaunchRequest
            })
        ]);
        assert.equal(successRun.isError, undefined);
        assert.equal(concurrentRetry.isError, undefined);
        const runResult = JSON.parse(successRun.content[0].text);
        const concurrentReceipt = JSON.parse(concurrentRetry.content[0].text);
        assert.equal(runResult.status, "running");
        assert.ok(runResult.batchId.startsWith("batch-"));
        assert.deepEqual(runResult.assignmentIds, ["a-0001", "a-0002"]);
        assert.deepEqual(
            runResult.sessions,
            runResult.assignmentIds.map((assignmentId: string) => ({
                assignmentId,
                episodeId: `${runResult.batchId}.${assignmentId}`
            }))
        );
        assert.equal(concurrentReceipt.batchId, runResult.batchId);
        assert.deepEqual(concurrentReceipt.assignmentIds, runResult.assignmentIds);
        assert.deepEqual(concurrentReceipt.sessions, runResult.sessions);
        const retriedRun = await (server as any)._registeredTools["playtest.run"].handler({ launchRequest: successfulLaunchRequest });
        assert.equal(retriedRun.isError, undefined, retriedRun.content[0].text);
        assert.equal(
            JSON.parse(retriedRun.content[0].text).batchId,
            runResult.batchId,
            "same requestId and payload replay the original receipt without another batch"
        );
        const conflictingRetry = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: {
                ...successfulLaunchRequest,
                operation: {
                    kind: "batch",
                    assignments: [{ scenario: "tutorial", policy: "random", seed: "changed-payload" }]
                }
            }
        });
        assert.equal(parsedMcpError(conflictingRetry).code, "playtest_request_id_conflict");
        const requestRecovery = await (server as any)._registeredTools["playtest.lookupRequest"].handler({
            requestId: successfulLaunchRequest.requestId
        });
        const recoveredReceipt = JSON.parse(requestRecovery.content[0].text);
        assert.equal(recoveredReceipt.state, "accepted");
        assert.equal(recoveredReceipt.batchId, runResult.batchId);
        assert.deepEqual(recoveredReceipt.assignmentIds, ["a-0001", "a-0002"]);
        assert.deepEqual(recoveredReceipt.sessions, runResult.sessions);
        const otherActorLookup = await server.playtestRunControl.lookupRunByRequest(
            {
                workspaceId: WORKSPACE_ID,
                role: "playtester",
                actor: "different-actor"
            },
            WORKSPACE_ID,
            successfulLaunchRequest.requestId
        );
        assert.equal(otherActorLookup.state, "not-found");
        const expiredIntent: PlaytestLaunchIntent = {
            workspaceId: WORKSPACE_ID,
            actorId: "actor-1",
            requestId: "expired-request-1",
            launchIntentHash: "f".repeat(64),
            batchId: "batch-expired-request",
            assignmentCount: 1,
            createdAt: "2020-01-01T00:00:00.000Z",
            expiresAt: "2020-02-01T00:00:00.000Z"
        };
        await launchIntentRepository.insertLaunchIntent(expiredIntent);
        const expiredLookup = await server.playtestRunControl.lookupRunByRequest(
            { workspaceId: WORKSPACE_ID, role: "playtester", actor: "actor-1" },
            WORKSPACE_ID,
            expiredIntent.requestId
        );
        assert.equal(expiredLookup.state, "expired");
        const completedRunResult = await (server as any)._registeredTools["playtest.wait"].handler({ batchId: runResult.batchId, waitMs: 5000 });
        const completedRun = JSON.parse(completedRunResult.content[0].text);
        assert.equal(completedRun.status, "completed");
        assert.equal(completedRun.result.assignmentCount, 2);
        assert.deepEqual(
            completedRun.result.outcomes.map((outcome: { episodeId: string }) => outcome.episodeId),
            ["ep-run-1", "ep-run-seed-exact-2"]
        );
        assert.deepEqual(
            completedRun.result.outcomes.map((outcome: PlaytestRunAssignmentOutcome) => outcome.gameOutcome),
            ["win", "win"],
            "the owner reports each game's classified outcome separately from execution status"
        );
        let duplicateLaunches = 0;
        const restartedServer = createTestPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE_ID,
                    role: "playtester",
                    actor: "actor-1"
                })
            },
            artifactStoreForWorkspace: () => artifacts,
            approvalRepository: approvalRepository,
            playtestRepository: mockRepository,
            launchIntentRepository,
            readWorkspaceCatalog: enabledWorkspaceCatalog(),
            prepareSandboxHandler: fixturePreparedSandbox,
            runEpisodeHandler: async () => {
                duplicateLaunches += 1;
                throw new Error("an accepted request must not launch again");
            }
        });
        const recoveredRetry = await restartedServer.playtestRunControl.startRun(
            {
                workspaceId: WORKSPACE_ID,
                role: "playtester",
                actor: "actor-1"
            },
            successfulLaunchRequest
        );
        assert.equal(recoveredRetry.batchId, runResult.batchId);
        assert.equal(recoveredRetry.status, "completed");
        assert.deepEqual(recoveredRetry.assignmentIds, ["a-0001", "a-0002"]);
        assert.equal(duplicateLaunches, 0);
        const unrecognizedViewer = {
            workspaceId: WORKSPACE_ID,
            role: "viewer",
            actor: "untrusted-viewer"
        } satisfies PlaytestMcpSession;
        await assert.rejects(
            server.playtestRunControl.waitForRun(unrecognizedViewer, WORKSPACE_ID, runResult.batchId, 0),
            (error: unknown) => error instanceof Error && error.name === "PlaytestMcpAuthorizationError"
        );
        await assert.rejects(
            async () => server.playtestRunControl!.listActiveRuns(unrecognizedViewer, WORKSPACE_ID),
            (error: unknown) => error instanceof Error && error.name === "PlaytestMcpAuthorizationError"
        );
        assert.equal(insertedBatches.length, 2);
        assert.equal(insertedBatches[0].batchId, runResult.batchId);
        assert.equal(insertedBatches[0].revision, 1);
        assert.equal(insertedBatches[0].status, "running");
        assert.equal(insertedBatches[1].revision, 2);
        assert.equal(insertedBatches[1].status, "completed");
        assert.equal(insertedBatches[1].reviewSelection.status, "selected");
        assert.equal(insertedBatches[1].reviewPackets.length, 1);
        assert.equal(insertedBatches[1].reviewPackets[0].status, "prepared");
        const reviewedEpisodeId = insertedBatches[1].reviewPackets[0].episodeId;
        assert.deepEqual(
            artifacts.listPendingArtifacts({
                mediaType: PLAYTESTS_EVIDENCE_PACKET_MEDIA_TYPE,
                limit: 100
            }).entries,
            []
        );
        currentRole = "playtest-analyst";
        selectedEpisodeIds = [reviewedEpisodeId];
        const preparedReview = await (server as any)._registeredTools["playtest.prepareReview"].handler({ episodeId: reviewedEpisodeId });
        assert.equal(preparedReview.isError, undefined);
        const preparedReviewPayload = JSON.parse(preparedReview.content[0].text);
        assert.equal(preparedReviewPayload.packet.packetId, insertedBatches[1].reviewPackets[0].packetId);
        assert.equal(preparedReviewPayload.packetArtifact.sha256, insertedBatches[1].reviewPackets[0].artifact.sha256);
        assert.deepEqual(preparedReviewPayload.packet.omittedArtifacts, [
            {
                kind: "frame",
                artifactId: "missing-frame-7",
                step: 7,
                reason: "missing"
            }
        ]);
        assert.equal(preparedReviewPayload.packet.crossSessionContext.status, "included");
        assert.equal(preparedReviewPayload.packet.crossSessionContext.sessions.length, 1);
        assert.notEqual(preparedReviewPayload.packet.crossSessionContext.sessions[0].episodeId, reviewedEpisodeId);
        const siblingEpisodeId = preparedReviewPayload.packet.crossSessionContext.sessions[0].episodeId;
        const siblingEpisode = insertedEpisodes.find((episode) => episode.episodeId === siblingEpisodeId);
        const siblingAssignment = insertedBatches[1].assignmentInventory.manifest.assignments.find(
            (assignment: PlaytestBatchAssignment) => assignment.assignmentId === siblingEpisode?.assignmentId
        );
        assert.ok(siblingEpisode);
        assert.ok(siblingAssignment);
        const expectedInventoryHash = createHash("sha256")
            .update(playtestCrossSessionInventoryHashInput([{ episode: siblingEpisode, assignment: siblingAssignment }]))
            .digest("hex");
        assert.equal(preparedReviewPayload.packet.crossSessionContext.inventoryHash, expectedInventoryHash);
        const expectedSelectionSeed = createHash("sha256")
            .update(
                canonicalPlaytestJson({
                    purpose: "playtest-cross-session-packet-sample-v1",
                    assignmentManifestHash: insertedBatches[1].assignmentInventory.manifest.contentHash,
                    targetAssignmentId: insertedBatches[1].reviewPackets[0].assignmentId,
                    targetEpisodeId: reviewedEpisodeId,
                    inventoryHash: expectedInventoryHash
                })
            )
            .digest("hex");
        assert.equal(preparedReviewPayload.packet.crossSessionContext.selectionSeed, expectedSelectionSeed);

        const operatorSession: PlaytestMcpSession = {
            workspaceId: WORKSPACE_ID,
            role: "operator",
            actor: "console-operator"
        };
        const analystOwner = server.playtestRunControl as PlaytestRunOwner;
        const dispatchSelection = [reviewedEpisodeId, ...Array.from({ length: 39 }, (_, index) => `unknown-episode-${index + 1}`)];
        const dispatched = await analystOwner.dispatchCrossSessionReview(operatorSession, WORKSPACE_ID, dispatchSelection);
        assert.ok(dispatched.run);
        assert.equal(dispatched.run.status, "running");
        assert.deepEqual(dispatched.run.requestedEpisodeIds, dispatchSelection);
        assert.equal(dispatched.receipts.length, 39);
        assert.deepEqual(analystDispatch.input?.episodeIds, [reviewedEpisodeId]);
        assert.equal(analystDispatch.input?.metricAggregation?.status, "insufficient-packets");
        assert.deepEqual(
            analystDispatch.input?.metricAggregation?.sourcePackets.map((source) => source.episodeId),
            [reviewedEpisodeId]
        );
        assert.throws(
            () => analystOwner.dispatchCrossSessionReview(operatorSession, WORKSPACE_ID, [...dispatchSelection, "overflow-episode"]),
            /Analyst dispatch requires 1-40 distinct sessions/u
        );
        assert.equal(dispatched.run.packets[0]?.packetId, preparedReviewPayload.packet.packetId);
        assert.equal(dispatched.run.budget[0]?.reserved, 1);
        assert.equal(dispatched.run.budget[0]?.remaining, 4);
        const initialAnalystStatus = await analystOwner.listAnalystReviewRuns(operatorSession, WORKSPACE_ID);
        assert.equal(initialAnalystStatus.runs[0]?.analysisId, dispatched.run.analysisId);
        assert.deepEqual(initialAnalystStatus.syntheses, []);
        latestReviews.set(reviewedEpisodeId, {
            episodeId: reviewedEpisodeId,
            reviewId: "review-console-dispatch-1",
            evidencePacket: {
                packetId: preparedReviewPayload.packet.packetId,
                artifact: preparedReviewPayload.packetArtifact
            },
            status: "hypothesis"
        } as PlaytestSessionReview);
        const finishAnalystProcess = analystDispatch.finish;
        assert.ok(finishAnalystProcess);
        finishAnalystProcess({
            exitCode: 0,
            signal: null,
            timedOut: false,
            launchFailed: false,
            diagnostic: null
        });
        let completedAnalysis = (await analystOwner.listAnalystReviewRuns(operatorSession, WORKSPACE_ID)).runs[0];
        for (let attempt = 0; attempt < 10 && completedAnalysis?.status === "running"; attempt += 1) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            completedAnalysis = (await analystOwner.listAnalystReviewRuns(operatorSession, WORKSPACE_ID)).runs[0];
        }
        assert.equal(completedAnalysis?.status, "completed");
        assert.deepEqual(completedAnalysis?.reviews, [
            {
                episodeId: reviewedEpisodeId,
                reviewId: "review-console-dispatch-1",
                status: "hypothesis"
            }
        ]);
        currentRole = "playtester";
        assert.equal(insertedBatches[1].measurementVersion, PLAYTESTS_MEASUREMENT_VERSION);
        assert.equal(insertedEpisodes[0]!.identity.environmentHash, capturedEnvironmentHash);
        assert.notEqual(capturedEnvironmentHash, FIXTURE_BUILD.configHash);
        assert.equal(capturedRuntimeVersion, expectedRuntimeVersion);
        assert.equal(capturedMeasurementVersion, PLAYTESTS_MEASUREMENT_VERSION);
        assert.equal(insertedEpisodes.length, 2);
        assert.ok(insertedEpisodes.some((episode) => episode.identity.seed === "seed-exact-1"));
        assert.ok(["seed-exact-1", "seed-exact-2"].includes(capturedSeed!));
        assert.equal(capturedScenarioFamily, "tutorial-family");
        assert.deepEqual(capturedObservationContract, {
            schemaVersion: 1,
            schemaHash: "d".repeat(64),
            mode: "headless",
            cohort: "standard",
            visibilityMode: "structured",
            fields: [],
            uiEquivalence: "verified",
            conformanceFixtureHash: null
        });

        // Runner output must bind exactly to the adapter's negotiated schema hashes,
        // not merely provide syntactically valid SHA-256 strings.
        isMismatchNegotiatedSchemaHash = true;
        const mismatchedRun = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: singleAssignmentRequest("tutorial", "random", "seed-mismatched-schema")
        });
        const mismatchedStarted = JSON.parse(mismatchedRun.content[0].text);
        const mismatchedFinished = await (server as any)._registeredTools["playtest.wait"].handler({
            batchId: mismatchedStarted.batchId,
            waitMs: 5000
        });
        const mismatchedStatus = JSON.parse(mismatchedFinished.content[0].text);
        assert.equal(mismatchedStatus.status, "failed");
        assert.equal(mismatchedStatus.error.code, "playtest_invalid_request");
        assert.equal(insertedEpisodes.length, 2);
        assert.equal(insertedBatches.length, 4);
        assert.equal(insertedBatches[3]!.revision, 2);
        assert.equal(insertedBatches[3]!.status, "failed");
        isMismatchNegotiatedSchemaHash = false;

        isMalformedTraceEventStep = true;
        const malformedTraceRun = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: singleAssignmentRequest("tutorial", "random", "seed-malformed-trace")
        });
        const malformedTraceStarted = JSON.parse(malformedTraceRun.content[0].text);
        const malformedTraceFinished = await (server as any)._registeredTools["playtest.wait"].handler({
            batchId: malformedTraceStarted.batchId,
            waitMs: 5000
        });
        assert.equal(JSON.parse(malformedTraceFinished.content[0].text).status, "completed");
        const malformedTraceBatch = insertedBatches[5];
        assert.equal(malformedTraceBatch.reviewPackets[0].status, "unavailable");
        assert.equal(malformedTraceBatch.reviewPackets[0].failureReason, "trace-malformed");
        currentRole = "playtest-analyst";
        selectedEpisodeIds = ["ep-run-seed-malformed-trace"];
        const unavailableReviewPacket = await (server as any)._registeredTools["playtest.prepareReview"].handler({
            episodeId: "ep-run-seed-malformed-trace"
        });
        assert.equal(parsedMcpError(unavailableReviewPacket).code, "playtest_unavailable");
        currentRole = "playtester";
        isMalformedTraceEventStep = false;

        isMalformedFrameStep = true;
        const malformedFrameRun = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: singleAssignmentRequest("tutorial", "random", "seed-malformed-frame")
        });
        const malformedFrameStarted = JSON.parse(malformedFrameRun.content[0].text);
        const malformedFrameFinished = await (server as any)._registeredTools["playtest.wait"].handler({
            batchId: malformedFrameStarted.batchId,
            waitMs: 5000
        });
        assert.equal(JSON.parse(malformedFrameFinished.content[0].text).status, "completed");
        const malformedFrameBatch = insertedBatches[7];
        assert.equal(malformedFrameBatch.reviewPackets[0].status, "unavailable");
        assert.equal(malformedFrameBatch.reviewPackets[0].failureReason, "trace-malformed");
        isMalformedFrameStep = false;

        // A complete episode whose trace records an unverified observation/UI
        // equivalence step must receive a typed, read-only "unavailable" packet
        // receipt instead of the generic validation-failure collapse, and no
        // analyst process may start for it.
        isUnverifiedObservationStep = true;
        const unverifiedObservationEpisodeId = "ep-run-seed-unverified-observation";
        const analystDispatchSnapshotBeforeUnverified = analystDispatch.input;
        const unverifiedObservationRun = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: singleAssignmentRequest("tutorial", "random", "seed-unverified-observation")
        });
        const unverifiedObservationStarted = JSON.parse(unverifiedObservationRun.content[0].text);
        const unverifiedObservationFinished = await (server as any)._registeredTools["playtest.wait"].handler({
            batchId: unverifiedObservationStarted.batchId,
            waitMs: 5000
        });
        assert.equal(JSON.parse(unverifiedObservationFinished.content[0].text).status, "completed");
        const unverifiedObservationBatchCandidates = insertedBatches.filter(
            (batch) => batch.reviewPackets[0]?.episodeId === unverifiedObservationEpisodeId
        );
        const unverifiedObservationBatch = unverifiedObservationBatchCandidates.at(-1);
        assert.ok(unverifiedObservationBatch);
        assert.equal(unverifiedObservationBatch.reviewPackets[0].status, "unavailable");
        assert.equal(unverifiedObservationBatch.reviewPackets[0].failureReason, "observation-equivalence-unverified");

        currentRole = "playtest-analyst";
        selectedEpisodeIds = [unverifiedObservationEpisodeId];
        const unverifiedObservationReviewPacket = await (server as any)._registeredTools["playtest.prepareReview"].handler({
            episodeId: unverifiedObservationEpisodeId
        });
        const unverifiedObservationError = parsedMcpError(unverifiedObservationReviewPacket);
        assert.equal(unverifiedObservationError.code, "playtest_unavailable");
        assert.equal(unverifiedObservationError.message, "The requested playtesting capability or storage is unavailable.");
        assert.doesNotMatch(unverifiedObservationError.message, /observation\/UI equivalence|withheld/iu);
        currentRole = "playtester";

        const unverifiedObservationDispatch = await analystOwner.dispatchCrossSessionReview(operatorSession, WORKSPACE_ID, [
            unverifiedObservationEpisodeId
        ]);
        assert.equal(unverifiedObservationDispatch.run, null);
        assert.equal(unverifiedObservationDispatch.receipts.length, 1);
        assert.equal(unverifiedObservationDispatch.receipts[0]?.episodeId, unverifiedObservationEpisodeId);
        assert.equal(unverifiedObservationDispatch.receipts[0]?.reason, "packet-unavailable");
        assert.match(String(unverifiedObservationDispatch.receipts[0]?.detail), /withheld/u);
        assert.match(String(unverifiedObservationDispatch.receipts[0]?.detail), /observation\/UI equivalence is unverified/u);
        // No analyst process was launched for the withheld episode.
        assert.equal(analystDispatch.input, analystDispatchSnapshotBeforeUnverified);
        isUnverifiedObservationStep = false;

        const exhaustedBudgetRun = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: singleAssignmentRequest("tutorial", "random", "seed-after-budget")
        });
        assert.equal(parsedMcpError(exhaustedBudgetRun).code, "playtest_invalid_request");
        assert.equal(insertedEpisodes.length, 5);
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("playtest MCP server: playtest.run surfaces a persistence failure instead of claiming success", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-test-");
    mkdirSync(path.join(temporaryRoot, "artifacts"), { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: path.join(temporaryRoot, "artifacts")
    });
    const approvalRepository = new WorkspacePlaytestApprovalRepository(path.join(temporaryRoot, "approvals"));
    approvalRepository.approve(createApproval(), null);

    try {
        const insertedBatches: PlaytestBatch[] = [];
        const insertedEpisodes: PlaytestEpisode[] = [];
        let isFailEpisodeInsert = true;
        let isFailTerminalBatchInsert = false;
        let isCommitTerminalThenThrow = false;
        const mockRepository: PlaytestingRepositoryOps = {
            getBatch: async (_workspaceId, batchId) => insertedBatches.findLast((batch) => batch.batchId === batchId) ?? null,
            listBatches: async () => {
                const latest = new Map<string, PlaytestBatch>();
                for (const batch of insertedBatches) {
                    const current = latest.get(batch.batchId);
                    if (!current || current.revision < batch.revision) {
                        latest.set(batch.batchId, batch);
                    }
                }
                const rows = latest.values().toArray();
                return { rows, total: rows.length, nextCursor: null };
            },
            listEpisodes: async () => {
                throw new PlaytestSourceUnavailableError("private-path-sentinel");
            },
            listFindings: async () => ({ rows: [], total: 0, nextCursor: null }),
            listComparisons: async () => ({ rows: [], total: 0, nextCursor: null }),
            listBenchmarks: async () => ({ rows: [], total: 0, nextCursor: null }),
            listExperiments: async () => ({ rows: [], total: 0, nextCursor: null }),
            listHumanStudies: async () => ({ rows: [], total: 0, nextCursor: null }),
            getEpisode: async () => null,
            getLatestReviewForEpisode: async () => null,
            getLatestDiscoveryReviewForEpisode: async () => null,
            insertDiscoveryReview: async () => {},
            getFinding: async () => null,
            getLatestFindingByFingerprint: async () => null,
            getLatestReview: async () => null,
            getLatestComparison: async () => null,
            insertComparison: async () => {},
            insertBatch: async (batch) => {
                if (isFailTerminalBatchInsert && batch.revision === 2) {
                    if (isCommitTerminalThenThrow) insertedBatches.push(batch);
                    throw new Error("ClickHouse batch revision is unreachable");
                }
                insertedBatches.push(batch);
            },
            insertEpisode: async (episode) => {
                if (isFailEpisodeInsert) throw new Error("ClickHouse is unreachable");
                insertedEpisodes.push(episode);
            },
            insertCrossSessionSynthesis: async () => {},
            getCrossSessionSynthesisForAnalysis: async () => null,
            listCrossSessionSyntheses: async () => ({
                rows: [],
                total: 0,
                nextCursor: null
            }),
            insertReview: async () => {},
            insertFinding: async () => {}
        };

        const server = createTestPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE_ID,
                    role: "playtester",
                    actor: "actor-1"
                })
            },
            artifactStoreForWorkspace: () => artifacts,
            approvalRepository: approvalRepository,
            playtestRepository: mockRepository,
            readWorkspaceCatalog: enabledWorkspaceCatalog(),
            prepareSandboxHandler: fixturePreparedSandbox,
            runEpisodeHandler: async (options) => ({
                capabilities: capabilitiesForRun(options),
                episode: {
                    schema: PLAYTESTS_EPISODE_SCHEMA,
                    episodeId: "ep-fail-1",
                    revision: 1,
                    batchId: options.batchId,
                    assignmentId: options.assignmentId,
                    branchLineage: null,
                    executionProvenance: adapterExecutionProvenance(options.repository, options.build.buildSha),
                    playerDebrief: {
                        schema: "autodev-playtest-player-debrief-v1",
                        status: "not-applicable",
                        reason: "non-reflective-policy"
                    },
                    identity: {
                        workspaceId: options.repository,
                        repository: options.repository,
                        buildSha: options.build.buildSha,
                        gameBuild: options.build.gameBuild,
                        scenarioId: options.scenarioId,
                        configHash: options.build.configHash,
                        seed: options.seed,
                        rngInitialStateHash: null,
                        rngAlgorithm: null,
                        rngVersion: null,
                        policyId: options.policy.id,
                        policyVersion: options.policy.version,
                        modelId: null,
                        modelRevision: null,
                        observationSchemaHash: options.observationContract.schemaHash,
                        actionSchemaHash: "a".repeat(64),
                        eventSchemaHash: "c".repeat(64),
                        protocolVersion: 1,
                        runtimeVersion: options.runtimeVersion,
                        environmentHash: options.environmentHash
                    },
                    scenarioFamily: options.scenarioFamily,
                    policyCohort: options.policy.cohort,
                    strategy: options.policy.strategy,
                    status: "completed",
                    termination: { reason: "game-terminal", step: null },
                    outcome: "win",
                    outcomeMetrics: {},
                    completionCounts: {
                        assigned: 1,
                        started: 1,
                        completed: 1,
                        crashed: 0,
                        infrastructureFailed: 0,
                        cancelled: 0,
                        budgetTruncated: 0,
                        reviewed: 0,
                        eligible: 1
                    },
                    replayStatus: "trace-replayable",
                    trace: null,
                    frames: [],
                    stepCount: 1,
                    metrics: [],
                    findingIds: [],
                    assignedAt: new Date().toISOString(),
                    startedAt: new Date().toISOString(),
                    completedAt: new Date().toISOString(),
                    simulationWallMs: 1,
                    logicalTicks: 1,
                    policyInferenceMs: 1,
                    nativeDurationMs: null,
                    completeness: "complete",
                    missingReasons: []
                },
                steps: [],
                traceReference: null,
                sandboxResult: null,
                failure: null,
                loopDetectedAtStep: null
            }),
            launchSandboxHandler: async () => {
                const stdin = new PassThrough();
                const stdout = new PassThrough();
                const stderr = new PassThrough();
                const onExit = () => {};
                return {
                    runId: "run-fixture-2",
                    containerName: "test-container-2",
                    stdin,
                    stdout,
                    stderr,
                    onExit,
                    streams: { stdin, stdout, stderr, onExit },
                    cancel: async () => {},
                    result: Promise.resolve({
                        runId: "run-fixture-2",
                        containerName: "test-container-2",
                        exitCode: 0,
                        signal: null,
                        timedOut: false,
                        cancelled: false,
                        durationMs: 1,
                        stdoutTail: [],
                        stderrTail: [],
                        stagingDirectory: null,
                        artifacts: []
                    }),
                    cleanup: async () => {}
                };
            }
        });

        const result = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: singleAssignmentRequest("tutorial", "random", "seed-1")
        });
        const started = JSON.parse(result.content[0].text);
        assert.equal(started.status, "running");
        const finished = await (server as any)._registeredTools["playtest.wait"].handler({ batchId: started.batchId, waitMs: 5000 });
        const finishedStatus = JSON.parse(finished.content[0].text);
        assert.equal(finishedStatus.status, "failed");
        assert.equal(finishedStatus.status, "failed");
        assert.equal(finishedStatus.result.counts.infrastructureFailed, 1);
        assert.equal(finishedStatus.error, null);
        assert.equal(finished.content[0].text.includes("ClickHouse is unreachable"), false);
        const sourceUnavailable = await (server as any)._registeredTools["playtest.listEpisodes"].handler({});
        const sourceError = parsedMcpError(sourceUnavailable);
        assert.equal(sourceError.code, "playtest_data_source_unavailable");
        assert.equal(sourceError.retryable, true);
        assert.equal(sourceUnavailable.content[0].text.includes("private-path-sentinel"), false);
        assert.deepEqual(
            insertedBatches.map(({ revision, status }) => ({ revision, status })),
            [
                { revision: 1, status: "running" },
                { revision: 2, status: "failed" }
            ]
        );

        // If episode persistence succeeds but the terminal batch revision fails,
        // do not write a contradictory failed batch over the durable episode.
        isFailEpisodeInsert = false;
        isFailTerminalBatchInsert = true;
        const secondStart = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: singleAssignmentRequest("tutorial", "random", "seed-2")
        });
        const secondStarted = JSON.parse(secondStart.content[0].text);
        const secondWait = await (server as any)._registeredTools["playtest.wait"].handler({ batchId: secondStarted.batchId, waitMs: 5000 });
        const secondStatus = JSON.parse(secondWait.content[0].text);
        assert.equal(secondStatus.status, "failed");
        assert.equal(secondStatus.error.code, "playtest_internal_error");
        assert.equal(secondStatus.result.counts.completed, 1);
        assert.equal(secondStatus.result.outcomes[0]!.episodeId, "ep-fail-1");
        assert.equal(insertedEpisodes.length, 1);
        assert.equal(insertedBatches.filter((batch) => batch.batchId === secondStarted.batchId).length, 1);
        assert.equal(insertedBatches.find((batch) => batch.batchId === secondStarted.batchId)?.status, "running");

        // A lost acknowledgement after a durable terminal insert must preserve its
        // successful revision rather than append a contradictory failed revision.
        isCommitTerminalThenThrow = true;
        const thirdStart = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: singleAssignmentRequest("tutorial", "random", "seed-3")
        });
        const thirdStarted = JSON.parse(thirdStart.content[0].text);
        const thirdWait = await (server as any)._registeredTools["playtest.wait"].handler({ batchId: thirdStarted.batchId, waitMs: 5000 });
        const thirdStatus = JSON.parse(thirdWait.content[0].text);
        assert.equal(thirdStatus.status, "completed");
        assert.deepEqual(
            insertedBatches.filter((batch) => batch.batchId === thirdStarted.batchId).map(({ revision, status }) => ({ revision, status })),
            [
                { revision: 1, status: "running" },
                { revision: 2, status: "completed" }
            ]
        );
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("playtest MCP: Docker preflight and adapter reset failures are never completed or given invented batch hashes", async () => {
    for (const failureStage of ["docker", "reset"] as const) {
        const temporaryRoot = createTemporaryRoot("playtest-mcp-preflight-test-");
        mkdirSync(path.join(temporaryRoot, "artifacts"), { recursive: true });
        const artifacts = new PlaytestArtifactStore({
            workspaceId: WORKSPACE_ID,
            rootDirectory: path.join(temporaryRoot, "artifacts")
        });
        const approvalRepository = new WorkspacePlaytestApprovalRepository(path.join(temporaryRoot, "approvals"));
        approvalRepository.approve(createApproval(), null);

        try {
            const insertedBatches: unknown[] = [];
            const insertedEpisodes: PlaytestEpisode[] = [];
            const mockRepository: PlaytestingRepositoryOps = {
                getBatch: async () => null,
                listBatches: async () => ({ rows: [], total: 0, nextCursor: null }),
                listEpisodes: async () => ({ rows: [], total: 0, nextCursor: null }),
                listFindings: async () => ({ rows: [], total: 0, nextCursor: null }),
                listComparisons: async () => ({ rows: [], total: 0, nextCursor: null }),
                listBenchmarks: async () => ({ rows: [], total: 0, nextCursor: null }),
                listExperiments: async () => ({ rows: [], total: 0, nextCursor: null }),
                listHumanStudies: async () => ({
                    rows: [],
                    total: 0,
                    nextCursor: null
                }),
                getEpisode: async () => null,
                getLatestReviewForEpisode: async () => null,
                getLatestDiscoveryReviewForEpisode: async () => null,
                insertDiscoveryReview: async () => {},
                getFinding: async () => null,
                getLatestFindingByFingerprint: async () => null,
                getLatestReview: async () => null,
                getLatestComparison: async () => null,
                insertComparison: async () => {},
                insertBatch: async (batch) => {
                    insertedBatches.push(batch);
                },
                insertEpisode: async (episode) => {
                    insertedEpisodes.push(episode);
                },
                insertCrossSessionSynthesis: async () => {},
                getCrossSessionSynthesisForAnalysis: async () => null,
                listCrossSessionSyntheses: async () => ({
                    rows: [],
                    total: 0,
                    nextCursor: null
                }),
                insertReview: async () => {},
                insertFinding: async () => {}
            };
            const server = createTestPlaytestMcpServer({
                sessionProvider: {
                    current: () => ({
                        workspaceId: WORKSPACE_ID,
                        role: "playtester",
                        actor: "runner-1"
                    })
                },
                artifactStoreForWorkspace: () => artifacts,
                approvalRepository: approvalRepository,
                playtestRepository: mockRepository,
                readWorkspaceCatalog: enabledWorkspaceCatalog(),
                prepareSandboxHandler: fixturePreparedSandbox,
                launchSandboxHandler: async () => {
                    if (failureStage === "docker") {
                        throw new PlaytestSandboxUnavailableError("Docker details /private/path are not caller-safe.");
                    }
                    return fixtureSandbox("reset-failure");
                },
                runEpisodeHandler: async () => ({
                    capabilities: null,
                    episode: null,
                    steps: [],
                    traceReference: null,
                    sandboxResult: null,
                    failure: {
                        stage: "execution",
                        category: "adapter",
                        code: null,
                        disposition: "reset failed"
                    },
                    loopDetectedAtStep: null
                })
            });

            const startedResult = await (server as any)._registeredTools["playtest.run"].handler({
                launchRequest: singleAssignmentRequest("tutorial", "random", "failure-seed")
            });
            const started = JSON.parse(startedResult.content[0].text);
            assert.equal(started.status, "running");
            const finishedResult = await (server as any)._registeredTools["playtest.wait"].handler({ batchId: started.batchId, waitMs: 2000 });
            const finished = JSON.parse(finishedResult.content[0].text);
            assert.equal(finished.status, "failed");
            assert.equal(finished.result.assignmentCount, 1);
            assert.equal(finished.result.outcomes.length, 1);
            assert.equal(finished.result.outcomes[0]!.state, "infrastructure-failed");
            assert.equal(finished.result.outcomes[0]!.episodeId, null);
            assert.equal(finished.result.outcomes[0]!.gameOutcome, null);
            assert.equal(finished.result.counts.infrastructureFailed, 1);
            assert.equal(finished.error, null);
            assert.equal(finishedResult.content[0].text.includes("/private/path"), false);
            assert.equal(insertedBatches.length, 2);
            assert.equal(insertedEpisodes.length, 0);
            const [assigned, terminal] = insertedBatches as any[];
            assert.equal(assigned.revision, 1);
            assert.equal(assigned.status, "running");
            assert.equal(assigned.counts.assigned, 1);
            assert.equal(assigned.counts.started, 0);
            assert.equal(assigned.actionSchemaHash, null);
            assert.equal(assigned.observationSchemaHash, null);
            assert.equal(assigned.eventSchemaHash, null);
            assert.equal(terminal.revision, 2);
            assert.equal(terminal.status, "failed");
            assert.equal(terminal.counts.assigned, 1);
            assert.equal(terminal.counts.infrastructureFailed, 1);
            assert.equal(terminal.actionSchemaHash, null);
            assert.equal(terminal.observationSchemaHash, null);
            assert.equal(terminal.eventSchemaHash, null);
        } finally {
            rmSync(temporaryRoot, { recursive: true, force: true });
        }
    }
});

test("workspace agent-role allowlists govern status, wait, and cancellation on the shared run owner", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-run-role-scope-");
    mkdirSync(path.join(temporaryRoot, "artifacts"), { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: path.join(temporaryRoot, "artifacts")
    });
    let allowedRoles: readonly string[] = ["playtester"];
    try {
        const server = createTestPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE_ID,
                    role: "playtester",
                    actor: "scope-owner"
                })
            },
            artifactStoreForWorkspace: () => artifacts,
            readWorkspaceCatalog: () => ({
                status: "valid",
                workspaces: [
                    {
                        id: WORKSPACE_ID,
                        baseBranch: "main",
                        enabled: true,
                        agentRoles: allowedRoles
                    }
                ]
            })
        });
        const analyst: PlaytestMcpSession = {
            workspaceId: WORKSPACE_ID,
            role: "playtest-analyst",
            actor: "analyst-1"
        };
        const isDenied = (error: unknown) => error instanceof Error && error.name === "PlaytestMcpAuthorizationError";

        await assert.rejects(async () => server.playtestRunControl.listActiveRuns(analyst, WORKSPACE_ID), isDenied);
        await assert.rejects(server.playtestRunControl.waitForRun(analyst, WORKSPACE_ID, "batch-unknown", 0), isDenied);

        const controlViewer: PlaytestMcpSession = {
            workspaceId: WORKSPACE_ID,
            role: "control-viewer",
            actor: "console-viewer"
        };
        assert.deepEqual(await server.playtestRunControl.listActiveRuns(controlViewer, WORKSPACE_ID), []);

        allowedRoles = ["playtest-analyst"];
        await assert.rejects(
            async () =>
                server.playtestRunControl.cancelRun(
                    {
                        workspaceId: WORKSPACE_ID,
                        role: "playtester",
                        actor: "scope-owner"
                    },
                    WORKSPACE_ID,
                    "batch-unknown"
                ),
            isDenied
        );
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("playtest MCP serializes concurrent assignment reservations before checking worker and episode budgets", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-assignment-lock-test-");
    mkdirSync(path.join(temporaryRoot, "artifacts"), { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: path.join(temporaryRoot, "artifacts")
    });
    const approvalRepository = new WorkspacePlaytestApprovalRepository(path.join(temporaryRoot, "approvals"));
    approvalRepository.approve(
        {
            ...createApproval(),
            limits: {
                ...createApproval().limits,
                workerCount: 1,
                episodeCount: 1
            }
        },
        null
    );

    try {
        const batchRows: PlaytestBatch[] = [];
        const { promise: started, resolve: runStarted } = Promise.withResolvers<void>();
        const repository: PlaytestingRepositoryOps = {
            getBatch: async () => null,
            listBatches: async () => {
                const snapshot = [...batchRows];
                await new Promise((resolve) => setTimeout(resolve, 20));
                const latest = new Map<string, PlaytestBatch>();
                for (const batch of snapshot) {
                    const previous = latest.get(batch.batchId);
                    if (!previous || previous.revision < batch.revision) {
                        latest.set(batch.batchId, batch);
                    }
                }
                const rows = latest.values().toArray();
                return { rows, total: rows.length, nextCursor: null };
            },
            listEpisodes: async () => ({ rows: [], total: 0, nextCursor: null }),
            listFindings: async () => ({ rows: [], total: 0, nextCursor: null }),
            listComparisons: async () => ({ rows: [], total: 0, nextCursor: null }),
            listBenchmarks: async () => ({ rows: [], total: 0, nextCursor: null }),
            listExperiments: async () => ({ rows: [], total: 0, nextCursor: null }),
            listHumanStudies: async () => ({ rows: [], total: 0, nextCursor: null }),
            getEpisode: async () => null,
            getLatestReviewForEpisode: async () => null,
            getLatestDiscoveryReviewForEpisode: async () => null,
            insertDiscoveryReview: async () => {},
            getFinding: async () => null,
            getLatestFindingByFingerprint: async () => null,
            getLatestReview: async () => null,
            getLatestComparison: async () => null,
            insertComparison: async () => {},
            insertBatch: async (batch) => {
                batchRows.push(batch);
            },
            insertEpisode: async () => {},
            insertCrossSessionSynthesis: async () => {},
            getCrossSessionSynthesisForAnalysis: async () => null,
            listCrossSessionSyntheses: async () => ({
                rows: [],
                total: 0,
                nextCursor: null
            }),
            insertReview: async () => {},
            insertFinding: async () => {}
        };
        const server = createTestPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE_ID,
                    role: "playtester",
                    actor: "assignment-race"
                })
            },
            artifactStoreForWorkspace: () => artifacts,
            approvalRepository: approvalRepository,
            playtestRepository: repository,
            readWorkspaceCatalog: enabledWorkspaceCatalog(),
            prepareSandboxHandler: fixturePreparedSandbox,
            launchSandboxHandler: async () => fixtureSandbox("assignment-race"),
            runEpisodeHandler: async (options) => {
                runStarted();
                return new Promise((resolve) => {
                    const finish = () =>
                        resolve({
                            capabilities: null,
                            episode: null,
                            steps: [],
                            traceReference: null,
                            sandboxResult: null,
                            failure: {
                                stage: "execution" as const,
                                category: "cancelled" as const,
                                code: null,
                                disposition: "aborted"
                            },
                            loopDetectedAtStep: null
                        });
                    if (options.signal?.aborted) finish();
                    else options.signal?.addEventListener("abort", finish, { once: true });
                });
            }
        });

        const session: PlaytestMcpSession = {
            workspaceId: WORKSPACE_ID,
            role: "playtester",
            actor: "assignment-race"
        };
        const attempts = await Promise.allSettled([
            server.playtestRunControl.startRun(
                session,
                batchLaunch({
                    assignments: [{ scenario: "tutorial", policy: "random", seed: "race-1" }]
                })
            ),
            server.playtestRunControl.startRun(
                session,
                batchLaunch({
                    assignments: [{ scenario: "tutorial", policy: "random", seed: "race-2" }]
                })
            )
        ]);
        assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
        assert.equal(attempts.filter((result) => result.status === "rejected").length, 1);
        await started;
        assert.equal(batchRows.length, 1);
        const activeBatchId = batchRows[0]!.batchId;
        await (server.playtestRunControl as PlaytestRunOwner).shutdown();
        const terminal = await server.playtestRunControl.waitForRun(session, WORKSPACE_ID, activeBatchId, 2000);
        assert.equal(terminal.status, "cancelled");
        assert.equal(batchRows.length, 2);
        assert.equal(batchRows[1]!.revision, 2);
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("playtest batch remains cancellable while a completed assignment persists and peers are still running", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-incremental-batch-test-");
    mkdirSync(path.join(temporaryRoot, "artifacts"), { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: path.join(temporaryRoot, "artifacts")
    });
    const approvalRepository = new WorkspacePlaytestApprovalRepository(path.join(temporaryRoot, "approvals"));
    approvalRepository.approve(createApproval(), null);

    try {
        const insertedEpisodes: PlaytestEpisode[] = [];
        const insertedBatches: PlaytestBatch[] = [];
        const { promise: firstPersisted, resolve: notifyFirstPersisted } = Promise.withResolvers<void>();
        const { promise: secondStarted, resolve: notifySecondStarted } = Promise.withResolvers<void>();
        const repository: PlaytestingRepositoryOps = {
            getBatch: async () => null,
            listBatches: async () => ({
                rows: insertedBatches,
                total: insertedBatches.length,
                nextCursor: null
            }),
            listEpisodes: async () => ({
                rows: insertedEpisodes,
                total: insertedEpisodes.length,
                nextCursor: null
            }),
            listFindings: async () => ({ rows: [], total: 0, nextCursor: null }),
            listComparisons: async () => ({ rows: [], total: 0, nextCursor: null }),
            listBenchmarks: async () => ({ rows: [], total: 0, nextCursor: null }),
            listExperiments: async () => ({ rows: [], total: 0, nextCursor: null }),
            listHumanStudies: async () => ({ rows: [], total: 0, nextCursor: null }),
            getEpisode: async () => null,
            getLatestReviewForEpisode: async () => null,
            getLatestDiscoveryReviewForEpisode: async () => null,
            insertDiscoveryReview: async () => {},
            getFinding: async () => null,
            getLatestFindingByFingerprint: async () => null,
            getLatestReview: async () => null,
            getLatestComparison: async () => null,
            insertComparison: async () => {},
            insertBatch: async (batch) => {
                insertedBatches.push(batch);
            },
            insertEpisode: async (episode) => {
                insertedEpisodes.push(episode);
                if (insertedEpisodes.length === 1) notifyFirstPersisted();
            },
            insertCrossSessionSynthesis: async () => {},
            getCrossSessionSynthesisForAnalysis: async () => null,
            listCrossSessionSyntheses: async () => ({
                rows: [],
                total: 0,
                nextCursor: null
            }),
            insertReview: async () => {},
            insertFinding: async () => {}
        };
        const server = createTestPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE_ID,
                    role: "playtester",
                    actor: "partial-batch-owner"
                })
            },
            artifactStoreForWorkspace: () => artifacts,
            approvalRepository: approvalRepository,
            playtestRepository: repository,
            readWorkspaceCatalog: enabledWorkspaceCatalog(),
            prepareSandboxHandler: fixturePreparedSandbox,
            launchSandboxHandler: async (_prepared) => fixtureSandbox("partial-batch-peer"),
            runEpisodeHandler: async (options) => {
                if (options.assignmentId === "a-0001") {
                    return {
                        capabilities: capabilitiesForRun(options),
                        episode: {
                            ...episodeForRun(options, "completed"),
                            episodeId: "ep-partial-batch-a-0001"
                        },
                        steps: [],
                        traceReference: null,
                        sandboxResult: null,
                        failure: null,
                        loopDetectedAtStep: null
                    };
                }
                notifySecondStarted();
                await new Promise<void>((resolve) => {
                    if (options.signal?.aborted) {
                        resolve();
                        return;
                    }
                    options.signal?.addEventListener("abort", () => resolve(), {
                        once: true
                    });
                });
                return {
                    capabilities: capabilitiesForRun(options),
                    episode: {
                        ...episodeForRun(options, "cancelled"),
                        episodeId: "ep-partial-batch-a-0002"
                    },
                    steps: [],
                    traceReference: null,
                    sandboxResult: null,
                    failure: {
                        stage: "execution",
                        category: "cancelled",
                        code: null,
                        disposition: "aborted"
                    },
                    loopDetectedAtStep: null
                };
            }
        });
        const session: PlaytestMcpSession = {
            workspaceId: WORKSPACE_ID,
            role: "playtester",
            actor: "partial-batch-owner"
        };
        const started = await server.playtestRunControl.startRun(
            session,
            batchLaunch({
                assignments: [
                    { scenario: "tutorial", policy: "random", seed: "partial-1" },
                    { scenario: "tutorial", policy: "random", seed: "partial-2" }
                ]
            })
        );
        await Promise.all([secondStarted, firstPersisted]);
        let active = await server.playtestRunControl.waitForRun(session, WORKSPACE_ID, started.batchId, 0);
        for (let attempt = 0; attempt < 20; attempt += 1) {
            const progress = active.result as {
                readonly counts: PlaytestCompletionCounts;
            };
            if (progress.counts.completed === 1) break;
            await new Promise((resolve) => setTimeout(resolve, 1));
            active = await server.playtestRunControl.waitForRun(session, WORKSPACE_ID, started.batchId, 0);
        }
        assert.equal(active.status, "running");
        assert.equal(insertedEpisodes.length, 1);
        assert.equal((active.result as { counts: PlaytestCompletionCounts }).counts.completed, 1);

        const cancellation = await server.playtestRunControl.cancelRun(session, WORKSPACE_ID, started.batchId);
        assert.equal(cancellation.cancellationRequested, true);
        const completed = await server.playtestRunControl.waitForRun(session, WORKSPACE_ID, started.batchId, 2000);
        assert.equal(completed.status, "cancelled");
        assert.deepEqual(
            (completed.result as { outcomes: readonly PlaytestAssignmentOutcome[] }).outcomes.map((outcome) => outcome.state),
            ["completed", "cancelled"]
        );
        assert.equal(insertedBatches.at(-1)?.status, "cancelled");
        assert.deepEqual(
            {
                completed: insertedBatches.at(-1)?.counts.completed,
                cancelled: insertedBatches.at(-1)?.counts.cancelled,
                assigned: insertedBatches.at(-1)?.counts.assigned
            },
            { completed: 1, cancelled: 1, assigned: 2 }
        );
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("review sampling selects complete sessions only and preserves truncated assignment denominators", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-reviewable-session-test-");
    mkdirSync(path.join(temporaryRoot, "artifacts"), { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: path.join(temporaryRoot, "artifacts")
    });
    const approvalRepository = new WorkspacePlaytestApprovalRepository(path.join(temporaryRoot, "approvals"));
    const approval = createApproval({
        limits: { ...createApproval().limits, critiqueCount: 1 }
    });
    approvalRepository.approve(approval, null);

    try {
        const insertedEpisodes: PlaytestEpisode[] = [];
        const insertedBatches: PlaytestBatch[] = [];
        const repository: PlaytestingRepositoryOps = {
            getBatch: async () => null,
            listBatches: async () => ({
                rows: insertedBatches,
                total: insertedBatches.length,
                nextCursor: null
            }),
            listEpisodes: async () => ({
                rows: insertedEpisodes,
                total: insertedEpisodes.length,
                nextCursor: null
            }),
            listFindings: async () => ({ rows: [], total: 0, nextCursor: null }),
            listComparisons: async () => ({ rows: [], total: 0, nextCursor: null }),
            listBenchmarks: async () => ({ rows: [], total: 0, nextCursor: null }),
            listExperiments: async () => ({ rows: [], total: 0, nextCursor: null }),
            listHumanStudies: async () => ({ rows: [], total: 0, nextCursor: null }),
            getEpisode: async () => null,
            getLatestReviewForEpisode: async () => null,
            getLatestDiscoveryReviewForEpisode: async () => null,
            insertDiscoveryReview: async () => {},
            getFinding: async () => null,
            getLatestFindingByFingerprint: async () => null,
            getLatestReview: async () => null,
            getLatestComparison: async () => null,
            insertComparison: async () => {},
            insertBatch: async (batch) => {
                insertedBatches.push(batch);
            },
            insertEpisode: async (episode) => {
                insertedEpisodes.push(episode);
            },
            insertCrossSessionSynthesis: async () => {},
            getCrossSessionSynthesisForAnalysis: async () => null,
            listCrossSessionSyntheses: async () => ({
                rows: [],
                total: 0,
                nextCursor: null
            }),
            insertReview: async () => {},
            insertFinding: async () => {}
        };
        const server = createTestPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE_ID,
                    role: "playtester",
                    actor: "complete-session-sampler"
                })
            },
            artifactStoreForWorkspace: () => artifacts,
            approvalRepository: approvalRepository,
            playtestRepository: repository,
            readWorkspaceCatalog: enabledWorkspaceCatalog(),
            prepareSandboxHandler: (workspaceApproval) => {
                const prepared = fixturePreparedSandbox(workspaceApproval);
                return {
                    ...prepared,
                    configuration: {
                        ...prepared.configuration,
                        analysis: {
                            ...prepared.configuration.analysis,
                            maxReviewedSessions: 1,
                            reviewSelection: {
                                surveillanceSessions: 1,
                                discoverySessions: 0,
                                discoverySignal: null
                            }
                        }
                    }
                };
            },
            launchSandboxHandler: async () => fixtureSandbox("complete-session-test"),
            runEpisodeHandler: async (options) => {
                const isTruncated = options.assignmentId === "a-0002";
                const episode = episodeForRun(options, "completed");
                return {
                    capabilities: capabilitiesForRun(options),
                    episode: isTruncated
                        ? {
                              ...episode,
                              episodeId: "ep-truncated-assignment",
                              status: "budget-truncated",
                              outcome: "unknown",
                              completionCounts: {
                                  ...episode.completionCounts,
                                  completed: 0,
                                  budgetTruncated: 1,
                                  eligible: 0
                              },
                              completeness: "partial",
                              missingReasons: ["budget-truncated"]
                          }
                        : { ...episode, episodeId: "ep-complete-assignment" },
                    steps: [],
                    traceReference: null,
                    sandboxResult: null,
                    failure: null,
                    loopDetectedAtStep: null
                };
            }
        });

        const session: PlaytestMcpSession = {
            workspaceId: WORKSPACE_ID,
            role: "playtester",
            actor: "complete-session-sampler"
        };
        const started = await server.playtestRunControl.startRun(
            session,
            batchLaunch({
                assignments: [
                    { scenario: "tutorial", policy: "random", seed: "complete-seed" },
                    { scenario: "tutorial", policy: "random", seed: "truncated-seed" }
                ]
            })
        );
        const finished = await server.playtestRunControl.waitForRun(session, WORKSPACE_ID, started.batchId, 2000);
        assert.equal(finished.status, "truncated");
        const result = finished.result as {
            readonly counts: PlaytestCompletionCounts;
            readonly reviewSelection: {
                readonly reviewablePopulation: number;
                readonly unreviewableAssignments: number;
                readonly selected: readonly { readonly assignmentId: string }[];
            };
        };
        assert.equal(result.counts.assigned, 2);
        assert.equal(result.counts.completed, 1);
        assert.equal(result.counts.budgetTruncated, 1);
        assert.equal(result.reviewSelection.reviewablePopulation, 1);
        assert.equal(result.reviewSelection.unreviewableAssignments, 1);
        assert.deepEqual(
            result.reviewSelection.selected.map((unit) => unit.assignmentId),
            ["a-0001"]
        );
        assert.equal(insertedBatches.at(-1)?.status, "truncated");
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("playtest MCP: per-run cancellation and approval/workspace revocation abort the active sandbox", async () => {
    for (const trigger of ["cancel", "revoke", "disable"] as const) {
        const temporaryRoot = createTemporaryRoot("playtest-mcp-cancel-test-");
        mkdirSync(path.join(temporaryRoot, "artifacts"), { recursive: true });
        const artifacts = new PlaytestArtifactStore({
            workspaceId: WORKSPACE_ID,
            rootDirectory: path.join(temporaryRoot, "artifacts")
        });
        const approvalRepository = new WorkspacePlaytestApprovalRepository(path.join(temporaryRoot, "approvals"));
        const approval = createApproval();
        approvalRepository.approve({ ...approval, limits: { ...approval.limits, workerCount: 1 } }, null);

        try {
            let isWorkspaceEnabled = true;
            const insertedEpisodes: PlaytestEpisode[] = [];
            const insertedBatches: any[] = [];
            let cancelCalls = 0;
            const mockRepository: PlaytestingRepositoryOps = {
                getBatch: async () => null,
                listBatches: async () => ({
                    rows: insertedBatches,
                    total: insertedBatches.length,
                    nextCursor: null
                }),
                listEpisodes: async () => ({
                    rows: insertedEpisodes,
                    total: insertedEpisodes.length,
                    nextCursor: null
                }),
                listFindings: async () => ({ rows: [], total: 0, nextCursor: null }),
                listComparisons: async () => ({ rows: [], total: 0, nextCursor: null }),
                listBenchmarks: async () => ({ rows: [], total: 0, nextCursor: null }),
                listExperiments: async () => ({ rows: [], total: 0, nextCursor: null }),
                listHumanStudies: async () => ({
                    rows: [],
                    total: 0,
                    nextCursor: null
                }),
                getEpisode: async () => null,
                getLatestReviewForEpisode: async () => null,
                getLatestDiscoveryReviewForEpisode: async () => null,
                insertDiscoveryReview: async () => {},
                getFinding: async () => null,
                getLatestFindingByFingerprint: async () => null,
                getLatestReview: async () => null,
                getLatestComparison: async () => null,
                insertComparison: async () => {},
                insertBatch: async (batch) => {
                    insertedBatches.push(batch);
                },
                insertEpisode: async (episode) => {
                    insertedEpisodes.push(episode);
                },
                insertCrossSessionSynthesis: async () => {},
                getCrossSessionSynthesisForAnalysis: async () => null,
                listCrossSessionSyntheses: async () => ({
                    rows: [],
                    total: 0,
                    nextCursor: null
                }),
                insertReview: async () => {},
                insertFinding: async () => {}
            };
            const server = createTestPlaytestMcpServer({
                sessionProvider: {
                    current: () => ({
                        workspaceId: WORKSPACE_ID,
                        role: "playtester",
                        actor: "actor-owner",
                        taskId: "task-owner",
                        runId: "run-owner"
                    })
                },
                artifactStoreForWorkspace: () => artifacts,
                approvalRepository: approvalRepository,
                playtestRepository: mockRepository,
                readWorkspaceCatalog: () => ({
                    status: "valid",
                    workspaces: [
                        {
                            id: WORKSPACE_ID,
                            baseBranch: "main",
                            enabled: isWorkspaceEnabled,
                            agentRoles: null
                        }
                    ]
                }),
                prepareSandboxHandler: fixturePreparedSandbox,
                launchSandboxHandler: async () => {
                    const sandbox = fixtureSandbox("cancel-" + trigger);
                    return {
                        ...sandbox,
                        cancel: async () => {
                            cancelCalls += 1;
                        }
                    };
                },
                runEpisodeHandler: async (options) => {
                    const signal = options.signal!;
                    return new Promise((resolve) => {
                        const onAbort = () =>
                            resolve({
                                capabilities: capabilitiesForRun(options),
                                episode: episodeForRun(options),
                                steps: [],
                                traceReference: null,
                                sandboxResult: null,
                                failure: {
                                    stage: "execution" as const,
                                    category: "cancelled" as const,
                                    code: null,
                                    disposition: "aborted"
                                },
                                loopDetectedAtStep: null
                            });
                        if (signal.aborted) onAbort();
                        else signal.addEventListener("abort", onAbort, { once: true });
                    });
                }
            });

            const runRequest = batchLaunch({
                assignments: [{ scenario: "tutorial", policy: "random", seed: "cancel-seed" }]
            });
            const runPromise =
                trigger === "disable"
                    ? server.playtestRunControl.startRun(
                          {
                              workspaceId: WORKSPACE_ID,
                              role: "playtester",
                              actor: "actor-owner",
                              taskId: "task-owner",
                              runId: "run-owner"
                          },
                          runRequest
                      )
                    : (server as any)._registeredTools["playtest.run"].handler({
                          launchRequest: runRequest
                      });
            const startedResponse = await runPromise;
            const started = "content" in startedResponse ? JSON.parse(startedResponse.content[0].text) : startedResponse;
            assert.equal(started.status, "running");
            const active = await waitForActiveRun(server);
            assert.equal(active.batchId, started.batchId);
            assert.deepEqual(
                await server.playtestRunControl.listActiveRuns(
                    {
                        workspaceId: WORKSPACE_ID,
                        role: "playtester",
                        actor: "actor-owner",
                        taskId: "task-owner",
                        runId: "run-owner"
                    },
                    WORKSPACE_ID
                ),
                [active]
            );

            const overWorkerBudget = await (server as any)._registeredTools["playtest.run"].handler({
                launchRequest: singleAssignmentRequest("tutorial", "random", "concurrent-seed")
            });
            assert.equal(parsedMcpError(overWorkerBudget).code, "playtest_invalid_request");

            await triggerCancellation(
                trigger,
                server,
                approvalRepository,
                () => {
                    isWorkspaceEnabled = false;
                },
                active.batchId
            );

            const waitResult = await (server as any)._registeredTools["playtest.wait"].handler({ batchId: active.batchId, waitMs: 2000 });
            assert.equal(waitResult.isError, undefined);
            const run = JSON.parse(waitResult.content[0].text);
            assert.equal(run.batchId, active.batchId);
            assert.equal(run.status, "cancelled");
            const expectedReason = {
                cancel: "cancelled",
                revoke: "approval-revoked",
                disable: "workspace-disabled"
            }[trigger];
            assert.equal(run.cancellationReason, expectedReason);
            assert.equal(run.result.outcomes.length, 1);
            assert.equal(run.result.outcomes[0]!.state, "cancelled");
            assert.equal(run.result.outcomes[0]!.started, true);
            assert.equal(insertedEpisodes.length, 1);
            assert.equal(insertedBatches.length, 2);
            assert.equal(insertedBatches[0]!.revision, 1);
            assert.equal(insertedBatches[1]!.revision, 2);
            assert.equal(insertedBatches[1]!.status, "cancelled");
            assert.equal(insertedBatches[1]!.cancellationReason, expectedReason);
            assert.equal(cancelCalls > 0, true);
            assert.equal(insertedEpisodes[0]!.missingReasons.includes("revoked"), trigger !== "cancel");
        } finally {
            rmSync(temporaryRoot, { recursive: true, force: true });
        }
    }
});

test("run status restores interrupted batch progress from Data and durably closes unknown assignments", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-recovery-test-");
    mkdirSync(path.join(temporaryRoot, "artifacts"), { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: path.join(temporaryRoot, "artifacts")
    });
    const approval = createApproval();
    const prepared = fixturePreparedSandbox(approval);
    const observationContract = prepared.observationContract;
    const policy = createSeededRandomPlaytestPolicy();
    const createdAt = "2026-10-10T00:00:00.000Z";
    const manifestBase = {
        schema: PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
        mode: "adapter-accelerated",
        batchId: "batch-after-restart",
        workspaceId: WORKSPACE_ID,
        buildSha: FIXTURE_BUILD.buildSha,
        configHash: FIXTURE_BUILD.configHash,
        rubricHash: prepared.rubricHash,
        approvalRevision: approval.revision,
        createdAt,
        assignments: [
            {
                assignmentId: "a-0001",
                scenarioId: "tutorial",
                scenarioFamily: "tutorial-family",
                policyId: policy.id,
                policyVersion: policy.version,
                cohort: policy.cohort,
                seed: "recovery-1",
                maxSteps: 50
            },
            {
                assignmentId: "a-0002",
                scenarioId: "tutorial",
                scenarioFamily: "tutorial-family",
                policyId: policy.id,
                policyVersion: policy.version,
                cohort: policy.cohort,
                seed: "recovery-2",
                maxSteps: 50
            }
        ]
    } as const;
    const manifest = {
        ...manifestBase,
        contentHash: createHash("sha256").update(playtestAssignmentManifestHashInput(manifestBase)).digest("hex")
    };
    const coverageManifest = makeCoverageManifest({
        rubricHash: prepared.rubricHash,
        assignmentManifestHash: manifest.contentHash,
        mode: observationContract.mode,
        generatedAt: createdAt,
        batchId: manifest.batchId,
        workspaceId: manifest.workspaceId,
        buildSha: manifest.buildSha,
        plan: playtestCoveragePlanForRegistry(prepared.rubric),
        assignments: manifest.assignments,
        episodes: []
    });
    const recordedEpisode = {
        ...episodeForRun(
            {
                approval,
                build: FIXTURE_BUILD,
                repository: WORKSPACE_ID,
                batchId: manifest.batchId,
                assignmentId: "a-0001",
                scenarioId: "tutorial",
                scenarioFamily: "tutorial-family",
                seed: "recovery-1",
                policy,
                observationContract,
                runtimeVersion: "1.0.0",
                environmentHash: "f".repeat(64)
            },
            "completed"
        ),
        episodeId: "ep-recovered-before-restart"
    };
    let storedBatch: PlaytestAdapterBatch = {
        schema: PLAYTESTS_BATCH_SCHEMA,
        executionMode: "adapter-accelerated",
        batchId: manifest.batchId,
        revision: 1,
        workspaceId: WORKSPACE_ID,
        repository: WORKSPACE_ID,
        buildSha: FIXTURE_BUILD.buildSha,
        gameBuild: FIXTURE_BUILD.gameBuild,
        configHash: FIXTURE_BUILD.configHash,
        rubricHash: prepared.rubricHash,
        actionSchemaHash: recordedEpisode.identity.actionSchemaHash,
        observationSchemaHash: observationContract.schemaHash,
        eventSchemaHash: recordedEpisode.identity.eventSchemaHash,
        measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
        protocolVersion: 1,
        policyIds: [policy.id],
        cohortIds: [policy.cohort],
        scenarioIds: ["tutorial"],
        assignmentInventory: { status: "frozen", manifest },
        coverageManifest,
        reviewPackets: [],
        unobservedAssignments: [],
        reviewSelection: { status: "pending" },
        reviewReceipts: [],
        status: "running",
        cancellationReason: null,
        failureReason: null,
        counts: {
            assigned: 2,
            started: 0,
            completed: 0,
            crashed: 0,
            infrastructureFailed: 0,
            cancelled: 0,
            budgetTruncated: 0,
            reviewed: 0,
            eligible: 0
        },
        budget: {
            assignedEpisodes: 2,
            maxStepsPerEpisode: 50,
            wallTimeMs: approval.limits.wallTimeMs,
            critiqueBudget: approval.limits.critiqueCount,
            actualCritiques: 0
        },
        startedAt: createdAt,
        completedAt: null,
        createdAt,
        provenance: {
            workspaceId: WORKSPACE_ID,
            buildSha: FIXTURE_BUILD.buildSha,
            measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
            generatedAt: createdAt
        },
        evaluationIds: [],
        spanIds: []
    };
    const batchWrites: PlaytestBatch[] = [];
    const initialRunningBatch: PlaytestAdapterBatch = storedBatch;
    const repository: PlaytestingRepositoryOps = {
        getBatch: async (_workspaceId, batchId) => (batchId === storedBatch.batchId ? storedBatch : null),
        listBatches: async () => ({
            rows: [storedBatch],
            total: 1,
            nextCursor: null
        }),
        listEpisodes: async (filter) => {
            assert.equal(filter.workspaceId, WORKSPACE_ID);
            assert.equal(filter.batchId, manifest.batchId);
            return { rows: [recordedEpisode], total: 1, nextCursor: null };
        },
        listFindings: async () => ({ rows: [], total: 0, nextCursor: null }),
        listComparisons: async () => ({ rows: [], total: 0, nextCursor: null }),
        listBenchmarks: async () => ({ rows: [], total: 0, nextCursor: null }),
        listExperiments: async () => ({ rows: [], total: 0, nextCursor: null }),
        listHumanStudies: async () => ({ rows: [], total: 0, nextCursor: null }),
        getEpisode: async () => null,
        getLatestReviewForEpisode: async () => null,
        getLatestDiscoveryReviewForEpisode: async () => null,
        insertDiscoveryReview: async () => {},
        getFinding: async () => null,
        getLatestFindingByFingerprint: async () => null,
        getLatestReview: async () => null,
        insertCrossSessionSynthesis: async () => {},
        getCrossSessionSynthesisForAnalysis: async () => null,
        listCrossSessionSyntheses: async () => ({
            rows: [],
            total: 0,
            nextCursor: null
        }),
        getLatestComparison: async () => null,
        insertComparison: async () => {},
        insertBatch: async (batch) => {
            if (batch.executionMode !== "adapter-accelerated") {
                assert.fail("This fixture repository only stores adapter runs.");
            }
            storedBatch = batch;
            batchWrites.push(batch);
        },
        insertEpisode: async () => {},
        insertReview: async () => {},
        insertFinding: async () => {}
    };
    const server = createTestPlaytestMcpServer({
        sessionProvider: {
            current: () => ({
                workspaceId: WORKSPACE_ID,
                role: "playtester",
                actor: "recovered-run-reader"
            })
        },
        artifactStoreForWorkspace: () => artifacts,
        playtestRepository: repository,
        readWorkspaceCatalog: enabledWorkspaceCatalog()
    });
    const session: PlaytestMcpSession = {
        workspaceId: WORKSPACE_ID,
        role: "playtester",
        actor: "recovered-run-reader"
    };

    try {
        const recovered = await server.playtestRunControl.waitForRun(session, WORKSPACE_ID, manifest.batchId, 0);
        assert.equal(recovered.status, "failed");
        assert.equal(recovered.error?.code, "playtest_run_interrupted");
        const result = recovered.result as {
            readonly outcomes: readonly PlaytestRunAssignmentOutcome[];
            readonly counts: PlaytestCompletionCounts;
        };
        assert.deepEqual(
            result.outcomes.map((outcome) => ({
                assignmentId: outcome.assignmentId,
                episodeId: outcome.episodeId,
                state: outcome.state,
                gameOutcome: outcome.gameOutcome
            })),
            [
                {
                    assignmentId: "a-0001",
                    episodeId: recordedEpisode.episodeId,
                    state: "completed",
                    gameOutcome: recordedEpisode.outcome
                },
                {
                    assignmentId: "a-0002",
                    episodeId: null,
                    state: "infrastructure-failed",
                    gameOutcome: null
                }
            ]
        );
        assert.equal(result.counts.completed, 1);
        assert.equal(result.counts.infrastructureFailed, 1);
        assert.equal(storedBatch.revision, 2);
        assert.equal(storedBatch.status, "failed");
        assert.equal(storedBatch.failureReason, "nonterminal-batch-recovered");
        assert.equal(storedBatch.completedAt !== null, true);
        assert.deepEqual(
            storedBatch.unobservedAssignments?.map((outcome) => outcome.assignmentId),
            ["a-0002"]
        );
        assert.equal(batchWrites.length, 1);

        const restoredTerminal = await server.playtestRunControl.waitForRun(session, WORKSPACE_ID, manifest.batchId, 0);
        assert.equal(restoredTerminal.status, "failed");
        assert.equal(restoredTerminal.error?.code, "playtest_run_interrupted");
        assert.equal(batchWrites.length, 1);

        // A fresh process also reconciles orphaned running rows when the active
        // run list is read, rather than reporting an empty active set forever.
        let listBatch: PlaytestAdapterBatch = initialRunningBatch;
        const listRepository: PlaytestingRepositoryOps = {
            ...repository,
            getBatch: async (_workspaceId, batchId) => (batchId === listBatch.batchId ? listBatch : null),
            listBatches: async () => ({
                rows: [listBatch],
                total: 1,
                nextCursor: null
            }),
            insertBatch: async (batch) => {
                if (batch.executionMode !== "adapter-accelerated") {
                    assert.fail("This fixture repository only stores adapter runs.");
                }
                listBatch = batch;
                batchWrites.push(batch);
            }
        };
        const restartedServer = createTestPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE_ID,
                    role: "playtester",
                    actor: "recovered-run-reader"
                })
            },
            artifactStoreForWorkspace: () => artifacts,
            playtestRepository: listRepository,
            readWorkspaceCatalog: enabledWorkspaceCatalog()
        });
        const [activeRuns, restoredStatus] = await Promise.all([
            restartedServer.playtestRunControl.listActiveRuns(session, WORKSPACE_ID),
            restartedServer.playtestRunControl.waitForRun(session, WORKSPACE_ID, manifest.batchId, 0)
        ]);
        assert.deepEqual(activeRuns, []);
        assert.equal(restoredStatus.status, "failed");
        assert.equal(restoredStatus.error?.code, "playtest_run_interrupted");
        assert.equal(listBatch.status, "failed");
        assert.equal(listBatch.revision, 2);
        assert.equal(listBatch.failureReason, "nonterminal-batch-recovered");
        assert.equal(batchWrites.length, 2);
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("playtest MCP: batch-only contract rejects unapproved cells and over-budget inventories before any sandbox launches", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-batch-adversarial-");
    mkdirSync(path.join(temporaryRoot, "artifacts"), { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: path.join(temporaryRoot, "artifacts")
    });
    const approvalRepository = new WorkspacePlaytestApprovalRepository(path.join(temporaryRoot, "approvals"));
    // Two assignment cells: 1 worker, 1 episode fits the approval at one cell.
    approvalRepository.approve(
        {
            ...createApproval(),
            limits: {
                ...createApproval().limits,
                workerCount: 1,
                episodeCount: 1,
                maxStepsPerEpisode: 10
            }
        },
        null
    );

    try {
        const insertedBatches: any[] = [];
        let launchAttempts = 0;
        const mockRepository: PlaytestingRepositoryOps = {
            getBatch: async () => null,
            listBatches: async () => ({
                rows: insertedBatches,
                total: insertedBatches.length,
                nextCursor: null
            }),
            listEpisodes: async () => ({ rows: [], total: 0, nextCursor: null }),
            listFindings: async () => ({ rows: [], total: 0, nextCursor: null }),
            listComparisons: async () => ({ rows: [], total: 0, nextCursor: null }),
            listBenchmarks: async () => ({ rows: [], total: 0, nextCursor: null }),
            listExperiments: async () => ({ rows: [], total: 0, nextCursor: null }),
            listHumanStudies: async () => ({ rows: [], total: 0, nextCursor: null }),
            getEpisode: async () => null,
            getLatestReviewForEpisode: async () => null,
            getLatestDiscoveryReviewForEpisode: async () => null,
            insertDiscoveryReview: async () => {},
            getFinding: async () => null,
            getLatestFindingByFingerprint: async () => null,
            getLatestReview: async () => null,
            getLatestComparison: async () => null,
            insertComparison: async () => {},
            insertBatch: async (batch) => {
                insertedBatches.push(batch);
            },
            insertEpisode: async () => {},
            insertCrossSessionSynthesis: async () => {},
            getCrossSessionSynthesisForAnalysis: async () => null,
            listCrossSessionSyntheses: async () => ({
                rows: [],
                total: 0,
                nextCursor: null
            }),
            insertReview: async () => {},
            insertFinding: async () => {}
        };
        const server = createTestPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE_ID,
                    role: "playtester",
                    actor: "batch-adversary"
                })
            },
            artifactStoreForWorkspace: () => artifacts,
            approvalRepository: approvalRepository,
            playtestRepository: mockRepository,
            readWorkspaceCatalog: enabledWorkspaceCatalog(),
            prepareSandboxHandler: fixturePreparedSandbox,
            launchSandboxHandler: async () => {
                launchAttempts += 1;
                return fixtureSandbox("batch-adversary");
            },
            runEpisodeHandler: async () => ({
                capabilities: null,
                episode: null,
                steps: [],
                traceReference: null,
                sandboxResult: null,
                failure: {
                    stage: "execution" as const,
                    category: "adapter" as const,
                    code: null,
                    disposition: "should not run"
                },
                loopDetectedAtStep: null
            })
        });

        // 1. Any unapproved cell rejects the whole batch before launch.
        const unapprovedCell = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: batchLaunch({
                assignments: [
                    { scenario: "tutorial", policy: "random", seed: "cell-1" },
                    { scenario: "missing-scenario", policy: "random", seed: "cell-2" }
                ]
            })
        });
        assert.equal(parsedMcpError(unapprovedCell).code, "playtest_invalid_request");
        assert.equal(launchAttempts, 0);
        assert.equal(insertedBatches.length, 0);

        // 2. Over-budget: two cells, but the approval allows only one episode.
        const overBudget = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: batchLaunch({
                assignments: [
                    { scenario: "tutorial", policy: "random", seed: "cell-1" },
                    { scenario: "tutorial", policy: "random", seed: "cell-2" }
                ]
            })
        });
        assert.equal(parsedMcpError(overBudget).code, "playtest_invalid_request");
        assert.equal(launchAttempts, 0);
        assert.equal(insertedBatches.length, 0);

        // 3. A cell whose maxSteps exceeds the approved budget is rejected, not
        //    silently truncated.
        const overStepCell = await (server as any)._registeredTools["playtest.run"].handler({
            launchRequest: batchLaunch({
                assignments: [
                    {
                        scenario: "tutorial",
                        policy: "random",
                        seed: "big-step",
                        maxSteps: 1_000_000
                    }
                ]
            })
        });
        assertIncurValidationError(overStepCell);
        assert.equal(launchAttempts, 0);
        assert.equal(insertedBatches.length, 0);
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("playtest.branch reuses approved batch ownership, budgets replay steps, mounts verified trace and persists lineage", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-branch-test-");
    mkdirSync(path.join(temporaryRoot, "artifacts"), { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: path.join(temporaryRoot, "artifacts")
    });
    const approval = createApproval();
    const approvalRepository = new WorkspacePlaytestApprovalRepository(path.join(temporaryRoot, "approvals"));
    approvalRepository.approve(approval, null);

    try {
        let currentRole = "playtest-analyst";
        const insertedBatches: PlaytestBatch[] = [];
        const insertedEpisodes: PlaytestEpisode[] = [];
        const parentPolicy = createSeededRandomPlaytestPolicy();
        const parent = episodeForRun(
            {
                approval,
                build: FIXTURE_BUILD,
                repository: WORKSPACE_ID,
                batchId: "batch-source",
                assignmentId: "a-source",
                scenarioId: "tutorial",
                scenarioFamily: "tutorial-family",
                seed: "branch-seed-1",
                policy: parentPolicy,
                observationContract: fixturePreparedSandbox(approval).observationContract,
                runtimeVersion: "runtime-v1",
                environmentHash: "d".repeat(64)
            },
            "completed"
        );
        const checkpoint = {
            stateHash: "f".repeat(64),
            rngCheckpoint: {
                algorithm: "fixture-rng",
                version: "fixture-rng-v1",
                stateHash: "e".repeat(64),
                reproducible: true
            }
        } as const;
        const sourceTrace = artifacts.writeWindow({
            entries: [
                {
                    step: 3,
                    executed: true,
                    selectedActionId: "advance",
                    legalActionIds: ["advance", "cool-down"],
                    checkpoint
                }
            ]
        });
        const sourceEpisode: PlaytestEpisode = {
            ...parent,
            episodeId: "ep-branch-source",
            batchId: "batch-source",
            revision: 2,
            trace: { kind: "replay-segment", id: sourceTrace.reference.artifactId },
            stepCount: 4,
            identity: {
                ...parent.identity,
                rngInitialStateHash: "e".repeat(64),
                rngAlgorithm: "fixture-rng",
                rngVersion: "fixture-rng-v1"
            }
        };
        const wrongBuildSource: PlaytestEpisode = {
            ...sourceEpisode,
            episodeId: "ep-branch-wrong-build",
            identity: { ...sourceEpisode.identity, buildSha: "f".repeat(40) }
        };
        const storedEpisodes = [sourceEpisode, wrongBuildSource];
        let capturedInput: {
            reference: { sha256: string };
            bytes: Uint8Array;
        } | null = null;
        let capturedBranchOptions: PlaytestEpisodeRunOptions["branch"];
        let isStallNextBranch = false;
        const mockRepository: PlaytestingRepositoryOps = {
            getBatch: async () => null,
            listBatches: async (filter) => {
                const latest = new Map<string, PlaytestBatch>();
                for (const batch of insertedBatches) {
                    const current = latest.get(batch.batchId);
                    if (!current || current.revision < batch.revision) {
                        latest.set(batch.batchId, batch);
                    }
                }
                const rows = latest
                    .values()
                    .filter(
                        (batch) =>
                            batch.workspaceId === filter.workspaceId &&
                            (filter.status === undefined || batch.status === filter.status) &&
                            (filter.buildSha === undefined || batch.buildSha === filter.buildSha)
                    )
                    .toArray();
                return { rows, total: rows.length, nextCursor: null };
            },
            listEpisodes: async (filter) => {
                const rows = [...storedEpisodes, ...insertedEpisodes].filter(
                    (episode) =>
                        episode.identity.workspaceId === filter.workspaceId && (filter.batchId === undefined || episode.batchId === filter.batchId)
                );
                return { rows, total: rows.length, nextCursor: null };
            },
            listFindings: async () => ({ rows: [], total: 0, nextCursor: null }),
            listComparisons: async () => ({ rows: [], total: 0, nextCursor: null }),
            listBenchmarks: async () => ({ rows: [], total: 0, nextCursor: null }),
            listExperiments: async () => ({ rows: [], total: 0, nextCursor: null }),
            listHumanStudies: async () => ({ rows: [], total: 0, nextCursor: null }),
            getEpisode: async (workspaceId, episodeId) =>
                [...storedEpisodes, ...insertedEpisodes].find(
                    (episode) => episode.identity.workspaceId === workspaceId && episode.episodeId === episodeId
                ) ?? null,
            getLatestReviewForEpisode: async () => null,
            getLatestDiscoveryReviewForEpisode: async () => null,
            insertDiscoveryReview: async () => {},
            getFinding: async () => null,
            getLatestFindingByFingerprint: async () => null,
            getLatestReview: async () => null,
            getLatestComparison: async () => null,
            insertComparison: async () => {},
            insertBatch: async (batch) => {
                insertedBatches.push(batch);
            },
            insertEpisode: async (episode) => {
                insertedEpisodes.push(episode);
            },
            insertCrossSessionSynthesis: async () => {},
            getCrossSessionSynthesisForAnalysis: async () => null,
            listCrossSessionSyntheses: async () => ({
                rows: [],
                total: 0,
                nextCursor: null
            }),
            insertReview: async () => {},
            insertFinding: async () => {}
        };
        const server = createTestPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE_ID,
                    role: currentRole,
                    actor: "branch-operator"
                })
            },
            artifactStoreForWorkspace: () => artifacts,
            approvalRepository: approvalRepository,
            playtestRepository: mockRepository,
            readWorkspaceCatalog: enabledWorkspaceCatalog(),
            prepareSandboxHandler: fixturePreparedSandbox,
            launchSandboxHandler: async (_prepared, launchOptions) => {
                capturedInput = launchOptions?.inputArtifacts?.[0] ?? null;
                return fixtureSandbox("branch-fixture");
            },
            runEpisodeHandler: async (options) => {
                capturedBranchOptions = options.branch;
                assert.ok(options.branch);
                if (isStallNextBranch) {
                    isStallNextBranch = false;
                    await new Promise<void>((resolve) => {
                        if (options.signal?.aborted) {
                            resolve();
                        } else {
                            options.signal?.addEventListener("abort", () => resolve(), {
                                once: true
                            });
                        }
                    });
                }
                const episodeStatus = options.signal?.aborted ? "cancelled" : "completed";
                const snapshot = artifacts.writeArtifact({
                    mediaType: "application/vnd.fixture.snapshot",
                    bytes: new TextEncoder().encode("persisted synthetic snapshot")
                }).reference;
                const trace = artifacts.writeWindow({
                    entries: [
                        {
                            step: 0,
                            executed: true,
                            selectedActionId: options.branch.manifest.alternativeActionId,
                            checkpoint: options.branch.manifest.parentCheckpoint
                        }
                    ]
                }).reference;
                const episode = episodeForRun(
                    {
                        approval: options.approval,
                        build: options.build,
                        repository: options.repository,
                        batchId: options.batchId,
                        assignmentId: options.assignmentId,
                        scenarioId: options.scenarioId,
                        scenarioFamily: options.scenarioFamily,
                        seed: options.seed,
                        policy: options.policy,
                        observationContract: options.observationContract,
                        runtimeVersion: options.runtimeVersion,
                        environmentHash: options.environmentHash
                    },
                    episodeStatus
                );
                const parentIdentity = options.branch.parentEpisode.identity;
                return {
                    capabilities: capabilitiesForRun(options),
                    episode: {
                        ...episode,
                        episodeId: "ep-branch-" + options.batchId,
                        trace: { kind: "replay-segment", id: trace.artifactId },
                        stepCount: 1,
                        identity: {
                            ...episode.identity,
                            rngInitialStateHash: parentIdentity.rngInitialStateHash,
                            rngAlgorithm: parentIdentity.rngAlgorithm,
                            rngVersion: parentIdentity.rngVersion
                        },
                        branchLineage: {
                            ...options.branch.manifest,
                            replayTransitionHash: "d".repeat(64),
                            snapshotArtifact: snapshot,
                            snapshotIntegrityHash: snapshot.sha256,
                            forkStateHash: options.branch.manifest.parentCheckpoint.stateHash,
                            forkRngCheckpoint: options.branch.manifest.parentCheckpoint.rngCheckpoint,
                            continuationPolicyId: options.policy.id,
                            continuationPolicyVersion: options.policy.version
                        }
                    },
                    steps: [],
                    traceReference: trace,
                    sandboxResult: null,
                    failure: null,
                    loopDetectedAtStep: null
                };
            }
        });

        const branchTool = (server as any)._registeredTools["playtest.branch"].handler;
        const request = {
            parentEpisodeId: sourceEpisode.episodeId,
            branchStep: 3,
            alternativeActionId: "cool-down",
            policy: "random",
            maxSteps: 2
        };
        const denied = await branchTool({ launchRequest: branchLaunch(request) });
        assert.equal(parsedMcpError(denied).code, "playtest_forbidden");

        currentRole = "playtester";
        const wrongBuild = await branchTool({
            launchRequest: branchLaunch({
                ...request,
                parentEpisodeId: wrongBuildSource.episodeId
            })
        });
        assert.equal(parsedMcpError(wrongBuild).code, "playtest_invalid_request");
        const unavailableAction = await branchTool({
            launchRequest: branchLaunch({
                ...request,
                alternativeActionId: "not-advertised"
            })
        });
        assert.equal(parsedMcpError(unavailableAction).code, "playtest_invalid_request");
        assert.equal(insertedBatches.length, 0);

        const started = await branchTool({ launchRequest: branchLaunch(request) });
        assert.equal(started.isError, undefined);
        const batchId = JSON.parse(started.content[0].text).batchId as string;
        const terminal = await (server as any)._registeredTools["playtest.wait"].handler({
            batchId,
            waitMs: 5000
        });
        assert.equal(JSON.parse(terminal.content[0].text).status, "completed");

        assert.equal(capturedBranchOptions?.manifest.branchStep, 3);
        assert.equal(capturedBranchOptions?.manifest.parentEpisodeId, sourceEpisode.episodeId);
        assert.equal(capturedBranchOptions?.manifest.alternativeActionId, "cool-down");
        const mountedInput = capturedInput as {
            reference: { sha256: string };
            bytes: Uint8Array;
        } | null;
        assert.ok(mountedInput);
        assert.equal(mountedInput.reference.sha256, sourceTrace.reference.sha256);
        assert.deepEqual(mountedInput.bytes, artifacts.readWindow(sourceTrace.reference).bytes);
        assert.equal(insertedEpisodes.length, 1);
        const child = insertedEpisodes[0]!;
        assert.equal(child.branchLineage?.parentEpisodeId, sourceEpisode.episodeId);
        assert.equal(child.branchLineage?.parentTrace.sha256, sourceTrace.reference.sha256);
        assert.equal(child.branchLineage?.alternativeActionId, "cool-down");
        assert.equal(child.branchLineage?.rngPolicy, "same-stream");
        assert.ok(child.branchLineage?.snapshotArtifact);
        const batch = insertedBatches.at(-1)!;
        assert.equal(batch.assignmentInventory.status, "frozen");
        if (batch.assignmentInventory.status === "frozen") {
            const assignment = batch.assignmentInventory.manifest.assignments[0]!;
            assert.equal(assignment.maxSteps, 5);
            assert.equal(assignment.branch?.parentEpisodeId, sourceEpisode.episodeId);
            assert.equal(assignment.branch?.branchStep, 3);
        }

        const overBudget = await branchTool({
            launchRequest: branchLaunch({ ...request, maxSteps: 48 })
        });
        assert.equal(parsedMcpError(overBudget).code, "playtest_invalid_request");
        assert.equal(insertedBatches.length, 2);

        isStallNextBranch = true;
        const cancelStart = await server.playtestRunControl.startRun(
            {
                workspaceId: WORKSPACE_ID,
                role: "playtester",
                actor: "branch-operator"
            },
            branchLaunch(request)
        );
        const cancelBatchId = cancelStart.batchId;
        const immediate = await (server as any)._registeredTools["playtest.wait"].handler({
            batchId: cancelBatchId,
            waitMs: 0
        });
        assert.equal(JSON.parse(immediate.content[0].text).status, "running", immediate.content[0].text);
        const cancelActive = await waitForActiveRun(server);
        assert.equal(cancelActive.batchId, cancelBatchId);
        const waitController = new AbortController();
        const disconnectedWait = server.playtestRunControl.waitForRun(
            { workspaceId: WORKSPACE_ID, role: "playtester", actor: "branch-operator" },
            WORKSPACE_ID,
            cancelBatchId,
            30_000,
            waitController.signal
        );
        waitController.abort();
        assert.equal((await disconnectedWait).status, "running", "disconnect stops waiting without cancelling the accepted run");
        const cancellation = await (server as any)._registeredTools["playtest.cancel"].handler({
            batchId: cancelBatchId
        });
        assert.equal(JSON.parse(cancellation.content[0].text).cancellationRequested, true);
        const cancelledStatus = await (server as any)._registeredTools["playtest.wait"].handler({
            batchId: cancelBatchId,
            waitMs: 5000
        });
        assert.equal(JSON.parse(cancelledStatus.content[0].text).status, "cancelled");

        isStallNextBranch = true;
        const revokeStart = await branchTool({
            launchRequest: branchLaunch(request)
        });
        const revokeBatchId = JSON.parse(revokeStart.content[0].text).batchId as string;
        const revokeActive = await waitForActiveRun(server);
        assert.equal(revokeActive.batchId, revokeBatchId);
        const activeApproval = approvalRepository.read(WORKSPACE_ID)!;
        approvalRepository.revoke(
            WORKSPACE_ID,
            activeApproval.approvalId,
            activeApproval.revision,
            new Date().toISOString(),
            "fixture-operator",
            "branch-revocation-test"
        );
        const revokedStatus = await (server as any)._registeredTools["playtest.wait"].handler({
            batchId: revokeBatchId,
            waitMs: 5000
        });
        const revokedRun = JSON.parse(revokedStatus.content[0].text);
        assert.equal(revokedRun.status, "cancelled");
        assert.equal(revokedRun.cancellationReason, "approval-revoked");
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("analyst status can restore persisted cross-session syntheses without task memory", async () => {
    const synthesis = {
        schema: PLAYTESTS_CROSS_SESSION_SYNTHESIS_SCHEMA,
        synthesisId: "synthesis-restored-1",
        version: 1 as const,
        analysisId: "analysis-restored-1",
        workspaceId: WORKSPACE_ID,
        authorRole: "playtest-analyst" as const,
        authorId: "analyst-1",
        modelId: null,
        modelRevision: null,
        promptHash: null,
        generatedAt: "2026-10-14T12:00:00.000Z",
        status: "hypothesis" as const,
        summary: "The warning recurs before progress stops.",
        packetEligibleEpisodeIds: ["episode-1", "episode-2"],
        contributors: [
            { episodeId: "episode-1", batchId: "batch-1", packetId: "packet-1" },
            { episodeId: "episode-2", batchId: "batch-2", packetId: "packet-2" }
        ],
        metricAggregation: {
            schema: PLAYTESTS_CROSS_SESSION_METRIC_AGGREGATION_SCHEMA,
            workspaceId: WORKSPACE_ID,
            analysisId: "analysis-restored-1",
            status: "no-applicable-metrics",
            method: "ratio-of-sums-within-identical-stratum-v1",
            sourcePackets: [
                { episodeId: "episode-1", batchId: "batch-1", packetId: "packet-1" },
                { episodeId: "episode-2", batchId: "batch-2", packetId: "packet-2" }
            ],
            rows: [],
            omittedMetrics: [],
            reason: "no-applicable-metric-rows"
        },
        claims: [
            {
                kind: "pattern" as const,
                text: "The same warning precedes no progress in both sessions.",
                evidenceRefs: [
                    {
                        episodeId: "episode-1",
                        packetId: "packet-1",
                        locator: { kind: "event" as const, id: "event-1", step: 2 }
                    },
                    {
                        episodeId: "episode-2",
                        packetId: "packet-2",
                        locator: { kind: "event" as const, id: "event-2", step: 2 }
                    }
                ]
            }
        ],
        experiments: []
    };
    let requestedWorkspaceId: string | null = null;
    const repository = {
        listCrossSessionSyntheses: async (workspaceId: string, options: { readonly limit?: number }) => {
            requestedWorkspaceId = workspaceId;
            assert.equal(options.limit, 20);
            return { rows: [synthesis], total: 1, nextCursor: null };
        }
    } as unknown as PlaytestingRepositoryOps;
    const owner = createPlaytestRunControl({
        artifactStoreForWorkspace: () => new PlaytestArtifactStore({ workspaceId: WORKSPACE_ID }),
        playtestRepository: repository,
        readWorkspaceCatalog: enabledWorkspaceCatalog()
    });

    const status = await owner.listAnalystReviewRuns({ workspaceId: WORKSPACE_ID, role: "operator", actor: "console-operator" }, WORKSPACE_ID);
    assert.equal(requestedWorkspaceId, WORKSPACE_ID);
    assert.deepEqual(status.runs, []);
    assert.deepEqual(status.syntheses, [synthesis]);
});

test("playtest MCP server: submitReview validates evidence against the real stored index and enforces analyst role", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-test-");
    const artifactsDirectory = path.join(temporaryRoot, "artifacts");
    mkdirSync(artifactsDirectory, { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: artifactsDirectory
    });
    const approvalRepository = new WorkspacePlaytestApprovalRepository(path.join(temporaryRoot, "approvals"));

    try {
        let currentRole = "playtester";
        let selectedEpisodeIds: readonly string[] = [];
        const analysisId = "analysis-cross-session-1";
        const insertedSyntheses: PlaytestCrossSessionSynthesis[] = [];
        const insertedReviews: PlaytestSessionReview[] = [];
        const insertedFindings: PlaytestFinding[] = [];
        const existingFindingOverrides = new Map<string, PlaytestFinding>();
        let isFailReceiptWrite = false;
        let failFindingTitle: string | null = null;
        let isPeerFindingPersisted = false;
        let releaseFindingFailure: (() => void) | null = null;

        // Write a real trace artifact for the episode so the known-evidence
        // index can be built from the actual persisted record, not from
        // whatever the caller claims.
        const traceSteps: PlaytestEvidenceTraceStep[] = Array.from({ length: 3 }, (_, step) => ({
            step,
            phaseId: "fixture-phase",
            revisionBefore: step,
            revisionAfter: step + 1,
            observationVisibility: "structured",
            visibleObservation: { step, player: { visible: true } },
            legalActionIds: ["jump", "wait"],
            selectedActionId: "jump",
            preActionPrediction: null,
            authoritativeOutcome: null,
            events: [
                {
                    eventId: `evt-real-${String(step + 1)}`,
                    type: "collision",
                    phaseId: "fixture-phase",
                    revision: step + 1
                }
            ],
            frameRefs: []
        }));
        const traceWrite = artifacts.writeWindow({ entries: traceSteps });

        const realEpisode: AdapterEpisodeForTest = {
            schema: PLAYTESTS_EPISODE_SCHEMA,
            episodeId: "ep-1",
            revision: 1,
            batchId: "batch-1",
            assignmentId: "a-0001",
            branchLineage: null,
            executionProvenance: adapterExecutionProvenance(WORKSPACE_ID, "a".repeat(40)),
            playerDebrief: {
                schema: "autodev-playtest-player-debrief-v1",
                status: "not-applicable",
                reason: "non-reflective-policy"
            },
            identity: {
                workspaceId: WORKSPACE_ID,
                repository: WORKSPACE_ID,
                buildSha: "a".repeat(40),
                gameBuild: "build-1",
                scenarioId: "tutorial",
                configHash: "b".repeat(64),
                seed: "seed-1",
                rngInitialStateHash: null,
                rngAlgorithm: null,
                rngVersion: null,
                policyId: "random",
                policyVersion: "v1",
                modelId: null,
                modelRevision: null,
                observationSchemaHash: "b".repeat(64),
                actionSchemaHash: "b".repeat(64),
                eventSchemaHash: "b".repeat(64),
                protocolVersion: 1,
                runtimeVersion: "1.0.0",
                environmentHash: "b".repeat(64)
            },
            scenarioFamily: "tutorial-family",
            policyCohort: "random",
            strategy: "random",
            status: "completed",
            termination: { reason: "game-terminal", step: 2 },
            outcome: "win",
            outcomeMetrics: {},
            completionCounts: {
                assigned: 1,
                started: 1,
                completed: 1,
                crashed: 0,
                infrastructureFailed: 0,
                cancelled: 0,
                budgetTruncated: 0,
                reviewed: 0,
                eligible: 1
            },
            replayStatus: "trace-replayable",
            trace: { kind: "replay-segment", id: traceWrite.reference.artifactId },
            frames: [],
            stepCount: 3,
            metrics: [],
            findingIds: [],
            assignedAt: new Date().toISOString(),
            startedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            simulationWallMs: 1,
            logicalTicks: 1,
            policyInferenceMs: 1,
            nativeDurationMs: null,
            completeness: "complete",
            missingReasons: []
        };

        const anomalyMetric = (estimate: number): PlaytestEpisode["metrics"][number] => ({
            metricId: "anomaly",
            metricVersion: 1,
            phaseId: null,
            numerator: estimate,
            denominator: 1,
            opportunityCount: 1,
            coverage: 1,
            unit: "fixture-score",
            estimate,
            missing: 0,
            missingReasons: [],
            independentUnits: 1,
            provenance: {
                workspaceId: WORKSPACE_ID,
                buildSha: realEpisode.identity.buildSha,
                evaluatorHash: "f".repeat(64),
                rubricHash: "f".repeat(64),
                measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
                generatedAt: realEpisode.assignedAt
            },
            notes: "Synthetic discovery signal for selection-boundary testing."
        });
        const episodeOne: AdapterEpisodeForTest = {
            ...realEpisode,
            metrics: [anomalyMetric(1)]
        };
        const episodeTwo: AdapterEpisodeForTest = {
            ...realEpisode,
            episodeId: "ep-2",
            assignmentId: "a-0002",
            branchLineage: null,
            identity: { ...realEpisode.identity, seed: "seed-2" },
            metrics: [anomalyMetric(0)]
        };

        const assignmentManifestBase = {
            schema: PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
            mode: "adapter-accelerated",
            batchId: "batch-1",
            workspaceId: WORKSPACE_ID,
            buildSha: realEpisode.identity.buildSha,
            configHash: realEpisode.identity.configHash,
            rubricHash: "f".repeat(64),
            approvalRevision: 1,
            createdAt: realEpisode.assignedAt,
            assignments: [
                {
                    assignmentId: "a-0001",
                    scenarioId: realEpisode.identity.scenarioId,
                    scenarioFamily: realEpisode.scenarioFamily,
                    policyId: realEpisode.identity.policyId,
                    policyVersion: realEpisode.identity.policyVersion,
                    cohort: realEpisode.policyCohort,
                    seed: realEpisode.identity.seed,
                    maxSteps: 50
                },
                {
                    assignmentId: "a-0002",
                    scenarioId: episodeTwo.identity.scenarioId,
                    scenarioFamily: episodeTwo.scenarioFamily,
                    policyId: episodeTwo.identity.policyId,
                    policyVersion: episodeTwo.identity.policyVersion,
                    cohort: episodeTwo.policyCohort,
                    seed: episodeTwo.identity.seed,
                    maxSteps: 50
                }
            ]
        } as const;
        const assignmentManifest = {
            ...assignmentManifestBase,
            contentHash: createHash("sha256").update(playtestAssignmentManifestHashInput(assignmentManifestBase)).digest("hex")
        };
        const reviewSelection = selectPlaytestBatchReviews({
            inventoryHash: assignmentManifest.contentHash,
            maxReviewedSessions: 9,
            critiqueBudget: 9,
            surveillanceSessions: 0,
            discoverySessions: 2,
            discoverySignal: {
                metricId: "anomaly",
                version: 1,
                direction: "higher-first"
            },
            candidates: [
                {
                    assignmentId: "a-0001",
                    episodeId: episodeOne.episodeId,
                    policyId: episodeOne.identity.policyId,
                    scenarioId: episodeOne.identity.scenarioId,
                    outcomeKey: playtestReviewOutcomeKey("completed", episodeOne.outcome),
                    metrics: episodeOne.metrics
                },
                {
                    assignmentId: "a-0002",
                    episodeId: episodeTwo.episodeId,
                    policyId: episodeTwo.identity.policyId,
                    scenarioId: episodeTwo.identity.scenarioId,
                    outcomeKey: playtestReviewOutcomeKey("completed", episodeTwo.outcome),
                    metrics: episodeTwo.metrics
                }
            ],
            unreviewableAssignments: 0,
            selectedAt: realEpisode.assignedAt
        });
        const coverageManifest = makeCoverageManifest({
            rubricHash: "f".repeat(64),
            assignmentManifestHash: assignmentManifest.contentHash,
            mode: "headless",
            generatedAt: realEpisode.assignedAt,
            batchId: assignmentManifest.batchId,
            workspaceId: assignmentManifest.workspaceId,
            buildSha: assignmentManifest.buildSha,
            plan: [
                {
                    coverageMetricId: "anomaly",
                    metricVersion: 1,
                    mechanicKey: "fixture-anomaly",
                    phaseId: "fixture-phase",
                    scenarioFamily: realEpisode.scenarioFamily,
                    cohort: realEpisode.policyCohort,
                    policy: realEpisode.identity.policyId,
                    modality: "headless",
                    analysisUnit: "episode",
                    requiredOpportunities: 1,
                    requiredIndependentUnits: 1,
                    unsupportedReason: null
                }
            ],
            assignments: assignmentManifest.assignments,
            episodes: [episodeOne, episodeTwo]
        });
        const reviewDimensionRubric: PlaytestDimensionRubric = {
            dimensionId: "collision-agency",
            version: 1,
            unit: "episode",
            indicator: "anomaly@1",
            modality: "headless",
            minExposure: 1,
            minIndependentUnits: 1,
            scoreBands: [
                { score: 0, equals: 0 },
                { score: 1, greaterThan: 0, atMost: 0.25 },
                { score: 2, greaterThan: 0.25, atMost: 0.5 },
                { score: 3, greaterThan: 0.5, atMost: 0.75 },
                { score: 4, greaterThan: 0.75, atMost: 1 }
            ],
            counterexample: "A safe alternative avoids collision without lost progress.",
            evidenceChecklist: ["legal alternative observed", "source collision event"],
            insufficient: "null",
            humanOutcomeMapping: null
        };
        const unsupportedVisualRubric: PlaytestDimensionRubric = {
            ...reviewDimensionRubric,
            dimensionId: "visual-clarity",
            indicator: "visual-clarity@1",
            modality: "native-visual"
        };
        const packet = buildPlaytestEvidencePacket({
            packetId: "packet-ep-1",
            episode: episodeOne,
            assignment: assignmentManifest.assignments[0],
            registry: fixturePlaytestMetricRegistry(WORKSPACE_ID, "anomaly", [reviewDimensionRubric, unsupportedVisualRubric]),
            coverageManifest,
            crossSessionCandidates: [
                {
                    episode: episodeTwo,
                    assignment: assignmentManifest.assignments[1]!
                }
            ],
            crossSessionSelectionSeed: "cross-session-fixture-seed-v1",
            crossSessionInventoryHash: createHash("sha256")
                .update(
                    playtestCrossSessionInventoryHashInput([
                        {
                            episode: episodeTwo,
                            assignment: assignmentManifest.assignments[1]!
                        }
                    ])
                )
                .digest("hex"),
            rubricHash: "f".repeat(64),
            measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
            traceHash: traceWrite.reference.sha256,
            traceSteps,
            frameHashes: {},
            modelId: null,
            modelRevision: null,
            promptHash: null,
            tokenBudget: 32_768,
            generatedAt: realEpisode.assignedAt
        });
        assertPlaytestEvidencePacket(packet);
        const packetArtifact = artifacts.writeArtifact({
            mediaType: PLAYTESTS_EVIDENCE_PACKET_MEDIA_TYPE,
            bytes: new TextEncoder().encode(JSON.stringify(packet))
        }).reference;
        const packetTwo = buildPlaytestEvidencePacket({
            packetId: "packet-ep-2",
            episode: episodeTwo,
            assignment: assignmentManifest.assignments[1],
            registry: fixturePlaytestMetricRegistry(WORKSPACE_ID, "anomaly", [reviewDimensionRubric, unsupportedVisualRubric]),
            coverageManifest,
            crossSessionCandidates: [{ episode: episodeOne, assignment: assignmentManifest.assignments[0]! }],
            crossSessionSelectionSeed: "cross-session-fixture-seed-v2",
            crossSessionInventoryHash: createHash("sha256")
                .update(
                    playtestCrossSessionInventoryHashInput([
                        {
                            episode: episodeOne,
                            assignment: assignmentManifest.assignments[0]!
                        }
                    ])
                )
                .digest("hex"),
            rubricHash: "f".repeat(64),
            measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
            traceHash: traceWrite.reference.sha256,
            traceSteps,
            frameHashes: {},
            modelId: null,
            modelRevision: null,
            promptHash: null,
            tokenBudget: 32_768,
            generatedAt: realEpisode.assignedAt
        });
        assertPlaytestEvidencePacket(packetTwo);
        const packetTwoArtifact = artifacts.writeArtifact({
            mediaType: PLAYTESTS_EVIDENCE_PACKET_MEDIA_TYPE,
            bytes: new TextEncoder().encode(JSON.stringify(packetTwo))
        }).reference;
        const metricAggregation = aggregatePlaytestCrossSessionMetrics({
            workspaceId: WORKSPACE_ID,
            analysisId,
            packets: [
                {
                    episodeId: episodeOne.episodeId,
                    batchId: episodeOne.batchId,
                    packet
                },
                {
                    episodeId: episodeTwo.episodeId,
                    batchId: episodeTwo.batchId,
                    packet: packetTwo
                }
            ]
        });
        selectedEpisodeIds = [episodeOne.episodeId, "ep-does-not-exist"];
        let storedBatch: PlaytestAdapterBatch = {
            schema: PLAYTESTS_BATCH_SCHEMA,
            executionMode: "adapter-accelerated",
            batchId: "batch-1",
            revision: 1,
            workspaceId: WORKSPACE_ID,
            repository: WORKSPACE_ID,
            buildSha: realEpisode.identity.buildSha,
            gameBuild: realEpisode.identity.gameBuild,
            configHash: realEpisode.identity.configHash,
            rubricHash: "f".repeat(64),
            actionSchemaHash: realEpisode.identity.actionSchemaHash,
            observationSchemaHash: realEpisode.identity.observationSchemaHash,
            eventSchemaHash: realEpisode.identity.eventSchemaHash,
            measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
            protocolVersion: 1,
            policyIds: [realEpisode.identity.policyId],
            cohortIds: [realEpisode.policyCohort],
            scenarioIds: [realEpisode.identity.scenarioId],
            assignmentInventory: { status: "frozen", manifest: assignmentManifest },
            coverageManifest,
            reviewPackets: [
                {
                    status: "prepared",
                    packetId: packet.packetId,
                    assignmentId: "a-0001",
                    episodeId: episodeOne.episodeId,
                    artifact: packetArtifact,
                    failureReason: null,
                    createdAt: realEpisode.assignedAt
                },
                {
                    status: "prepared",
                    packetId: packetTwo.packetId,
                    assignmentId: "a-0002",
                    episodeId: episodeTwo.episodeId,
                    artifact: packetTwoArtifact,
                    failureReason: null,
                    createdAt: realEpisode.assignedAt
                }
            ],
            reviewSelection,
            unobservedAssignments: [],
            reviewReceipts: [],
            status: "completed",
            cancellationReason: null,
            failureReason: null,
            counts: {
                ...realEpisode.completionCounts,
                assigned: 2,
                started: 2,
                completed: 2,
                eligible: 2
            },
            budget: {
                assignedEpisodes: 2,
                maxStepsPerEpisode: 50,
                wallTimeMs: 60_000,
                critiqueBudget: 9,
                actualCritiques: 0
            },
            startedAt: realEpisode.startedAt,
            completedAt: realEpisode.completedAt,
            createdAt: realEpisode.assignedAt,
            provenance: {
                workspaceId: WORKSPACE_ID,
                buildSha: realEpisode.identity.buildSha,
                measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
                generatedAt: realEpisode.assignedAt
            },
            evaluationIds: [],
            spanIds: []
        };

        const mockRepository: PlaytestingRepositoryOps = {
            getBatch: async (_workspaceId, batchId) => (batchId === storedBatch.batchId ? storedBatch : null),
            listBatches: async () => ({ rows: [], total: 0, nextCursor: null }),
            listEpisodes: async () => ({ rows: [], total: 0, nextCursor: null }),
            listFindings: async () => ({
                rows: insertedFindings,
                total: insertedFindings.length,
                nextCursor: null
            }),
            listComparisons: async () => ({ rows: [], total: 0, nextCursor: null }),
            listBenchmarks: async () => ({ rows: [], total: 0, nextCursor: null }),
            listExperiments: async () => ({ rows: [], total: 0, nextCursor: null }),
            listHumanStudies: async () => ({ rows: [], total: 0, nextCursor: null }),
            getEpisode: async (_ws, epId) => (epId === episodeOne.episodeId ? episodeOne : epId === episodeTwo.episodeId ? episodeTwo : null),
            getLatestReviewForEpisode: async () => insertedReviews[0] ?? null,
            getLatestDiscoveryReviewForEpisode: async () => null,
            insertDiscoveryReview: async () => {},
            getFinding: async (_ws, findingId) => insertedFindings.find((finding) => finding.findingId === findingId) ?? null,
            getLatestFindingByFingerprint: async (_ws, fingerprint) =>
                existingFindingOverrides.get(fingerprint) ??
                [...insertedFindings].filter((finding) => finding.fingerprint === fingerprint).sort((a, b) => b.version - a.version)[0] ??
                null,
            getLatestReview: async (_ws, _episodeId, reviewId) => insertedReviews.find((review) => review.reviewId === reviewId) ?? null,
            getLatestComparison: async () => null,
            insertComparison: async () => {},
            insertBatch: async (batch) => {
                const latestReceipt = batch.reviewReceipts.at(-1);
                const existingReceipt = latestReceipt
                    ? storedBatch.reviewReceipts.find((receipt) => receipt.reviewId === latestReceipt.reviewId)
                    : undefined;
                if (isFailReceiptWrite && latestReceipt?.status === "persisted" && existingReceipt?.status !== "persisted") {
                    isFailReceiptWrite = false;
                    throw new Error("Simulated batch receipt persistence failure.");
                }
                if (batch.executionMode !== "adapter-accelerated") {
                    assert.fail("This fixture repository only stores adapter batches.");
                }
                storedBatch = batch;
            },
            insertEpisode: async () => {},
            insertCrossSessionSynthesis: async (synthesis) => {
                insertedSyntheses.push(synthesis);
            },
            getCrossSessionSynthesisForAnalysis: async (_workspaceId, taskId) =>
                insertedSyntheses.find((synthesis) => synthesis.analysisId === taskId) ?? null,
            listCrossSessionSyntheses: async () => ({
                rows: insertedSyntheses,
                total: insertedSyntheses.length,
                nextCursor: null
            }),
            insertReview: async (review) => {
                insertedReviews.push(review);
            },
            insertFinding: async (_ws, finding) => {
                if (finding.title === failFindingTitle) {
                    failFindingTitle = null;
                    if (!isPeerFindingPersisted) {
                        const { promise, resolve } = Promise.withResolvers<void>();
                        releaseFindingFailure = resolve;
                        await promise;
                    }
                    throw new Error("Simulated finding persistence failure.");
                }
                insertedFindings.push(finding);
                isPeerFindingPersisted = true;
                const release = releaseFindingFailure;
                releaseFindingFailure = null;
                release?.();
            }
        };

        const server = createTestPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE_ID,
                    role: currentRole,
                    actor: "analyst-1",
                    selectedEpisodeIds,
                    ...(analysisId !== undefined && { analysisId }),
                    ...(metricAggregation !== undefined && { metricAggregation })
                })
            },
            artifactStoreForWorkspace: () => artifacts,
            approvalRepository: approvalRepository,
            playtestRepository: mockRepository,
            playtestRunControl: null
        });

        const runnerPacket = await (server as any)._registeredTools["playtest.prepareReview"].handler({ episodeId: episodeOne.episodeId });
        assert.equal(parsedMcpError(runnerPacket).code, "playtest_forbidden");
        currentRole = "playtest-analyst";
        const preparedPacket = await (server as any)._registeredTools["playtest.prepareReview"].handler({ episodeId: episodeOne.episodeId });
        assert.equal(preparedPacket.isError, undefined);
        const preparedPayload = JSON.parse(preparedPacket.content[0].text);
        assert.equal(preparedPayload.packet.packetId, packet.packetId);
        assert.equal(preparedPayload.packetArtifact.sha256, packetArtifact.sha256);
        assert.equal(preparedPayload.packet.crossSessionContext.status, "included");
        assert.deepEqual(
            preparedPayload.packet.crossSessionContext.sessions.map((sibling: { episodeId: string }) => sibling.episodeId),
            [episodeTwo.episodeId]
        );
        const analystCrossSession = await (server as any)._registeredTools["playtest.prepareCrossSessionReview"].handler({
            episodeIds: [episodeOne.episodeId, episodeTwo.episodeId]
        });
        assert.equal(parsedMcpError(analystCrossSession).code, "playtest_forbidden");
        const unselectedPacket = await (server as any)._registeredTools["playtest.prepareReview"].handler({ episodeId: episodeTwo.episodeId });
        assert.equal(parsedMcpError(unselectedPacket).code, "playtest_forbidden");
        selectedEpisodeIds = [episodeOne.episodeId, episodeTwo.episodeId];
        assert.doesNotThrow(() => assertPlaytestCrossSessionMetricAggregation(metricAggregation, WORKSPACE_ID, analysisId, selectedEpisodeIds));
        const synthesisTool = (server as any)._registeredTools["playtest.submitCrossSessionSynthesis"];
        const synthesisInput = {
            summary: "Both sessions show the same warning before progress stops.",
            claims: [
                {
                    kind: "pattern",
                    text: "The warning precedes a no-progress action in both packets.",
                    evidenceRefs: [
                        {
                            episodeId: episodeOne.episodeId,
                            packetId: packet.packetId,
                            locator: { kind: "event", id: "evt-real-1", step: 0 }
                        },
                        {
                            episodeId: episodeTwo.episodeId,
                            packetId: packetTwo.packetId,
                            locator: { kind: "event", id: "evt-real-2", step: 1 }
                        }
                    ]
                }
            ],
            experiments: []
        };
        const synthesisBeforeSecondPacketRead = await synthesisTool.handler(synthesisInput);
        assert.equal(parsedMcpError(synthesisBeforeSecondPacketRead).code, "playtest_forbidden");
        const secondPreparedPacket = await (server as any)._registeredTools["playtest.prepareReview"].handler({ episodeId: episodeTwo.episodeId });
        assert.equal(secondPreparedPacket.isError, undefined);
        assert.equal(JSON.parse(secondPreparedPacket.content[0].text).packet.packetId, packetTwo.packetId);

        const synthesisClaim = synthesisInput.claims[0]!;
        const wrongPacketSynthesis = await synthesisTool.handler({
            ...synthesisInput,
            claims: [
                {
                    ...synthesisClaim,
                    evidenceRefs: [
                        synthesisClaim.evidenceRefs[0]!,
                        {
                            ...synthesisClaim.evidenceRefs[1]!,
                            packetId: packet.packetId
                        }
                    ]
                }
            ]
        });
        assert.equal(parsedMcpError(wrongPacketSynthesis).code, "playtest_forbidden");
        assert.equal(insertedSyntheses.length, 0);
        const submittedSynthesis = await synthesisTool.handler(synthesisInput);
        assert.equal(submittedSynthesis.isError, undefined, submittedSynthesis.content[0]?.text);
        const submittedSynthesisPayload = JSON.parse(submittedSynthesis.content[0].text);
        assert.equal(submittedSynthesisPayload.status, "hypothesis");
        assert.deepEqual(submittedSynthesisPayload.metricAggregation, metricAggregation);
        assert.deepEqual(
            submittedSynthesisPayload.contributors.map((contributor: { episodeId: string }) => contributor.episodeId),
            [episodeOne.episodeId, episodeTwo.episodeId]
        );
        const retrySynthesis = await synthesisTool.handler(synthesisInput);
        assert.equal(retrySynthesis.isError, undefined);
        assert.equal(insertedSyntheses.length, 1);
        assert.equal(insertedSyntheses[0]?.analysisId, "analysis-cross-session-1");
        selectedEpisodeIds = [episodeOne.episodeId, "ep-does-not-exist"];
        const packetArguments = {
            packetId: packet.packetId,
            packetArtifactId: packetArtifact.artifactId,
            packetSha256: packetArtifact.sha256
        };
        const submitReviewInputSchema = (server as any)._registeredTools["playtest.submitReview"].inputSchema;
        const locatorSchemaResult = await submitReviewInputSchema.safeParseAsync({
            ...packetArguments,
            episodeId: episodeOne.episodeId,
            chronologicalSummary: "Exact source step locator.",
            status: "hypothesis",
            observations: [
                {
                    text: "Observed",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                }
            ],
            interpretations: [
                {
                    text: "Interpreted",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                }
            ],
            alternativeExplanations: [],
            experiments: [],
            reportCompleteness: {
                crossSessionContext: {
                    status: "unavailable",
                    reason: "Only a session packet is available in this test."
                },
                alternatives: { status: "none-identified", reason: "No alternatives." },
                experiments: { status: "none-recommended", reason: "No experiment." },
                followUp: { status: "none", reason: "No follow-up." }
            },
            evidenceRefs: [
                {
                    kind: "event",
                    id: "evt-real-1",
                    step: 0,
                    revision: 1,
                    phaseId: "fixture-phase"
                }
            ],
            rubricHash: "f".repeat(64)
        });
        assert.equal(locatorSchemaResult.success, true);
        const incompleteReportInput = {
            ...packetArguments,
            episodeId: episodeOne.episodeId,
            chronologicalSummary: "Missing report completeness is not a complete review.",
            status: "hypothesis",
            observations: [
                {
                    text: "Observed",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                }
            ],
            interpretations: [
                {
                    text: "Interpreted",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                }
            ],
            alternativeExplanations: [],
            experiments: [],
            evidenceRefs: [{ kind: "event", id: "evt-real-1" }],
            rubricHash: "f".repeat(64)
        };
        assert.equal((await submitReviewInputSchema.safeParseAsync(incompleteReportInput)).success, false);
        const obsoleteLocatorFields = await submitReviewInputSchema.safeParseAsync({
            ...packetArguments,
            episodeId: episodeOne.episodeId,
            chronologicalSummary: "Obsolete locator spelling.",
            status: "hypothesis",
            observations: [
                {
                    text: "Observed",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                }
            ],
            interpretations: [
                {
                    text: "Interpreted",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                }
            ],
            alternativeExplanations: [],
            experiments: [],
            reportCompleteness: {
                crossSessionContext: {
                    status: "unavailable",
                    reason: "Only a session packet is available in this test."
                },
                alternatives: { status: "none-identified", reason: "No alternatives." },
                experiments: { status: "none-recommended", reason: "No experiment." },
                followUp: { status: "none", reason: "No follow-up." }
            },
            evidenceRefs: [{ kind: "event", id: "evt-real-1", stepIndex: 0 }],
            rubricHash: "f".repeat(64)
        });
        assert.equal(obsoleteLocatorFields.success, false);
        const submitReview = (input: Record<string, unknown>) =>
            (server as any)._registeredTools["playtest.submitReview"].handler({
                ...packetArguments,
                observations: [
                    {
                        text: "In the tutorial, jump emitted a collision in fixture-phase while wait was legal.",
                        evidenceRefs: [
                            {
                                kind: "episode",
                                id: String(input.episodeId ?? episodeOne.episodeId)
                            }
                        ]
                    }
                ],
                interpretations: [
                    {
                        text: "The collision after jump may reflect an agency issue while wait remained available.",
                        evidenceRefs: [
                            {
                                kind: "episode",
                                id: String(input.episodeId ?? episodeOne.episodeId)
                            }
                        ]
                    }
                ],
                alternativeExplanations: [],
                experiments: [],
                reportCompleteness: {
                    crossSessionContext: {
                        status: "unavailable",
                        reason: "The session packet contains no cross-session synthesis."
                    },
                    alternatives:
                        Array.isArray(input.alternativeExplanations) && input.alternativeExplanations.length > 0
                            ? { status: "provided" }
                            : {
                                  status: "none-identified",
                                  reason: "The tutorial packet records one collision and no second policy arm."
                              },
                    experiments:
                        Array.isArray(input.experiments) && input.experiments.length > 0
                            ? { status: "proposed" }
                            : {
                                  status: "none-recommended",
                                  reason: "The tutorial packet records one collision and no second policy arm to compare."
                              },
                    followUp: {
                        status: "proposed",
                        text: "Compare jump with wait in the tutorial before recommending a policy change."
                    }
                },
                ...input
            });

        const staleIdentity = buildPlaytestFindingIdentity({
            workspaceId: WORKSPACE_ID,
            mechanicKey: "stale-evidence-status",
            failureSignature: {
                events: ["collision"],
                action: "jump",
                witness: "preexisting-not-observed"
            },
            scope: {
                scenarioFamily: realEpisode.scenarioFamily,
                phase: null,
                modality: null
            }
        });
        const staleFingerprint = createHash("sha256").update(playtestFindingIdentityHashInput(staleIdentity)).digest("hex");
        existingFindingOverrides.set(staleFingerprint, {
            identity: staleIdentity,
            fingerprint: staleFingerprint,
            findingId: "finding-" + staleFingerprint,
            version: 1,
            title: "Prior not-observed record",
            description: "A source-owned record with no observations.",
            severity: "informational",
            status: "open",
            verificationStage: "not-yet-validated",
            evidenceStatus: "not observed",
            affectedEpisodes: null,
            totalEligibleEpisodes: null,
            affectedOpportunities: null,
            totalEligibleOpportunities: null,
            affectedCohorts: [realEpisode.policyCohort],
            evidenceRefs: [],
            experimentIds: [],
            issueRefs: [],
            lastVerifiedBuild: null,
            nextReviewAt: null
        });
        const forgedSiblingCitation = await submitReview({
            episodeId: episodeOne.episodeId,
            chronologicalSummary: "An unavailable sibling is not packet evidence.",
            status: "hypothesis",
            rubricHash: packet.rubricHash,
            evidenceRefs: [{ kind: "episode", id: episodeOne.episodeId }],
            reportCompleteness: {
                crossSessionContext: {
                    status: "available",
                    evidenceRefs: [{ kind: "episode", id: "not-in-packet" }]
                },
                alternatives: {
                    status: "none-identified",
                    reason: "No alternatives in this test."
                },
                experiments: {
                    status: "none-recommended",
                    reason: "No experiments in this test."
                },
                followUp: { status: "none", reason: "No follow-up in this test." }
            }
        });
        assert.equal(parsedMcpError(forgedSiblingCitation).code, "playtest_invalid_request");
        assert.equal(insertedReviews.length, 0);
        const partialFindingReview = await submitReview({
            episodeId: episodeOne.episodeId,
            chronologicalSummary: "One tutorial collision finding conflicts with a source-owned prior status.",
            status: "hypothesis",
            evidenceRefs: [
                { kind: "episode", id: episodeOne.episodeId },
                { kind: "event", id: "evt-real-1" },
                { kind: "event", id: "evt-real-2" }
            ],
            rubricHash: "f".repeat(64),
            dimensionEvidence: [
                {
                    dimensionId: "collision-agency",
                    rationale: "A wait action was visible as a legal alternative when the collision event was recorded.",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                }
            ],
            alternativeExplanations: ["The random policy may have selected an avoidable jump collision."],
            experiments: [
                {
                    hypothesis: "The collision is avoidable by choosing wait rather than jump in the tutorial.",
                    falsifier: "A same-seed wait still triggers collision in fixture-phase.",
                    metricId: "anomaly",
                    controls: ["same build", "same seed"],
                    budget: "one additional synthetic episode"
                }
            ],
            reportCompleteness: {
                crossSessionContext: {
                    status: "available",
                    evidenceRefs: [{ kind: "episode", id: episodeTwo.episodeId }]
                },
                alternatives: { status: "provided" },
                experiments: { status: "proposed" },
                followUp: {
                    status: "proposed",
                    text: "Compare same-seed wait with jump in the tutorial before attributing the collision to the game."
                }
            },
            findings: [
                {
                    identity: {
                        mechanicKey: "stale-evidence-status",
                        failureSignature: {
                            action: "jump",
                            witness: "preexisting-not-observed"
                        }
                    },
                    evidenceStatus: "hypothesis",
                    title: "Jump collision conflicts with prior status",
                    description: "This jump collision finding conflicts with a prior not-observed record.",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                },
                {
                    identity: {
                        mechanicKey: "independent-valid-finding",
                        failureSignature: {
                            action: "jump",
                            witness: "valid-peer"
                        }
                    },
                    evidenceStatus: "hypothesis",
                    title: "Additional collision finding",
                    description: "This second collision citation must not persist on partial failure.",
                    evidenceRefs: [{ kind: "event", id: "evt-real-2" }]
                }
            ]
        });
        assert.equal(parsedMcpError(partialFindingReview).code, "playtest_invalid_request");
        assert.equal(insertedFindings.length, 0);
        assert.equal(insertedReviews.length, 0);
        assert.equal(storedBatch.budget.actualCritiques, 0);
        existingFindingOverrides.clear();

        const unknownReviewDimension = await submitReview({
            episodeId: episodeOne.episodeId,
            chronologicalSummary: "A dimension outside the frozen rubric is rejected.",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: episodeOne.episodeId }],
            rubricHash: "f".repeat(64),
            dimensionEvidence: [
                {
                    dimensionId: "unregistered-dimension",
                    rationale: "This dimension is not in the packet.",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                }
            ]
        });
        assert.equal(parsedMcpError(unknownReviewDimension).code, "playtest_invalid_request");
        const unknownExperimentMetric = await submitReview({
            episodeId: episodeOne.episodeId,
            chronologicalSummary: "An experiment cannot invent a metric.",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: episodeOne.episodeId }],
            rubricHash: "f".repeat(64),
            experiments: [
                {
                    hypothesis: "Unknown metric improves.",
                    falsifier: "Unknown metric does not improve.",
                    metricId: "invented-metric",
                    controls: ["same seed"],
                    budget: "one episode"
                }
            ]
        });
        assert.equal(parsedMcpError(unknownExperimentMetric).code, "playtest_invalid_request");
        assert.equal(insertedFindings.length, 0);

        const retryableFindings = {
            episodeId: episodeOne.episodeId,
            chronologicalSummary: "The tutorial collision review retry must reconcile finding writes already persisted.",
            status: "hypothesis",
            evidenceRefs: [
                { kind: "episode", id: episodeOne.episodeId },
                { kind: "event", id: "evt-real-1" },
                { kind: "event", id: "evt-real-2" }
            ],
            rubricHash: "f".repeat(64),
            findings: [
                {
                    identity: {
                        mechanicKey: "retryable-mechanic-one",
                        failureSignature: { witness: "retry-first" }
                    },
                    evidenceStatus: "hypothesis",
                    title: "Retry first jump collision finding",
                    description: "This jump collision finding persists before its peer fails.",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                },
                {
                    identity: {
                        mechanicKey: "retryable-mechanic-two",
                        failureSignature: { witness: "retry-second" }
                    },
                    evidenceStatus: "hypothesis",
                    title: "Retry second collision finding",
                    description: "This second collision finding fails once, then succeeds on retry.",
                    evidenceRefs: [{ kind: "event", id: "evt-real-2" }]
                }
            ]
        };
        failFindingTitle = "Retry second collision finding";
        isPeerFindingPersisted = false;
        const partialWrite = await submitReview(retryableFindings);
        assert.equal(parsedMcpError(partialWrite).code, "playtest_internal_error");
        assert.deepEqual(
            insertedFindings.map((finding) => [finding.title, finding.version]),
            [["Retry first jump collision finding", 1]]
        );
        assert.equal(insertedReviews.length, 0);
        const recoveredWrite = await submitReview(retryableFindings);
        assert.equal(recoveredWrite.isError, undefined);
        assert.deepEqual(
            insertedFindings.map((finding) => [finding.title, finding.version]),
            [
                ["Retry first jump collision finding", 1],
                ["Retry second collision finding", 1]
            ]
        );
        assert.equal(insertedReviews.length, 1);
        assert.equal(storedBatch.budget.actualCritiques, 1);
        insertedFindings.length = 0;
        insertedReviews.length = 0;
        storedBatch = {
            ...storedBatch,
            reviewReceipts: [],
            counts: { ...storedBatch.counts, reviewed: 0 },
            budget: { ...storedBatch.budget, actualCritiques: 0 }
        };

        // 1. playtester cannot submit review
        currentRole = "playtester";
        const runnerReview = await submitReview({
            episodeId: "ep-1",
            chronologicalSummary: "summary",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: "ep-1" }],
            rubricHash: "f".repeat(64)
        });
        assert.equal(parsedMcpError(runnerReview).code, "playtest_forbidden");

        currentRole = "unexpected-role";

        const unknownRoleReview = await submitReview({
            episodeId: "ep-1",
            chronologicalSummary: "Unauthorized reviewer.",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: "ep-1" }],
            rubricHash: "f".repeat(64)
        });
        assert.equal(parsedMcpError(unknownRoleReview).code, "playtest_forbidden");
        currentRole = "playtest-analyst";

        const mismatchedPacketReview = await submitReview({
            episodeId: "ep-1",
            packetSha256: "0".repeat(64),
            chronologicalSummary: "Attempted packet identity substitution.",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: "ep-1" }],
            rubricHash: "f".repeat(64)
        });
        assert.equal(parsedMcpError(mismatchedPacketReview).code, "playtest_invalid_request");
        assert.equal(insertedReviews.length, 0);

        const outsidePacketDimensionReview = await submitReview({
            episodeId: "ep-1",
            chronologicalSummary: "A dimension claim cites outside evidence.",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: "ep-1" }],
            rubricHash: "f".repeat(64),
            dimensionEvidence: [
                {
                    dimensionId: "collision-agency",
                    rationale: "This citation must not escape the packet.",
                    evidenceRefs: [{ kind: "event", id: "evt-not-in-packet" }]
                }
            ]
        });
        assert.equal(parsedMcpError(outsidePacketDimensionReview).code, "playtest_invalid_request");
        assert.equal(insertedReviews.length, 0);

        // 2. Fails if review has no evidence locators
        const emptyEvidenceReview = await submitReview({
            episodeId: "ep-1",
            chronologicalSummary: "summary",
            status: "hypothesis",
            evidenceRefs: [],
            rubricHash: "f".repeat(64)
        });
        assertIncurValidationError(emptyEvidenceReview);

        // 3. Fails for a nonexistent episode (never silently "verified").
        const missingEpisodeReview = await submitReview({
            episodeId: "ep-does-not-exist",
            chronologicalSummary: "summary",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: "ep-does-not-exist" }],
            rubricHash: "f".repeat(64)
        });
        assert.equal(parsedMcpError(missingEpisodeReview).code, "playtest_invalid_request");

        // 4. Adversarial: a finding marked "verified" citing a fabricated event
        // id that was never actually recorded in the episode's real trace is
        // rejected, even though the caller also listed it as an evidence ref.
        // The known-evidence index must come from real stored data, not from
        // trusting whatever locators the model supplies.
        const fabricatedEventReview = await submitReview({
            episodeId: "ep-1",
            chronologicalSummary: "Player hit a fabricated hazard.",
            status: "verified",
            evidenceRefs: [
                { kind: "episode", id: "ep-1" },
                { kind: "event", id: "evt-fabricated-1" }
            ],
            rubricHash: "f".repeat(64),
            findings: [
                {
                    identity: {
                        mechanicKey: "hazard-collision",
                        failureSignature: { action: "jump", witness: "fabricated-hazard" }
                    },
                    evidenceStatus: "hypothesis",
                    title: "Fabricated hazard",
                    description: "Cites an event that was never recorded.",
                    evidenceRefs: [{ kind: "event", id: "evt-fabricated-1" }]
                }
            ]
        });
        assert.equal(fabricatedEventReview.isError, true);
        assertIncurValidationError(fabricatedEventReview);

        const unresolvedHypothesis = await submitReview({
            episodeId: "ep-1",
            chronologicalSummary: "Hypothesis cites an event not in the trace.",
            status: "hypothesis",
            evidenceRefs: [
                { kind: "episode", id: "ep-1" },
                { kind: "event", id: "evt-not-stored" }
            ],
            rubricHash: "f".repeat(64)
        });
        assert.equal(parsedMcpError(unresolvedHypothesis).code, "playtest_invalid_request");

        // Locator existence alone is not independent semantic/source validation.
        // A model cannot use a real episode locator to elevate its own conclusion.
        const verifiedConclusion = await submitReview({
            episodeId: "ep-1",
            chronologicalSummary: "Verified from an episode locator alone.",
            status: "verified",
            evidenceRefs: [{ kind: "episode", id: "ep-1" }],
            rubricHash: "f".repeat(64)
        });
        assertIncurValidationError(verifiedConclusion);

        const verifiedFinding = await submitReview({
            episodeId: "ep-1",
            chronologicalSummary: "Unverified review with a verified finding.",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: "ep-1" }],
            rubricHash: "f".repeat(64),
            findings: [
                {
                    identity: {
                        mechanicKey: "unvalidated-finding",
                        failureSignature: { witness: "self-verified" }
                    },
                    evidenceStatus: "corroborated",
                    title: "Unvalidated finding",
                    description: "Attempt to self-verify.",
                    evidenceRefs: [{ kind: "episode", id: "ep-1" }]
                }
            ]
        });
        assertIncurValidationError(verifiedFinding);

        // Scope and event types are server-derived. A caller cannot inject
        // alternate families/phases/modalities or pretend a trace emitted a
        // different event type.
        const forgedIdentity = await submitReview({
            episodeId: "ep-1",
            chronologicalSummary: "Attempted identity spoof.",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: "ep-1" }],
            rubricHash: "f".repeat(64),
            findings: [
                {
                    identity: {
                        mechanicKey: "movement-collision",
                        failureSignature: {
                            events: ["forged-event"],
                            witness: "forged-witness"
                        },
                        scope: {
                            scenarioFamily: "forged-family",
                            phase: "phase-9",
                            modality: "native-visual"
                        }
                    },
                    evidenceStatus: "hypothesis",
                    title: "Spoofed finding",
                    description: "Caller attempts to supply authoritative identity fields.",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                }
            ]
        });
        assertIncurValidationError(forgedIdentity);

        const unobservedAction = await submitReview({
            episodeId: "ep-1",
            chronologicalSummary: "The tutorial collision trace does not contain the teleport action.",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: "ep-1" }],
            rubricHash: "f".repeat(64),
            findings: [
                {
                    identity: {
                        mechanicKey: "movement-collision",
                        failureSignature: {
                            action: "teleport",
                            witness: "unobserved-action"
                        }
                    },
                    evidenceStatus: "hypothesis",
                    title: "Unobserved action",
                    description: "Action must be observed.",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                }
            ]
        });
        assert.equal(parsedMcpError(unobservedAction).code, "playtest_invalid_request");

        const forgedFindingState = await submitReview({
            episodeId: "ep-1",
            chronologicalSummary: "Attempted state and denominator forgery.",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: "ep-1" }],
            rubricHash: "f".repeat(64),
            findings: [
                {
                    identity: {
                        mechanicKey: "movement-collision",
                        failureSignature: { action: "jump", witness: "collision-on-jump" }
                    },
                    severity: "major",
                    verificationStage: "sustained-improvement",
                    evidenceStatus: "hypothesis",
                    title: "Forged outcome",
                    description: "An analyst cannot set state or claim population counts.",
                    affectedEpisodes: 50,
                    totalEligibleEpisodes: 50,
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                }
            ]
        });
        assertIncurValidationError(forgedFindingState);

        const oversizedFindingReview = await submitReview({
            episodeId: "ep-1",
            chronologicalSummary: "The bounded input rejects an oversized finding collection.",
            status: "hypothesis",
            evidenceRefs: [
                { kind: "episode", id: "ep-1" },
                { kind: "event", id: "evt-real-1" }
            ],
            rubricHash: "f".repeat(64),
            findings: Array.from({ length: 65 }, (_, index) => ({
                identity: {
                    mechanicKey: "movement-collision",
                    failureSignature: { action: "jump", witness: "oversized-" + index }
                },
                evidenceStatus: "hypothesis",
                title: "Finding " + index,
                description: "Bounded test input.",
                evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
            }))
        });
        assertIncurValidationError(oversizedFindingReview);
        assert.equal(insertedFindings.length, 0);

        const unselectedEpisodeReview = await submitReview({
            episodeId: episodeTwo.episodeId,
            chronologicalSummary: "This episode was not selected for critique.",
            status: "hypothesis",
            evidenceRefs: [
                { kind: "episode", id: episodeTwo.episodeId },
                { kind: "event", id: "evt-real-1" }
            ],
            rubricHash: "f".repeat(64)
        });
        assert.equal(parsedMcpError(unselectedEpisodeReview).code, "playtest_forbidden");
        assert.equal(insertedReviews.length, 0);

        // 5. Successful review submission citing the episode's real event.
        const validReviewInput = {
            episodeId: "ep-1",
            chronologicalSummary: "The random policy completed the tutorial with a win after 3 decisions.",
            status: "hypothesis",
            evidenceRefs: [
                { kind: "episode", id: "ep-1" },
                { kind: "event", id: "evt-real-1" }
            ],
            rubricHash: "f".repeat(64),
            observations: [
                {
                    text: "The jump action emitted a collision at step 0 in fixture-phase.",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1", step: 0 }]
                }
            ],
            interpretations: [
                {
                    text: "A random jump choice may explain the collision despite wait being available.",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1", step: 0 }]
                }
            ],
            dimensionEvidence: [
                {
                    dimensionId: "collision-agency",
                    rationale: "A wait action was visible as a legal alternative when the collision event was recorded.",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                }
            ],
            alternativeExplanations: ["The random policy may have selected an avoidable jump collision."],
            experiments: [
                {
                    hypothesis: "The collision is avoidable by choosing wait rather than jump in the tutorial.",
                    falsifier: "A same-seed wait still triggers collision in fixture-phase.",
                    metricId: "anomaly",
                    controls: ["same build", "same seed"],
                    budget: "one additional synthetic episode"
                }
            ],
            reportCompleteness: {
                crossSessionContext: {
                    status: "unavailable",
                    reason: "The packet covers one session and no aggregate comparison."
                },
                alternatives: { status: "provided" },
                experiments: { status: "proposed" },
                followUp: {
                    status: "proposed",
                    text: "Compare same-seed wait with jump in the tutorial before attributing the collision to the game."
                }
            },
            findings: [
                {
                    identity: {
                        mechanicKey: "movement-collision",
                        failureSignature: { action: "jump", witness: "collision-on-jump" }
                    },
                    evidenceStatus: "hypothesis",
                    title: "Jump collision",
                    description: "The jump action emitted a collision in fixture-phase.",
                    evidenceRefs: [{ kind: "event", id: "evt-real-1" }]
                },
                {
                    identity: {
                        mechanicKey: "movement-collision",
                        failureSignature: { action: "jump", witness: "collision-on-jump" }
                    },
                    evidenceStatus: "hypothesis",
                    title: "Duplicate jump collision title",
                    description: "This second collision citation tests duplicate identity merging.",
                    evidenceRefs: [{ kind: "event", id: "evt-real-2" }]
                }
            ]
        };
        const unselectedSubmission = await submitReview({
            ...validReviewInput,
            episodeId: episodeTwo.episodeId
        });
        assert.equal(parsedMcpError(unselectedSubmission).code, "playtest_forbidden");

        const contradictoryCompleteness = await submitReview({
            ...validReviewInput,
            experiments: [],
            reportCompleteness: {
                crossSessionContext: {
                    status: "unavailable",
                    reason: "No batch synthesis was included in this session packet."
                },
                alternatives: { status: "provided" },
                experiments: { status: "proposed" },
                followUp: {
                    status: "proposed",
                    text: "Run an approved matched-seed comparison."
                }
            }
        });
        assert.equal(parsedMcpError(contradictoryCompleteness).code, "playtest_invalid_request");
        assert.equal(insertedReviews.length, 0);
        assert.equal(insertedFindings.length, 0);

        const validReviewSchemaResult = await (server as any)._registeredTools["playtest.submitReview"].inputSchema.safeParseAsync({
            ...packetArguments,
            ...validReviewInput
        });
        assert.equal(validReviewSchemaResult.success, true);

        const contentFreeReview = await submitReview({
            ...validReviewInput,
            chronologicalSummary: "probe"
        });
        const contentFreeError = parsedMcpError(contentFreeReview);
        assert.equal(contentFreeError.code, "playtest_review_narrative_too_terse");
        assert.match(String(contentFreeError.message), /three words and sixteen characters/u);
        assert.equal(insertedReviews.length, 0);
        assert.equal(insertedFindings.length, 0);
        assert.equal(storedBatch.reviewReceipts.length, 0);
        assert.equal(storedBatch.budget.actualCritiques, 0);

        const ungroundedReview = await submitReview({
            ...validReviewInput,
            chronologicalSummary: "Test minimal chronological summary with enough words.",
            observations: [
                {
                    text: "This is a test observation with enough words.",
                    evidenceRefs: [{ kind: "episode", id: "ep-1" }]
                }
            ],
            interpretations: [
                {
                    text: "This is a test interpretation with enough words.",
                    evidenceRefs: [{ kind: "episode", id: "ep-1" }]
                }
            ],
            alternativeExplanations: [],
            experiments: [],
            findings: [],
            dimensionEvidence: [],
            reportCompleteness: {
                crossSessionContext: {
                    status: "unavailable",
                    reason: "No other complete persisted episode exists in this batch."
                },
                alternatives: {
                    status: "none-identified",
                    reason: "No alternative explanations were identified for this test."
                },
                experiments: {
                    status: "none-recommended",
                    reason: "No experiments were recommended for this minimal test."
                },
                followUp: {
                    status: "none",
                    reason: "No follow-up was proposed for this minimal validation test."
                }
            }
        });
        const ungroundedError = parsedMcpError(ungroundedReview);
        assert.equal(ungroundedError.code, "playtest_review_narrative_not_grounded");
        assert.equal(insertedReviews.length, 0);
        assert.equal(insertedFindings.length, 0);
        assert.equal(storedBatch.reviewReceipts.length, 0);
        assert.equal(storedBatch.budget.actualCritiques, 0);

        isFailReceiptWrite = true;
        const missingReceipt = await submitReview(validReviewInput);
        assert.equal(parsedMcpError(missingReceipt).code, "playtest_internal_error");
        assert.equal(insertedReviews.length, 1);
        assert.equal(storedBatch.budget.actualCritiques, 0);
        assert.equal(storedBatch.reviewReceipts[0]?.status, "reserved");

        const validReview = await submitReview(validReviewInput);

        assert.equal(validReview.isError, undefined);
        const parsedReview = JSON.parse(validReview.content[0].text);
        assert.equal(parsedReview.episodeId, "ep-1");
        assert.equal(parsedReview.status, "hypothesis");
        assert.equal(parsedReview.rubricHash, "f".repeat(64));
        assert.deepEqual(parsedReview.authoritativeMetrics, packet.metrics);
        assert.deepEqual(parsedReview.observations, validReviewInput.observations);
        assert.deepEqual(parsedReview.interpretations, validReviewInput.interpretations);
        assert.equal(parsedReview.anchors.length, 2);
        assert.equal(parsedReview.anchors[0].dimensionId, "collision-agency");
        assert.equal(parsedReview.anchors[0].score, 4);
        assert.deepEqual(parsedReview.anchors[0].evidenceRefs, [{ kind: "event", id: "evt-real-1" }]);
        assert.equal(parsedReview.anchors[1].dimensionId, "visual-clarity");
        assert.equal(parsedReview.anchors[1].score, null);
        assert.equal(parsedReview.anchors[1].insufficientReason, "unsupported-modality");
        assert.deepEqual(parsedReview.alternativeExplanations, ["The random policy may have selected an avoidable jump collision."]);
        assert.deepEqual(parsedReview.experiments, [
            {
                hypothesis: "The collision is avoidable by choosing wait rather than jump in the tutorial.",
                falsifier: "A same-seed wait still triggers collision in fixture-phase.",
                metricId: "anomaly",
                controls: ["same build", "same seed"],
                budget: "one additional synthetic episode"
            }
        ]);
        assert.equal(insertedReviews.length, 1);
        assert.equal(insertedFindings.length, 1);
        assert.equal(storedBatch.counts.reviewed, 1);
        assert.equal(storedBatch.budget.actualCritiques, 1);
        assert.equal(storedBatch.reviewReceipts[0]?.status, "persisted");
        assert.equal(parsedReview.findings.length, 1);
        assert.equal(parsedReview.findings[0].findingId, "finding-" + parsedReview.findings[0].fingerprint);
        assert.equal(parsedReview.findings[0].version, 1);
        assert.deepEqual(parsedReview.findings[0].identity.scope, {
            scenarioFamily: "tutorial-family",
            phase: null,
            modality: null
        });
        assert.deepEqual(parsedReview.findings[0].identity.failureSignature.events, ["collision"]);
        assert.equal(parsedReview.findings[0].title, "Jump collision");
        assert.equal(parsedReview.findings[0].affectedEpisodes, null);
        assert.equal(parsedReview.findings[0].totalEligibleEpisodes, null);
        assert.equal(parsedReview.findings[0].affectedOpportunities, null);
        assert.equal(parsedReview.findings[0].totalEligibleOpportunities, null);
        assert.deepEqual(parsedReview.findings[0].affectedCohorts, ["random"]);
        assert.deepEqual(parsedReview.findings[0].experimentIds, []);
        assert.deepEqual(parsedReview.findings[0].issueRefs, []);
        assert.equal(parsedReview.findings[0].lastVerifiedBuild, null);
        assert.equal(parsedReview.findings[0].nextReviewAt, null);
        assert.deepEqual(
            parsedReview.findings[0].evidenceRefs.map((reference: { id: string }) => reference.id),
            ["evt-real-1", "evt-real-2"]
        );

        // Idempotent retry returns the existing review without consuming a second
        // critique receipt or appending the same finding again.
        const duplicateReviewDelivery = await submitReview(validReviewInput);
        assert.equal(duplicateReviewDelivery.isError, undefined);
        assert.equal(insertedReviews.length, 1);
        assert.equal(insertedFindings.length, 1);
        assert.equal(storedBatch.counts.reviewed, 1);
        assert.equal(storedBatch.budget.actualCritiques, 1);
        assert.equal(storedBatch.reviewReceipts.length, 1);

        // Same identity on a later review creates one append-only revision and
        // unions new evidence without allowing the caller to rewrite status or counts.
        const repeatedReview = await submitReview({
            episodeId: "ep-1",
            chronologicalSummary: "Same collision on a later observation.",
            status: "hypothesis",
            evidenceRefs: [
                { kind: "episode", id: "ep-1" },
                { kind: "event", id: "evt-real-3" }
            ],
            rubricHash: "f".repeat(64),
            findings: [
                {
                    identity: {
                        mechanicKey: "movement-collision",
                        failureSignature: { action: "jump", witness: "collision-on-jump" }
                    },
                    evidenceStatus: "hypothesis",
                    title: "Attempted rewrite",
                    description: "Attempted rewrite.",
                    evidenceRefs: [{ kind: "event", id: "evt-real-3" }]
                }
            ]
        });
        assert.equal(repeatedReview.isError, undefined);
        assert.equal(insertedFindings.length, 2);
        assert.equal(insertedFindings[1]?.version, 2);
        assert.equal(insertedFindings[1]?.title, "Jump collision");
        assert.equal(insertedFindings[1]?.severity, "informational");
        assert.equal(insertedFindings[1]?.status, "open");
        assert.equal(insertedFindings[1]?.affectedEpisodes, null);
        assert.equal(insertedFindings[1]?.totalEligibleEpisodes, null);
        assert.deepEqual(
            insertedFindings[1]?.evidenceRefs.map((reference) => reference.id),
            ["evt-real-1", "evt-real-2", "evt-real-3"]
        );

        const submitRepeatedWitness = (eventId: string) =>
            submitReview({
                episodeId: "ep-1",
                chronologicalSummary: "Concurrent tutorial collision witness during jump play.",
                status: "hypothesis",
                evidenceRefs: [{ kind: "episode", id: "ep-1" }],
                rubricHash: "f".repeat(64),
                findings: [
                    {
                        identity: {
                            mechanicKey: "movement-collision",
                            failureSignature: { action: "jump", witness: "collision-on-jump" }
                        },
                        evidenceStatus: "hypothesis",
                        title: "Minor pacing lull",
                        description: "Lull in corridor",
                        evidenceRefs: [{ kind: "event", id: eventId }]
                    }
                ]
            });
        const concurrentReviews = await Promise.all([submitRepeatedWitness("evt-real-1"), submitRepeatedWitness("evt-real-2")]);
        assert.ok(concurrentReviews.every((result: { isError?: boolean }) => !result.isError));
        // A repeated report that contributes only evidence already present does
        // not create a redundant finding revision.
        assert.equal(insertedFindings.length, 2);
        assert.deepEqual(
            insertedFindings.slice(-2).map((finding) => finding.version),
            [1, 2]
        );
        assert.equal(storedBatch.counts.reviewed, 1);
        assert.equal(storedBatch.budget.actualCritiques, 4);
        assert.equal(storedBatch.reviewReceipts.length, 4);
        const capFillReview = await submitReview({
            episodeId: episodeOne.episodeId,
            chronologicalSummary: "Fifth critique of the tutorial collision episode.",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: episodeOne.episodeId }],
            rubricHash: "f".repeat(64)
        });
        assert.equal(capFillReview.isError, undefined);
        assert.equal(storedBatch.budget.actualCritiques, 5);

        const reservedReviewInput = {
            episodeId: episodeOne.episodeId,
            chronologicalSummary: "A receipt failure reserves the tutorial collision review slot.",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: episodeOne.episodeId }],
            rubricHash: "f".repeat(64)
        };
        isFailReceiptWrite = true;
        const unfinalizedReview = await submitReview(reservedReviewInput);
        assert.equal(parsedMcpError(unfinalizedReview).code, "playtest_internal_error");
        assert.equal(storedBatch.budget.actualCritiques, 5);
        assert.equal(storedBatch.reviewReceipts.at(-1)?.status, "reserved");

        for (let index = 1; index <= 3; index += 1) {
            const pressureReview = await submitReview({
                episodeId: episodeOne.episodeId,
                chronologicalSummary: `Post-reservation pressure ${index} reviews the tutorial collision evidence.`,
                status: "hypothesis",
                evidenceRefs: [{ kind: "episode", id: episodeOne.episodeId }],
                rubricHash: "f".repeat(64)
            });
            assert.equal(pressureReview.isError, undefined);
        }
        assert.equal(storedBatch.budget.actualCritiques, 8);
        assert.equal(storedBatch.reviewReceipts.filter((receipt) => receipt.status === "reserved").length, 1);
        const blockedByReservation = await submitReview({
            episodeId: episodeOne.episodeId,
            chronologicalSummary: "The tutorial collision review cannot take the reserved ninth slot.",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: episodeOne.episodeId }],
            rubricHash: "f".repeat(64)
        });
        assert.equal(parsedMcpError(blockedByReservation).code, "playtest_invalid_request");
        const finalizedReview = await submitReview(reservedReviewInput);
        assert.equal(finalizedReview.isError, undefined);
        assert.equal(storedBatch.budget.actualCritiques, 9);
        assert.equal(storedBatch.reviewReceipts.length, 9);
        assert.ok(storedBatch.reviewReceipts.every((receipt) => receipt.status === "persisted"));
        const exhaustedReview = await submitReview({
            episodeId: episodeOne.episodeId,
            chronologicalSummary: "This tutorial collision review exceeds the frozen critique cap.",
            status: "hypothesis",
            evidenceRefs: [{ kind: "episode", id: episodeOne.episodeId }],
            rubricHash: "f".repeat(64)
        });
        assert.equal(parsedMcpError(exhaustedReview).code, "playtest_invalid_request");
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("playtest MCP server: listEpisodes, readEpisode, readWindow with bounded step filtering, metrics without zero-imputed missing data, compare from stored records, findings", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-test-");
    const artifactsDirectory = path.join(temporaryRoot, "artifacts");
    mkdirSync(artifactsDirectory, { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: artifactsDirectory
    });
    const approvalRepository = new WorkspacePlaytestApprovalRepository(path.join(temporaryRoot, "approvals"));
    approvalRepository.approve(createApproval(), null);

    try {
        let currentRole = "playtester";
        const windowWrite = artifacts.writeWindow({
            entries: [
                { step: 0, note: "a" },
                { step: 1, note: "b" },
                { step: 2, note: "c" },
                { step: 3, note: "d" },
                { step: 4, note: "e" }
            ]
        });

        function makeEpisode(episodeId: string, metricEstimate: number | null): AdapterEpisodeForTest {
            return {
                schema: PLAYTESTS_EPISODE_SCHEMA,
                episodeId,
                revision: 1,
                batchId: "batch-1",
                assignmentId: "a-0001",
                branchLineage: null,
                executionProvenance: adapterExecutionProvenance(WORKSPACE_ID, "a".repeat(40)),
                playerDebrief: {
                    schema: "autodev-playtest-player-debrief-v1",
                    status: "not-applicable",
                    reason: "non-reflective-policy"
                },
                identity: {
                    workspaceId: WORKSPACE_ID,
                    repository: WORKSPACE_ID,
                    buildSha: "a".repeat(40),
                    gameBuild: "build-1",
                    scenarioId: "tutorial",
                    configHash: "b".repeat(64),
                    seed: "123",
                    rngInitialStateHash: null,
                    rngAlgorithm: null,
                    rngVersion: null,
                    policyId: "random",
                    policyVersion: "v1",
                    modelId: null,
                    modelRevision: null,
                    observationSchemaHash: "b".repeat(64),
                    actionSchemaHash: "b".repeat(64),
                    eventSchemaHash: "b".repeat(64),
                    protocolVersion: 1,
                    runtimeVersion: "1.0.0",
                    environmentHash: "b".repeat(64)
                },
                scenarioFamily: "tutorial-family",
                policyCohort: "random",
                strategy: "random",
                status: "completed",
                termination: { reason: "game-terminal", step: null },
                outcome: "win",
                outcomeMetrics: {},
                completionCounts: {
                    assigned: 1,
                    started: 1,
                    completed: 1,
                    crashed: 0,
                    infrastructureFailed: 0,
                    cancelled: 0,
                    budgetTruncated: 0,
                    reviewed: 0,
                    eligible: 1
                },
                replayStatus: "trace-replayable",
                trace: episodeId === "ep-dummy-1" ? { kind: "replay-segment", id: windowWrite.reference.artifactId } : null,
                frames: [],
                stepCount: 5,
                metrics: [
                    {
                        metricId: "score",
                        metricVersion: 1,
                        phaseId: null,
                        numerator: metricEstimate === null ? 0 : metricEstimate,
                        denominator: 1,
                        opportunityCount: 1,
                        coverage: metricEstimate === null ? 0 : 1,
                        unit: "points",
                        estimate: metricEstimate,
                        missing: metricEstimate === null ? 1 : 0,
                        missingReasons: metricEstimate === null ? ["unobserved"] : [],
                        independentUnits: 1,
                        provenance: {
                            workspaceId: WORKSPACE_ID,
                            buildSha: "a".repeat(40),
                            evaluatorHash: "b".repeat(64),
                            rubricHash: "c".repeat(64),
                            measurementVersion: "1.0.0",
                            generatedAt: new Date().toISOString()
                        },
                        notes: ""
                    }
                ],
                findingIds: [],
                assignedAt: new Date().toISOString(),
                startedAt: new Date().toISOString(),
                completedAt: new Date().toISOString(),
                simulationWallMs: 1000,
                logicalTicks: 10,
                policyInferenceMs: 100,
                nativeDurationMs: null,
                completeness: "complete",
                missingReasons: []
            };
        }

        const dummyEpisode = makeEpisode("ep-dummy-1", 42);
        const missingMetricEpisode = makeEpisode("ep-dummy-2", null);

        const dummyFindingIdentity = buildPlaytestFindingIdentity({
            workspaceId: WORKSPACE_ID,
            mechanicKey: "collision-stuck",
            failureSignature: {
                events: ["collision"],
                action: "advance",
                witness: "witness-collision-stuck"
            },
            scope: {
                scenarioFamily: "tutorial-family",
                phase: "phase-1",
                modality: "headless"
            }
        });
        const dummyFindingFingerprint = createHash("sha256").update(playtestFindingIdentityHashInput(dummyFindingIdentity)).digest("hex");
        const dummyFinding: PlaytestFinding = {
            identity: dummyFindingIdentity,
            fingerprint: dummyFindingFingerprint,
            findingId: "finding-" + dummyFindingFingerprint,
            version: 1,
            title: "Major collision defect",
            description: "Collision stuck on barrier",
            severity: "major",
            status: "open",
            verificationStage: "not-yet-validated",
            evidenceStatus: "verified",
            affectedEpisodes: 1,
            totalEligibleEpisodes: 1,
            affectedOpportunities: 1,
            totalEligibleOpportunities: 1,
            affectedCohorts: ["random"],
            evidenceRefs: [{ kind: "episode", id: "ep-dummy-1" }],
            experimentIds: [],
            issueRefs: [],
            lastVerifiedBuild: null,
            nextReviewAt: null
        };

        let storedComparison: PlaytestComparison = {
            schema: PLAYTESTS_COMPARISON_SCHEMA,
            comparisonId: "comp-stored-1",
            version: 1,
            benchmarkId: "bench-1",
            experimentId: "exp-1",
            baseline: { id: "bench-1", version: 1 },
            candidate: { id: "exp-1", version: 1 },
            freezeStatus: "frozen",
            pairing: {
                mode: "distribution-matched",
                pairMap: {},
                allocationPlanHash: null,
                rngAlgorithm: null,
                rngStreamVersion: null,
                couplingDiagnostics: [],
                exclusions: []
            },
            sourceFindingIds: [],
            episodeRefs: [],
            measurementVersion: "1.0.0",
            metrics: [],
            decision: "hold-inconclusive",
            ownerDecisionAt: null,
            ownerDecisionReason: null,
            ownerDecisionBy: null,
            ownerDisposition: null,
            humanPreference: { answer: "not-collected", interval: null },
            provenance: {
                workspaceId: WORKSPACE_ID,
                measurementVersion: "1.0.0",
                generatedAt: new Date().toISOString()
            },
            notes: ""
        };
        let isLoseOwnerDecisionAcknowledgement = false;

        let requestedBatchMetricPage: {
            readonly batchId?: string;
            readonly limit: number | undefined;
            readonly cursor: string | undefined;
        } | null = null;
        const mockRepository: PlaytestingRepositoryOps = {
            getBatch: async () => null,
            listBatches: async () => ({ rows: [], total: 0, nextCursor: null }),
            listEpisodes: async (filter, pageOptions) => {
                if (filter.batchId) {
                    requestedBatchMetricPage = {
                        batchId: filter.batchId,
                        limit: pageOptions?.limit,
                        cursor: pageOptions?.cursor
                    };
                }
                return {
                    rows: [dummyEpisode, missingMetricEpisode],
                    total: 2,
                    nextCursor: "next-page"
                };
            },
            listFindings: async () => ({
                rows: [dummyFinding],
                total: 1,
                nextCursor: null
            }),
            listComparisons: async (filter) => ({
                rows: filter.benchmarkId === "bench-1" && filter.experimentId === "exp-1" ? [storedComparison] : [],
                total: filter.benchmarkId === "bench-1" ? 1 : 0,
                nextCursor: null
            }),
            listBenchmarks: async () => ({ rows: [], total: 0, nextCursor: null }),
            listExperiments: async () => ({ rows: [], total: 0, nextCursor: null }),
            listHumanStudies: async () => ({ rows: [], total: 0, nextCursor: null }),
            getEpisode: async (_ws, epId) => (epId === "ep-dummy-1" ? dummyEpisode : epId === "ep-dummy-2" ? missingMetricEpisode : null),
            getLatestReviewForEpisode: async () => null,
            getLatestDiscoveryReviewForEpisode: async () => null,
            insertDiscoveryReview: async () => {},
            getFinding: async (_ws, findingId) => (findingId === dummyFinding.findingId ? dummyFinding : null),
            getLatestFindingByFingerprint: async () => null,
            getLatestReview: async () => null,
            getLatestComparison: async (_ws, comparisonId) => (comparisonId === storedComparison.comparisonId ? storedComparison : null),
            insertComparison: async (comparison) => {
                storedComparison = comparison;
                if (!isLoseOwnerDecisionAcknowledgement) {
                    return;
                }

                isLoseOwnerDecisionAcknowledgement = false;
                throw new Error("Simulated lost comparison write acknowledgement.");
            },
            insertBatch: async () => {},
            insertEpisode: async () => {},
            insertCrossSessionSynthesis: async () => {},
            getCrossSessionSynthesisForAnalysis: async () => null,
            listCrossSessionSyntheses: async () => ({
                rows: [],
                total: 0,
                nextCursor: null
            }),
            insertReview: async () => {},
            insertFinding: async () => {}
        };

        const server = createTestPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE_ID,
                    role: currentRole,
                    actor: "user-1"
                })
            },
            artifactStoreForWorkspace: () => artifacts,
            approvalRepository: approvalRepository,
            playtestRepository: mockRepository,
            readWorkspaceCatalog: enabledWorkspaceCatalog()
        });

        // 1. listEpisodes
        const listResult = await (server as any)._registeredTools["playtest.listEpisodes"].handler({ scenario: "tutorial" });
        assert.equal(listResult.isError, undefined);
        const listParsed = JSON.parse(listResult.content[0].text);
        assert.equal(listParsed.page.total, 2);

        // 2. readEpisode
        const readResult = await (server as any)._registeredTools["playtest.readEpisode"].handler({ episodeId: "ep-dummy-1" });
        assert.equal(readResult.isError, undefined);
        const readParsed = JSON.parse(readResult.content[0].text);
        assert.equal(readParsed.record.episodeId, "ep-dummy-1");

        // 3. readWindow honors the requested step range -- never the whole
        // underlying artifact window regardless of fromStep/toStep.
        const windowResult = await (server as any)._registeredTools["playtest.readWindow"].handler({
            episodeId: "ep-dummy-1",
            artifactId: windowWrite.reference.artifactId,
            fromStep: 1,
            toStep: 3
        });
        assert.equal(windowResult.isError, undefined);
        const windowParsed = JSON.parse(windowResult.content[0].text);
        assert.equal(windowParsed.lineCount, 3);
        assert.equal(windowParsed.sourceSha256, windowWrite.reference.sha256);
        assert.notEqual(windowParsed.contentSha256, windowParsed.sourceSha256);
        const decoded = Buffer.from(windowParsed.bytesBase64, "base64").toString("utf8");
        const steps = decoded
            .split("\n")
            .filter((line: string) => line.trim().length > 0)
            .map((line: string) => JSON.parse(line).step);
        assert.deepEqual(steps, [1, 2, 3]);

        // 3b. Adversarial: an over-tight maxBytes bound is rejected rather than
        // silently truncated.
        const tooSmallWindowResult = await (server as any)._registeredTools["playtest.readWindow"].handler({
            episodeId: "ep-dummy-1",
            artifactId: windowWrite.reference.artifactId,
            fromStep: 0,
            toStep: 4,
            maxBytes: 4
        });
        assert.equal(parsedMcpError(tooSmallWindowResult).code, "playtest_invalid_request");

        // 3c. Adversarial: an inverted range is rejected.
        const invertedRangeResult = await (server as any)._registeredTools["playtest.readWindow"].handler({
            episodeId: "ep-dummy-1",
            artifactId: windowWrite.reference.artifactId,
            fromStep: 3,
            toStep: 1
        });
        assert.equal(parsedMcpError(invertedRangeResult).code, "playtest_invalid_request");

        const unrelatedWindowResult = await (server as any)._registeredTools["playtest.readWindow"].handler({
            episodeId: "ep-dummy-2",
            artifactId: windowWrite.reference.artifactId,
            fromStep: 1,
            toStep: 2
        });
        assert.equal(parsedMcpError(unrelatedWindowResult).code, "playtest_forbidden");
        const runnerMetricsResult = await (server as any)._registeredTools["playtest.metrics"].handler({ episodeId: "ep-dummy-1" });
        assert.equal(parsedMcpError(runnerMetricsResult).code, "playtest_forbidden");
        const runnerCompareResult = await (server as any)._registeredTools["playtest.compare"].handler({
            benchmarkId: "bench-1",
            experimentId: "exp-1"
        });
        assert.equal(parsedMcpError(runnerCompareResult).code, "playtest_forbidden");
        const runnerFindingsResult = await (server as any)._registeredTools["playtest.findings"].handler({});
        assert.equal(parsedMcpError(runnerFindingsResult).code, "playtest_forbidden");
        currentRole = "playtest-analyst";

        // 4. metrics (by episodeId)
        const metricsEpisodeResult = await (server as any)._registeredTools["playtest.metrics"].handler({ episodeId: "ep-dummy-1" });
        assert.equal(metricsEpisodeResult.isError, undefined);
        const metricsEpisodeParsed = JSON.parse(metricsEpisodeResult.content[0].text);
        assert.equal(metricsEpisodeParsed.numericResults[0].estimate, 42);

        // 4b. Batch metrics return a bounded per-episode page, not a pooled
        // average with unsupported registry/independent-unit semantics.
        const metricsBatchResult = await (server as any)._registeredTools["playtest.metrics"].handler({
            batchId: "batch-1",
            limit: 1,
            cursor: "cursor-1"
        });
        assert.equal(metricsBatchResult.isError, undefined);
        const metricsBatch = JSON.parse(metricsBatchResult.content[0].text);
        assert.equal(metricsBatch.kind, "per-episode-metrics");
        assert.equal(metricsBatch.total, 2);
        assert.equal(metricsBatch.rows[0].episodeId, "ep-dummy-1");
        assert.deepEqual(metricsBatch.rows[0].metrics, dummyEpisode.metrics);
        assert.equal(metricsBatch.nextCursor, "next-page");
        assert.deepEqual(requestedBatchMetricPage, {
            batchId: "batch-1",
            limit: 1,
            cursor: "cursor-1"
        });

        // 5. compare returns the latest stored comparison, never a fabricated
        // one computed from hardcoded numbers.
        const comparisonResult = await (server as any)._registeredTools["playtest.compare"].handler({
            benchmarkId: "bench-1",
            experimentId: "exp-1"
        });
        assert.equal(comparisonResult.isError, undefined);
        const comparisonParsed = JSON.parse(comparisonResult.content[0].text);
        assert.equal(comparisonParsed.comparisonId, "comp-stored-1");
        assert.equal(comparisonParsed.decision, "hold-inconclusive");

        // 5b. Adversarial: no stored comparison exists for this pair -- must
        // be reported honestly, not fabricated.
        const missingComparisonResult = await (server as any)._registeredTools["playtest.compare"].handler({
            benchmarkId: "bench-none",
            experimentId: "exp-none"
        });
        assert.equal(parsedMcpError(missingComparisonResult).code, "playtest_invalid_request");

        const analystFindingsResult = await (server as any)._registeredTools["playtest.findings"].handler({});
        assert.equal(parsedMcpError(analystFindingsResult).code, "playtest_forbidden");
        const analystDecisionResult = await (server as any)._registeredTools["playtest.decideComparison"].handler({
            comparisonId: storedComparison.comparisonId,
            expectedVersion: 1,
            disposition: "hold",
            reason: "Analyst roles cannot decide releases."
        });
        assert.equal(parsedMcpError(analystDecisionResult).code, "playtest_forbidden");
        currentRole = "root";

        const ineligiblePromotion = await (server as any)._registeredTools["playtest.decideComparison"].handler({
            comparisonId: storedComparison.comparisonId,
            expectedVersion: 1,
            disposition: "promote",
            reason: "Attempt to override the code-owned inconclusive result."
        });
        assert.equal(parsedMcpError(ineligiblePromotion).code, "playtest_invalid_request");
        assert.equal(storedComparison.version, 1);

        isLoseOwnerDecisionAcknowledgement = true;
        const decisionResult = await (server as any)._registeredTools["playtest.decideComparison"].handler({
            comparisonId: storedComparison.comparisonId,
            expectedVersion: 1,
            disposition: "hold",
            reason: "Hold pending a fresh confirmation cohort."
        });
        assert.equal(decisionResult.isError, undefined);
        const decided = JSON.parse(decisionResult.content[0].text);
        assert.equal(decided.version, 2);
        assert.equal(decided.ownerDisposition, "hold");
        assert.equal(decided.ownerDecisionBy, "user-1");
        assert.equal(decided.ownerDecisionReason, "Hold pending a fresh confirmation cohort.");
        assert.equal(storedComparison.version, 2);
        assert.equal(approvalRepository.read(WORKSPACE_ID)?.revision, 1);

        const idempotentDecisionResult = await (server as any)._registeredTools["playtest.decideComparison"].handler({
            comparisonId: storedComparison.comparisonId,
            expectedVersion: 1,
            disposition: "hold",
            reason: "Hold pending a fresh confirmation cohort."
        });
        assert.equal(idempotentDecisionResult.isError, undefined);
        assert.equal(JSON.parse(idempotentDecisionResult.content[0].text).version, 2);
        const staleDecisionResult = await (server as any)._registeredTools["playtest.decideComparison"].handler({
            comparisonId: storedComparison.comparisonId,
            expectedVersion: 1,
            disposition: "hold",
            reason: "A different stale decision."
        });
        assert.equal(parsedMcpError(staleDecisionResult).code, "playtest_invalid_request");

        // 6. findings
        const findingsResult = await (server as any)._registeredTools["playtest.findings"].handler({});
        assert.equal(findingsResult.isError, undefined);
        const findingsParsed = JSON.parse(findingsResult.content[0].text);
        assert.equal(findingsParsed.page.total, 1);
        assert.equal(findingsParsed.page.rows[0].findingId, dummyFinding.findingId);
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("assertVisualLaunchLimitsWithinApprovedTarget refuses any single field above its approved ceiling and never clamps", () => {
    const approved = {
        episodeCount: 10,
        maxStepsPerEpisode: 50,
        wallTimeMs: 120_000,
        smartRequestsPerEpisode: 30,
        smartTokensPerEpisode: 20_000,
        screenshotCountPerEpisode: 50,
        artifactBytesPerEpisode: 33_554_432
    };
    assert.doesNotThrow(() => assertVisualLaunchLimitsWithinApprovedTarget(approved, approved));
    for (const field of Object.keys(approved) as (keyof typeof approved)[]) {
        const requested = { ...approved, [field]: approved[field] + 1 };
        assert.throws(
            () => assertVisualLaunchLimitsWithinApprovedTarget(requested, approved),
            new RegExp('"' + field + '".*exceeds the approved target', "u"),
            field + " must be refused, not silently clamped"
        );
    }
});

test("playtest MCP: autonomous-visual launch refuses any requested limit above the approved target, never clamping", async () => {
    const visualRoot = createTemporaryRoot("playtest-visual-target-");
    const artifactRoot = createTemporaryRoot("playtest-visual-artifacts-");
    try {
        const visualTargetRepository = new WorkspaceVisualPlaytestTargetRepository(visualRoot);
        const approval: WorkspaceVisualPlaytestTargetApproval = {
            schema: "autodev-workspace-visual-playtest-target-v1",
            workspaceId: WORKSPACE_ID,
            targetId: "racing-game-local",
            revision: 1,
            approvalId: "visual-approval-racing-1",
            name: "Racing game",
            entryUrl: "http://127.0.0.1:5173/",
            allowedOrigins: ["http://127.0.0.1:5173"],
            inputCapabilities: ["keyboard", "pointer"],
            controlTimingClass: "turn-based",
            entryRequirements: "none",
            sandboxProfile: "transient-browser-profile",
            capturePolicy: "screenshots-only-redact-or-refuse",
            limits: {
                episodeCount: 10,
                maxStepsPerEpisode: 50,
                wallTimeMs: 120_000,
                smartRequestsPerEpisode: 30,
                smartTokensPerEpisode: 20_000,
                screenshotCountPerEpisode: 50,
                artifactBytesPerEpisode: 33_554_432
            },
            approvedAt: "2026-10-17T00:00:00.000Z",
            approvedBy: "operator-1",
            revokedAt: null,
            revokedBy: null,
            revocationReason: null
        };
        visualTargetRepository.approve(approval, null);

        const artifacts = new PlaytestArtifactStore({
            workspaceId: WORKSPACE_ID,
            rootDirectory: artifactRoot
        });
        let isRepositoryTouched = false;
        const repository: PlaytestingRepositoryOps = {
            getBatch: async () => null,
            listBatches: async () => ({ rows: [], total: 0, nextCursor: null }),
            listEpisodes: async () => ({ rows: [], total: 0, nextCursor: null }),
            listFindings: async () => ({ rows: [], total: 0, nextCursor: null }),
            listComparisons: async () => ({ rows: [], total: 0, nextCursor: null }),
            listBenchmarks: async () => ({ rows: [], total: 0, nextCursor: null }),
            listExperiments: async () => ({ rows: [], total: 0, nextCursor: null }),
            listHumanStudies: async () => ({ rows: [], total: 0, nextCursor: null }),
            getEpisode: async () => null,
            getLatestReviewForEpisode: async () => null,
            getLatestDiscoveryReviewForEpisode: async () => null,
            insertDiscoveryReview: async () => {},
            getFinding: async () => null,
            getLatestFindingByFingerprint: async () => null,
            getLatestReview: async () => null,
            getLatestComparison: async () => null,
            insertComparison: async () => {
                isRepositoryTouched = true;
            },
            insertBatch: async () => {
                isRepositoryTouched = true;
            },
            insertEpisode: async () => {
                isRepositoryTouched = true;
            },
            insertCrossSessionSynthesis: async () => {
                isRepositoryTouched = true;
            },
            getCrossSessionSynthesisForAnalysis: async () => null,
            listCrossSessionSyntheses: async () => ({
                rows: [],
                total: 0,
                nextCursor: null
            }),
            insertReview: async () => {
                isRepositoryTouched = true;
            },
            insertFinding: async () => {
                isRepositoryTouched = true;
            }
        };

        const server = createTestPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE_ID,
                    role: "playtester",
                    actor: "user-1"
                })
            },
            artifactStoreForWorkspace: () => artifacts,
            playtestRepository: repository,
            visualTargetRepository,
            readWorkspaceCatalog: enabledWorkspaceCatalog()
        });

        const overLimitRequest: PlaytestLaunchRequest = {
            schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
            mode: "autonomous-visual",
            workspaceId: WORKSPACE_ID,
            requestId: nextLaunchRequestId(),
            capabilityRevision: "a".repeat(64),
            targetId: "racing-game-local",
            policyId: "smart-direct",
            areasOfFocus: null,
            limits: {
                episodeCount: 11,
                maxStepsPerEpisode: 50,
                wallTimeMs: 120_000,
                smartRequestsPerEpisode: 30,
                smartTokensPerEpisode: 20_000,
                screenshotCountPerEpisode: 50,
                artifactBytesPerEpisode: 33_554_432
            }
        };
        const result = await (server as any)._registeredTools["playtest.run"].handler({ launchRequest: overLimitRequest });
        const body = parsedMcpError(result);
        assert.equal(body.code, "playtest_invalid_request");
        assert.equal(
            isRepositoryTouched,
            false,
            "an over-approval request must be refused before any Data write, never clamped to the approved ceiling"
        );
    } finally {
        rmSync(visualRoot, { recursive: true, force: true });
        rmSync(artifactRoot, { recursive: true, force: true });
    }
});
