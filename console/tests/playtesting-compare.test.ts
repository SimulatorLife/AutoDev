/**
The Compare view renders one comparison as Runtime decided it: conditions,
coverage, every measure with both builds' rates, its interval and verdict, the
decision and its reason, and any recorded disposition. It never totals the
measures into an overall verdict, and its address names the comparison shown.
*/
import assert from "node:assert/strict";
import test from "node:test";

import { type PlaytestComparison, PLAYTESTS_COMPARISON_SCHEMA } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { parsePlaytestingScope, playtestingComparisonHref, playtestingViewHref } from "../src/features/playtesting/playtesting-url.ts";
import { PlaytestingView } from "../src/features/playtesting/PlaytestingView.ts";

const WORKSPACE = "fixture/comet-drift";
const WORKSPACES = [{ id: WORKSPACE, baseBranch: "main", enabled: true, agentRoles: null }];

function comparison(overrides: Partial<PlaytestComparison> = {}): PlaytestComparison {
    const rates = (raw: number) => ({ raw, fixedWeight: raw, observedEpisodes: 4, unknownCells: 0 });
    return {
        schema: PLAYTESTS_COMPARISON_SCHEMA,
        comparisonId: "comparison-experiment-1",
        revision: 2,
        workspaceId: WORKSPACE,
        experimentId: "experiment-1",
        benchmark: { benchmarkId: "smoke", version: 1, contentHash: "c".repeat(64) },
        reference: { build: "a".repeat(40), batchIds: ["batch-ref"], episodeIds: [] },
        candidate: { build: "b".repeat(40), batchIds: ["batch-cand"], episodeIds: [] },
        mode: "matched-conditions",
        reasons: [],
        coverage: { pairs: 4, expectedPairs: 4, adequate: true },
        measures: [
            {
                measureId: "stability.page-error",
                role: "primary",
                direction: "lower-is-better",
                margin: 0.1,
                reference: rates(1),
                candidate: rates(0.25),
                pairs: 4,
                expectedPairs: 4,
                interval: {
                    lower: 0.25,
                    upper: 1,
                    method: "scipy-bootstrap-percentile",
                    libraryVersion: "1",
                    confidenceLevel: 0.95,
                    resamples: 1000,
                    seed: "42"
                },
                verdict: "improved"
            },
            {
                measureId: "stability.console-error",
                role: "guardrail",
                direction: "lower-is-better",
                margin: 0.2,
                reference: rates(0),
                candidate: rates(0),
                pairs: 4,
                expectedPairs: 4,
                interval: null,
                verdict: "uncertain"
            }
        ],
        decision: "hold-inconclusive",
        decisionReason: "Guardrails not shown to pass: stability.console-error.",
        computedAt: "2026-12-27T04:00:00.000Z",
        computedBy: "operator-1",
        disposition: { disposition: "hold", reason: "Owner review.", decidedAt: "2026-12-27T05:00:00.000Z", decidedBy: "operator-1" },
        ...overrides
    };
}

function render(
    query: Record<string, string>,
    rows: readonly PlaytestComparison[],
    selected: PlaytestComparison | null,
    selectedReadFailure: string | null = null
): string {
    return renderToStaticMarkup(
        React.createElement(PlaytestingView, {
            scope: parsePlaytestingScope({ view: "compare", workspaceId: WORKSPACE, ...query }),
            workspaces: WORKSPACES,
            list: { resource: "comparisons", rows, total: rows.length, nextCursor: null, selected, selectedReadFailure }
        })
    );
}

test("Compare renders one comparison's conditions, measures, decision and disposition, with no overall verdict", () => {
    const shown = comparison();
    const other = comparison({ comparisonId: "comparison-experiment-2", experimentId: "experiment-2", decision: "hold-regression" });
    const html = render({}, [shown, other], shown);
    assert.match(html, /data-playtesting-compare="comparison-experiment-1"/u);
    assert.match(html, />Compare</u, "Compare is a primary Playtesting tab");
    assert.match(html, /data-comparison-mode="matched-conditions"/u);
    assert.match(html, /Matched conditions/u);
    assert.match(html, /4 of 4 pairs/u);
    assert.match(html, /data-comparison-measure="stability.page-error"/u);
    assert.match(html, /100\.0% raw · 100\.0% fixed-weight · 4 episodes/u);
    assert.match(html, /\[0\.250, 1\.000\] at 95%/u);
    assert.match(html, /Improved/u);
    assert.match(html, /Uncertain/u);
    assert.match(html, /data-comparison-decision="hold-inconclusive"/u);
    assert.match(html, /Guardrails not shown to pass: stability\.console-error\./u);
    assert.match(html, /data-comparison-disposition="hold"/u);
    assert.match(html, /AutoDev deploys nothing/u);
    assert.doesNotMatch(html, /overall|fun score/iu);
    assert.match(html, /href="\/playtesting\?view=compare&amp;workspaceId=fixture%2Fcomet-drift&amp;comparisonId=comparison-experiment-2"/u);
});

test("a not-comparable comparison lists every reason and reports no interval", () => {
    const shown = comparison({
        mode: "not-comparable",
        reasons: ["Both arms ran the same build.", "The candidate batch batch-cand predates the experiment; its episodes are spent."],
        decision: "hold-not-comparable",
        decisionReason: "The builds did not run under the benchmark's conditions.",
        disposition: null,
        measures: comparison().measures.map((measure) => ({ ...measure, interval: null, verdict: "not-comparable" as const }))
    });
    const html = render({}, [shown], shown);
    assert.match(html, /data-comparison-reasons="2"/u);
    assert.match(html, /predates the experiment; its episodes are spent\./u);
    assert.match(html, /data-comparison-disposition="none"/u);
    assert.doesNotMatch(html, /\[0\.250/u);
});

test("the Compare address names the comparison shown and drops it outside Compare", () => {
    const scope = parsePlaytestingScope({ view: "compare", workspaceId: WORKSPACE, comparisonId: "comparison-experiment-1" });
    assert.equal(scope.selectedComparisonId, "comparison-experiment-1");
    assert.equal(scope.invalidQuery, false);
    assert.equal(
        playtestingComparisonHref(scope, "comparison-experiment-2"),
        "/playtesting?view=compare&workspaceId=fixture%2Fcomet-drift&comparisonId=comparison-experiment-2"
    );
    assert.equal(playtestingViewHref(scope, "findings"), "/playtesting?view=findings&workspaceId=fixture%2Fcomet-drift");
    assert.equal(parsePlaytestingScope({ view: "compare", comparisonId: "not a comparison" }).invalidQuery, true);
    const missing = render({ comparisonId: "comparison-experiment-9" }, [comparison()], null);
    assert.match(missing, /The comparison comparison-experiment-9 does not exist in this workspace\./u);
    const unreadable = render({ comparisonId: "comparison-experiment-9" }, [comparison()], null, "The Playtesting data source is unavailable.");
    assert.match(unreadable, /The comparison comparison-experiment-9 could not be read: The Playtesting data source is unavailable\./u);
    assert.match(unreadable, /comparisonId=comparison-experiment-1/u, "a failed read of the named comparison leaves the list intact");
    const offPage = comparison({ comparisonId: "comparison-experiment-9", experimentId: "experiment-9" });
    assert.match(
        render({ comparisonId: offPage.comparisonId }, [comparison()], offPage),
        /data-playtesting-compare="comparison-experiment-9"/u,
        "the named comparison is shown when it is not on the loaded page"
    );
    assert.match(render({}, [], null), /No build comparison has run in this workspace/u);
});
