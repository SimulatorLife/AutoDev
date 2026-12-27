import assert from "node:assert/strict";
import test from "node:test";

import {
    EMPTY_PLAYTEST_PAGE_SIGNALS,
    isPlaytestSymptomObserved,
    type PlaytestEpisode,
    playtestEpisodeSymptoms,
    playtestReproductionOutcome,
    playtestReproductionSchema,
    withPlaytestPageSignalEntry
} from "../src/playtesting/index.ts";
import { readyLaunchReceipt } from "./support/playtesting-launch-receipt.ts";

const AT = "2026-12-26T10:00:00.000Z";

function episode(overrides: Partial<PlaytestEpisode> = {}): PlaytestEpisode {
    return {
        batchId: "batch-1",
        episodeId: "episode-1",
        launchSource: { kind: "commit" },
        launchReceipt: readyLaunchReceipt,
        pageSignals: EMPTY_PLAYTEST_PAGE_SIGNALS,
        ...overrides
    } as PlaytestEpisode;
}

const crashed = {
    ...EMPTY_PLAYTEST_PAGE_SIGNALS,
    pageErrors: withPlaytestPageSignalEntry(EMPTY_PLAYTEST_PAGE_SIGNALS.pageErrors, { at: AT, type: "TypeError", text: "lantern is undefined" })
};
const SYMPTOM = { kind: "page-error", text: "lantern is undefined" } as const;

test("an episode's symptoms are what its Runtime record shows, each once", () => {
    const failedLaunch = { ...readyLaunchReceipt, result: "launch-failed" as const };
    const doubled = {
        ...crashed,
        pageErrors: withPlaytestPageSignalEntry(crashed.pageErrors, { at: AT, type: "TypeError", text: "lantern is undefined" })
    };
    assert.deepEqual(playtestEpisodeSymptoms(episode({ launchReceipt: failedLaunch, pageSignals: doubled })), [
        { kind: "launch-failure", result: "launch-failed" },
        SYMPTOM
    ]);
    assert.deepEqual(playtestEpisodeSymptoms(episode({ pageSignals: null })), []);
    assert.ok(isPlaytestSymptomObserved(SYMPTOM, episode({ pageSignals: crashed })));
    assert.ok(!isPlaytestSymptomObserved({ kind: "console-error", text: "lantern is undefined" }, episode({ pageSignals: crashed })));
});

test("a reproduction is reproducible only on the source's snapshot and only when the same symptom appears", () => {
    const source = episode({ pageSignals: crashed });
    const replay = (overrides: Partial<PlaytestEpisode>) =>
        playtestReproductionOutcome({ source, reproduction: episode(overrides), symptom: SYMPTOM, replayedCalls: 4, admittedCalls: 4 });
    assert.deepEqual(replay({ pageSignals: crashed }), {
        schema: "autodev-playtest-reproduction-v1",
        source: { batchId: "batch-1", episodeId: "episode-1" },
        symptom: SYMPTOM,
        conditions: "matched",
        outcome: "reproduced",
        replayedCalls: 4,
        admittedCalls: 4
    });
    assert.equal(replay({}).outcome, "not-reproduced");
    // Another snapshot, another source kind or a running URL is not the same game.
    const moved = { ...readyLaunchReceipt, snapshot: { ...readyLaunchReceipt.snapshot, contentDigest: "c".repeat(64) } };
    for (const changed of [
        { launchReceipt: moved },
        { launchSource: { kind: "working-tree" } },
        { launchReceipt: null }
    ] as Partial<PlaytestEpisode>[]) {
        const record = replay({ ...changed, pageSignals: crashed });
        assert.deepEqual([record.conditions, record.outcome], ["changed", "not-comparable"]);
    }
    const url = episode({ launchSource: { kind: "url", origin: "http://127.0.0.1:5173" }, launchReceipt: null, pageSignals: crashed });
    assert.equal(
        playtestReproductionOutcome({ source: url, reproduction: url, symptom: SYMPTOM, replayedCalls: 1, admittedCalls: 1 }).outcome,
        "not-comparable"
    );
});

test("the reproduction record refuses a comparable outcome under changed conditions", () => {
    const record = playtestReproductionOutcome({
        source: episode({ pageSignals: crashed }),
        reproduction: episode({ pageSignals: crashed }),
        symptom: SYMPTOM,
        replayedCalls: 2,
        admittedCalls: 1
    });
    assert.equal(playtestReproductionSchema.safeParse(record).success, true);
    assert.equal(playtestReproductionSchema.safeParse({ ...record, conditions: "changed" }).success, false);
    assert.equal(playtestReproductionSchema.safeParse({ ...record, admittedCalls: 3 }).success, false);
});
