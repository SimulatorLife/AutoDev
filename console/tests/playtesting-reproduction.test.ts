import assert from "node:assert/strict";
import test from "node:test";

import type { PlaytestEpisode, PlaytestReproduction } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { visualEpisodeRecord } from "../../runtime/tests/support/playtesting-visual-records.ts";
import { parsePlaytestingScope } from "../src/features/playtesting/playtesting-url.ts";
import { PlaytestingReproduction } from "../src/features/playtesting/PlaytestingReproduction.ts";

const SCOPE = parsePlaytestingScope({ workspaceId: "fixture/game" });

const RECORD: PlaytestReproduction = {
    schema: "autodev-playtest-reproduction-v1",
    source: { batchId: "batch-source", episodeId: "episode-source" },
    symptom: { kind: "page-error", text: "the fog layer is missing" },
    conditions: "matched",
    outcome: "reproduced",
    replayedCalls: 4,
    admittedCalls: 4
};

function render(reproduction: PlaytestReproduction | null): string {
    const episode: PlaytestEpisode = visualEpisodeRecord({
        workspaceId: "fixture/game",
        batchId: "batch-reproduction",
        assignmentId: "a-0001",
        overrides: { reproduction }
    });
    return renderToStaticMarkup(React.createElement(PlaytestingReproduction, { episode, scope: SCOPE }));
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
