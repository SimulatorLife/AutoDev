import assert from "node:assert/strict";
import test from "node:test";

import {
    assertPlaytestPlayerDebrief,
    assertPlaytestPlayerDebriefForEpisode,
    type PlaytestPlayerDebrief,
    type PlaytestPlayerIdentity
} from "../src/playtesting/index.ts";

const player: PlaytestPlayerIdentity = { agentRole: "playtester", skillVersion: "a".repeat(64), toolSurfaceVersion: "b".repeat(64) };
const source = {
    authorRole: "player",
    player,
    modelId: null,
    modelVersion: null
} as const;
const evidence = {
    kind: "frame",
    id: "frame-episode-1-step-2",
    step: 2,
    frameIndex: 2
} as const;
const focusInterpretation = {
    schema: "autodev-playtest-focus-interpretation-v2",
    requestedFocus: "Inspect the setup menu without beginning a race.",
    objective: "Inspect the setup menu.",
    inScope: ["Visible setup controls"],
    forbiddenScope: ["Starting a race"],
    stopCriteria: ["Stop when the setup menu is visible."],
    outcome: "achieved",
    assessmentSource: "player-self-report",
    evidence: [evidence]
} as const;

function completeReport(): PlaytestPlayerDebrief {
    return {
        schema: "autodev-playtest-player-debrief-v2",
        status: "complete",
        source,
        focusInterpretation,
        summary: "I opened the setup menu and stopped before starting a race."
    };
}

test("PlayerDebrief accepts an evidence-linked self-report without claiming game truth", () => {
    assert.doesNotThrow(() => assertPlaytestPlayerDebrief(completeReport()));
    assert.doesNotThrow(() =>
        assertPlaytestPlayerDebriefForEpisode({
            player,
            episodeStatus: "completed",
            playerDebrief: completeReport(),
            frames: [evidence]
        })
    );
    assert.throws(
        () =>
            assertPlaytestPlayerDebriefForEpisode({
                player,
                episodeStatus: "started",
                playerDebrief: completeReport(),
                frames: [evidence]
            }),
        /requires a terminal visual episode/u
    );
});

test("PlayerDebrief distinguishes absent, pending and unavailable states", () => {
    const states: readonly PlaytestPlayerDebrief[] = [
        {
            schema: "autodev-playtest-player-debrief-v2",
            status: "absent",
            reason: "legacy-no-report"
        },
        {
            schema: "autodev-playtest-player-debrief-v2",
            status: "pending",
            reason: "episode-in-progress"
        },
        {
            schema: "autodev-playtest-player-debrief-v2",
            status: "unavailable",
            reason: "interrupted-before-checkpoint"
        }
    ];
    for (const state of states) {
        assert.doesNotThrow(() => assertPlaytestPlayerDebrief(state));
    }
    assert.doesNotThrow(() =>
        assertPlaytestPlayerDebriefForEpisode({
            player,
            episodeStatus: "completed",
            playerDebrief: states[2]!,
            frames: []
        })
    );
    assert.throws(
        () =>
            assertPlaytestPlayerDebriefForEpisode({
                player: null,
                episodeStatus: "started",
                playerDebrief: states[1]!,
                frames: []
            }),
        /requires an active episode with a recorded player/u
    );
});

test("a report is bound to the player its episode recorded", () => {
    assert.throws(
        () =>
            assertPlaytestPlayerDebriefForEpisode({
                player: { ...player, skillVersion: "c".repeat(64) },
                episodeStatus: "completed",
                playerDebrief: completeReport(),
                frames: [evidence]
            }),
        /does not match its episode/u
    );
    assert.throws(() => assertPlaytestPlayerDebrief({ ...completeReport(), source: { ...source, player: { agentRole: "analyst" } } } as never));
});

test("PlayerDebrief accepts only an authored checkpoint for a partial report", () => {
    const partial: PlaytestPlayerDebrief = {
        schema: "autodev-playtest-player-debrief-v2",
        status: "partial",
        reason: "episode-interrupted",
        source,
        checkpoint: {
            schema: "autodev-playtest-player-checkpoint-v1",
            intention: "Open the setup menu.",
            predictedVisibleEffect: "The setup controls will become visible.",
            evidence
        }
    };
    assert.doesNotThrow(() => assertPlaytestPlayerDebrief(partial));
    assert.doesNotThrow(() =>
        assertPlaytestPlayerDebriefForEpisode({
            player,
            episodeStatus: "started",
            playerDebrief: partial,
            frames: [evidence]
        })
    );
    assert.throws(
        () =>
            assertPlaytestPlayerDebriefForEpisode({
                player,
                episodeStatus: "started",
                playerDebrief: partial,
                frames: []
            }),
        /does not resolve to a stored episode frame/u
    );
});

test("focus claims without evidence or an operator focus are refused", () => {
    assert.throws(
        () =>
            assertPlaytestPlayerDebrief({
                ...completeReport(),
                focusInterpretation: {
                    ...focusInterpretation,
                    evidence: []
                }
            }),
        /requires resolvable player-visible evidence/u
    );
    assert.throws(
        () =>
            assertPlaytestPlayerDebrief({
                ...completeReport(),
                focusInterpretation: {
                    ...focusInterpretation,
                    requestedFocus: null
                }
            }),
        /without operator focus must remain unattempted/u
    );
});

test("focus interpretation rejects out-of-vocabulary outcomes and over-budget collections", () => {
    assert.throws(
        () =>
            assertPlaytestPlayerDebrief({
                ...completeReport(),
                focusInterpretation: {
                    ...focusInterpretation,
                    outcome: "win"
                }
            }),
        /Player focus interpretation is invalid/u
    );
    assert.throws(
        () =>
            assertPlaytestPlayerDebrief({
                ...completeReport(),
                focusInterpretation: {
                    ...focusInterpretation,
                    inScope: ["item", "item", "item", "item"]
                }
            }),
        /in-scope items is invalid/u
    );
});
