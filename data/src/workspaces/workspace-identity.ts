import { isGithubWorkspace, type WorkspaceDelivery, workspaceDelivery } from "@simulatorlife/autodev-core";

import { ConfigRepository, type WorkspaceCatalogRead } from "../config/config-repository.ts";
import { isPathWithin, resolveExistingPhysicalDirectory, resolveObservationalPath } from "../files/path-containment.ts";
import { isUserControlledProjectDirectory, physicalProjectDirectoryIdentity, projectIdForIdentity } from "./project-identity.ts";
import {
    nearestRepositoryBoundary,
    readRepositoryCommonDirectory,
    readRepositoryRemoteIds,
    readRepositoryWorkspaceId
} from "./repository-identity.ts";

export interface WorkspaceIdentityOptions {
    readonly repositoryRoot?: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly home?: string;
    readonly workspaceCatalog?: WorkspaceCatalogRead;
}

export interface WorkspaceIdentity {
    readonly workspaceId: string | null;
    readonly repositoryRoot: string;
}

function registeredWorkspaceId(directory: string, catalog: WorkspaceCatalogRead, containingRoot?: string): string | null {
    if (catalog.status !== "valid") return null;
    let containing: { readonly id: string; readonly pathLength: number } | null = null;
    for (const workspace of catalog.workspaces) {
        if (!workspace.localPath) continue;
        const configuredPath = resolveObservationalPath(workspace.localPath);
        if (configuredPath === directory) return workspace.id;
        if (
            (containingRoot === undefined || isPathWithin(containingRoot, configuredPath)) &&
            isPathWithin(configuredPath, directory) &&
            (!containing || configuredPath.length > containing.pathLength)
        ) {
            containing = { id: workspace.id, pathLength: configuredPath.length };
        }
    }
    return containing?.id ?? null;
}

/**
Resolve the canonical workspace from its registered path or repository remote.

The repository root is returned so telemetry can derive a bounded fallback
label without repeating repository discovery.
*/
export function resolveWorkspaceIdentity(workspacePath: string, options: WorkspaceIdentityOptions = {}): WorkspaceIdentity {
    const directory = resolveObservationalPath(workspacePath);
    const { root: repositoryRoot, status: boundaryStatus } = nearestRepositoryBoundary(directory);
    const hasGitBoundary = boundaryStatus !== "absent";
    const catalogOptions = {
        ...(options.environment !== undefined && { environment: options.environment }),
        ...(options.home !== undefined && { home: options.home })
    };

    let catalog: WorkspaceCatalogRead;
    try {
        catalog = options.workspaceCatalog ?? new ConfigRepository(options.repositoryRoot, catalogOptions).readWorkspaceCatalog();
    } catch {
        return { workspaceId: null, repositoryRoot };
    }

    const containingWorkspaceId = registeredWorkspaceId(directory, catalog, hasGitBoundary ? repositoryRoot : undefined);
    if (containingWorkspaceId) return { workspaceId: containingWorkspaceId, repositoryRoot };

    // A registered canonical repository may deliberately have no remote or a
    // different catalog ID. Linked checkouts still report their own execution
    // root and match only a physically verified common Git directory.
    const commonDirectory = readRepositoryCommonDirectory(repositoryRoot);
    if (commonDirectory !== null && catalog.status === "valid") {
        const registered = catalog.workspaces.filter(
            (entry) => entry.localPath !== undefined && readRepositoryCommonDirectory(resolveObservationalPath(entry.localPath)) === commonDirectory
        );
        if (registered.length > 1) return { workspaceId: null, repositoryRoot };
        const project = registered[0];
        if (project) return { workspaceId: project.id, repositoryRoot };
    }

    const remoteWorkspaceId = readRepositoryWorkspaceId(repositoryRoot);
    if (remoteWorkspaceId) return { workspaceId: remoteWorkspaceId, repositoryRoot };

    return { workspaceId: null, repositoryRoot };
}

/**
How finished work leaves this checkout. A linked worktree answers for the
workspace it belongs to. A checkout no catalogue entry covers declares nothing
and delivers locally; a catalogue that is there but cannot be used is an error,
because it may hold a setting nobody can read.
*/
export function readWorkspaceDelivery(workspacePath: string, environment: NodeJS.ProcessEnv): WorkspaceDelivery {
    const workspaceCatalog = new ConfigRepository(undefined, { environment }).readWorkspaceCatalog();
    if (workspaceCatalog.status === "invalid") {
        throw new Error("The workspace catalogue is invalid, so how this workspace delivers its work is unknown.");
    }
    const { workspaceId } = resolveWorkspaceIdentity(workspacePath, { environment, workspaceCatalog });
    return workspaceDelivery(workspaceCatalog.workspaces.find((entry) => entry.id === workspaceId) ?? {});
}

/**
Project display evidence only. A configured GitHub ID is a label for the
same verified physical common Git directory only when it is also a real
local remote alias. Never infer an entitlement or merge unrelated clones.
*/
export function configuredObservedRepositoryIds(catalog: WorkspaceCatalogRead, observedProjectIds: ReadonlySet<string>): ReadonlyMap<string, string> {
    const candidates = new Map<string, Set<string>>();
    if (catalog.status === "valid" && observedProjectIds.size > 0) {
        for (const entry of catalog.workspaces) {
            if (!entry.localPath || !isGithubWorkspace(entry)) continue;
            try {
                const checkout = resolveExistingPhysicalDirectory(entry.localPath);
                const common = readRepositoryCommonDirectory(checkout);
                if (!common || !isUserControlledProjectDirectory(checkout) || !isUserControlledProjectDirectory(common)) continue;
                const projectId = projectIdForIdentity("git", physicalProjectDirectoryIdentity(common));
                if (!observedProjectIds.has(projectId) || !readRepositoryRemoteIds(checkout, "github.com").includes(entry.id)) continue;
                const aliases = candidates.get(projectId) ?? new Set<string>();
                aliases.add(entry.id);
                candidates.set(projectId, aliases);
            } catch {
                // No current, exact physical evidence for this configured label.
            }
        }
    }
    const verified = new Map<string, string>();
    for (const [projectId, aliases] of candidates) {
        const [id] = aliases;
        if (id !== undefined && aliases.size === 1) verified.set(projectId, id);
    }
    return verified;
}
