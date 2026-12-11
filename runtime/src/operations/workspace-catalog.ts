import {
    buildReconciliationView,
    controlApiWorkspacePatchResponseSchema,
    controlApiWorkspacesResponseSchema,
    type ControlApiWorkspacePatchResponse,
    type ControlApiWorkspacesResponse,
    type ControlApiLiveAgentCounts,
    type ReconciliationDiff,
    type ReconciliationEvidence,
    type ReconciliationView,
    workspaceConfigHealth,
    type WorkspaceRuntimeAvailability,
    type WorkspaceCatalogUpdateInput
} from "@simulatorlife/autodev-core";
import {
    ConfigRepository,
    reconcileDiffSummary,
    reconcileDiffWithIdentifier,
    boundReconciliationError,
    updateWorkspaceCatalogEntry,
    type WorkspaceCatalogField,
    type WorkspaceCatalogWrite
} from "@simulatorlife/autodev-data";

import { getOperationHistory, historyForResource, latestAuditEvidence } from "../control-api/operation-audit.ts";
import { readControlApiLiveAgentCounts } from "../control-api/live-agent-source.ts";
import { getDefaultExecutionContract } from "../shared/execution-contract.ts";

export const WORKSPACE_CATALOG_AUDIT_RESOURCE = "/control/workspaces";

export function workspaceCatalogEntryAuditResource(workspaceId: string): string {
    return `${WORKSPACE_CATALOG_AUDIT_RESOURCE}/${workspaceId}`;
}

function workspaceRuntimeAvailability(workspaceId: string, liveAgents: ControlApiLiveAgentCounts | null): WorkspaceRuntimeAvailability {
    if (liveAgents === null) return { status: "not-observed" };
    return {
        status: "observed",
        liveAgents: liveAgents.byWorkspace[workspaceId] ?? 0
    };
}

function workspaceCatalogReconciliation(arguments_: {
    readonly repositoryRoot: string;
    readonly desiredGeneration: string | null;
}): ReconciliationView {
    const resource = WORKSPACE_CATALOG_AUDIT_RESOURCE;
    const latest = latestAuditEvidence(getOperationHistory(resource));
    const observed = new ConfigRepository(arguments_.repositoryRoot).readWorkspaceCatalog();
    const observedGeneration = observed.status === "valid" ? (observed.revision ?? null) : null;
    const evidence: ReconciliationEvidence = {
        desiredGeneration: arguments_.desiredGeneration,
        observedGeneration,
        lastApplyAt: latest?.timestamp ?? null,
        lastObservationAt: observedGeneration === null ? null : new Date().toISOString(),
        lastError: boundReconciliationError(latest?.reason ?? null)
    };
    return buildReconciliationView({
        evidence,
        history: historyForResource(resource),
        hasObservation: observedGeneration !== null,
        restartRequired: false
    });
}

function workspaceConfigDiff(arguments_: {
    readonly changedFields: readonly WorkspaceCatalogField[];
    readonly revision: string;
}): ReconciliationDiff {
    if (arguments_.changedFields.length === 0) {
        return reconcileDiffSummary({
            summary: "Canonical workspace configuration unchanged; the catalog already held these values."
        });
    }
    const labels = arguments_.changedFields.map((field) =>
        field === "enabled" ? "enablement" : field === "baseBranch" ? "base branch" : "role scope"
    );
    return reconcileDiffWithIdentifier({
        summary: `Canonical workspace configuration changed: ${labels.join(", ")}.`,
        identifier: arguments_.revision
    });
}

export function readWorkspaceCatalog(repositoryRoot: string): ControlApiWorkspacesResponse {
    const catalog = new ConfigRepository(repositoryRoot).readWorkspaceCatalog();
    const liveAgents = readControlApiLiveAgentCounts(Date.now());
    const knownRoles = Object.keys(getDefaultExecutionContract().roles ?? {});
    return controlApiWorkspacesResponseSchema.parse({
        schema: "autodev-control-workspaces-v3",
        source: "config/workspaces.json",
        readOnly: false,
        catalogStatus: catalog.status,
        revision: catalog.revision ?? null,
        totalWorkspaces: catalog.status === "valid" ? catalog.workspaces.length : null,
        reconciliation: workspaceCatalogReconciliation({
            repositoryRoot,
            desiredGeneration: catalog.revision ?? null
        }),
        workspaces:
            catalog.status === "valid"
                ? catalog.workspaces.map((workspace) => ({
                      ...workspace,
                      configuration: workspaceConfigHealth(workspace, knownRoles),
                      runtime: workspaceRuntimeAvailability(workspace.id, liveAgents)
                  }))
                : []
    });
}

export function applyWorkspaceCatalogUpdate(repositoryRoot: string, input: WorkspaceCatalogUpdateInput): WorkspaceCatalogWrite {
    const { workspaceId, expectedRevision, ...change } = input;
    return updateWorkspaceCatalogEntry(new ConfigRepository(repositoryRoot).workspaceCatalogPath(), workspaceId, expectedRevision, change);
}

export function workspaceCatalogUpdateResponse(repositoryRoot: string, written: WorkspaceCatalogWrite): ControlApiWorkspacePatchResponse {
    const knownRoles = Object.keys(getDefaultExecutionContract().roles ?? {});
    const liveAgents = readControlApiLiveAgentCounts(Date.now());
    return controlApiWorkspacePatchResponseSchema.parse({
        schema: "autodev-control-workspace-patch-v2",
        id: written.workspace.id,
        revision: written.revision,
        changed: written.changed,
        workspace: {
            ...written.workspace,
            configuration: workspaceConfigHealth(written.workspace, knownRoles),
            runtime: workspaceRuntimeAvailability(written.workspace.id, liveAgents)
        },
        reconciliation: workspaceCatalogReconciliation({
            repositoryRoot,
            desiredGeneration: written.revision
        }),
        diff: workspaceConfigDiff({
            changedFields: written.changedFields,
            revision: written.revision
        })
    });
}
