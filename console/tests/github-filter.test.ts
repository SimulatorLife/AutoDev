import assert from "node:assert/strict";
import test from "node:test";

import type { GithubWorkflowDefinition } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
    countRunOutcomes,
    countWorkflowStates,
    filterRuns,
    filterWorkflows,
    githubListHref,
    readGithubFilters
} from "../src/features/github/github-list-url.ts";
import { GithubView } from "../src/features/github/GithubView.ts";

/**
The recent-runs table can be narrowed by outcome.

Thirty observed runs in the live instance, over two and a half screenfuls,
and the page raises the question it cannot answer: the success-rate card
reads "N succeeded, N failed, N running" but counts them without showing
which, so finding the twelve failures among the thirteen cancellations
meant reading the status cell of every row.

The categories are the page's own -- the target state's counters over the
sampled runs -- and they are the same predicates the Status column renders
its badge from, so the count on the card and the rows on the page are the
same numbers.
*/

function run(
    id: number,
    conclusion: string | null,
    status = "completed"
): {
    id: number;
    name: string | null;
    workflowId: number;
    workflowPath: string;
    headBranch: string | null;
    headSha: string;
    event: string;
    status: string;
    conclusion: string | null;
    htmlUrl: string;
    createdAt: string;
    updatedAt: string;
    runAttempt: number;
} {
    return {
        id,
        name: `run ${id}`,
        workflowId: 1,
        workflowPath: ".github/workflows/ci.yml",
        headBranch: "main",
        headSha: "abcdef1234567890",
        event: "push",
        status,
        conclusion,
        htmlUrl: `https://example.com/runs/${id}`,
        createdAt: "2026-10-24T00:00:00Z",
        updatedAt: "2026-10-24T00:01:00Z",
        runAttempt: 1
    };
}

const RUNS = [run(1, "success"), run(2, "failure"), run(3, "cancelled"), run(4, null, "in_progress"), run(5, "skipped")];

function renderGithub(outcome?: string, runs: readonly (typeof RUNS)[number][] = RUNS): string {
    return renderToStaticMarkup(
        React.createElement(GithubView, {
            workflows: [],
            runtimeFactsAvailable: true,
            runtimeStatus: "available",
            repository: "SimulatorLife/AutoDev",
            stats: {
                totalRuns: 5,
                successfulRuns: 1,
                failedRuns: 1,
                inProgressRuns: 1,
                cancelledRuns: 1,
                successRate: 0.5
            },
            recentRuns: runs,
            ...(outcome !== undefined && { outcome: outcome as never })
        })
    );
}

test("outcome counts and filters keep timed-out, queued and waiting runs in their public buckets", () => {
    const sampled = [...RUNS, run(6, "timed_out"), run(7, null, "queued"), run(8, null, "waiting")];
    assert.deepEqual(countRunOutcomes(sampled), {
        all: 8,
        succeeded: 1,
        failed: 2,
        cancelled: 1,
        "in-progress": 3
    });
    assert.deepEqual(
        filterRuns(sampled, { outcome: "failed" }).map((entry) => entry.id),
        [2, 6]
    );
    assert.deepEqual(
        filterRuns(sampled, { outcome: "in-progress" }).map((entry) => entry.id),
        [4, 7, 8]
    );
});

test("an outcome keeps the runs of that outcome", () => {
    const failed = filterRuns(RUNS, { outcome: "failed" });
    assert.deepEqual(
        failed.map((entry) => entry.id),
        [2]
    );
    assert.equal(filterRuns(RUNS, { outcome: "succeeded" }).length, 1);
    assert.equal(filterRuns(RUNS, { outcome: "cancelled" }).length, 1);
    assert.equal(filterRuns(RUNS, { outcome: "in-progress" }).length, 1);
    assert.equal(filterRuns(RUNS, { outcome: "all" }).length, 5);
});

test("a run the page does not count stays visible only under All outcomes", () => {
    // A skipped conclusion is in the sample's total and in nobody's counter, so
    // it is not in any of the four categories -- and it is not silently dropped
    // by a filter that says "Failed" either.
    assert.equal(
        filterRuns(RUNS, { outcome: "failed" }).some((entry) => entry.id === 5),
        false
    );
    assert.equal(
        filterRuns(RUNS, { outcome: "all" }).some((entry) => entry.id === 5),
        true
    );
});

test("the page's address carries the outcome, and reads it back", () => {
    assert.equal(githubListHref({ outcome: "all" }), "/github");
    assert.equal(githubListHref({ outcome: "failed" }), "/github?outcome=failed");

    assert.deepEqual(readGithubFilters({ outcome: "failed" }), {
        outcome: "failed",
        state: "all"
    });
    assert.deepEqual(readGithubFilters({}), { outcome: "all", state: "all" });
    // An outcome the page does not have is answered with the whole list rather
    // than with an empty one.
    assert.deepEqual(readGithubFilters({ outcome: "nonsense" }), {
        outcome: "all",
        state: "all"
    });
    assert.deepEqual(readGithubFilters({ outcome: ["failed", "all"] }), {
        outcome: "failed",
        state: "all"
    });
});

test("the runs table narrows by links, and the page stays read-only", () => {
    const markup = renderGithub();

    // The facet is a row of links, because the GitHub page carries no form and
    // no button at all: dispatch, cancel, rerun and schedule controls are
    // unimplemented, and the Console must not expose them as browser-side
    // affordances. A link narrows without being one.
    assert.doesNotMatch(markup, /<form/u);
    assert.doesNotMatch(markup, /<button/u);
    assert.match(markup, /data-run-outcome="failed"/u);
    assert.match(markup, /data-run-outcome="cancelled"/u);

    // The vocabulary is the page's own: the counters the target state names.
    assert.match(markup, /All outcomes/u);
    assert.match(markup, /Succeeded/u);
    assert.match(markup, /Failed/u);
    assert.match(markup, /Cancelled/u);
    assert.match(markup, /In progress/u);
});

test("the outcome counts are over the whole sample, and the chips show them", () => {
    const counts = countRunOutcomes(RUNS);
    // The skipped run is in the sample's total and in no outcome's counter.
    assert.deepEqual(counts, {
        all: 5,
        succeeded: 1,
        failed: 1,
        cancelled: 1,
        "in-progress": 1
    });

    // Narrowing to one outcome does not shrink the other chips' counts.
    const markup = renderGithub("failed");
    const chip = (outcome: string): string | undefined =>
        new RegExp(String.raw`<a\b[^>]*data-run-outcome="${outcome}"[^>]*>([^<]*)</a>`, "u").exec(markup)?.[1];
    assert.equal(chip("all"), "All outcomes 5");
    assert.equal(chip("succeeded"), "Succeeded 1");
    assert.equal(chip("failed"), "Failed 1");
});

test("the selected chip says so, and not only by its colour", () => {
    const markup = renderGithub("failed");

    // The selection is otherwise distinguishable only by its background, which
    // is no way to read a selection aloud.
    assert.match(markup, /aria-current="true"/u);
    const selected = /<a\b(?=[^>]*data-run-outcome="failed")[^>]*>/u.exec(markup)?.[0];
    assert.ok(selected, "the failed chip is rendered");
    assert.match(selected, /aria-current="true"/u);
});

test("the success-rate card names every counter it covers", () => {
    const markup = renderGithub();

    // The card names the sample's size and then three of its four counters, so
    // the numbers did not add up to the total: thirteen of thirty runs were
    // cancelled and nothing on the page said so.
    assert.match(markup, /1 succeeded, 1 failed, 1 running, 1 cancelled/u);
});

test("a narrowed list says how much of the sample is in view", () => {
    const markup = renderGithub("failed");

    assert.match(markup, /Showing 1 of 5 runs/u);
    // And the narrowed sample is what the table holds.
    assert.match(markup, /#2 run 2/u);
    assert.doesNotMatch(markup, /#1 run 1/u);

    // The stat cards above are about the sample, not about the view of it: the
    // success rate and the run counts describe every run the Actions API
    // returned, and they must not shrink because the table was narrowed.
    assert.match(markup, /1 succeeded, 1 failed, 1 running/u);
});

test("an empty narrowed list says the outcome excluded everything", () => {
    // Two runs, neither of them cancelled.
    const markup = renderGithub("cancelled", [run(1, "success"), run(2, "failure")]);

    assert.match(markup, /Showing 0 of 2 runs/u);
    // Not "no runs were observed": two were.
    assert.match(markup, /No cancelled runs were observed in this sample\./u);
    assert.doesNotMatch(markup, /No recent workflow runs observed\./u);
});

/**
The workflow-definitions table can be narrowed by state.

Nineteen workflows in the live instance, and the page counts two things it
will not show: the "Active Workflows" card counts the enabled ones and the
"Scheduled Workflows" card counts the ones on a cron, and neither count can
be turned into a list. The state is a badge rather than prose, so finding
the two disabled workflows among nineteen meant reading a badge of every row.

The buckets are the ones the "GitHub Actions State" column renders, so the
filter and the column are the same thing -- and the two ways a workflow can
be disabled share a bucket, because "is it disabled?" is one question.
*/

function workflow(id: string, actionsState?: GithubWorkflowDefinition["actionsState"]): GithubWorkflowDefinition {
    return {
        id,
        name: id,
        path: `.github/workflows/${id}.yml`,
        events: ["push"],
        schedules: [],
        ...(actionsState !== undefined && { actionsState })
    };
}

const WORKFLOWS = [
    workflow("ci", "active"),
    workflow("release", "active"),
    workflow("nightly", "disabled_manually"),
    workflow("legacy", "disabled_inactivity"),
    workflow("gone", "deleted")
];

test("workflow filters preserve unavailable and unobserved states", () => {
    const workflows = [...WORKFLOWS, workflow("none", "unavailable"), workflow("odd", "unknown")];
    assert.deepEqual(
        filterWorkflows(workflows, { outcome: "all", state: "unavailable" }, true).map((entry) => entry.id),
        ["none"]
    );
    assert.deepEqual(
        filterWorkflows(workflows, { outcome: "all", state: "not-observed" }, true).map((entry) => entry.id),
        ["odd"]
    );
    assert.deepEqual(
        filterWorkflows(workflows, { outcome: "all", state: "unavailable" }, false).map((entry) => entry.id),
        workflows.map((entry) => entry.id)
    );
    const unavailableCounts = countWorkflowStates(workflows, false);
    assert.equal(unavailableCounts.unavailable, workflows.length);
    assert.equal(unavailableCounts["not-observed"], 0);
});

test("a state keeps the workflows in that state", () => {
    assert.deepEqual(
        filterWorkflows(WORKFLOWS, { outcome: "all", state: "active" }, true).map((entry) => entry.id),
        ["ci", "release"]
    );
    assert.deepEqual(
        filterWorkflows(WORKFLOWS, { outcome: "all", state: "disabled" }, true).map((entry) => entry.id),
        ["nightly", "legacy"]
    );
    assert.equal(filterWorkflows(WORKFLOWS, { outcome: "all", state: "all" }, true).length, 5);
});

test("the state counts are over the whole catalogue", () => {
    const counts = countWorkflowStates(WORKFLOWS, true);
    assert.equal(counts.all, 5);
    assert.equal(counts.active, 2);
    assert.equal(counts.disabled, 2);
    assert.equal(counts.deleted, 1);
    // The counts do not shrink when another state is selected, so the count on
    // the facet stays true.
    assert.equal(counts.active, 2);
});

test("the state and the outcome are two separate narrowings of one address", () => {
    assert.deepEqual(readGithubFilters({ outcome: "failed" }), {
        outcome: "failed",
        state: "all"
    });
    assert.deepEqual(readGithubFilters({ state: "active" }), {
        outcome: "all",
        state: "active"
    });
    // Both at once.
    assert.deepEqual(readGithubFilters({ outcome: "failed", state: "active" }), {
        outcome: "failed",
        state: "active"
    });
    // A state the page does not have is answered with every state rather than
    // with nothing.
    assert.deepEqual(readGithubFilters({ state: "nonsense" }), {
        outcome: "all",
        state: "all"
    });
    assert.equal(githubListHref({ outcome: "all", state: "active" }), "/github?state=active");
    assert.equal(githubListHref({ outcome: "failed", state: "active" }), "/github?outcome=failed&state=active");
    assert.equal(githubListHref({ outcome: "all", state: "all" }), "/github");
});

test("the workflow definitions carry a state facet, and the page stays read-only", () => {
    const markup = renderToStaticMarkup(
        React.createElement(GithubView, {
            workflows: WORKFLOWS,
            runtimeFactsAvailable: true,
            runtimeStatus: "available",
            repository: "SimulatorLife/AutoDev",
            stats: {
                totalRuns: 0,
                successfulRuns: 0,
                failedRuns: 0,
                inProgressRuns: 0,
                cancelledRuns: 0,
                successRate: null
            },
            recentRuns: []
        })
    );

    // The facet is a row of links: the GitHub page carries no form and no
    // button at all, because a link narrows without being one.
    assert.doesNotMatch(markup, /<form/u);
    assert.doesNotMatch(markup, /<button/u);
    assert.match(markup, /data-workflow-state="active"/u);
    // And the facet names its counts, so the operator can see what a choice
    // would leave before making it.
    assert.match(markup, /Active 2/u);
    // Two ways a workflow can be disabled, and one question to an operator.
    assert.match(markup, /Disabled 2/u);
    assert.match(markup, /Deleted 1/u);
    // The read succeeded and returned no runs, which is a zero and not a gap.
    assert.match(markup, /data-recent-runs="observed"/u);
    assert.match(markup, /0 most recent runs returned by GitHub Actions for SimulatorLife\/AutoDev/u);
    assert.match(markup, /All outcomes 0/u);
    assert.match(markup, /No recent workflow runs observed\./u);
    // A state no workflow holds still says so, rather than being left out and
    // leaving the operator to wonder whether it exists.
    assert.match(markup, /Unavailable 0/u);
});

test("the state facet is not offered when the runtime facts were never read", () => {
    const markup = renderToStaticMarkup(
        React.createElement(GithubView, {
            workflows: WORKFLOWS,
            runtimeFactsAvailable: false,
            runtimeStatus: "unavailable",
            repository: "SimulatorLife/AutoDev",
            stats: null,
            // The Actions read did not happen, so the runs are not observed. An
            // empty list here would say the workflows had never run.
            recentRuns: null,
            runtimeMessage: "The token was refused."
        })
    );
    assert.match(markup, /data-recent-runs="unavailable"/u);
    assert.match(markup, /Runs were not read\. The token was refused\./u);
    assert.doesNotMatch(markup, /data-run-outcome|No recent workflow runs/u);

    // Every workflow reads "Unavailable" when the facts were never read, so
    // there is no state to narrow by, and naming the states the page has not
    // observed would claim a fact it does not have.
    assert.doesNotMatch(markup, /data-workflow-state/u);
    assert.doesNotMatch(markup, /Active/u);
    assert.doesNotMatch(markup, /Observed across all workflow definitions/u);
    assert.doesNotMatch(markup, /Disabled/u);
});

test("managed jobs show their local source path without repeating a per-row local checkout tag", () => {
    const markup = renderToStaticMarkup(
        React.createElement(GithubView, {
            workflows: WORKFLOWS,
            scheduling: {
                status: "valid",
                source: ".github/workflows/weights.json",
                revision: "rev-1",
                message: null,
                sharedScheduler: null,
                agents: [],
                repositories: [],
                managedJobs: [
                    {
                        id: "scheduler:plan-and-dispatch",
                        workflowId: "_scheduler.yml",
                        jobId: "plan-and-dispatch",
                        name: "Weighted Prompt Planner",
                        description: "Plans and dispatches weighted prompt runs.",
                        enabled: true,
                        source: ".github/workflows/weights.json",
                        policyScope: "local_checkout"
                    }
                ]
            }
        })
    );

    assert.match(markup, /Local Policy Source/u);
    assert.match(markup, /\.github\/workflows\/weights\.json/u);
    assert.doesNotMatch(markup, /Local checkout \(not pushed\)/u);
});
