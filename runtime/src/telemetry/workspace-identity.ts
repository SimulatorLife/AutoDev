/**
Resolve the workspace identity the producer may safely attach to telemetry.

The configured workspace catalog owns registered local paths; otherwise a
repository's own Git remote supplies its owner/repository key. When neither
source can identify the workspace, only a bounded directory label is
available. Raw paths never leave this module.
*/
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import { ConfigRepository, readRepositoryWorkspaceId } from "@simulatorlife/autodev-data";
import { isPathWithin } from "@simulatorlife/autodev-data/files";

import { safeAutoDevWorkspaceKey } from "./resource-context/index.ts";

type WorkspaceCatalogRead = ReturnType<ConfigRepository["readWorkspaceCatalog"]>;

export interface WorkspaceIdentityOptions {
    readonly repositoryRoot?: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly home?: string;
    readonly workspaceCatalog?: WorkspaceCatalogRead;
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

function registeredWorkspaceId(
    directory: string,
    catalog: WorkspaceCatalogRead,
    includeParent: boolean
): string | null {
    if (catalog.status !== "valid") return null;
    let containing: { readonly id: string; readonly pathLength: number } | null = null;
    for (const workspace of catalog.workspaces) {
        if (!workspace.localPath) continue;
        const configuredPath = physicalPath(workspace.localPath);
        if (configuredPath === directory) return workspace.id;
        if (includeParent && isPathWithin(configuredPath, directory) && (!containing || configuredPath.length > containing.pathLength)) {
            containing = { id: workspace.id, pathLength: configuredPath.length };
        }
    }
    return containing?.id ?? null;
}

/**
Resolve a canonical workspace ID from the registered local path or Git remote.
*/
export function resolveAutoDevWorkspaceId(workspacePath: string, options: WorkspaceIdentityOptions = {}): string | null {
    const directory = physicalPath(workspacePath);
    const catalogOptions = {
        ...(options.environment !== undefined && { environment: options.environment }),
        ...(options.home !== undefined && { home: options.home })
    };
    const catalog =
        options.workspaceCatalog ??
        new ConfigRepository(options.repositoryRoot, catalogOptions).readWorkspaceCatalog();

    const exactWorkspaceId = registeredWorkspaceId(directory, catalog, false);
    if (exactWorkspaceId) return exactWorkspaceId;

    const repositoryRoot = nearestRepositoryRoot(directory);
    if (repositoryRoot !== directory) {
        const repositoryWorkspaceId = registeredWorkspaceId(repositoryRoot, catalog, false);
        if (repositoryWorkspaceId) return repositoryWorkspaceId;
    }

    const remoteWorkspaceId = readRepositoryWorkspaceId(repositoryRoot);
    if (remoteWorkspaceId) return remoteWorkspaceId;

    return registeredWorkspaceId(directory, catalog, true);
}

/**
Return the canonical workspace ID when it is known; otherwise return a
validated, bounded label derived from the resolved repository directory.
*/
export function workspaceTelemetryKey(workspacePath: string, options: WorkspaceIdentityOptions = {}): string | null {
    try {
        const workspaceId = resolveAutoDevWorkspaceId(workspacePath, options);
        if (workspaceId) return safeAutoDevWorkspaceKey(workspaceId);
    } catch {
        // Workspace enrichment must not stop the operation being observed.
    }

    const label = path.basename(nearestRepositoryRoot(physicalPath(workspacePath)));
    return safeAutoDevWorkspaceKey(label);
}
