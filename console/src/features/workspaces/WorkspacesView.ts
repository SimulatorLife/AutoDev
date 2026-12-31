import { type ControlApiWorkspaceRecord, type ReconciliationView, workspaceDelivery } from "@simulatorlife/autodev-core";
import { type ColumnDef } from "@tanstack/react-table";
import React from "react";

import { StatCard } from "../../components/cards/StatCard.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PageBody } from "../../components/layout/PageBody.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { StatGrid } from "../../components/panels/DetailGrid.ts";
import { ReconciliationNotice } from "../../components/status/ConvergenceBadge.ts";
import { countValue, scopedCount } from "../../components/status/observed-count.ts";
import { ResourceUnavailable } from "../../components/status/ResourceUnavailable.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_STATUS, StatusBadge } from "../../components/status/StatusBadge.ts";
import { DataTable, type DataTableFeatures, type DataTableProperties } from "../../components/tables/DataTable.ts";
import { PathText } from "../../components/tables/PathText.ts";
import { namedAfterVisible } from "../../components/ui/accessible-name.ts";
import { ACTION_LINK_CLASS, ENTITY_LINK_CLASS, MONO_ID_CLASS, MONO_VALUE_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import {
    type ObservedProject,
    type ObservedProjectCatalog,
    workspaceDisplayLabel,
    type WorkspaceDisplayRow,
    workspaceDisplayRows
} from "../../lib/observed-project-context.ts";
import { observedProjectUsageHref, workspacePath, WORKSPACES_PATH } from "../../lib/routes.ts";
import {
    workspaceApprovalBadgeLabel,
    workspaceApprovalBadgeVariant,
    type WorkspaceApprovalStatus,
    workspaceApprovalStatus
} from "./approval-status.ts";
import { FINISHED_WORK_LABEL, WORKSPACE_DELIVERY_LABELS, workspaceConfigSaveNotice, type WorkspaceConfigSaveOutcome } from "./config.ts";
import { LiveWorkspaceAvailabilityBadge } from "./LiveWorkspaceAvailabilityBadge.ts";
import { workspaceConfigBadgeLabel, workspaceConfigBadgeVariant } from "./workspace-health.ts";
import { WorkspaceConfigForm } from "./WorkspaceConfigForm.ts";
import { WorkspaceEnablementControl } from "./WorkspaceEnablementControl.ts";
import { WorkspaceRequestCell, WorkspaceRequestTelemetryProvider } from "./WorkspaceRequestTelemetry.ts";

/**
Each workspace's Playtesting grant, keyed by workspace id. `"unavailable"` is
distinct from null: the Control API failing to answer this workspace's read is
not the same claim as it answering "no grant was approved".
*/
export type WorkspaceApprovalLookup = ReadonlyMap<string, "unavailable" | { readonly revokedAt: string | null } | null>;

/**
The operator's workspace catalogue could not be read.

The page owns the wording of that failure, and the view owns where it
sits: a catalogue that could not be read is shown instead of the
configured workspaces, because a count or a row drawn from a catalogue
nobody read would be a claim the Runtime never made.
*/
export interface WorkspaceCatalogFailure {
    readonly title: string;
    readonly code: string;
    readonly message: string;
}

/**
One workspace's approval state, read the way the table row reads it.

The row's badge and the count card above the table are two readings of the
same fact, so they read it through one function: a workspace whose approval
the Control API could not answer is `unavailable` in the badge and in the
count, never "not approved" in one place and "unreadable" in the other.
*/
function workspaceApprovalOf(approvals: WorkspaceApprovalLookup, workspaceId: string): WorkspaceApprovalStatus {
    const grant = approvals.get(workspaceId);
    return grant === undefined || grant === "unavailable" ? "unavailable" : workspaceApprovalStatus(grant);
}

/**
Workspaces resource view.

Each workspace has a configured `id` (GitHub owner/repo), `baseBranch`,
`enabled` state, and `agentRoles` scope (`null` means not configured).

Beside the configuration sit the two facts an operator needs to act on it.
`configuration` is the Control API's judgement of the canonical entry --
whether the role scope names roles the execution contract defines -- and
`runtime` is the runtime's live answer about whether it is currently
serving the workspace. The two are different authorities, so the view shows
them apart: an unobserved workspace reads `Unknown` and an idle one
reads `Idle`, because missing evidence and a measured zero are different
claims.

Playtesting approval is a *different* fact, and one this view can report:
Workspaces owns the grant a playtest runs under, and the Control API
answers it per workspace, so each row's badge is a
server-fetched, per-workspace read rather than an inferred summary.

Aggregate usage is a fourth fact, from a fourth authority: the Usage
telemetry store groups logical routed requests by workspace. It is read once
for the whole page rather than per workspace, because one breakdown answers
every row. A workspace the breakdown does not report reads as unobserved
rather than zero when the breakdown was truncated, and a measured zero stays
a measured zero -- the two are different claims about the same cell.

That read is the browser's rather than the page's. It is the most
expensive read the Console makes and it answers a historical question, so
it has no place on the path that renders the catalogue: the rows are on
screen with their numbers still to come, and each one says so until the
breakdown arrives.

Every workspace is one row, whether an operator configured it, the Runtime
found it on this computer, or both. The Runtime decides which configured
entries belong to a found folder. A row nobody configured carries no control.
Either list can fail to load, and the page then still shows the other.
*/

export interface WorkspacesViewProperties {
    readonly workspaces: readonly ControlApiWorkspaceRecord[];
    readonly approvals: WorkspaceApprovalLookup;
    /**
  The revision the canonical catalog was read at.
  
  It is the handle a write is compared against, so the control on every row
  carries it: a write decided on a catalog that has since moved is refused
  rather than applied over the newer catalog.
  */
    readonly revision: string | null;
    /**
  The status of the canonical catalog the read came from.
  */
    readonly catalogStatus: "valid" | "invalid" | "unavailable";
    /**
  The failure that stopped the canonical catalog from being read.

  When it is present the view shows the failure instead of the configured
  workspaces: a row or a count drawn from a catalogue nobody read would be
  a claim the Runtime never made. The observed projects beside it are
  unaffected -- they are a different read, and one of them being
  unavailable never takes the other one away.
  */
    readonly catalogFailure?: WorkspaceCatalogFailure | undefined;
    /**
  The projects this machine has observed, read-only.

  They retain independent authority and status even in the unified table.
  */
    readonly observedProjectCatalog: ObservedProjectCatalog;
    /**
  The Runtime's desired-vs-actual view of the canonical catalog.
  
  The catalog is the configuration this list edits, so the list shows what
  the Runtime observed about it: converged, pending or not observed, with
  the operation history behind it.
  */
    readonly reconciliation?: ReconciliationView | undefined;
    /**
  How the last write to a workspace's configuration ended.
  */
    readonly saveOutcome?: WorkspaceConfigSaveOutcome | undefined;
    /**
  The workspace the last write was about.
  
  The list presents every workspace's configuration at once, so a notice
  that did not name its workspace would leave the operator to work out
  which of the edits on the page it was talking about.
  */
    readonly savedWorkspace?: string | undefined;
}

/**
One row's configuration: the settings in words, and the same form the
workspace's own page carries behind Edit.
*/
function WorkspaceConfigCell({
    workspace,
    revision,
    catalogStatus
}: Pick<WorkspacesViewProperties, "revision" | "catalogStatus"> & { readonly workspace: ControlApiWorkspaceRecord }): React.JSX.Element {
    const write = { workspace, revision, catalogStatus, returnTo: WORKSPACES_PATH };
    const editForm = React.createElement(WorkspaceConfigForm, write);
    const roles = workspace.agentRoles === null ? "Any role" : workspace.agentRoles.length === 0 ? "No roles" : workspace.agentRoles.join(", ");
    const finishedWork = WORKSPACE_DELIVERY_LABELS[workspaceDelivery(workspace)];
    return React.createElement(
        "div",
        { className: "flex min-w-0 flex-col items-start gap-2" },
        React.createElement(WorkspaceEnablementControl, write),
        React.createElement(
            "dl",
            { className: "grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs", "data-workspace-configuration-summary": workspace.id },
            React.createElement("dt", { className: MUTED_META_CLASS }, "Base branch"),
            React.createElement("dd", { className: `${MONO_VALUE_CLASS} break-words` }, workspace.baseBranch),
            React.createElement("dt", { className: MUTED_META_CLASS }, "Roles"),
            React.createElement("dd", { className: "break-words" }, roles),
            React.createElement("dt", { className: MUTED_META_CLASS }, FINISHED_WORK_LABEL),
            React.createElement("dd", { className: "break-words" }, finishedWork)
        ),
        workspace.configuration.status === "configured"
            ? null
            : React.createElement(StatusBadge, {
                  status: workspaceConfigBadgeVariant(workspace.configuration),
                  label: workspaceConfigBadgeLabel(workspace.configuration)
              }),
        React.createElement(
            "details",
            { className: "w-full" },
            React.createElement(
                "summary",
                { className: `w-fit cursor-pointer text-xs ${ACTION_LINK_CLASS}`, "aria-label": `Edit configuration for ${workspace.id}` },
                "Edit"
            ),
            React.createElement("div", { className: "mt-2" }, editForm)
        )
    );
}

/**
What a row says about the settings of the workspaces configured for it. A
found folder nobody configured has none, and one folder can hold several.
*/
function configuredCells(
    row: WorkspaceDisplayRow,
    render: (workspace: ControlApiWorkspaceRecord) => React.ReactNode,
    unconfiguredLabel: string
): React.ReactNode {
    if (row.configured.length === 0) return React.createElement("span", { className: MUTED_META_CLASS }, unconfiguredLabel);
    return React.createElement(
        "div",
        { className: "flex flex-col gap-4" },
        ...row.configured.map((workspace) => React.createElement(React.Fragment, { key: workspace.id }, render(workspace)))
    );
}

function workspaceCheckout(checkout: ObservedProject["checkouts"][number]): React.ReactNode {
    const branch = checkout.branch ?? (checkout.identityKind === "git" ? "Detached" : "No branch");
    return React.createElement(
        "li",
        { key: checkout.checkoutId, className: MUTED_META_CLASS, "data-checkout-id": checkout.checkoutId },
        React.createElement(PathText, { path: checkout.checkoutRoot }),
        " · ",
        React.createElement("span", null, branch)
    );
}

function workspaceCheckouts(project: ObservedProject): React.ReactNode {
    const list = React.createElement("ul", { className: "m-0 flex list-none flex-col gap-1 p-0" }, ...project.checkouts.map(workspaceCheckout));
    if (project.checkouts.length <= 1) return list;
    return React.createElement(
        "details",
        null,
        React.createElement("summary", { className: `cursor-pointer ${MUTED_META_CLASS}` }, `${project.checkouts.length} checkouts`),
        list
    );
}

/**
A configured workspace links to its own page. A found one has no page of its
own, so its name links to its usage.
*/
function workspaceNames(row: WorkspaceDisplayRow): React.ReactNode {
    if (row.project !== null && row.configured.length === 0) {
        const name = workspaceDisplayLabel(row.project);
        return React.createElement(
            NavigationLink,
            { href: observedProjectUsageHref(row.project.projectId), className: ENTITY_LINK_CLASS, "aria-label": `View usage for ${name}` },
            React.createElement(PathText, { path: name, className: MONO_ID_CLASS })
        );
    }
    return configuredCells(
        row,
        (workspace) =>
            React.createElement(
                NavigationLink,
                { href: workspacePath(workspace.id), className: ENTITY_LINK_CLASS, "aria-label": `Open workspace ${workspace.id}` },
                React.createElement(PathText, { path: workspace.id, className: MONO_ID_CLASS })
            ),
        ""
    );
}

function workspaceIdentityCell(row: WorkspaceDisplayRow): React.ReactNode {
    return React.createElement(
        "div",
        { className: "flex flex-col gap-1", "data-workspace-row": row.key },
        workspaceNames(row),
        row.project === null ? null : workspaceCheckouts(row.project)
    );
}

export function WorkspacesView({
    workspaces,
    approvals,
    revision,
    catalogStatus,
    catalogFailure,
    observedProjectCatalog,
    reconciliation,
    saveOutcome,
    savedWorkspace
}: WorkspacesViewProperties): React.JSX.Element {
    const rows = workspaceDisplayRows(catalogFailure === undefined ? workspaces : [], observedProjectCatalog);
    const unconfiguredLabel = catalogStatus === "valid" ? "Not configured" : "Settings unavailable";
    const enabledCount = workspaces.filter((w) => w.enabled).length;
    // An approval the Control API could not read is not an approval that was
    // refused: the row's badge says "Unavailable", and the card below the table
    // used to disagree with it by counting the same workspace as "not approved".
    // So the count is a number only when every workspace's approval was read.
    const approvalStatuses = workspaces.map((workspace) => workspaceApprovalOf(approvals, workspace.id));
    const approvedCount = scopedCount(
        approvalStatuses,
        (status) => status !== "unavailable",
        (status) => status === "active"
    );
    const approvedValue = countValue(approvedCount);
    const columns: ColumnDef<DataTableFeatures, WorkspaceDisplayRow>[] = [
        {
            id: "id",
            header: "Workspace",
            // Wraps between `owner` and `name` instead of cutting cleanly at `/`
            // when narrow column widths require multi-line repository paths.
            cell: ({ row: { original } }) => workspaceIdentityCell(original),
            meta: {
                align: "path",
                // The header needs 117px and the path wraps between `owner` and `name`,
                // so this column had 123px more than it needs. That paid for the
                // Availability column's badge, which was cut to "Not obse…": a badge is
                // an atomic status word, and a column that cannot fit one is a
                // column-width problem.
                weight: 226
            }
        },
        {
            id: "configuration",
            header: "Configuration",
            cell: ({ row: { original } }) =>
                configuredCells(
                    original,
                    (ws) => React.createElement(WorkspaceConfigCell, { workspace: ws, revision, catalogStatus }),
                    unconfiguredLabel
                ),
            meta: {
                weight: 392
            }
        },
        {
            id: "playtestingApproval",
            header: "Playtesting Approval",
            cell: ({ row: { original } }) =>
                configuredCells(
                    original,
                    (ws) => {
                        const status = workspaceApprovalOf(approvals, ws.id);
                        return React.createElement(
                            NavigationLink,
                            {
                                href: workspacePath(ws.id),
                                // The name begins with the state the badge shows.
                                //
                                // The link's content is the approval's state, and a stated name
                                // replaces the content: "Open playtesting approval for <workspace>"
                                // said what the link did and never said whether the workspace was
                                // approved, so the state was reachable by sight alone.
                                "aria-label": namedAfterVisible(workspaceApprovalBadgeLabel(status), `Open playtesting approval for ${ws.id}`)
                            },
                            React.createElement(StatusBadge, {
                                status: workspaceApprovalBadgeVariant(status),
                                label: workspaceApprovalBadgeLabel(status)
                            })
                        );
                    },
                    unconfiguredLabel
                ),
            meta: {
                weight: 206
            }
        },
        {
            id: "availability",
            header: "Availability",
            cell: ({ row: { original } }) =>
                original.project === null
                    ? configuredCells(
                          original,
                          (ws) =>
                              React.createElement(LiveWorkspaceAvailabilityBadge, {
                                  workspaceId: ws.id,
                                  initialAvailability: ws.runtime
                              }),
                          NOT_OBSERVED_LABEL
                      )
                    : React.createElement(LiveWorkspaceAvailabilityBadge, {
                          workspaceId: original.project.projectId,
                          initialAvailability: original.configured[0]?.runtime ?? { status: NOT_OBSERVED_STATUS },
                          requiresExplicitEvidence: true
                      }),
            meta: {
                // The badge needs 78px for "Unknown" and 34px more for the badge's
                // own chrome -- the padding, the border and the state dot -- and the cell
                // adds 32px of shared inset, so 144px is the floor. At 132 the badge
                // was cut to "Not obse…", which is the one thing a status badge must not
                // be: a state the operator cannot read is a state the page has not told
                // them. The 14px came from the Workspace column, which had
                // 123px more than its header and its wrapped path need.
                weight: 146
            }
        },
        {
            id: "requests",
            header: "Requests",
            // The count is read in the browser, once for the whole table, and the
            // row asks the shared reading for its own number. The cell starts in
            // the pending state rather than in a zero: a number that has not
            // arrived is not a measurement of no requests.
            cell: ({ row: { original } }) => React.createElement(WorkspaceRequestCell, { workspaceId: original.key }),
            meta: {
                headerHelp:
                    "Requests from this workspace's folder in the last 24 hours. Unknown when no folder on this computer matches the workspace.",
                // The label needs 71px and its help marker 16px more, and the cell adds
                // 32px of shared inset, so 125px is the floor. At 118 the marker fell to
                // a line of its own under the label it explains, and the header row grew
                // 15px -- the same header measuring 35.5px on every other page and
                // 50.5px here.
                weight: 136
            }
        }
    ];

    const workspaceTable = React.createElement(WorkspaceRequestTelemetryProvider, {
        projectTargets: rows.map((row) => [row.key, row.project?.projectId ?? null] as const),
        children: React.createElement<DataTableProperties<WorkspaceDisplayRow>>(DataTable, {
            data: rows,
            columns,
            keyExtractor: (row: WorkspaceDisplayRow) => row.key,
            emptyMessage:
                catalogStatus === "valid" && observedProjectCatalog.status === "available" ? "No workspaces yet." : "No workspaces could be read."
        })
    });

    const statGrid = React.createElement(
        StatGrid,
        { columns: 2 },
        React.createElement(StatCard, {
            title: "Enabled Workspaces",
            value: enabledCount,
            subtitle: "Configuration, not runtime availability"
        }),
        React.createElement(StatCard, {
            title: "Approved for Playtesting",
            value: approvedValue,
            subtitle: approvedCount.observed ? "Workspaces with a grant in force" : "Approval state unavailable"
        })
    );
    const configuredWorkspaces = React.createElement(
        "div",
        null,
        workspaceConfigSaveNotice(saveOutcome, savedWorkspace),
        reconciliation === undefined ? null : React.createElement(ReconciliationNotice, { reconciliation }),
        React.createElement(
            "h2",
            {
                className: SECTION_HEADING_CLASS
            },
            "Workspaces"
        ),

        workspaceTable
    );
    // A catalogue nobody read is shown as the failure it is, rather than as
    // an empty table of workspaces.
    const operatorContent =
        catalogFailure === undefined
            ? React.createElement(React.Fragment, null, statGrid, configuredWorkspaces)
            : React.createElement(
                  React.Fragment,
                  null,
                  React.createElement(ResourceUnavailable, catalogFailure),
                  rows.length > 0 ? workspaceTable : null
              );

    return React.createElement(
        PageBody,
        {
            feature: "workspaces",
            // True only when the runtime answered for at least one workspace. The
            // column is per-workspace, so this is the page-level summary of whether
            // any live evidence exists at all.
            attributes: {
                "data-workspace-availability-observed": workspaces.some((workspace) => workspace.runtime.status === "observed") ? "true" : "false"
            }
        },
        operatorContent,
        observedProjectCatalog.status === "available"
            ? null
            : React.createElement(ResourceUnavailable, {
                  title: "Some workspaces may be missing",
                  code: "project_list_" + observedProjectCatalog.status,
                  message:
                      observedProjectCatalog.status === "invalid"
                          ? "The list of folders found on this computer contains invalid data."
                          : "The list of folders found on this computer could not be read."
              })
    );
}
