import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";

/**
The script every Console page downloads before it is interactive.

The root layout renders the shell -- the navigation rail, the command palette
trigger, the form navigation owner -- on every page, so every module the
shell's client components reach statically is in the bundle of every page.
Two things used to ride there that no page needed up front, and together
they were 213 kB of the 941 kB each page loaded:

  - zod and the core's Control API schemas, because the command palette read
    two identifier predicates from a core module that also builds zod
    schemas at load time, and a module that runs code at load time cannot be
    dropped by the bundler;
  - Ariakit's dialog and combobox, which only the palette's dialog uses, and
    which the palette now loads on the operator's first intent.

These tests walk the static import graph from the layout's client
boundaries and fail when either comes back.
*/

const consoleRoot = resolve(import.meta.dirname, "..");
const coreSource = resolve(consoleRoot, "../core/src");
const corePackage = JSON.parse(readFileSync(resolve(consoleRoot, "../core/package.json"), "utf8")) as {
    sideEffects?: unknown;
    exports?: Record<string, string>;
};

/**
The core module a published subpath names, so a Console page that reads the
core through a subpath is walked exactly like one that reads the root barrel.
*/
function coreSubpathModule(specifier: string): string | null {
    const published = corePackage.exports?.["." + specifier.slice("@simulatorlife/autodev-core".length)];
    return published === undefined ? null : resolve(consoleRoot, "../core", published.replace(/^\.\//u, ""));
}

interface ImportEdge {
    readonly specifier: string;
    readonly names: readonly string[] | "all";
}

const MODULE_STATEMENT = /^(?:import|export)\b[^;]*;/gmu;
const SPECIFIER = /["']([^"']+)["'];$/u;
const NAMED_CLAUSE = /^\{([^}]*)\}$/u;

/**
The names one import clause brings in as values; type-only names are erased
and never reach the bundle.
*/
function valueNames(clause: string): readonly string[] | "all" {
    const named = NAMED_CLAUSE.exec(clause);
    if (named === null) return "all";
    return named[1]!
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0 && !part.startsWith("type "))
        .map((part) => {
            const alias = part.indexOf(" as ");
            return (alias === -1 ? part : part.slice(0, alias)).trim();
        });
}

/**
The value imports of one module.
*/
function staticImports(source: string): ImportEdge[] {
    const edges: ImportEdge[] = [];
    const statements = source.match(MODULE_STATEMENT) ?? [];
    for (const statement of statements) {
        const specifier = SPECIFIER.exec(statement)?.[1];
        if (specifier === undefined) continue;
        const fromIndex = statement.lastIndexOf(" from ");
        if (fromIndex === -1) {
            if (statement.startsWith("import ")) edges.push({ specifier, names: "all" });
            continue;
        }
        const head = statement.slice(statement.indexOf(" ") + 1, fromIndex).trim();
        if (head.startsWith("type ")) continue;
        const names = valueNames(head);
        if (names === "all" || names.length > 0) edges.push({ specifier, names });
    }
    return edges;
}

const TYPESCRIPT_FILE = /\.tsx?$/u;

function resolveRelative(from: string, specifier: string): string | null {
    const target = resolve(dirname(from), specifier);
    for (const candidate of [target, `${target}.ts`, `${target}.tsx`, join(target, "index.ts")]) {
        if (existsSync(candidate) && TYPESCRIPT_FILE.test(candidate)) return candidate;
    }
    return null;
}

const coreFiles = (readdirSync(coreSource, { recursive: true }) as string[])
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .map((file) => join(coreSource, file));

/**
The core module that declares an exported value, which is the module the
bundler keeps once the package is marked free of side effects.
*/
function coreModuleDeclaring(name: string): string {
    const declaration = new RegExp(String.raw`^export\s+(?:async\s+)?(?:function\*?|const|let|class|enum)\s+${name}\b`, "mu");
    const owners = coreFiles.filter((file) => declaration.test(readFileSync(file, "utf8")));
    assert.equal(owners.length, 1, `exactly one core module declares ${name}`);
    return owners[0]!;
}

/**
Every module reachable from the client boundaries below `entry`, and the package imports they make.
*/
function clientGraph(entry: string): { readonly modules: Set<string>; readonly packages: Map<string, string> } {
    const modules = new Set<string>();
    const packages = new Map<string, string>();
    const serverSeen = new Set<string>();

    const visitClient = (file: string): void => {
        if (modules.has(file)) return;
        modules.add(file);
        const edges = staticImports(readFileSync(file, "utf8"));
        for (const edge of edges) {
            if (edge.specifier.startsWith(".")) {
                const target = resolveRelative(file, edge.specifier);
                if (target !== null) visitClient(target);
                continue;
            }
            if (edge.specifier === "@simulatorlife/autodev-core") {
                assert.notEqual(edge.names, "all", `${relative(consoleRoot, file)} must import named values from the core`);
                for (const name of edge.names as readonly string[]) visitClient(coreModuleDeclaring(name));
                continue;
            }
            if (edge.specifier.startsWith("@simulatorlife/autodev-core/")) {
                const published = coreSubpathModule(edge.specifier);
                assert.ok(published !== null, `${relative(consoleRoot, file)} imports an unpublished core subpath`);
                visitClient(published!);
                continue;
            }
            if (!packages.has(edge.specifier)) packages.set(edge.specifier, relative(resolve(consoleRoot, ".."), file));
        }
    };

    const visitServer = (file: string): void => {
        if (serverSeen.has(file)) return;
        serverSeen.add(file);
        const source = readFileSync(file, "utf8");
        if (/^\s*["']use client["']/mu.test(source)) {
            visitClient(file);
            return;
        }
        for (const edge of staticImports(source)) {
            if (!edge.specifier.startsWith(".")) continue;
            const target = resolveRelative(file, edge.specifier);
            if (target !== null) visitServer(target);
        }
    };

    visitServer(entry);
    return { modules, packages };
}

const shell = clientGraph(join(consoleRoot, "app", "layout.tsx"));

test("the core package lets the bundler drop the modules a page does not use", () => {
    // Without this, importing one constant from the core's barrel keeps every
    // module the barrel re-exports, and with them every schema the core builds.
    assert.equal(corePackage.sideEffects, false);
});

test("no Console page or shell pulls a schema library into its client bundle", () => {
    assert.ok(shell.modules.size > 0, "the walk must find the shell's client modules");
    assert.ok(
        [...shell.modules].some((file) => file.endsWith(join("navigation", "CommandPalette.ts"))),
        "the walk must reach the command palette trigger"
    );
    const zodImporter = shell.packages.get("zod");
    assert.equal(zodImporter, undefined, `zod is reachable from every page through ${zodImporter ?? ""}`);

    const appDirectory = join(consoleRoot, "app");
    const pathCollator = new Intl.Collator();
    const pages = (readdirSync(appDirectory, { recursive: true }) as string[])
        .filter((file) => /(?:^|[\\/])page\.tsx?$/u.test(file))
        .sort((left, right) => pathCollator.compare(left, right));
    assert.ok(pages.length > 0, "the walk must inspect Console pages");
    for (const page of pages) {
        const graph = clientGraph(join(appDirectory, page));
        const pageZodImporter = graph.packages.get("zod");
        assert.equal(pageZodImporter, undefined, `zod is reachable from /${page} through ${pageZodImporter ?? ""}`);
    }
});

test("the command palette's dialog is loaded when it is wanted, not with every page", () => {
    const ariakitImporter = shell.packages.get("@ariakit/react");
    assert.equal(ariakitImporter, undefined, `Ariakit is reachable from every page through ${ariakitImporter ?? ""}`);
    assert.ok(
        [...shell.modules].every((file) => !file.endsWith("CommandPaletteDialog.ts")),
        "the palette's dialog must not be a static import of the shell"
    );
    const trigger = readFileSync(join(consoleRoot, "src", "components", "navigation", "CommandPalette.ts"), "utf8");
    assert.match(trigger, /import\("\.\/CommandPaletteDialog\.ts"\)/u, "the trigger loads the dialog on demand");
    assert.match(trigger, /onPointerEnter:\s*preloadCommandPaletteDialog/u, "a pointer reaching the trigger warms the dialog");
    assert.match(trigger, /onFocus:\s*preloadCommandPaletteDialog/u, "the focus reaching the trigger warms the dialog");
});
