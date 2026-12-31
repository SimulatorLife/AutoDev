import type { Metadata } from "next";
import React from "react";

import { runtimeLiveProjectionFromRead } from "../../src/components/runtime-live/runtime-live-projection.ts";
import { RuntimeLiveProjectionProvider } from "../../src/components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { ResourceUnavailable } from "../../src/components/status/ResourceUnavailable.ts";
import { workspaceSaveOutcomeFromQuery } from "../../src/features/workspaces/config.ts";
import { type WorkspaceApprovalLookup, WorkspacesView } from "../../src/features/workspaces/WorkspacesView.ts";
import { workspaceDisplayRows } from "../../src/lib/observed-project-context.ts";
import { editorBaseRevisionFromQuery } from "../../src/lib/server/canonical-source.ts";
import { type ControlApiConfig, controlApiFailureCode, fetchWorkspacePlaytestingGrant, fetchWorkspaces } from "../../src/lib/server/control-api.ts";
import { readRuntimeLiveProjection } from "../../src/lib/server/runtime-live-projection.ts";
import { ConsolePageShell, controlApiCredentialUnavailable, readNodeContext } from "../_console.ts";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
    title: "Workspaces"
};

function firstSearchParameter(raw: string | string[] | undefined): string | undefined {
    return Array.isArray(raw) ? raw[0] : raw;
}

/**
Each configured workspace's Playtesting grant, read independently per workspace because the Control API answers this fact
per workspace rather than embedding it in the catalog read above. A
workspace whose read failed is kept distinct (`"unavailable"`) from one
the Control API confirmed has no grant (null): one is missing
evidence, the other is an observed absence.
*/
async function readApprovals(workspaceIds: readonly string[], config: ControlApiConfig): Promise<WorkspaceApprovalLookup> {
    const entries = await Promise.all(
        workspaceIds.map(async (workspaceId) => {
            const result = await fetchWorkspacePlaytestingGrant(workspaceId, config);
            return [workspaceId, result.kind === "ok" ? result.data.grant : ("unavailable" as const)] as const;
        })
    );
    return new Map(entries);
}

export default async function WorkspacesPage({
    searchParams
}: {
    readonly searchParams?: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
    const resolvedSearchParameters = searchParams ? await searchParams : ({} as Record<string, string | string[] | undefined>);
    const { section, config } = readNodeContext("/workspaces");
    if (!config) {
        return React.createElement(ConsolePageShell, { section }, controlApiCredentialUnavailable("workspace configuration"));
    }
    // The workspace catalogue and the Runtime's live projection are read
    // together: the catalogue carries each workspace's availability as the
    // Runtime last published it, and the projection is what the browser
    // polls to keep that availability current.
    const [result, liveProjectionResult] = await Promise.all([fetchWorkspaces(config), readRuntimeLiveProjection(config)]);
    if (result.kind !== "ok") {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: "Workspaces could not be loaded",
                code: controlApiFailureCode(result),
                message: result.message
            })
        );
    }
    const workspaces = result.data.workspaces;
    const workspaceIds = workspaces.map((workspace) => workspace.id);
    // The Usage read is not here at all. It is a twenty-four hour telemetry
    // aggregation, it is the most expensive read the Console makes, and it
    // answers a question about the rows rather than about the page: the
    // browser reads it once for the whole table and the rows fill in when it
    // answers. The page itself is about the workspace catalogue, and the
    // Control API answers that in milliseconds.
    const approvals = await readApprovals(workspaceIds, config);
    const saveOutcome = workspaceSaveOutcomeFromQuery(resolvedSearchParameters.save);
    // A refused write leaves the control based on the revision it was filled
    // from, so the operator's edit is not silently paired with a catalog that
    // has since moved.
    const basedOn = editorBaseRevisionFromQuery(resolvedSearchParameters.based);
    // The workspace the last write was about. It is resolved against the
    // declared workspaces rather than taken on trust: a query value that names
    // a workspace this target does not declare is not a workspace, and the
    // notice then says what it can without it.
    const savedWorkspace = workspaces.find((workspace) => workspace.id === firstSearchParameter(resolvedSearchParameters.workspace))?.id;
    // The configured catalogue and the observed projects are two separate
    // reads of one response. A configured catalogue that could not be read
    // is a fact about the configuration and says nothing about what was
    // observed, so the failure replaces the configured table and the
    // observed projects are still rendered beside it.
    const catalogFailure =
        result.data.catalogStatus === "valid"
            ? undefined
            : {
                  title: result.data.catalogStatus === "invalid" ? "Workspace configuration is invalid" : "Workspace configuration is unavailable",
                  code: result.data.catalogStatus === "invalid" ? "autodev_workspace_catalog_invalid" : "autodev_workspace_catalog_unavailable",
                  message:
                      result.data.catalogStatus === "invalid"
                          ? "The workspace source could not be validated; no workspace count is inferred."
                          : "The workspace source is missing or unreadable; no workspace count is inferred."
              };
    const workspacesView = React.createElement(WorkspacesView, {
        workspaces,
        approvals,
        revision: basedOn ?? result.data.revision,
        catalogStatus: result.data.catalogStatus,
        ...(catalogFailure !== undefined && { catalogFailure }),
        observedProjectCatalog: result.data.observedProjectCatalog,
        reconciliation: result.data.reconciliation,
        ...(saveOutcome !== undefined && { saveOutcome }),
        ...(savedWorkspace !== undefined && { savedWorkspace })
    });
    return React.createElement(
        ConsolePageShell,
        {
            section,
            // A count is published for a catalogue that was read. A count of
            // zero drawn from a catalogue nobody read is a count, and it
            // would say the operator has no workspaces.
            counts:
                result.data.catalogStatus === "valid" && result.data.observedProjectCatalog.status === "available"
                    ? { Workspaces: workspaceDisplayRows(workspaces, result.data.observedProjectCatalog).length }
                    : undefined
        },
        React.createElement(
            RuntimeLiveProjectionProvider,
            { initial: liveProjectionResult.kind === "ok" ? runtimeLiveProjectionFromRead(liveProjectionResult.read) : undefined },
            workspacesView
        )
    );
}
