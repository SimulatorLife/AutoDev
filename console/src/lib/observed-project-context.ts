import {
    compareStrings,
    type ControlApiWorkspaceRecord,
    type ControlApiWorkspacesResponse,
    observedProjectIdForWorkspace
} from "@simulatorlife/autodev-core";

export type ObservedProjectCatalog = ControlApiWorkspacesResponse["observedProjectCatalog"];
export type ObservedProject = ObservedProjectCatalog["projects"][number];
type ObservedCheckout = ObservedProject["checkouts"][number];

type ObservedProjectCatalogState = "available" | "available-empty" | "invalid" | "unavailable";

export interface ObservedProjectContextMatch {
    readonly project: ObservedProject;
    readonly checkouts: readonly ObservedCheckout[];
}

export interface ObservedProjectContextResolution {
    readonly catalogState: ObservedProjectCatalogState;
    readonly identityState: "matched" | "unmatched" | "unobserved";
    readonly matches: readonly ObservedProjectContextMatch[];
}

/**
The observed project catalogue's own state.

An available catalogue with no rows is an observed empty result. Invalid and
unavailable remain separate because neither is evidence that no projects
were observed.
*/
function observedProjectCatalogState(catalog: ObservedProjectCatalog): ObservedProjectCatalogState {
    if (catalog.status !== "available") return catalog.status;
    return catalog.projects.length === 0 ? "available-empty" : "available";
}

/**
Resolve one exact observed project or checkout identity.

The identity can be a project ID, checkout ID, or checkout root. Repository
identifiers and path basenames are intentionally not considered.
*/
export function resolveObservedProjectContext(
    catalog: ObservedProjectCatalog,
    identityValue: string | null | undefined
): ObservedProjectContextResolution {
    const catalogState = observedProjectCatalogState(catalog);
    if (catalogState !== "available") {
        return { catalogState, identityState: "unobserved", matches: [] };
    }

    if (!identityValue) return { catalogState, identityState: "unobserved", matches: [] };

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

export function configuredWorkspaceProjectIds(
    workspaces: readonly Pick<ControlApiWorkspaceRecord, "id">[],
    catalog: ObservedProjectCatalog
): ReadonlyMap<string, string | null> {
    return new Map(workspaces.map((workspace) => [workspace.id, observedProjectIdForWorkspace(workspace.id, catalog)]));
}

/**
Build a read-only unavailable catalogue when the Workspaces operation could
not provide its observed-project section.
*/
export function unavailableObservedProjectCatalog(): ObservedProjectCatalog {
    return { readOnly: true, status: "unavailable", projects: [] };
}

/**
A configured authority may share a row only through its verified physical identity.
Multiple configured aliases of one physical project retain every control.
Observed-only rows are not configuration entries or authority grants.
*/
export interface WorkspaceDisplayRow {
    readonly key: string;
    readonly project: ObservedProjectCatalog["projects"][number] | null;
    readonly configured: readonly ControlApiWorkspaceRecord[];
}

export function workspaceDisplayRows(
    workspaces: readonly ControlApiWorkspaceRecord[],
    catalog: ObservedProjectCatalog
): readonly WorkspaceDisplayRow[] {
    const projectIds = configuredWorkspaceProjectIds(workspaces, catalog);
    const projects = catalog.status === "available" ? catalog.projects : [];
    return [
        ...projects.map((project) => ({
            key: project.projectId,
            project,
            configured: workspaces.filter((workspace) => projectIds.get(workspace.id) === project.projectId)
        })),
        ...workspaces
            .filter((workspace) => projectIds.get(workspace.id) === null)
            .map((workspace) => ({
                key: workspace.id,
                project: null,
                configured: [workspace]
            }))
    ];
}

/**
Human-facing name from verified workspace identity only. Remote names are
display labels, never matching keys; linked checkouts share one project ID.
*/
export function workspaceDisplayLabel(project: ObservedProject): string {
    return (
        project.configuredRepositoryId ??
        (project.repositoryIds.length === 1 ? project.repositoryIds[0]! : (project.checkouts[0]?.checkoutRoot ?? "Unnamed workspace"))
    );
}

export const UNKNOWN_WORKSPACE_LABEL = "Unknown workspace";

const PHYSICAL_WORKSPACE_ID_PATTERN = /^project-[0-9a-f]+$/u;

/**
Whether a record names a workspace only by the ID derived from its directory.
*/
export function isPhysicalWorkspaceId(recorded: string): boolean {
    return PHYSICAL_WORKSPACE_ID_PATTERN.test(recorded);
}

/**
The name of the workspace one recorded session worked in.

A session records a label or a path rather than the ID the metrics use, so
a record that matches no known workspace keeps its own words. Only a bare
physical ID has no words worth keeping.
*/
export function recordedWorkspaceLabel(catalog: ObservedProjectCatalog, recorded: string): string {
    const { matches } = resolveObservedProjectContext(catalog, recorded);
    if (matches.length === 1) return workspaceDisplayLabel(matches[0]!.project);
    return isPhysicalWorkspaceId(recorded) ? UNKNOWN_WORKSPACE_LABEL : recorded;
}

export interface WorkspaceIdentityLabel {
    readonly label: string;
    readonly identified: boolean;
}

/**
Preserve exact metric/filter IDs while resolving names. Unknown IDs are
distinguishable in the current view without displaying raw physical hashes
or guessing repository ownership from a historical name.
*/
export function workspaceIdentityLabels(catalog: ObservedProjectCatalog, identities: readonly string[]): ReadonlyMap<string, WorkspaceIdentityLabel> {
    const projects = catalog.status === "available" ? catalog.projects : [];
    const byId = new Map<string, ObservedProject>();
    const duplicates = new Set<string>();
    for (const project of projects) {
        if (byId.has(project.projectId)) duplicates.add(project.projectId);
        byId.set(project.projectId, project);
    }
    for (const duplicate of duplicates) byId.delete(duplicate);
    const labelCounts = new Map<string, number>();
    for (const project of projects) {
        const label = workspaceDisplayLabel(project);
        labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }
    const keys = [...new Set(identities)].sort(compareStrings);
    const unknown = keys.filter((id) => id.trim().length > 0 && !byId.has(id));
    const labels = keys.map((id): readonly [string, WorkspaceIdentityLabel] => {
        const project = byId.get(id);
        if (project !== undefined) {
            const name = workspaceDisplayLabel(project);
            const label =
                (labelCounts.get(name) ?? 0) > 1 && project.checkouts[0] !== undefined ? `${name} · ${project.checkouts[0].checkoutRoot}` : name;
            return [id, { label, identified: true }];
        }
        return [
            id,
            {
                label:
                    id.trim().length === 0
                        ? "Not attributed"
                        : unknown.length === 1
                          ? UNKNOWN_WORKSPACE_LABEL
                          : `${UNKNOWN_WORKSPACE_LABEL} ${unknown.indexOf(id) + 1}`,
                identified: false
            }
        ];
    });
    const counts = new Map<string, number>();
    for (const [, value] of labels) counts.set(value.label, (counts.get(value.label) ?? 0) + 1);
    const occurrences = new Map<string, number>();
    return new Map(
        labels.map(([id, value]) => {
            const ordinal = (occurrences.get(value.label) ?? 0) + 1;
            occurrences.set(value.label, ordinal);
            return [id, (counts.get(value.label) ?? 0) > 1 ? { ...value, label: `${value.label} (${ordinal})` } : value] as const;
        })
    );
}
