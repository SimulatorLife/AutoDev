/**
The visual episode's wall-time budget is one budget with one owner.

The browser driver enforces the per-episode wall-time ceiling
before every observation and every action, and the Smart-direct decision
deadline has to be that same ceiling: a decision may not outlive the
episode, and an episode that runs out of its budget is truncated,
not failed. A decision cut off by a shorter, competing cap reports a
healthy episode as a runtime failure.
*/
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { PlaytestEpisode, PlaytestVisualObservation, PlaytestVisualScope } from "@simulatorlife/autodev-core";

import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { CodexDecisionError, type CodexDecisionRunner } from "../src/playtesting/codex-decision.ts";
import { SmartDirectVisualPolicy } from "../src/playtesting/smart-direct-policy.ts";
import type { PlaytestVisualDriverOpener, PlaytestVisualEpisodeDriver } from "../src/playtesting/visual-browser-driver.ts";
import { RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { inMemoryPlaytestLaunchIntentRepository } from "./support/playtesting-launch-intents.ts";
import { hostReadyRunControl, urlLaunchRequest } from "./support/playtesting-run-control.ts";
import { visualEpisodeFixture } from "./support/playtesting-visual-episode.ts";

function temporaryDirectory(prefix: string): string {
    const directory = mkdtempSync(path.join(tmpdir(), prefix));
    return realpathSync(directory);
}

const WORKSPACE_ID = "fixture/visual-budget";
/**
A browser that never launches one. It reports the wall-time budget
it still has left, hands the episode a real stored frame, and records the
actions the episode dispatched.
*/
class FakeVisualDriver implements PlaytestVisualEpisodeDriver {
    private readonly startedAt = Date.now();
    private readonly artifacts: PlaytestArtifactStore;
    private readonly scope: PlaytestVisualScope;
    private readonly episodeId: string;
    private readonly budgetMs: number;

    readonly dispatched: string[] = [];

    constructor(artifacts: PlaytestArtifactStore, scope: PlaytestVisualScope, episodeId: string, budgetMs: number) {
        this.artifacts = artifacts;
        this.scope = scope;
        this.episodeId = episodeId;
        this.budgetMs = budgetMs;
    }

    remainingWallTimeMs(): number {
        return Math.max(0, this.budgetMs - (Date.now() - this.startedAt));
    }

    async observe() {
        const bytes = new Uint8Array(Buffer.from("fake-frame-bytes"));
        const written = this.artifacts.writeArtifact({
            mediaType: "image/png",
            bytes
        });
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        assert.equal(written.reference.sha256, sha256);
        const observation: PlaytestVisualObservation = {
            schema: "autodev-playtest-visual-observation-v2",
            observationId: "observation-" + String(this.dispatched.length),
            workspaceId: this.scope.workspaceId,
            episodeId: this.episodeId,
            origin: this.scope.origin,
            capturedAt: new Date().toISOString(),
            viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
            frame: {
                artifactId: written.reference.artifactId,
                sha256,
                bytes: bytes.byteLength,
                mediaType: "image/png"
            },
            privacyState: "clear",
            controls: [
                {
                    controlId: "control-start",
                    role: "button",
                    name: "START",
                    enabled: true,
                    focused: false,
                    inputKind: "none",
                    bounds: { x: 100, y: 100, width: 80, height: 24 }
                }
            ],
            visibleWarnings: [],
            phaseEvidence: null,
            progressEvidence: null
        };
        return { status: "observed" as const, observation };
    }

    async act(action: { readonly kind: string }) {
        this.dispatched.push(action.kind);
        return {
            status: "dispatched" as const,
            step: this.dispatched.length - 1,
            observationId: "observation-" + String(this.dispatched.length - 1),
            actionKind: "activate-control" as const,
            dispatchedAt: new Date().toISOString(),
            driverDurationMs: 1,
            gameAcknowledgement: "not-observed" as const
        };
    }

    async close() {
        return {};
    }
}

/**
A stand-in for the Codex decision turn, so no provider is ever contacted. It
honours the turn's abort signal the way the real turn does.
*/
function fakeDecisions(
    decision: unknown,
    delayMs: number,
    outputTokens: number
): { readonly runDecision: CodexDecisionRunner; readonly requests: number[] } {
    const requests: number[] = [];
    const runDecision: CodexDecisionRunner = (request) => {
        requests.push(Date.now());
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                request.signal.removeEventListener("abort", abort);
                resolve({
                    text: JSON.stringify(decision),
                    usage: { inputTokens: 300, outputTokens }
                });
            }, delayMs);
            const abort = (): void => {
                clearTimeout(timer);
                reject(new CodexDecisionError("aborted", "aborted"));
            };
            request.signal.addEventListener("abort", abort, { once: true });
        });
    };
    return { runDecision, requests };
}

const STOP_DECISION = {
    decision: "stop",
    intention: "The title screen has no further visible progress to make.",
    prediction: "Exploration ends with the title screen unchanged.",
    reasonCode: "objective-achieved",
    action: null,
    stopReason: "objective-achieved",
    focusReport: {
        objective: "Explore the visible controls.",
        inScope: ["title screen"],
        forbiddenScope: ["hidden game state"],
        stopCriteria: ["no visible progress"],
        outcome: "achieved",
        summary: "The visible title screen offers one control and no further progress.",
        evidenceSteps: [0]
    }
};

interface EpisodeRun {
    readonly episode: PlaytestEpisode;
    readonly driver: FakeVisualDriver;
    readonly decisionRequests: number;
}

/**
Runs one autonomous-visual episode against the fake browser and the fake
router, and returns the persisted episode.
*/
async function runVisualEpisode(options: {
    readonly budgetMs: number;
    readonly decision: unknown;
    readonly routerDelayMs: number;
    readonly outputTokens?: number;
}): Promise<EpisodeRun> {
    const artifactRoot = temporaryDirectory("visual-budget-artifacts-");
    const fixture = visualEpisodeFixture({ workspaceId: WORKSPACE_ID, limits: { inputsPerEpisode: 3, wallTimeMs: 5000 } });
    const decisions = fakeDecisions(options.decision, options.routerDelayMs, options.outputTokens ?? 40);
    const episodes: PlaytestEpisode[] = [];
    let driver: FakeVisualDriver | null = null;
    try {
        const artifacts = new PlaytestArtifactStore({
            workspaceId: WORKSPACE_ID,
            rootDirectory: artifactRoot
        });
        const openVisualDriver: PlaytestVisualDriverOpener = async (driverOptions) => {
            driver = new FakeVisualDriver(driverOptions.artifacts, driverOptions.scope, driverOptions.episodeId, options.budgetMs);
            return driver;
        };
        const control = hostReadyRunControl({
            artifactStoreForWorkspace: () => artifacts,
            playtestRepository: fixture.repository(episodes),
            launchIntentRepository: inMemoryPlaytestLaunchIntentRepository(),
            grantRepository: fixture.grants,
            readWorkspaceCatalog: fixture.workspaceCatalog,
            openVisualDriver,
            createVisualPolicy: ({ scope, budget, workspacePath }) => {
                const routingPolicy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} });
                routingPolicy.setDiscoveredProviderModels(
                    "codex",
                    [{ id: "gpt-6-sol", displayName: "GPT-6 Sol", routeability: { status: "supported" } }],
                    {
                        status: "observed"
                    }
                );
                return new SmartDirectVisualPolicy(scope, budget, {
                    routingPolicy,
                    workspacePath,
                    runDecision: decisions.runDecision
                });
            }
        });
        const request = await urlLaunchRequest(control, fixture.session, { areasOfFocus: "Explore the visible controls." });
        const receipt = await control.startRun(fixture.session, request);
        await control.waitForRun(fixture.session, WORKSPACE_ID, receipt.batchId, 20_000);
        assert.ok(episodes.length > 0);
        assert.ok(driver);
        const episode = episodes.at(-1);
        assert.ok(episode);
        return {
            // Every revision of the one episode is persisted; the last one is final.
            episode,
            driver,
            decisionRequests: decisions.requests.length
        };
    } finally {
        rmSync(artifactRoot, { recursive: true, force: true });
    }
}

test("a visual episode stops at its wall-time budget instead of failing", async () => {
    const run = await runVisualEpisode({
        // The budget is already spent when the decision is due.
        budgetMs: 0,
        decision: STOP_DECISION,
        routerDelayMs: 0
    });
    assert.equal(run.decisionRequests, 0, "a decision must not be sent once the wall-time budget is spent");
    assert.equal(run.episode.status, "budget-truncated");
    assert.deepEqual(run.episode.termination, {
        reason: "step-limit",
        step: 0
    });
    assert.deepEqual(run.episode.completionCounts.budgetTruncated, 1);
    assert.deepEqual(run.episode.completionCounts.infrastructureFailed, 0);
});

test("a decision is bounded by the wall-time budget, not by a shorter cap", async () => {
    const run = await runVisualEpisode({
        // The budget has to survive the work the episode does before the
        // decision is due -- reading the observation and storing the frame -- or
        // the decision is refused before it is ever sent, and the test would be
        // measuring how fast the host is rather than how the deadline is cut. It
        // stays well below the model's answer, so a decision that is not cut is
        // still distinguishable from one that is.
        budgetMs: 1500,
        decision: STOP_DECISION,
        // The model answers long after the budget is gone.
        routerDelayMs: 5000
    });
    assert.equal(run.decisionRequests, 1);
    assert.equal(run.episode.status, "budget-truncated");
    assert.deepEqual(run.episode.completionCounts.budgetTruncated, 1);
    assert.deepEqual(run.episode.completionCounts.infrastructureFailed, 0);
    assert.ok(
        (run.episode.simulationWallMs ?? 0) < 3000,
        `the decision must be cut at the budget, not later (wall ${String(run.episode.simulationWallMs)} ms)`
    );
});

test("a visual episode completes when the model answers inside the budget", async () => {
    const run = await runVisualEpisode({
        budgetMs: 20_000,
        decision: STOP_DECISION,
        routerDelayMs: 0
    });
    assert.equal(run.decisionRequests, 1);
    assert.equal(run.episode.status, "completed");
    assert.deepEqual(run.episode.completionCounts.completed, 1);
    assert.deepEqual(run.episode.completionCounts.infrastructureFailed, 0);
});

test("a visual episode records the usage budget, not the step cap, when the policy's budget runs out", async () => {
    const run = await runVisualEpisode({
        budgetMs: 20_000,
        decision: STOP_DECISION,
        routerDelayMs: 0,
        // The model spends more tokens than one episode's decisions may, so the
        // decision is refused once the response is read.
        outputTokens: 1_000_000
    });
    assert.equal(run.decisionRequests, 1);
    assert.equal(run.episode.status, "budget-truncated");
    assert.deepEqual(
        run.episode.termination,
        { reason: "usage-budget", step: 0 },
        "the episode never reached the step cap, so the recorded reason must not claim that it did"
    );
    assert.deepEqual(run.episode.missingReasons, ["budget-truncated"]);
    assert.deepEqual(run.episode.completionCounts.budgetTruncated, 1);
    assert.deepEqual(run.episode.completionCounts.infrastructureFailed, 0);
});
