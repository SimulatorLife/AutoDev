import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
    buildReconciliationView,
    CONTROL_API_WORKSPACE_CATALOG_REMOVE_SCHEMA_ID,
    CONTROL_API_WORKSPACE_CATALOG_UPSERT_SCHEMA_ID,
    CONTROL_API_WORKSPACES_SCHEMA_ID,
    type ControlApiLiveAgentCounts,
    controlApiWorkspaceCatalogRemoveResponseSchema,
    controlApiWorkspaceCatalogUpsertResponseSchema,
    type ControlApiWorkspacePatchResponse,
    controlApiWorkspacePatchResponseSchema,
    type ControlApiWorkspacesResponse,
    controlApiWorkspacesResponseSchema,
    observedProjectIdForWorkspace,
    type ReconciliationDiff,
    type ReconciliationEvidence,
    type ReconciliationView,
    workspaceAvailabilityForIdentity,
    workspaceCatalogEntryInputSchema,
    workspaceCatalogEntrySchema,
    type WorkspaceCatalogRemoveInput,
    type WorkspaceCatalogUpdateInput,
    type WorkspaceCatalogUpsertInput,
    workspaceConfigHealth,
    type WorkspaceRuntimeAvailability
} from "@simulatorlife/autodev-core";
import {
    boundReconciliationError,
    ConfigRepository,
    configuredObservedWorkspaceEvidence,
    readObservedProjectCatalog,
    reconcileDiffSummary,
    reconcileDiffWithIdentifier,
    removeWorkspaceCatalogEntry,
    updateWorkspaceCatalogEntry,
    upsertWorkspaceCatalogEntry,
    type WorkspaceCatalogEntry,
    type WorkspaceCatalogField,
    type WorkspaceCatalogRead,
    WorkspaceCatalogValidationError,
    type WorkspaceCatalogWrite
} from "@simulatorlife/autodev-data";
import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";

import { readControlApiLiveAgentCounts } from "../control-api/live-agent-source.ts";
import { getOperationHistory, historyForResource, latestAuditEvidence } from "../control-api/operation-audit.ts";
import { parseCommandCatalogueText } from "../mcp/commands-catalogue.ts";
import { detectWorkspaceCommandProfile } from "../mcp/commands-main.ts";
import { getDefaultExecutionContract } from "../shared/execution-contract.ts";

export const WORKSPACE_CATALOG_AUDIT_RESOURCE = "/control/workspaces";

export function workspaceCatalogEntryAuditResource(workspaceId: string): string {
    return `${WORKSPACE_CATALOG_AUDIT_RESOURCE}/${workspaceId}`;
}

function workspaceRuntimeAvailability(
    workspaceId: string,
    liveAgents: ControlApiLiveAgentCounts | null,
    observedCatalog: ControlApiWorkspacesResponse["observedProjectCatalog"]
): WorkspaceRuntimeAvailability {
    const physicalId = observedProjectIdForWorkspace(workspaceId, observedCatalog);
    return workspaceAvailabilityForIdentity(physicalId ?? workspaceId, liveAgents, physicalId !== null);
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

const WORKSPACE_FIELD_LABELS: Readonly<Record<WorkspaceCatalogField, string>> = {
    enabled: "enablement",
    baseBranch: "base branch",
    agentRoles: "role scope",
    delivery: "delivery"
};

function workspaceConfigDiff(arguments_: {
    readonly changedFields: readonly WorkspaceCatalogField[];
    readonly revision: string;
}): ReconciliationDiff {
    if (arguments_.changedFields.length === 0) {
        return reconcileDiffSummary({
            summary: "Canonical workspace configuration unchanged; the catalog already held these values."
        });
    }
    const labels = arguments_.changedFields.map((field) => WORKSPACE_FIELD_LABELS[field]);
    return reconcileDiffWithIdentifier({
        summary: `Canonical workspace configuration changed: ${labels.join(", ")}.`,
        identifier: arguments_.revision
    });
}

function readObservedProjectCatalogResponse(configuredCatalog: WorkspaceCatalogRead): ControlApiWorkspacesResponse["observedProjectCatalog"] {
    let catalog: ReturnType<typeof readObservedProjectCatalog>;
    try {
        catalog = readObservedProjectCatalog();
    } catch {
        return { readOnly: true, status: "unavailable", projects: [] };
    }
    if (catalog.status !== "valid") {
        return { readOnly: true, status: catalog.status, projects: [] };
    }
    const projects = new Map<
        string,
        {
            repositoryIds: Set<string>;
            checkouts: ControlApiWorkspacesResponse["observedProjectCatalog"]["projects"][number]["checkouts"][number][];
        }
    >();
    for (const checkout of catalog.projects) {
        let project = projects.get(checkout.projectId);
        if (!project) {
            project = { repositoryIds: new Set(), checkouts: [] };
            projects.set(checkout.projectId, project);
        }
        if (checkout.remoteRepositoryId) project.repositoryIds.add(checkout.remoteRepositoryId);
        project.checkouts.push({
            checkoutId: checkout.checkoutId,
            checkoutRoot: checkout.checkoutRoot,
            branch: checkout.currentBranch,
            ...(checkout.remoteRepositoryId !== null && { remoteRepositoryId: checkout.remoteRepositoryId }),
            identityKind: checkout.kind
        });
    }
    const collator = new Intl.Collator("en");
    const configuredEvidence = configuredObservedWorkspaceEvidence(configuredCatalog, catalog.projects);
    return {
        readOnly: true,
        status: "available",
        projects: Array.from(projects, ([projectId, project]) => ({
            projectId,
            configuredWorkspaceIds: [...(configuredEvidence.get(projectId)?.workspaceIds ?? [])].sort(collator.compare),
            ...(configuredEvidence.get(projectId)?.repositoryLabel !== undefined && {
                configuredRepositoryId: configuredEvidence.get(projectId)!.repositoryLabel!
            }),
            repositoryIds: Array.from(project.repositoryIds).sort((left, right) => collator.compare(left, right)),
            checkouts: project.checkouts.sort((left, right) => collator.compare(left.checkoutId, right.checkoutId))
        })).sort((left, right) => collator.compare(left.projectId, right.projectId))
    };
}

export function readWorkspaceCatalog(repositoryRoot: string): ControlApiWorkspacesResponse {
    const catalog = new ConfigRepository(repositoryRoot).readWorkspaceCatalog();
    const liveAgents = readControlApiLiveAgentCounts(Date.now());
    const knownRoles = Object.keys(getDefaultExecutionContract().roles ?? {});
    const observedProjectCatalog = readObservedProjectCatalogResponse(catalog);
    return controlApiWorkspacesResponseSchema.parse({
        schema: CONTROL_API_WORKSPACES_SCHEMA_ID,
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
                      runtime: workspaceRuntimeAvailability(workspace.id, liveAgents, observedProjectCatalog)
                  }))
                : [],
        observedProjectCatalog
    });
}

const REMOTE_HEAD_PREFIX = "refs/remotes/origin/";

function workspaceBaseBranch(repositoryRoot: string, localPath: string): string {
    const remoteHead = runCommandSync("git", ["-C", localPath, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], {
        cwd: repositoryRoot,
        stdio: ["ignore", "pipe", "ignore"]
    });
    if (remoteHead.status === 0 && remoteHead.stdout) {
        const reference = String(remoteHead.stdout).trim();
        const branch = reference.startsWith(REMOTE_HEAD_PREFIX) ? reference.slice(REMOTE_HEAD_PREFIX.length) : reference;
        if (branch) return branch;
    }
    const currentBranch = runCommandSync("git", ["-C", localPath, "symbolic-ref", "--quiet", "--short", "HEAD"], {
        cwd: repositoryRoot,
        stdio: ["ignore", "pipe", "ignore"]
    });
    if (currentBranch.status === 0 && currentBranch.stdout) {
        const branch = String(currentBranch.stdout).trim();
        if (branch && branch !== "HEAD") return branch;
    }
    return "main";
}

function workspaceProfiles(repositoryRoot: string, localPath: string): { readonly commandProfile: string; readonly validationProfile: string } {
    const commandsPath = path.join(repositoryRoot, "config", "commands.json");
    if (existsSync(commandsPath)) {
        try {
            const catalogue = parseCommandCatalogueText(readFileSync(commandsPath, "utf8"));
            const commandProfile = detectWorkspaceCommandProfile(localPath, catalogue) ?? "none";
            return {
                commandProfile,
                validationProfile: commandProfile === "autodev" ? "pnpm-monorepo" : commandProfile
            };
        } catch {
            // Fall back to project markers when the command catalog cannot be read.
        }
    }
    if (existsSync(path.join(localPath, "pnpm-lock.yaml"))) return { commandProfile: "pnpm-node", validationProfile: "pnpm-node" };
    if (existsSync(path.join(localPath, "package.json"))) return { commandProfile: "npm-node", validationProfile: "npm-node" };
    if (existsSync(path.join(localPath, "pyproject.toml"))) return { commandProfile: "python-uv", validationProfile: "python-uv" };
    if (existsSync(path.join(localPath, "Cargo.toml"))) return { commandProfile: "rust-cargo", validationProfile: "rust-cargo" };
    if (existsSync(path.join(localPath, "go.mod"))) return { commandProfile: "go", validationProfile: "go" };
    return { commandProfile: "none", validationProfile: "none" };
}

/**
Apply the workspace catalog input defaults shared by discovery and every write
surface. A local path supplies branch and profile defaults; other entries use
the main branch and leave profiles unset.
*/
export function resolveWorkspaceCatalogEntryDefaults(repositoryRoot: string, input: unknown): WorkspaceCatalogEntry {
    const entry = workspaceCatalogEntryInputSchema.parse(input);
    if (entry.localPath !== undefined && !path.isAbsolute(entry.localPath)) {
        throw new WorkspaceCatalogValidationError("Workspace localPath must be a valid absolute path.");
    }
    const detected = entry.localPath === undefined ? undefined : workspaceProfiles(repositoryRoot, entry.localPath);
    const validated = workspaceCatalogEntrySchema.parse({
        ...entry,
        baseBranch: entry.baseBranch ?? (entry.localPath === undefined ? "main" : workspaceBaseBranch(repositoryRoot, entry.localPath)),
        ...(entry.commandProfile === undefined && detected !== undefined && { commandProfile: detected.commandProfile }),
        ...(entry.validationProfile === undefined && detected !== undefined && { validationProfile: detected.validationProfile })
    });
    return {
        id: validated.id,
        baseBranch: validated.baseBranch,
        enabled: validated.enabled,
        agentRoles: validated.agentRoles,
        ...(validated.kind !== undefined && { kind: validated.kind }),
        ...(validated.localPath !== undefined && { localPath: validated.localPath }),
        ...(validated.commandProfile !== undefined && { commandProfile: validated.commandProfile }),
        ...(validated.validationProfile !== undefined && { validationProfile: validated.validationProfile }),
        ...(validated.visibility !== undefined && { visibility: validated.visibility }),
        ...(validated.delivery !== undefined && { delivery: validated.delivery })
    };
}

export function applyWorkspaceCatalogUpdate(repositoryRoot: string, input: WorkspaceCatalogUpdateInput): WorkspaceCatalogWrite {
    const { workspaceId, expectedRevision, ...change } = input;
    return updateWorkspaceCatalogEntry(new ConfigRepository(repositoryRoot).workspaceCatalogPath(), workspaceId, expectedRevision, change);
}

export function applyWorkspaceCatalogUpsert(repositoryRoot: string, input: WorkspaceCatalogUpsertInput) {
    const entry = resolveWorkspaceCatalogEntryDefaults(repositoryRoot, input.entry);
    return upsertWorkspaceCatalogEntry(new ConfigRepository(repositoryRoot).workspaceCatalogPath(), entry, input.expectedRevision);
}

export function applyWorkspaceCatalogRemoval(repositoryRoot: string, input: WorkspaceCatalogRemoveInput) {
    return removeWorkspaceCatalogEntry(new ConfigRepository(repositoryRoot).workspaceCatalogPath(), input.workspaceId, input.expectedRevision);
}

export function workspaceCatalogUpsertResponse(written: ReturnType<typeof applyWorkspaceCatalogUpsert>) {
    return controlApiWorkspaceCatalogUpsertResponseSchema.parse({
        schema: CONTROL_API_WORKSPACE_CATALOG_UPSERT_SCHEMA_ID,
        created: written.created,
        revision: written.revision,
        workspace: written.workspace
    });
}

export function workspaceCatalogRemovalResponse(workspaceId: string, written: ReturnType<typeof applyWorkspaceCatalogRemoval>) {
    return controlApiWorkspaceCatalogRemoveResponseSchema.parse({
        schema: CONTROL_API_WORKSPACE_CATALOG_REMOVE_SCHEMA_ID,
        workspaceId,
        removed: written.removed,
        revision: written.revision
    });
}

export function workspaceCatalogUpdateResponse(repositoryRoot: string, written: WorkspaceCatalogWrite): ControlApiWorkspacePatchResponse {
    const knownRoles = Object.keys(getDefaultExecutionContract().roles ?? {});
    const liveAgents = readControlApiLiveAgentCounts(Date.now());
    const observedCatalog = readObservedProjectCatalogResponse(new ConfigRepository(repositoryRoot).readWorkspaceCatalog());
    return controlApiWorkspacePatchResponseSchema.parse({
        schema: "autodev-control-workspace-patch-v2",
        id: written.workspace.id,
        revision: written.revision,
        changed: written.changed,
        workspace: {
            ...written.workspace,
            configuration: workspaceConfigHealth(written.workspace, knownRoles),
            runtime: workspaceRuntimeAvailability(written.workspace.id, liveAgents, observedCatalog)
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
