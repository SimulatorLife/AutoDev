import assert from "node:assert/strict";
import test from "node:test";

import { assertPlaytestEpisodeModeFacts, assertPlaytestExecutionProvenance, type PlaytestExecutionProvenance } from "../src/playtesting/index.ts";

const visualProvenance: PlaytestExecutionProvenance = {
    mode: "autonomous-visual",
    source: {
        kind: "URL-only",
        repository: null,
        revision: null,
        revisionConfidence: "not-applicable",
        checkoutState: "not-applicable",
        artifactFingerprint: null,
        targetId: "target-1",
        targetOrigin: "http://localhost:5173"
    },
    observationSource: "browser-ui",
    actionSource: "browser-input"
};

test("visual provenance requires its approved browser target and browser sources", () => {
    assert.doesNotThrow(() => assertPlaytestExecutionProvenance(visualProvenance));
    assert.throws(
        () => assertPlaytestExecutionProvenance({ ...visualProvenance, source: { ...visualProvenance.source, targetId: null } }),
        /invalid|approved browser target/u
    );
    assert.throws(() => assertPlaytestExecutionProvenance({ ...visualProvenance, observationSource: "engine-adapter" }), /unsupported value/u);
    assert.throws(() => assertPlaytestExecutionProvenance({ ...visualProvenance, mode: "adapter-accelerated" }), /unsupported value/u);
});

test("visual episode mode facts validate the player debrief against the episode", () => {
    assert.doesNotThrow(() =>
        assertPlaytestEpisodeModeFacts({
            executionProvenance: visualProvenance,
            identity: { policyId: "smart-direct" },
            status: "completed",
            playerDebrief: {
                schema: "autodev-playtest-player-debrief-v1",
                status: "absent",
                reason: "legacy-no-report"
            },
            frames: []
        })
    );
});
