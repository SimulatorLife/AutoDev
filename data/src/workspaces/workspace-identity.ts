import { isGithubWorkspace, type WorkspaceDelivery, workspaceDelivery } from "@simulatorlife/autodev-core";

import { ConfigRepository, type WorkspaceCatalogRead } from "../config/config-repository.ts";
import { isPathWithin, resolveObservationalPath } from "../files/path-containment.ts";
import { resolveProjectFromCatalog } from "./project-catalog.ts";
import { isUserControlledProjectDirectory, type ProjectIdentity } from "./project-identity.ts";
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
Verified physical presentation mapping. Configured IDs are not permissions
granted to another checkout; GitHub names are verified independently for display.
*/
export function configuredObservedWorkspaceEvidence(
    catalog: WorkspaceCatalogRead,
    observedProjects: readonly ProjectIdentity[]
): ReadonlyMap<string, { readonly workspaceIds: readonly string[]; readonly repositoryLabel?: string }> {
    const candidates = new Map<string, { workspaceIds: Set<string>; aliases: Set<string> }>();
    const observedProjectIds = new Set(observedProjects.map(({ projectId }) => projectId));
    if (catalog.status === "valid" && observedProjectIds.size > 0) {
        for (const entry of catalog.workspaces) {
            if (!entry.localPath) continue;
            try {
                const project = resolveProjectFromCatalog(entry.localPath, observedProjects);
                if (
                    !observedProjectIds.has(project.projectId) ||
                    !isUserControlledProjectDirectory(project.checkoutRoot) ||
                    !isUserControlledProjectDirectory(project.projectRoot)
                )
                    continue;
                const evidence = candidates.get(project.projectId) ?? { workspaceIds: new Set<string>(), aliases: new Set<string>() };
                evidence.workspaceIds.add(entry.id);
                if (
                    isGithubWorkspace(entry) &&
                    project.kind === "git" &&
                    readRepositoryRemoteIds(project.checkoutRoot, "github.com").includes(entry.id)
                ) {
                    evidence.aliases.add(entry.id);
                }
                candidates.set(project.projectId, evidence);
            } catch {
                // No current, exact physical evidence for this configured entry.
            }
        }
    }
    return new Map(
        Array.from(candidates, ([projectId, evidence]) => {
            const [label] = evidence.aliases;
            return [
                projectId,
                {
                    workspaceIds: Array.from(evidence.workspaceIds),
                    ...(label !== undefined && evidence.aliases.size === 1 && { repositoryLabel: label })
                }
            ] as const;
        })
    );
}
