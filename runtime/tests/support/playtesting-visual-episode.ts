/**
The harness for an episode a stand-in player plays against a fake browser.

The run owner is the product's own: the launch request, the grant, the
budgets, the dispatch, the episode tools, the trace and the persisted
episode. Only the agent and Chromium are replaced, by a deterministic
stand-in that plays through the episode's MCP server and a browser that
records what reached it.
*/
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { PlaytestBatch, PlaytestEpisode, WorkspacePlaytestingLimits } from "@simulatorlife/autodev-core";
import type { WorkspaceCatalogRead } from "@simulatorlife/autodev-data";

import { PlaytestArtifactStore } from "../../src/playtesting/artifact-store.ts";
import { PlaytestEpisodeToolRegistry } from "../../src/playtesting/episode-tools/episode-tool-registry.ts";
import type { PlaytestingRepositoryOps, PlaytestMcpSession, PlaytestRunControlOptions } from "../../src/playtesting/run-control.ts";
import type { PlaytestVisualDriverOpener } from "../../src/playtesting/visual-browser-driver.ts";
import { fakeBrowser } from "./playtesting-episode-tools.ts";
import { grantStore, playtestingGrant, playtestingLimits } from "./playtesting-grant.ts";
import { inMemoryPlaytestLaunchIntentRepository } from "./playtesting-launch-intents.ts";
import { consoleOperatorSession, hostReadyRunControl, urlLaunchRequest } from "./playtesting-run-control.ts";
import { type StandInPlayer, standInPlayer, type StandInScript } from "./playtesting-stand-in-player.ts";

function temporaryDirectory(prefix: string): string {
    const directory = mkdtempSync(path.join(tmpdir(), prefix));
    return realpathSync(directory);
}

const WORKSPACE_ID = "fixture/visual-episode";

/**
What a suite that runs one visual episode needs around it: the grant, the
catalog, the operator's session and the repository the episode is written to.
*/
export interface VisualEpisodeFixture {
    readonly grants: ReturnType<typeof grantStore>;
    readonly workspaceCatalog: () => WorkspaceCatalogRead;
    readonly session: PlaytestMcpSession;
    readonly repository: (episodes: PlaytestEpisode[], batches?: PlaytestBatch[]) => PlaytestingRepositoryOps;
}

export function visualEpisodeFixture(options: {
    readonly workspaceId: string;
    readonly limits: Partial<WorkspacePlaytestingLimits>;
}): VisualEpisodeFixture {
    return {
        grants: grantStore(playtestingGrant(options.workspaceId, { limits: playtestingLimits(options.limits) })),
        workspaceCatalog: () => ({
            status: "valid",
            workspaces: [
                {
                    id: options.workspaceId,
                    baseBranch: "main",
                    enabled: true,
                    agentRoles: null
                }
            ]
        }),
        session: consoleOperatorSession(options.workspaceId),
        repository: (episodes, batches = []) => inMemoryRepository(episodes, batches)
    };
}

/**
The repository an episode writes to, with nothing else in it.
*/
function inMemoryRepository(episodes: PlaytestEpisode[], batches: PlaytestBatch[]): PlaytestingRepositoryOps {
    return {
        getBatch: async (_workspaceId, batchId) => batches.findLast((batch) => batch.batchId === batchId) ?? null,
        listBatches: async () => ({ rows: [], total: 0, nextCursor: null }),
        listEpisodes: async () => ({ rows: [], total: 0, nextCursor: null }),
        listFindings: async () => ({ rows: [], total: 0, nextCursor: null }),
        listHumanStudies: async () => ({ rows: [], total: 0, nextCursor: null }),
        getEpisode: async (_workspaceId, episodeId) => episodes.findLast((episode) => episode.episodeId === episodeId) ?? null,
        getLatestDiscoveryReviewForEpisode: async () => null,
        insertDiscoveryReview: async () => {},
        getFinding: async () => null,
        getLatestFindingByFingerprint: async () => null,
        insertBatch: async (batch) => {
            batches.push(batch);
        },
        insertEpisode: async (episode) => {
            episodes.push(episode);
        },
        insertFinding: async () => {}
    };
}

export interface EpisodeRun {
    readonly episode: PlaytestEpisode;
    /**
  Every persisted revision of the one episode, in order.
  */
    readonly revisions: readonly PlaytestEpisode[];
    /**
  The final revision of the batch the episode belongs to.
  */
    readonly batch: PlaytestBatch;
    readonly player: StandInPlayer;
    readonly traceSteps: readonly Record<string, unknown>[];
    /**
  The tool timeline window the episode stored, as recorded lines.
  */
    readonly timeline: readonly Record<string, unknown>[];
}

/**
Runs one episode of a game served at a URL: Runtime dispatches the stand-in
player, which plays `script` through its MCP tools against a fake browser.
*/
export async function runAgentEpisode(options: {
    readonly script: StandInScript;
    readonly limits?: Partial<WorkspacePlaytestingLimits>;
    readonly openVisualDriver?: PlaytestVisualDriverOpener;
    readonly control?: Partial<PlaytestRunControlOptions>;
    /**
  Runs once the run is registered, with the live grant store.
  */
    readonly whileRunning?: (grants: VisualEpisodeFixture["grants"], cancel: () => Promise<void>) => void | Promise<void>;
}): Promise<EpisodeRun> {
    const artifactRoot = temporaryDirectory("agent-episode-artifacts-");
    const episodes: PlaytestEpisode[] = [];
    const batches: PlaytestBatch[] = [];
    const fixture = visualEpisodeFixture({ workspaceId: WORKSPACE_ID, limits: { wallTimeMs: 20_000, ...options.limits } });
    const episodeTools = new PlaytestEpisodeToolRegistry();
    const player = standInPlayer(episodeTools, options.script);
    try {
        const artifacts = new PlaytestArtifactStore({ workspaceId: WORKSPACE_ID, rootDirectory: artifactRoot });
        const openVisualDriver: PlaytestVisualDriverOpener =
            options.openVisualDriver ?? (async (driverOptions) => fakeBrowser(driverOptions.artifacts, []));
        const control = hostReadyRunControl({
            artifactStoreForWorkspace: () => artifacts,
            playtestRepository: fixture.repository(episodes, batches),
            launchIntentRepository: inMemoryPlaytestLaunchIntentRepository(),
            grantRepository: fixture.grants,
            readWorkspaceCatalog: fixture.workspaceCatalog,
            openVisualDriver,
            episodeTools,
            player,
            ...options.control
        });
        const request = await urlLaunchRequest(control, fixture.session, { areasOfFocus: "Explore the visible controls." });
        const receipt = await control.startRun(fixture.session, request);
        await options.whileRunning?.(fixture.grants, async () => {
            await control.cancelRun(fixture.session, WORKSPACE_ID, receipt.batchId);
        });
        await control.waitForRun(fixture.session, WORKSPACE_ID, receipt.batchId, 30_000);
        const episode = episodes.at(-1);
        const batch = batches.at(-1);
        assert.ok(episode && batch);
        return {
            episode,
            revisions: [...episodes],
            batch,
            player,
            traceSteps: episode.trace === null ? [] : readWindow(artifactRoot, episode.trace.id),
            timeline: episode.toolTimeline === null ? [] : readWindow(artifactRoot, episode.toolTimeline.artifactId)
        };
    } finally {
        rmSync(artifactRoot, { recursive: true, force: true });
    }
}

/**
One stored artifact window, as its recorded lines.
*/
function readWindow(artifactRoot: string, windowId: string): readonly Record<string, unknown>[] {
    const windowPath = path.join(artifactRoot, WORKSPACE_ID, "windows", windowId + ".jsonl");
    return readFileSync(windowPath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
}
