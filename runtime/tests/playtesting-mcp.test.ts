import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    buildPlaytestFindingIdentity,
    type PlaytestBatch,
    type PlaytestCompletionCounts,
    type PlaytestFinding,
    playtestFindingIdentityHashInput,
    type PlaytestRunAssignmentOutcome,
    PLAYTESTS_MAX_ANALYSIS_SESSIONS,
    type WorkspaceVisualPlaytestTargetApproval
} from "@simulatorlife/autodev-core";
import type { WorkspaceCatalogRead } from "@simulatorlife/autodev-data";
import { WorkspaceVisualPlaytestTargetRepository } from "@simulatorlife/autodev-data/workspaces";

import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { type PlaytestMcpOptions } from "../src/playtesting/mcp.ts";
import {
    assertPlaytestStdioSessionBinding,
    playtestMcpSessionProvider,
    playtestStdioConfig,
    playtestWorkspaceCatalogRoot
} from "../src/playtesting/mcp-main.ts";
import {
    assertVisualLaunchLimitsWithinApprovedTarget,
    createPlaytestRunControl,
    type PlaytestingRepositoryOps,
    type PlaytestMcpSession,
    type PlaytestRunControl
} from "../src/playtesting/run-control.ts";
import { visualLaunchRequest } from "./support/playtesting-launch.ts";
import { inMemoryPlaytestLaunchIntentRepository } from "./support/playtesting-launch-intents.ts";
import { createPlaytestMcpServer, type PlaytestMcpServer } from "./support/playtesting-mcp.ts";
import { visualBatchRecord, visualEpisodeRecord } from "./support/playtesting-visual-records.ts";

const WORKSPACE_ID = "owner/game";

function createTemporaryRoot(prefix: string): string {
    const temporaryDirectory = mkdtempSync(path.join(tmpdir(), prefix));
    return realpathSync(temporaryDirectory);
}

/**
A server over the run owner a test configures, with that owner exposed.
*/
function createTestPlaytestMcpServer(
    options: Omit<PlaytestMcpOptions, "playtestRunControl">
): Omit<PlaytestMcpServer, "playtestRunControl"> & { readonly playtestRunControl: PlaytestRunControl } {
    const configured = {
        ...options,
        launchIntentRepository: options.launchIntentRepository ?? inMemoryPlaytestLaunchIntentRepository()
    };
    const playtestRunControl = createPlaytestRunControl(configured);
    return Object.assign(createPlaytestMcpServer({ ...configured, playtestRunControl }), { playtestRunControl });
}

function emptyRepository(overrides: Partial<PlaytestingRepositoryOps> = {}): PlaytestingRepositoryOps {
    return {
        getBatch: async () => null,
        listBatches: async () => ({ rows: [], total: 0, nextCursor: null }),
        listEpisodes: async () => ({ rows: [], total: 0, nextCursor: null }),
        listFindings: async () => ({ rows: [], total: 0, nextCursor: null }),
        listHumanStudies: async () => ({ rows: [], total: 0, nextCursor: null }),
        getEpisode: async () => null,
        getLatestDiscoveryReviewForEpisode: async () => null,
        insertDiscoveryReview: async () => {},
        getFinding: async () => null,
        getLatestFindingByFingerprint: async () => null,
        insertBatch: async () => {},
        insertEpisode: async () => {},
        insertFinding: async () => {},
        ...overrides
    };
}

function workspaceCatalog(isEnabled = true): WorkspaceCatalogRead {
    return {
        status: "valid",
        workspaces: [{ id: WORKSPACE_ID, baseBranch: "main", enabled: isEnabled, agentRoles: null }]
    };
}

function parsedMcpError(result: any): Record<string, unknown> {
    assert.equal(result.isError, true);
    const payload = JSON.parse(result.content[0].text);
    assert.equal(typeof payload.error?.code, "string", JSON.stringify(result));
    assert.equal(typeof payload.error?.category, "string");
    assert.equal(typeof payload.error?.retryable, "boolean");
    return payload.error;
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
        AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS: JSON.stringify(["episode-1"])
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
    const analystSession = await Promise.resolve(playtestMcpSessionProvider(analystConfig).current());
    assert.deepEqual(analystSession.selectedEpisodeIds, ["episode-1"]);
    assert.equal(analystSession.analysisId, "analysis-1");
    assert.throws(
        () =>
            playtestStdioConfig({
                ...analystEnvironment,
                AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS: undefined
            }),
        /analyst session selection/
    );
    for (const selectedEpisodeIds of [
        "not-json",
        JSON.stringify([]),
        JSON.stringify(["episode-1", "episode-1"]),
        JSON.stringify(["episode with spaces"]),
        JSON.stringify(Array.from({ length: PLAYTESTS_MAX_ANALYSIS_SESSIONS + 1 }, (_, index) => `episode-${String(index)}`))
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
    const maximumSelection = Array.from({ length: PLAYTESTS_MAX_ANALYSIS_SESSIONS }, (_, index) => {
        const prefix = `episode-${String(index)}-`;
        return `${prefix}${"x".repeat(256 - prefix.length)}`;
    });
    const serializedMaximumSelection = JSON.stringify(maximumSelection);
    assert.deepEqual(
        playtestStdioConfig({
            ...analystEnvironment,
            AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS: serializedMaximumSelection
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

test("playtest MCP server: capabilities follow the canonical workspace catalog", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-test-");
    try {
        let isWorkspaceEnabled = true;
        const server = createTestPlaytestMcpServer({
            sessionProvider: { current: () => ({ workspaceId: WORKSPACE_ID, role: "playtester", actor: "runner-1" }) },
            artifactStoreForWorkspace: () => new PlaytestArtifactStore({ workspaceId: WORKSPACE_ID, rootDirectory: temporaryRoot }),
            capabilityVisualTargetRepository: { list: () => [] },
            readWorkspaceCatalog: () => workspaceCatalog(isWorkspaceEnabled)
        });
        const readCapabilities = async () => {
            const result = await (server as any)._registeredTools["playtest.capabilities"].handler({});
            assert.equal(result.isError, undefined);
            return JSON.parse(result.content[0].text);
        };

        const enabled = await readCapabilities();
        assert.equal(enabled.workspaceId, WORKSPACE_ID);
        assert.equal(enabled.workspaceEnabled, true);

        isWorkspaceEnabled = false;
        assert.equal((await readCapabilities()).workspaceEnabled, false);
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

    try {
        const session: PlaytestMcpSession = {
            workspaceId: WORKSPACE_ID,
            role: "playtester",
            actor: "runner-1"
        };

        const server = createTestPlaytestMcpServer({
            sessionProvider: { current: () => session },
            artifactStoreForWorkspace: () => artifacts
        });

        const result = await (server as any)._registeredTools["playtest.capabilities"].handler({ workspaceId: "other/repo" });

        assert.equal(parsedMcpError(result).code, "playtest_forbidden");
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("playtest MCP server: playtest.run rejects a workspace the canonical catalog does not enable", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-test-");
    try {
        for (const catalog of [workspaceCatalog(false), { status: "valid", workspaces: [] } as const]) {
            const server = createTestPlaytestMcpServer({
                sessionProvider: { current: () => ({ workspaceId: WORKSPACE_ID, role: "playtester", actor: "runner-1" }) },
                artifactStoreForWorkspace: () => new PlaytestArtifactStore({ workspaceId: WORKSPACE_ID, rootDirectory: temporaryRoot }),
                readWorkspaceCatalog: () => catalog
            });
            const result = await (server as any)._registeredTools["playtest.run"].handler({
                launchRequest: visualLaunchRequest({ workspaceId: WORKSPACE_ID })
            });
            assert.equal(parsedMcpError(result).code, "playtest_forbidden");
        }
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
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

test("run status restores interrupted batch progress from Data and durably closes unknown assignments", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-recovery-test-");
    const batchId = "batch-after-restart";
    const recordedEpisode = visualEpisodeRecord({
        workspaceId: WORKSPACE_ID,
        batchId,
        assignmentId: "a-0001",
        overrides: { status: "completed", outcome: "win" }
    });
    const runningBatch = visualBatchRecord({
        workspaceId: WORKSPACE_ID,
        batchId,
        assignmentIds: ["a-0001", "a-0002"],
        overrides: {
            status: "running",
            completedAt: null,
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
            }
        }
    });
    const session: PlaytestMcpSession = { workspaceId: WORKSPACE_ID, role: "playtester", actor: "recovered-run-reader" };
    // Each server is a fresh process over the Data rows the last one left behind.
    const restartedRuntime = () => {
        const state: { batch: PlaytestBatch; writes: number } = { batch: runningBatch, writes: 0 };
        const { playtestRunControl } = createTestPlaytestMcpServer({
            sessionProvider: { current: () => session },
            artifactStoreForWorkspace: () => new PlaytestArtifactStore({ workspaceId: WORKSPACE_ID, rootDirectory: temporaryRoot }),
            playtestRepository: emptyRepository({
                getBatch: async (_workspaceId, requestedBatchId) => (requestedBatchId === batchId ? state.batch : null),
                listBatches: async () => ({ rows: [state.batch], total: 1, nextCursor: null }),
                listEpisodes: async (filter) => {
                    assert.equal(filter.workspaceId, WORKSPACE_ID);
                    assert.equal(filter.batchId, batchId);
                    return { rows: [recordedEpisode], total: 1, nextCursor: null };
                },
                insertBatch: async (batch) => {
                    state.batch = batch;
                    state.writes += 1;
                }
            }),
            readWorkspaceCatalog: () => workspaceCatalog()
        });
        return { state, playtestRunControl };
    };

    try {
        const { state, playtestRunControl } = restartedRuntime();
        const recovered = await playtestRunControl.waitForRun(session, WORKSPACE_ID, batchId, 0);
        assert.equal(recovered.status, "failed");
        assert.equal(recovered.error?.code, "playtest_run_interrupted");
        const result = recovered.result as {
            readonly outcomes: readonly PlaytestRunAssignmentOutcome[];
            readonly counts: PlaytestCompletionCounts;
        };
        assert.deepEqual(
            result.outcomes.map(({ assignmentId, episodeId, state: outcomeState, gameOutcome }) => ({
                assignmentId,
                episodeId,
                state: outcomeState,
                gameOutcome
            })),
            [
                { assignmentId: "a-0001", episodeId: recordedEpisode.episodeId, state: "completed", gameOutcome: "win" },
                { assignmentId: "a-0002", episodeId: null, state: "infrastructure-failed", gameOutcome: null }
            ]
        );
        assert.equal(result.counts.completed, 1);
        assert.equal(result.counts.infrastructureFailed, 1);
        assert.equal(state.batch.revision, 2);
        assert.equal(state.batch.status, "failed");
        assert.equal(state.batch.failureReason, "nonterminal-batch-recovered");
        assert.notEqual(state.batch.completedAt, null);
        assert.deepEqual(
            state.batch.unobservedAssignments.map((outcome) => outcome.assignmentId),
            ["a-0002"]
        );
        assert.equal(state.writes, 1);

        const restoredTerminal = await playtestRunControl.waitForRun(session, WORKSPACE_ID, batchId, 0);
        assert.equal(restoredTerminal.status, "failed");
        assert.equal(restoredTerminal.error?.code, "playtest_run_interrupted");
        assert.equal(state.writes, 1);

        // A fresh process also reconciles orphaned running rows when the active
        // run list is read, rather than reporting an empty active set forever.
        const restarted = restartedRuntime();
        const [activeRuns, restoredStatus] = await Promise.all([
            restarted.playtestRunControl.listActiveRuns(session, WORKSPACE_ID),
            restarted.playtestRunControl.waitForRun(session, WORKSPACE_ID, batchId, 0)
        ]);
        assert.deepEqual(activeRuns, []);
        assert.equal(restoredStatus.status, "failed");
        assert.equal(restoredStatus.error?.code, "playtest_run_interrupted");
        assert.equal(restarted.state.batch.status, "failed");
        assert.equal(restarted.state.batch.revision, 2);
        assert.equal(restarted.state.batch.failureReason, "nonterminal-batch-recovered");
        assert.equal(restarted.state.writes, 1);
    } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
    }
});

test("playtest MCP server: listEpisodes, readEpisode, readWindow with bounded step filtering, and findings", async () => {
    const temporaryRoot = createTemporaryRoot("playtest-mcp-test-");
    const artifacts = new PlaytestArtifactStore({ workspaceId: WORKSPACE_ID, rootDirectory: temporaryRoot });
    try {
        let currentRole = "playtester";
        const windowWrite = artifacts.writeWindow({
            entries: ["a", "b", "c", "d", "e"].map((note, step) => ({ step, note }))
        });
        const batchId = "batch-1";
        const batch = visualBatchRecord({ workspaceId: WORKSPACE_ID, batchId, assignmentIds: ["a-0001", "a-0002"] });
        const linkedEpisode = visualEpisodeRecord({
            workspaceId: WORKSPACE_ID,
            batchId,
            assignmentId: "a-0001",
            overrides: { stepCount: 5, trace: { kind: "replay-segment", id: windowWrite.reference.artifactId } }
        });
        const unlinkedEpisode = visualEpisodeRecord({
            workspaceId: WORKSPACE_ID,
            batchId,
            assignmentId: "a-0002",
            overrides: { stepCount: 5 }
        });
        const episodes = [linkedEpisode, unlinkedEpisode];

        const findingIdentity = buildPlaytestFindingIdentity({
            workspaceId: WORKSPACE_ID,
            mechanicKey: "collision-stuck",
            failureSignature: { events: ["collision"], action: "advance", witness: "witness-collision-stuck" },
            scope: { phase: "phase-1", modality: "browser" }
        });
        const findingFingerprint = createHash("sha256").update(playtestFindingIdentityHashInput(findingIdentity)).digest("hex");
        const finding: PlaytestFinding = {
            identity: findingIdentity,
            fingerprint: findingFingerprint,
            findingId: "finding-" + findingFingerprint,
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
            affectedCohorts: ["smart-direct"],
            evidenceRefs: [{ kind: "episode", id: linkedEpisode.episodeId }],
            issueRefs: [],
            lastVerifiedBuild: null,
            nextReviewAt: null
        };

        const server = createTestPlaytestMcpServer({
            sessionProvider: { current: () => ({ workspaceId: WORKSPACE_ID, role: currentRole, actor: "user-1" }) },
            artifactStoreForWorkspace: () => artifacts,
            playtestRepository: emptyRepository({
                getBatch: async (_workspaceId, requestedBatchId) => (requestedBatchId === batchId ? batch : null),
                listEpisodes: async () => ({ rows: episodes, total: 2, nextCursor: "next-page" }),
                listFindings: async () => ({ rows: [finding], total: 1, nextCursor: null }),
                getEpisode: async (_workspaceId, episodeId) => episodes.find((episode) => episode.episodeId === episodeId) ?? null
            }),
            readWorkspaceCatalog: () => workspaceCatalog()
        });

        const listResult = await (server as any)._registeredTools["playtest.listEpisodes"].handler({ policy: "smart-direct" });
        assert.equal(listResult.isError, undefined);
        assert.equal(JSON.parse(listResult.content[0].text).page.total, 2);

        const readResult = await (server as any)._registeredTools["playtest.readEpisode"].handler({ episodeId: linkedEpisode.episodeId });
        assert.equal(readResult.isError, undefined);
        assert.equal(JSON.parse(readResult.content[0].text).record.episodeId, linkedEpisode.episodeId);

        // readWindow honors the requested step range -- never the whole
        // underlying artifact window regardless of fromStep/toStep.
        const windowResult = await (server as any)._registeredTools["playtest.readWindow"].handler({
            episodeId: linkedEpisode.episodeId,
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

        // Adversarial: an over-tight maxBytes bound is rejected rather than
        // silently truncated.
        const tooSmallWindowResult = await (server as any)._registeredTools["playtest.readWindow"].handler({
            episodeId: linkedEpisode.episodeId,
            artifactId: windowWrite.reference.artifactId,
            fromStep: 0,
            toStep: 4,
            maxBytes: 4
        });
        assert.equal(parsedMcpError(tooSmallWindowResult).code, "playtest_invalid_request");

        // Adversarial: an inverted range is rejected.
        const invertedRangeResult = await (server as any)._registeredTools["playtest.readWindow"].handler({
            episodeId: linkedEpisode.episodeId,
            artifactId: windowWrite.reference.artifactId,
            fromStep: 3,
            toStep: 1
        });
        assert.equal(parsedMcpError(invertedRangeResult).code, "playtest_invalid_request");

        const unrelatedWindowResult = await (server as any)._registeredTools["playtest.readWindow"].handler({
            episodeId: unlinkedEpisode.episodeId,
            artifactId: windowWrite.reference.artifactId,
            fromStep: 1,
            toStep: 2
        });
        assert.equal(parsedMcpError(unrelatedWindowResult).code, "playtest_forbidden");

        // The session and analyst roles never read findings.
        for (const role of ["playtester", "playtest-analyst"]) {
            currentRole = role;
            const deniedFindingsResult = await (server as any)._registeredTools["playtest.findings"].handler({});
            assert.equal(parsedMcpError(deniedFindingsResult).code, "playtest_forbidden");
        }
        currentRole = "root";
        const findingsResult = await (server as any)._registeredTools["playtest.findings"].handler({});
        assert.equal(findingsResult.isError, undefined);
        const findingsParsed = JSON.parse(findingsResult.content[0].text);
        assert.equal(findingsParsed.page.total, 1);
        assert.equal(findingsParsed.page.rows[0].findingId, finding.findingId);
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
        const repository = emptyRepository({
            insertBatch: async () => {
                isRepositoryTouched = true;
            },
            insertEpisode: async () => {
                isRepositoryTouched = true;
            }
        });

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
            readWorkspaceCatalog: () => workspaceCatalog()
        });

        const overLimitRequest = visualLaunchRequest({
            workspaceId: WORKSPACE_ID,
            targetId: approval.targetId,
            limits: { ...approval.limits, episodeCount: approval.limits.episodeCount + 1 }
        });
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
