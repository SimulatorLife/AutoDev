/**
The Runtime's measurement of whether the game is advancing.

The reading is the Runtime's own: it compares what the player sees now with
what they saw before, and it has to be right about the difference between a
game that changed and a game that did not. A measurement that fires on an
animation truncates a healthy run; one that never fires leaves a frozen
game running until the budget ends it.
*/
import assert from "node:assert/strict";
import test from "node:test";

import {
    isPlaytestVisualProgressStuck,
    PLAYTESTS_VISUAL_LOADING_WARNING,
    PLAYTESTS_VISUAL_PROGRESS_VERSION,
    PLAYTESTS_VISUAL_STUCK_POLICY,
    type PlaytestVisualControl,
    type PlaytestVisualObservation,
    playtestVisualProgressOutcome,
    playtestVisualProgressState
} from "@simulatorlife/autodev-core";

const WORKSPACE_ID = "fixture/visual-progress";

function control(overrides: Partial<PlaytestVisualControl> = {}): PlaytestVisualControl {
    return {
        controlId: "control-start",
        role: "button",
        name: "Start",
        enabled: true,
        focused: false,
        inputKind: "none",
        bounds: { x: 10, y: 10, width: 80, height: 24 },
        ...overrides
    };
}

function observation(overrides: Partial<PlaytestVisualObservation> = {}): PlaytestVisualObservation {
    return {
        schema: "autodev-playtest-visual-observation-v2",
        observationId: "observation-1",
        workspaceId: WORKSPACE_ID,
        episodeId: "episode-1",
        origin: "http://127.0.0.1:5173",
        capturedAt: "2026-10-22T00:00:00.000Z",
        viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
        frame: {
            artifactId: "frame-1",
            sha256: "a".repeat(64),
            bytes: 128,
            mediaType: "image/png"
        },
        privacyState: "clear",
        controls: [control()],
        visibleWarnings: [],
        phaseEvidence: null,
        progressEvidence: null,
        ...overrides
    };
}

test("the progress state reads what the player can see, not the frame", () => {
    const state = playtestVisualProgressState(
        observation({
            phaseEvidence: "Simulation Active",
            progressEvidence: "42%",
            controls: [
                control(),
                // A disabled control is not an affordance the player has.
                control({ controlId: "control-paused", name: "Pause", enabled: false })
            ]
        })
    );

    assert.equal(state.version, PLAYTESTS_VISUAL_PROGRESS_VERSION);
    assert.equal(state.phase, "Simulation Active");
    assert.equal(state.progress, "42%");
    assert.deepEqual(state.controls, ["control-start"]);
    assert.equal(state.loading, false);
});

test("a loading page is not a game that failed to advance", () => {
    const state = playtestVisualProgressState(observation({ visibleWarnings: [PLAYTESTS_VISUAL_LOADING_WARNING] }));

    assert.equal(state.loading, true);
    assert.equal(playtestVisualProgressOutcome(state, state), "loading", "a loading page is not judged while it loads");
});

test("an animation is not progress, because the frame is not part of the state", () => {
    const firstObservation = observation({ phaseEvidence: "Simulation Active" });
    // The same screen with a different frame behind it: the game repainted,
    // and the player sees exactly what they saw before.
    const secondObservation = observation({
        observationId: "observation-2",
        phaseEvidence: "Simulation Active",
        frame: {
            artifactId: "frame-2",
            sha256: "b".repeat(64),
            bytes: 256,
            mediaType: "image/png"
        }
    });
    assert.notEqual(firstObservation.frame.artifactId, secondObservation.frame.artifactId, "the two observations did capture different frames");

    assert.equal(
        playtestVisualProgressOutcome(playtestVisualProgressState(firstObservation), playtestVisualProgressState(secondObservation)),
        "unchanged",
        "a repaint is not the game advancing"
    );
});

test("the versions are recorded apart, because they change for different reasons", () => {
    // The detector says what the game did; the stuck policy says what the
    // Runtime does about it. A new signal changes the first, a new response
    // changes the second, and a reader of the record has to be able to tell
    // which one moved.
    assert.equal(PLAYTESTS_VISUAL_PROGRESS_VERSION, "playtest-visual-progress-v1");
    assert.equal(PLAYTESTS_VISUAL_STUCK_POLICY.version, "playtest-visual-stuck-policy-v2");
    assert.notEqual(PLAYTESTS_VISUAL_PROGRESS_VERSION, PLAYTESTS_VISUAL_STUCK_POLICY.version);
});

test("the game advances when the screen, the progress or the controls change", () => {
    const before = playtestVisualProgressState(
        observation({
            phaseEvidence: "Main Menu",
            progressEvidence: "10%",
            controls: [control()]
        })
    );
    const screenChanged = playtestVisualProgressState(
        observation({
            phaseEvidence: "Simulation Active",
            progressEvidence: "10%",
            controls: [control()]
        })
    );
    const progressChanged = playtestVisualProgressState(
        observation({
            phaseEvidence: "Main Menu",
            progressEvidence: "20%",
            controls: [control()]
        })
    );
    const pauseControl = control({ controlId: "control-pause" });
    const controlsChanged = playtestVisualProgressState(
        observation({
            phaseEvidence: "Main Menu",
            progressEvidence: "10%",
            controls: [control(), pauseControl]
        })
    );

    assert.equal(playtestVisualProgressOutcome(before, before), "unchanged", "the same screen twice is no advance");
    assert.equal(playtestVisualProgressOutcome(before, screenChanged), "advanced", "a new screen is an advance");
    assert.equal(playtestVisualProgressOutcome(before, progressChanged), "advanced", "a new progress reading is an advance");
    assert.equal(playtestVisualProgressOutcome(before, controlsChanged), "advanced", "a new affordance is an advance");
});

test("the first observation of an episode counts as an advance", () => {
    const first = playtestVisualProgressState(observation());

    assert.equal(playtestVisualProgressOutcome(null, first), "advanced");
});

test("the episode ends when the game has not advanced for as long as allowed", () => {
    const policy = { version: "test", maxUnchangedDecisions: 3, maxUnchangedMs: 60_000 };

    assert.equal(
        isPlaytestVisualProgressStuck({
            unchangedSteps: 2,
            unchangedMs: 59_000,
            policy
        }),
        false
    );
    assert.equal(
        isPlaytestVisualProgressStuck({
            unchangedSteps: 3,
            unchangedMs: 1000,
            policy
        }),
        true,
        "the decision threshold ends the episode"
    );
    assert.equal(
        isPlaytestVisualProgressStuck({
            unchangedSteps: 1,
            unchangedMs: 60_000,
            policy
        }),
        true,
        "the time threshold ends the episode"
    );
});

test("every episode runs under the one versioned policy", () => {
    const policy = PLAYTESTS_VISUAL_STUCK_POLICY;
    // A new threshold needs a new version: recorded episodes name this one.
    assert.deepEqual(policy, { version: "playtest-visual-stuck-policy-v2", maxUnchangedDecisions: 100, maxUnchangedMs: 1_800_000 });
    const isStuck = (unchangedSteps: number, unchangedMs: number) => isPlaytestVisualProgressStuck({ unchangedSteps, unchangedMs, policy });
    assert.equal(isStuck(99, 1_799_999), false);
    assert.equal(isStuck(100, 0), true);
    assert.equal(isStuck(1, 1_800_000), true);
});
