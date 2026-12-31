"use client";

import {
    type ControlApiWorkspaceRecord,
    observedProjectIdForWorkspace,
    type ReconciliationView,
    type WorkspacePlaytestingGrant
} from "@simulatorlife/autodev-core";
import React from "react";

import { ENTITY_EYEBROW_CLASS, EntityTitle, SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PageBody } from "../../components/layout/PageBody.ts";
import { DETAIL_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import { ControlFailureNotice } from "../../components/status/ControlFailureNotice.ts";
import { ReconciliationPanel } from "../../components/status/ConvergenceBadge.ts";
import { ACTION_LINK_CLASS } from "../../components/ui/text-classes.ts";
import { type ObservedProjectCatalog, unavailableObservedProjectCatalog } from "../../lib/observed-project-context.ts";
import { observedProjectUsageHref, workspacePath } from "../../lib/routes.ts";
import { workspaceConfigSaveNotice, type WorkspaceConfigSaveOutcome } from "./config.ts";
import { LiveWorkspaceAvailabilityBadge } from "./LiveWorkspaceAvailabilityBadge.ts";
import { WorkspaceConfigForm } from "./WorkspaceConfigForm.ts";
import { WorkspaceEnablementControl } from "./WorkspaceEnablementControl.ts";
import { WorkspacePlaytestingGrantManager, type WorkspacePlaytestingGrantUnavailable } from "./WorkspacePlaytestingGrantManager.ts";
import { WorkspaceRequestCell, WorkspaceRequestTelemetryProvider } from "./WorkspaceRequestTelemetry.ts";

export interface WorkspaceDetailViewProperties {
    readonly workspace: ControlApiWorkspaceRecord;
    readonly observedProjectCatalog?: ObservedProjectCatalog | undefined;
    readonly codeGraphSection?: React.ReactNode;
    readonly playtestingGrant?: WorkspacePlaytestingGrant | null | undefined;
    readonly playtestingGrantUnavailable?: WorkspacePlaytestingGrantUnavailable | undefined;
    /**
  This workspace's logical-request count over the last 24 hours.
  
  `undefined` when the page could not resolve the workspace's reading at
  all; the three states it can carry are the three the list's Requests
  column renders.
  */
    readonly controlFailed?: boolean | undefined;
    readonly refusal?: React.ComponentProps<typeof ControlFailureNotice>["refusal"] | undefined;
    /**
  The revision the canonical catalog was read at.
  
  It is the handle a write is compared against, so the configuration
  control carries it: a write decided on a catalog that has since moved is
  refused rather than applied over the newer catalog.
  */
    readonly revision?: string | null | undefined;
    /**
  The status of the canonical catalog the read came from.
  */
    readonly catalogStatus?: "valid" | "invalid" | "unavailable" | undefined;
    /**
  The Runtime's desired-vs-actual view of the canonical catalog.
  
  The catalog is the configuration this page edits, so the page shows what
  the Runtime observed about it: converged, pending or not observed, with
  the operation history behind it. The Runtime derives it, so the page
  renders the Runtime's verdict rather than deciding one of its own.
  */
    readonly reconciliation?: ReconciliationView | undefined;
    /**
  How the last write to this workspace's configuration ended.
  */
    readonly saveOutcome?: WorkspaceConfigSaveOutcome | undefined;
}

/**
The facts beside one workspace's canonical configuration.

The configuration itself is edited by the control above this grid, so the
grid holds the facts the control does not own: the runtime's own answer
about the workspace is a separate authority from the configuration, and the
panel keeps them apart -- an unobserved workspace is missing evidence
rather than an idle one.
*/
function ConfigPanel({
    workspace,
    observedProjectCatalog
}: {
    readonly workspace: ControlApiWorkspaceRecord;
    readonly observedProjectCatalog: ObservedProjectCatalog;
}): React.JSX.Element {
    const projectId = observedProjectIdForWorkspace(workspace.id, observedProjectCatalog);
    const availabilityBadge = React.createElement(LiveWorkspaceAvailabilityBadge, {
        workspaceId: projectId ?? workspace.id,
        initialAvailability: workspace.runtime,
        requiresExplicitEvidence: projectId !== null
    });
    const requestCell = React.createElement(WorkspaceRequestCell, {
        workspaceId: workspace.id
    });
    return React.createElement(
        DetailGrid,
        { columns: 2, label: "Workspace facts" },
        React.createElement(DetailValue, { label: "Runtime availability" }, availabilityBadge),
        React.createElement(
            DetailValue,
            { label: "Requests (24h)" },
            // The same reading the list row shows, read by the browser and rendered
            // by the same vocabulary, so the two surfaces cannot drift into
            // different words for the same fact.
            React.createElement(WorkspaceRequestTelemetryProvider, {
                projectTargets: [[workspace.id, projectId]],
                children: requestCell
            })
        )
    );
}

export function WorkspaceDetailView({
    workspace,
    observedProjectCatalog = unavailableObservedProjectCatalog(),
    codeGraphSection,
    playtestingGrant,
    playtestingGrantUnavailable,
    controlFailed,
    refusal,
    revision = null,
    catalogStatus = "valid",
    reconciliation,
    saveOutcome
}: WorkspaceDetailViewProperties): React.JSX.Element {
    const projectId = observedProjectIdForWorkspace(workspace.id, observedProjectCatalog);
    // Usage filters by observed physical project, not operator catalog ID.
    // An unmatched workspace must not silently claim a historical repository
    // label's telemetry or another checkout's project.
    const usageHref = observedProjectUsageHref(projectId);
    const usageLink = React.createElement(
        NavigationLink,
        {
            href: usageHref,
            className: ACTION_LINK_CLASS,
            ...(projectId === null && { title: "No folder on this computer matches this workspace." })
        },
        projectId === null ? "View all usage & changes" : "View usage & changes"
    );
    const identityHeader = React.createElement(
        "div",
        null,
        React.createElement("p", { className: ENTITY_EYEBROW_CLASS }, "Workspace"),
        React.createElement(EntityTitle, undefined, workspace.id),
        React.createElement("div", { className: "mt-1" }, usageLink)
    );
    const enablement = React.createElement(WorkspaceEnablementControl, {
        workspace,
        revision,
        catalogStatus,
        returnTo: workspacePath(workspace.id)
    });
    const workspaceConfigBody = React.createElement(
        "div",
        { className: "mt-3 flex flex-col gap-4" },
        React.createElement(WorkspaceConfigForm, {
            workspace,
            revision,
            catalogStatus,
            returnTo: workspacePath(workspace.id)
        }),
        React.createElement(ConfigPanel, { workspace, observedProjectCatalog })
    );
    return React.createElement(
        PageBody,
        { feature: "workspace-detail" },
        React.createElement(
            "section",
            { className: DETAIL_PANEL_CLASS },
            React.createElement("div", { className: "flex flex-wrap items-start justify-between gap-4" }, identityHeader, enablement)
        ),
        controlFailed === true ? React.createElement(ControlFailureNotice, { refusal }) : null,
        React.createElement(
            "section",
            {
                className: DETAIL_PANEL_CLASS,
                "data-section": "workspace-configuration"
            },
            React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Configuration"),
            workspaceConfigSaveNotice(saveOutcome, workspace.id),
            reconciliation === undefined
                ? null
                : React.createElement(ReconciliationPanel, {
                      status: reconciliation.status,
                      history: reconciliation.history
                  }),
            workspaceConfigBody
        ),
        codeGraphSection ?? null,
        React.createElement(WorkspacePlaytestingGrantManager, {
            workspaceId: workspace.id,
            workspaceEnabled: workspace.enabled,
            initialGrant: playtestingGrant ?? null,
            unavailable: playtestingGrantUnavailable
        })
    );
}
