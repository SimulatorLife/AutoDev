import type { z } from "zod";

import type { AgentRole } from "../agents/types.ts";
import type { workspaceCatalogStatusSchema, workspaceConfigHealthSchema, workspaceRuntimeAvailabilitySchema } from "../control-api/workspaces.ts";

export type WorkspaceKind = "github" | "local";
/**
How finished work leaves a workspace: committed to the local base branch, or
through a reviewed GitHub pull request from an `autodev/` branch.
*/
export const WORKSPACE_DELIVERIES = ["local", "github-pr"] as const;
export type WorkspaceDelivery = (typeof WORKSPACE_DELIVERIES)[number];

export function isWorkspaceDelivery(value: unknown): value is WorkspaceDelivery {
    return (WORKSPACE_DELIVERIES as readonly unknown[]).includes(value);
}

export type WorkspaceVisibility = "public" | "private" | "local";

/**
Canonical AutoDev workspace/repository configuration.
*/
export interface WorkspaceEntry {
    /**
  Stable workspace key; GitHub `owner/repository`, or `local/<slug>` for local-only workspaces.
  */
    readonly id: string;
    readonly baseBranch: string;
    readonly enabled: boolean;
    /**
  Null means workspace role scope has not been configured.
  */
    readonly agentRoles: readonly AgentRole[] | null;
    readonly kind?: WorkspaceKind;
    readonly localPath?: string;
    readonly commandProfile?: string;
    readonly validationProfile?: string;
    readonly visibility?: WorkspaceVisibility;
    /**
  Absent means `local`; read it through `workspaceDelivery`.
  */
    readonly delivery?: WorkspaceDelivery;
}

export function workspaceKind(workspace: Pick<WorkspaceEntry, "kind">): WorkspaceKind {
    return workspace.kind ?? "github";
}

export function workspaceDelivery(workspace: Pick<WorkspaceEntry, "delivery">): WorkspaceDelivery {
    return workspace.delivery ?? "local";
}

export function isGithubWorkspace(workspace: Pick<WorkspaceEntry, "kind">): boolean {
    return workspaceKind(workspace) === "github";
}

export type WorkspaceCatalogStatus = z.infer<typeof workspaceCatalogStatusSchema>;

/**
Whether one workspace's canonical configuration entry is usable.

The catalog reader validates the *shape* of an entry: a malformed entry
makes the whole catalog invalid. It cannot judge an entry's *meaning*, and
one meaning is judgeable -- a role scope that names a role AutoDev does not
define. Such an entry parses, the catalog reports "valid", and the scope
silently excludes every agent that could ever work in the workspace.
*/
export type WorkspaceConfigHealth = z.infer<typeof workspaceConfigHealthSchema>;

/**
What the runtime currently reports for one workspace.

`not-observed` means the live-agent source or the evidence for a verified
physical workspace's activity is absent. `observed` means the source answered
with a measured count. A configured identity without a physical association
retains the configured-source count semantics, including zero. This is the same
distinction the Agents and Providers surfaces make, and it is the only
honest one: an idle workspace and an unobserved workspace are different
facts.
*/
export type WorkspaceRuntimeAvailability = z.infer<typeof workspaceRuntimeAvailabilitySchema>;

export interface WorkspaceAttribution {
    readonly workspace: string;
    readonly workspaceId?: string;
    readonly isLocal: boolean;
}
