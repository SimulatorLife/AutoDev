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

The workspace's own packages are discovered by `workspace-packages.ts`, the
one owner of that fact. A workspace this repository cannot read is
rejected here, too: a selector resolved against a workspace whose manifests
were skipped would name the wrong scope.
*/
import { lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import {
    CommandCatalogueError,
    type CommandDefinition,
    type CommandResult,
    type CommandSelectors,
    expandCommandArguments,
    parseCommandInput
} from "./commands-catalogue.ts";
import {
    discoverWorkspacePackages,
    isWithin,
    normalizeWorkspaceRelativePath,
    ROOT_PACKAGE,
    WorkspaceManifestError,
    type WorkspacePackage
} from "./workspace-packages.ts";

export type CommandSelection = NonNullable<CommandResult["selection"]>;

export interface CommandInvocation {
    readonly argv: readonly string[];
    /**
  The normalized scope, or null for a whole-workspace default call.
  */
    readonly selection: CommandSelection | null;
}

function compareText(left: string, right: string): number {
    if (left === right) return 0;
    return left < right ? -1 : 1;
}

function invalid(message: string, code: string): CommandCatalogueError {
    return new CommandCatalogueError(message, code);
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
    return sorted.filter((candidate) => sorted.every((other) => candidate === other || !candidate.startsWith(`${other}/`)));
}

/**
The workspace's own packages, as the selector needs them. A workspace that
cannot be read is rejected: a selection resolved against a workspace whose
manifests were skipped would name the wrong scope.
*/
function workspacePackages(root: string): readonly WorkspacePackage[] {
    try {
        return discoverWorkspacePackages(root);
    } catch (error) {
        if (error instanceof WorkspaceManifestError) throw invalid(error.message, "UNSUPPORTED_WORKSPACE");
        throw error;
    }
}

/**
The names one package declares a dependency on, in every field that
declares one.
*/
function declaredNames(candidate: WorkspacePackage): ReadonlySet<string> {
    return new Set(candidate.dependencies.map((dependency) => dependency.name));
}

/**
Select the package one selector value names: its directory, or its own
name.
*/
function selectPackage(packages: readonly WorkspacePackage[], value: string): string {
    const directory = value === ROOT_PACKAGE ? ROOT_PACKAGE : normalizeWorkspaceRelativePath(value);
    const match = packages.find((candidate) => candidate.directory === directory || candidate.name === value);
    if (!match) throw invalid("A workspace selector names no package of this workspace.", "UNKNOWN_WORKSPACE");
    return match.directory;
}

/**
The package that owns a workspace-relative path: the deepest package
directory that contains it.
*/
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
    const dependencies = new Map(packages.map((entry) => [entry.directory, declaredNames(entry)]));
    let isChanged = true;
    while (isChanged) {
        isChanged = false;
        for (const candidate of packages) {
            if (result.has(candidate.directory)) continue;
            const isDependsOnSelected = result.values().some((directory) => {
                const name = byDirectory.get(directory)?.name;
                return name !== null && name !== undefined && dependencies.get(candidate.directory)?.has(name) === true;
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

/**
The selected packages in a canonical order: the root package first, then
the rest by directory.
*/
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
                if (definition.isolatedPaths?.some((isolated) => normalized === isolated || normalized.startsWith(`${isolated}/`))) {
                    throw invalid("A selected path is outside this command's readable validation inputs.", "INVALID_PATH");
                }
                assertSelectablePath(root, normalized, rule);
                return normalized;
            })
        );
    }
    let workspaces: string[] = [];
    const workspaceRule = definition.selectors?.workspaces;
    if (workspaceRule && (values.workspaces || (paths.length > 0 && rule?.toWorkspaces))) {
        const packages = workspacePackages(root);
        const selected = new Set((values.workspaces ?? []).map((value) => selectPackage(packages, value)));
        if (rule?.toWorkspaces) for (const selectedPath of paths) selected.add(owningPackage(packages, selectedPath));
        workspaces = sortPackages(workspaceRule.includeDependents ? withDependents(packages, selected) : selected);
    }
    const argv = expandCommandArguments(definition, {
        options: values.options,
        workspaces,
        paths: rule?.toWorkspaces ? [] : paths
    });
    const selectedOptions = Object.fromEntries(
        Object.entries(values.options).filter(([name]) => {
            const parameter = definition.parameters[name];
            return parameter?.type !== "string" || parameter.resourceBudget !== true;
        })
    );
    const hasOptions = Object.keys(selectedOptions).length > 0;
    const selection: CommandSelection | null =
        hasOptions || workspaces.length > 0 || paths.length > 0
            ? {
                  ...(workspaces.length > 0 && { workspaces }),
                  ...(paths.length > 0 && { paths }),
                  ...(hasOptions && { options: selectedOptions })
              }
            : null;
    return { argv, selection };
}
