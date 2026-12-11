import type {
    ControlApiGithubApplicableSchedule,
    ControlApiGithubCapabilities,
    ControlApiGithubManagedJob,
    ControlApiGithubRepositorySchedule,
    ControlApiGithubSchedulingPolicy,
    GithubActionsRunStats,
    GithubActionsRuntimeStatus,
    GithubWorkflowDefinition,
    GithubWorkflowRun
} from "@simulatorlife/autodev-core";
import { type ColumnDef } from "@tanstack/react-table";
import React from "react";

import { StatCard } from "../../components/cards/StatCard.ts";
import { FILTER_SUMMARY_CLASS } from "../../components/filters/FilterBar.ts";
import { CALLOUT_ACCENT_CLASS, CALLOUT_ERROR_CLASS, CALLOUT_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PageBody } from "../../components/layout/PageBody.ts";
import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { StatGrid } from "../../components/panels/DetailGrid.ts";
import { NOT_OBSERVED_VALUE, StatusBadge } from "../../components/status/StatusBadge.ts";
import { Tag } from "../../components/status/Tag.ts";
import { CHIP_TONE_CLASS } from "../../components/tables/Chips.ts";
import { DataTable, type DataTableFeatures, type DataTableProperties } from "../../components/tables/DataTable.ts";
import { PathText } from "../../components/tables/PathText.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import {
    ACTION_LINK_CLASS,
    ENTITY_LINK_CLASS,
    MONO_ID_CLASS,
    MONO_META_CLASS,
    MONO_VALUE_CLASS,
    MUTED_META_CLASS,
    MUTED_TEXT_CLASS
} from "../../components/ui/text-classes.ts";
import { isWorkspaceId, workspacePath } from "../../lib/routes.ts";
import { githubRunOutcome } from "./github-labels.ts";
import {
    countRunOutcomes,
    countWorkflowStates,
    filterRuns,
    filterWorkflows,
    type GithubListFilters,
    githubListHref,
    type GithubMutationNotice,
    RUN_OUTCOME_FILTERS,
    RUN_OUTCOME_LABELS,
    type RunOutcomeFilter,
    WORKFLOW_STATE_FILTERS,
    WORKFLOW_STATE_LABELS,
    type WorkflowStateFilter
} from "./github-list-url.ts";
import { GithubManagedJobEnablementControl, GithubWorkflowEnablementControl } from "./GithubEnablementControl.ts";

/**
GitHub resource view.

Every row in the workflow definitions table is an observed workflow
definition parsed from `.github/workflows/*.yml` source: its declared name,
file path, and trigger events/cron schedules configured under `on:`.

When GitHub Actions API credentials and repository configuration are
available, this view renders authoritative read-only workflow runtime state
(active vs disabled) and bounded recent run statistics.

When credentials or repository context are absent, runtime facts remain
explicitly "Unavailable" without synthesizing zero or healthy values.

Dispatch, cancel, rerun, and schedule mutation controls remain explicitly
unimplemented; this view never renders mutation affordances.
*/

export interface GithubViewProperties {
    readonly workflows: readonly GithubWorkflowDefinition[];
    readonly capabilities?: ControlApiGithubCapabilities;
    readonly scheduling?: ControlApiGithubSchedulingPolicy;
    readonly runtimeFactsAvailable?: boolean;
    readonly runtimeStatus?: GithubActionsRuntimeStatus;
    readonly runtimeMessage?: string | null;
    readonly repository?: string | null;
    readonly stats?: GithubActionsRunStats | null;
    /**
  The runs the Actions API returned.
  
  Null when the Actions read did not happen, and an empty list when it
  happened and the workflows had never run. The page renders the run table
  on the strength of `runtimeFactsAvailable`, which says the same thing, so
  neither shape reaches the table.
  */
    readonly recentRuns?: readonly GithubWorkflowRun[] | null;
    /**
  The outcome the runs are narrowed to.
  
  Optional, because a caller that does not narrow says so by leaving it out
  rather than by passing "all".
  */
    readonly outcome?: RunOutcomeFilter | undefined;
    /**
  The state the workflow definitions are narrowed to.
  
  Optional, and `undefined` means every state.
  */
    readonly state?: WorkflowStateFilter | undefined;
    readonly mutationNotice?: GithubMutationNotice | null;
}

/**
One facet: a row of links that narrow a list to one of its values.

The GitHub page is read-only and carries no form and no button at all -- a
committed contract, and the target state's: dispatch, cancel, rerun and
schedule controls are unimplemented and the Console must not expose them as
browser-side affordances. A link narrows without being one, and a link that
navigates to the narrowed address is the same narrowing a form would have
done.

The two facets are the same control over different axes, so they are the
same code: the runs' outcomes and the definitions' states.
*/
function facetRow<Option extends string>({
    label,
    options,
    selected,
    href,
    dataAttribute
}: {
    readonly label: string;
    readonly options: readonly {
        readonly value: Option;
        readonly label: string;
        readonly count?: number | undefined;
    }[];
    readonly selected: Option;
    readonly href: (value: Option) => string;
    readonly dataAttribute: string;
}): React.JSX.Element {
    return React.createElement(
        "div",
        { className: "flex flex-wrap items-center gap-3" },
        React.createElement(
            "div",
            {
                // The group wraps: the names are words rather than the tools
                // catalogue's one-word roles, and a row that cannot wrap is a row that
                // runs past the edge of a phone.
                className: "flex flex-wrap items-center gap-1.5 bg-surface border border-border p-1 rounded-lg"
            },
            React.createElement("span", { className: `px-2 ${MUTED_META_CLASS}` }, label),
            options.map((option) =>
                React.createElement(
                    NavigationLink,
                    {
                        key: option.value,
                        href: href(option.value),
                        dataAttributes: { [dataAttribute]: option.value },
                        className: `px-3 py-1 rounded text-xs font-medium transition-colors ${
                            option.value === selected ? "bg-surface-raised text-accent" : `${MUTED_TEXT_CLASS} hover:text-fg`
                        }`,
                        // The selected chip is otherwise distinguishable only by its
                        // colour, which is no way to read a selection aloud.
                        ...(option.value === selected && { "aria-current": "true" })
                    },
                    option.count === undefined ? option.label : `${option.label} ${option.count}`
                )
            )
        )
    );
}

/**
The recent runs, with the facet that narrows them.
*/
function recentRunsSection({
    listFilters,
    runs,
    narrowed,
    columns,
    emptyMessage
}: {
    readonly listFilters: GithubListFilters;
    readonly runs: readonly GithubWorkflowRun[];
    readonly narrowed: readonly GithubWorkflowRun[];
    readonly columns: ColumnDef<DataTableFeatures, GithubWorkflowRun>[];
    readonly emptyMessage: string;
}): React.JSX.Element {
    const isNarrowed = listFilters.outcome !== "all";
    const outcomeCounts = countRunOutcomes(runs);
    const outcomeOptions = RUN_OUTCOME_FILTERS.map((value) => ({
        value,
        label: RUN_OUTCOME_LABELS[value],
        count: outcomeCounts[value]
    }));
    return React.createElement(
        "div",
        { className: SECTION_STACK_CLASS },
        React.createElement(
            "h2",
            {
                className: SECTION_HEADING_CLASS
            },
            "Recent Workflow Runs"
        ),
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center gap-3" },
            facetRow({
                label: "Outcome:",
                options: outcomeOptions,
                selected: listFilters.outcome,
                href: (value) => githubListHref({ ...listFilters, outcome: value }),
                dataAttribute: "data-run-outcome"
            }),
            // The count of what is in view, in the same words the other filtered
            // lists use. It is a plain span rather than a filter bar's summary
            // because this page has no filter bar.
            isNarrowed ? React.createElement("span", { className: FILTER_SUMMARY_CLASS }, `Showing ${narrowed.length} of ${runs.length} runs`) : null
        ),
        React.createElement<DataTableProperties<GithubWorkflowRun>>(DataTable, {
            data: narrowed,
            columns,
            keyExtractor: (run: GithubWorkflowRun) => String(run.id),
            emptyMessage
        })
    );
}

/**
What the active-workflow count covers.

The Actions API does not report every workflow the repository declares, and
a workflow it did not report has no state to count. The count is right for
what arrived, and the subtitle says how much of the catalogue arrived, so
the number is not read as the whole. The state column draws the same
distinction per row.
*/
function activeWorkflowsSubtitle(counts: Record<WorkflowStateFilter, number>): string {
    const unobserved = counts["not-observed"] + counts.unavailable;
    if (unobserved === 0) return "Enabled in GitHub Actions";
    return `Enabled in GitHub Actions; the state of ${unobserved} of ${counts.all} workflows was not observed`;
}

/**
The notice that reports what the Actions API confirmed, and the repository
the confirmation came from.
*/
function runtimeFactsNotice(repository: string | null | undefined, scheduling: ControlApiGithubSchedulingPolicy | undefined): React.ReactElement {
    const repositoryLabel = React.createElement(
        EntityLink,
        {
            href:
                repository && isWorkspaceId(repository) && scheduling?.repositories.some((entry) => entry.workspaceId === repository)
                    ? workspacePath(repository)
                    : null,
            className: "font-mono font-semibold"
        },
        repository ?? "configured workspace"
    );
    return React.createElement(
        "div",
        {
            className: "rounded-lg border border-success/60 bg-success/10 p-4 text-xs text-success leading-relaxed",
            role: "note",
            "data-status": "available"
        },
        React.createElement(
            "div",
            {
                // The badge and the message stack on a narrow window rather than
                // sharing a line: side by side, the message had 120px to say
                // that the Actions API was connected and that no mutation
                // controls exist, and the repository name was cut off the edge
                // of the callout with nothing to show that it was there.
                className: "flex min-w-0 flex-col items-start gap-2 sm:flex-row sm:items-center"
            },
            React.createElement(StatusBadge, {
                status: "ready",
                label: "Actions API Connected"
            }),
            React.createElement(
                "span",
                { className: "min-w-0 break-words" },
                "Authoritative runtime state observed for ",
                repositoryLabel,
                ". Disabling future execution does not cancel in-progress runs. Dispatch, cancel, rerun, and schedule mutation controls remain unimplemented."
            )
        )
    );
}

const SECTION_STACK_CLASS = "flex flex-col gap-3";
const STACK_CLASS = "flex flex-col";
const WEIGHTS_POLICY_SOURCE = ".github/workflows/weights.json";

function mutationFeedbackBanner(notice: GithubMutationNotice | null | undefined): React.ReactNode {
    if (!notice) return null;
    const subject = notice.kind === "workflow" ? `workflow ${notice.target}` : `managed job ${notice.target}`;
    switch (notice.outcome) {
        case "updated": {
            const message =
                notice.kind === "workflow"
                    ? `Updated ${subject} and independently confirmed the new state in GitHub Actions (remote). Disabling future execution does not cancel runs already in progress.`
                    : `Updated ${subject} in the local checkout (${WEIGHTS_POLICY_SOURCE}) and independently re-read the local policy file. Local checkout edits do not apply to GitHub-hosted runs until committed and pushed to the remote repository.`;
            return React.createElement(
                "div",
                {
                    className: CALLOUT_ACCENT_CLASS,
                    role: "status",
                    "data-github-mutation-notice": "updated"
                },
                message
            );
        }
        case "conflict": {
            return React.createElement(
                "div",
                {
                    className: CALLOUT_WARNING_CLASS,
                    role: "alert",
                    "data-github-mutation-notice": "conflict"
                },
                `Could not update ${subject}: its state or policy revision changed since this page loaded. Review the reloaded state and retry.`
            );
        }
        case "forbidden": {
            return React.createElement(
                "div",
                {
                    className: CALLOUT_ERROR_CLASS,
                    role: "alert",
                    "data-github-mutation-notice": "forbidden"
                },
                `Update for ${subject} was rejected: operator authorization and sufficient server-side write permission are required.`
            );
        }
        case "unavailable": {
            return React.createElement(
                "div",
                {
                    className: CALLOUT_WARNING_CLASS,
                    role: "alert",
                    "data-github-mutation-notice": "unavailable"
                },
                `Update for ${subject} could not be completed because the owning service or server credential is currently unavailable.`
            );
        }
        default: {
            return React.createElement(
                "div",
                {
                    className: CALLOUT_ERROR_CLASS,
                    role: "alert",
                    "data-github-mutation-notice": "failed"
                },
                `Update for ${subject} failed or could not be independently confirmed. No state change was assumed.`
            );
        }
    }
}

const APPLICABLE_SCHEDULE_MODE_LABELS: Readonly<Record<ControlApiGithubApplicableSchedule["mode"], string>> = {
    shared_weighted_tick: "Shared weighted tick",
    all_positive_weight_workspaces: "Positive-weight repos",
    all_enabled_workspaces: "Enabled repos",
    all_registered_workspaces: "All registered repos"
};

function eligibilityBadge(entry: ControlApiGithubRepositorySchedule): React.JSX.Element {
    switch (entry.eligibility) {
        case "eligible": {
            return React.createElement(StatusBadge, { status: "ready", label: "Eligible" });
        }
        case "disabled_workspace": {
            return React.createElement(StatusBadge, { status: "disabled", label: "Workspace disabled" });
        }
        case "disabled_zero_weight": {
            return React.createElement(StatusBadge, { status: "disabled", label: "Disabled (weight 0)" });
        }
        case "local_only": {
            return React.createElement(StatusBadge, { status: "disabled", label: "Local only" });
        }
        case "missing_policy": {
            return React.createElement(StatusBadge, { status: "unavailable", label: "Missing policy" });
        }
        default: {
            return React.createElement(StatusBadge, { status: "unavailable", label: "No eligible candidates" });
        }
    }
}

function managedJobsSection({
    scheduling,
    capabilities,
    returnTo
}: {
    readonly scheduling: ControlApiGithubSchedulingPolicy | undefined;
    readonly capabilities: ControlApiGithubCapabilities | undefined;
    readonly returnTo: string;
}): React.JSX.Element | null {
    if (!scheduling) return null;
    if (scheduling.status !== "valid") {
        return React.createElement(
            "div",
            { className: SECTION_STACK_CLASS, "data-github-managed-jobs": "unavailable" },
            React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Managed Jobs"),
            React.createElement(
                "div",
                { className: CALLOUT_WARNING_CLASS, role: "note" },
                `AutoDev-managed job policy (${scheduling.source}) is ${scheduling.status}: ${scheduling.message ?? "unable to read policy."}`
            )
        );
    }

    const columns: ColumnDef<DataTableFeatures, ControlApiGithubManagedJob>[] = [
        {
            id: "job",
            header: "Managed Job",
            cell: ({ row: { original: job } }) =>
                React.createElement(
                    "div",
                    { className: "flex flex-col gap-0.5" },
                    React.createElement("span", { className: "font-semibold text-fg" }, job.name),
                    React.createElement("span", { className: MONO_META_CLASS }, job.id),
                    job.description ? React.createElement("span", { className: MUTED_META_CLASS }, job.description) : null
                ),
            meta: { align: "tokens", weight: 180 }
        },
        {
            id: "workflow",
            header: "Owning Workflow",
            cell: ({ row: { original: job } }) =>
                React.createElement(
                    "div",
                    { className: STACK_CLASS },
                    React.createElement("span", { className: MONO_VALUE_CLASS }, job.workflowId),
                    React.createElement("span", { className: MUTED_META_CLASS }, `job: ${job.jobId}`)
                ),
            meta: { align: "tokens", weight: 140 }
        },
        {
            id: "policySource",
            header: "Local Policy Source",
            cell: ({ row: { original: job } }) =>
                React.createElement(
                    "div",
                    { className: "flex flex-col items-start gap-1" },
                    React.createElement("span", { className: MONO_META_CLASS }, job.source),
                    React.createElement(Tag, {
                        className: `${CHIP_TONE_CLASS} font-mono`,
                        children: "Local checkout (not pushed)"
                    })
                ),
            meta: { align: "tokens", weight: 160 }
        },
        {
            id: "enablement",
            header: "Local Policy Enablement",
            cell: ({ row: { original: job } }) =>
                React.createElement(GithubManagedJobEnablementControl, {
                    job,
                    revision: scheduling.revision,
                    capability: capabilities?.managedJobEnablement,
                    returnTo
                }),
            meta: { weight: 130 }
        }
    ];

    return React.createElement(
        "div",
        { className: SECTION_STACK_CLASS, "data-github-managed-jobs": "valid" },
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Managed Jobs"),
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            "AutoDev-managed job switches edit the local checkout's .github/workflows/weights.json (distinct from remote GitHub Actions workflow enablement). Local checkout policy changes do not apply to GitHub-hosted runs until committed and pushed to the remote repository."
        ),
        React.createElement<DataTableProperties<ControlApiGithubManagedJob>>(DataTable, {
            data: scheduling.managedJobs,
            columns,
            keyExtractor: (job: ControlApiGithubManagedJob) => job.id,
            emptyMessage: "No managed jobs are declared in .github/workflows/weights.json."
        })
    );
}

function perRepositorySchedulingSection(scheduling: ControlApiGithubSchedulingPolicy | undefined): React.JSX.Element | null {
    if (!scheduling) return null;
    if (scheduling.status !== "valid") {
        return React.createElement(
            "div",
            { className: SECTION_STACK_CLASS, "data-github-scheduling": "unavailable" },
            React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Per-Repository Scheduling"),
            React.createElement(
                "div",
                { className: CALLOUT_WARNING_CLASS, role: "note" },
                `Per-repository scheduling policy (${scheduling.source}) is ${scheduling.status}: ${scheduling.message ?? "unable to read policy."}`
            )
        );
    }

    const shared = scheduling.sharedScheduler;
    const sharedSummary =
        shared && shared.schedules.length > 0
            ? `Shared scheduler (${shared.workflowId}): ${shared.schedules.join(", ")}${
                  shared.tickIntervalMinutes === null
                      ? " (weighted single-candidate selection per tick)"
                      : ` (shared tick every ${shared.tickIntervalMinutes} min / ${shared.ticksPerDay} ticks/day; picks one weighted candidate per tick, not a fixed per-repository interval)`
              }.`
            : "Shared scheduler cron trigger is not observed in .github/workflows/_scheduler.yml.";

    const columns: ColumnDef<DataTableFeatures, ControlApiGithubRepositorySchedule>[] = [
        {
            id: "workspaceId",
            header: "Repository",
            cell: ({ row: { original: entry } }) =>
                React.createElement(
                    EntityLink,
                    { href: isWorkspaceId(entry.workspaceId) ? workspacePath(entry.workspaceId) : null, className: MONO_ID_CLASS },
                    entry.workspaceId
                ),
            meta: { align: "tokens", weight: 160 }
        },
        {
            id: "workspaceEnabled",
            header: "Workspace",
            cell: ({ row: { original: entry } }) =>
                React.createElement(StatusBadge, {
                    status: entry.workspaceEnabled ? "enabled" : "disabled",
                    label: entry.workspaceEnabled ? "Enabled" : "Disabled"
                }),
            meta: { weight: 100 }
        },
        {
            id: "weight",
            header: "Configured Weight",
            cell: ({ row: { original: entry } }) => {
                if (entry.weightStatus === "missing_policy") {
                    return React.createElement("span", { className: MUTED_META_CLASS }, "Missing policy");
                }
                if (entry.weightStatus === "zero_weight") {
                    return React.createElement(
                        "div",
                        { className: STACK_CLASS },
                        React.createElement("span", { className: MONO_VALUE_CLASS }, String(entry.weight ?? 0)),
                        React.createElement("span", { className: MUTED_META_CLASS }, "Zero weight (disabled)")
                    );
                }
                return React.createElement("span", { className: MONO_VALUE_CLASS }, String(entry.weight));
            },
            meta: { align: "tokens", weight: 120 }
        },
        {
            id: "eligibility",
            header: "Scheduler Eligibility",
            cell: ({ row: { original: entry } }) =>
                React.createElement(
                    "div",
                    { className: "flex flex-col items-start gap-1" },
                    eligibilityBadge(entry),
                    React.createElement("span", { className: MUTED_META_CLASS }, entry.eligibilityReason)
                ),
            meta: { align: "tokens", weight: 160 }
        },
        {
            id: "schedules",
            header: "Applicable Schedules",
            cell: ({ row: { original: entry } }) =>
                entry.applicableSchedules.length === 0
                    ? React.createElement("span", { className: MUTED_META_CLASS }, "None")
                    : React.createElement(
                          "div",
                          { className: "flex flex-col gap-1" },
                          ...entry.applicableSchedules.map((schedule) =>
                              React.createElement(
                                  "div",
                                  { key: `${schedule.workflowId}:${schedule.cron}`, className: "flex flex-wrap items-center gap-1.5" },
                                  React.createElement("span", { className: MONO_VALUE_CLASS }, schedule.cron),
                                  React.createElement(
                                      "span",
                                      { className: MUTED_META_CLASS },
                                      `${schedule.workflowName ?? schedule.workflowId} (${APPLICABLE_SCHEDULE_MODE_LABELS[schedule.mode]})`
                                  )
                              )
                          )
                      ),
            meta: { align: "tokens", weight: 200 }
        },
        {
            id: "derivedCadence",
            header: "Derived Cadence",
            cell: ({ row: { original: entry } }) => {
                if (entry.eligibility !== "eligible" || entry.relativeWeightShare === null) {
                    return React.createElement("span", { className: MUTED_META_CLASS }, "Not scheduled");
                }
                const sharePercent = `${(entry.relativeWeightShare * 100).toFixed(1)}% weighted share`;
                const expectedText =
                    entry.derivedExpectedRunsPerDay === null
                        ? "Derived rate unavailable"
                        : `~${entry.derivedExpectedRunsPerDay}/day (derived, not fixed)`;
                return React.createElement(
                    "div",
                    { className: STACK_CLASS },
                    React.createElement("span", { className: MONO_VALUE_CLASS }, sharePercent),
                    React.createElement("span", { className: MUTED_META_CLASS }, expectedText)
                );
            },
            meta: { align: "tokens", weight: 150 }
        }
    ];

    return React.createElement(
        "div",
        { className: SECTION_STACK_CLASS, "data-github-scheduling": "valid" },
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Per-Repository Scheduling"),
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            `Read-only projection from ${scheduling.source}, config/workspaces.json, and workflow definitions. ${sharedSummary}`
        ),
        scheduling.agents.length > 0
            ? React.createElement(
                  "div",
                  { className: "flex flex-wrap items-center gap-2", "data-github-agent-cadence": "true" },
                  React.createElement("span", { className: `${MUTED_META_CLASS} font-medium` }, "Agent cadence:"),
                  ...scheduling.agents.map((agent) =>
                      React.createElement(Tag, {
                          key: agent.name,
                          className: `${CHIP_TONE_CLASS} font-mono`,
                          children: agent.eligible
                              ? `${agent.name} (w=${agent.weight}, every ${agent.cadenceTicks} tick${agent.cadenceTicks === 1 ? "" : "s"})`
                              : `${agent.name} (w=${agent.weight}, disabled)`
                      })
                  )
              )
            : null,
        React.createElement<DataTableProperties<ControlApiGithubRepositorySchedule>>(DataTable, {
            data: scheduling.repositories,
            columns,
            keyExtractor: (entry: ControlApiGithubRepositorySchedule) => entry.workspaceId,
            emptyMessage: "No registered repositories found in config/workspaces.json."
        })
    );
}

/**
The workflow definitions, with the facet that narrows them.

The facet is offered only when the runtime facts were read. Without them
there is no state to narrow by -- every workflow reads "Unavailable" -- and
naming the states the page has not observed would claim a fact it does not
have, which is the rule the state column itself follows.
*/
function workflowDefinitionsSection({
    listFilters,
    workflows,
    narrowed,
    stateCounts,
    runtimeFactsAvailable,
    columns,
    emptyMessage
}: {
    readonly listFilters: GithubListFilters;
    readonly workflows: readonly GithubWorkflowDefinition[];
    readonly narrowed: readonly GithubWorkflowDefinition[];
    readonly stateCounts: Record<WorkflowStateFilter, number>;
    readonly runtimeFactsAvailable: boolean;
    readonly columns: ColumnDef<DataTableFeatures, GithubWorkflowDefinition>[];
    readonly emptyMessage: string;
}): React.JSX.Element {
    const isNarrowed = listFilters.state !== undefined && listFilters.state !== "all";
    const stateFacet = runtimeFactsAvailable
        ? React.createElement(
              "div",
              { className: "flex flex-wrap items-center gap-3" },
              facetRow({
                  label: "State:",
                  options: WORKFLOW_STATE_FILTERS.map((value) => ({
                      value,
                      label: WORKFLOW_STATE_LABELS[value],
                      count: stateCounts[value]
                  })),
                  selected: listFilters.state ?? "all",
                  href: (value) => githubListHref({ ...listFilters, state: value }),
                  dataAttribute: "data-workflow-state"
              }),
              isNarrowed
                  ? React.createElement("span", { className: FILTER_SUMMARY_CLASS }, `Showing ${narrowed.length} of ${workflows.length} workflows`)
                  : null
          )
        : null;
    return React.createElement(
        "div",
        null,
        React.createElement(
            "h2",
            {
                className: SECTION_HEADING_CLASS
            },
            "Workflow Definitions"
        ),
        stateFacet,
        React.createElement<DataTableProperties<GithubWorkflowDefinition>>(DataTable, {
            data: narrowed,
            columns,
            keyExtractor: (workflow: GithubWorkflowDefinition) => workflow.id,
            emptyMessage
        })
    );
}

export function GithubView({
    workflows,
    capabilities,
    scheduling,
    runtimeFactsAvailable = false,
    runtimeStatus,
    runtimeMessage,
    repository,
    outcome = "all",
    state = "all",
    stats,
    recentRuns,
    mutationNotice
}: GithubViewProperties): React.JSX.Element {
    // The runs are null when the Actions read did not happen. The page renders
    // the run table only when the facts are available, so a null list and an
    // empty one are the same page -- and neither is a claim that the workflows
    // never ran.
    const runs = recentRuns ?? [];
    const scheduledCount = workflows.filter((w) => w.schedules.length > 0).length;
    const statsSampleSize = stats?.totalRuns ?? 0;
    const statsSampleDescription = `most recent ${statsSampleSize} returned run${statsSampleSize === 1 ? "" : "s"}`;
    const uniqueEvents = new Set<string>();
    for (const workflow of workflows) {
        for (const event of workflow.events) uniqueEvents.add(event);
    }

    // The runs are narrowed here rather than by the page, because the stat
    // cards above are about the *sample* and not about the view of it: the
    // success rate and the run counts describe every run the Actions API
    // returned, and they must not shrink because the operator narrowed the
    // table to the failures.
    const listFilters: GithubListFilters = { outcome, state };
    const returnTo = githubListHref(listFilters);
    const narrowedRuns = filterRuns(runs, listFilters);
    const isNarrowed = listFilters.outcome !== "all";
    // The workflow definitions are narrowed by state, on the vocabulary the
    // "GitHub Actions State" column renders, so the filter's buckets and the
    // badges in the rows are the same thing.
    const narrowedWorkflows = filterWorkflows(workflows, listFilters, runtimeFactsAvailable);
    const stateCounts = countWorkflowStates(workflows, runtimeFactsAvailable);
    const isStateNarrowed = listFilters.state !== undefined && listFilters.state !== "all";
    const workflowEmptyMessage = isStateNarrowed
        ? `No ${WORKFLOW_STATE_LABELS[listFilters.state!].toLowerCase()} workflows were found.`
        : "No workflow definitions were found.";
    // A run the page does not count -- a skipped or neutral conclusion -- is in
    // the sample's total and in nobody's counter, so it is named here rather
    // than being quietly dropped by a filter that says "Failed".
    const runEmptyMessage = isNarrowed
        ? `No ${RUN_OUTCOME_LABELS[listFilters.outcome].toLowerCase()} runs were observed in this sample.`
        : "No recent workflow runs observed.";

    const columns: ColumnDef<DataTableFeatures, GithubWorkflowDefinition>[] = [
        {
            id: "name",
            header: "Workflow",
            cell: ({ row: { original: workflow } }) =>
                React.createElement(
                    "div",
                    { className: STACK_CLASS },
                    React.createElement("span", { className: "font-semibold text-fg" }, workflow.name ?? workflow.id),
                    React.createElement(PathText, {
                        path: workflow.path,
                        // `break-normal` is the path's own rule: the only legal breaks are
                        // the ones `PathText` marks between its segments. A `tokens`
                        // column is `break-words`, which would let the browser invent a
                        // break inside a segment -- the thing a path column exists to
                        // prevent.
                        className: `${MONO_META_CLASS} break-normal`
                    })
                ),
            meta: {
                align: "tokens"
            }
        },
        {
            id: "events",
            header: "Trigger Events",
            cell: ({ row: { original: workflow } }) =>
                workflow.events.length === 0
                    ? React.createElement("span", { className: MUTED_META_CLASS }, "None observed")
                    : React.createElement(
                          "div",
                          { className: "flex flex-wrap gap-1" },
                          ...workflow.events.map((event) =>
                              React.createElement(Tag, {
                                  key: event,
                                  className: `${CHIP_TONE_CLASS} font-mono`,
                                  children: event
                              })
                          )
                      ),
            meta: {
                // A list of chips, so it wraps between them rather than being held on one
                // line. At the default share it kept `nowrap` and showed only the first
                // chip: 17 of 30 rows lost every trigger after the first at a 390px
                // viewport, and a GitHub workflow's trigger set is the thing an operator
                // reads the row to find out.
                align: "tokens",
                weight: 150
            }
        },
        {
            id: "schedules",
            header: "Cron Schedule",
            cell: ({ row: { original: workflow } }) =>
                workflow.schedules.length === 0
                    ? React.createElement("span", { className: MUTED_META_CLASS }, "No schedule trigger")
                    : React.createElement(
                          "div",
                          { className: "flex flex-col gap-1" },
                          ...workflow.schedules.map((cron) =>
                              React.createElement(
                                  "span",
                                  {
                                      key: cron,
                                      className: MONO_VALUE_CLASS
                                  },
                                  cron
                              )
                          )
                      ),
            meta: {
                // Holds either a cron expression or the sentence "No schedule trigger",
                // and `truncate` held both to one line: 13 of 30 rows cut the sentence to
                // "No schedule trig…" at 390px. A cron expression is one unbreakable
                // identifier and the sentence is ordinary words, so this wraps on either
                // count.
                //
                // Wide enough for "Schedule" at the share the header had before: it had
                // 68px of content and the word needed 71, so it split mid-word at 390px.
                align: "tokens",
                weight: 140
            }
        },
        {
            id: "actionsState",
            header: "GitHub Actions State",
            cell: ({ row: { original: workflow } }) =>
                React.createElement(GithubWorkflowEnablementControl, {
                    workflow,
                    runtimeFactsAvailable,
                    capability: capabilities?.workflowEnablement,
                    returnTo
                }),
            meta: {
                // Wide enough for "Actions", the longest word in the header. At the
                // default share this column was 68px of content and the word needed 70,
                // so the header broke inside it on a 390px viewport.
                weight: 140
            }
        }
    ];

    if (runtimeFactsAvailable) {
        columns.push({
            id: "lastRun",
            header: "Last Run",
            cell: ({ row: { original: workflow } }) => {
                if (!workflow.lastRunStatus && !workflow.lastRunConclusion) {
                    return React.createElement("span", { className: MUTED_META_CLASS }, "No runs observed");
                }
                const runBadge = githubRunOutcome(workflow.lastRunConclusion, workflow.lastRunStatus);

                return React.createElement(
                    "div",
                    { className: "flex items-center gap-2" },
                    React.createElement(StatusBadge, {
                        status: runBadge.variant,
                        label: runBadge.label
                    }),
                    workflow.lastRunHtmlUrl
                        ? React.createElement(
                              "a",
                              {
                                  href: workflow.lastRunHtmlUrl,
                                  target: "_blank",
                                  rel: "noopener noreferrer",
                                  // The name has to say which run the link opens: every
                                  // workflow row carried a link named "View ↗".
                                  "aria-label": `View the last ${workflow.name} run`,
                                  className: `text-xs font-mono ${ACTION_LINK_CLASS}`
                              },
                              "View ↗"
                          )
                        : null
                );
            },
            meta: {
                // A badge and a link, so the cell holds two things rather than one line
                // of text: `truncate` cannot ellipsize a row of blocks, so the link was
                // cut off the edge of the cell with nothing to show that it was there.
                align: "tokens"
            }
        });
    }

    const runColumns: ColumnDef<DataTableFeatures, GithubWorkflowRun>[] = [
        {
            id: "id",
            header: "Run",
            cell: ({ row: { original: run } }) =>
                React.createElement(
                    "div",
                    { className: STACK_CLASS },
                    run.htmlUrl
                        ? React.createElement(
                              "a",
                              {
                                  href: run.htmlUrl,
                                  target: "_blank",
                                  rel: "noopener noreferrer",
                                  className: `font-mono text-xs font-semibold text-fg ${ENTITY_LINK_CLASS}`
                              },
                              `#${run.id} ${run.name ?? ""}`.trim()
                          )
                        : React.createElement(
                              "span",
                              { className: "font-semibold text-fg font-mono text-xs" },
                              `#${run.id} ${run.name ?? ""}`.trim()
                          ),
                    React.createElement(PathText, {
                        path: run.workflowPath,
                        className: `${MONO_META_CLASS} break-normal`
                    })
                ),
            meta: {
                // The run's own name over the workflow path it belongs to, which is two
                // things: `truncate` cuts a cell whose content is a column of blocks
                // rather than ellipsizing it, so the path was cut mid-segment with no
                // sign that there was more of it.
                align: "tokens"
            }
        },
        {
            id: "event",
            header: "Event",
            cell: ({ row: { original: run } }) =>
                React.createElement(Tag, {
                    className: `${CHIP_TONE_CLASS} font-mono`,
                    children: run.event
                })
        },
        {
            id: "commit",
            header: "Branch / Commit",
            cell: ({ row: { original: run } }) =>
                React.createElement(
                    "div",
                    { className: "flex flex-col text-xs font-mono" },
                    // A cell is a value slot: an unobserved branch is the shared
                    // placeholder, not the word repeated down the column. `PathText`
                    // needs a string, so the placeholder takes its place entirely.
                    run.headBranch === null || run.headBranch === undefined
                        ? NOT_OBSERVED_VALUE
                        : React.createElement(PathText, {
                              path: run.headBranch,
                              className: "text-fg-secondary break-normal"
                          }),
                    React.createElement("span", { className: MUTED_TEXT_CLASS }, run.headSha ? run.headSha.slice(0, 7) : "")
                ),
            meta: {
                // The branch over the short commit, which is two things: `truncate` cuts
                // a cell whose content is a column of blocks rather than ellipsizing it,
                // so the branch was cut mid-segment with no sign that there was more.
                align: "tokens"
            }
        },
        {
            id: "outcome",
            header: "Status / Outcome",
            cell: ({ row: { original: run } }) => {
                const runBadge = githubRunOutcome(run.conclusion, run.status);
                return React.createElement(StatusBadge, {
                    status: runBadge.variant,
                    label: runBadge.label
                });
            }
        },
        {
            id: "createdAt",
            header: "Created",
            cell: ({ row: { original: run } }) =>
                React.createElement(InstantDisplay, {
                    value: run.createdAt,
                    label: "Run created"
                })
        }
    ];

    const runtimeStatsGrid =
        runtimeFactsAvailable && stats
            ? React.createElement(
                  StatGrid,
                  { columns: 3 },
                  React.createElement(StatCard, {
                      title: "Recent Workflow Runs",
                      value: stats.totalRuns,
                      subtitle: `Counts cover the ${statsSampleDescription}; they are not total-history counts (${repository ?? "bound repository"}).`
                  }),
                  React.createElement(StatCard, {
                      title: "Recent Success Rate",
                      value: stats.successRate === null ? NOT_OBSERVED_VALUE : `${Math.round(stats.successRate * 100)}%`,
                      subtitle:
                          `From the same ${statsSampleDescription}: ${stats.successfulRuns} succeeded, ` +
                          `${stats.failedRuns} failed, ${stats.inProgressRuns} running, ` +
                          `${stats.cancelledRuns} cancelled`
                  }),
                  React.createElement(StatCard, {
                      title: "Active Workflows",
                      value: stateCounts.active,
                      subtitle: activeWorkflowsSubtitle(stateCounts)
                  })
              )
            : null;
    const runtimeNotice = runtimeFactsAvailable
        ? runtimeFactsNotice(repository, scheduling)
        : React.createElement(
              "div",
              {
                  className: CALLOUT_WARNING_CLASS,
                  role: "note",
                  "data-status": runtimeStatus ?? "unavailable"
              },
              "Workflow enabled/disabled state, run history, run status, and run counts " +
                  "require the GitHub Actions API and are not available without it. " +
                  "Dispatch, cancel, rerun, and schedule mutation controls remain " +
                  "unimplemented regardless. Only the workflow definitions and trigger " +
                  "configuration observed in YAML are shown below." +
                  (runtimeMessage ? ` (${runtimeMessage})` : "")
          );

    return React.createElement(
        PageBody,
        {
            feature: "github",
            attributes: {
                "data-github-actions-facts-observed": runtimeFactsAvailable ? "true" : "false"
            }
        },
        React.createElement(
            StatGrid,
            { columns: 2 },
            React.createElement(StatCard, {
                title: "Scheduled Workflows",
                value: scheduledCount,
                subtitle: "Declare an on.schedule cron trigger"
            }),
            React.createElement(StatCard, {
                title: "Distinct Trigger Events",
                value: uniqueEvents.size,
                subtitle: "Observed across all workflow definitions"
            })
        ),
        runtimeStatsGrid,
        mutationFeedbackBanner(mutationNotice),
        runtimeNotice,
        workflowDefinitionsSection({
            listFilters,
            workflows,
            narrowed: narrowedWorkflows,
            stateCounts,
            runtimeFactsAvailable,
            columns,
            emptyMessage: workflowEmptyMessage
        }),
        managedJobsSection({
            scheduling,
            capabilities,
            returnTo
        }),
        perRepositorySchedulingSection(scheduling),
        runtimeFactsAvailable && runs.length > 0
            ? recentRunsSection({
                  listFilters,
                  runs,
                  narrowed: narrowedRuns,
                  columns: runColumns,
                  emptyMessage: runEmptyMessage
              })
            : null
    );
}
