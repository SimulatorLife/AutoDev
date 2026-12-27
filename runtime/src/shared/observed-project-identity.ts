/**
Resolve the source-confirmed physical project ID for a selected checkout.

A valid recorded non-Git project can contain the selected path and supply its
stable project identity. If the local observation catalog cannot be read, the
physical path still yields provisional identity without enrollment. This value
is attribution only and never an authorization grant.
*/
import path from "node:path";

import { identifyProject, resolveProjectIdentity } from "@simulatorlife/autodev-data/workspaces";

export function resolveObservedProjectId(selectionPath: string): string | null {
    if (!path.isAbsolute(selectionPath)) return null;
    try {
        return resolveProjectIdentity(selectionPath).projectId;
    } catch {
        try {
            return identifyProject(selectionPath).projectId;
        } catch {
            return null;
        }
    }
}
