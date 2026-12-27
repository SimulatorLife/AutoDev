import assert from "node:assert/strict";
import test from "node:test";

import {
    assertPlaytestVisualObservation,
    assertPlaytestVisualScope,
    PLAYTEST_VISUAL_OBSERVATION_SCHEMA,
    type PlaytestVisualObservation,
    type PlaytestVisualScope
} from "@simulatorlife/autodev-core";

const WORKSPACE = "fixture/game";
const EPISODE_ID = "episode-visual-1";
const OBSERVATION_ID = "observation-1";
const ORIGIN = "http://localhost:5173";
const CAPTURED_AT = "2026-10-16T12:00:00.000Z";
const FRAME_ID = "frame-1";
const VIEWPORT = {
    width: 1024,
    height: 768,
    deviceScaleFactor: 1
} as const;

const scope: PlaytestVisualScope = {
    workspaceId: WORKSPACE,
    origin: ORIGIN,
    inputKinds: ["keyboard", "pointer"],
    wallTimeMs: 60_000,
    artifactBytes: 1024 * 1024
};

function observation(overrides: Partial<PlaytestVisualObservation> = {}): PlaytestVisualObservation {
    return {
        schema: PLAYTEST_VISUAL_OBSERVATION_SCHEMA,
        observationId: OBSERVATION_ID,
        workspaceId: WORKSPACE,
        episodeId: EPISODE_ID,
        origin: ORIGIN,
        capturedAt: CAPTURED_AT,
        viewport: VIEWPORT,
        frame: {
            artifactId: FRAME_ID,
            sha256: "a".repeat(64),
            bytes: 1024,
            mediaType: "image/png"
        },
        privacyState: "clear",
        controls: [
            {
                controlId: "start-button",
                role: "button",
                name: "Start race",
                enabled: true,
                focused: false,
                inputKind: "none",
                bounds: { x: 10, y: 10, width: 140, height: 48 }
            },
            {
                controlId: "player-name",
                role: "textbox",
                name: "Player name",
                enabled: true,
                focused: false,
                inputKind: "text-entry",
                bounds: { x: 180, y: 10, width: 180, height: 48 }
            }
        ],
        visibleWarnings: [],
        phaseEvidence: "main menu",
        progressEvidence: null,
        ...overrides
    };
}

test("visual observations admit only bounded sanitized player-visible data", () => {
    assert.doesNotThrow(() => assertPlaytestVisualObservation(observation(), scope));
    assert.throws(
        () => assertPlaytestVisualObservation(observation({ origin: "http://localhost:5174" }), scope),
        /Visual observation fields are invalid/u
    );
    assert.throws(
        () =>
            assertPlaytestVisualObservation(
                observation({
                    controls: [...observation().controls, observation().controls[0]!]
                }),
                scope
            ),
        /duplicate control IDs/u
    );
});

test("an episode scope must bind one playable origin and at least one input kind", () => {
    assert.doesNotThrow(() => assertPlaytestVisualScope(scope));
    for (const invalid of [
        { origin: "http://games.example.test" },
        { origin: `${ORIGIN}/` },
        { inputKinds: [] },
        { inputKinds: ["gamepad"] },
        { wallTimeMs: 0 },
        { artifactBytes: 0 },
        { workspaceId: "game" }
    ]) {
        assert.throws(() => assertPlaytestVisualScope({ ...scope, ...invalid } as PlaytestVisualScope), /scope is invalid/u, JSON.stringify(invalid));
    }
});
