/**
The Runtime notices a game that is not advancing.

A run that spends its whole budget on a game that shows the player nothing
new is indistinguishable from a run that was making progress right up to
the end. The Runtime measures the difference: it compares what the player
sees now with what they saw before, and when the game has not advanced for
as long as the stuck policy allows, it ends the episode and says so.

The thresholds are Core's one versioned policy, recorded on the episode. The
measurement is the Runtime's, and the decision backend is told what it says, so a backend that can choose
differently is told that it should.
*/
import assert from "node:assert/strict";
import test from "node:test";

import { PLAYTESTS_VISUAL_STUCK_POLICY } from "@simulatorlife/autodev-core";

import { ACT_DECISION, runVisualEpisode, visibleStateOf } from "./support/playtesting-visual-episode.ts";

const { maxUnchangedDecisions } = PLAYTESTS_VISUAL_STUCK_POLICY;

test("an episode ends and says so when the game stops advancing", async () => {
    /**
    The stop reason and the progress reading a recorded trace step carries.
    */
    type TraceOutcome = {
        readonly stopReason: string;
        readonly progress: { readonly unchangedSteps: number };
    };

    const run = await runVisualEpisode({
        // The game shows the player exactly the same screen every time.
        script: [null, null, null, null],
        phases: ["Simulation Active"],
        decisions: [ACT_DECISION],
        limits: { inputsPerEpisode: maxUnchangedDecisions + 20 }
    });

    // The episode stopped on the guard, not on the step cap and not on the
    // usage budget, and it says which guard it was.
    assert.equal(run.episode.status, "budget-truncated");
    assert.deepEqual(run.episode.termination, { reason: "no-progress", step: maxUnchangedDecisions });
    assert.deepEqual(run.episode.missingReasons, ["budget-truncated"]);

    // The bound is the policy's threshold, not the step cap, and the episode
    // records which policy it ran under.
    assert.deepEqual(run.episode.stuckPolicy, PLAYTESTS_VISUAL_STUCK_POLICY);
    assert.equal(run.decisionRequests.length, maxUnchangedDecisions);
    assert.equal(run.driver.attempts.length, maxUnchangedDecisions);

    // The step that showed the game where it was is in the trace, so the
    // operator's link to the stop step finds a step to look at.
    const stopStep = run.traceSteps.at(-1);
    assert.equal(stopStep?.step, maxUnchangedDecisions);
    const outcome = stopStep?.authoritativeOutcome as TraceOutcome | undefined;
    assert.equal(outcome?.stopReason, "no-progress");
    assert.equal(outcome?.progress.unchangedSteps, maxUnchangedDecisions);

    // The episode's own record counts the step it stopped on, and the frame the
    // player was looking at then is in the evidence.
    assert.equal(run.episode.stepCount, maxUnchangedDecisions + 1);
    assert.equal(run.episode.frames.length, maxUnchangedDecisions + 1);
});

test("the decision backend is told that the game is not advancing", async () => {
    const run = await runVisualEpisode({
        script: [null, null, null, null],
        phases: ["Simulation Active"],
        decisions: [ACT_DECISION],
        limits: { inputsPerEpisode: 3 }
    });

    // The first decision sees a game that advanced: the episode has started.
    const first = visibleStateOf(run.decisionRequests[0]!);
    assert.equal(first.progress.advanced, true);
    assert.equal(first.progress.unchangedSteps, 0);
    assert.equal(first.progress.maxUnchangedDecisions, maxUnchangedDecisions);
    assert.equal(first.progress.maxUnchangedMs, PLAYTESTS_VISUAL_STUCK_POLICY.maxUnchangedMs);

    // The second one sees that nothing changed, and so does the third.
    const second = visibleStateOf(run.decisionRequests[1]!);
    assert.equal(second.progress.advanced, false);
    assert.equal(second.progress.unchangedSteps, 1);
    const third = visibleStateOf(run.decisionRequests[2]!);
    assert.equal(third.progress.advanced, false);
    assert.equal(third.progress.unchangedSteps, 2);
});

test("a page that is still loading does not spend the no-progress budget", async () => {
    const run = await runVisualEpisode({
        script: [null, null, null, null, null, null],
        // The screen never changes, but the page reports that it is still loading
        // from the second observation on.
        phases: ["Simulation Active"],
        loading: [false, true],
        decisions: [ACT_DECISION],
        limits: { inputsPerEpisode: maxUnchangedDecisions + 10 }
    });

    // The game had not advanced, and the episode still ran to the step cap: a
    // game that is still loading has not had the chance to advance, and the
    // budget is not spent on it.
    assert.equal(run.episode.termination.reason, "step-limit");
    assert.equal(run.decisionRequests.length, maxUnchangedDecisions + 10);

    // The backend is told the page is loading, so it does not read an unchanged
    // screen behind a load as a game that is refusing to respond.
    const second = visibleStateOf(run.decisionRequests[1]!);
    assert.equal(second.progress.loading, true);
    assert.equal(second.progress.advanced, false);
    assert.equal(second.progress.unchangedSteps, 0);
    const third = visibleStateOf(run.decisionRequests[2]!);
    assert.equal(third.progress.loading, true);
    assert.equal(third.progress.unchangedSteps, 0);
});

test("a game that advances is never called stuck", async () => {
    const run = await runVisualEpisode({
        script: [null, null, null, null],
        // The screen changes every observation, so the game is advancing.
        phases: ["Main Menu", "Race Briefing", "Simulation Active", "Results"],
        decisions: [ACT_DECISION],
        limits: { inputsPerEpisode: maxUnchangedDecisions + 10 }
    });

    // The episode ran to the step cap instead of being cut short: the guard
    // only fires when the game really is where it was.
    assert.equal(run.episode.termination.reason, "step-limit");
    assert.equal(run.decisionRequests.length, maxUnchangedDecisions + 10);
});
