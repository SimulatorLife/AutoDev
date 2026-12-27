import assert from "node:assert/strict";
import test from "node:test";

import { EMPTY_PLAYTEST_PAGE_SIGNALS, type PlaytestEpisode, type PlaytestReproduction } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { visualEpisodeRecord } from "../../runtime/tests/support/playtesting-visual-records.ts";
import { parsePlaytestingScope } from "../src/features/playtesting/playtesting-url.ts";
import { PlaytestingReproduction } from "../src/features/playtesting/PlaytestingReproduction.ts";
import type { PlaytestingRunSetup } from "../src/features/playtesting/PlaytestingRunControls.ts";

const SCOPE = parsePlaytestingScope({ workspaceId: "fixture/game" });
const NO_RUN_SETUP: PlaytestingRunSetup = {
    kind: "unavailable",
    code: "fixture_unavailable",
    message: "Fixture: launch capabilities were not read."
};

const RECORD: PlaytestReproduction = {
    schema: "autodev-playtest-reproduction-v1",
    source: { batchId: "batch-source", episodeId: "episode-source" },
    symptom: { kind: "page-error", text: "the fog layer is missing" },
    conditions: "matched",
    outcome: "reproduced",
    replayedCalls: 4,
    admittedCalls: 4
};

function render(reproduction: PlaytestReproduction | null, overrides: Partial<PlaytestEpisode> = {}): string {
    const episode: PlaytestEpisode = visualEpisodeRecord({
        workspaceId: "fixture/game",
        batchId: "batch-reproduction",
        assignmentId: "a-0001",
        overrides: { reproduction, ...overrides }
    });
    return renderToStaticMarkup(
        React.createElement(PlaytestingReproduction, { episode, scope: SCOPE, workspaceId: "fixture/game", setup: NO_RUN_SETUP })
    );
}

test("a reproduction shows its outcome, the symptom it looked for and the episode it replayed", () => {
    const html = render(RECORD);
    assert.match(html, /data-reproduction-outcome="reproduced"/u);
    assert.match(html, /Reproduced: the same symptom appeared on the same snapshot/u);
    assert.match(html, /Uncaught page error: the fog layer is missing/u);
    assert.match(
        html,
        /Replayed 4 calls of <a [^>]*href="[^"]*episode-source[^"]*"[^>]*>episode episode-source<\/a>; Runtime admitted 4 of them again\./u
    );
});

test("a reproduction off the source's snapshot reads as not comparable, and a playtest shows no reproduction", () => {
    assert.match(
        render({ ...RECORD, conditions: "changed", outcome: "not-comparable" }),
        /Not comparable: the replay did not run on the source&#x27;s snapshot/u
    );
    assert.equal(render(null), "");
});

test("a reproduction that showed its symptom again offers the finding it supports, and no other outcome does", () => {
    assert.match(render(RECORD), /data-testid="create-finding-action"[^]*Create finding/u);
    assert.doesNotMatch(render({ ...RECORD, outcome: "not-reproduced" }), /create-finding-action/u);
    assert.doesNotMatch(render({ ...RECORD, conditions: "changed", outcome: "not-comparable" }), /create-finding-action/u);
});

test("an episode with a recorded symptom offers to reproduce it, and says why when nothing can launch", () => {
    const signals = {
        ...EMPTY_PLAYTEST_PAGE_SIGNALS,
        pageErrors: { count: 1, samples: [{ at: "2026-12-26T10:00:01.000Z", type: "pageerror", text: "the fog layer is missing" }] }
    };
    const html = render(null, { pageSignals: signals, launchSource: { kind: "commit" } });
    assert.match(html, /<h2 id="playtest-reproduce-heading"[^>]*>Reproduce<\/h2>/u);
    assert.match(html, /A reproduction cannot start: Fixture: launch capabilities were not read\./u);
    // A running URL attests no build, so it is never offered.
    assert.equal(render(null, { pageSignals: signals, launchSource: { kind: "url", origin: "http://127.0.0.1:5173" } }), "");
});
