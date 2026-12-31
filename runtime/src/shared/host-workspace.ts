import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

import { type ConfigRepository, readWorkspaceCatalogFile, type WorkspaceCatalogEntry } from "@simulatorlife/autodev-data";
import { isPathWithin, resolvePathWithExistingAncestor } from "@simulatorlife/autodev-data/files";

/**
A host configuration file, unless the workspace could have written it. What a
workspace may do is granted by the host's configuration; repository metadata
and observed workspace identity never grant it. The editable checkout is not
allowed to supply its own catalog or consumer authority, through either a
lexical or physical path.
*/
export function resolveHostConfigPath(file: string, workspace: string): string | null {
    try {
        const physical = resolvePathWithExistingAncestor(file);
        if (isPathWithin(workspace, path.resolve(file)) || isPathWithin(workspace, physical)) return null;
        const info = lstatSync(file, { throwIfNoEntry: false });
        return !info || (info.isFile() && info.nlink === 1) ? physical : null;
    } catch {
        return null;
    }
}

/**
The host catalogue's entry for exactly this physical checkout, or null when it
has none. More than one entry is refused rather than chosen between.
*/
export function findHostWorkspace(workspace: string, configRepository: ConfigRepository): WorkspaceCatalogEntry | null {
    const catalogPath = resolveHostConfigPath(configRepository.workspaceCatalogPath(), workspace);
    const catalog = catalogPath ? readWorkspaceCatalogFile(catalogPath) : null;
    if (catalog?.status !== "valid") return null;
    const [match, ...others] = catalog.workspaces.filter(({ localPath }) => {
        if (!localPath) return false;
        try {
            return realpathSync(localPath) === workspace;
        } catch {
            return false;
        }
    });
    if (others.length > 0) throw new Error("The checkout matches more than one host workspace entitlement.");
    return match ?? null;
}
