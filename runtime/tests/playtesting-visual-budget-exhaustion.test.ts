/**
A visual episode that runs out of an approved budget is a truncation.

The request count, the token budget and the per-response usage are approved
ceilings. An episode that reaches one of them was cut short by its
approval, not lost to a runtime failure, and the two must not be reported
the same way: the first is a truncation the operator can read in the
episode, the second is infrastructure loss.
*/
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { PLAYTEST_LAUNCH_REQUEST_SCHEMA, type PlaytestEpisode, type PlaytestLaunchRequest } from "@simulatorlife/autodev-core";
import { WorkspaceVisualPlaytestTargetRepository } from "@simulatorlife/autodev-data/workspaces";

import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { createPlaytestRunControl } from "../src/playtesting/run-control.ts";
import { SmartDirectPolicyError } from "../src/playtesting/smart-direct-policy.ts";
import { type PlaytestVisualDriverOpener } from "../src/playtesting/visual-browser-driver.ts";
import { inMemoryPlaytestLaunchIntentRepository } from "./support/playtesting-launch-intents.ts";
import { visualEpisodeFixture } from "./support/playtesting-visual-episode.ts";

const WORKSPACE_ID = "fixture/visual-budget-exhaustion";
const TARGET_ID = "racing-game-local";

/**
The fixture this suite runs against: the approval, the catalog, the session
and the repository, with the budgets the episode runs out of.
*/
const FIXTURE = visualEpisodeFixture({
    workspaceId: WORKSPACE_ID,
    approvalId: "visual-approval-budget-exhaustion-1",
    name: "Visual budget exhaustion fixture",
    limits: {
        episodeCount: 1,
        maxStepsPerEpisode: 3,
        wallTimeMs: 30_000,
        smartRequestsPerEpisode: 5,
        smartTokensPerEpisode: 20_000,
        screenshotCountPerEpisode: 10,
        artifactBytesPerEpisode: 1_073_741_824
    }
});

/**
A driver that observes a playable page and never leaves the approved origin.
*/
function observedDriver(artifacts: PlaytestArtifactStore): PlaytestVisualDriverOpener {
    return async () => {
        const frame = artifacts.writeArtifact({
            mediaType: "image/png",
            bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])
        }).reference;
        return {
            entryLoaded: true,
            async observe() {
                return {
                    status: "observed" as const,
                    observation: {
                        capturedAt: "2026-10-21T00:00:00.000Z",
                        viewport: { width: 640, height: 480, deviceScaleFactor: 1 },
                        privacyState: "clear" as const,
                        controls: [
                            {
                                controlId: "c-0",
                                name: "Race",
                                role: "button" as const,
                                enabled: true,
                                evidence: "visible"
                            }
                        ],
                        visibleWarnings: [],
                        phaseEvidence: null,
                        progressEvidence: null,
                        frame
                    }
                };
            },
            async act() {
                return { status: "dispatched" as const, controlId: "c-0" };
            },
            async close() {
                return undefined;
            },
            remainingWallTimeMs: () => 30_000
        } as unknown as Awaited<ReturnType<PlaytestVisualDriverOpener>>;
    };
}

test("a visual episode that exhausts an approved budget is truncated, not a runtime failure", async () => {
    const visualTemporaryDirectory = tmpdir();
    const visualRoot = realpathSync(mkdtempSync(path.join(visualTemporaryDirectory, "visual-budget-exhaustion-")));
    const artifactTemporaryDirectory = tmpdir();
    const artifactRoot = realpathSync(mkdtempSync(path.join(artifactTemporaryDirectory, "visual-budget-exhaustion-artifacts-")));
    const episodes: PlaytestEpisode[] = [];
    try {
        const visualTargetRepository = new WorkspaceVisualPlaytestTargetRepository(visualRoot);
        visualTargetRepository.approve(FIXTURE.approval(), null);
        const artifacts = new PlaytestArtifactStore({
            workspaceId: WORKSPACE_ID,
            rootDirectory: artifactRoot
        });
        const control = createPlaytestRunControl({
            artifactStoreForWorkspace: () => artifacts,
            playtestRepository: FIXTURE.repository(episodes),
            launchIntentRepository: inMemoryPlaytestLaunchIntentRepository(),
            visualTargetRepository,
            readWorkspaceCatalog: FIXTURE.workspaceCatalog,
            openVisualDriver: observedDriver(artifacts),
            createVisualPolicy: () => ({
                backendId: "smart-direct",
                async decide() {
                    throw new SmartDirectPolicyError(
                        "response-usage-exceeds-budget",
                        "Smart-direct response usage exceeded the approved token budget; the action was not dispatched."
                    );
                },
                usage: () => ({
                    logicalRequests: 1,
                    providerAttempts: 1,
                    decisionsReturned: 0,
                    tokensUsed: 21_000,
                    tokenUsageComplete: true,
                    groundingRejections: 0,
                    lastLatencyMs: 10
                })
            })
        });
        const request: PlaytestLaunchRequest = {
            schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
            mode: "autonomous-visual",
            workspaceId: WORKSPACE_ID,
            requestId: "request-visual-budget-exhaustion-1",
            capabilityRevision: "b".repeat(64),
            targetId: TARGET_ID,
            policyId: "smart-direct",
            areasOfFocus: "Explore the visible controls.",
            limits: FIXTURE.approval().limits
        };
        const receipt = await control.startRun(FIXTURE.session(), request);
        await control.waitForRun(FIXTURE.session(), WORKSPACE_ID, receipt.batchId, 20_000);

        const terminal = episodes.at(-1);
        assert.ok(terminal, "the episode must be persisted");
        assert.equal(terminal.status, "budget-truncated", "an exhausted approved budget is a truncation, not infrastructure loss");
        assert.deepEqual(terminal.missingReasons, ["budget-truncated"]);
        assert.equal(
            terminal.termination?.reason,
            "usage-budget",
            "the episode ran out of the approved usage budget, not of the step cap, so the recorded reason must say which one"
        );
    } finally {
        rmSync(visualRoot, { recursive: true, force: true });
        rmSync(artifactRoot, { recursive: true, force: true });
    }
});
