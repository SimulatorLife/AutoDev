import type { WorkspaceRuntimeAvailability } from "../workspaces/types.ts";
import type { ControlApiLiveAgentCounts } from "./runtime.ts";
import type { ControlApiWorkspacesResponse } from "./workspaces.ts";

/**
Resolve a configured workspace's verified physical identity supplied by Runtime.
An ambiguous or unavailable association does not attribute usage or authority.
*/
export function observedProjectIdForWorkspace(workspaceId: string, catalog: ControlApiWorkspacesResponse["observedProjectCatalog"]): string | null {
    if (catalog.status !== "available") return null;
    const matches = catalog.projects.filter((project) => project.configuredWorkspaceIds.includes(workspaceId));
    return matches.length === 1 ? matches[0]!.projectId : null;
}

/**
Resolve a live count for the same identity across Runtime and Console.
*/
export function workspaceAvailabilityForIdentity(
    identity: string,
    liveAgents: ControlApiLiveAgentCounts | null,
    requiresExplicitEvidence: boolean
): WorkspaceRuntimeAvailability {
    if (liveAgents === null) return { status: "not-observed" };
    const count = liveAgents.byWorkspace[identity];
    if (count === undefined && requiresExplicitEvidence) return { status: "not-observed" };
    return { status: "observed", liveAgents: count ?? 0 };
}
