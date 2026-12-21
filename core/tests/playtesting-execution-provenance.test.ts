import assert from "node:assert/strict";
import test from "node:test";

import {
    assertPlaytestEpisodeModeFacts,
    assertPlaytestExecutionProvenance,
    type PlaytestExecutionProvenance,
    type PlaytestRecordedLaunchSource
} from "../src/playtesting/index.ts";

const visualProvenance: PlaytestExecutionProvenance = {
    mode: "autonomous-visual",
    source: {
        kind: "URL-only",
        repository: null,
        revision: null,
        revisionConfidence: "not-applicable",
        checkoutState: "not-applicable",
        artifactFingerprint: null
    },
    observationSource: "browser-ui",
    actionSource: "browser-input"
};

test("visual provenance requires browser sources", () => {
    assert.doesNotThrow(() => assertPlaytestExecutionProvenance(visualProvenance));
    assert.throws(() => assertPlaytestExecutionProvenance({ ...visualProvenance, observationSource: "other-source" }), /unsupported value/u);
    assert.throws(() => assertPlaytestExecutionProvenance({ ...visualProvenance, mode: "other-mode" }), /unsupported value/u);
});

test("visual episode mode facts validate the player debrief against the episode", () => {
    const facts = (launchSource: PlaytestRecordedLaunchSource) => () =>
        assertPlaytestEpisodeModeFacts({
            launchSource,
            executionProvenance: visualProvenance,
            identity: { policyId: "smart-direct" },
            status: "completed",
            playerDebrief: {
                schema: "autodev-playtest-player-debrief-v1",
                status: "absent",
                reason: "legacy-no-report"
            },
            frames: []
        });
    assert.doesNotThrow(facts({ kind: "url", origin: "http://localhost:5173" }));
    // A run of a page that was already served never becomes a run of a commit.
    assert.throws(facts({ kind: "commit" }), /launch source contradicts/u);
});
