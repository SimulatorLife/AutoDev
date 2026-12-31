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
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

import { compareStrings } from "../shared/sorting.ts";
import {
    declaredDependencies,
    discoverWorkspacePackages,
    isWithin,
    type WorkspaceDependency,
    type WorkspaceDependencyKind,
    type WorkspacePackage,
    workspacePackageAt
} from "./workspace-packages.ts";

const MAX_MANIFEST_BYTES = 256 * 1024;
/**
The most packages one closure may resolve. A checkout larger than this is
reported as truncated rather than as a closure that knows less than it
claims.
*/
const MAX_CLOSURE_PACKAGES = 4096;

/**
A package the installed tree provides.
*/
interface InstalledDependency {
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
    readonly isWorkspacePackage: boolean;
}

/**
A dependency the installed tree does not provide.
*/
interface UnresolvedDependency {
    readonly requestedName: string;
    readonly requirement: string;
    readonly kind: WorkspaceDependencyKind;
    /**
    Whether the manifest itself marks this dependency optional.
    */
    readonly optional: boolean;
    /**
    The package that declares it: a workspace-relative directory for a
    package of the workspace, the physical directory for an installed one.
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
    The installed packages whose own manifest could not be read. Their
    dependencies are unknown, so the closure cannot be complete.
    */
    readonly unreadable: readonly string[];
    /**
    Whether the closure stopped at its package bound before it ran out of
    dependencies. A truncated closure knows less about the tree than it
    claims, so it cannot be complete.
    */
    readonly truncated: boolean;
    /**
    Whether every required dependency resolved and every manifest was
    readable. An incomplete closure cannot verify a coverage: the checkout
    is missing something it declares, or something it declares cannot be
    read.
    */
    readonly complete: boolean;
}

/**
One package the closure still has to look at.
*/
interface ClosureEntry {
    readonly directory: string;
    readonly dependencies: readonly WorkspaceDependency[];
    /**
    The package that declares them: a workspace-relative directory for a
    package of the workspace, the physical directory for an installed one.
    */
    readonly declaredBy: string;
    readonly isWorkspacePackage: boolean;
}

/**
The physical directory a path names, or undefined when it names none.
*/
function physicalDirectory(candidate: string): string | undefined {
    let resolved: string | undefined;
    const entry = lstatSync(candidate, { throwIfNoEntry: false });
    if (entry) {
        try {
            const physical = realpathSync(candidate);
            if (lstatSync(physical).isDirectory()) resolved = physical;
        } catch {
            // A path that cannot be resolved names no installed package.
        }
    }
    return resolved;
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
    let resolved: string | undefined;
    for (;;) {
        if (path.basename(current) !== "node_modules") {
            resolved = physicalDirectory(path.join(current, "node_modules", name));
            if (resolved !== undefined) break;
        }
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
    }
    return resolved;
}

/**
Every `node_modules` directory a package in one of these directories may load
from, in a canonical order. The bases are the ones `resolveInstalledPackage`
looks in.
*/
function lookupDirectories(packageDirectories: readonly string[]): string[] {
    const visited = new Set<string>();
    const lookups: string[] = [];
    for (const directory of packageDirectories) {
        for (let current = directory; !visited.has(current); current = path.dirname(current)) {
            visited.add(current);
            if (path.basename(current) !== "node_modules") lookups.push(path.join(current, "node_modules"));
        }
    }
    return lookups.sort(compareStrings);
}

/**
The names one lookup directory offers and where each of them leads. A scope
is one directory level, even when a package manager links that directory.
Names inside it retain the scope; a link to an unverifiable scope cannot
provide verified command input evidence.
*/
function offeredNames(directory: string, scope?: string): string[][] {
    return readdirSync(directory, { withFileTypes: true })
        .sort((left, right) => compareStrings(left.name, right.name))
        .flatMap((entry) => {
            if (!entry.isSymbolicLink() && !entry.isDirectory()) return [];
            const file = path.join(directory, entry.name);
            const name = scope === undefined ? entry.name : `${scope}/${entry.name}`;
            const identity = entry.isSymbolicLink() ? [name, readlinkSync(file)] : [name];
            if (scope !== undefined || !entry.name.startsWith("@")) return [identity];
            const physical = physicalDirectory(file);
            if (physical === undefined) throw new Error("Cannot verify installed package scope.");
            return [[...identity, physical], ...offeredNames(physical, name)];
        });
}

/**
How the packages in these directories resolve a name: every lookup directory
they reach, with the names it offers and the target of each link.

The set of installed packages does not say this. Two versions of one package
can both be installed while a repair or an interrupted install moves a link
from one to the other, and a package can load a name it never declared
through the store's hoisted links.
*/
export function installedResolution(packageDirectories: readonly string[]): readonly (readonly [string, readonly (readonly string[])[]])[] {
    return lookupDirectories(packageDirectories)
        .filter((directory) => physicalDirectory(directory) !== undefined)
        .map((directory) => [directory, offeredNames(directory)] as const);
}

/**
What an installed package's own manifest says about it: the name and
version it declares, the dependencies it declares, and whether the manifest
could be read at all. One read answers all three.
*/
interface InstalledManifest {
    readonly name: string | null;
    readonly version: string | null;
    readonly dependencies: readonly WorkspaceDependency[];
    readonly readable: boolean;
}

/**
The manifest of one installed package.
*/
function installedManifest(directory: string): InstalledManifest {
    const manifest = path.join(directory, "package.json");
    const entry = lstatSync(manifest, { throwIfNoEntry: false });
    if (!entry || !entry.isFile() || entry.size > MAX_MANIFEST_BYTES) {
        return { name: null, version: null, dependencies: [], readable: false };
    }
    try {
        const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
        const record = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
        return {
            name: typeof record.name === "string" ? record.name : null,
            version: typeof record.version === "string" ? record.version : null,
            dependencies: declaredDependencies(parsed),
            readable: true
        };
    } catch {
        return { name: null, version: null, dependencies: [], readable: false };
    }
}

/**
Whether a resolved package is one of the workspace's own packages.
*/
function isWorkspacePackageDirectory(root: string, directory: string): boolean {
    if (!isWithin(root, directory)) return false;
    return !isWithin(path.join(root, "node_modules"), directory);
}

/**
The entry a resolved package adds to the closure: its own dependencies, and
the identity it is known by.
*/
function resolvedEntry(root: string, directory: string): { readonly entry: ClosureEntry; readonly manifest: InstalledManifest } {
    const isWorkspacePackage = isWorkspacePackageDirectory(root, directory);
    // A workspace package reached through a link declares its own
    // dependencies, and the manager installed its development ones.
    const linked = isWorkspacePackage ? workspacePackageAt(root, path.relative(root, directory)) : null;
    const manifest = linked ? { name: linked.name, version: null, dependencies: linked.dependencies, readable: true } : installedManifest(directory);
    return {
        entry: {
            directory,
            dependencies: manifest.dependencies,
            declaredBy: isWorkspacePackage ? path.relative(root, directory).split(path.sep).join("/") : directory,
            isWorkspacePackage
        },
        manifest
    };
}

/**
The unresolved declaration of one dependency the tree does not provide.
*/
function unresolvedDependency(entry: ClosureEntry, dependency: WorkspaceDependency): UnresolvedDependency {
    return {
        requestedName: dependency.name,
        requirement: dependency.requirement,
        kind: dependency.kind,
        optional: dependency.optional,
        declaredBy: entry.declaredBy
    };
}

/**
Every package the closure resolves, and every declaration it could not.
*/
function collectClosure(
    root: string,
    entries: readonly ClosureEntry[],
    maxPackages: number
): {
    readonly dependencies: Map<string, InstalledDependency>;
    readonly unresolved: UnresolvedDependency[];
    readonly unreadable: string[];
    readonly isTruncated: boolean;
} {
    const dependencies = new Map<string, InstalledDependency>();
    const unresolved: UnresolvedDependency[] = [];
    const unreadable: string[] = [];
    const visited = new Set<string>();
    const queue = [...entries];
    let isTruncated = false;
    while (queue.length > 0) {
        if (dependencies.size >= maxPackages) {
            isTruncated = true;
            break;
        }
        const current = queue.shift();
        if (!current || visited.has(current.directory)) continue;
        visited.add(current.directory);
        for (const dependency of current.dependencies) {
            // The package manager installs a development dependency only for
            // the workspace's own packages, never for the ones it installs.
            if (dependency.kind === "development" && !current.isWorkspacePackage) continue;
            const resolved = resolveInstalledPackage(current.directory, dependency.name);
            if (resolved === undefined) {
                unresolved.push(unresolvedDependency(current, dependency));
                continue;
            }
            if (dependencies.has(resolved)) continue;
            const resolvedPackage = resolvedEntry(root, resolved);
            dependencies.set(resolved, {
                requestedName: dependency.name,
                name: resolvedPackage.manifest.name ?? dependency.name,
                version: resolvedPackage.manifest.version,
                directory: resolved,
                isWorkspacePackage: resolvedPackage.entry.isWorkspacePackage
            });
            if (!resolvedPackage.manifest.readable) unreadable.push(resolved);
            queue.push(resolvedPackage.entry);
        }
    }
    return { dependencies, unresolved, unreadable, isTruncated };
}

/**
The installed dependency closure of a checkout.

The entries are the workspace's own packages unless the caller names them:
a command that runs in one package needs that package's closure, not the
whole checkout's.
*/
export function installedDependencyClosure(
    workspaceRoot: string,
    options: { readonly entries?: readonly WorkspacePackage[]; readonly maxPackages?: number } = {}
): InstalledDependencyClosure {
    const root = realpathSync(workspaceRoot);
    const packages = options.entries ?? discoverWorkspacePackages(root);
    const queue: ClosureEntry[] = packages.map((entry) => ({
        directory: path.join(root, entry.directory),
        dependencies: entry.dependencies,
        declaredBy: entry.directory,
        isWorkspacePackage: true
    }));
    const collected = collectClosure(root, queue, options.maxPackages ?? MAX_CLOSURE_PACKAGES);
    const dependencies = collected.dependencies
        .values()
        .toArray()
        .sort(
            (left, right) =>
                compareStrings(left.name, right.name) ||
                compareStrings(left.version ?? "", right.version ?? "") ||
                compareStrings(left.directory, right.directory)
        );
    const unresolved = [...collected.unresolved].sort(
        (left, right) => compareStrings(left.requestedName, right.requestedName) || compareStrings(left.declaredBy, right.declaredBy)
    );
    const unreadable = [...new Set(collected.unreadable)].sort(compareStrings);
    return {
        dependencies,
        unresolved,
        unreadable,
        truncated: collected.isTruncated,
        complete:
            !collected.isTruncated &&
            unreadable.length === 0 &&
            unresolved.every((entry) => entry.kind !== "required" && (entry.kind !== "peer" || entry.optional))
    };
}
