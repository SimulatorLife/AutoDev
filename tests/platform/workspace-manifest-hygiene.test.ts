import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { compareStrings } from "@simulatorlife/autodev-core";
import * as ts from "typescript6";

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
                declarations.push({ name, workspace: workspace.directory, specifier });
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
One entry of the default catalog: an indented key and the version it states.

The workspace file states its own indentation width, so an entry is matched
by the indentation it carries, not by a fixed number of spaces.
*/
const CATALOG_ENTRY = /^[ \t]+['"]?([^'":\s]+)['"]?:[ \t]*(\S+)[ \t]*$/u;

/**
One named catalog's own line: an indented name and nothing else.
*/
const NAMED_CATALOG = /^[ \t]+([^:'"\s]+):[ \t]*$/u;

/**
One entry of a named catalog: a deeper indented key and its version.
*/
const NAMED_CATALOG_ENTRY = /^[ \t]+['"]?([^'":\s]+)['"]?:[ \t]*(\S+)[ \t]*$/u;

/**
The entries of the default catalog.
*/
function readDefaultCatalog(lines: readonly string[]): Map<string, string> {
    const entries = new Map<string, string>();
    const start = lines.findIndex((line) => /^catalog:[ \t]*$/u.test(line));
    if (start === -1) return entries;
    const block = lines.slice(start + 1);
    for (const line of block) {
        // A line in the first column ends the block.
        if (/^\S/u.test(line)) break;
        const entry = CATALOG_ENTRY.exec(line);
        if (entry?.[1] && entry[2]) entries.set(entry[1], entry[2]);
    }
    return entries;
}

/**
The named catalogs: each is an indented name followed by its own entries.
*/
function readNamedCatalogs(lines: readonly string[]): Map<string, Map<string, string>> {
    const catalogs = new Map<string, Map<string, string>>();
    const start = lines.findIndex((line) => /^catalogs:[ \t]*$/u.test(line));
    if (start === -1) return catalogs;
    const block = lines.slice(start + 1);
    let entries: Map<string, string> | undefined;
    for (const line of block) {
        // A line in the first column ends the block.
        if (/^\S/u.test(line)) break;
        const named = NAMED_CATALOG.exec(line);
        if (named?.[1]) {
            entries = new Map<string, string>();
            catalogs.set(named[1], entries);
            continue;
        }
        const entry = NAMED_CATALOG_ENTRY.exec(line);
        if (entry?.[1] && entry[2]) entries?.set(entry[1], entry[2]);
    }
    return catalogs;
}

/**
The catalogs of a pnpm workspace file, by catalog name.

The blocks are maps of a package name to a version, so they are read line by
line rather than with a YAML parser: the repository does not depend on one to
read its workspace file, and a map of string pairs needs none.
*/
function readCatalogs(workspaceYaml: string): Map<string, Map<string, string>> {
    const lines = workspaceYaml.split("\n");
    const catalogs: [string, Map<string, string>][] = [["default", readDefaultCatalog(lines)]];
    for (const [name, entries] of readNamedCatalogs(lines)) {
        catalogs.push([name, entries]);
    }
    return new Map(catalogs);
}

/**
The workspace file's catalogs.
*/
function workspaceCatalogs(): Map<string, Map<string, string>> {
    return readCatalogs(readFileSync(path.join(repositoryRoot, "pnpm-workspace.yaml"), "utf8"));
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
