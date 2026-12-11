import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import { ConfigRepository, type WorkspaceCatalogRead } from "../config/config-repository.ts";
import { isPathWithin } from "../files/path-containment.ts";
import { readRepositoryWorkspaceId } from "./repository-identity.ts";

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

function physicalPath(directory: string): string {
    try {
        return realpathSync(directory);
    } catch {
        return path.resolve(directory);
    }
}

function nearestRepositoryRoot(directory: string): string {
    for (let candidate = directory; ; candidate = path.dirname(candidate)) {
        if (existsSync(path.join(candidate, ".git"))) return candidate;
        const parent = path.dirname(candidate);
        if (parent === candidate) return directory;
    }
}

function registeredWorkspaceId(directory: string, catalog: WorkspaceCatalogRead, shouldIncludeParent: boolean): string | null {
    if (catalog.status !== "valid") return null;
    let containing: { readonly id: string; readonly pathLength: number } | null = null;
    for (const workspace of catalog.workspaces) {
        if (!workspace.localPath) continue;
        const configuredPath = physicalPath(workspace.localPath);
        if (configuredPath === directory) return workspace.id;
        if (shouldIncludeParent && isPathWithin(configuredPath, directory) && (!containing || configuredPath.length > containing.pathLength)) {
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
    const directory = physicalPath(workspacePath);
    const repositoryRoot = nearestRepositoryRoot(directory);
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

    const exactWorkspaceId = registeredWorkspaceId(directory, catalog, false);
    if (exactWorkspaceId) return { workspaceId: exactWorkspaceId, repositoryRoot };

    if (repositoryRoot !== directory) {
        const repositoryWorkspaceId = registeredWorkspaceId(repositoryRoot, catalog, false);
        if (repositoryWorkspaceId) return { workspaceId: repositoryWorkspaceId, repositoryRoot };
    }

    const remoteWorkspaceId = readRepositoryWorkspaceId(repositoryRoot);
    if (remoteWorkspaceId) return { workspaceId: remoteWorkspaceId, repositoryRoot };

    return {
        workspaceId: registeredWorkspaceId(directory, catalog, true),
        repositoryRoot
    };
}
