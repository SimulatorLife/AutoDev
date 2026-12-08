/**
Resolve one Commands call into the argument vector it runs and the scope it
covers.

This is the single owner of the shared selector contracts:

- `paths`: workspace-relative files or directories. Each is normalized
  lexically (`./a//b/` becomes `a/b`), must stay inside the workspace, never
  passes through a symbolic link to a directory, and -- for commands that
  need it -- must exist with an allowed kind. A final symbolic link must
  resolve inside the workspace. Duplicates and paths inside another selected
  directory collapse, so equivalent selections share one execution identity.
- `workspaces`: pnpm workspace packages, named by package directory (`.` for
  the root package) or package name, read from the workspace's own
  `pnpm-workspace.yaml` and `package.json` files. A command may resolve
  selected paths to their owning packages and add every dependent package.

Every value is validated before it becomes an argument element, and nothing
silently broadens: an empty selector list, an unknown package or an
unsupported workspace pattern is rejected rather than read as "everything".
Error messages never echo a caller-supplied value.
*/
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import {
    CommandCatalogueError,
    type CommandDefinition,
    type CommandResult,
    type CommandSelectors,
    expandCommandArguments,
    isSafeWorkspaceRelativePath,
    parseCommandInput
} from "./commands-catalogue.ts";

export type CommandSelection = NonNullable<CommandResult["selection"]>;

export interface CommandInvocation {
    readonly argv: readonly string[];
    /**
  The normalized scope, or null for a whole-workspace default call.
  */
    readonly selection: CommandSelection | null;
}

interface WorkspacePackage {
    /**
  Workspace-relative package directory; `.` for the root package.
  */
    readonly directory: string;
    readonly name: string | null;
    readonly dependencies: ReadonlySet<string>;
}

const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_WORKSPACE_PACKAGES = 256;
const ROOT_PACKAGE = ".";
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

function compareText(left: string, right: string): number {
    if (left === right) return 0;
    return left < right ? -1 : 1;
}

function invalid(message: string, code: string): CommandCatalogueError {
    return new CommandCatalogueError(message, code);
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

function isWithin(root: string, candidate: string): boolean {
    return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/**
The kind of an existing entry, following a final symbolic link.
*/
function entryKind(file: string): "file" | "directory" | null {
    const target = statSync(file);
    if (target.isDirectory()) return "directory";
    return target.isFile() ? "file" : null;
}

/**
Refuse a symbolic link at `file` unless it is the selection's final
component and resolves inside the workspace.
*/
function assertSafeLink(root: string, file: string, isLast: boolean): void {
    if (!isLast) throw invalid("A selected path passes through a symbolic link.", "UNSAFE_PATH");
    let target: string;
    try {
        target = realpathSync(file);
    } catch {
        throw invalid("A selected path is a dangling symbolic link.", "UNSAFE_PATH");
    }
    if (!isWithin(root, target)) throw invalid("A selected path resolves outside the workspace.", "UNSAFE_PATH");
}

/**
Check one normalized path against the workspace: no directory symbolic link
on the way, a final link only to inside the workspace, and -- when the
command requires it -- an existing entry of an allowed kind.
*/
function assertSelectablePath(root: string, relativePath: string, rule: NonNullable<CommandSelectors["paths"]>): void {
    const segments = relativePath.split("/");
    let current = root;
    for (const [index, segment] of segments.entries()) {
        current = path.join(current, segment);
        const entry = lstatSync(current, { throwIfNoEntry: false });
        if (!entry) {
            if (rule.mustExist) throw invalid("A selected path does not exist in the workspace.", "PATH_NOT_FOUND");
            return;
        }
        const isLast = index === segments.length - 1;
        if (entry.isSymbolicLink()) assertSafeLink(root, current, isLast);
        else if (!isLast && !entry.isDirectory()) throw invalid("A selected path does not exist in the workspace.", "PATH_NOT_FOUND");
    }
    if (!rule.mustExist) return;
    const kind = entryKind(current);
    if (kind === null || !rule.kinds.includes(kind)) {
        throw invalid(`A selected path must be a ${rule.kinds.join(" or ")}.`, "INVALID_PATH_KIND");
    }
}

/**
Sorted unique paths with every path inside another selected one removed.
*/
function collapsePaths(paths: readonly string[]): string[] {
    const sorted = [...new Set(paths)].sort(compareText);
    return sorted.filter((candidate) => sorted.every((other) => other === candidate || !candidate.startsWith(`${other}/`)));
}

function readManifest(file: string): unknown {
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return null;
    if (!entry.isFile() || entry.size > MAX_MANIFEST_BYTES) {
        throw invalid("A workspace manifest is not a bounded regular file.", "UNSUPPORTED_WORKSPACE");
    }
    return readFileSync(file, "utf8");
}

function packageAt(root: string, directory: string): WorkspacePackage | null {
    const text = readManifest(path.join(root, directory, "package.json"));
    if (text === null) return null;
    let manifest: unknown;
    try {
        manifest = JSON.parse(text as string);
    } catch {
        throw invalid("A workspace package manifest is not valid JSON.", "UNSUPPORTED_WORKSPACE");
    }
    const record = manifest !== null && typeof manifest === "object" ? (manifest as Record<string, unknown>) : {};
    const dependencies = new Set(
        DEPENDENCY_FIELDS.flatMap((field) => {
            const declared = record[field];
            return declared !== null && typeof declared === "object" ? Object.keys(declared) : [];
        })
    );
    const name = typeof record.name === "string" && record.name.length > 0 && record.name.length <= 214 ? record.name : null;
    return { directory, name, dependencies };
}

/**
The workspace's pnpm packages: the root package plus every directory its
`pnpm-workspace.yaml` names literally or as `dir/*`. Any other pattern is
unsupported for selection rather than guessed at.
*/
export function discoverWorkspacePackages(workspace: string): readonly WorkspacePackage[] {
    const root = realpathSync(workspace);
    const rootPackage = packageAt(root, ROOT_PACKAGE) ?? { directory: ROOT_PACKAGE, name: null, dependencies: new Set<string>() };
    const packages = new Map<string, WorkspacePackage>([[ROOT_PACKAGE, rootPackage]]);
    const patterns = declaredPackagePatterns(root);
    for (const pattern of patterns) {
        const candidates = patternDirectories(root, pattern);
        for (const directory of candidates) {
            const found = isPlainDirectory(root, directory) ? packageAt(root, directory) : null;
            if (found) packages.set(directory, found);
            if (packages.size > MAX_WORKSPACE_PACKAGES) throw invalid("The workspace declares too many packages.", "UNSUPPORTED_WORKSPACE");
        }
    }
    return packages.values().toArray();
}

/**
The positive `packages` patterns of the workspace's `pnpm-workspace.yaml`.
*/
function declaredPackagePatterns(root: string): string[] {
    const text = readManifest(path.join(root, "pnpm-workspace.yaml"));
    if (text === null) return [];
    let declared: unknown;
    try {
        declared = parseYaml(text as string, { maxAliasCount: 0 });
    } catch {
        throw invalid("The workspace's pnpm-workspace.yaml is not valid YAML.", "UNSUPPORTED_WORKSPACE");
    }
    const patterns = declared !== null && typeof declared === "object" ? (declared as Record<string, unknown>).packages : undefined;
    return (Array.isArray(patterns) ? patterns : []).filter((pattern): pattern is string => typeof pattern === "string" && !pattern.startsWith("!"));
}

/**
The directories one supported pattern -- a literal directory or `dir/*` --
names.
*/
function patternDirectories(root: string, pattern: string): string[] {
    const isChildren = pattern.endsWith("/*");
    const base = normalizeWorkspaceRelativePath(isChildren ? pattern.slice(0, -2) : pattern);
    if (base === null || base.includes("*")) {
        throw invalid("The workspace declares a package pattern selection does not support.", "UNSUPPORTED_WORKSPACE");
    }
    if (!isChildren) return [base];
    if (!isPlainDirectory(root, base)) return [];
    return readdirSync(path.join(root, base), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${base}/${entry.name}`);
}

function isPlainDirectory(root: string, directory: string): boolean {
    return (
        normalizeWorkspaceRelativePath(directory) === directory &&
        lstatSync(path.join(root, directory), { throwIfNoEntry: false })?.isDirectory() === true
    );
}

function selectPackage(packages: readonly WorkspacePackage[], value: string): string {
    const directory = value === ROOT_PACKAGE ? ROOT_PACKAGE : normalizeWorkspaceRelativePath(value);
    const match = packages.find((candidate) => candidate.directory === directory || candidate.name === value);
    if (!match) throw invalid("A workspace selector names no package of this workspace.", "UNKNOWN_WORKSPACE");
    return match.directory;
}

function owningPackage(packages: readonly WorkspacePackage[], relativePath: string): string {
    let owner = ROOT_PACKAGE;
    for (const { directory } of packages) {
        if (
            directory !== ROOT_PACKAGE &&
            directory.length > owner.length &&
            (relativePath === directory || relativePath.startsWith(`${directory}/`))
        ) {
            owner = directory;
        }
    }
    return owner;
}

/**
The selected packages plus every package that depends on one, transitively.
The root package aggregates the workspace, so it is a dependent of each.
*/
function withDependents(packages: readonly WorkspacePackage[], selected: ReadonlySet<string>): Set<string> {
    const result = new Set(selected);
    if (result.size > 0) result.add(ROOT_PACKAGE);
    const byDirectory = new Map(packages.map((entry) => [entry.directory, entry]));
    let isChanged = true;
    while (isChanged) {
        isChanged = false;
        for (const candidate of packages) {
            if (result.has(candidate.directory)) continue;
            const isDependsOnSelected = result.values().some((directory) => {
                const name = byDirectory.get(directory)?.name;
                return name !== null && name !== undefined && candidate.dependencies.has(name);
            });
            if (!isDependsOnSelected) {
                continue;
            }

            result.add(candidate.directory);
            isChanged = true;
        }
    }
    return result;
}

function sortPackages(directories: Iterable<string>): string[] {
    return [...directories].sort((left, right) => {
        if (left === ROOT_PACKAGE || right === ROOT_PACKAGE) return Number(right === ROOT_PACKAGE) - Number(left === ROOT_PACKAGE);
        return compareText(left, right);
    });
}

/**
Validate one call, resolve its selectors against the workspace and expand
the entry's argument template.
*/
export function resolveCommandInvocation(
    definition: CommandDefinition,
    input: Readonly<Record<string, unknown>>,
    workspace: string
): CommandInvocation {
    const values = parseCommandInput(definition, input);
    const root = realpathSync(workspace);
    const rule = definition.selectors?.paths;
    let paths: string[] = [];
    if (rule && values.paths) {
        paths = collapsePaths(
            values.paths.map((value) => {
                const normalized = normalizeWorkspaceRelativePath(value);
                if (normalized === null) throw invalid("A selected path must be a safe workspace-relative path.", "INVALID_PATH");
                assertSelectablePath(root, normalized, rule);
                return normalized;
            })
        );
    }
    let workspaces: string[] = [];
    const workspaceRule = definition.selectors?.workspaces;
    if (workspaceRule && (values.workspaces || (paths.length > 0 && rule?.toWorkspaces))) {
        const packages = discoverWorkspacePackages(root);
        const selected = new Set((values.workspaces ?? []).map((value) => selectPackage(packages, value)));
        if (rule?.toWorkspaces) for (const selectedPath of paths) selected.add(owningPackage(packages, selectedPath));
        workspaces = sortPackages(workspaceRule.includeDependents ? withDependents(packages, selected) : selected);
    }
    const argv = expandCommandArguments(definition, {
        options: values.options,
        workspaces,
        paths: rule?.toWorkspaces ? [] : paths
    });
    const hasOptions = Object.keys(values.options).length > 0;
    const selection: CommandSelection | null =
        hasOptions || workspaces.length > 0 || paths.length > 0
            ? {
                  ...(workspaces.length > 0 && { workspaces }),
                  ...(paths.length > 0 && { paths }),
                  ...(hasOptions && { options: { ...values.options } })
              }
            : null;
    return { argv, selection };
}
