/**
Command-aware workspace input coverage, derived from the same package graph
that the Commands selector resolves.

A partial input set is useful only when the exact set is also enforced by the
command's Seatbelt read roots. This module derives both the observable roots
and the installed dependency closure; callers fall back to the whole workspace
when the closure or the shared workspace inputs cannot be established.
*/
import { type Dirent, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { sha256Hex } from "../shared/secure-digest.ts";
import { compareStrings } from "../shared/sorting.ts";
import { type CommandInputCoverage, type ExcludedInput } from "./commands-catalogue.ts";
import { commandSandboxReadRoots } from "./commands-execution.ts";
import { installedDependencyClosure, installedResolution } from "./dependency-closure.ts";
import { discoverWorkspacePackages, isWithin, type WorkspacePackage } from "./workspace-packages.ts";

const MAX_COMMAND_COVERAGE_ROOTS = 2048;
const MAX_COMMAND_COVERAGE_PATH_BYTES = 128 * 1024;
const MAX_SHARED_ROOT_ENTRIES = 20_000;
const NON_SHARED_PACKAGE_DIRECTORIES = new Set([
    "build",
    "dist",
    "docs",
    "examples",
    "fixtures",
    "lib",
    "node_modules",
    "src",
    "test",
    "tests",
    "types",
    "__tests__"
]);
export interface CommandAwareInputCoveragePlan {
    readonly coverage: CommandInputCoverage;
    /**
    Physical workspace and installed dependency roots enforced by Seatbelt.
    */
    readonly workspaceReadRoots: readonly string[];
}

interface WorkspaceRootCollection {
    readonly packageDirectories: readonly string[];
    readonly packageByDirectory: ReadonlyMap<string, WorkspacePackage>;
    readonly includedPackages: ReadonlySet<string>;
    readonly excluded: readonly ExcludedInput[];
    readonly roots: string[];
    inspectedEntries: number;
}

interface SelectedDependencyCoverage {
    readonly workspaces: readonly string[];
    readonly closure: ReturnType<typeof installedDependencyClosure>;
    readonly includedPackages: ReadonlySet<string>;
}

function canonicalPaths(paths: readonly string[]): string[] {
    const sorted = [...new Set(paths)].sort((left, right) => {
        const depth = left.split(path.sep).length - right.split(path.sep).length;
        return depth || compareStrings(left, right);
    });
    const kept: string[] = [];
    for (const candidate of sorted) {
        if (kept.every((parent) => !isWithin(parent, candidate))) kept.push(candidate);
    }
    return kept.sort(compareStrings);
}

function relativePath(workspace: string, absolute: string): string {
    const relative = path.relative(workspace, absolute);
    return relative === "" ? "." : relative.split(path.sep).join("/");
}

function isExcluded(relative: string, excluded: readonly ExcludedInput[]): boolean {
    return excluded.some((entry) => relative === entry.path || relative.startsWith(`${entry.path}/`));
}

function hasExcludedDescendant(relative: string, excluded: readonly ExcludedInput[]): boolean {
    const prefix = relative === "." ? "" : `${relative}/`;
    return excluded.some((entry) => entry.path.startsWith(prefix) && entry.path !== relative);
}

/**
Whether an entry of a package the command did not select belongs to that
package alone. Anything else, such as a compiler or linter configuration, may
be read on behalf of a selected package.
*/
function isPackageOwnContent(entry: Dirent): boolean {
    return entry.isDirectory() && NON_SHARED_PACKAGE_DIRECTORIES.has(entry.name);
}

function canConsumeRootEntry(state: WorkspaceRootCollection): boolean {
    state.inspectedEntries++;
    return state.inspectedEntries <= MAX_SHARED_ROOT_ENTRIES;
}

function hasOverlappingPackageDirectories(packageDirectories: readonly string[]): boolean {
    const previous: string[] = [];
    for (const directory of packageDirectories) {
        if (previous.some((candidate) => isWithin(candidate, directory) || isWithin(directory, candidate))) return true;
        previous.push(directory);
    }
    return false;
}

function canCollectPnpmStateRoots(state: WorkspaceRootCollection, directory: string, relative: string): boolean {
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
        if (!canConsumeRootEntry(state)) return false;
        if (entry.isFile()) state.roots.push(`${relative}/${entry.name}`);
    }
    return true;
}

function canAddNodeModulesEntry(state: WorkspaceRootCollection, directory: string, relative: string, entry: Dirent): boolean {
    const entryPath = path.join(directory, entry.name);
    const entryRelative = `${relative}/${entry.name}`;
    if (entry.name === ".bin") {
        const binStat = lstatSync(entryPath, { throwIfNoEntry: false });
        if (!binStat || binStat.isSymbolicLink() || !binStat.isDirectory()) return false;
        state.roots.push(entryRelative);
        return true;
    }
    if (entry.name === ".pnpm" && entry.isDirectory()) return canCollectPnpmStateRoots(state, entryPath, entryRelative);
    if (entry.isFile()) {
        state.roots.push(entryRelative);
        return true;
    }
    return entry.isDirectory() || entry.isSymbolicLink();
}

function canCollectNodeModulesRoots(state: WorkspaceRootCollection, directory: string, relative: string): boolean {
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isSymbolicLink()) return true;
    if (!stat.isDirectory()) return false;
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
        if (!canConsumeRootEntry(state) || !canAddNodeModulesEntry(state, directory, relative, entry)) return false;
    }
    return true;
}

function canCoverWorkspacePackage(state: WorkspaceRootCollection, absolute: string, relative: string): boolean {
    const manifest = path.join(absolute, "package.json");
    const manifestStat = lstatSync(manifest, { throwIfNoEntry: false });
    if (!manifestStat?.isFile()) return false;
    if (state.includedPackages.has(relative)) {
        const physical = realpathSync(absolute);
        if (physical !== absolute || !lstatSync(physical).isDirectory()) return false;
        state.roots.push(relative);
        return true;
    }

    const entries = readdirSync(absolute, { withFileTypes: true });
    for (const entry of entries) {
        if (!canConsumeRootEntry(state)) return false;
        const entryRelative = `${relative}/${entry.name}`;
        if (isPackageOwnContent(entry) || isExcluded(entryRelative, state.excluded)) continue;
        // What a link or a special file leads to is not established here.
        if (!entry.isFile() && !entry.isDirectory()) return false;
        state.roots.push(entryRelative);
    }
    return true;
}

function hasPackageBelow(packageDirectories: readonly string[], relative: string): boolean {
    return packageDirectories.some((candidate) => candidate.startsWith(`${relative}/`));
}

function canVisitWorkspaceEntry(state: WorkspaceRootCollection, directory: string, relativeDirectory: string, entry: Dirent): boolean {
    if (!canConsumeRootEntry(state)) return false;
    const relative = relativeDirectory === "." ? entry.name : `${relativeDirectory}/${entry.name}`;
    if (isExcluded(relative, state.excluded)) return true;
    const absolute = path.join(directory, entry.name);
    if (entry.name === "node_modules") return canCollectNodeModulesRoots(state, absolute, relative);
    if (state.packageByDirectory.has(relative)) return canCoverWorkspacePackage(state, absolute, relative);
    if (entry.isSymbolicLink()) return false;

    const shouldTraverse = hasPackageBelow(state.packageDirectories, relative) || hasExcludedDescendant(relative, state.excluded);
    if (shouldTraverse) return entry.isDirectory() && canWalkWorkspaceDirectory(state, absolute, relative);
    if (!entry.isDirectory() && !entry.isFile()) return false;
    state.roots.push(relative);
    return true;
}

function canWalkWorkspaceDirectory(state: WorkspaceRootCollection, directory: string, relative: string): boolean {
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
        if (!canVisitWorkspaceEntry(state, directory, relative, entry)) return false;
    }
    return true;
}

function collectWorkspaceRoots(
    workspace: string,
    packages: readonly WorkspacePackage[],
    includedPackages: ReadonlySet<string>,
    excluded: readonly ExcludedInput[]
): string[] | null {
    const packageDirectories = packages.map((entry) => entry.directory).filter((entry) => entry !== ".");
    if (hasOverlappingPackageDirectories(packageDirectories)) return null;
    const packageByDirectory = new Map(packages.map((entry) => [entry.directory, entry]));
    const state: WorkspaceRootCollection = {
        packageDirectories,
        packageByDirectory,
        includedPackages,
        excluded,
        roots: [],
        inspectedEntries: 0
    };
    const gitPath = path.join(workspace, ".git");
    const gitEntry = lstatSync(gitPath, { throwIfNoEntry: false });
    if (gitEntry && (!gitEntry.isDirectory() || gitEntry.isSymbolicLink())) return null;
    if (!canWalkWorkspaceDirectory(state, workspace, ".")) return null;
    return canonicalPaths(state.roots.map((relative) => path.resolve(workspace, relative)));
}

function resolveSelectedDependencyCoverage(
    workspace: string,
    selectedWorkspaces: readonly string[],
    packages: readonly WorkspacePackage[]
): SelectedDependencyCoverage | null {
    const normalizedWorkspaces = [...new Set(selectedWorkspaces)].sort(compareStrings);
    if (normalizedWorkspaces.length !== selectedWorkspaces.length) return null;
    const packageByDirectory = new Map(packages.map((entry) => [entry.directory, entry]));
    const selectedPackages = normalizedWorkspaces.map((directory) => packageByDirectory.get(directory));
    const validSelectedPackages = selectedPackages.filter((entry): entry is WorkspacePackage => entry !== undefined);
    if (validSelectedPackages.length !== normalizedWorkspaces.length) return null;

    const rootPackage = packageByDirectory.get(".");
    const closureEntries = [...(rootPackage ? [rootPackage] : []), ...validSelectedPackages];
    const closure = installedDependencyClosure(workspace, { entries: closureEntries });
    if (!closure.complete) return null;

    const includedPackages = new Set(normalizedWorkspaces);
    for (const dependency of closure.dependencies) {
        if (!dependency.isWorkspacePackage) continue;
        const relative = relativePath(workspace, dependency.directory);
        if (relative === ".") return null;
        includedPackages.add(relative);
    }
    return { workspaces: normalizedWorkspaces, closure, includedPackages };
}

function addInstalledDependencyRoots(workspace: string, closure: SelectedDependencyCoverage["closure"], workspaceRoots: string[]): string[] | null {
    const externalRoots: string[] = [];
    for (const dependency of closure.dependencies) {
        if (dependency.isWorkspacePackage) continue;
        const physical = realpathSync(dependency.directory);
        if (!statSync(physical).isDirectory() || physical === path.parse(physical).root || isWithin(physical, workspace)) return null;
        if (isWithin(workspace, physical)) workspaceRoots.push(relativePath(workspace, physical));
        else externalRoots.push(physical);
    }
    return externalRoots;
}

/**
The identity of the installed dependency generation: which packages are
installed, what is missing, and which of them each name leads to.
*/
function dependencyClosureIdentity(workspace: string, { closure, includedPackages }: SelectedDependencyCoverage): string {
    const packageDirectories = [
        workspace,
        ...Array.from(includedPackages, (directory) => path.join(workspace, directory)),
        ...closure.dependencies.map((entry) => entry.directory)
    ];
    return sha256Hex(
        JSON.stringify({
            resolution: installedResolution(packageDirectories),
            dependencies: closure.dependencies.map((entry) => [
                entry.requestedName,
                entry.name,
                entry.version,
                entry.directory,
                entry.isWorkspacePackage
            ]),
            unresolved: closure.unresolved,
            unreadable: closure.unreadable,
            truncated: closure.truncated,
            complete: closure.complete
        })
    );
}

/**
Build a partial workspace read boundary from normalized package directories.

All workspace package manifests, every package's own configuration and every
non-package shared workspace path remain inputs. Only the source, tests and
output of unselected packages are omitted, and only after
the selected packages' installed transitive dependency closure is complete.
*/
export function commandAwareInputCoverage(
    workspaceRoot: string,
    selectedWorkspaces: readonly string[],
    excluded: readonly ExcludedInput[],
    toolchainRoots: readonly string[]
): CommandAwareInputCoveragePlan | null {
    try {
        const workspace = realpathSync(workspaceRoot);
        if (
            workspace !== workspaceRoot ||
            selectedWorkspaces.length === 0 ||
            selectedWorkspaces.includes(".") ||
            excluded.some((entry) => entry.kind !== "isolated")
        ) {
            return null;
        }
        const packages = discoverWorkspacePackages(workspace);
        const selected = resolveSelectedDependencyCoverage(workspace, selectedWorkspaces, packages);
        if (!selected) return null;

        const workspaceRoots = collectWorkspaceRoots(workspace, packages, selected.includedPackages, excluded);
        if (!workspaceRoots) return null;
        const externalRoots = addInstalledDependencyRoots(workspace, selected.closure, workspaceRoots);
        if (!externalRoots) return null;

        const canonicalWorkspaceRoots = canonicalPaths(workspaceRoots.map((entry) => path.resolve(workspace, entry)));
        const canonicalExternalRoots = canonicalPaths(externalRoots);
        const allRoots = [...canonicalWorkspaceRoots, ...canonicalExternalRoots].sort(compareStrings);
        if (
            allRoots.length === 0 ||
            allRoots.length > MAX_COMMAND_COVERAGE_ROOTS ||
            Buffer.byteLength(JSON.stringify(allRoots), "utf8") > MAX_COMMAND_COVERAGE_PATH_BYTES
        ) {
            return null;
        }

        const canonicalToolchainRoots = canonicalPaths(toolchainRoots.map((entry) => realpathSync(entry)));
        const workspaceReadRoots = allRoots;
        const boundaryRoots = commandSandboxReadRoots(workspace, "/dev/null", "/dev/null", canonicalToolchainRoots, workspaceReadRoots);
        const boundary = sha256Hex(
            JSON.stringify({
                roots: boundaryRoots,
                excluded: excluded
                    .filter((entry) => entry.kind === "isolated")
                    .map((entry) => entry.path)
                    .sort(compareStrings)
            })
        );
        return {
            workspaceReadRoots,
            coverage: {
                version: 1,
                roots: canonicalWorkspaceRoots.map((entry) => relativePath(workspace, entry)),
                excluded: [...excluded].sort((left, right) => compareStrings(left.path, right.path)),
                commandAware: {
                    workspaceSelection: [...selected.workspaces],
                    externalRoots: canonicalExternalRoots,
                    dependencyClosure: dependencyClosureIdentity(workspace, selected),
                    toolchainRoots: canonicalToolchainRoots,
                    enforcedBoundary: boundary
                }
            }
        };
    } catch {
        return null;
    }
}
