import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { compareStrings } from "@simulatorlife/autodev-core";
import * as ts from "typescript6";
import { parse, parseAllDocuments } from "yaml";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

/**
The workspaces of the monorepo, and the source roots each one owns.
*/
const WORKSPACES: readonly {
    readonly directory: string;
    readonly roots: readonly string[];
}[] = [
    { directory: "console", roots: ["app", "src", "tests", "e2e"] },
    { directory: "runtime", roots: ["src", "tests"] },
    { directory: "core", roots: ["src", "tests"] },
    { directory: "data", roots: ["src", "tests"] },
    { directory: "", roots: ["tests"] }
];

/**
Directories that are never a workspace's own source.
*/
const IGNORED_DIRECTORIES = new Set([".git", ".next", ".next-dev", "node_modules", "tmp"]);

/**
Paths the playtesting area owns; another session works on them.
*/
const PLAYTESTING = /(^|[\\/])playtesting([\\/]|-)/u;

/**
One import, named the way the operator would name it.
*/
interface Import {
    /**
  The importing file, relative to the repository root.
  */
    readonly file: string;
    /**
  The module specifier the import names.
  */
    readonly specifier: string;
}

/**
The workspace packages, so a cross-workspace import can be checked.
*/
interface WorkspaceManifest {
    readonly name: string;
    readonly declared: ReadonlySet<string>;
    readonly exports: Readonly<Record<string, unknown>> | undefined;
}

function readManifest(directory: string): WorkspaceManifest {
    const manifest = JSON.parse(readFileSync(path.join(repositoryRoot, directory, "package.json"), "utf8")) as {
        readonly name: string;
        readonly dependencies?: Record<string, string>;
        readonly devDependencies?: Record<string, string>;
        readonly peerDependencies?: Record<string, string>;
        readonly optionalDependencies?: Record<string, string>;
        readonly exports?: Record<string, unknown>;
    };
    return {
        name: manifest.name,
        declared: new Set([
            ...Object.keys(manifest.dependencies ?? {}),
            ...Object.keys(manifest.devDependencies ?? {}),
            ...Object.keys(manifest.peerDependencies ?? {}),
            ...Object.keys(manifest.optionalDependencies ?? {})
        ]),
        exports: manifest.exports
    };
}

function sourceFiles(directory: string): string[] {
    const found: string[] = [];
    let entries;
    try {
        entries = readdirSync(directory, { withFileTypes: true });
    } catch {
        return found;
    }
    for (const entry of entries) {
        if (IGNORED_DIRECTORIES.has(entry.name)) continue;
        const child = path.join(directory, entry.name);
        if (entry.isDirectory()) found.push(...sourceFiles(child));
        else if (/\.(?:ts|tsx)$/u.test(entry.name)) found.push(child);
    }
    return found.sort(compareStrings);
}

/**
The files a workspace owns, relative to the repository root.
*/
function workspaceFiles(workspace: { readonly directory: string; readonly roots: readonly string[] }): string[] {
    const files: string[] = [];
    for (const root of workspace.roots) {
        const rootFiles = sourceFiles(path.join(repositoryRoot, workspace.directory, root));
        for (const file of rootFiles) {
            const relative = path.relative(repositoryRoot, file);
            if (PLAYTESTING.test(relative)) continue;
            files.push(relative);
        }
    }
    return files.sort(compareStrings);
}

/**
The module specifiers a file really imports.

The specifiers are read out of the syntax tree rather than out of the text,
because a `require` inside a template literal is not an import: the OpenLIT
workspace sync *builds* a script that requires `@prisma/client` inside the
OpenLIT container, where that package is a dependency of the container and
not of this workspace. A text scan would report that generated script as a
missing dependency of Data.
*/
function moduleSpecifiers(file: string): string[] {
    const source = readFileSync(path.join(repositoryRoot, file), "utf8");
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const specifiers: string[] = [];
    const visit = (node: ts.Node): void => {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
            specifiers.push(node.moduleSpecifier.text);
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
            specifiers.push(node.argument.literal.text);
        } else if (ts.isCallExpression(node) && node.arguments.length === 1) {
            const [argument] = node.arguments;
            if (argument && ts.isStringLiteralLike(argument)) {
                const callee = node.expression;
                const isRequire = ts.isIdentifier(callee) && callee.text === "require";
                const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
                if (isRequire || isDynamicImport) specifiers.push(argument.text);
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(parsed);
    return specifiers;
}

/**
Find relative imports whose resolved target belongs to another workspace.
*/
function crossWorkspaceRelativeImports(
    imports: readonly Import[],
    workspaceRoots: readonly {
        readonly directory: string;
        readonly roots: readonly string[];
    }[]
): Import[] {
    const owners = workspaceRoots.flatMap((workspace) =>
        workspace.roots.map((root) => ({
            directory: path.join(workspace.directory, root),
            workspace: workspace.directory
        }))
    );
    return imports.filter(({ file, specifier }) => {
        if (!specifier.startsWith(".")) return false;
        const target = path.normalize(path.join(path.dirname(file), specifier));
        const owner = (candidate: string): string | undefined =>
            owners.find(({ directory }) => candidate === directory || candidate.startsWith(`${directory}${path.sep}`))?.workspace;
        const sourceWorkspace = owner(file);
        const targetWorkspace = owner(target);
        return sourceWorkspace !== undefined && targetWorkspace !== undefined && sourceWorkspace !== targetWorkspace;
    });
}

function relativeImports(workspace: { readonly directory: string; readonly roots: readonly string[] }): Import[] {
    return workspaceFiles(workspace).flatMap((file) =>
        moduleSpecifiers(file)
            .filter((specifier) => specifier.startsWith("."))
            .map((specifier) => ({ file, specifier }))
    );
}

/**
The repository-root path a relative import reaches.

The path is written with forward slashes so it can be compared with a
repository-root path rather than with a platform-specific separator.
*/
function resolvedTarget(file: string, specifier: string): string {
    return path
        .normalize(path.join(path.dirname(file), specifier))
        .split(path.sep)
        .join("/");
}

/**
The one cross-workspace import the testing conventions permit.

`docs/testing-conventions.md` gives the temporary-directory owner in Runtime
test support to every suite that owns a temporary directory: "The owner lives
in Runtime test support, and a suite in another package may import it
directly when that suite owns a temporary directory." That documented
exception is the only one: a cross-workspace implementation import, and any
other test-support escape, still crosses a boundary it may not cross.
*/
const SHARED_TEST_SUPPORT_IMPORT = "runtime/tests/support/temporary-directory.ts";

/**
Whether one cross-workspace import is the documented shared test-support
exception.

The exception is narrow on purpose: the importer is a suite, and the only
path it may reach for is the one shared owner the conventions name.
*/
function isDocumentedTestSupportImport(entry: Import): boolean {
    if (resolvedTarget(entry.file, entry.specifier) !== SHARED_TEST_SUPPORT_IMPORT) return false;
    return /(^|\/)tests\//u.test(entry.file);
}

const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);

/**
The package a specifier names, and the subpath it reaches for.
*/
function packageOf(specifier: string): {
    readonly name: string;
    readonly subpath: string;
} {
    const segments = specifier.split("/");
    const name = specifier.startsWith("@") ? segments.slice(0, 2).join("/") : (segments[0] ?? specifier);
    return { name, subpath: specifier.slice(name.length) };
}

/**
Every import a workspace makes that names a package rather than a path.
*/
function bareImports(workspace: { readonly directory: string; readonly roots: readonly string[] }): Import[] {
    const imports: Import[] = [];
    for (const file of workspaceFiles(workspace)) {
        for (const specifier of moduleSpecifiers(file)) {
            if (specifier.startsWith(".") || specifier.startsWith("/")) continue;
            const { name } = packageOf(specifier);
            if (NODE_BUILTINS.has(name)) continue;
            imports.push({ file, specifier });
        }
    }
    return imports;
}

test("every import a workspace makes is a dependency its manifest declares", () => {
    // A workspace that imports a package it does not declare works in the
    // repository, where the package manager hoists everything into one tree, and
    // breaks when the workspace is installed on its own. A workspace that
    // imports *itself* by name is the one exception: the runtime's own modules
    // reach each other through the package's exports map, which is the contract
    // that map exists to state.
    const offenders: string[] = [];
    for (const workspace of WORKSPACES) {
        const manifest = readManifest(workspace.directory);
        for (const { file, specifier } of bareImports(workspace)) {
            const { name } = packageOf(specifier);
            if (manifest.declared.has(name) || name === manifest.name) continue;
            offenders.push(`${file} imports ${specifier}`);
        }
    }
    assert.deepEqual(offenders, []);
});

test("relative imports stay within their owning workspace", () => {
    const codeWorkspaces = WORKSPACES.filter((workspace) => workspace.directory !== "");
    const fixtures: Import[] = [];
    const expectedOffenders: Import[] = [];
    for (const source of codeWorkspaces) {
        for (const target of codeWorkspaces) {
            const file = path.join(source.directory, source.roots[0]!, "entry.ts");
            const targetFile = path.join(target.directory, target.roots[0]!, "module.ts");
            const fixture = {
                file,
                specifier: path.relative(path.dirname(file), targetFile)
            };
            fixtures.push(fixture);
            if (source.directory !== target.directory) {
                expectedOffenders.push(fixture);
            }
        }
    }

    assert.deepEqual(crossWorkspaceRelativeImports(fixtures, codeWorkspaces), expectedOffenders);
    assert.deepEqual(crossWorkspaceRelativeImports([{ file: "console/app/page.ts", specifier: "../src/index.ts" }], codeWorkspaces), []);

    // Root-level tests are a repository harness, not one of the four code
    // workspaces; they may import implementation files directly to test them.
    const actualImports = codeWorkspaces.flatMap(relativeImports);
    const crossWorkspace = crossWorkspaceRelativeImports(actualImports, WORKSPACES);
    assert.deepEqual(
        crossWorkspace.filter((entry) => !isDocumentedTestSupportImport(entry)),
        [],
        "a workspace may not import another workspace's implementation"
    );
});

test("only the documented shared test-support owner crosses a workspace boundary", () => {
    // The temporary-directory owner lives in Runtime test support, and the
    // testing conventions let a suite in another package import it when that
    // suite owns a temporary directory. No other escape is allowed: a suite
    // that reaches into another workspace's test support, or into an
    // implementation file, reads across a boundary it may not cross.
    const codeWorkspaces = WORKSPACES.filter((workspace) => workspace.directory !== "");
    const crossWorkspace = crossWorkspaceRelativeImports(codeWorkspaces.flatMap(relativeImports), WORKSPACES);

    const testSupportEscapes = crossWorkspace.filter((entry) => /(^|\/)tests\/support\//u.test(resolvedTarget(entry.file, entry.specifier)));
    assert.deepEqual(
        testSupportEscapes.filter((entry) => !isDocumentedTestSupportImport(entry)),
        [],
        "no other workspace's test support may be imported"
    );

    // Every permitted exception names the one shared owner, and only a suite
    // may import it.
    const permitted = crossWorkspace.filter((candidate) => isDocumentedTestSupportImport(candidate));
    for (const entry of permitted) {
        assert.equal(resolvedTarget(entry.file, entry.specifier), SHARED_TEST_SUPPORT_IMPORT);
        assert.match(entry.file, /(^|\/)tests\//u, "only a suite may import the shared test-support owner");
    }
});

test("a cross-workspace import reaches for an export the target declares", () => {
    // The exports map is the workspace's declared contract. A caller that
    // reaches past it -- into `src/` -- is reading an implementation the target
    // has not published, and the target is free to move it.
    const targets = new Map(
        WORKSPACES.filter((workspace) => workspace.directory !== "").map((workspace) => [
            readManifest(workspace.directory).name,
            readManifest(workspace.directory)
        ])
    );
    const offenders: string[] = [];
    for (const workspace of WORKSPACES) {
        for (const { file, specifier } of bareImports(workspace)) {
            const { name, subpath } = packageOf(specifier);
            const target = targets.get(name);
            if (!target?.exports) continue;
            const key = `.${subpath}`;
            if (Object.hasOwn(target.exports, key)) continue;
            offenders.push(`${file} imports ${specifier}, which "${name}" does not export`);
        }
    }
    assert.deepEqual(offenders, []);
});

/**
The manifest sections that declare a dependency.
*/
const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

/**
The comparator the catalog names are ordered with.
*/
const NAME_COLLATOR = new Intl.Collator();

/**
One dependency one workspace declares.
*/
interface DependencyDeclaration {
    /**
  The dependency's name.
  */
    readonly name: string;
    /**
  The workspace that declares it, "" for the repository root.
  */
    readonly workspace: string;
    /**
  The version the workspace states.
  */
    readonly specifier: string;
    /**
  The manifest section that declares the dependency.
  */
    readonly section: (typeof DEPENDENCY_SECTIONS)[number];
}

/**
Every dependency the workspaces declare.
*/
function dependencyDeclarations(): DependencyDeclaration[] {
    const declarations: DependencyDeclaration[] = [];
    for (const workspace of WORKSPACES) {
        const manifest = JSON.parse(readFileSync(path.join(repositoryRoot, workspace.directory, "package.json"), "utf8")) as Record<
            string,
            Record<string, string> | undefined
        >;
        for (const section of DEPENDENCY_SECTIONS) {
            const entries = Object.entries(manifest[section] ?? {});
            for (const [name, specifier] of entries) {
                declarations.push({ name, workspace: workspace.directory, specifier, section });
            }
        }
    }
    return declarations;
}

/**
The dependencies more than one workspace declares, by name.
*/
function sharedDependencies(): Map<string, DependencyDeclaration[]> {
    const shared = new Map<string, DependencyDeclaration[]>();
    for (const declaration of dependencyDeclarations()) {
        const group = shared.get(declaration.name);
        if (group) group.push(declaration);
        else shared.set(declaration.name, [declaration]);
    }
    return shared;
}

/**
The catalogs a group of declarations reads a dependency through.
*/
function catalogReferences(group: readonly DependencyDeclaration[]): string[] {
    const references = new Set<string>();
    for (const declaration of group) {
        if (declaration.specifier.startsWith("catalog:")) {
            references.add(declaration.specifier);
        }
    }
    return [...references].sort((left, right) => NAME_COLLATOR.compare(left, right));
}

/**
A parsed pnpm workspace config used by the pin checks.
*/
interface WorkspaceConfig {
    readonly catalogs: ReadonlyMap<string, ReadonlyMap<string, string>>;
    readonly overrides: Readonly<Record<string, unknown>>;
    readonly packageExtensions: Readonly<Record<string, unknown>>;
}

function yamlMapping(value: unknown, location: string): Readonly<Record<string, unknown>> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new TypeError(`${location} must be a YAML mapping`);
    }
    return value as Readonly<Record<string, unknown>>;
}

function yamlStringMapping(value: unknown, location: string): ReadonlyMap<string, string> {
    const entries = Object.entries(yamlMapping(value, location));
    const result = new Map<string, string>();
    for (const [name, specifier] of entries) {
        if (typeof specifier !== "string" || specifier.length === 0 || name.length === 0) {
            throw new TypeError(`${location} must map package names to nonempty version specifiers`);
        }
        result.set(name, specifier);
    }
    return result;
}

function readWorkspaceConfig(workspaceYaml: string): WorkspaceConfig {
    const root = yamlMapping(parse(workspaceYaml) as unknown, "pnpm-workspace.yaml");
    const catalogs = new Map<string, ReadonlyMap<string, string>>([["default", yamlStringMapping(root.catalog, "pnpm-workspace.yaml catalog")]]);
    const namedCatalogs = yamlMapping(root.catalogs, "pnpm-workspace.yaml catalogs");
    for (const [name, entries] of Object.entries(namedCatalogs)) {
        if (name.length === 0 || catalogs.has(name)) {
            throw new TypeError(`pnpm-workspace.yaml has an invalid or duplicate catalog name: ${name}`);
        }
        catalogs.set(name, yamlStringMapping(entries, `pnpm-workspace.yaml catalogs.${name}`));
    }

    return {
        catalogs,
        overrides: yamlMapping(root.overrides, "pnpm-workspace.yaml overrides"),
        packageExtensions: yamlMapping(root.packageExtensions, "pnpm-workspace.yaml packageExtensions")
    };
}

/**
The workspace file's catalogs.
*/
function workspaceCatalogs(): Map<string, Map<string, string>> {
    const catalogs = readWorkspaceConfig(readFileSync(path.join(repositoryRoot, "pnpm-workspace.yaml"), "utf8")).catalogs;
    return new Map(Array.from(catalogs, ([name, entries]) => [name, new Map(entries)]));
}

type WorkspaceDependencySpecifier = {
    section: "overrides" | "packageExtensions";
    name: string;
    specifier: string;
};

/**
Dependency specifiers owned by pnpm overrides and package extensions.
*/
function workspaceOverrideSpecifiers(workspaceYaml: string): WorkspaceDependencySpecifier[] {
    const config = readWorkspaceConfig(workspaceYaml);
    const specifiers: WorkspaceDependencySpecifier[] = [];

    const visitOverride = (name: string, value: unknown): void => {
        if (typeof value === "string") {
            specifiers.push({ section: "overrides", name, specifier: value });
            return;
        }
        const nestedOverrides = yamlMapping(value, `pnpm-workspace.yaml overrides.${name}`);
        for (const [nestedName, nestedValue] of Object.entries(nestedOverrides)) {
            visitOverride(`${name}>${nestedName}`, nestedValue);
        }
    };
    for (const [name, value] of Object.entries(config.overrides)) {
        visitOverride(name, value);
    }

    for (const [extensionName, value] of Object.entries(config.packageExtensions)) {
        const extension = yamlMapping(value, `pnpm-workspace.yaml packageExtensions.${extensionName}`);
        for (const section of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
            if (!Object.hasOwn(extension, section)) continue;
            const dependencies = yamlStringMapping(extension[section], `pnpm-workspace.yaml packageExtensions.${extensionName}.${section}`);
            for (const [name, specifier] of dependencies) {
                specifiers.push({ section: "packageExtensions", name: `${extensionName}>${section}>${name}`, specifier });
            }
        }
    }
    return specifiers;
}

/**
The catalogs a dependency may be read from when more than one workspace
declares it.

`typescript` has a current compiler catalog and a TypeScript 5 tooling catalog
for upstream peer ranges that do not accept the current compiler. The Runtime's
TypeScript 6 classic API is installed separately as the `typescript6` alias
through `typescript-api`. A dependency read from two catalogs and not listed
here is drift.
*/
const DECLARED_CATALOG_SPLITS: Readonly<Record<string, readonly string[]>> = {
    typescript: ["catalog:", "catalog:typescript-tooling"]
};

/**
The releases the catalog ties together.

Two different packages can have to ship the same release without either of
them being declared by more than one workspace. `@playwright/test` and
`playwright-core` launch the one Chromium revision the installer provisions.
`react-dom` peers on `react`. The catalog states each pair together at
one release, as the workspace file documents beside the entries.
*/
const CATALOG_RELEASE_TIES: readonly (readonly [string, string])[] = [
    ["@playwright/test", "playwright-core"],
    ["react", "react-dom"]
];

test("a dependency more than one workspace declares states its version once", () => {
    // Two manifests that each state a shared dependency's version can drift
    // apart, and nothing reports the drift until the two disagree at install
    // time. The catalog is where a shared version lives, so a workspace that
    // shares a dependency reads it from there instead of stating it again --
    // and reads it from the same catalog as every other workspace that shares
    // it, or the drift returns through a different name.
    const offenders: string[] = [];
    const splits = new Set<string>();
    for (const [name, group] of sharedDependencies()) {
        if (group.length < 2) continue;
        for (const declaration of group) {
            // A workspace dependency is already single-sourced: the workspace
            // itself is the version.
            if (declaration.specifier.startsWith("workspace:")) continue;
            if (!declaration.specifier.startsWith("catalog:")) {
                offenders.push(
                    `${declaration.workspace || "root"} states "${name}" as ${declaration.specifier} instead of reading it from the catalog`
                );
            }
        }
        const references = catalogReferences(group);
        if (references.length < 2) continue;
        splits.add(name);
        const declared = DECLARED_CATALOG_SPLITS[name] ?? [];
        const declaredReferences = [...declared].sort((left, right) => NAME_COLLATOR.compare(left, right));
        if (declaredReferences.join(",") !== references.join(",")) {
            offenders.push(`"${name}" is read from ${references.join(" and ")}, which is not a declared split`);
        }
    }
    // A declared split that no workspace reads any more is a rule that no
    // longer describes anything.
    for (const name of Object.keys(DECLARED_CATALOG_SPLITS)) {
        if (!splits.has(name)) {
            offenders.push(`"${name}" declares a split no workspace reads`);
        }
    }
    assert.deepEqual(offenders, []);
});

function isAsciiIdentifier(value: string, canHaveLeadingZeroes: boolean): boolean {
    if (value.length === 0) return false;
    let isNumeric = true;
    for (const character of value) {
        const code = character.charCodeAt(0);
        const isDigit = code >= 48 && code <= 57;
        const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
        if (!isDigit && !isLetter && character !== "-") return false;
        if (!isDigit) isNumeric = false;
    }
    return canHaveLeadingZeroes || !isNumeric || value === "0" || value[0] !== "0";
}

function hasExactVersion(value: string): boolean {
    let core = value;
    const buildSeparator = core.indexOf("+");
    if (buildSeparator !== -1) {
        if (core.lastIndexOf("+") !== buildSeparator) return false;
        const build = core.slice(buildSeparator + 1);
        if (build.split(".").some((identifier) => !isAsciiIdentifier(identifier, true))) return false;
        core = core.slice(0, buildSeparator);
    }
    const prereleaseSeparator = core.indexOf("-");
    if (prereleaseSeparator !== -1) {
        const prerelease = core.slice(prereleaseSeparator + 1);
        if (prerelease.split(".").some((identifier) => !isAsciiIdentifier(identifier, false))) return false;
        core = core.slice(0, prereleaseSeparator);
    }
    const release = core.split(".");
    return (
        release.length === 3 &&
        release.every((identifier) => identifier.length > 0 && [...identifier].every((character) => character >= "0" && character <= "9")) &&
        release.every((identifier) => identifier === "0" || identifier[0] !== "0")
    );
}

function exactReleaseVersion(specifier: string): string | undefined {
    if (!specifier.startsWith("npm:")) return hasExactVersion(specifier) ? specifier : undefined;
    const aliasSeparator = specifier.lastIndexOf("@");
    const version = specifier.slice(aliasSeparator + 1);
    return aliasSeparator > "npm:".length && hasExactVersion(version) ? version : undefined;
}

function hasExactReleaseSpecifier(specifier: string): boolean {
    return exactReleaseVersion(specifier) !== undefined;
}

function catalogReleaseVersion(
    specifier: string,
    packageName: string,
    catalogs: ReadonlyMap<string, ReadonlyMap<string, string>>
): string | undefined {
    let catalogName: string | undefined;
    if (specifier === "catalog:") catalogName = "default";
    else if (specifier.startsWith("catalog:")) catalogName = specifier.slice("catalog:".length);
    return catalogName === undefined ? undefined : catalogs.get(catalogName)?.get(packageName);
}

function hasCatalogReference(specifier: string, packageName: string, catalogs: ReadonlyMap<string, ReadonlyMap<string, string>>): boolean {
    const version = catalogReleaseVersion(specifier, packageName, catalogs);
    return version !== undefined && hasExactReleaseSpecifier(version);
}

/**
The package an override applies to. As in pnpm, a `>` separates a parent from
its dependency unless it follows `@`, a space or `|`, where it starts a range.
*/
function overrideTargetPackageName(selector: string): string {
    const separator = selector.search(/[^ |@]>/u);
    const target = separator === -1 ? selector : selector.slice(separator + 2);
    if (!target.startsWith("@")) {
        const versionSeparator = target.indexOf("@");
        return versionSeparator === -1 ? target : target.slice(0, versionSeparator);
    }
    const versionSeparator = target.indexOf("@", target.indexOf("/") + 1);
    return versionSeparator === -1 ? target : target.slice(0, versionSeparator);
}

function resolvedWorkspaceOverrides(
    config: WorkspaceConfig,
    catalogs: ReadonlyMap<string, ReadonlyMap<string, string>>
): Readonly<Record<string, unknown>> {
    const resolve = (selector: string, value: unknown): unknown => {
        if (typeof value === "string") {
            if (!value.startsWith("catalog:")) return value;
            const packageName = overrideTargetPackageName(selector);
            const version = catalogReleaseVersion(value, packageName, catalogs);
            if (!version || !hasExactReleaseSpecifier(version)) {
                throw new Error(`pnpm-workspace.yaml override ${selector} does not resolve to an exact catalog release`);
            }
            return version;
        }
        const nested = yamlMapping(value, `pnpm-workspace.yaml overrides.${selector}`);
        return Object.fromEntries(
            Object.entries(nested).map(([nestedSelector, nestedValue]) => [nestedSelector, resolve(`${selector}>${nestedSelector}`, nestedValue)])
        );
    };

    return Object.fromEntries(Object.entries(config.overrides).map(([selector, value]) => [selector, resolve(selector, value)]));
}

function nonExactWorkspaceSpecifiers(workspaceYaml: string): string[] {
    return workspaceOverrideSpecifiers(workspaceYaml)
        .filter(({ specifier }) => !hasExactReleaseSpecifier(specifier))
        .map(({ section, name, specifier }) => `${section} ${name} ${specifier}`);
}

function workspaceLockfile(lockYaml: string): Readonly<Record<string, unknown>> {
    const documents = parseAllDocuments(lockYaml);
    const parseErrors = documents.flatMap((document) => document.errors.map((error) => error.message));
    if (parseErrors.length > 0) throw new Error(`pnpm-lock.yaml contains invalid YAML: ${parseErrors.join("; ")}`);

    const candidates = documents
        .map((document) => document.toJS() as unknown)
        .filter(
            (value): value is Readonly<Record<string, unknown>> =>
                value !== null &&
                typeof value === "object" &&
                !Array.isArray(value) &&
                Object.hasOwn(value, "catalogs") &&
                Object.hasOwn(value, "importers")
        );
    const [candidate] = candidates;
    if (!candidate || candidates.length !== 1) {
        throw new Error(`pnpm-lock.yaml must contain one workspace lock document; found ${candidates.length}`);
    }
    return candidate;
}

/**
What a manifest entry must resolve to in the lockfile: an exact release, an
aliased package's own name and release, or a link to another workspace.
*/
function declaredRelease(
    { name, specifier }: { readonly name: string; readonly specifier: string },
    catalogs: ReadonlyMap<string, ReadonlyMap<string, string>>
): string | undefined {
    if (specifier.startsWith("workspace:")) return "link";
    const release = specifier.startsWith("catalog:") ? catalogReleaseVersion(specifier, name, catalogs) : specifier;
    return release?.replace(/^npm:/u, "");
}

/**
The release a lockfile entry resolved to, without the peers it was resolved with.
*/
function lockedRelease(version: unknown): string {
    assert.ok(typeof version === "string", "a locked dependency records its version");
    if (version.startsWith("link:")) return "link";
    const peers = version.indexOf("(");
    return peers === -1 ? version : version.slice(0, peers);
}

test("a locked release is compared without its peers, by alias target and by link", () => {
    const catalogs = new Map([["default", new Map([["foo", "1.2.3"]])]]);
    assert.equal(declaredRelease({ name: "foo", specifier: "catalog:" }, catalogs), lockedRelease("1.2.3(react@19.0.0)(zod@4.0.0)"));
    assert.equal(declaredRelease({ name: "alias", specifier: "npm:@scope/foo@1.2.3" }, catalogs), lockedRelease("@scope/foo@1.2.3"));
    assert.equal(declaredRelease({ name: "core", specifier: "workspace:*" }, catalogs), lockedRelease("link:../core"));
    assert.notEqual(declaredRelease({ name: "foo", specifier: "1.2.3" }, catalogs), lockedRelease("1.2.2"));
    assert.notEqual(declaredRelease({ name: "foo", specifier: "1.2.3" }, catalogs), lockedRelease("link:../foo"));
    assert.notEqual(declaredRelease({ name: "missing", specifier: "catalog:" }, catalogs), lockedRelease("1.2.3"));
});

test("an override names the package it applies to, whatever its ranges", () => {
    for (const [selector, target] of [
        ["foo", "foo"],
        ["foo@>1.0.0", "foo"],
        ["foo@>=1.0.0 >2 || >3", "foo"],
        ["@scope/foo@>1.0.0", "@scope/foo"],
        ["parent>foo", "foo"],
        ["parent@1.0.0>foo@>1.0.0", "foo"],
        ["parent@>=1 <2>@scope/foo@>=1", "@scope/foo"],
        ["@scope/parent@>1>@scope/foo", "@scope/foo"]
    ] as const) {
        assert.equal(overrideTargetPackageName(selector), target, selector);
    }
});

test("parsed workspace pins cover exact flow, block, comment, and quoted-selector YAML", () => {
    const exactFlowYaml = [
        'catalog: { "shared": "1.2.3" }',
        'catalogs: { tooling: { "shared": "2.3.4" } }',
        'overrides: { "foo@>=1 <2>bar": "3.4.5", flow: "4.5.6", alias: "npm:dependency@2.0.0" }',
        "packageExtensions: { 'fixture@1.0.0': { dependencies: { inline: '5.6.7' } } }"
    ].join("\n");
    assert.deepEqual(nonExactWorkspaceSpecifiers(exactFlowYaml), []);

    const exactBlockYaml = [
        "catalog:",
        "    shared: 1.2.3 # comments belong to YAML, not a line parser",
        "catalogs:",
        "  tooling:",
        "    shared: 2.3.4",
        "overrides: # a comment after the mapping key",
        '    "foo@>=1 <2>bar": "3.4.5"',
        "packageExtensions:",
        '    "fixture@1.0.0":',
        "        dependencies:",
        "            block: 5.6.7"
    ].join("\n");
    assert.deepEqual(nonExactWorkspaceSpecifiers(exactBlockYaml), []);
});

test("parsed workspace pins report ranged flow, block, and package-extension values", () => {
    const flowYaml = [
        "catalog: { shared: 1.2.3 }",
        "catalogs: { tooling: { shared: 2.3.4 } }",
        'overrides: { foo: "^1.2.3", "foo@>=1 <2>bar": "^3.4.5", alias: "npm:dependency@^2.0.0" }',
        "packageExtensions: { 'fixture@1.0.0': { dependencies: { inline: latest } } }"
    ].join("\n");
    assert.deepEqual(nonExactWorkspaceSpecifiers(flowYaml), [
        "overrides foo ^1.2.3",
        "overrides foo@>=1 <2>bar ^3.4.5",
        "overrides alias npm:dependency@^2.0.0",
        "packageExtensions fixture@1.0.0>dependencies>inline latest"
    ]);

    const commentedBlockYaml = [
        "catalog: { shared: 1.2.3 }",
        "catalogs: { tooling: { shared: 2.3.4 } }",
        "overrides: # range remains visible after this comment",
        '    "quoted@>=1 <2>bar": "^4.5.6"',
        "packageExtensions: { 'fixture@1.0.0': { dependencies: { block: '5.6.7 || 6.0.0' } } }"
    ].join("\n");
    assert.deepEqual(nonExactWorkspaceSpecifiers(commentedBlockYaml), [
        "overrides quoted@>=1 <2>bar ^4.5.6",
        "packageExtensions fixture@1.0.0>dependencies>block 5.6.7 || 6.0.0"
    ]);
});

test("workspace pin parsing fails closed on malformed YAML and missing sections", () => {
    assert.throws(() => readWorkspaceConfig("catalog: [unclosed"));
    assert.throws(() => readWorkspaceConfig("catalog: {}\noverrides: {}\npackageExtensions: {}"), /pnpm-workspace.yaml catalogs/u);
    assert.throws(() => readWorkspaceConfig("catalog: {}\ncatalogs: {}\npackageExtensions: {}"), /pnpm-workspace.yaml overrides/u);
    assert.throws(
        () => readWorkspaceConfig("catalog: {}\ncatalogs: {}\noverrides: []\npackageExtensions: {}"),
        /pnpm-workspace.yaml overrides must be a YAML mapping/u
    );
});

test("external dependency and catalog specifiers pin exact releases", () => {
    const catalogs = workspaceCatalogs();
    const manifestOffenders = dependencyDeclarations()
        .filter(({ name, specifier }) => !specifier.startsWith("workspace:") && !hasCatalogReference(specifier, name, catalogs))
        .filter(({ specifier }) => !hasExactReleaseSpecifier(specifier))
        .map(({ name, workspace, specifier }) => [workspace || "root", name, specifier].join(" "));
    const catalogOffenders = [...catalogs].flatMap(([catalog, entries]) =>
        [...entries]
            .filter(([, specifier]) => !hasExactReleaseSpecifier(specifier))
            .map(([name, specifier]) => ["catalog", catalog, name, specifier].join(" "))
    );
    const workspaceYaml = readFileSync(path.join(repositoryRoot, "pnpm-workspace.yaml"), "utf8");
    const workspaceOffenders = workspaceOverrideSpecifiers(workspaceYaml)
        .filter(
            ({ name, specifier }) =>
                !hasCatalogReference(specifier, overrideTargetPackageName(name), catalogs) && !hasExactReleaseSpecifier(specifier)
        )
        .map(({ section, name, specifier }) => ["pnpm-workspace.yaml", section, name, specifier].join(" "));

    assert.deepEqual([...manifestOffenders, ...catalogOffenders, ...workspaceOffenders], []);
});

test("workspace manifests and parsed pin config agree with the pnpm lockfile", () => {
    const workspaceYaml = readFileSync(path.join(repositoryRoot, "pnpm-workspace.yaml"), "utf8");
    const config = readWorkspaceConfig(workspaceYaml);
    const lockfile = workspaceLockfile(readFileSync(path.join(repositoryRoot, "pnpm-lock.yaml"), "utf8"));
    const lockCatalogs = yamlMapping(lockfile.catalogs, "pnpm-lock.yaml catalogs");

    assert.deepEqual(Object.keys(lockCatalogs).sort(compareStrings), config.catalogs.keys().toArray().sort(compareStrings));
    for (const [catalogName, entries] of config.catalogs) {
        const lockedEntries = yamlMapping(lockCatalogs[catalogName], `pnpm-lock.yaml catalogs.${catalogName}`);
        assert.deepEqual(Object.keys(lockedEntries).sort(compareStrings), entries.keys().toArray().sort(compareStrings));
        for (const [name, specifier] of entries) {
            const locked = yamlMapping(lockedEntries[name], `pnpm-lock.yaml catalogs.${catalogName}.${name}`);
            assert.equal(locked.specifier, specifier, `${catalogName} catalog specifier for ${name}`);
            const resolvedVersion = exactReleaseVersion(specifier);
            assert.ok(resolvedVersion, `${catalogName} catalog specifier for ${name} is exact`);
            assert.equal(locked.version, resolvedVersion, `${catalogName} catalog resolution for ${name}`);
        }
    }

    assert.deepEqual(
        lockfile.overrides,
        resolvedWorkspaceOverrides(config, config.catalogs),
        "pnpm-lock.yaml preserves resolved workspace overrides"
    );
    // Package extensions are not compared here: the lockfile records only their
    // checksum, which a frozen install verifies against this configuration.

    const importers = yamlMapping(lockfile.importers, "pnpm-lock.yaml importers");
    const declarations = dependencyDeclarations();
    for (const workspace of WORKSPACES) {
        const importerName = workspace.directory || ".";
        const importer = yamlMapping(importers[importerName], `pnpm-lock.yaml importers.${importerName}`);
        for (const section of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
            const expected = declarations.filter((declaration) => declaration.workspace === workspace.directory && declaration.section === section);
            const lockedValue = importer[section];
            const lockedEntries = lockedValue === undefined ? {} : yamlMapping(lockedValue, `pnpm-lock.yaml importers.${importerName}.${section}`);
            assert.deepEqual(
                Object.keys(lockedEntries).sort(compareStrings),
                expected.map(({ name }) => name).sort(compareStrings),
                `${importerName} ${section} dependency names match`
            );
            for (const declaration of expected) {
                const locked = yamlMapping(
                    lockedEntries[declaration.name],
                    `pnpm-lock.yaml importers.${importerName}.${section}.${declaration.name}`
                );
                assert.equal(locked.specifier, declaration.specifier, `${importerName} ${section} specifier for ${declaration.name}`);
                assert.equal(
                    lockedRelease(locked.version),
                    declaredRelease(declaration, config.catalogs),
                    `${importerName} ${section} resolution for ${declaration.name}`
                );
            }
        }
    }
});
test("the catalog states only versions more than one workspace declares", () => {
    // A catalog entry no second workspace reads is a version nobody keeps in
    // step, and it reads as shared when it is not.
    const workspacesByName = new Map<string, Set<string>>();
    for (const declaration of dependencyDeclarations()) {
        const workspaces = workspacesByName.get(declaration.name);
        if (workspaces) workspaces.add(declaration.workspace);
        else workspacesByName.set(declaration.name, new Set([declaration.workspace]));
    }
    const offenders: string[] = [];
    const tied = new Set(CATALOG_RELEASE_TIES.flat());
    for (const [catalogName, entries] of workspaceCatalogs()) {
        for (const name of entries.keys()) {
            const workspaces = workspacesByName.get(name);
            if ((!workspaces || workspaces.size < 2) && !tied.has(name)) {
                offenders.push(`catalog "${catalogName}" states "${name}", which ${workspaces?.size ?? 0} workspace(s) declare`);
            }
        }
    }
    assert.deepEqual(offenders, []);
});

test("a tied release names one version in the catalog", () => {
    const catalogs = workspaceCatalogs();
    for (const [first, second] of CATALOG_RELEASE_TIES) {
        const firstVersion = catalogs.get("default")?.get(first);
        const secondVersion = catalogs.get("default")?.get(second);
        assert.ok(firstVersion, `the default catalog states "${first}"`);
        assert.ok(secondVersion, `the default catalog states "${second}"`);
        assert.equal(firstVersion, secondVersion, `"${first}" and "${second}" must name the same release`);
    }
});

test("the TypeScript alias carries the compiler's version", () => {
    // The root and the Runtime invoke the compiler through an alias because
    // they also install the API package under the name `typescript`. If the
    // alias named another release, those two workspaces would type-check with
    // a different compiler than the rest of the repository.
    const catalogs = workspaceCatalogs();
    const compiler = catalogs.get("default")?.get("typescript");
    const alias = catalogs.get("default")?.get("typescript7");
    assert.ok(compiler, "the default catalog states the compiler's version");
    assert.equal(alias, `npm:typescript@${compiler}`);
});
