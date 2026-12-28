import type { ControlApiWorkspaceRecord, ControlApiWorkspacesResponse } from "@simulatorlife/autodev-core";

export type ObservedProjectCatalog = ControlApiWorkspacesResponse["observedProjectCatalog"];
export type ObservedProject = ObservedProjectCatalog["projects"][number];
export type ObservedCheckout = ObservedProject["checkouts"][number];

export type ObservedProjectCatalogState = "available" | "available-empty" | "invalid" | "unavailable";

export interface ObservedProjectContextMatch {
    readonly project: ObservedProject;
    readonly checkouts: readonly ObservedCheckout[];
}

export interface ObservedProjectContextResolution {
    readonly catalogState: ObservedProjectCatalogState;
    readonly identityState: "available" | "matched" | "unmatched" | "unobserved";
    readonly matches: readonly ObservedProjectContextMatch[];
}

/**
The observed project catalogue's own state.

An available catalogue with no rows is an observed empty result. Invalid and
unavailable remain separate because neither is evidence that no projects
were observed.
*/
export function observedProjectCatalogState(catalog: ObservedProjectCatalog): ObservedProjectCatalogState {
    if (catalog.status !== "available") return catalog.status;
    return catalog.projects.length === 0 ? "available-empty" : "available";
}

/**
Resolve one exact observed project or checkout identity.

The identity can be a project ID, checkout ID, or checkout root. Repository
identifiers and path basenames are intentionally not considered.
*/
export function resolveObservedProjectContext(catalog: ObservedProjectCatalog, identityValue?: string | null): ObservedProjectContextResolution {
    const catalogState = observedProjectCatalogState(catalog);
    if (catalogState !== "available") {
        return { catalogState, identityState: "available", matches: [] };
    }

    if (identityValue === null) {
        return { catalogState, identityState: "unobserved", matches: [] };
    }
    if (identityValue === undefined || identityValue.length === 0) {
        return {
            catalogState,
            identityState: "available",
            matches: catalog.projects.map((project) => ({ project, checkouts: project.checkouts }))
        };
    }

    const matches = catalog.projects.flatMap((project): ObservedProjectContextMatch[] => {
        const matchingCheckouts = project.checkouts.filter(
            (checkout) => checkout.checkoutId === identityValue || checkout.checkoutRoot === identityValue
        );
        if (project.projectId !== identityValue && matchingCheckouts.length === 0) return [];
        return [{ project, checkouts: project.projectId === identityValue ? project.checkouts : matchingCheckouts }];
    });

    return {
        catalogState,
        identityState: matches.length > 0 ? "matched" : "unmatched",
        matches
    };
}

/**
Return the observed project ID for a configured local workspace only when
its configured path is exactly one observed checkout root.

A path shared by distinct observed projects is ambiguous and does not create
an attribution.
*/
export function observedProjectIdForLocalPath(localPath: string | undefined, catalog: ObservedProjectCatalog): string | null {
    if (localPath === undefined || catalog.status !== "available") return null;

    const projectIds = new Set(
        catalog.projects
            .filter((project) => project.checkouts.some((checkout) => checkout.checkoutRoot === localPath))
            .map((project) => project.projectId)
    );
    return projectIds.size === 1 ? (projectIds.values().next().value ?? null) : null;
}

/**
Map configured workspace IDs to the observed project IDs established by an
exact localPath-to-checkoutRoot match.
*/
export function configuredWorkspaceProjectIds(
    workspaces: readonly Pick<ControlApiWorkspaceRecord, "id" | "localPath">[],
    catalog: ObservedProjectCatalog
): ReadonlyMap<string, string | null> {
    return new Map(workspaces.map((workspace) => [workspace.id, observedProjectIdForLocalPath(workspace.localPath, catalog)]));
}

/**
Build a read-only unavailable catalogue when the Workspaces operation could
not provide its observed-project section.
*/
export function unavailableObservedProjectCatalog(): ObservedProjectCatalog {
    return { readOnly: true, status: "unavailable", projects: [] };
}
