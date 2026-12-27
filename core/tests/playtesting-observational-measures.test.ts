import assert from "node:assert/strict";
import test from "node:test";

import {
    computePlaytestObservationalMeasures,
    EMPTY_PLAYTEST_PAGE_SIGNALS,
    mergePlaytestPageSignals,
    PLAYTEST_PAGE_SIGNAL_SAMPLE_LIMIT,
    PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
    type PlaytestEpisode,
    playtestEpisodeSchema,
    type PlaytestEpisodeToolCounts,
    type PlaytestObservationalMeasure,
    type PlaytestPageSignals,
    withPlaytestPageSignalEntry
} from "../src/playtesting/index.ts";
import { readyLaunchReceipt } from "./support/playtesting-launch-receipt.ts";

const AT = "2026-12-26T10:00:00.000Z";

const NO_INPUTS: PlaytestEpisodeToolCounts = {
    inputs: { attempted: 0, admitted: 0, refused: 0, unacknowledged: 0, unchanged: 0, changeUnknown: 0 },
    refusals: []
};

/**
The facts the measures read; the rest of an episode does not enter them.
*/
function episode(episodeId: string, overrides: Partial<PlaytestEpisode> = {}): PlaytestEpisode {
    return {
        episodeId,
        revision: 1,
        status: "completed",
        termination: { reason: "unknown", step: null },
        launchSource: { kind: "commit" },
        launchReceipt: readyLaunchReceipt,
        pageSignals: { ...EMPTY_PLAYTEST_PAGE_SIGNALS, observedMs: 1_800_000 },
        toolCounts: NO_INPUTS,
        playerDebrief: { schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA, status: "absent", reason: "legacy-no-report" },
        startedAt: AT,
        completedAt: "2026-12-26T10:00:30.000Z",
        nativeDurationMs: null,
        ...overrides
    } as PlaytestEpisode;
}

function byId(measures: readonly PlaytestObservationalMeasure[], measureId: string): PlaytestObservationalMeasure {
    const found = measures.find((entry) => entry.measureId === measureId);
    assert.ok(found, `missing measure ${measureId}`);
    return found;
}

function withConsoleError(signals: PlaytestPageSignals): PlaytestPageSignals {
    return { ...signals, consoleErrors: withPlaytestPageSignalEntry(signals.consoleErrors, { at: AT, type: "error", text: "boom" }) };
}

test("each measure has its numerator, denominator, units and missing episodes, counting an episode once at its latest revision", () => {
    const { measures, episodes } = computePlaytestObservationalMeasures([
        episode("a", { revision: 1, status: "started", completedAt: null }),
        episode("a", { revision: 2, pageSignals: withConsoleError({ ...EMPTY_PLAYTEST_PAGE_SIGNALS, observedMs: 1_800_000 }) }),
        episode("b"),
        // Ran without recording page signals or tool counts: missing, never stable.
        episode("c", { pageSignals: null, toolCounts: null })
    ]);
    assert.equal(episodes, 3);
    assert.deepEqual(byId(measures, "stability.console-error"), {
        measureId: "stability.console-error",
        family: "stability",
        label: "Episodes with a console error",
        numeratorUnit: "episodes",
        denominatorUnit: "episodes",
        numerator: 1,
        denominator: 2,
        missingEpisodes: 1,
        status: "observed",
        unobservedReason: null
    });
    // One event over one episode-hour of play.
    const perHour = byId(measures, "stability.events-per-hour");
    assert.equal(perHour.numerator, 1);
    assert.equal(perHour.denominator, 1);
    assert.equal(perHour.denominatorUnit, "episode-hours");
    assert.equal(byId(measures, "launch.ready").numerator, 3);
    assert.equal(byId(measures, "launch.kind.script").numerator, 3);
});

test("a measure whose opportunity never occurred is unobserved, never zero", () => {
    const { measures } = computePlaytestObservationalMeasures([
        episode("url", { launchSource: { kind: "url", origin: "http://127.0.0.1:5173" }, launchReceipt: null })
    ]);
    const ready = byId(measures, "launch.ready");
    assert.equal(ready.status, "unobserved");
    assert.equal(ready.numerator, null);
    assert.equal(ready.denominator, null);
    // No input was attempted, so no input rate exists.
    assert.equal(byId(measures, "interaction.admitted").status, "unobserved");
    // What no deterministic source records yet is named, not computed.
    assert.equal(byId(measures, "expectation.accuracy").status, "unobserved");
    assert.equal(byId(measures, "cost.model").status, "unobserved");
    assert.deepEqual(computePlaytestObservationalMeasures([]).episodes, 0);
});

test("inputs are exposures inside episodes, and an input whose change is unknown leaves the denominator", () => {
    const { measures } = computePlaytestObservationalMeasures([
        episode("a", {
            toolCounts: {
                inputs: { attempted: 10, admitted: 6, refused: 3, unacknowledged: 1, unchanged: 2, changeUnknown: 2 },
                refusals: [{ refusal: "auth-or-setup-required", count: 1 }]
            }
        }),
        episode("b")
    ]);
    assert.deepEqual(
        ["interaction.admitted", "interaction.refused", "interaction.unacknowledged", "interaction.no-observable-change"].map((id) => {
            const { numerator, denominator, numeratorUnit, denominatorUnit } = byId(measures, id);
            return { id, numerator, denominator, numeratorUnit, denominatorUnit };
        }),
        [
            { id: "interaction.admitted", numerator: 6, denominator: 10, numeratorUnit: "inputs", denominatorUnit: "inputs" },
            { id: "interaction.refused", numerator: 3, denominator: 10, numeratorUnit: "inputs", denominatorUnit: "inputs" },
            { id: "interaction.unacknowledged", numerator: 1, denominator: 10, numeratorUnit: "inputs", denominatorUnit: "inputs" },
            { id: "interaction.no-observable-change", numerator: 2, denominator: 4, numeratorUnit: "inputs", denominatorUnit: "inputs" }
        ]
    );
    assert.deepEqual([byId(measures, "progress.blocked-by-setup").numerator, byId(measures, "progress.blocked-by-setup").denominator], [1, 2]);
});

test("progress reads terminations and the player's own focus report, and reports the episodes without one as missing", () => {
    const complete = (outcome: "achieved" | "blocked") =>
        ({
            schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
            status: "complete",
            summary: "Played.",
            focusInterpretation: { outcome }
        }) as unknown as PlaytestEpisode["playerDebrief"];
    const { measures } = computePlaytestObservationalMeasures([
        episode("a", { termination: { reason: "no-progress", step: null }, playerDebrief: complete("blocked") }),
        episode("b", { termination: { reason: "usage-budget", step: null }, playerDebrief: complete("achieved") }),
        episode("c")
    ]);
    assert.deepEqual([byId(measures, "progress.stuck").numerator, byId(measures, "progress.stuck").denominator], [1, 3]);
    assert.deepEqual([byId(measures, "progress.out-of-budget").numerator, byId(measures, "progress.out-of-budget").denominator], [1, 3]);
    const achieved = byId(measures, "progress.focus.achieved");
    assert.deepEqual([achieved.numerator, achieved.denominator, achieved.missingEpisodes], [1, 2, 1]);
});

test("page signals keep every count and only the first entries word for word, across browser openings", () => {
    let signals = EMPTY_PLAYTEST_PAGE_SIGNALS;
    for (let index = 0; index < PLAYTEST_PAGE_SIGNAL_SAMPLE_LIMIT + 3; index += 1) signals = withConsoleError(signals);
    assert.equal(signals.consoleErrors.count, PLAYTEST_PAGE_SIGNAL_SAMPLE_LIMIT + 3);
    assert.equal(signals.consoleErrors.samples.length, PLAYTEST_PAGE_SIGNAL_SAMPLE_LIMIT);
    const merged = mergePlaytestPageSignals({ ...signals, observedMs: 5 }, { ...withConsoleError(EMPTY_PLAYTEST_PAGE_SIGNALS), observedMs: 7 });
    assert.equal(merged.consoleErrors.count, PLAYTEST_PAGE_SIGNAL_SAMPLE_LIMIT + 4);
    assert.equal(merged.consoleErrors.samples.length, PLAYTEST_PAGE_SIGNAL_SAMPLE_LIMIT);
    assert.equal(merged.observedMs, 12);
    assert.equal(mergePlaytestPageSignals(null, signals), signals);
});

test("the episode contract refuses page signals that sample more than they count and tool counts that do not add up", () => {
    const shape = playtestEpisodeSchema as unknown as {
        safeParse(value: unknown): { success: boolean; error?: { issues: { path: PropertyKey[] }[] } };
    };
    const paths = (value: unknown) => (shape.safeParse(value).error?.issues ?? []).map((issue) => issue.path.join("."));
    const oversampled = {
        ...EMPTY_PLAYTEST_PAGE_SIGNALS,
        pageErrors: { count: 0, samples: [{ at: AT, type: "Error", text: "boom" }] }
    };
    assert.ok(paths({ pageSignals: oversampled }).includes("pageSignals.pageErrors"));
    const unbalanced = { ...NO_INPUTS, inputs: { ...NO_INPUTS.inputs, admitted: 1 } };
    assert.ok(paths({ toolCounts: unbalanced }).includes("toolCounts.inputs"));
    const duplicated = {
        ...NO_INPUTS,
        refusals: [
            { refusal: "rate-limited", count: 1 },
            { refusal: "rate-limited", count: 2 }
        ]
    };
    assert.ok(paths({ toolCounts: duplicated }).includes("toolCounts.refusals"));
    assert.ok(paths({ pageSignals: null, toolCounts: null }).every((path) => !path.startsWith("pageSignals") && !path.startsWith("toolCounts")));
});
