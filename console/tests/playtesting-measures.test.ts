import assert from "node:assert/strict";
import test from "node:test";

import { EMPTY_PLAYTEST_PAGE_SIGNALS, type PlaytestEpisode } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { readyLaunchReceipt } from "../../core/tests/support/playtesting-launch-receipt.ts";
import { visualEpisodeRecord } from "../../runtime/tests/support/playtesting-visual-records.ts";
import { PlaytestingMeasures } from "../src/features/playtesting/PlaytestingMeasures.ts";

function episode(overrides: Partial<PlaytestEpisode>): PlaytestEpisode {
    return visualEpisodeRecord({ workspaceId: "fixture/game", batchId: "batch-measures", assignmentId: "a-0001", overrides });
}

test("measures show each count over its denominator, name what was not recorded, and quote the page's own errors", () => {
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingMeasures, {
            episodes: [
                episode({
                    launchSource: { kind: "commit" },
                    status: "completed",
                    launchReceipt: readyLaunchReceipt,
                    pageSignals: {
                        ...EMPTY_PLAYTEST_PAGE_SIGNALS,
                        consoleErrors: { count: 3, samples: [{ at: "2026-12-26T10:00:01.000Z", type: "error", text: "sprite sheet missing" }] },
                        failedRequests: {
                            count: 1,
                            samples: [
                                {
                                    at: "2026-12-26T10:00:02.000Z",
                                    method: "GET",
                                    url: "http://127.0.0.1:5173/sprite.png",
                                    resourceType: "image",
                                    status: 404
                                }
                            ]
                        },
                        observedMs: 3_600_000
                    },
                    toolCounts: {
                        inputs: { attempted: 4, admitted: 3, refused: 1, unacknowledged: 0, unchanged: 1, changeUnknown: 0 },
                        refusals: [{ refusal: "ref-not-current", count: 1 }]
                    }
                })
            ]
        })
    );
    assert.match(html, /data-testid="observational-measures"/u);
    assert.match(html, /<tr data-measure="launch\.ready" data-measure-status="observed">.*?1 episodes over 1 episodes/u);
    assert.match(html, /<tr data-measure="interaction\.admitted"[^>]*>.*?3 inputs over 4 inputs/u);
    assert.match(html, /<tr data-measure="stability\.events-per-hour"[^>]*>.*?4 events over 1\.00 episode-hours/u);
    // Unobserved, never zero: what no source records is named with its reason.
    assert.match(
        html,
        /<tr data-measure="cost\.model" data-measure-status="unobserved">.*?Not observed: Routing telemetry is not joined to episodes\./u
    );
    assert.match(html, /sprite sheet missing/u);
    assert.match(html, /GET http:\/\/127\.0\.0\.1:5173\/sprite\.png 404/u);
});

test("an episode that ran without recording its signals is counted as missing, not as a clean page", () => {
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingMeasures, {
            episodes: [episode({ status: "completed", pageSignals: null, toolCounts: null })]
        })
    );
    assert.match(html, /<tr data-measure="stability\.console-error" data-measure-status="unobserved">.*?1 episodes not recorded/u);
    assert.doesNotMatch(html, /data-page-signals/u);
});
