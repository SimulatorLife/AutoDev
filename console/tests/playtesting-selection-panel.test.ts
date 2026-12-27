import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
    PLAYTESTS_MAX_ANALYSIS_SESSIONS
} from "@simulatorlife/autodev-core";
import {
    isControlApiPlaytestingAnalysesResponse,
    isControlApiPlaytestingAnalysisDispatchResponse
} from "@simulatorlife/autodev-core/control-api/playtesting-guards";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { parsePlaytestingScope } from "../src/features/playtesting/playtesting-url.ts";
import { PlaytestingAnalysisResults } from "../src/features/playtesting/PlaytestingAnalysisResults.ts";
import { dispatchAnalystReview, PlaytestingSelectionPanel } from "../src/features/playtesting/PlaytestingSelectionPanel.ts";

const scope = parsePlaytestingScope({
    view: "sessions",
    workspaceId: "fixture/game"
});

const run = {
    analysisId: "analysis-1",
    workspaceId: "fixture/game",
    analysisKind: "discovery" as const,
    status: "completed" as const,
    createdAt: "2026-10-14T12:00:00.000Z",
    finishedAt: "2026-10-14T12:00:05.000Z",
    requestedEpisodeIds: ["episode-1", "episode-2"],
    packets: [
        {
            episodeId: "episode-1",
            batchId: "batch-1",
            packetId: "packet-1"
        }
    ],
    receipts: [
        {
            episodeId: "episode-2",
            batchId: null,
            reason: "unknown-session",
            detail: "The session does not exist in the authorized workspace."
        }
    ],
    budget: [],
    reviews: [
        {
            episodeId: "episode-1",
            reviewId: "review-1",
            status: "hypothesis" as const
        }
    ],
    error: null
};

test("the Console action starts the bounded read-only analyst role", () => {
    const markup = renderToStaticMarkup(
        React.createElement(PlaytestingSelectionPanel, {
            scope,
            selectedEpisodeIds: ["episode-1"],
            rejectedSelection: false,
            onSelectionChange: () => {}
        })
    );

    assert.match(markup, /aria-label="Analyst review"/u);
    assert.match(markup, /Analyze the selected session/u);
    assert.match(markup, /Optional read-only review/u);
    assert.match(markup, /This does not run gameplay/u);
    assert.match(markup, /Start analyst review/u);
});

test("an oversized shareable selection is explicitly rejected without truncation", () => {
    const oversizedSelection = Array.from({ length: PLAYTESTS_MAX_ANALYSIS_SESSIONS + 1 }, (_, index) => `episode-${String(index + 1)}`).join(",");
    const rejectedScope = parsePlaytestingScope({
        view: "sessions",
        workspaceId: "fixture/game",
        sessions: oversizedSelection
    });
    const markup = renderToStaticMarkup(
        React.createElement(PlaytestingSelectionPanel, {
            scope: rejectedScope,
            selectedEpisodeIds: rejectedScope.selectedEpisodeIds,
            rejectedSelection: rejectedScope.invalidSelection,
            onSelectionChange: () => {}
        })
    );

    assert.equal(rejectedScope.selectedEpisodeIds.length, 0);
    assert.match(markup, /shared session selection was rejected/u);
    assert.match(markup, /nothing was started/u);
    assert.match(markup, /data-selected="0"/u);
    assert.match(markup, /disabled=""/u);
});

test("dispatch with no prepared packet renders the Runtime receipt and session link", () => {
    const markup = renderToStaticMarkup(
        React.createElement(PlaytestingAnalysisResults, {
            scope,
            result: {
                schema: "autodev-control-playtesting-analysis-v1",
                operation: "dispatch",
                workspaceId: "fixture/game",
                requested: 1,
                packets: [],
                receipts: [
                    {
                        episodeId: "episode-unverified",
                        batchId: "batch-unverified",
                        reason: "packet-unavailable",
                        detail: "Player-visible analyst review is withheld because the game's observation/UI equivalence is unverified for this episode's trace; the step is recorded without being projected into player-visible evidence."
                    }
                ],
                budget: [],
                analysis: null
            },
            runs: [],
            stale: false
        })
    );

    assert.match(markup, /No analyst process was started/u);
    assert.match(markup, /playtesting-analysis-dispatch-receipt/u);
    assert.match(markup, /packet-unavailable/u);
    assert.match(markup, /observation\/UI equivalence is unverified/u);
    assert.match(markup, /Open session episode-unverified/u);
});

test("persisted analyst review and unavailable receipts link to their full session details", () => {
    const markup = renderToStaticMarkup(
        React.createElement(PlaytestingAnalysisResults, {
            scope,
            result: null,
            runs: [run],
            stale: false
        })
    );

    assert.match(markup, /Analyst process completed; 1 of 2 selected sessions have a persisted review./u);
    assert.match(markup, /playtesting-analysis-review-link/u);
    assert.match(markup, /Open hypothesis review for episode-1/u);
    assert.match(markup, /href="\/playtesting\/sessions\/episode-1\?view=sessions&amp;workspaceId=fixture%2Fgame"/u);
    assert.match(markup, /Open session episode-2/u);
    assert.match(markup, /href="\/playtesting\/sessions\/episode-2\?view=sessions&amp;workspaceId=fixture%2Fgame"/u);
    assert.match(markup, /does not exist in the authorized workspace/u);
});

test("status failures are rendered as stale rather than current", () => {
    const markup = renderToStaticMarkup(
        React.createElement(PlaytestingAnalysisResults, {
            scope,
            result: null,
            runs: [run],
            stale: true
        })
    );

    assert.match(markup, /data-analysis-status="stale"/u);
    assert.match(markup, /Last known status/u);
});

test("the Core contract guards accept valid analyst dispatch and list responses and refuse mismatches", () => {
    const dispatch = {
        schema: CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
        operation: "dispatch",
        workspaceId: "fixture/game",
        requested: 2,
        packets: run.packets,
        receipts: run.receipts,
        budget: run.budget,
        analysis: run
    };
    assert.equal(isControlApiPlaytestingAnalysisDispatchResponse(dispatch), true);
    assert.equal(isControlApiPlaytestingAnalysisDispatchResponse({ ...dispatch, analysis: null }), false);

    const analyses = {
        schema: CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
        workspaceId: "fixture/game",
        runs: [run]
    };
    assert.equal(isControlApiPlaytestingAnalysesResponse(analyses), true);
    assert.equal(isControlApiPlaytestingAnalysesResponse({ ...analyses, runs: [{ ...run, analysisKind: "scored" }] }), false);
    assert.equal(isControlApiPlaytestingAnalysesResponse({ ...analyses, runs: [{ ...run, workspaceId: "other/game" }] }), false);
});

test("the Console refuses an analyst dispatch for another workspace or another selection", async (t) => {
    const dispatch = {
        schema: CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
        operation: "dispatch",
        workspaceId: "fixture/game",
        requested: 2,
        packets: run.packets,
        receipts: run.receipts,
        budget: run.budget,
        analysis: run
    };
    t.mock.method(globalThis, "fetch", (async () => Response.json({ kind: "ok", data: dispatch }, { status: 200 })) as typeof globalThis.fetch);

    assert.equal((await dispatchAnalystReview("fixture/game", ["episode-1", "episode-2"])).ok, true);
    assert.equal((await dispatchAnalystReview("other/game", ["episode-1", "episode-2"])).ok, false);
    assert.equal((await dispatchAnalystReview("fixture/game", ["episode-1"])).ok, false);
});
