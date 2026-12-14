import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    aggregatePlaytestCrossSessionMetrics,
    buildPlaytestCoverageManifestDraft,
    buildPlaytestEvidencePacket,
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_PLAYTESTING_DETAIL_SCHEMA_ID,
    controlApiPlaytestingEpisodeDetailResponseSchema,
    type HumanPlaytestStudy,
    PLAYTEST_LAUNCH_REQUEST_SCHEMA,
    type PlaytestAdapterAssignmentManifest,
    playtestAssignmentManifestHashInput,
    type PlaytestBatch,
    type PlaytestBatchAssignment,
    type PlaytestComparison,
    playtestCoverageManifestHashInput,
    playtestCoveragePlanForRegistry,
    type PlaytestEpisode,
    type PlaytestLaunchRequest,
    PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
    PLAYTESTS_BATCH_SCHEMA,
    PLAYTESTS_COMPARISON_SCHEMA,
    PLAYTESTS_EPISODE_SCHEMA,
    PLAYTESTS_EVIDENCE_PACKET_MEDIA_TYPE,
    PLAYTESTS_MEASUREMENT_VERSION,
    PLAYTESTS_VISUAL_ASSIGNMENT_MANIFEST_SCHEMA,
    playtestVisualEpisodeRecordId,
    type WorkspacePlaytestApproval
} from "@simulatorlife/autodev-core";
import { PlaytestInvalidCursorError, PlaytestSourceUnavailableError } from "@simulatorlife/autodev-data/playtesting";
import { Cli, Mcp, Openapi } from "incur";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA } from "../src/operations/policy-metadata.ts";
import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { createPlaytestingOperationsCli, type PlaytestMcpOptions } from "../src/playtesting/mcp.ts";
import { playtestEpisodeReadOutputSchema } from "../src/playtesting/operation-output-schemas.ts";
import {
    type PlaytestAnalystReviewDispatch,
    type PlaytestingRepositoryOps,
    type PlaytestMcpSession,
    PlaytestMcpUnavailableError,
    type PlaytestRunControl
} from "../src/playtesting/run-control.ts";
import { makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";
import { callIncurMcpTool } from "./support/incur-mcp-client.ts";
import { EXECUTION_PARITY_FIXTURE_GROUPS } from "./support/operation-execution-parity-fixtures.ts";
import {
    commitFixtureCheckout,
    isolatedPlaytestPreparer,
    readFixturePlaytestSection,
    writeFixtureWorkspaceConfig
} from "./support/playtest-checkout.ts";
import { createPlaytestMcpServer } from "./support/playtesting-mcp.ts";
import { fixturePlaytestMetricRegistry } from "./support/playtesting-metric-registry.ts";

const WORKSPACE_ID = "owner/fixture";
const TRUSTED_ACTOR = "playtesting-parity-operator";
const SERVICE_TOKEN = "p".repeat(64);
const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const OPERATION_NAME_COLLATOR = new Intl.Collator();
const DEFAULT_OPERATION_PAGE = { limit: 50 } as const;
const REAL_TEMPORARY_DIRECTORY = realpathSync(tmpdir());

function assertPlaytestingCapabilitiesOpenApiSchema(apiPaths: Record<string, Record<string, unknown>>): void {
    const capabilitiesOpenApi = JSON.stringify(apiPaths["/playtesting/capabilities"]);
    for (const field of [
        "cpuCores",
        "memoryBytes",
        "processCount",
        "wallTimeMs",
        "artifactBytes",
        "workerCount",
        "episodeCount",
        "maxStepsPerEpisode",
        "critiqueCount"
    ]) {
        assert.ok(capabilitiesOpenApi.includes(JSON.stringify(field)), "playtest.capabilities OpenAPI includes limits." + field);
    }
}

function assertPlaytestingActiveRunsOpenApiSchema(
    apiPaths: Record<string, Record<string, unknown>>,
    componentSchemas: Record<string, unknown>
): void {
    const activeRunsPath = apiPaths["/playtesting/activeRuns"];
    assert.ok(activeRunsPath);

    const activeRunsPost = activeRunsPath.post as
        | {
              readonly responses?: Record<
                  string,
                  {
                      readonly content?: Record<string, { readonly schema?: unknown }>;
                  }
              >;
          }
        | undefined;
    const responseSchema = activeRunsPost?.responses?.["200"]?.content?.["application/json"]?.schema;
    assert.ok(typeof responseSchema === "object" && responseSchema !== null);
    const dataSchema = (responseSchema as { readonly properties?: Record<string, unknown> }).properties?.data;
    assert.ok(typeof dataSchema === "object" && dataSchema !== null);
    const reference = (dataSchema as { readonly $ref?: unknown }).$ref;
    assert.equal(typeof reference, "string", "playtest.activeRuns OpenAPI references its generated output schema");

    const componentName = (reference as string).split("/").at(-1);
    assert.ok(componentName);
    const activeRunsOutputSchema = componentSchemas[componentName];
    assert.ok(activeRunsOutputSchema);
    const activeRunsOutput = JSON.stringify(activeRunsOutputSchema);
    for (const reason of ["cancelled", "approval-revoked", "workspace-disabled"]) {
        assert.ok(activeRunsOutput.includes(JSON.stringify(reason)), "playtest.activeRuns output schema includes cancellation reason " + reason);
    }
}

function assertReadEpisodeOpenApiSchema(apiPaths: Record<string, Record<string, unknown>>): void {
    const readEpisodeOpenApi = JSON.stringify(apiPaths["/playtesting/readEpisode"]);
    for (const field of ["record", "latestReview", "latestDiscoveryReview", "visualAssignment"]) {
        assert.ok(readEpisodeOpenApi.includes(JSON.stringify(field)), "playtest.readEpisode OpenAPI includes " + field);
    }

    const latestReviewSchemaStart = readEpisodeOpenApi.indexOf(JSON.stringify("latestReview"));
    const latestDiscoveryReviewSchemaStart = readEpisodeOpenApi.indexOf(JSON.stringify("latestDiscoveryReview"));
    const visualAssignmentSchemaStart = readEpisodeOpenApi.indexOf(JSON.stringify("visualAssignment"));
    assert.ok(latestReviewSchemaStart !== -1 && latestDiscoveryReviewSchemaStart > latestReviewSchemaStart);
    assert.ok(visualAssignmentSchemaStart > latestDiscoveryReviewSchemaStart);

    const latestReviewSchema = readEpisodeOpenApi.slice(latestReviewSchemaStart, latestDiscoveryReviewSchemaStart);
    for (const field of ["evidencePacket", "provenance", "authoritativeMetrics", "reportCompleteness", "findings", "findingId"]) {
        assert.ok(latestReviewSchema.includes(JSON.stringify(field)), "latestReview OpenAPI schema includes " + field);
    }

    const latestDiscoveryReviewSchema = readEpisodeOpenApi.slice(latestDiscoveryReviewSchemaStart, visualAssignmentSchemaStart);
    for (const field of ["analysisKind", "evidencePacket", "hypothesisId", "experiments", "evidenceRefs"]) {
        assert.ok(latestDiscoveryReviewSchema.includes(JSON.stringify(field)), "latestDiscoveryReview OpenAPI schema includes " + field);
    }
}

const FIXTURE_NOW = "2026-10-17T12:00:00.000Z";
const FIXTURE_BUILD_SHA = "a".repeat(40);
const FIXTURE_RUBRIC_HASH = "f".repeat(64);
const REVIEW_BATCH_ID = "batch-operation-parity";
const REVIEW_EPISODE_IDS = ["episode-operation-parity-1", "episode-operation-parity-2"] as const;
const DISCOVERY_BATCH_ID = "batch-operation-parity-discovery";
const DISCOVERY_ASSIGNMENT_ID = "visual-assignment-operation-parity";
const DISCOVERY_EPISODE_ID = playtestVisualEpisodeRecordId(DISCOVERY_BATCH_ID, DISCOVERY_ASSIGNMENT_ID);
const DISCOVERY_FRAME_ID = "frame-operation-parity";
const DISCOVERY_TRACE_ID = "trace-operation-parity";

function makeAdapterEpisode(input: {
    readonly episodeId: string;
    readonly batchId: string;
    readonly assignmentId: string;
    readonly buildSha: string;
    readonly seed: string;
    readonly traceId?: string | null;
    readonly policyCohort?: string;
    readonly scenarioFamily?: string;
    readonly metricId?: string;
}): PlaytestEpisode {
    const policyCohort = input.policyCohort ?? "exploratory";
    const scenarioFamily = input.scenarioFamily ?? "tutorial-family";
    const metricId = input.metricId ?? "fixture-score";
    const metric: PlaytestEpisode["metrics"][number] = {
        metricId,
        metricVersion: 1,
        phaseId: "tutorial",
        numerator: 8,
        denominator: 10,
        opportunityCount: 10,
        coverage: 1,
        unit: "proportion",
        estimate: 0.8,
        missing: 0,
        missingReasons: [],
        independentUnits: 1,
        provenance: {
            workspaceId: WORKSPACE_ID,
            buildSha: input.buildSha,
            evaluatorHash: "9".repeat(64),
            rubricHash: FIXTURE_RUBRIC_HASH,
            measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
            generatedAt: FIXTURE_NOW
        },
        notes: "operation parity fixture"
    };
    return {
        schema: PLAYTESTS_EPISODE_SCHEMA,
        episodeId: input.episodeId,
        revision: 1,
        batchId: input.batchId,
        assignmentId: input.assignmentId,
        branchLineage: null,
        executionProvenance: {
            mode: "adapter-accelerated",
            source: {
                kind: "repo-checkout",
                repository: WORKSPACE_ID,
                revision: input.buildSha,
                revisionConfidence: "verified",
                checkoutState: "clean",
                artifactFingerprint: null,
                targetId: null,
                targetOrigin: null
            },
            observationSource: "engine-adapter",
            actionSource: "engine-policy",
            derivedFrom: null
        },
        playerDebrief: {
            schema: "autodev-playtest-player-debrief-v1",
            status: "not-applicable",
            reason: "non-reflective-policy"
        },
        identity: {
            workspaceId: WORKSPACE_ID,
            repository: WORKSPACE_ID,
            buildSha: input.buildSha,
            gameBuild: "fixture-build-1",
            scenarioId: "tutorial",
            configHash: "b".repeat(64),
            seed: input.seed,
            rngInitialStateHash: null,
            rngAlgorithm: null,
            rngVersion: null,
            policyId: "random",
            policyVersion: "hmac-sha256-v1",
            modelId: null,
            modelRevision: null,
            observationSchemaHash: "c".repeat(64),
            actionSchemaHash: "d".repeat(64),
            eventSchemaHash: "e".repeat(64),
            protocolVersion: 1,
            runtimeVersion: "1.0.0",
            environmentHash: "f".repeat(64)
        },
        scenarioFamily,
        policyCohort,
        strategy: "random",
        status: "completed",
        termination: { reason: "game-terminal", step: 0 },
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
        replayStatus: input.traceId ? "trace-replayable" : "not-requested",
        trace: input.traceId ? { kind: "replay-segment", id: input.traceId } : null,
        frames: [],
        stepCount: 1,
        metrics: [metric],
        findingIds: [],
        assignedAt: FIXTURE_NOW,
        startedAt: FIXTURE_NOW,
        completedAt: FIXTURE_NOW,
        simulationWallMs: 1000,
        logicalTicks: 1,
        policyInferenceMs: 1,
        nativeDurationMs: null,
        completeness: "complete",
        missingReasons: []
    } as PlaytestEpisode;
}

function makeComparison(): PlaytestComparison {
    return {
        schema: PLAYTESTS_COMPARISON_SCHEMA,
        comparisonId: "comparison-operation-parity",
        version: 1,
        benchmarkId: "benchmark-operation-parity",
        experimentId: "experiment-operation-parity",
        baseline: { id: "baseline-build", version: 1 },
        candidate: { id: "candidate-build", version: 1 },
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
        measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
        metrics: [],
        decision: "hold-inconclusive",
        ownerDecisionAt: null,
        ownerDecisionReason: null,
        ownerDecisionBy: null,
        ownerDisposition: null,
        humanPreference: { answer: "not-collected", interval: null },
        provenance: {
            workspaceId: WORKSPACE_ID,
            measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
            generatedAt: FIXTURE_NOW
        },
        notes: ""
    };
}

function makeReviewFixtures(artifacts: PlaytestArtifactStore): {
    readonly episodes: readonly PlaytestEpisode[];
    readonly batch: PlaytestBatch;
    readonly packets: readonly {
        readonly episode: PlaytestEpisode;
        readonly packet: ReturnType<typeof buildPlaytestEvidencePacket>;
        readonly artifact: ReturnType<PlaytestArtifactStore["writeArtifact"]>["reference"];
    }[];
} {
    const assignments: readonly PlaytestBatchAssignment[] = REVIEW_EPISODE_IDS.map((episodeId, index) => ({
        assignmentId: "assignment-operation-parity-" + String(index + 1),
        scenarioId: "tutorial",
        scenarioFamily: "tutorial-family",
        policyId: "random",
        policyVersion: "hmac-sha256-v1",
        cohort: "exploratory",
        seed: "seed-operation-parity-" + String(index + 1),
        maxSteps: 1
    }));
    const assignmentDraft = {
        schema: PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
        mode: "adapter-accelerated" as const,
        batchId: REVIEW_BATCH_ID,
        workspaceId: WORKSPACE_ID,
        buildSha: FIXTURE_BUILD_SHA,
        configHash: "b".repeat(64),
        rubricHash: FIXTURE_RUBRIC_HASH,
        approvalRevision: 1,
        createdAt: FIXTURE_NOW,
        assignments
    };
    const assignmentManifest: PlaytestAdapterAssignmentManifest = {
        ...assignmentDraft,
        contentHash: createHash("sha256").update(playtestAssignmentManifestHashInput(assignmentDraft)).digest("hex")
    };
    const registry = fixturePlaytestMetricRegistry(WORKSPACE_ID);
    const traces = REVIEW_EPISODE_IDS.map((episodeId) => ({
        step: 0,
        phaseId: "fixture-phase",
        revisionBefore: 0,
        revisionAfter: 1,
        observationVisibility: "structured" as const,
        visibleObservation: { step: 0, player: { visible: true } },
        legalActionIds: ["jump", "wait"],
        selectedActionId: "jump",
        preActionPrediction: null,
        authoritativeOutcome: null,
        events: [
            {
                eventId: "event-" + episodeId,
                type: "collision",
                phaseId: "fixture-phase",
                revision: 1
            }
        ],
        frameRefs: []
    }));
    const episodes = REVIEW_EPISODE_IDS.map((episodeId, index) => {
        const traceReference = artifacts.writeWindow({
            artifactId: "trace-" + episodeId,
            entries: [traces[index]!]
        }).reference;
        return makeAdapterEpisode({
            episodeId,
            batchId: REVIEW_BATCH_ID,
            assignmentId: assignments[index]!.assignmentId,
            buildSha: FIXTURE_BUILD_SHA,
            seed: assignments[index]!.seed,
            traceId: traceReference.artifactId
        });
    });
    const coverageEpisodes = episodes as unknown as Parameters<typeof buildPlaytestCoverageManifestDraft>[0]["episodes"];
    const coverageDraft = buildPlaytestCoverageManifestDraft({
        rubricHash: FIXTURE_RUBRIC_HASH,
        assignmentManifestHash: assignmentManifest.contentHash,
        mode: "headless",
        generatedAt: FIXTURE_NOW,
        batchId: REVIEW_BATCH_ID,
        workspaceId: WORKSPACE_ID,
        buildSha: FIXTURE_BUILD_SHA,
        plan: playtestCoveragePlanForRegistry(registry),
        assignments,
        episodes: coverageEpisodes
    });
    const coverageManifest = {
        ...coverageDraft,
        contentHash: createHash("sha256").update(playtestCoverageManifestHashInput(coverageDraft)).digest("hex")
    };
    const packets = episodes.map((episode, index) => {
        const traceReference = artifacts.referenceForId(episode.trace!.id);
        assert.ok(traceReference);
        const packet = buildPlaytestEvidencePacket({
            packetId: "packet-" + episode.episodeId,
            episode,
            assignment: assignments[index]!,
            registry,
            coverageManifest,
            crossSessionCandidates: [],
            crossSessionSelectionSeed: "selection-" + episode.episodeId,
            crossSessionInventoryHash: createHash("sha256")
                .update("inventory-" + episode.episodeId)
                .digest("hex"),
            rubricHash: FIXTURE_RUBRIC_HASH,
            measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
            traceHash: traceReference.sha256,
            traceSteps: [traces[index]!],
            frameHashes: {},
            modelId: null,
            modelRevision: null,
            promptHash: null,
            tokenBudget: 32_768,
            generatedAt: FIXTURE_NOW
        });
        const artifact = artifacts.writeArtifact({
            mediaType: PLAYTESTS_EVIDENCE_PACKET_MEDIA_TYPE,
            bytes: new TextEncoder().encode(JSON.stringify(packet))
        }).reference;
        return { episode, packet, artifact };
    });
    const batch = {
        schema: PLAYTESTS_BATCH_SCHEMA,
        executionMode: "adapter-accelerated",
        batchId: REVIEW_BATCH_ID,
        revision: 1,
        workspaceId: WORKSPACE_ID,
        repository: WORKSPACE_ID,
        buildSha: FIXTURE_BUILD_SHA,
        gameBuild: "fixture-build-1",
        configHash: "b".repeat(64),
        rubricHash: FIXTURE_RUBRIC_HASH,
        actionSchemaHash: "d".repeat(64),
        observationSchemaHash: "c".repeat(64),
        eventSchemaHash: "e".repeat(64),
        measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
        protocolVersion: 1,
        policyIds: ["random"],
        cohortIds: ["exploratory"],
        scenarioIds: ["tutorial"],
        assignmentInventory: { status: "frozen", manifest: assignmentManifest },
        coverageManifest,
        unobservedAssignments: [],
        reviewPackets: packets.map(({ episode, packet, artifact }) => ({
            status: "prepared",
            packetId: packet.packetId,
            assignmentId: episode.assignmentId,
            episodeId: episode.episodeId,
            artifact,
            failureReason: null,
            createdAt: FIXTURE_NOW
        })),
        reviewSelection: {
            status: "selected",
            reviewCap: 2,
            selected: episodes.map((episode) => ({ assignmentId: episode.assignmentId, episodeId: episode.episodeId }))
        },
        reviewReceipts: [],
        status: "completed",
        cancellationReason: null,
        failureReason: null,
        counts: {
            assigned: 2,
            started: 2,
            completed: 2,
            crashed: 0,
            infrastructureFailed: 0,
            cancelled: 0,
            budgetTruncated: 0,
            reviewed: 0,
            eligible: 2
        },
        budget: {
            assignedEpisodes: 2,
            maxStepsPerEpisode: 1,
            wallTimeMs: 60_000,
            critiqueBudget: 2,
            actualCritiques: 0
        },
        startedAt: FIXTURE_NOW,
        completedAt: FIXTURE_NOW,
        createdAt: FIXTURE_NOW,
        provenance: {
            workspaceId: WORKSPACE_ID,
            buildSha: FIXTURE_BUILD_SHA,
            measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
            generatedAt: FIXTURE_NOW
        },
        evaluationIds: [],
        spanIds: []
    } as unknown as PlaytestBatch;
    return { episodes, batch, packets };
}

function makeDiscoveryFixtures(artifacts: PlaytestArtifactStore): {
    readonly episode: PlaytestEpisode;
    readonly batch: PlaytestBatch;
    readonly frameId: string;
} {
    const frameReference = artifacts.writeArtifact({
        artifactId: DISCOVERY_FRAME_ID,
        mediaType: "image/png",
        bytes: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr0sAAAAASUVORK5CYII=", "base64")
    }).reference;
    const traceReference = artifacts.writeWindow({
        artifactId: DISCOVERY_TRACE_ID,
        entries: [
            {
                step: 0,
                phaseId: "race-setup",
                revisionBefore: 0,
                revisionAfter: 1,
                observationVisibility: "visual-only",
                visibleObservation: {
                    capturedAt: FIXTURE_NOW,
                    viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
                    privacyState: "clear",
                    controls: [
                        {
                            controlId: "button-stage",
                            role: "button",
                            name: "Stage 1",
                            bounds: { x: 20, y: 20, width: 120, height: 40 },
                            enabled: true,
                            focused: false
                        }
                    ],
                    warnings: [],
                    phase: "race-setup",
                    progress: null
                },
                legalActionIds: ["button-stage"],
                selectedActionId: "button-stage",
                preActionPrediction: {
                    intention: "Inspect the visible stage choice.",
                    predictedVisibleEffect: "The stage choice remains visible.",
                    reasonCode: "explore"
                },
                authoritativeOutcome: {
                    status: "dispatched",
                    actionKind: "activate-control",
                    observationId: "observation-operation-parity",
                    actionDetail: { controlId: "button-stage" },
                    dispatchedAt: FIXTURE_NOW,
                    receiptAt: FIXTURE_NOW,
                    refusalReason: null
                },
                events: [],
                frameRefs: [{ kind: "frame", id: frameReference.artifactId, step: 0, frameIndex: 0 }]
            }
        ]
    }).reference;
    const assignmentId = DISCOVERY_ASSIGNMENT_ID;
    const manifestDraft = {
        schema: PLAYTESTS_VISUAL_ASSIGNMENT_MANIFEST_SCHEMA,
        mode: "autonomous-visual" as const,
        batchId: DISCOVERY_BATCH_ID,
        workspaceId: WORKSPACE_ID,
        targetId: "fixture-target",
        targetApprovalId: "fixture-approval",
        targetRevision: 1,
        targetOrigin: "http://127.0.0.1:5173",
        policyId: "smart-direct" as const,
        policyVersion: "1",
        cohortId: null,
        areasOfFocus: "Inspect race setup choices.",
        limits: {
            episodeCount: 1,
            maxStepsPerEpisode: 2,
            wallTimeMs: 60_000,
            smartRequestsPerEpisode: 2,
            smartTokensPerEpisode: 2000,
            screenshotCountPerEpisode: 2,
            artifactBytesPerEpisode: 1_048_576
        },
        createdAt: FIXTURE_NOW,
        assignments: [{ assignmentId, ordinal: 0, maxSteps: 2 }]
    };
    const manifest = {
        ...manifestDraft,
        contentHash: createHash("sha256").update(playtestAssignmentManifestHashInput(manifestDraft)).digest("hex")
    };
    const batch = {
        schema: PLAYTESTS_BATCH_SCHEMA,
        batchId: DISCOVERY_BATCH_ID,
        revision: 1,
        workspaceId: WORKSPACE_ID,
        measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
        policyIds: ["smart-direct"],
        cohortIds: [],
        scenarioIds: [],
        unobservedAssignments: null,
        reviewPackets: [],
        reviewReceipts: [],
        status: "truncated",
        cancellationReason: null,
        failureReason: null,
        counts: {
            assigned: 1,
            started: 1,
            completed: 0,
            crashed: 0,
            infrastructureFailed: 0,
            cancelled: 0,
            budgetTruncated: 1,
            reviewed: 0,
            eligible: 0
        },
        budget: {
            assignedEpisodes: 1,
            maxStepsPerEpisode: 2,
            wallTimeMs: 60_000,
            critiqueBudget: 0,
            actualCritiques: 0
        },
        startedAt: FIXTURE_NOW,
        completedAt: FIXTURE_NOW,
        createdAt: FIXTURE_NOW,
        provenance: {
            workspaceId: WORKSPACE_ID,
            buildSha: null,
            measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
            generatedAt: FIXTURE_NOW
        },
        evaluationIds: [],
        spanIds: [],
        executionMode: "autonomous-visual",
        repository: null,
        buildSha: null,
        gameBuild: null,
        configHash: null,
        rubricHash: null,
        actionSchemaHash: null,
        observationSchemaHash: null,
        eventSchemaHash: null,
        protocolVersion: null,
        assignmentInventory: { status: "frozen-visual", manifest },
        coverageManifest: null,
        reviewSelection: { status: "unavailable", reason: "visual-discovery-session-level" }
    } as unknown as PlaytestBatch;
    const episode: PlaytestEpisode = {
        schema: PLAYTESTS_EPISODE_SCHEMA,
        episodeId: DISCOVERY_EPISODE_ID,
        revision: 1,
        batchId: DISCOVERY_BATCH_ID,
        assignmentId,
        branchLineage: null,
        executionProvenance: {
            mode: "autonomous-visual",
            source: {
                kind: "URL-only",
                repository: null,
                revision: null,
                revisionConfidence: "not-applicable",
                checkoutState: "not-applicable",
                artifactFingerprint: null,
                targetId: "fixture-target",
                targetOrigin: "http://127.0.0.1:5173"
            },
            observationSource: "browser-ui",
            actionSource: "browser-input",
            derivedFrom: null
        },
        playerDebrief: {
            schema: "autodev-playtest-player-debrief-v1",
            status: "unavailable",
            reason: "player-report-not-authored"
        },
        identity: {
            workspaceId: WORKSPACE_ID,
            repository: null,
            buildSha: null,
            gameBuild: null,
            scenarioId: null,
            configHash: null,
            seed: null,
            rngInitialStateHash: null,
            rngAlgorithm: null,
            rngVersion: null,
            policyId: "smart-direct",
            policyVersion: "1",
            modelId: "autodev/smart",
            modelRevision: null,
            observationSchemaHash: "a".repeat(64),
            actionSchemaHash: "b".repeat(64),
            eventSchemaHash: "c".repeat(64),
            protocolVersion: null,
            runtimeVersion: "runtime-test",
            environmentHash: "d".repeat(64)
        },
        scenarioFamily: null,
        policyCohort: null,
        strategy: "smart-direct-visual",
        status: "budget-truncated",
        termination: { reason: "step-limit", step: 1 },
        outcome: "unknown",
        outcomeMetrics: {},
        completionCounts: {
            assigned: 1,
            started: 1,
            completed: 0,
            crashed: 0,
            infrastructureFailed: 0,
            cancelled: 0,
            budgetTruncated: 1,
            reviewed: 0,
            eligible: 0
        },
        replayStatus: "unavailable",
        trace: { kind: "replay-segment", id: traceReference.artifactId },
        frames: [{ kind: "frame", id: frameReference.artifactId, step: 0, frameIndex: 0 }],
        stepCount: 1,
        metrics: [],
        findingIds: [],
        assignedAt: FIXTURE_NOW,
        startedAt: FIXTURE_NOW,
        completedAt: FIXTURE_NOW,
        simulationWallMs: 1000,
        logicalTicks: null,
        policyInferenceMs: 1500,
        nativeDurationMs: null,
        completeness: "partial",
        missingReasons: ["budget-truncated"]
    };
    return { episode, batch, frameId: frameReference.artifactId };
}

function makeWorkspaceApproval(checkoutRoot: string): WorkspacePlaytestApproval {
    const config = readFixturePlaytestSection().config;
    const budget = config.budget;
    return {
        schema: "autodev-workspace-playtest-approval-v2",
        revision: 1,
        approvalId: "approval-operation-parity",
        workspaceId: WORKSPACE_ID,
        approvedBy: "operation-parity-operator",
        approvedAt: FIXTURE_NOW,
        checkoutRoot,
        adapterImageDigest: "sha256:" + "c".repeat(64),
        workingDirectory: ".",
        adapterCommand: [...config.adapter.command],
        allowedScenarios: [...config.scenarios],
        allowedPolicies: [...config.policies],
        limits: {
            cpuCores: 2,
            memoryBytes: 512 * 1024 * 1024,
            processCount: 16,
            wallTimeMs: budget.wallTimeMinutes * 60_000,
            artifactBytes: 64 * 1024 * 1024,
            workerCount: budget.workers,
            episodeCount: budget.episodes,
            maxStepsPerEpisode: budget.maxStepsPerEpisode,
            critiqueCount: config.analysis.maxReviewedSessions
        },
        retentionDays: 30,
        issueReporting: "review",
        humanStudyAllowed: false,
        revokedAt: null,
        revokedBy: null,
        revocationReason: null
    };
}

function normalizePlaytestingParityResult(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(normalizePlaytestingParityResult);
    if (typeof value !== "object" || value === null) return value;
    const record = value as Record<string, unknown>;
    const normalized = Object.fromEntries(
        Object.entries(record).map(([key, entry]) => [
            key,
            key === "createdAt" || key === "generatedAt"
                ? "<operation timestamp>"
                : key === "synthesisId" || key === "validityId"
                  ? "<generated identifier>"
                  : normalizePlaytestingParityResult(entry)
        ])
    );
    if (record.kind === "policy-validity" && typeof record.id === "string") normalized.id = "<generated identifier>";
    return normalized;
}

test("Playtesting Incur definitions mount as one CLI/API group and generate the matching MCP inventory", async (t) => {
    const artifactHome = mkdtempSync(path.join(REAL_TEMPORARY_DIRECTORY, "playtesting-operation-parity-artifacts-"));
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = artifactHome;
    const artifacts = new PlaytestArtifactStore({ workspaceId: WORKSPACE_ID });
    const checkoutRoot = mkdtempSync(path.join(REAL_TEMPORARY_DIRECTORY, "playtesting-operation-parity-checkout-"));
    writeFixtureWorkspaceConfig(checkoutRoot);
    commitFixtureCheckout(checkoutRoot);
    const preparer = isolatedPlaytestPreparer();
    t.after(() => {
        preparer.cleanup();
        rmSync(checkoutRoot, { recursive: true, force: true });
        rmSync(artifactHome, { recursive: true, force: true });
        if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousCodexHome;
    });
    const approved = makeWorkspaceApproval(checkoutRoot);
    const reviewFixtures = makeReviewFixtures(artifacts);
    const discoveryFixtures = makeDiscoveryFixtures(artifacts);
    const comparison = makeComparison();
    const cohortReferenceBatchId = "batch-operation-parity-reference";
    const cohortCandidateBatchId = "batch-operation-parity-candidate";
    const cohortReferenceBuildSha = "7".repeat(40);
    const cohortCandidateBuildSha = "8".repeat(40);
    const cohortReferenceEpisode = makeAdapterEpisode({
        episodeId: "episode-operation-parity-reference",
        batchId: cohortReferenceBatchId,
        assignmentId: "assignment-operation-parity-reference",
        buildSha: cohortReferenceBuildSha,
        seed: "cohort-reference",
        policyCohort: "onboarding",
        scenarioFamily: "onboarding",
        metricId: "legal-action-rejection"
    });
    const cohortCandidateEpisode = makeAdapterEpisode({
        episodeId: "episode-operation-parity-candidate",
        batchId: cohortCandidateBatchId,
        assignmentId: "assignment-operation-parity-candidate",
        buildSha: cohortCandidateBuildSha,
        seed: "cohort-candidate",
        policyCohort: "onboarding",
        scenarioFamily: "onboarding",
        metricId: "legal-action-rejection"
    });
    const cohortReferenceBatch = {
        schema: PLAYTESTS_BATCH_SCHEMA,
        executionMode: "adapter-accelerated",
        batchId: cohortReferenceBatchId,
        buildSha: cohortReferenceBuildSha
    } as unknown as PlaytestBatch;
    const cohortCandidateBatch = {
        schema: PLAYTESTS_BATCH_SCHEMA,
        executionMode: "adapter-accelerated",
        batchId: cohortCandidateBatchId,
        buildSha: cohortCandidateBuildSha
    } as unknown as PlaytestBatch;
    const batches = new Map<string, PlaytestBatch>([
        [reviewFixtures.batch.batchId, reviewFixtures.batch],
        [discoveryFixtures.batch.batchId, discoveryFixtures.batch],
        [cohortReferenceBatchId, cohortReferenceBatch],
        [cohortCandidateBatchId, cohortCandidateBatch]
    ]);
    const episodes = new Map<string, PlaytestEpisode>([
        ...reviewFixtures.episodes.map((episode) => [episode.episodeId, episode] as const),
        [discoveryFixtures.episode.episodeId, discoveryFixtures.episode]
    ]);
    const cohortEpisodes = new Map<string, readonly PlaytestEpisode[]>([
        [cohortReferenceBatchId, [cohortReferenceEpisode]],
        [cohortCandidateBatchId, [cohortCandidateEpisode]]
    ]);
    const reviews = new Map<string, { readonly episodeId: string; readonly reviewId: string }>();
    const discoveryReviews = new Map<string, unknown>();
    const syntheses = new Map<string, unknown>();
    const calls: Array<{ readonly workspaceId: string; readonly actor: string; readonly role: string }> = [];
    const episodeQueries: Array<{
        readonly filters: Readonly<Record<string, unknown>>;
        readonly page: Readonly<{ readonly limit: number; readonly cursor?: string }>;
    }> = [];
    const authorityCalls: Array<{
        readonly operation: string;
        readonly workspaceId: string;
        readonly actor: string;
        readonly role: string;
    }> = [];
    const controlCalls: Array<{
        readonly operation: string;
        readonly workspaceId: string;
        readonly actor: string;
        readonly role: string;
    }> = [];
    const operationPageQueries: Array<{
        readonly resource: string;
        readonly filters: Readonly<Record<string, unknown>>;
        readonly page: Readonly<{ readonly limit: number; readonly cursor?: string }>;
    }> = [];
    const recordAuthority = (operation: string, session: { readonly actor: string; readonly role: string }, workspaceId: string): void => {
        authorityCalls.push({ operation, workspaceId, actor: session.actor, role: session.role });
    };
    const recordControlCall = (operation: string, session: { readonly actor: string; readonly role: string }, workspaceId: string): void => {
        controlCalls.push({ operation, workspaceId, actor: session.actor, role: session.role });
    };
    let reviewReadError: unknown;
    const persistedReviewRows = [
        {
            reviewId: "review-confirmatory-parity",
            episodeId: REVIEW_EPISODE_IDS[0]!,
            workspaceId: WORKSPACE_ID,
            kind: "confirmatory" as const,
            status: "complete",
            createdAt: "2025-03-01T00:00:00Z",
            observationCount: 0,
            interpretationCount: 0,
            findingCount: 0,
            headline: "Confirmatory review",
            summary: "Confirmatory parity fixture.",
            hypotheses: [],
            findings: [],
            evidenceRefs: []
        },
        {
            reviewId: "review-discovery-parity",
            episodeId: DISCOVERY_EPISODE_ID,
            workspaceId: WORKSPACE_ID,
            kind: "discovery" as const,
            status: "complete",
            createdAt: "2025-03-02T00:00:00Z",
            observationCount: 0,
            interpretationCount: 0,
            findingCount: 0,
            headline: "Discovery review",
            summary: "Discovery parity fixture.",
            hypotheses: [],
            findings: [],
            evidenceRefs: []
        }
    ];
    const playtestRepository = {
        listBatches: async (filters: Readonly<Record<string, unknown>>, page: { readonly limit: number; readonly cursor?: string }) => {
            operationPageQueries.push({ resource: "batches", filters, page });
            return { rows: [], total: 0, nextCursor: null };
        },
        listEpisodes: async (filters: Readonly<Record<string, unknown>>, page: { readonly limit: number; readonly cursor?: string }) => {
            const batchId = filters.batchId;
            if (typeof batchId === "string") {
                const rows = cohortEpisodes.get(batchId) ?? [];
                return { rows, total: rows.length, nextCursor: null };
            }
            episodeQueries.push({ filters, page });
            return { rows: [], total: 0, nextCursor: null };
        },
        listFindings: async (filters: Readonly<Record<string, unknown>>, page: { readonly limit: number; readonly cursor?: string }) => {
            operationPageQueries.push({ resource: "findings", filters, page });
            return { rows: [], total: 0, nextCursor: null };
        },
        listComparisons: async (
            filters: Readonly<Record<string, unknown>>,
            page: { readonly limit: number; readonly cursor?: string } = DEFAULT_OPERATION_PAGE
        ) => {
            operationPageQueries.push({ resource: "comparisons", filters, page });
            const isMatches = filters.benchmarkId === comparison.benchmarkId && filters.experimentId === comparison.experimentId;
            return { rows: isMatches ? [comparison] : [], total: isMatches ? 1 : 0, nextCursor: null };
        },
        listBenchmarks: async (filters: Readonly<Record<string, unknown>>, page: { readonly limit: number; readonly cursor?: string }) => {
            operationPageQueries.push({ resource: "benchmarks", filters, page });
            return { rows: [], total: 0, nextCursor: null };
        },
        listExperiments: async (filters: Readonly<Record<string, unknown>>, page: { readonly limit: number; readonly cursor?: string }) => {
            operationPageQueries.push({ resource: "experiments", filters, page });
            return { rows: [], total: 0, nextCursor: null };
        },
        listHumanStudies: async (filters: Readonly<Record<string, unknown>>, page: { readonly limit: number; readonly cursor?: string }) => {
            operationPageQueries.push({ resource: "human-studies", filters, page });
            return { rows: [], total: 0, nextCursor: null };
        },
        listReviews: async (filters: Readonly<Record<string, unknown>>, page: { readonly limit: number; readonly cursor?: string }) => {
            operationPageQueries.push({ resource: "reviews", filters, page });
            if (reviewReadError !== undefined) throw reviewReadError;
            const rows = persistedReviewRows.filter(
                (review) =>
                    (filters.kind === undefined || filters.kind === review.kind) &&
                    (filters.episodeId === undefined || filters.episodeId === review.episodeId)
            );
            return { rows, total: rows.length, nextCursor: null };
        },
        getEpisode: async (_workspaceId: string, episodeId: string) => episodes.get(episodeId) ?? null,
        getBatch: async (_workspaceId: string, batchId: string) => batches.get(batchId) ?? null,
        getLatestReviewForEpisode: async (_workspaceId: string, episodeId: string) =>
            reviews.values().find((review) => review.episodeId === episodeId) ?? null,
        getLatestDiscoveryReviewForEpisode: async (_workspaceId: string, episodeId: string) => discoveryReviews.get(episodeId) ?? null,
        getLatestReview: async (_workspaceId: string, _episodeId: string, reviewId: string) => reviews.get(reviewId) ?? null,
        getLatestComparison: async () => comparison,
        getLatestFindingByFingerprint: async () => null,
        getFinding: async () => null,
        insertBatch: async (batch: PlaytestBatch) => {
            batches.set(batch.batchId, batch);
        },
        insertReview: async (review: { readonly episodeId: string; readonly reviewId: string }) => {
            reviews.set(review.reviewId, review);
        },
        insertDiscoveryReview: async (review: { readonly episodeId: string }) => {
            discoveryReviews.set(review.episodeId, review);
        },
        getCrossSessionSynthesisForAnalysis: async (_workspaceId: string, analysisId: string) => syntheses.get(analysisId) ?? null,
        insertCrossSessionSynthesis: async (synthesis: { readonly analysisId: string }) => {
            syntheses.set(synthesis.analysisId, synthesis);
        }
    } as unknown as PlaytestingRepositoryOps;
    const humanStudyBuildA = "a".repeat(40);
    const humanStudyBuildB = "b".repeat(40);
    const humanStudyPreferencePlan = {
        analysisPlanRef: "preference-analysis-v1",
        questionVersion: "preference-question-v1",
        questionHash: "9".repeat(64),
        buildA: { id: humanStudyBuildA, version: "1", contentHash: "f".repeat(64) },
        buildB: { id: humanStudyBuildB, version: "1", contentHash: "e".repeat(64) },
        maximumExclusionRate: 0.25,
        practicalMargin: 0.05,
        minimumIndependentParticipants: 5,
        interval: {
            method: "scipy-binomial-exact",
            libraryVersion: "scipy-1.17.0/numpy-2.3.5/statsmodels-0.14.6",
            confidenceLevel: 0.95,
            resamples: null,
            seed: null
        }
    };
    const humanStudyDefinition = {
        schema: "autodev-playtest-human-study-v1",
        studyId: "study-operation-parity",
        version: 1,
        workspaceId: WORKSPACE_ID,
        benchmarkId: "benchmark-human-study-operation-parity",
        allowedBuilds: [
            { id: humanStudyBuildA, version: "1", contentHash: "f".repeat(64) },
            { id: humanStudyBuildB, version: "1", contentHash: "e".repeat(64) }
        ],
        preferencePlan: humanStudyPreferencePlan,
        pxiItemConstructMappingHash: null,
        instrument: "miniPXI",
        instrumentVersion: "miniPXI-v1",
        instrumentHash: "e".repeat(64),
        consentVersion: "consent-v1",
        consentScope: "post-play",
        responseWindowMs: 86_400_000,
        minimumExposureMs: 60_000,
        orderDesign: "AB/BA",
        independentUnit: "participant",
        missingItemPolicy: "null-construct",
        invitedCount: 10,
        eligibleCount: 10,
        respondedCount: 0,
        withdrawnCount: 0,
        createdAt: FIXTURE_NOW
    };
    const humanStudies = new Map<string, HumanPlaytestStudy>();
    const humanStudyBenchmark = {
        benchmarkId: humanStudyDefinition.benchmarkId,
        workspaceId: WORKSPACE_ID,
        referenceBuildSha: humanStudyBuildA
    } as never;
    const humanStudyRepository = {
        getLatestHumanStudy: async (_workspaceId: string, studyId: string) => humanStudies.get(studyId) ?? null,
        getLatestBenchmark: async () => humanStudyBenchmark,
        listExperiments: async () =>
            ({
                rows: [
                    {
                        experimentId: "experiment-human-study-operation-parity",
                        benchmarkId: humanStudyDefinition.benchmarkId,
                        state: "approved",
                        baseline: { id: humanStudyBuildA, version: "1" },
                        treatment: { id: humanStudyBuildB, version: "1" }
                    }
                ],
                total: 1,
                nextCursor: null
            }) as never,
        getEpisodesByIds: async (_workspaceId: string, _episodeIds: readonly string[]) => [],
        insertHumanStudy: async (study: HumanPlaytestStudy) => {
            humanStudies.set(study.studyId, study);
        }
    };
    const restrictedHumanResponses = {
        registerStudy: () => undefined,
        recordConsent: () => undefined,
        importRows: () => ({
            revision: 1,
            acceptedCount: 0,
            unchangedCount: 0,
            rejected: [],
            quarantined: [],
            retainedParticipants: 0
        }),
        importPreferenceRows: () => ({
            revision: 1,
            acceptedCount: 0,
            unchangedCount: 0,
            rejected: [],
            quarantined: [],
            retainedParticipants: 0
        }),
        withdrawParticipant: () => ({ revision: 1, retainedParticipants: null }),
        getHumanValidationSummary: () => null,
        getHumanPreferenceSummary: () => null,
        getPairedDifferenceSummaries: () => [],
        listQuarantine: () => [],
        listPreferenceQuarantines: () => [],
        resolveQuarantine: () => undefined,
        resolvePreferenceQuarantine: () => undefined
    } as unknown as NonNullable<PlaytestMcpOptions["restrictedHumanResponseRepository"]>;
    const humanStudyApprovalRepository = {
        read: (workspaceId: string) => (workspaceId === WORKSPACE_ID ? { ...approved, humanStudyAllowed: true, revokedAt: null } : null)
    } as unknown as NonNullable<PlaytestMcpOptions["humanStudyApprovalRepository"]>;
    const sessionState: { current: PlaytestMcpSession } = {
        current: {
            workspaceId: WORKSPACE_ID,
            role: "root",
            actor: TRUSTED_ACTOR,
            taskId: "task-playtesting-parity",
            runId: "run-playtesting-parity",
            repositoryRoot: null
        }
    };
    const sessionProvider = { current: () => sessionState.current };
    const approvalRepository = {
        read: (workspaceId: string) => (workspaceId === WORKSPACE_ID ? approved : null)
    } as unknown as NonNullable<PlaytestMcpOptions["approvalRepository"]>;
    const playtestRunControl = {
        listActiveRuns: async (session: PlaytestMcpSession, workspaceId: string) => {
            calls.push({ workspaceId, actor: session.actor, role: session.role });
            return [{ batchId: "batch-1" }];
        },
        startRun: async (session: PlaytestMcpSession, launchRequest: PlaytestLaunchRequest) => {
            const operation = launchRequest.mode === "adapter-accelerated" && launchRequest.operation.kind === "branch" ? "branch" : "run";
            recordControlCall(operation, session, launchRequest.workspaceId);
            return {
                batchId: "batch-" + operation + "-parity",
                assignmentCount: 1,
                assignmentIds: ["assignment-" + operation + "-parity"],
                sessions: [],
                createdAt: FIXTURE_NOW,
                status: "running"
            };
        },
        recordComparisonDecision: async (
            session: PlaytestMcpSession,
            workspaceId: string,
            _comparisonId: string,
            _expectedVersion: number,
            _disposition: "promote" | "hold",
            _reason: string
        ) => {
            recordControlCall("decideComparison", session, workspaceId);
            return comparison;
        },
        prepareCrossSessionReview: async (session: PlaytestMcpSession, workspaceId: string, episodeIds: readonly string[]) => {
            recordControlCall("prepareCrossSessionReview", session, workspaceId);
            return {
                packets: [],
                receipts: episodeIds.map((episodeId) => ({
                    episodeId,
                    batchId: null,
                    reason: "unknown-session" as const,
                    detail: "No persisted episode exists for the requested selection."
                })),
                budget: []
            };
        },
        listAnalystReviewRuns: async (session: PlaytestMcpSession, workspaceId: string) => {
            recordControlCall("listAnalystReviewRuns", session, workspaceId);
            return { runs: [], syntheses: [] };
        },
        dispatchCrossSessionReview: async (session: PlaytestMcpSession, workspaceId: string, episodeIds: readonly string[]) => {
            recordControlCall("dispatchCrossSessionReview", session, workspaceId);
            return {
                run: null,
                packets: [],
                receipts: episodeIds.map((episodeId) => ({
                    episodeId,
                    batchId: null,
                    reason: "unknown-session" as const,
                    detail: "No persisted episode exists for the requested selection."
                })),
                budget: []
            };
        },
        lookupRunByRequest: async (session: PlaytestMcpSession, workspaceId: string, requestId: string) => {
            recordAuthority("lookupRequest", session, workspaceId);
            return {
                requestId,
                state: "not-found" as const,
                batchId: null,
                assignmentCount: null,
                assignmentIds: [],
                sessions: [],
                createdAt: null,
                status: null
            };
        },
        waitForRun: async (session: PlaytestMcpSession, workspaceId: string, batchId: string) => {
            recordAuthority("wait", session, workspaceId);
            return { batchId, status: "running" as const, cancellationReason: null, result: null, error: null };
        },
        cancelRun: async (session: PlaytestMcpSession, workspaceId: string, batchId: string) => {
            recordAuthority("cancel", session, workspaceId);
            return { batchId, cancellationRequested: true };
        },
        getCapabilities: async (_session: PlaytestMcpSession, workspaceId: string) => ({
            workspaceId,
            workspaceEnabled: true,
            workspaceCatalog: "valid" as const,
            approved: true,
            approvalRevision: 1,
            buildSha: FIXTURE_BUILD_SHA,
            gameBuild: "fixture-build",
            allowedScenarios: ["tutorial"],
            approvedPolicies: ["random"],
            supportedPolicies: ["random"],
            runnablePolicies: ["random"],
            unsupportedApprovedPolicies: [],
            configurationStatus: "validated" as const,
            maxBatchAssignments: 1,
            runnableAssignments: [
                {
                    scenarioId: "tutorial",
                    scenarioFamily: "tutorial",
                    policyId: "random",
                    policyVersion: "1",
                    cohort: "fixture",
                    strategy: "random",
                    maxStepsPerEpisode: 1
                }
            ],
            admissibleSeeds: null,
            policyProfiles: [{ policyId: "random", version: "1", cohort: "fixture", strategy: "random" }],
            limits: approved.limits,
            issueReporting: "disabled" as const,
            configuredIssueReporting: "disabled" as const,
            humanStudyAllowed: false,
            revokedAt: null,
            runPreflight: "required-at-start" as const
        })
    } as unknown as PlaytestRunControl & Partial<PlaytestAnalystReviewDispatch>;
    const readinessCalls = { startIfIdle: 0, retry: 0 };
    const playtestingOptions = {
        sessionProvider,
        playtestRepository,
        playtestRunControl,
        approvalRepository,
        playtestingHumanStudyRepository: humanStudyRepository,
        restrictedHumanResponseRepository: restrictedHumanResponses,
        humanStudyApprovalRepository,
        readWorkspaceCatalog: () => ({
            status: "valid" as const,
            workspaces: [{ id: WORKSPACE_ID, baseBranch: "main", enabled: true, agentRoles: null }]
        }),
        playtestingDataReadiness: {
            status: () => "ready" as const,
            startIfIdle: () => {
                readinessCalls.startIfIdle += 1;
            },
            retry: () => {
                readinessCalls.retry += 1;
            }
        },
        capabilityActor: { actor: TRUSTED_ACTOR, role: "operator" as const },
        capabilityVisualTargetRepository: { list: () => [] },
        visualReadinessProbes: {
            visualDriverAvailable: () => true,
            smartDirectPolicyAvailable: async () => true,
            oneJevLocalPolicyAvailable: async () => true
        },
        prepareSandboxHandler: preparer.prepare,
        artifactStoreForWorkspace: (workspaceId: string) => {
            assert.equal(workspaceId, WORKSPACE_ID);
            return artifacts;
        }
    };
    const options = playtestingOptions;
    const playtestingCli = createPlaytestingOperationsCli(options);
    const rootCli = createAutoDevelopmentCli({
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT
        },
        operatorActor: TRUSTED_ACTOR,
        playtestingOptions
    });
    const cliPlaytestingOperationOutput = async (operation: string): Promise<unknown> => {
        const output: string[] = [];
        let exitCode: number | undefined = 0;
        await rootCli.serve(["playtesting", operation, "--json"], {
            exit: (code) => {
                exitCode = code;
            },
            stdout: (chunk) => {
                output.push(chunk);
            }
        });
        assert.equal(exitCode, 0, operation);
        const envelope = JSON.parse(output.join("")) as { readonly ok?: boolean; readonly data?: unknown };
        return envelope.ok === true ? envelope.data : envelope;
    };

    let help = "";
    await playtestingCli.serve(["activeRuns", "--help"], {
        stdout: (chunk) => {
            help += chunk;
        },
        exit: () => undefined
    });
    assert.match(help, /activeRuns/u);
    assert.match(help, /List active run identifiers/u);

    const response = await rootCli.fetch(
        new Request("http://localhost/playtesting/activeRuns", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ workspaceId: WORKSPACE_ID })
        })
    );
    assert.equal(response.status, 200);
    const httpResult = (await response.json()) as { readonly ok: boolean; readonly data: unknown };
    assert.equal(httpResult.ok, true);
    assert.deepEqual(httpResult.data, { runs: [{ batchId: "batch-1" }] });
    assert.deepEqual(await cliPlaytestingOperationOutput("activeRuns"), httpResult.data);
    assert.deepEqual(calls, [
        { workspaceId: WORKSPACE_ID, actor: TRUSTED_ACTOR, role: "root" },
        { workspaceId: WORKSPACE_ID, actor: TRUSTED_ACTOR, role: "root" }
    ]);

    const episodeParameters = new URLSearchParams({
        workspaceId: WORKSPACE_ID,
        q: "  boss fight ",
        startedAtFrom: "2025-03-01T00:00:00Z",
        startedAtTo: "2025-03-02T00:00:00+00:00",
        limit: "7",
        cursor: "cursor-1"
    });
    const episodeResponse = await rootCli.fetch(new Request(`http://localhost/playtesting/listEpisodes?${episodeParameters}`));
    assert.equal(episodeResponse.status, 200, await episodeResponse.clone().text());
    const episodeHttpResult = (await episodeResponse.json()) as { readonly ok: boolean; readonly data: unknown };
    assert.equal(episodeHttpResult.ok, true);
    assert.deepEqual(episodeHttpResult.data, {
        schema: "autodev-control-playtesting-page-v1",
        workspaceId: WORKSPACE_ID,
        resource: "episodes",
        readOnly: true,
        page: { rows: [], total: 0, nextCursor: null }
    });
    assert.deepEqual(episodeQueries[0], {
        filters: {
            workspaceId: WORKSPACE_ID,
            query: "boss fight",
            startedAtFrom: "2025-03-01T00:00:00Z",
            startedAtTo: "2025-03-02T00:00:00+00:00"
        },
        page: { limit: 7, cursor: "cursor-1" }
    });

    const defaultEpisodeResponse = await rootCli.fetch(
        new Request(`http://localhost/playtesting/listEpisodes?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`)
    );
    assert.equal(defaultEpisodeResponse.status, 200);
    assert.deepEqual(episodeQueries[1], {
        filters: { workspaceId: WORKSPACE_ID },
        page: { limit: 50 }
    });

    const invalidEpisodeResponse = await rootCli.fetch(
        new Request(`http://localhost/playtesting/listEpisodes?workspaceId=${encodeURIComponent(WORKSPACE_ID)}&unexpected=1`)
    );
    assert.ok(invalidEpisodeResponse.status >= 400);
    assert.equal(episodeQueries.length, 2, "invalid episode filters do not reach the repository");

    const server = createPlaytestMcpServer(options);
    const registeredTools = (server as any)._registeredTools as Record<
        string,
        {
            readonly handler: (input: Record<string, unknown>) => Promise<{
                readonly isError?: boolean;
                readonly content: readonly { readonly text: string }[];
            }>;
        }
    >;
    const commands = Cli.toCommands.get(playtestingCli);
    assert.ok(commands, "the canonical CLI definitions are available to Incur MCP projection");
    const canonicalMcpTools = Mcp.collectTools(commands, []);
    const canonicalMcpNames = canonicalMcpTools.map((tool) => tool.name).sort(OPERATION_NAME_COLLATOR.compare);
    assert.deepEqual(Object.keys(registeredTools).sort(OPERATION_NAME_COLLATOR.compare), canonicalMcpNames);

    const capabilitiesResponse = await rootCli.fetch(
        new Request("http://localhost/playtesting/capabilities", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ workspaceId: WORKSPACE_ID })
        })
    );
    assert.equal(capabilitiesResponse.status, 200, await capabilitiesResponse.clone().text());
    const capabilitiesHttpResult = (await capabilitiesResponse.json()) as { readonly ok: boolean; readonly data: Record<string, unknown> };
    assert.equal(capabilitiesHttpResult.ok, true);
    assert.equal(capabilitiesHttpResult.data.workspaceId, WORKSPACE_ID);
    assert.equal(capabilitiesHttpResult.data.operatorActionsAvailable, true);
    assert.deepEqual(await cliPlaytestingOperationOutput("capabilities"), capabilitiesHttpResult.data);
    assert.match(String(capabilitiesHttpResult.data.capabilityRevision), /^[a-f\d]{64}$/u);
    assert.deepEqual(Object.keys(capabilitiesHttpResult.data.modeReadiness as Record<string, unknown>).toSorted(OPERATION_NAME_COLLATOR.compare), [
        "adapter-accelerated",
        "autonomous-visual",
        "scripted-regression"
    ]);
    const capabilitiesMcpResult = await registeredTools["playtest.capabilities"]!.handler({ workspaceId: WORKSPACE_ID });
    assert.deepEqual(JSON.parse(capabilitiesMcpResult.content[0]!.text), capabilitiesHttpResult.data);

    const mcpResult = await registeredTools["playtest.activeRuns"]!.handler({ workspaceId: WORKSPACE_ID });
    assert.deepEqual(JSON.parse(mcpResult.content[0]!.text), httpResult.data);
    assert.deepEqual(calls[2], { workspaceId: WORKSPACE_ID, actor: TRUSTED_ACTOR, role: "root" });

    const mcpEpisodeResult = await registeredTools["playtest.listEpisodes"]!.handler({
        workspaceId: WORKSPACE_ID,
        q: "boss fight",
        startedAtFrom: "2025-03-01T00:00:00Z",
        startedAtTo: "2025-03-02T00:00:00+00:00",
        limit: 7,
        cursor: "cursor-1"
    });
    assert.deepEqual(JSON.parse(mcpEpisodeResult.content[0]!.text), episodeHttpResult.data);
    assert.deepEqual(episodeQueries[2], episodeQueries[0]);

    const invalidMcpEpisodeResult = await registeredTools["playtest.listEpisodes"]!.handler({
        workspaceId: WORKSPACE_ID,
        startedAtFrom: "2025-03-03T00:00:00Z",
        startedAtTo: "2025-03-02T00:00:00Z"
    });
    assert.equal("isError" in invalidMcpEpisodeResult ? invalidMcpEpisodeResult.isError : false, true);
    assert.equal(episodeQueries.length, 3, "MCP validates invalid ranges before repository access");

    const confirmatoryAnalysisId = "analysis-operation-parity-confirmatory";
    const confirmatoryAggregation = aggregatePlaytestCrossSessionMetrics({
        workspaceId: WORKSPACE_ID,
        analysisId: confirmatoryAnalysisId,
        packets: reviewFixtures.packets.map(({ episode, packet }) => ({
            episodeId: episode.episodeId,
            batchId: episode.batchId,
            packet
        }))
    });
    const confirmatorySession: Partial<PlaytestMcpSession> = {
        analysisId: confirmatoryAnalysisId,
        analysisKind: "confirmatory",
        selectedEpisodeIds: REVIEW_EPISODE_IDS,
        metricAggregation: confirmatoryAggregation
    };
    const discoveryAnalysisId = "analysis-operation-parity-discovery";
    const discoverySession: Partial<PlaytestMcpSession> = {
        analysisId: discoveryAnalysisId,
        analysisKind: "discovery",
        selectedEpisodeIds: [DISCOVERY_EPISODE_ID]
    };
    const beforeDiscoveryPreparation = sessionState.current;
    sessionState.current = { ...sessionState.current, role: "playtest-analyst", ...discoverySession };
    const discoveryPreparationResult = await registeredTools["playtest.prepareReview"]!.handler({
        workspaceId: WORKSPACE_ID,
        episodeId: DISCOVERY_EPISODE_ID
    });
    const discoveryPreparationError = discoveryPreparationResult.content.map((block) => block.text).join("\n");
    assert.notEqual(
        discoveryPreparationResult.isError,
        true,
        `the discovery packet fixture is prepared through the canonical operation: ${discoveryPreparationError || "no error details"}`
    );
    const discoveryPreparation = JSON.parse(discoveryPreparationResult.content[0]!.text) as {
        readonly packet: { readonly packetId: string };
        readonly packetArtifact: { readonly artifactId: string; readonly sha256: string };
    };
    sessionState.current = beforeDiscoveryPreparation;
    const discoveryEvidence = {
        kind: "frame",
        id: discoveryFixtures.frameId,
        step: 0,
        frameIndex: 0
    };
    const discoveryReviewInput = {
        workspaceId: WORKSPACE_ID,
        episodeId: DISCOVERY_EPISODE_ID,
        packetId: discoveryPreparation.packet.packetId,
        packetArtifactId: discoveryPreparation.packetArtifact.artifactId,
        packetSha256: discoveryPreparation.packetArtifact.sha256,
        chronologicalSummary: "The visible stage choice remained on the race setup screen.",
        observations: [
            {
                hypothesisId: "observation-operation-parity",
                status: "hypothesis",
                text: "The race setup displayed a selectable Stage 1 button.",
                evidenceRefs: [discoveryEvidence]
            }
        ],
        interpretations: [
            {
                hypothesisId: "interpretation-operation-parity",
                status: "not-observed",
                text: "The selected stage did not visibly advance to the race.",
                evidenceRefs: [discoveryEvidence]
            }
        ],
        alternativeExplanations: [],
        experiments: []
    };
    const confirmatoryEvidence = {
        kind: "event",
        id: "event-" + REVIEW_EPISODE_IDS[0],
        step: 0,
        revision: 1,
        phaseId: "fixture-phase"
    };
    type RequiredInputOperation = {
        readonly command: string;
        readonly mcpName: string;
        readonly input: Record<string, unknown>;
        readonly role: PlaytestMcpSession["role"];
        readonly session?: Partial<PlaytestMcpSession>;
        readonly authorityCall?: string;
        readonly controlCall?: string;
        readonly cliConfigOptions?: Record<string, unknown>;
    };
    const humanStudyWorkspaceInput = {
        workspaceId: WORKSPACE_ID,
        studyId: humanStudyDefinition.studyId
    };
    const humanStudyImportManifest = {
        studyIdColumn: "studyId",
        responseIdColumn: "responseId",
        revisionColumn: "revision",
        supersedesColumn: "supersedes",
        participantIdColumn: "participantId",
        consentVersionColumn: "consentVersion",
        consentScopeColumn: "consentScope",
        instrumentColumn: "instrument",
        instrumentVersionColumn: "instrumentVersion",
        instrumentHashColumn: "instrumentHash",
        workspaceIdColumn: "workspaceId",
        buildIdColumn: "buildId",
        buildVersionColumn: "buildVersion",
        buildHashColumn: "buildHash",
        episodeIdColumn: "episodeId",
        exposureStartedAtColumn: "exposureStartedAt",
        exposureEndedAtColumn: "exposureEndedAt",
        orderColumn: "order",
        submittedAtColumn: "submittedAt",
        completionStatusColumn: "completionStatus",
        items: [{ itemId: "ENJ", valueColumn: "enj", missingReasonColumn: "enjMissingReason" }]
    };
    const humanStudyPreferenceManifest = {
        studyIdColumn: "studyId",
        responseIdColumn: "responseId",
        revisionColumn: "revision",
        supersedesColumn: "supersedes",
        participantIdColumn: "participantId",
        consentVersionColumn: "consentVersion",
        consentScopeColumn: "consentScope",
        workspaceIdColumn: "workspaceId",
        episodeAColumn: "episodeA",
        exposureAStartedAtColumn: "exposureAStartedAt",
        exposureAEndedAtColumn: "exposureAEndedAt",
        episodeBColumn: "episodeB",
        exposureBStartedAtColumn: "exposureBStartedAt",
        exposureBEndedAtColumn: "exposureBEndedAt",
        orderColumn: "order",
        submittedAtColumn: "submittedAt",
        answerColumn: "answer"
    };
    const runOperationInput = {
        launchRequest: {
            schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
            mode: "adapter-accelerated",
            workspaceId: WORKSPACE_ID,
            requestId: "request-operation-parity-run",
            capabilityRevision: "a".repeat(64),
            operation: { kind: "batch", assignments: [{ scenario: "tutorial", policy: "random", seed: "seed-operation-parity-run" }] }
        }
    };
    const branchOperationInput = {
        launchRequest: {
            schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
            mode: "adapter-accelerated",
            workspaceId: WORKSPACE_ID,
            requestId: "request-operation-parity-branch",
            capabilityRevision: "a".repeat(64),
            operation: {
                kind: "branch",
                parentEpisodeId: REVIEW_EPISODE_IDS[0],
                branchStep: 0,
                alternativeActionId: "wait",
                maxSteps: 1
            }
        }
    };
    const confirmatoryReviewInput = {
        workspaceId: WORKSPACE_ID,
        episodeId: REVIEW_EPISODE_IDS[0],
        packetId: reviewFixtures.packets[0]!.packet.packetId,
        packetArtifactId: reviewFixtures.packets[0]!.artifact.artifactId,
        packetSha256: reviewFixtures.packets[0]!.artifact.sha256,
        chronologicalSummary: "The policy selected jump while the trace recorded a collision.",
        status: "hypothesis",
        evidenceRefs: [confirmatoryEvidence],
        observations: [{ text: "Jump emitted a collision.", evidenceRefs: [confirmatoryEvidence] }],
        interpretations: [{ text: "The collision may reflect an agency issue.", evidenceRefs: [confirmatoryEvidence] }],
        dimensionEvidence: [],
        alternativeExplanations: [],
        reportCompleteness: {
            crossSessionContext: { status: "unavailable", reason: "This fixture submits one session review." },
            alternatives: { status: "none-identified", reason: "No alternative was identified in this fixture." },
            experiments: { status: "none-recommended", reason: "No experiment is recommended in this fixture." },
            followUp: { status: "none", reason: "No follow-up is needed for this parity fixture." }
        },
        experiments: [],
        findings: [],
        rubricHash: FIXTURE_RUBRIC_HASH
    };
    const crossSessionSynthesisInput = {
        summary: "Both selected sessions record the same fixture event.",
        claims: [
            {
                kind: "pattern",
                text: "The same event is present in both selected sessions.",
                evidenceRefs: reviewFixtures.packets.map(({ episode, packet }) => ({
                    episodeId: episode.episodeId,
                    packetId: packet.packetId,
                    locator: { kind: "episode", id: episode.episodeId }
                }))
            }
        ],
        experiments: []
    };
    const requiredInputOperations: readonly RequiredInputOperation[] = [
        {
            command: "registerHumanStudy",
            mcpName: "playtest.registerHumanStudy",
            input: { study: humanStudyDefinition },
            role: "operator",
            cliConfigOptions: { study: humanStudyDefinition }
        },
        {
            command: "recordHumanConsent",
            mcpName: "playtest.recordHumanConsent",
            input: { ...humanStudyWorkspaceInput, participantId: "participant-parity", consentVersion: "consent-v1", consentScope: "post-play" },
            role: "operator"
        },
        {
            command: "importHumanResponses",
            mcpName: "playtest.importHumanResponses",
            input: { ...humanStudyWorkspaceInput, format: "json", manifest: humanStudyImportManifest, exportText: "[]" },
            role: "operator",
            cliConfigOptions: { format: "json", manifest: humanStudyImportManifest }
        },
        {
            command: "importHumanPreferenceResponses",
            mcpName: "playtest.importHumanPreferenceResponses",
            input: { ...humanStudyWorkspaceInput, format: "json", manifest: humanStudyPreferenceManifest, exportText: "[]" },
            role: "operator",
            cliConfigOptions: { format: "json", manifest: humanStudyPreferenceManifest }
        },
        {
            command: "withdrawHumanParticipant",
            mcpName: "playtest.withdrawHumanParticipant",
            input: { ...humanStudyWorkspaceInput, participantId: "participant-parity" },
            role: "operator"
        },
        {
            command: "humanValidationSummary",
            mcpName: "playtest.humanValidationSummary",
            input: { ...humanStudyWorkspaceInput, buildSha: humanStudyBuildA, aBuildSha: humanStudyBuildA, bBuildSha: humanStudyBuildB },
            role: "control-viewer"
        },
        {
            command: "listHumanQuarantines",
            mcpName: "playtest.listHumanQuarantines",
            input: humanStudyWorkspaceInput,
            role: "operator"
        },
        {
            command: "listHumanPreferenceQuarantines",
            mcpName: "playtest.listHumanPreferenceQuarantines",
            input: humanStudyWorkspaceInput,
            role: "operator"
        },
        {
            command: "resolveHumanQuarantine",
            mcpName: "playtest.resolveHumanQuarantine",
            input: { ...humanStudyWorkspaceInput, responseIdToKeep: "response-parity" },
            role: "operator"
        },
        {
            command: "resolveHumanPreferenceQuarantine",
            mcpName: "playtest.resolveHumanPreferenceQuarantine",
            input: { ...humanStudyWorkspaceInput, responseIdToKeep: "preference-parity" },
            role: "operator"
        },
        {
            command: "readDataReadiness",
            mcpName: "playtest.readDataReadiness",
            input: { workspaceId: WORKSPACE_ID },
            role: "root"
        },
        {
            command: "initializeData",
            mcpName: "playtest.initializeData",
            input: { workspaceId: WORKSPACE_ID },
            role: "root"
        },
        {
            command: "lookupRequest",
            mcpName: "playtest.lookupRequest",
            input: { requestId: "request-parity-1" },
            role: "root",
            authorityCall: "lookupRequest"
        },
        {
            command: "wait",
            mcpName: "playtest.wait",
            input: { batchId: "batch-parity-1" },
            role: "root",
            authorityCall: "wait"
        },
        {
            command: "cancel",
            mcpName: "playtest.cancel",
            input: { batchId: "batch-parity-1" },
            role: "root",
            authorityCall: "cancel"
        },
        {
            command: "run",
            mcpName: "playtest.run",
            input: runOperationInput,
            role: "root",
            controlCall: "run",
            cliConfigOptions: runOperationInput
        },
        {
            command: "branch",
            mcpName: "playtest.branch",
            input: branchOperationInput,
            role: "root",
            controlCall: "branch",
            cliConfigOptions: branchOperationInput
        },
        {
            command: "readEpisode",
            mcpName: "playtest.readEpisode",
            input: { workspaceId: WORKSPACE_ID, episodeId: REVIEW_EPISODE_IDS[0] },
            role: "root"
        },
        {
            command: "readEpisode",
            mcpName: "playtest.readEpisode",
            input: { workspaceId: WORKSPACE_ID, episodeId: DISCOVERY_EPISODE_ID },
            role: "root"
        },
        {
            command: "readWindow",
            mcpName: "playtest.readWindow",
            input: {
                workspaceId: WORKSPACE_ID,
                episodeId: REVIEW_EPISODE_IDS[0],
                artifactId: "trace-" + REVIEW_EPISODE_IDS[0],
                fromStep: 0,
                toStep: 0
            },
            role: "root"
        },
        {
            command: "listBatches",
            mcpName: "playtest.listBatches",
            input: { workspaceId: WORKSPACE_ID, buildSha: "f".repeat(40), status: "completed", limit: 25 },
            role: "control-viewer"
        },
        {
            command: "listComparisons",
            mcpName: "playtest.listComparisons",
            input: {
                workspaceId: WORKSPACE_ID,
                benchmarkId: comparison.benchmarkId,
                experimentId: comparison.experimentId,
                decision: comparison.decision,
                limit: 25
            },
            role: "control-viewer"
        },
        {
            command: "listBenchmarks",
            mcpName: "playtest.listBenchmarks",
            input: {
                workspaceId: WORKSPACE_ID,
                referenceBuildSha: "f".repeat(40),
                measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
                limit: 25
            },
            role: "control-viewer"
        },
        {
            command: "listExperiments",
            mcpName: "playtest.listExperiments",
            input: { workspaceId: WORKSPACE_ID, benchmarkId: comparison.benchmarkId, limit: 25 },
            role: "control-viewer"
        },
        {
            command: "listHumanStudies",
            mcpName: "playtest.listHumanStudies",
            input: {
                workspaceId: WORKSPACE_ID,
                benchmarkId: humanStudyDefinition.benchmarkId,
                instrument: humanStudyDefinition.instrument,
                approved: "true",
                limit: 23,
                cursor: "human-studies-cursor"
            },
            role: "control-viewer"
        },
        {
            command: "listReviews",
            mcpName: "playtest.listReviews",
            input: { workspaceId: WORKSPACE_ID, episodeId: REVIEW_EPISODE_IDS[0], kind: "confirmatory" },
            role: "control-viewer"
        },
        {
            command: "listReviews",
            mcpName: "playtest.listReviews",
            input: {
                workspaceId: WORKSPACE_ID,
                episodeId: DISCOVERY_EPISODE_ID,
                kind: "discovery",
                limit: 17,
                cursor: " reviews-cursor "
            },
            role: "control-viewer"
        },
        {
            command: "compare",
            mcpName: "playtest.compare",
            input: { workspaceId: WORKSPACE_ID, benchmarkId: comparison.benchmarkId, experimentId: comparison.experimentId },
            role: "root"
        },
        {
            command: "decideComparison",
            mcpName: "playtest.decideComparison",
            input: {
                workspaceId: WORKSPACE_ID,
                comparisonId: comparison.comparisonId,
                expectedVersion: comparison.version,
                disposition: "hold",
                reason: "operation parity fixture decision"
            },
            role: "root",
            controlCall: "decideComparison"
        },
        ...REVIEW_EPISODE_IDS.map((episodeId) => ({
            command: "prepareReview",
            mcpName: "playtest.prepareReview",
            input: { workspaceId: WORKSPACE_ID, episodeId },
            role: "playtest-analyst" as const,
            session: confirmatorySession
        })),
        {
            command: "prepareReview",
            mcpName: "playtest.prepareReview",
            input: { workspaceId: WORKSPACE_ID, episodeId: DISCOVERY_EPISODE_ID },
            role: "playtest-analyst",
            session: discoverySession
        },
        {
            command: "prepareCrossSessionReview",
            mcpName: "playtest.prepareCrossSessionReview",
            input: { workspaceId: WORKSPACE_ID, episodeIds: [...REVIEW_EPISODE_IDS] },
            role: "root",
            controlCall: "prepareCrossSessionReview"
        },
        {
            command: "listAnalystReviewRuns",
            mcpName: "playtest.listAnalystReviewRuns",
            input: { workspaceId: WORKSPACE_ID },
            role: "playtest-analyst",
            controlCall: "listAnalystReviewRuns"
        },
        {
            command: "dispatchCrossSessionReview",
            mcpName: "playtest.dispatchCrossSessionReview",
            input: { workspaceId: WORKSPACE_ID, episodeIds: ["episode-parity"] },
            role: "operator",
            controlCall: "dispatchCrossSessionReview"
        },
        {
            command: "submitDiscoveryReview",
            mcpName: "playtest.submitDiscoveryReview",
            input: discoveryReviewInput,
            role: "playtest-analyst",
            session: discoverySession,
            cliConfigOptions: discoveryReviewInput
        },
        {
            command: "submitReview",
            mcpName: "playtest.submitReview",
            input: confirmatoryReviewInput,
            role: "playtest-analyst",
            session: confirmatorySession,
            cliConfigOptions: confirmatoryReviewInput
        },
        {
            command: "submitCrossSessionSynthesis",
            mcpName: "playtest.submitCrossSessionSynthesis",
            input: crossSessionSynthesisInput,
            role: "playtest-analyst",
            session: confirmatorySession,
            cliConfigOptions: crossSessionSynthesisInput
        },
        {
            command: "policyValidity",
            mcpName: "playtest.policyValidity",
            input: { workspaceId: WORKSPACE_ID, batchId: REVIEW_BATCH_ID },
            role: "root"
        },
        {
            command: "cohortMixShift",
            mcpName: "playtest.cohortMixShift",
            input: {
                workspaceId: WORKSPACE_ID,
                referenceBatchId: cohortReferenceBatchId,
                candidateBatchId: cohortCandidateBatchId,
                metricId: "legal-action-rejection"
            },
            role: "root"
        }
    ];
    const optionalInputOperations: readonly RequiredInputOperation[] = [
        {
            command: "findings",
            mcpName: "playtest.findings",
            input: {
                workspaceId: WORKSPACE_ID,
                findingId: "finding-" + "a".repeat(64),
                evidenceStatus: "verified",
                limit: 10
            },
            role: "control-viewer"
        }
    ];
    const operationNamesInParityCases = [
        ...new Set([...requiredInputOperations, ...optionalInputOperations].map((operation) => operation.mcpName))
    ].sort(OPERATION_NAME_COLLATOR.compare);
    assert.deepEqual(
        operationNamesInParityCases,
        [...EXECUTION_PARITY_FIXTURE_GROUPS["playtesting operation definition parity"]!].sort(OPERATION_NAME_COLLATOR.compare),
        "Playtesting CLI, MCP, and HTTP parity cases match the aggregate operation inventory"
    );
    const globalInputSchema = Cli.toGlobals.get(playtestingCli)?.schema as
        { readonly safeParse?: (value: unknown) => { readonly success: boolean } } | undefined;
    const requiredMcpToolNames = canonicalMcpTools
        .filter((tool) => {
            const command = (tool as unknown as { readonly command: Record<string, unknown> }).command;
            return [command.args, command.options, globalInputSchema].some((schema) => {
                if (typeof schema !== "object" || schema === null || !("safeParse" in schema)) return false;
                const safeParse = (schema as { readonly safeParse?: (value: unknown) => { readonly success: boolean } }).safeParse;
                return typeof safeParse === "function" && !safeParse.call(schema, {}).success;
            });
        })
        .map((tool) => tool.name);
    const operationNamesRequiringParityFixtures = [
        ...new Set([...requiredMcpToolNames, ...optionalInputOperations.map((operation) => operation.mcpName)])
    ].sort(OPERATION_NAME_COLLATOR.compare);
    assert.deepEqual(
        operationNamesInParityCases,
        operationNamesRequiringParityFixtures,
        "every required-input and explicitly fixture-backed optional Playtesting operation executes through the CLI, MCP, and authenticated HTTP"
    );

    const openApi = Openapi.fromCli(rootCli);
    const apiPaths = openApi.paths as Record<string, Record<string, unknown>>;
    assert.equal(playtestEpisodeReadOutputSchema, controlApiPlaytestingEpisodeDetailResponseSchema);
    assertPlaytestingCapabilitiesOpenApiSchema(apiPaths);
    assertPlaytestingActiveRunsOpenApiSchema(apiPaths, (openApi.components?.schemas ?? {}) as Record<string, unknown>);
    assertReadEpisodeOpenApiSchema(apiPaths);
    const generatedQueryOperations = {
        listBatches: { method: "get", fields: ["workspaceId", "limit", "cursor", "buildSha", "status"] },
        listComparisons: { method: "get", fields: ["workspaceId", "limit", "cursor", "benchmarkId", "experimentId", "decision"] },
        listBenchmarks: { method: "get", fields: ["workspaceId", "limit", "cursor", "referenceBuildSha", "measurementVersion"] },
        listExperiments: { method: "get", fields: ["workspaceId", "limit", "cursor", "benchmarkId", "state"] },
        listHumanStudies: { method: "get", fields: ["workspaceId", "limit", "cursor", "benchmarkId", "instrument", "approved"] },
        listReviews: { method: "get", fields: ["workspaceId", "limit", "cursor", "episodeId", "kind"] },
        findings: { method: "post", fields: ["workspaceId", "limit", "cursor", "findingId", "evidenceStatus"] }
    } as const;
    for (const [command, expected] of Object.entries(generatedQueryOperations)) {
        const commandPath = apiPaths["/playtesting/" + command];
        const operation = commandPath?.[expected.method];
        assert.ok(operation, "Incur generates " + expected.method.toUpperCase() + " for playtest." + command);
        const serialized = JSON.stringify(operation);
        for (const field of expected.fields) {
            assert.ok(serialized.includes(JSON.stringify(field)), "playtest." + command + " OpenAPI includes " + field);
        }
    }
    const cliConfigPath = path.join(artifactHome, "playtesting-cli-config.json");
    const cliOperationResult = async (
        command: string,
        arguments_: readonly string[],
        configOptions?: Record<string, unknown>
    ): Promise<{ readonly exitCode: number | null; readonly output: string }> => {
        const output: string[] = [];
        let exitCode: number | null = 0;
        if (configOptions !== undefined) {
            writeFileSync(
                cliConfigPath,
                JSON.stringify({
                    commands: {
                        playtesting: {
                            commands: {
                                [command]: { options: configOptions }
                            }
                        }
                    }
                })
            );
        }
        await rootCli.serve(["playtesting", command, ...arguments_, ...(configOptions === undefined ? [] : ["--config", cliConfigPath]), "--json"], {
            exit: (code) => {
                exitCode = code;
            },
            stdout: (chunk) => {
                output.push(chunk);
            }
        });
        return { exitCode, output: output.join("") };
    };
    const gatewayOperationResult = async (
        operation: (typeof requiredInputOperations)[number],
        expectedStatusCode: number | null = 200
    ): Promise<{ readonly statusCode: number; readonly data?: unknown; readonly body: string }> => {
        const operationPath = `/playtesting/${operation.command}`;
        const pathItem = apiPaths[operationPath];
        assert.ok(pathItem, operation.mcpName + " has a generated HTTP path");
        const methods = Object.keys(pathItem).filter((method) => ["delete", "get", "patch", "post"].includes(method));
        assert.equal(methods.length, 1, operation.mcpName + " has one generated HTTP method");
        const method = methods[0]!.toUpperCase();
        const isQueryMethod = method === "GET" || method === "DELETE";
        const requestPath = CONTROL_API_OPERATIONS_PATH + operationPath;
        const queryParameters = new URLSearchParams();
        for (const [name, value] of Object.entries(operation.input)) {
            if (Array.isArray(value) && value.every((entry) => ["string", "number", "boolean"].includes(typeof entry))) {
                for (const entry of value) queryParameters.append(name, String(entry));
            } else {
                queryParameters.set(name, typeof value === "string" ? value : (JSON.stringify(value) ?? "undefined"));
            }
        }
        const query = queryParameters.toString();
        const incoming = makeRequest(
            method,
            requestPath + (isQueryMethod && query.length > 0 ? "?" + query : ""),
            isQueryMethod ? undefined : operation.input
        );
        Object.assign(incoming.headers, {
            authorization: "Bearer " + SERVICE_TOKEN,
            "x-autodev-actor": TRUSTED_ACTOR
        });
        const recordedResponse = responseRecorder();
        const handled = await didHandleControlApiRequest(incoming, recordedResponse, requestPath, {
            repositoryRoot: REPOSITORY_ROOT,
            operationsCliFactory: (environment, actor) => {
                assert.equal(actor.actor, TRUSTED_ACTOR);
                assert.equal(actor.role, "operator");
                return createAutoDevelopmentCli({ environment, operatorActor: actor.actor, playtestingOptions });
            }
        });
        assert.equal(handled, true, operation.mcpName + " is served by the authenticated Control API gateway");
        if (expectedStatusCode !== null) {
            assert.equal(
                recordedResponse.statusCode,
                expectedStatusCode,
                operation.mcpName + " authenticated HTTP execution status: " + recordedResponse.body
            );
        }
        const envelope = responseBody(recordedResponse);
        assert.ok(envelope);
        return { statusCode: recordedResponse.statusCode, data: envelope.data, body: recordedResponse.body };
    };

    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousViewers = process.env.AUTODEV_CONTROL_VIEWERS;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_VIEWERS = "";
    process.env.AUTODEV_CONTROL_OPERATORS = TRUSTED_ACTOR;
    try {
        for (const operation of [...requiredInputOperations, ...optionalInputOperations]) {
            const priorSession = sessionState.current;
            sessionState.current = { ...sessionState.current, role: operation.role, ...operation.session };
            try {
                const cliArguments = Object.entries(operation.input)
                    .filter(([name]) => operation.cliConfigOptions === undefined || !Object.hasOwn(operation.cliConfigOptions, name))
                    .flatMap(([name, value]) => {
                        const flag = "--" + name.replaceAll(/[A-Z]/gu, (letter) => "-" + letter.toLowerCase());
                        if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
                            return value.flatMap((entry) => [flag, entry]);
                        }
                        return [flag, typeof value === "string" ? value : (JSON.stringify(value) ?? "undefined")];
                    });
                const cliResult = await cliOperationResult(operation.command, cliArguments, operation.cliConfigOptions);
                if (operation.command === "registerHumanStudy") {
                    humanStudies.delete(humanStudyDefinition.studyId);
                }
                const operationMcpResult = await callIncurMcpTool(rootCli, operation.mcpName, operation.input);
                assert.notEqual(
                    operationMcpResult.isError,
                    true,
                    operation.mcpName + " MCP execution succeeds: " + (operationMcpResult.content?.[0]?.text ?? "missing error details")
                );
                const mcpData = normalizePlaytestingParityResult(
                    operationMcpResult.structuredContent ?? JSON.parse(operationMcpResult.content?.[0]?.text ?? "null")
                );
                if (operation.command === "registerHumanStudy") {
                    humanStudies.delete(humanStudyDefinition.studyId);
                }
                const gatewayResult = await gatewayOperationResult(operation);
                if (operation.command === "listReviews") {
                    const reviewRows = (gatewayResult.data as { readonly rows: readonly { readonly kind: string }[] }).rows;
                    assert.deepEqual(
                        reviewRows.map((row) => row.kind),
                        [operation.input.kind]
                    );
                } else if (operation.command === "importHumanResponses" || operation.command === "importHumanPreferenceResponses") {
                    const canonicalCommand = canonicalMcpTools.find((tool) => tool.name === operation.mcpName)?.command as
                        Record<string, unknown> | undefined;
                    const policy = canonicalCommand?.options
                        ? AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA.get(canonicalCommand.options as never)
                        : undefined;
                    const changes = policy?.audit?.changes;
                    assert.equal(typeof changes, "function", operation.mcpName + " derives audit changes from the canonical operation result");
                    if (typeof changes === "function") {
                        assert.deepEqual(changes(operation.input, gatewayResult.data), {
                            studyId: humanStudyDefinition.studyId,
                            acceptedCount: 0,
                            unchangedCount: 0,
                            rejectedCount: 0,
                            quarantinedCount: 0
                        });
                        assert.equal(changes(undefined, undefined), null, "viewer-denial audit omits unavailable result counts");
                    }
                } else if (operation.command === "readEpisode") {
                    const detail = controlApiPlaytestingEpisodeDetailResponseSchema.parse(gatewayResult.data);
                    assert.equal(detail.schema, CONTROL_API_PLAYTESTING_DETAIL_SCHEMA_ID);
                    assert.equal(detail.workspaceId, WORKSPACE_ID);
                    assert.ok(Object.hasOwn(detail, "record"));
                    assert.ok(Object.hasOwn(detail, "latestReview"));
                    assert.ok(Object.hasOwn(detail, "latestDiscoveryReview"));
                    assert.ok(Object.hasOwn(detail, "visualAssignment"));
                    if (operation.input.episodeId === DISCOVERY_EPISODE_ID) {
                        assert.deepEqual(detail.visualAssignment, {
                            targetId: "fixture-target",
                            targetApprovalId: "fixture-approval",
                            targetRevision: 1,
                            targetOrigin: "http://127.0.0.1:5173",
                            areasOfFocus: "Inspect race setup choices."
                        });
                    } else {
                        assert.equal(detail.visualAssignment, null);
                    }
                }

                assert.equal(cliResult.exitCode, 0, operation.mcpName + " CLI execution succeeds: " + cliResult.output);
                const cliEnvelope = JSON.parse(cliResult.output) as { readonly data?: unknown };
                const cliData = normalizePlaytestingParityResult(cliEnvelope.data ?? cliEnvelope);
                assert.deepEqual(mcpData, cliData, operation.mcpName + " MCP result matches the CLI");
                assert.deepEqual(
                    normalizePlaytestingParityResult(gatewayResult.data),
                    cliData,
                    operation.mcpName + " authenticated HTTP result matches the CLI"
                );
            } finally {
                sessionState.current = priorSession;
            }
        }

        for (const invalidCase of [
            {
                command: "listBatches",
                mcpName: "playtest.listBatches",
                input: { workspaceId: WORKSPACE_ID, status: "invalid-state" },
                role: "control-viewer"
            },
            {
                command: "listComparisons",
                mcpName: "playtest.listComparisons",
                input: { workspaceId: WORKSPACE_ID, decision: "invalid-decision" },
                role: "control-viewer"
            },
            {
                command: "listBenchmarks",
                mcpName: "playtest.listBenchmarks",
                input: { workspaceId: WORKSPACE_ID, referenceBuildSha: "invalid" },
                role: "control-viewer"
            },
            {
                command: "listExperiments",
                mcpName: "playtest.listExperiments",
                input: { workspaceId: WORKSPACE_ID, state: "invalid-state" },
                role: "control-viewer"
            },
            {
                command: "listHumanStudies",
                mcpName: "playtest.listHumanStudies",
                input: { workspaceId: WORKSPACE_ID, instrument: "invalid-instrument" },
                role: "control-viewer"
            },
            {
                command: "listHumanStudies",
                mcpName: "playtest.listHumanStudies",
                input: { workspaceId: WORKSPACE_ID, approved: "yes" },
                role: "control-viewer"
            },
            {
                command: "listReviews",
                mcpName: "playtest.listReviews",
                input: { workspaceId: WORKSPACE_ID, kind: "invalid-kind" },
                role: "control-viewer"
            },
            {
                command: "listReviews",
                mcpName: "playtest.listReviews",
                input: { workspaceId: WORKSPACE_ID, limit: "01" },
                role: "control-viewer"
            },
            {
                command: "findings",
                mcpName: "playtest.findings",
                input: { workspaceId: WORKSPACE_ID, findingId: "invalid-id" },
                role: "control-viewer"
            }
        ]) {
            const priorSession = sessionState.current;
            sessionState.current = { ...sessionState.current, role: "control-viewer" };
            try {
                const cliArguments = Object.entries(invalidCase.input).flatMap(([name, value]) => {
                    const flag = "--" + name.replaceAll(/[A-Z]/gu, (letter) => "-" + letter.toLowerCase());
                    return [flag, String(value)];
                });
                const cliResult = await cliOperationResult(invalidCase.command, cliArguments);
                assert.notEqual(cliResult.exitCode, 0, invalidCase.mcpName + " CLI rejects invalid canonical input");
                const invalidMcpResult = await registeredTools[invalidCase.mcpName]!.handler(invalidCase.input);
                assert.equal(invalidMcpResult.isError, true, invalidCase.mcpName + " MCP rejects invalid canonical input");
                const gatewayResult = await gatewayOperationResult(invalidCase, 400);
                assert.equal(gatewayResult.statusCode, 400, invalidCase.mcpName + " HTTP rejects invalid canonical input");
            } finally {
                sessionState.current = priorSession;
            }
        }

        const listReviewsOperation = requiredInputOperations.find((operation) => operation.command === "listReviews");
        const listHumanStudiesOperation = requiredInputOperations.find((operation) => operation.command === "listHumanStudies");
        assert.ok(listReviewsOperation);
        assert.ok(listHumanStudiesOperation);
        const priorReadSession = sessionState.current;
        sessionState.current = { ...sessionState.current, role: "control-viewer" };
        const repositoryQueriesBeforeCrossWorkspaceReads = operationPageQueries.length;
        try {
            for (const operation of [listHumanStudiesOperation, listReviewsOperation]) {
                const crossWorkspaceOperation = {
                    ...operation,
                    input: { ...operation.input, workspaceId: "other/game" },
                    role: "control-viewer"
                };
                const deniedHttp = await gatewayOperationResult(crossWorkspaceOperation, null);
                assert.ok(deniedHttp.statusCode >= 400, operation.mcpName + " denies cross-workspace HTTP reads");
                const deniedMcp = await registeredTools[operation.mcpName]!.handler(crossWorkspaceOperation.input);
                assert.equal(deniedMcp.isError, true, operation.mcpName + " denies cross-workspace MCP reads");
            }
            assert.equal(
                operationPageQueries.length,
                repositoryQueriesBeforeCrossWorkspaceReads,
                "cross-workspace page reads are rejected before repository access"
            );
        } finally {
            sessionState.current = priorReadSession;
        }
        reviewReadError = new PlaytestInvalidCursorError();
        const invalidCursorResult = await gatewayOperationResult(listReviewsOperation, 400);
        assert.match(invalidCursorResult.body, /autodev_control_playtesting_invalid_cursor/u);
        reviewReadError = new PlaytestSourceUnavailableError("operation parity fixture");
        const unavailableReviewsResult = await gatewayOperationResult(listReviewsOperation, 503);
        assert.match(unavailableReviewsResult.body, /autodev_control_playtesting_source_unavailable/u);
        reviewReadError = undefined;

        const confirmatoryReviewPage = operationPageQueries.find((query) => query.resource === "reviews" && query.filters.kind === "confirmatory");
        assert.deepEqual(confirmatoryReviewPage?.page, { limit: 50 }, "review listing defaults to the direct route's page size");
        const discoveryReviewPage = operationPageQueries.find((query) => query.resource === "reviews" && query.filters.kind === "discovery");
        assert.deepEqual(discoveryReviewPage?.page, { limit: 17, cursor: "reviews-cursor" });
        const humanStudyPage = operationPageQueries.find((query) => query.resource === "human-studies");
        assert.deepEqual(humanStudyPage?.page, { limit: 23, cursor: "human-studies-cursor" });
        assert.equal(humanStudyPage?.filters.approved, true, "human study approval query remains boolean at the repository boundary");

        for (const [resource, filters] of [
            ["batches", { buildSha: "f".repeat(40), status: "completed" }],
            ["comparisons", { benchmarkId: comparison.benchmarkId, experimentId: comparison.experimentId, decision: comparison.decision }],
            ["benchmarks", { referenceBuildSha: "f".repeat(40), measurementVersion: PLAYTESTS_MEASUREMENT_VERSION }],
            ["experiments", { benchmarkId: comparison.benchmarkId }],
            ["human-studies", { benchmarkId: humanStudyDefinition.benchmarkId, instrument: humanStudyDefinition.instrument, approved: true }],
            ["reviews", { episodeId: REVIEW_EPISODE_IDS[0], kind: "confirmatory" }],
            ["reviews", { episodeId: DISCOVERY_EPISODE_ID, kind: "discovery" }],
            ["findings", { findingId: "finding-" + "a".repeat(64), evidenceStatus: "verified" }]
        ] as const) {
            assert.ok(
                operationPageQueries.some(
                    (query) => query.resource === resource && Object.entries(filters).every(([key, value]) => query.filters[key] === value)
                ),
                "playtest." + resource + " passes its canonical filters to the repository"
            );
        }

        const visualReadOperation = {
            command: "readEpisode",
            mcpName: "playtest.readEpisode",
            input: { workspaceId: WORKSPACE_ID, episodeId: DISCOVERY_EPISODE_ID },
            role: "root"
        } as const;
        const originalSession = sessionState.current;
        const originalVisualBatch = batches.get(DISCOVERY_BATCH_ID);
        assert.ok(originalVisualBatch);
        try {
            batches.delete(DISCOVERY_BATCH_ID);
            const unavailable = await gatewayOperationResult(visualReadOperation, 503);
            assert.match(unavailable.body, /autodev_control_playtesting_visual_assignment_unavailable/u);
            const unavailableMcp = await registeredTools[visualReadOperation.mcpName]!.handler(visualReadOperation.input);
            assert.equal(unavailableMcp.isError, true);
            assert.match(unavailableMcp.content[0]?.text ?? "", /autodev_control_playtesting_visual_assignment_unavailable/u);

            batches.set(DISCOVERY_BATCH_ID, {
                ...originalVisualBatch,
                workspaceId: "other/game"
            } as PlaytestBatch);
            const mismatch = await gatewayOperationResult(visualReadOperation, 500);
            assert.match(mismatch.body, /autodev_control_playtesting_visual_assignment_mismatch/u);

            sessionState.current = { ...originalSession, role: "playtester" };
            const crossWorkspaceOperation = {
                ...visualReadOperation,
                input: { ...visualReadOperation.input, workspaceId: "other/game" }
            };
            const denied = await gatewayOperationResult(crossWorkspaceOperation, null);
            assert.ok(denied.statusCode >= 400, "playtest.readEpisode rejects a cross-workspace request");
            const deniedMcp = await registeredTools[crossWorkspaceOperation.mcpName]!.handler(crossWorkspaceOperation.input);
            assert.equal(deniedMcp.isError, true);
        } finally {
            batches.set(DISCOVERY_BATCH_ID, originalVisualBatch);
            sessionState.current = originalSession;
        }

        const dispatchOperation = requiredInputOperations.find((operation) => operation.command === "dispatchCrossSessionReview");
        const analystListOperation = requiredInputOperations.find((operation) => operation.command === "listAnalystReviewRuns");
        assert.ok(dispatchOperation);
        assert.ok(analystListOperation);
        sessionState.current = { ...sessionState.current, role: "operator" };
        const callsBeforeInvalidDispatch = controlCalls.length;
        for (const episodeIds of [
            ["episode-duplicate", "episode-duplicate"],
            Array.from({ length: 41 }, (_, index) => "episode-" + String(index + 1)),
            ["invalid/episode"]
        ]) {
            const invalid = await registeredTools[dispatchOperation.mcpName]!.handler({
                workspaceId: WORKSPACE_ID,
                episodeIds
            });
            assert.equal(invalid.isError, true, "canonical dispatch schema rejects invalid selection " + JSON.stringify(episodeIds));
        }
        const invalidGatewayDispatch = await gatewayOperationResult(
            { ...dispatchOperation, input: { workspaceId: WORKSPACE_ID, episodeIds: ["episode-duplicate", "episode-duplicate"] } },
            400
        );
        assert.equal(invalidGatewayDispatch.statusCode, 400);
        assert.equal(controlCalls.length, callsBeforeInvalidDispatch, "invalid dispatch inputs never reach Runtime ownership");

        sessionState.current = { ...sessionState.current, role: "playtest-analyst" };
        sessionState.current = { ...sessionState.current, workspaceId: "missing/game" };
        const missingWorkspace = await gatewayOperationResult({ ...analystListOperation, input: { workspaceId: "missing/game" } }, 404);
        assert.equal(missingWorkspace.statusCode, 404, "analyst status verifies workspace catalog membership");
        sessionState.current = { ...sessionState.current, workspaceId: WORKSPACE_ID };

        const originalListAnalystReviewRuns = playtestRunControl.listAnalystReviewRuns;
        assert.ok(originalListAnalystReviewRuns);
        playtestRunControl.listAnalystReviewRuns = async () => {
            throw new PlaytestMcpUnavailableError("Analyst status is unavailable.");
        };
        try {
            const unavailableStatus = await gatewayOperationResult(analystListOperation, 503);
            assert.equal(unavailableStatus.statusCode, 503, "analyst status preserves the Runtime unavailable response");
        } finally {
            playtestRunControl.listAnalystReviewRuns = originalListAnalystReviewRuns;
        }
    } finally {
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousViewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
        else process.env.AUTODEV_CONTROL_VIEWERS = previousViewers;
        if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
    }

    assert.deepEqual(
        authorityCalls,
        requiredInputOperations.flatMap((operation) =>
            operation.authorityCall
                ? Array.from({ length: 3 }, () => ({
                      operation: operation.authorityCall,
                      workspaceId: WORKSPACE_ID,
                      actor: TRUSTED_ACTOR,
                      role: operation.role
                  }))
                : []
        ),
        "launch lookup, wait, and cancellation preserve their authorized runtime actor on every surface"
    );
    assert.deepEqual(readinessCalls, { startIfIdle: 3, retry: 3 });
    assert.deepEqual(
        controlCalls,
        requiredInputOperations.flatMap((operation) =>
            operation.controlCall
                ? Array.from({ length: 3 }, () => ({
                      operation: operation.controlCall,
                      workspaceId: WORKSPACE_ID,
                      actor: TRUSTED_ACTOR,
                      role: operation.role
                  }))
                : []
        ),
        "run, branch, comparison decisions, packet preparation, analyst listing, and dispatch use the same Runtime owner on every surface"
    );
});
