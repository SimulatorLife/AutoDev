/**
A visual episode that could not start has to say why.

The driver failed before the episode produced any evidence, so the episode
record only says "infrastructure-failed" and the batch says it was
recovered. Without a report of the failure, every playtest that could not
run looks the same: a browser that would not start, a game that could not
be reached and a Runtime that was too busy to answer are indistinguishable
from the outside.
*/
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { PLAYTEST_LAUNCH_REQUEST_SCHEMA, type PlaytestEpisode, type PlaytestLaunchRequest } from "@simulatorlife/autodev-core";
import { PlaytestSourceUnavailableError } from "@simulatorlife/autodev-data/playtesting";
import { WorkspaceVisualPlaytestTargetRepository } from "@simulatorlife/autodev-data/workspaces";

import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { createPlaytestRunControl } from "../src/playtesting/run-control.ts";
import { PlaytestVisualBrowserDriverError, type PlaytestVisualDriverOpener } from "../src/playtesting/visual-browser-driver.ts";
import { inMemoryPlaytestLaunchIntentRepository } from "./support/playtesting-launch-intents.ts";
import { visualEpisodeFixture } from "./support/playtesting-visual-episode.ts";

const WORKSPACE_ID = "fixture/visual-driver-failure";
const TARGET_ID = "racing-game-local";

/**
The fixture this suite runs against: the approval, the catalog, the session
and the repository, with the budgets the episode never gets to spend.
*/
const FIXTURE = visualEpisodeFixture({
    workspaceId: WORKSPACE_ID,
    approvalId: "visual-approval-driver-failure-1",
    name: "Visual driver failure fixture",
    limits: {
        episodeCount: 1,
        maxStepsPerEpisode: 3,
        wallTimeMs: 5000,
        smartRequestsPerEpisode: 5,
        smartTokensPerEpisode: 20_000,
        screenshotCountPerEpisode: 10,
        artifactBytesPerEpisode: 1_073_741_824
    }
});

test("a visual episode that could not start reports why", async () => {
    const visualTemporary = tmpdir();
    const visualRoot = realpathSync(mkdtempSync(path.join(visualTemporary, "visual-driver-failure-")));
    const artifactTemporary = tmpdir();
    const artifactRoot = realpathSync(mkdtempSync(path.join(artifactTemporary, "visual-driver-failure-artifacts-")));
    const episodes: PlaytestEpisode[] = [];
    const reported: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        reported.push(String(chunk));
        return true;
    }) as typeof process.stderr.write;
    try {
        const visualTargetRepository = new WorkspaceVisualPlaytestTargetRepository(visualRoot);
        visualTargetRepository.approve(FIXTURE.approval(), null);
        const artifacts = new PlaytestArtifactStore({
            workspaceId: WORKSPACE_ID,
            rootDirectory: artifactRoot
        });
        const openVisualDriver: PlaytestVisualDriverOpener = async () => {
            throw new PlaytestVisualBrowserDriverError(
                "browser-open-timeout",
                "The approved episode budget was spent before the visual browser opened."
            );
        };
        const repository = FIXTURE.repository(episodes);
        const writeFailure = new PlaytestSourceUnavailableError("Batch write failed");
        let isInitialWriteUnavailable = true;
        repository.insertBatch = async () => {
            if (isInitialWriteUnavailable) throw writeFailure;
        };
        const control = createPlaytestRunControl({
            artifactStoreForWorkspace: () => artifacts,
            playtestRepository: repository,
            launchIntentRepository: inMemoryPlaytestLaunchIntentRepository(),
            visualTargetRepository,
            readWorkspaceCatalog: FIXTURE.workspaceCatalog,
            openVisualDriver
        });
        const request: PlaytestLaunchRequest = {
            schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
            mode: "autonomous-visual",
            workspaceId: WORKSPACE_ID,
            requestId: "request-visual-driver-failure-1",
            capabilityRevision: "a".repeat(64),
            targetId: TARGET_ID,
            policyId: "smart-direct",
            areasOfFocus: "Explore the visible controls.",
            limits: FIXTURE.approval().limits
        };
        await assert.rejects(control.startRun(FIXTURE.session(), request), writeFailure);
        const pending = await control.lookupRunByRequest(FIXTURE.session(), WORKSPACE_ID, request.requestId);
        assert.equal(pending.state, "pending");
        assert.deepEqual(await control.listActiveRuns(FIXTURE.session(), WORKSPACE_ID), []);

        isInitialWriteUnavailable = false;
        const receipt = await control.startRun(FIXTURE.session(), request);
        assert.equal(receipt.batchId, pending.batchId);
        assert.equal(receipt.createdAt, pending.createdAt);
        assert.equal(receipt.assignmentCount, 1);
        const terminal = await control.waitForRun(FIXTURE.session(), WORKSPACE_ID, receipt.batchId, 20_000);
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.error, null);

        assert.ok(episodes.length > 0);
        const episode = episodes.at(-1);
        assert.ok(episode);
        assert.equal(episode.status, "infrastructure-failed");
        assert.deepEqual(receipt.sessions, [{ assignmentId: episode.assignmentId, episodeId: episode.episodeId }]);

        const events = reported
            .join("")
            .split("\n")
            .filter((line) => line.trim().length > 0)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
            .filter((event) => event.event === "visual_driver_open_failed");
        assert.equal(events.length, 1, "the failed open must be reported exactly once");
        const event = events[0]!;
        assert.equal(event.schema, "autodev-playtest-runtime-event-v1");
        assert.equal(event.batchId, receipt.batchId);
        assert.equal(event.episodeId, episode.episodeId);
        assert.equal(event.failureCode, "visual-driver:browser-open-timeout", "the report must carry the same typed tag the episode uses");
    } finally {
        process.stderr.write = originalWrite;
        rmSync(visualRoot, { recursive: true, force: true });
        rmSync(artifactRoot, { recursive: true, force: true });
    }
});
