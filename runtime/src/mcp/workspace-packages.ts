/**
The packages a checkout is made of, and what each of them declares.

A pnpm workspace is a set of directories, each with a manifest, and a root
manifest that aggregates them. Two readers need the same facts: the command
selector, which resolves a call's `workspaces` selector to packages and to
their dependents, and the installed dependency closure, which has to know
which dependencies a checkout may load. Both read the workspace's own
manifests, so this module is their single owner: it discovers the packages
and reports each declared dependency with the kind that decides whether its
absence is a defect.

The kinds follow the package manager's own rules. A dependency in
`dependencies` is required. A dependency in `optionalDependencies` is
optional: a platform that does not need it is not broken by its absence.
A dependency in `peerDependencies` is required unless the manifest's
`peerDependenciesMeta` marks it optional. A dependency in `devDependencies`
is a development dependency: the package manager installs it for the
workspace's own packages, and never for the dependencies it installs.

A workspace whose manifest cannot be read, or whose `pnpm-workspace.yaml`
declares a pattern this module cannot read, is reported as an error rather
than as a smaller workspace: a reader that silently sees fewer packages
would resolve a selector against a workspace it does not understand.
*/
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import { isSafeWorkspaceRelativePath } from "./commands-catalogue.ts";

/**
The root package's own directory, workspace-relative.
*/
export const ROOT_PACKAGE = ".";

const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_WORKSPACE_PACKAGES = 256;

/**
How a dependency is declared, and therefore whether its absence matters.
*/
export type WorkspaceDependencyKind = "required" | "optional" | "peer" | "development";

export interface WorkspaceDependency {
    /**
    The name the dependency is resolved under. An alias keeps the alias,
    because that is the name an importing package uses.
    */
    readonly name: string;
    /**
    The declared range, as the manifest states it. It is reported, never
    interpreted: the installed tree, not the range, says what a command can
    load.
    */
    readonly requirement: string;
    readonly kind: WorkspaceDependencyKind;
    /**
    A peer the manifest marks optional is not required by anyone, and an
    optional dependency is absent by design on the platforms that do not
    need it.
    */
    readonly optional: boolean;
}

export interface WorkspacePackage {
    /**
    Workspace-relative package directory; `.` for the root package.
    */
    readonly directory: string;
    /**
    The package's own name, when its manifest declares one.
    */
    readonly name: string | null;
    /**
    Every dependency the manifest declares, in a canonical order.
    */
    readonly dependencies: readonly WorkspaceDependency[];
}

/**
Why a workspace could not be read.
*/
export type WorkspaceManifestFailure = "manifest_unreadable" | "manifest_invalid" | "workspace_invalid" | "pattern_unsupported" | "too_many_packages";

/**
A workspace this module cannot read. Every reader that needs the workspace
to be complete fails closed on it.
*/
export class WorkspaceManifestError extends Error {
    readonly failure: WorkspaceManifestFailure;

    constructor(failure: WorkspaceManifestFailure, message: string) {
        super(message);
        this.name = "WorkspaceManifestError";
        this.failure = failure;
    }
}

function compareText(left: string, right: string): number {
    if (left === right) return 0;
    return left < right ? -1 : 1;
}

/**
Normalize a workspace-relative path lexically, or null when it is unsafe.
*/
export function normalizeWorkspaceRelativePath(value: string): string | null {
    let normalized = value.replaceAll(/\/{2,}/gu, "/");
    while (normalized.startsWith("./")) normalized = normalized.slice(2);
    while (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
    return isSafeWorkspaceRelativePath(normalized) ? normalized : null;
}

/**
Whether a path is a root or lies below it.
*/
export function isWithin(root: string, candidate: string): boolean {
    return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/**
The manifest of one workspace package, read as text, or null when the
directory holds no manifest.
*/
function readManifest(file: string): string | null {
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return null;
    if (!entry.isFile() || entry.size > MAX_MANIFEST_BYTES) {
        throw new WorkspaceManifestError("manifest_unreadable", "A workspace manifest is not a bounded regular file.");
    }
    return readFileSync(file, "utf8");
}

function recordOf(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function declaredRanges(value: unknown): Record<string, string> {
    const record = recordOf(value);
    const ranges: Record<string, string> = {};
    for (const [name, range] of Object.entries(record)) {
        if (typeof range === "string") ranges[name] = range;
    }
    return ranges;
}

/**
Every dependency one manifest declares, with the kind that decides whether
its absence is a defect.

A name in both `dependencies` and `devDependencies` is a runtime
dependency, and a name in `optionalDependencies` is optional even when
`dependencies` also names it: the optional declaration is the one the
package manager installs under.
*/
export function declaredDependencies(manifest: unknown): readonly WorkspaceDependency[] {
    const record = recordOf(manifest);
    const required = declaredRanges(record.dependencies);
    const optional = declaredRanges(record.optionalDependencies);
    const peers = declaredRanges(record.peerDependencies);
    const development = declaredRanges(record.devDependencies);
    const peerMeta = recordOf(record.peerDependenciesMeta);
    const dependencies = new Map<string, WorkspaceDependency>();
    for (const [name, requirement] of Object.entries(required)) {
        dependencies.set(name, { name, requirement, kind: "required", optional: false });
    }
    for (const [name, requirement] of Object.entries(development)) {
        if (dependencies.has(name)) continue;
        dependencies.set(name, { name, requirement, kind: "development", optional: true });
    }
    for (const [name, requirement] of Object.entries(peers)) {
        const meta = recordOf(peerMeta[name]);
        dependencies.set(name, { name, requirement, kind: "peer", optional: meta.optional === true });
    }
    for (const [name, requirement] of Object.entries(optional)) {
        dependencies.set(name, { name, requirement, kind: "optional", optional: true });
    }
    return dependencies
        .values()
        .toArray()
        .sort((left, right) => compareText(left.name, right.name));
}

/**
One workspace package: its directory, its name and its dependencies.
*/
export function workspacePackageAt(root: string, directory: string): WorkspacePackage | null {
    const text = readManifest(path.join(root, directory, "package.json"));
    if (text === null) return null;
    let manifest: unknown;
    try {
        manifest = JSON.parse(text);
    } catch {
        throw new WorkspaceManifestError("manifest_invalid", "A workspace manifest is not valid JSON.");
    }
    const record = recordOf(manifest);
    const name = typeof record.name === "string" && record.name.length > 0 && record.name.length <= 214 ? record.name : null;
    return { directory, name, dependencies: declaredDependencies(manifest) };
}

/**
The positive `packages` patterns of the workspace's `pnpm-workspace.yaml`.
*/
function declaredPackagePatterns(root: string): readonly string[] {
    const text = readManifest(path.join(root, "pnpm-workspace.yaml"));
    if (text === null) return [];
    let declared: unknown;
    try {
        declared = parseYaml(text, { maxAliasCount: 0 });
    } catch {
        throw new WorkspaceManifestError("workspace_invalid", "The workspace's pnpm-workspace.yaml is not valid YAML.");
    }
    const patterns = recordOf(declared).packages;
    return (Array.isArray(patterns) ? patterns : []).filter((pattern): pattern is string => typeof pattern === "string" && !pattern.startsWith("!"));
}

/**
Whether a directory is a plain directory inside the workspace.
*/
function isPlainDirectory(root: string, directory: string): boolean {
    return (
        normalizeWorkspaceRelativePath(directory) === directory &&
        lstatSync(path.join(root, directory), { throwIfNoEntry: false })?.isDirectory() === true
    );
}

/**
The directories one supported pattern -- a literal directory or `dir/*` --
names.
*/
function patternDirectories(root: string, pattern: string): readonly string[] {
    const isChildren = pattern.endsWith("/*");
    const base = normalizeWorkspaceRelativePath(isChildren ? pattern.slice(0, -2) : pattern);
    if (base === null || base.includes("*")) {
        throw new WorkspaceManifestError("pattern_unsupported", "The workspace declares a package pattern selection does not support.");
    }
    if (!isChildren) return [base];
    if (!isPlainDirectory(root, base)) return [];
    return readdirSync(path.join(root, base), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${base}/${entry.name}`);
}

/**
The workspace's pnpm packages: the root package plus every directory its
`pnpm-workspace.yaml` names literally or as `dir/*`.
*/
export function discoverWorkspacePackages(workspace: string): readonly WorkspacePackage[] {
    const packages = new Map<string, WorkspacePackage>();
    const rootPackage = workspacePackageAt(workspace, ROOT_PACKAGE);
    packages.set(ROOT_PACKAGE, rootPackage ?? { directory: ROOT_PACKAGE, name: null, dependencies: [] });
    for (const pattern of declaredPackagePatterns(workspace)) {
        for (const directory of patternDirectories(workspace, pattern)) {
            const found = isPlainDirectory(workspace, directory) ? workspacePackageAt(workspace, directory) : null;
            if (found) packages.set(directory, found);
            if (packages.size > MAX_WORKSPACE_PACKAGES) {
                throw new WorkspaceManifestError("too_many_packages", "The workspace declares too many packages.");
            }
        }
    }
    return packages
        .values()
        .toArray()
        .sort((left, right) => compareText(left.directory, right.directory));
}
