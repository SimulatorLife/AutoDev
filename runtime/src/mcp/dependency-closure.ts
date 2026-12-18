/**
The installed dependency closure of a checkout: every package the checkout's
own packages can actually load, resolved through the installed tree.

A lockfile says what the package manager intended to install. Only the
installed tree says what a command can load: a package resolves a
dependency by name from its own directory, and the manager's layout decides
where that name points. A coverage that claims to observe a checkout's
inputs is therefore only as complete as the closure it resolves, and that
closure has to be read from the tree rather than assumed from a lockfile or
from a selector.

Two absences mean different things. A required dependency that is not
installed leaves the closure incomplete: the checkout cannot run without it,
so no coverage over it can be verified. An optional dependency that is
absent -- a platform binary, a peer a platform does not need -- is not a
defect, and a development dependency of an installed package is not part of
the closure at all, because the package manager never installs it.
*/
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { compareStrings } from "../shared/sorting.ts";
import {
    discoverWorkspacePackages,
    isWithin,
    type WorkspaceDependency,
    type WorkspaceDependencyKind,
    type WorkspacePackage,
    workspacePackageAt
} from "./workspace-packages.ts";

const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_CLOSURE_PACKAGES = 4096;

/**
A package the installed tree provides.
*/
export interface InstalledDependency {
    /**
    The name the dependency was resolved under. An alias keeps its alias,
    because that is the name an importing package uses.
    */
    readonly requestedName: string;
    /**
    The name the installed manifest declares, when it declares one.
    */
    readonly name: string;
    /**
    The installed manifest's version, when it declares one.
    */
    readonly version: string | null;
    /**
    The physical directory of the installed package.
    */
    readonly directory: string;
    /**
    Whether the package is one of the workspace's own packages, reached
    through a link. The package manager installs a workspace package's
    development dependencies, so they are part of the closure.
    */
    readonly workspacePackage: boolean;
}

/**
A dependency the installed tree does not provide.
*/
export interface UnresolvedDependency {
    readonly requestedName: string;
    readonly requirement: string;
    readonly kind: WorkspaceDependencyKind;
    /**
    The workspace-relative directory of the package that declares it.
    */
    readonly declaredBy: string;
}

export interface InstalledDependencyClosure {
    /**
    Every package the closure resolved, in a canonical order.
    */
    readonly dependencies: readonly InstalledDependency[];
    /**
    Every dependency the closure could not resolve.
    */
    readonly unresolved: readonly UnresolvedDependency[];
    /**
    Whether every required dependency resolved. An incomplete closure
    cannot verify a coverage: the checkout is missing something it
    declares.
    */
    readonly complete: boolean;
}

/**
The physical directory of an installed package, or undefined when the name
does not resolve to one.

Resolution follows the rules Node itself applies: a name is looked for in
the requiring package's own `node_modules`, then in each directory above
it, and a directory named `node_modules` is never used as a base itself.
The package manager's layout is what makes this work: a package's
dependencies are linked beside it in the store, so one step upward is
already the dependency's own directory.
*/
function resolveInstalledPackage(fromDirectory: string, name: string): string | undefined {
    let current = fromDirectory;
    for (;;) {
        if (path.basename(current) !== "node_modules") {
            const candidate = path.join(current, "node_modules", name);
            const resolved = physicalDirectory(candidate);
            if (resolved !== undefined) return resolved;
        }
        const parent = path.dirname(current);
        if (parent === current) return undefined;
        current = parent;
    }
}

/**
The physical directory a path names, or undefined when it names none.
*/
function physicalDirectory(candidate: string): string | undefined {
    const entry = lstatSync(candidate, { throwIfNoEntry: false });
    if (!entry) return undefined;
    try {
        const resolved = realpathSync(candidate);
        return lstatSync(resolved).isDirectory() ? resolved : undefined;
    } catch {
        return undefined;
    }
}

/**
The dependencies of an installed package, read from its own manifest.
*/
function installedDependencies(directory: string): readonly WorkspaceDependency[] {
    const manifest = path.join(directory, "package.json");
    const entry = lstatSync(manifest, { throwIfNoEntry: false });
    if (!entry || !entry.isFile() || entry.size > MAX_MANIFEST_BYTES) return [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(manifest, "utf8"));
    } catch {
        return [];
    }
    const record = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    const required = record.dependencies !== null && typeof record.dependencies === "object" ? (record.dependencies as Record<string, string>) : {};
    const optional = record.optionalDependencies !== null && typeof record.optionalDependencies === "object" ? (record.optionalDependencies as Record<string, string>) : {};
    const peers = record.peerDependencies !== null && typeof record.peerDependencies === "object" ? (record.peerDependencies as Record<string, string>) : {};
    const peerMeta = record.peerDependenciesMeta !== null && typeof record.peerDependenciesMeta === "object" ? (record.peerDependenciesMeta as Record<string, { optional?: boolean }>) : {};
    const dependencies: WorkspaceDependency[] = [];
    for (const [name, requirement] of Object.entries(required)) {
        if (typeof requirement !== "string") continue;
        dependencies.push({ name, requirement, kind: "required", optional: false });
    }
    for (const [name, requirement] of Object.entries(peers)) {
        if (typeof requirement !== "string") continue;
        dependencies.push({ name, requirement, kind: "peer", optional: peerMeta[name]?.optional === true });
    }
    for (const [name, requirement] of Object.entries(optional)) {
        if (typeof requirement !== "string") continue;
        dependencies.push({ name, requirement, kind: "optional", optional: true });
    }
    return dependencies;
}

/**
The installed manifest's own name and version.
*/
function installedIdentity(directory: string): { readonly name: string | null; readonly version: string | null } {
    const manifest = path.join(directory, "package.json");
    try {
        const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
        const record = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
        return {
            name: typeof record.name === "string" ? record.name : null,
            version: typeof record.version === "string" ? record.version : null
        };
    } catch {
        return { name: null, version: null };
    }
}

/**
Whether a resolved package is one of the workspace's own packages.
*/
function isWorkspacePackageDirectory(root: string, directory: string): boolean {
    if (!isWithin(root, directory)) return false;
    const modules = path.join(root, "node_modules");
    return !isWithin(modules, directory);
}

/**
The installed dependency closure of a checkout.

The entries are the workspace's own packages unless the caller names them:
a command that runs in one package needs that package's closure, not the
whole checkout's.
*/
export function installedDependencyClosure(workspaceRoot: string, entries?: readonly WorkspacePackage[]): InstalledDependencyClosure {
    const root = realpathSync(workspaceRoot);
    const packages = entries ?? discoverWorkspacePackages(root);
    const dependencies = new Map<string, InstalledDependency>();
    const unresolved: UnresolvedDependency[] = [];
    const visited = new Set<string>();
    const queue: { readonly directory: string; readonly dependencies: readonly WorkspaceDependency[]; readonly declaredBy: string; readonly workspacePackage: boolean }[] = [];
    for (const entry of packages) {
        queue.push({
            directory: path.join(root, entry.directory),
            dependencies: entry.dependencies,
            declaredBy: entry.directory,
            workspacePackage: true
        });
    }
    while (queue.length > 0) {
        const current = queue.shift();
        if (!current || visited.has(current.directory)) continue;
        visited.add(current.directory);
        for (const dependency of current.dependencies) {
            // The package manager installs a development dependency only for
            // the workspace's own packages, never for the ones it installs.
            if (dependency.kind === "development" && !current.workspacePackage) continue;
            const resolved = resolveInstalledPackage(current.directory, dependency.name);
            if (resolved === undefined) {
                unresolved.push({
                    requestedName: dependency.name,
                    requirement: dependency.requirement,
                    kind: dependency.kind,
                    declaredBy: current.declaredBy
                });
                continue;
            }
            if (dependencies.has(resolved)) continue;
            const identity = installedIdentity(resolved);
            const workspacePackage = isWorkspacePackageDirectory(root, resolved);
            dependencies.set(resolved, {
                requestedName: dependency.name,
                name: identity.name ?? dependency.name,
                version: identity.version,
                directory: resolved,
                workspacePackage
            });
            if (dependencies.size > MAX_CLOSURE_PACKAGES) break;
            // A workspace package reached through a link declares its own
            // dependencies, and the manager installed its development ones.
            const linked = workspacePackage ? workspacePackageAt(root, path.relative(root, resolved)) : null;
            queue.push({
                directory: resolved,
                dependencies: linked?.dependencies ?? installedDependencies(resolved),
                declaredBy: current.declaredBy,
                workspacePackage
            });
        }
    }
    const sorted = [...dependencies.values()].sort(
        (left, right) => compareStrings(left.name, right.name) || compareStrings(left.version ?? "", right.version ?? "") || compareStrings(left.directory, right.directory)
    );
    const unresolvedSorted = [...unresolved].sort(
        (left, right) => compareStrings(left.requestedName, right.requestedName) || compareStrings(left.declaredBy, right.declaredBy)
    );
    return {
        dependencies: sorted,
        unresolved: unresolvedSorted,
        complete: !unresolvedSorted.some((entry) => entry.kind === "required" || (entry.kind === "peer" && !entry.optional))
    };
}

/**
The workspace-relative path of an installed package, when it lies inside
the workspace.
*/
function workspaceRelativePath(root: string, directory: string): string | null {
    const relative = path.relative(root, directory);
    if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    return relative.split(path.sep).join("/");
}
