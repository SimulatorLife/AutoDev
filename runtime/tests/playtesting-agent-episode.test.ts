/**
The run owner dispatches the `playtester` agent per assignment and records
what it played.

Runtime makes no gameplay decision: the stand-in player below chooses every
call, through the episode's MCP server. What these tests check is Runtime's
part: the dispatch, the budgets, cancellation and revocation, and the
episode it persists from the tool timeline. No model plays here.
*/
import assert from "node:assert/strict";
import test from "node:test";

import { PLAYTEST_PLAYER_DEBRIEF_SCHEMA } from "@simulatorlife/autodev-core";

import { revokedPlaytestingGrant } from "./support/playtesting-grant.ts";
import { callOrNull, controlReferences, finishArguments, type StandInTurn } from "./support/playtesting-stand-in-player.ts";
import { runAgentEpisode } from "./support/playtesting-visual-episode.ts";

async function openGame(turn: StandInTurn) {
    const launched = await turn.call("playtest.launchGame", { kind: "url" });
    assert.equal(launched.isError, false, launched.text);
    const snapshot = await turn.call("playtest.snapshot");
    assert.equal(snapshot.isError, false, snapshot.text);
    return snapshot;
}

test("a player that plays and finishes completes its episode with its own debrief", async () => {
    const run = await runAgentEpisode({
        script: async (turn) => {
            assert.equal(turn.input.sourceKind, "url");
            assert.equal(turn.input.persona, "first-time-player");
            assert.equal(turn.input.areasOfFocus, "Explore the visible controls.");
            const snapshot = await openGame(turn);
            const frame = String(snapshot.json?.frame);
            const [start] = controlReferences(snapshot);
            assert.ok(start);
            await turn.call("playtest.note", { kind: "intention", text: "Start the game.", cites: { frame } });
            await turn.call("playtest.note", { kind: "expectation", text: "The game will begin.", cites: { frame } });
            const clicked = await turn.call("playtest.click", { target: { ref: start.ref } });
            assert.equal(clicked.isError, false, clicked.text);
            const finished = await turn.call("playtest.finish", finishArguments(frame));
            assert.equal(finished.isError, false, finished.text);
        }
    });
    const { episode, batch, player } = run;
    assert.equal(episode.status, "completed");
    assert.equal(episode.termination.reason, "unknown", "Runtime observed no game-terminal outcome; the player's testimony is not one.");
    assert.equal(episode.outcome, "unknown");
    assert.deepEqual(episode.identity.player, player.identity);
    assert.equal(episode.identity.modelId, null);
    assert.deepEqual(batch.assignmentInventory.manifest.player, player.identity);
    assert.equal(episode.playerDebrief.status, "complete");
    assert.ok(episode.playerDebrief.status === "complete");
    assert.equal(episode.playerDebrief.focusInterpretation.assessmentSource, "player-self-report");
    assert.deepEqual(episode.playerDebrief.source.player, player.identity);
    assert.equal(episode.playerDebrief.focusInterpretation.evidence.length, 1);
    // One trace step per observation; the click follows the snapshot.
    assert.equal(episode.stepCount, 1);
    assert.equal(run.traceSteps.length, 1);
    assert.ok(episode.toolTimeline);
    assert.deepEqual(
        run.timeline.map((event) => event.tool),
        ["playtest.launchGame", "playtest.snapshot", "playtest.note", "playtest.note", "playtest.click", "playtest.finish"]
    );
    assert.equal(episode.launchReceipt, null, "A URL source starts nothing, so it has no launch receipt.");
    assert.deepEqual(
        run.revisions.map((revision) => revision.status),
        ["assigned", "started", "completed"]
    );
    assert.equal(player.launches.length, 1);
});

test("a player of a served game is offered only the episode's browser tools", async () => {
    const seen: (readonly string[])[] = [];
    await runAgentEpisode({
        script: async (turn) => {
            seen.push(await turn.tools());
            await openGame(turn);
        }
    });
    const [offered] = seen;
    assert.ok(offered);
    assert.ok(offered.includes("playtest.launchGame") && offered.includes("playtest.finish"));
    assert.ok(!offered.includes("playtest.readFile"), "A URL source has no snapshot to read.");
    assert.ok(offered.every((name) => name.startsWith("playtest.")));
});

test("a player that stops without a debrief completes an episode whose report was not authored", async () => {
    const { episode } = await runAgentEpisode({
        script: async (turn) => {
            await openGame(turn);
        }
    });
    assert.equal(episode.status, "completed");
    assert.deepEqual(episode.playerDebrief, {
        schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
        status: "unavailable",
        reason: "player-report-not-authored"
    });
});

test("an episode that spends its tool-call budget is truncated, not failed", async () => {
    const { episode, timeline } = await runAgentEpisode({
        limits: { toolCallsPerEpisode: 3 },
        script: async (turn) => {
            await openGame(turn);
            for (let index = 0; index < 5; index += 1) {
                const result = await callOrNull(turn, "playtest.snapshot");
                if (result === null || result.isError) break;
            }
        }
    });
    assert.equal(episode.status, "budget-truncated");
    assert.equal(episode.termination.reason, "usage-budget");
    assert.deepEqual(episode.missingReasons, ["budget-truncated"]);
    assert.ok(timeline.length <= 3);
});

test("an episode that spends its wall time is truncated, and its player is terminated", async () => {
    let wasTerminated = false;
    const { episode } = await runAgentEpisode({
        limits: { wallTimeMs: 1500 },
        script: async (turn) => {
            await openGame(turn);
            await new Promise<void>((resolve) => {
                turn.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            wasTerminated = true;
        }
    });
    assert.equal(wasTerminated, true);
    assert.equal(episode.status, "budget-truncated");
    assert.equal(episode.termination.reason, "usage-budget");
});

test("cancelling the run ends the episode and closes its tools", async () => {
    const { promise: playing, resolve: hasStarted } = Promise.withResolvers<void>();
    let lateCall: boolean | null = null;
    const { episode } = await runAgentEpisode({
        script: async (turn) => {
            await openGame(turn);
            hasStarted();
            await new Promise<void>((resolve) => {
                turn.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            lateCall = (await callOrNull(turn, "playtest.snapshot"))?.isError ?? true;
        },
        whileRunning: async (_grants, cancel) => {
            await playing;
            await cancel();
        }
    });
    assert.equal(episode.status, "cancelled");
    assert.equal(episode.termination.reason, "cancelled");
    assert.equal(lateCall, true, "A capability is revoked once its episode ends.");
});

test("revoking the grant ends the episode as revoked", async () => {
    const { promise: playing, resolve: hasStarted } = Promise.withResolvers<void>();
    const { episode } = await runAgentEpisode({
        script: async (turn) => {
            await openGame(turn);
            hasStarted();
            while (!turn.signal.aborted) {
                const result = await callOrNull(turn, "playtest.waitFor", { ms: 50 });
                if (result === null) break;
            }
        },
        whileRunning: async (grants) => {
            await playing;
            assert.ok(grants.grant);
            grants.grant = revokedPlaytestingGrant(grants.grant);
        }
    });
    assert.equal(episode.status, "cancelled");
    assert.equal(episode.termination.reason, "approval-revoked");
});

test("a player that cannot be dispatched is an infrastructure failure Runtime reports", async () => {
    const reported: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        reported.push(String(chunk));
        return true;
    }) as typeof process.stderr.write;
    try {
        const { episode } = await runAgentEpisode({
            script: async () => 0,
            control: {
                player: {
                    identity: { agentRole: "playtester", skillVersion: "a".repeat(64), toolSurfaceVersion: "b".repeat(64) },
                    launch: () => {
                        throw new Error("spawn codex ENOENT");
                    }
                }
            }
        });
        assert.equal(episode.status, "infrastructure-failed");
        assert.equal(episode.termination.reason, "runtime-failure");
        assert.deepEqual(episode.missingReasons, ["infrastructure-failed"]);
    } finally {
        process.stderr.write = originalWrite;
    }
    const line = reported
        .map((chunk) => JSON.parse(chunk.trim()) as Record<string, unknown>)
        .find((entry) => entry.event === "player_dispatch_failed");
    assert.ok(line, reported.join(""));
    assert.equal(line.failureCode, "error:Error");
    assert.match(String(line.message), /ENOENT/u);
});
