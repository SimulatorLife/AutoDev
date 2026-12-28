import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_PLAYTESTING_DETAIL_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_MAX_EPISODES,
    CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_SCHEMA_ID,
    controlApiPlaytestingEpisodeDetailResponseSchema,
    type HumanPlaytestStudy,
    PLAYTEST_REPRODUCTION_SCHEMA,
    type PlaytestBatch,
    type PlaytestEpisode,
    type PlaytestFinding,
    playtestFindingIdentity,
    playtestFindingIdentityHashInput,
    type PlaytestLaunchRequest,
    PLAYTESTS_ANALYST_ROLE,
    playtestVisualEpisodeRecordId
} from "@simulatorlife/autodev-core";
import { PlaytestInvalidCursorError, PlaytestSourceUnavailableError } from "@simulatorlife/autodev-data/playtesting";
import { Cli, Mcp, Openapi } from "incur";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA } from "../src/operations/policy-metadata.ts";
import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { runPlaytestComparison } from "../src/playtesting/comparisons.ts";
import { createPlaytestingOperationsCli, type PlaytestMcpOptions } from "../src/playtesting/mcp.ts";
import { playtestEpisodeReadOutputSchema } from "../src/playtesting/operation-output-schemas.ts";
import {
    type PlaytestAnalystReviewDispatch,
    type PlaytestingRepositoryOps,
    type PlaytestMcpSession,
    PlaytestMcpUnavailableError,
    type PlaytestRunControl
} from "../src/playtesting/run-control.ts";
import { installControlApiCredential, makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";
import { callIncurMcpTool } from "./support/incur-mcp-client.ts";
import { EXECUTION_PARITY_FIXTURE_GROUPS } from "./support/operation-execution-parity-fixtures.ts";
import {
    COMPARISON_CANDIDATE_BUILD,
    COMPARISON_REFERENCE_BUILD,
    COMPARISON_TERMS,
    comparisonArm,
    fixedComparisonStatistics,
    frozenComparisonBenchmark,
    inMemoryComparisonRepository,
    registeredComparisonExperiment
} from "./support/playtest-comparison-fixtures.ts";
import { playtestingGrant, readyPlaytestingCapabilities } from "./support/playtesting-grant.ts";
import { visualLaunchRequest } from "./support/playtesting-launch.ts";
import { createPlaytestMcpServer } from "./support/playtesting-mcp.ts";
import { visualBatchRecord, visualEpisodeRecord } from "./support/playtesting-visual-records.ts";

const WORKSPACE_ID = "owner/fixture";
const TRUSTED_ACTOR = "playtesting-parity-operator";
const SERVICE_TOKEN = "p".repeat(64);
const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const OPERATION_NAME_COLLATOR = new Intl.Collator();
const REAL_TEMPORARY_DIRECTORY = realpathSync(tmpdir());

function assertPlaytestingCapabilitiesOpenApiSchema(apiPaths: Record<string, Record<string, unknown>>): void {
    const capabilitiesOpenApi = JSON.stringify(apiPaths["/playtesting/capabilities"]);
    for (const field of ["capabilityRevision", "operatorActionsAvailable", "grantStore", "grant", "readiness", "launchSources"]) {
        assert.ok(capabilitiesOpenApi.includes(JSON.stringify(field)), "playtest.capabilities OpenAPI includes " + field);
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
    for (const field of ["record", "latestDiscoveryReview", "launch"]) {
        assert.ok(readEpisodeOpenApi.includes(JSON.stringify(field)), "playtest.readEpisode OpenAPI includes " + field);
    }

    const latestDiscoveryReviewSchemaStart = readEpisodeOpenApi.indexOf(JSON.stringify("latestDiscoveryReview"));
    const launchSchemaStart = readEpisodeOpenApi.indexOf(JSON.stringify("launch"));
    assert.notEqual(latestDiscoveryReviewSchemaStart, -1);
    assert.ok(launchSchemaStart > latestDiscoveryReviewSchemaStart);

    const latestDiscoveryReviewSchema = readEpisodeOpenApi.slice(latestDiscoveryReviewSchemaStart, launchSchemaStart);
    for (const field of ["analysisKind", "evidencePacket", "hypothesisId", "experiments", "evidenceRefs"]) {
        assert.ok(latestDiscoveryReviewSchema.includes(JSON.stringify(field)), "latestDiscoveryReview OpenAPI schema includes " + field);
    }
}

const FIXTURE_NOW = "2026-10-17T12:00:00.000Z";
const DISCOVERY_BATCH_ID = "batch-operation-parity-discovery";
const DISCOVERY_ASSIGNMENT_ID = "visual-assignment-operation-parity";
const DISCOVERY_EPISODE_ID = playtestVisualEpisodeRecordId(DISCOVERY_BATCH_ID, DISCOVERY_ASSIGNMENT_ID);
const REPRODUCTION_EPISODE_ID = "episode-operation-parity-reproduction";
const REPRODUCED_SYMPTOM = { kind: "page-error", text: "operation parity page error" } as const;
/**
The finding `playtest.createFinding` makes from the reproduction, which
`playtest.draftIssue` then drafts.
*/
const REPRODUCED_FINDING_ID =
    "finding-" +
    createHash("sha256")
        .update(playtestFindingIdentityHashInput(playtestFindingIdentity(WORKSPACE_ID, REPRODUCED_SYMPTOM)))
        .digest("hex");
const DISCOVERY_FRAME_ID = "frame-operation-parity";
const DISCOVERY_TRACE_ID = "trace-operation-parity";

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
    const batch = visualBatchRecord({
        workspaceId: WORKSPACE_ID,
        batchId: DISCOVERY_BATCH_ID,
        assignmentIds: [DISCOVERY_ASSIGNMENT_ID],
        areasOfFocus: "Inspect race setup choices."
    });
    const episode = visualEpisodeRecord({
        workspaceId: WORKSPACE_ID,
        batchId: DISCOVERY_BATCH_ID,
        assignmentId: DISCOVERY_ASSIGNMENT_ID,
        overrides: {
            trace: { kind: "replay-segment", id: traceReference.artifactId },
            frames: [{ kind: "frame", id: frameReference.artifactId, step: 0, frameIndex: 0 }]
        }
    });
    return { episode, batch, frameId: frameReference.artifactId };
}

function normalizePlaytestingParityResult(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(normalizePlaytestingParityResult);
    if (typeof value !== "object" || value === null) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
        Object.entries(record).map(([key, entry]) => [
            key,
            key === "createdAt" || key === "generatedAt" ? "<operation timestamp>" : normalizePlaytestingParityResult(entry)
        ])
    );
}

test("Playtesting Incur definitions mount as one CLI/API group and generate the matching MCP inventory", async (t) => {
    const artifactHome = mkdtempSync(path.join(REAL_TEMPORARY_DIRECTORY, "playtesting-operation-parity-artifacts-"));
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = artifactHome;
    const artifacts = new PlaytestArtifactStore({ workspaceId: WORKSPACE_ID });
    t.after(() => {
        rmSync(artifactHome, { recursive: true, force: true });
        if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousCodexHome;
    });
    const discoveryFixtures = makeDiscoveryFixtures(artifacts);
    const batches = new Map<string, PlaytestBatch>([[discoveryFixtures.batch.batchId, discoveryFixtures.batch]]);
    // A reproduction that showed the discovery episode's symptom again: the one
    // episode a finding can be created from.
    const reproductionEpisode: PlaytestEpisode = {
        ...discoveryFixtures.episode,
        episodeId: REPRODUCTION_EPISODE_ID,
        reproduction: {
            schema: PLAYTEST_REPRODUCTION_SCHEMA,
            source: { batchId: DISCOVERY_BATCH_ID, episodeId: DISCOVERY_EPISODE_ID },
            symptom: REPRODUCED_SYMPTOM,
            conditions: "matched",
            outcome: "reproduced",
            replayedCalls: 1,
            admittedCalls: 1
        }
    };
    const episodes = new Map<string, PlaytestEpisode>([
        [discoveryFixtures.episode.episodeId, discoveryFixtures.episode],
        [REPRODUCTION_EPISODE_ID, reproductionEpisode]
    ]);
    const findings: PlaytestFinding[] = [];
    const discoveryReviews = new Map<string, unknown>();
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
            reviewId: "review-discovery-parity",
            episodeIds: [DISCOVERY_EPISODE_ID],
            workspaceId: WORKSPACE_ID,
            kind: "discovery" as const,
            status: "complete",
            createdAt: "2025-03-02T00:00:00Z",
            observationCount: 0,
            interpretationCount: 0,
            episodeCounts: [{ episodeId: DISCOVERY_EPISODE_ID, observationCount: 0, interpretationCount: 0 }],
            headline: "Discovery review",
            summary: "Discovery parity fixture.",
            hypotheses: [],
            evidenceRefs: []
        }
    ];
    const playtestRepository = {
        listBatches: async (filters: Readonly<Record<string, unknown>>, page: { readonly limit: number; readonly cursor?: string }) => {
            operationPageQueries.push({ resource: "batches", filters, page });
            return { rows: [], total: 0, nextCursor: null };
        },
        listEpisodes: async (filters: Readonly<Record<string, unknown>>, page: { readonly limit: number; readonly cursor?: string }) => {
            episodeQueries.push({ filters, page });
            return { rows: [], total: 0, nextCursor: null };
        },
        listFindings: async (filters: Readonly<Record<string, unknown>>, page: { readonly limit: number; readonly cursor?: string }) => {
            operationPageQueries.push({ resource: "findings", filters, page });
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
                (review) => filters.episodeId === undefined || review.episodeIds.includes(filters.episodeId as string)
            );
            return { rows, total: rows.length, nextCursor: null };
        },
        getEpisode: async (_workspaceId: string, episodeId: string) => episodes.get(episodeId) ?? null,
        getBatch: async (_workspaceId: string, batchId: string) => batches.get(batchId) ?? null,
        getLatestDiscoveryReviewForEpisode: async (_workspaceId: string, episodeId: string) => discoveryReviews.get(episodeId) ?? null,
        countFindingsCitingEpisodes: async (workspaceId: string, episodeIds: readonly string[]) => {
            operationPageQueries.push({ resource: "finding-counts", filters: { workspaceId, episodeIds }, page: { limit: episodeIds.length } });
            return episodeIds.map((episodeId) => ({ episodeId, findingCount: episodeId === DISCOVERY_EPISODE_ID ? 1 : 0 }));
        },
        getLatestFindingByFingerprint: async (_workspaceId: string, fingerprint: string) =>
            findings.findLast((finding) => finding.fingerprint === fingerprint) ?? null,
        getFinding: async (_workspaceId: string, findingId: string) => findings.findLast((finding) => finding.findingId === findingId) ?? null,
        insertFinding: async (_workspaceId: string, finding: PlaytestFinding) => {
            findings.push(finding);
        },
        insertBatch: async (batch: PlaytestBatch) => {
            batches.set(batch.batchId, batch);
        },
        insertDiscoveryReview: async (review: { readonly episodes: readonly { readonly episodeId: string }[] }) => {
            for (const { episodeId } of review.episodes) discoveryReviews.set(episodeId, review);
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
    const humanStudyRepository = {
        getLatestHumanStudy: async (_workspaceId: string, studyId: string) => humanStudies.get(studyId) ?? null,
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
    const playtestRunControl = {
        listActiveRuns: async (session: PlaytestMcpSession, workspaceId: string) => {
            calls.push({ workspaceId, actor: session.actor, role: session.role });
            return [{ batchId: "batch-1" }];
        },
        startRun: async (session: PlaytestMcpSession, launchRequest: PlaytestLaunchRequest) => {
            recordControlCall("run", session, launchRequest.workspaceId);
            return {
                batchId: "batch-run-parity",
                assignmentCount: 1,
                assignmentIds: ["assignment-run-parity"],
                sessions: [],
                createdAt: FIXTURE_NOW,
                status: "running"
            };
        },
        listAnalystReviewRuns: async (session: PlaytestMcpSession, workspaceId: string) => {
            recordControlCall("listAnalystReviewRuns", session, workspaceId);
            return { runs: [] };
        },
        dispatchAnalystReview: async (session: PlaytestMcpSession, workspaceId: string, episodeIds: readonly string[]) => {
            recordControlCall("dispatchAnalystReview", session, workspaceId);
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
        getCapabilities: async (_session: PlaytestMcpSession, workspaceId: string) => readyPlaytestingCapabilities(workspaceId)
    } as unknown as PlaytestRunControl & Partial<PlaytestAnalystReviewDispatch>;
    const readinessCalls = { startIfIdle: 0, retry: 0 };
    // Comparison writes are recorded but not read back, so every transport
    // observes the same benchmarks, experiments and comparisons.
    const comparisonReference = comparisonArm(WORKSPACE_ID, "batch-ref", COMPARISON_REFERENCE_BUILD, "2026-12-27T00:00:00.000Z", [1, 1, 1, 1]);
    const comparisonCandidate = comparisonArm(WORKSPACE_ID, "batch-cand", COMPARISON_CANDIDATE_BUILD, "2026-12-27T03:00:00.000Z", [0, 0, 0, 1]);
    const comparisonBenchmark = frozenComparisonBenchmark(WORKSPACE_ID, comparisonReference);
    const comparisonSeed = {
        batches: [comparisonReference.batch, comparisonCandidate.batch],
        episodes: [...comparisonReference.episodes, ...comparisonCandidate.episodes],
        benchmarks: [comparisonBenchmark],
        experiments: [
            registeredComparisonExperiment(comparisonBenchmark, "experiment-1"),
            registeredComparisonExperiment(comparisonBenchmark, "experiment-decided")
        ]
    };
    const decidedComparison = await runPlaytestComparison(inMemoryComparisonRepository(comparisonSeed), fixedComparisonStatistics(0.25, 1), {
        workspaceId: WORKSPACE_ID,
        experimentId: "experiment-decided",
        candidateBatchIds: ["batch-cand"],
        actor: "operator-1",
        now: "2026-12-27T04:00:00.000Z"
    });
    const comparisonRepository = inMemoryComparisonRepository({ ...comparisonSeed, comparisons: [decidedComparison] }, { persist: false });
    const playtestingOptions = {
        sessionProvider,
        playtestRepository,
        playtestRunControl,
        grantRepository: { read: (workspaceId: string) => playtestingGrant(workspaceId, { issueReporting: "review" }) },
        playtestComparisonRepository: comparisonRepository,
        playtestComparisonStatistics: fixedComparisonStatistics(0.25, 1),
        playtestComparisonClock: () => new Date("2026-12-27T05:00:00.000Z"),
        playtestingHumanStudyRepository: humanStudyRepository,
        restrictedHumanResponseRepository: restrictedHumanResponses,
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
    assert.deepEqual(Object.keys(capabilitiesHttpResult.data.launchSources as Record<string, unknown>), ["commit", "working-tree", "url"]);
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

    const discoveryAnalysisId = "analysis-operation-parity-discovery";
    const discoverySession: Partial<PlaytestMcpSession> = {
        analysisId: discoveryAnalysisId,
        selectedEpisodeIds: [DISCOVERY_EPISODE_ID]
    };
    const beforeDiscoveryPreparation = sessionState.current;
    sessionState.current = { ...sessionState.current, role: PLAYTESTS_ANALYST_ROLE, ...discoverySession };
    const discoveryPreparationResult = await registeredTools["playtest.prepareReview"]!.handler({
        workspaceId: WORKSPACE_ID,
        episodeIds: [DISCOVERY_EPISODE_ID]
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
        episodeIds: [DISCOVERY_EPISODE_ID],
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
        crossSessionContext: [],
        experiments: []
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
        launchRequest: visualLaunchRequest({ workspaceId: WORKSPACE_ID, requestId: "request-operation-parity-run" })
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
                episodeId: DISCOVERY_EPISODE_ID,
                artifactId: DISCOVERY_TRACE_ID,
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
            command: "listHumanStudies",
            mcpName: "playtest.listHumanStudies",
            input: {
                workspaceId: WORKSPACE_ID,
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
            input: { workspaceId: WORKSPACE_ID },
            role: "control-viewer"
        },
        {
            command: "listReviews",
            mcpName: "playtest.listReviews",
            input: {
                workspaceId: WORKSPACE_ID,
                episodeId: DISCOVERY_EPISODE_ID,
                limit: 17,
                cursor: " reviews-cursor "
            },
            role: "control-viewer"
        },
        {
            command: "countFindingsByEpisode",
            mcpName: "playtest.countFindingsByEpisode",
            input: { workspaceId: WORKSPACE_ID, episodeIds: [DISCOVERY_EPISODE_ID, "episode-without-findings"] },
            role: "control-viewer"
        },
        {
            command: "prepareReview",
            mcpName: "playtest.prepareReview",
            input: { workspaceId: WORKSPACE_ID, episodeIds: [DISCOVERY_EPISODE_ID] },
            role: PLAYTESTS_ANALYST_ROLE,
            session: discoverySession
        },
        {
            command: "listAnalystReviewRuns",
            mcpName: "playtest.listAnalystReviewRuns",
            input: { workspaceId: WORKSPACE_ID },
            role: PLAYTESTS_ANALYST_ROLE,
            controlCall: "listAnalystReviewRuns"
        },
        {
            command: "createFinding",
            mcpName: "playtest.createFinding",
            input: { workspaceId: WORKSPACE_ID, episodeId: REPRODUCTION_EPISODE_ID },
            role: "operator"
        },
        {
            command: "draftIssue",
            mcpName: "playtest.draftIssue",
            input: { workspaceId: WORKSPACE_ID, findingId: REPRODUCED_FINDING_ID },
            role: "operator"
        },
        {
            command: "createBenchmark",
            mcpName: "playtest.createBenchmark",
            input: { workspaceId: WORKSPACE_ID, benchmark: { ...COMPARISON_TERMS, benchmarkId: "smoke-next", referenceBatchIds: ["batch-ref"] } },
            role: "operator"
        },
        {
            command: "registerExperiment",
            mcpName: "playtest.registerExperiment",
            input: {
                workspaceId: WORKSPACE_ID,
                experimentId: "experiment-new",
                benchmarkId: "smoke",
                benchmarkVersion: 1,
                candidateBuild: COMPARISON_CANDIDATE_BUILD,
                hypothesis: "Guarding the lantern stops the uncaught error."
            },
            role: "operator"
        },
        {
            command: "runComparison",
            mcpName: "playtest.runComparison",
            input: { workspaceId: WORKSPACE_ID, experimentId: "experiment-1", arms: { candidateBatchIds: ["batch-cand"] } },
            role: "operator"
        },
        {
            command: "decideComparison",
            mcpName: "playtest.decideComparison",
            input: {
                workspaceId: WORKSPACE_ID,
                comparisonId: decidedComparison.comparisonId,
                expectedRevision: 1,
                disposition: "promote",
                reason: "The primary improved and every guardrail passed."
            },
            role: "operator"
        },
        { command: "listBenchmarks", mcpName: "playtest.listBenchmarks", input: { workspaceId: WORKSPACE_ID }, role: "control-viewer" },
        { command: "listExperiments", mcpName: "playtest.listExperiments", input: { workspaceId: WORKSPACE_ID }, role: "control-viewer" },
        { command: "listComparisons", mcpName: "playtest.listComparisons", input: { workspaceId: WORKSPACE_ID }, role: "control-viewer" },
        {
            command: "readComparison",
            mcpName: "playtest.readComparison",
            input: { workspaceId: WORKSPACE_ID, comparisonId: decidedComparison.comparisonId },
            role: "control-viewer"
        },
        {
            command: "dispatchAnalystReview",
            mcpName: "playtest.dispatchAnalystReview",
            input: { workspaceId: WORKSPACE_ID, episodeIds: ["episode-parity"] },
            role: "operator",
            controlCall: "dispatchAnalystReview"
        },
        {
            command: "submitDiscoveryReview",
            mcpName: "playtest.submitDiscoveryReview",
            input: discoveryReviewInput,
            role: PLAYTESTS_ANALYST_ROLE,
            session: discoverySession,
            cliConfigOptions: discoveryReviewInput
        }
    ];
    const optionalInputOperations: readonly RequiredInputOperation[] = [
        {
            command: "findings",
            mcpName: "playtest.findings",
            input: {
                workspaceId: WORKSPACE_ID,
                findingId: "finding-" + "a".repeat(64),
                evidenceStatus: "reproducible",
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
        listHumanStudies: { method: "get", fields: ["workspaceId", "limit", "cursor", "instrument", "approved"] },
        listReviews: { method: "get", fields: ["workspaceId", "limit", "cursor", "episodeId"] },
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
    const assertOperationSpecificParity = (
        operation: RequiredInputOperation,
        gatewayResult: { readonly statusCode: number; readonly data?: unknown; readonly body: string }
    ): void => {
        if (operation.command === "listReviews") {
            const reviewRows = (gatewayResult.data as { readonly rows: readonly { readonly reviewId: string }[] }).rows;
            assert.deepEqual(
                reviewRows.map((row) => row.reviewId),
                ["review-discovery-parity"]
            );
        } else if (operation.command === "importHumanResponses" || operation.command === "importHumanPreferenceResponses") {
            const canonicalCommand = canonicalMcpTools.find((tool) => tool.name === operation.mcpName)?.command as
                Record<string, unknown> | undefined;
            const policy = canonicalCommand?.options ? AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA.get(canonicalCommand.options as never) : undefined;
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
            assert.ok(Object.hasOwn(detail, "latestDiscoveryReview"));
            assert.ok(Object.hasOwn(detail, "launch"));
            assert.deepEqual(detail.launch, {
                source: { kind: "url", origin: "http://127.0.0.1:5173" },
                grant: { grantId: "fixture-grant", revision: 1 },
                persona: "first-time-player",
                areasOfFocus: "Inspect race setup choices."
            });
        }
    };
    const runParityOperation = async (operation: RequiredInputOperation): Promise<void> => {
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
            assertOperationSpecificParity(operation, gatewayResult);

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
    };

    const restoreCredential = installControlApiCredential({ token: SERVICE_TOKEN, viewers: "", operators: TRUSTED_ACTOR });
    try {
        for (const operation of [...requiredInputOperations, ...optionalInputOperations]) {
            await runParityOperation(operation);
        }

        for (const invalidCase of [
            {
                command: "listBatches",
                mcpName: "playtest.listBatches",
                input: { workspaceId: WORKSPACE_ID, status: "invalid-state" },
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
                input: { workspaceId: WORKSPACE_ID, episodeId: "" },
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
        ] satisfies readonly RequiredInputOperation[]) {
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
        const countFindingsOperation = requiredInputOperations.find((operation) => operation.command === "countFindingsByEpisode");
        assert.ok(listReviewsOperation);
        assert.ok(listHumanStudiesOperation);
        assert.ok(countFindingsOperation);

        // The finding counts answer for exactly the sessions named, in order,
        // and refuse a repeated session or more than a page of them.
        const countsResult = await gatewayOperationResult(countFindingsOperation);
        assert.deepEqual(countsResult.data, {
            schema: CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_SCHEMA_ID,
            workspaceId: WORKSPACE_ID,
            counts: [
                { episodeId: DISCOVERY_EPISODE_ID, findingCount: 1 },
                { episodeId: "episode-without-findings", findingCount: 0 }
            ]
        });
        for (const episodeIds of [
            [DISCOVERY_EPISODE_ID, DISCOVERY_EPISODE_ID],
            [],
            Array.from({ length: CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_MAX_EPISODES + 1 }, (_, index) => "episode-" + String(index))
        ]) {
            const refusedCounts = await gatewayOperationResult({ ...countFindingsOperation, input: { workspaceId: WORKSPACE_ID, episodeIds } }, 400);
            assert.equal(refusedCounts.statusCode, 400, "playtest.countFindingsByEpisode refuses " + String(episodeIds.length) + " sessions");
        }
        const priorReadSession = sessionState.current;
        sessionState.current = { ...sessionState.current, role: "control-viewer" };
        const repositoryQueriesBeforeCrossWorkspaceReads = operationPageQueries.length;
        try {
            for (const operation of [listHumanStudiesOperation, listReviewsOperation, countFindingsOperation]) {
                const crossWorkspaceOperation: RequiredInputOperation = {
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

        const reviewPages = operationPageQueries.filter((query) => query.resource === "reviews");
        assert.deepEqual(
            reviewPages.find((query) => query.filters.episodeId === undefined)?.page,
            { limit: 50 },
            "review listing defaults to the direct route's page size"
        );
        assert.deepEqual(reviewPages.find((query) => query.filters.episodeId === DISCOVERY_EPISODE_ID)?.page, {
            limit: 17,
            cursor: "reviews-cursor"
        });
        const humanStudyPage = operationPageQueries.find((query) => query.resource === "human-studies");
        assert.deepEqual(humanStudyPage?.page, { limit: 23, cursor: "human-studies-cursor" });
        assert.equal(humanStudyPage?.filters.approved, true, "human study approval query remains boolean at the repository boundary");

        for (const [resource, filters] of [
            ["batches", { buildSha: "f".repeat(40), status: "completed" }],
            ["human-studies", { instrument: humanStudyDefinition.instrument, approved: true }],
            ["reviews", { episodeId: DISCOVERY_EPISODE_ID }],
            ["findings", { findingId: "finding-" + "a".repeat(64), evidenceStatus: "reproducible" }]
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
            assert.match(unavailable.body, /autodev_control_playtesting_episode_launch_unavailable/u);
            const unavailableMcp = await registeredTools[visualReadOperation.mcpName]!.handler(visualReadOperation.input);
            assert.equal(unavailableMcp.isError, true);
            assert.match(unavailableMcp.content[0]?.text ?? "", /autodev_control_playtesting_episode_launch_unavailable/u);

            batches.set(DISCOVERY_BATCH_ID, {
                ...originalVisualBatch,
                workspaceId: "other/game"
            } as PlaytestBatch);
            const mismatch = await gatewayOperationResult(visualReadOperation, 500);
            assert.match(mismatch.body, /autodev_control_playtesting_episode_launch_mismatch/u);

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

        const dispatchOperation = requiredInputOperations.find((operation) => operation.command === "dispatchAnalystReview");
        const analystListOperation = requiredInputOperations.find((operation) => operation.command === "listAnalystReviewRuns");
        assert.ok(dispatchOperation);
        assert.ok(analystListOperation);
        sessionState.current = { ...sessionState.current, role: "operator" };
        // A malformed session identifier is refused by the schema. How many
        // sessions a selection names, and whether they repeat, is the run
        // owner's to refuse once it has authorized the caller and workspace
        // (runtime/tests/playtesting-discovery-review.test.ts).
        const callsBeforeInvalidDispatch = controlCalls.length;
        const invalid = await registeredTools[dispatchOperation.mcpName]!.handler({
            workspaceId: WORKSPACE_ID,
            episodeIds: ["invalid/episode"]
        });
        assert.equal(invalid.isError, true, "canonical dispatch schema rejects a malformed session identifier");
        const invalidGatewayDispatch = await gatewayOperationResult(
            { ...dispatchOperation, input: { workspaceId: WORKSPACE_ID, episodeIds: ["invalid/episode"] } },
            400
        );
        assert.equal(invalidGatewayDispatch.statusCode, 400);
        assert.equal(controlCalls.length, callsBeforeInvalidDispatch, "a malformed session identifier never reaches Runtime ownership");

        sessionState.current = { ...sessionState.current, role: PLAYTESTS_ANALYST_ROLE };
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
        restoreCredential();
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
        "run, analyst listing, and dispatch use the same Runtime owner on every surface"
    );
});
