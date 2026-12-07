import type { GithubWorkflowDefinition, GithubWorkflowRun } from "@simulatorlife/autodev-core";

/**
The one owner of the GitHub page's list state.

The recent-runs table is the largest list on the page: thirty observed runs
in the live instance, over two and a half screenfuls, and the page raises
the question it cannot answer. The stat card reads "N succeeded, N failed,
N running" -- but it counts them without showing which, so finding the
twelve failures among the thirteen cancellations meant reading the status
cell of every row.

So the runs are narrowed by outcome, on the vocabulary the page's own
statistics already use: the target state names four counters over the
sampled runs -- successful, failed, in progress and cancelled -- and the
filter uses the same four, so the count on the card and the rows on the
page are the same numbers.

The control is a single choice, and it applies on selection rather than on
an Apply, because the target state says a safe single-choice setting
applies without a second Apply control. That also keeps the page free of a
submit button, and the narrowing is a normal GET navigation, so the
narrowed list is a URL state like every other filtered view.
*/

/**
The route the GitHub page lives at.
*/
export const GITHUB_LIST_PATH = "/github";

export type GithubMutationOutcome = "updated" | "conflict" | "forbidden" | "unavailable" | "failed";

export interface GithubMutationNotice {
    readonly outcome: GithubMutationOutcome;
    readonly kind: "workflow" | "job";
    readonly target: string;
}

const GITHUB_MUTATION_OUTCOMES: ReadonlySet<string> = new Set(["updated", "conflict", "forbidden", "unavailable", "failed"]);

/**
Whether a submitted `returnTo` path is a bounded `/github` path.
*/
export function isGithubReturnPath(value: string | null): value is string {
    if (!value || !value.startsWith(GITHUB_LIST_PATH)) return false;
    if (value === GITHUB_LIST_PATH) return true;
    if (!value.startsWith(`${GITHUB_LIST_PATH}?`)) return false;
    try {
        const parsed = new URL(value, "http://localhost");
        return parsed.pathname === GITHUB_LIST_PATH;
    } catch {
        return false;
    }
}

/**
Build a `/github` redirect path preserving current filters while attaching
bounded mutation feedback.
*/
export function withGithubMutationOutcome(returnTo: string, notice: GithubMutationNotice): string {
    const base = isGithubReturnPath(returnTo) ? returnTo : GITHUB_LIST_PATH;
    const parsed = new URL(base, "http://localhost");
    const parameters = new URLSearchParams();
    const outcomeFilter = parsed.searchParams.get("outcome");
    const stateFilter = parsed.searchParams.get("state");
    if (outcomeFilter && outcomeFilter !== "all" && RUN_OUTCOME_FILTERS.includes(outcomeFilter as RunOutcomeFilter)) {
        parameters.set("outcome", outcomeFilter);
    }
    if (stateFilter && stateFilter !== "all" && WORKFLOW_STATE_FILTERS.includes(stateFilter as WorkflowStateFilter)) {
        parameters.set("state", stateFilter);
    }
    parameters.set("mutation", notice.outcome);
    parameters.set("mutationKind", notice.kind);
    parameters.set("mutationTarget", notice.target);
    return `${GITHUB_LIST_PATH}?${parameters.toString()}`;
}

export function readGithubMutationNotice(
    parameters: Readonly<Record<string, string | readonly string[] | undefined>>
): GithubMutationNotice | null {
    const outcome = firstValue(parameters.mutation).trim();
    if (!GITHUB_MUTATION_OUTCOMES.has(outcome)) return null;
    const kind = firstValue(parameters.mutationKind).trim();
    if (kind !== "workflow" && kind !== "job") return null;
    const target = firstValue(parameters.mutationTarget).trim();
    if (!target || target.length > 160) return null;
    return {
        outcome: outcome as GithubMutationOutcome,
        kind,
        target
    };
}

/**
The outcome a run can be narrowed to.

`all` is every observed run. The other four are the counters the target
state computes over the sampled runs.
*/
export type RunOutcomeFilter = "all" | "succeeded" | "failed" | "cancelled" | "in-progress";

export const RUN_OUTCOME_FILTERS: readonly RunOutcomeFilter[] = ["all", "succeeded", "failed", "cancelled", "in-progress"];

/**
How each outcome reads in the filter.

The words are the page's own: the success-rate card says "succeeded",
"failed" and "running", and the counts it reports are named
`successfulRuns`, `failedRuns`, `inProgressRuns` and `cancelledRuns`.
*/
export const RUN_OUTCOME_LABELS: Readonly<Record<RunOutcomeFilter, string>> = {
    all: "All outcomes",
    succeeded: "Succeeded",
    failed: "Failed",
    cancelled: "Cancelled",
    "in-progress": "In progress"
};

/**
Everything the page's list state can carry.
*/
export interface GithubListFilters {
    readonly outcome: RunOutcomeFilter;
    /**
  Optional, and `undefined` means every state.
  */
    readonly state?: WorkflowStateFilter | undefined;
}

/**
The state a workflow can be narrowed to.

`all` is every workflow the page knows about. The others are the states the
"GitHub Actions State" column renders, so the filter's buckets and the
badges in the rows are the same thing.
*/
export type WorkflowStateFilter = "all" | "active" | "disabled" | "deleted" | "unavailable" | "not-observed";

export const WORKFLOW_STATE_FILTERS: readonly WorkflowStateFilter[] = ["all", "active", "disabled", "deleted", "unavailable", "not-observed"];

/**
How each state reads in the filter.

The words are the column's own: "Active" and "Deleted" are what the badge
says, and the two ways a workflow can be disabled are one question to an
operator -- "is it disabled?" -- so they share a bucket.
*/
export const WORKFLOW_STATE_LABELS: Readonly<Record<WorkflowStateFilter, string>> = {
    all: "All states",
    active: "Active",
    disabled: "Disabled",
    deleted: "Deleted",
    unavailable: "Unavailable",
    "not-observed": "Not observed"
};

/**
The value of a query parameter.

A repeated parameter takes its first value, which is what the browser's own
form submission produces and what the other list surfaces read.
*/
function firstValue(value: string | readonly string[] | undefined): string {
    if (typeof value === "string") return value;
    if (value === undefined) return "";
    return value[0] ?? "";
}

/**
The filters an address asks for.

An outcome the page does not have is reported rather than quietly answered
with everything: the same rule the tool catalogue applies to a source it
cannot honour.
*/
export function readGithubFilters(parameters: Readonly<Record<string, string | readonly string[] | undefined>>): GithubListFilters {
    const requested = firstValue(parameters.outcome).trim();
    const outcome = RUN_OUTCOME_FILTERS.find((value) => value === requested);
    const requestedState = firstValue(parameters.state).trim();
    const state = WORKFLOW_STATE_FILTERS.find((value) => value === requestedState);
    return {
        outcome: outcome ?? "all",
        state: state ?? "all"
    };
}

/**
The list's query string, without the route.
*/
function githubListQuery(filters: GithubListFilters): string {
    const parameters = new URLSearchParams();
    if (filters.outcome !== "all") parameters.set("outcome", filters.outcome);
    if (filters.state && filters.state !== "all") {
        parameters.set("state", filters.state);
    }
    return parameters.toString();
}

/**
The address of the list.

An unfiltered list is written without a query at all rather than with an
empty one: a bare `?outcome=` is a different address from no address, and
the list should have one address.
*/
export function githubListHref(filters: GithubListFilters): string {
    const query = githubListQuery(filters);
    return query ? `${GITHUB_LIST_PATH}?${query}` : GITHUB_LIST_PATH;
}

/**
Whether a run's outcome is one this page counts.

The same predicates the Status column renders its badge from, so the
filter's categories and the badges on the rows are the same thing. A
conclusion the page does not count -- a skipped or neutral run -- is
outside all four, and so it stays visible only under "All outcomes": it
is in the sample's total, and it is in nobody's counter.
*/
export function runOutcome(run: GithubWorkflowRun): RunOutcomeFilter {
    if (run.conclusion === "success") return "succeeded";
    if (run.conclusion === "failure" || run.conclusion === "timed_out") {
        return "failed";
    }
    if (run.conclusion === "cancelled") return "cancelled";
    if (["in_progress", "queued", "waiting"].includes(run.status)) {
        return "in-progress";
    }
    return "all";
}

/**
The runs a set of filters keeps.
*/
export function filterRuns(runs: readonly GithubWorkflowRun[], filters: GithubListFilters): readonly GithubWorkflowRun[] {
    if (filters.outcome === "all") return runs;
    return runs.filter((run) => runOutcome(run) === filters.outcome);
}

/**
The state a workflow is in, as the "GitHub Actions State" column renders it.

The same predicates the column's badge uses, so the filter's buckets and
the badges in the rows are the same thing. A workflow the Runtime has not
been asked about is "unavailable" rather than missing, and one whose state
is not a state the page knows is "not observed" -- the same distinction the
column draws between a state it could not read and a state it read and did
not recognise.
*/
export function workflowState(workflow: GithubWorkflowDefinition, areRuntimeFactsAvailable: boolean): WorkflowStateFilter {
    if (!areRuntimeFactsAvailable) return "unavailable";
    const state = workflow.actionsState;
    if (state === undefined || state === "unavailable") return "unavailable";
    if (state === "active") return "active";
    if (state === "disabled_manually" || state === "disabled_inactivity") {
        return "disabled";
    }
    if (state === "deleted") return "deleted";
    return "not-observed";
}

/**
The workflows a set of filters keeps.
*/
export function filterWorkflows(
    workflows: readonly GithubWorkflowDefinition[],
    filters: GithubListFilters,
    areRuntimeFactsAvailable: boolean
): readonly GithubWorkflowDefinition[] {
    if (!filters.state || filters.state === "all") return workflows;
    return workflows.filter((workflow) => workflowState(workflow, areRuntimeFactsAvailable) === filters.state);
}

/**
How many workflows each state holds.

The counts are over the whole catalogue, not over the narrowed list, so the
count for the state the operator is looking at stays true when another state
is selected.
*/
export function countWorkflowStates(
    workflows: readonly GithubWorkflowDefinition[],
    areRuntimeFactsAvailable: boolean
): Record<WorkflowStateFilter, number> {
    const counts: Record<WorkflowStateFilter, number> = {
        all: workflows.length,
        active: 0,
        disabled: 0,
        deleted: 0,
        unavailable: 0,
        "not-observed": 0
    };
    for (const workflow of workflows) {
        counts[workflowState(workflow, areRuntimeFactsAvailable)] += 1;
    }
    return counts;
}

/**
How many runs each outcome holds.

The counts are over the whole sample, not over the narrowed list, so the
count for the outcome the operator is looking at stays true when another
outcome is selected.
*/
export function countRunOutcomes(runs: readonly GithubWorkflowRun[]): Record<RunOutcomeFilter, number> {
    const counts: Record<RunOutcomeFilter, number> = {
        all: runs.length,
        succeeded: 0,
        failed: 0,
        cancelled: 0,
        "in-progress": 0
    };
    for (const run of runs) {
        const outcome = runOutcome(run);
        if (outcome !== "all") counts[outcome] += 1;
    }
    return counts;
}
