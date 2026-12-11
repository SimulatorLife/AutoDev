import path from "node:path";

import { resolveWorkspaceIdentity, type WorkspaceIdentityOptions } from "../shared/resolve-workspace.ts";
import { safeAutoDevWorkspaceKey as safeAutoDevelopmentWorkspaceKey } from "./resource-context/index.ts";

/**
Return a validated canonical workspace ID, or a bounded repository label.
*/
export function workspaceTelemetryKey(workspacePath: string, options: WorkspaceIdentityOptions = {}): string | null {
    const identity = resolveWorkspaceIdentity(workspacePath, options);
    const canonicalKey = identity.workspaceId === null ? null : safeAutoDevelopmentWorkspaceKey(identity.workspaceId);
    if (canonicalKey) return canonicalKey;
    return safeAutoDevelopmentWorkspaceKey(path.basename(identity.repositoryRoot));
}
