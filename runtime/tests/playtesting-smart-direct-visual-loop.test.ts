import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { PLAYTESTS_VISUAL_PROGRESS_VERSION, PLAYTESTS_VISUAL_STUCK_POLICY, type PlaytestVisualScope } from "@simulatorlife/autodev-core";

import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { SmartDirectVisualPolicy } from "../src/playtesting/smart-direct-policy.ts";
import { PlaytestVisualBrowserDriver } from "../src/playtesting/visual-browser-driver.ts";
import { buildVisualCandidates } from "../src/playtesting/visual-candidates.ts";
import { RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";

const WORKSPACE_ID = "fixture/visual-game";
const EPISODE_ID = "visual-smart-episode";

function visualScope(origin: string): PlaytestVisualScope {
    return {
        workspaceId: WORKSPACE_ID,
        origin,
        inputKinds: ["keyboard", "pointer"],
        wallTimeMs: 60_000,
        artifactBytes: 16 * 1024 * 1024
    };
}

test("[host] a Smart-direct response drives one admitted action through the isolated visual browser", async () => {
    const game = createServer((_request, response) => {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(`<!doctype html><html><body>
      <button onclick="this.textContent='Race underway'">Start race</button>
    </body></html>`);
    });
    game.listen(0, "127.0.0.1");
    await once(game, "listening");
    const address = game.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const scope = visualScope(origin);
    const artifactRoot = mkdtempSync(path.join(tmpdir(), "smart-direct-visual-loop-"));
    const artifacts = new PlaytestArtifactStore({
        workspaceId: WORKSPACE_ID,
        rootDirectory: artifactRoot
    });
    const policyWorkspace = path.join(artifactRoot, "policy-workspace");
    mkdirSync(policyWorkspace, { mode: 0o700 });
    let driver: PlaytestVisualBrowserDriver | null = null;
    try {
        driver = await PlaytestVisualBrowserDriver.open({
            scope,
            entryUrl: origin + "/",
            isGrantLive: () => true,
            episodeId: EPISODE_ID,
            artifacts,
            viewport: { width: 640, height: 480, deviceScaleFactor: 1 },
            actionTimeoutMs: 3000,
            maxSteps: 2,
            maxFrames: 2
        });
        const first = await driver.observe();
        assert.equal(first.status, "observed");
        if (first.status !== "observed") return;

        const policyRequests: string[] = [];
        // An isolated policy that has observed the decision model, so the
        // test does not depend on this host's live provider discovery.
        const routingPolicy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} });
        routingPolicy.setDiscoveredProviderModels("codex", [{ id: "gpt-6-sol", displayName: "GPT-6 Sol", routeability: { status: "supported" } }], {
            status: "observed"
        });
        const policy = new SmartDirectVisualPolicy(
            scope,
            { requestsPerEpisode: 2, tokensPerEpisode: 2000, screenshotsPerEpisode: 2 },
            {
                routingPolicy,
                model: "gpt-6-sol",
                // The decision turn runs in a private, source-empty directory.
                workspacePath: policyWorkspace,
                runDecision: async (request) => {
                    policyRequests.push(request.prompt);
                    const visibleState = JSON.parse(request.prompt) as {
                        readonly controls: readonly { readonly controlId: string }[];
                    };
                    const startControl = visibleState.controls.find((control) => control.controlId);
                    return {
                        usage: { inputTokens: 300, outputTokens: 40 },
                        text: JSON.stringify({
                            decision: "act",
                            intention: "Start a race to inspect the game screen.",
                            prediction: "The title button will change to the active race screen.",
                            reasonCode: "begin-play",
                            action: {
                                kind: "activate-control",
                                controlId: startControl?.controlId
                            },
                            stopReason: null,
                            focusReport: null
                        })
                    };
                }
            }
        );
        const frameBytes = artifacts.readArtifact(first.observation.frame).bytes;
        const decision = await policy.decide({
            scope,
            persona: "first-time-player",
            signal: new AbortController().signal,
            observation: first.observation,
            frameBytes,
            areasOfFocus: "Inspect the first game screen.",
            history: [],
            deadlineMonotonicMs: performance.now() + 5000,
            candidates: buildVisualCandidates(first.observation),
            progress: {
                version: PLAYTESTS_VISUAL_PROGRESS_VERSION,
                advanced: true,
                loading: false,
                unchangedSteps: 0,
                unchangedMs: 0,
                policy: PLAYTESTS_VISUAL_STUCK_POLICY
            }
        });
        assert.equal(decision.status, "act");
        if (decision.status !== "act") return;
        const receipt = await driver.act(decision.action);
        assert.equal(receipt.status, "dispatched");
        if (receipt.status !== "dispatched") return;
        assert.equal(receipt.gameAcknowledgement, "not-observed");

        const after = await driver.observe();
        assert.equal(after.status, "observed");
        if (after.status !== "observed") return;
        assert.ok(after.observation.controls.some(({ name }) => name === "Race underway"));
        assert.equal(policyRequests.length, 1);
        assert.equal(policy.usage().requestsAttempted, 1);
        assert.equal(policy.usage().tokensUsed, 340);
        assert.equal(driver.telemetry().inputDispatched, 1);
        assert.equal(driver.telemetry().captureCount, 2);
        assert.equal(first.observation.frame.sha256, createHash("sha256").update(frameBytes).digest("hex"));
    } finally {
        await driver?.close();
        await new Promise<void>((resolve) => game.close(() => resolve()));
        rmSync(artifactRoot, { recursive: true, force: true });
    }
});
