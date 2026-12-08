/**
The import closure of the Runtime module manifest.

The installer copies exactly the modules `RUNTIME_MODULES` lists, so a module
the list omits is simply absent from the installed tree, and nothing notices
until a service imports it at startup. This reads every listed module's
relative imports with the TypeScript parser and reports the ones the
manifest does not list, so a gap fails the install before anything is
published instead of after a service crash-loops.
*/
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";

import type { RuntimeSourceTree } from "../shared/runtime-source-release.ts";
import { compareStrings } from "../shared/sorting.ts";

const PATH_ORDER = new Intl.Collator("en");
const DYNAMIC_IMPORT_PATTERN = /\bimport\s*\(/u;

/**
Find repository-relative runtime dependencies in a module's source. Include
static imports and re-exports that survive type erasure, and dynamic
`import()` calls with a literal specifier. The `TypeKeyword` import phase marks
type-only declarations. Deferred imports still require their target modules.
*/
function runtimeImportSpecifiers(modulePath: string, source: string): { specifiers: string[]; hasComputedImport: boolean } {
    const file = ts.createSourceFile(modulePath, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    const specifiers: string[] = [];
    let hasComputedImport = false;
    const addSpecifier = (specifier: ts.Expression | undefined): void => {
        if (specifier && ts.isStringLiteralLike(specifier)) specifiers.push(specifier.text);
        else hasComputedImport = true;
    };

    for (const statement of file.statements) {
        if (ts.isImportDeclaration(statement)) {
            if (statement.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword) {
                addSpecifier(statement.moduleSpecifier);
            }
            continue;
        }
        if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.moduleSpecifier) {
            addSpecifier(statement.moduleSpecifier);
        }
    }

    if (DYNAMIC_IMPORT_PATTERN.test(source)) {
        const visit = (node: ts.Node): void => {
            if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
                addSpecifier(node.arguments[0]);
            }
            ts.forEachChild(node, visit);
        };
        visit(file);
    }
    return { specifiers, hasComputedImport };
}

export function relativeImportsFromSource(modulePath: string, source: string): string[] {
    return runtimeImportSpecifiers(modulePath, source)
        .specifiers.filter((specifier) => specifier.startsWith("."))
        .map((specifier) => path.normalize(path.join(path.dirname(modulePath), specifier)));
}

/**
Compare the installed ingress's executable module closure, including its
shared-state policy. Package self-imports resolve using each verified
release's own exports map. The protected dependency link is a conservative
boundary for external dependencies (including workspace packages). If a
computed import prevents proving a narrow closure, include the whole source
tree rather than silently ignoring it.
*/
/**
The Runtime package manifest the installed ingress resolves its own imports
through.
*/
interface IngressManifest {
    readonly name: string;
    readonly exports: Record<string, unknown>;
}

function parseIngressManifest(manifestBytes: string | Buffer): IngressManifest {
    const manifest = JSON.parse(Buffer.from(manifestBytes).toString("utf8")) as {
        name?: unknown;
        type?: unknown;
        exports?: Record<string, unknown>;
    };
    if (manifest.name !== "@simulatorlife/autodev-runtime" || manifest.type !== "module" || !manifest.exports || typeof manifest.exports !== "object")
        throw new Error("Invalid Runtime package manifest");
    return { name: manifest.name, exports: manifest.exports };
}

/**
Resolve one import specifier of an ingress module to the module it names, or
`null` when the specifier names nothing the closure follows.
*/
function resolveIngressImport(
    specifier: string,
    modulePath: string,
    manifest: IngressManifest,
    usedExports: Map<string, string>
): string | null {
    if (specifier.startsWith(".")) {
        return path.normalize(path.join(path.dirname(modulePath), specifier));
    }
    if (specifier === manifest.name || specifier.startsWith(manifest.name + "/")) {
        const subpath = "." + specifier.slice(manifest.name.length);
        const target = manifest.exports[subpath];
        if (typeof target !== "string" || !target.startsWith("./")) throw new Error("Unsupported ingress self-import: " + specifier);
        usedExports.set(subpath, target);
        return path.normalize(target);
    }
    if (specifier.startsWith("#") || specifier.startsWith("/") || specifier.startsWith("file:")) {
        throw new Error("Unsupported ingress import: " + specifier);
    }
    return null;
}

export function ingressRuntimeFingerprint(tree: RuntimeSourceTree): string {
    const manifestBytes = tree.files.get("package.json");
    if (manifestBytes === undefined) throw new Error("Missing Runtime package manifest");
    const manifest = parseIngressManifest(manifestBytes);
    const visited = new Set<string>();
    const pending = [path.join("router", "ingress-main.ts")];
    const usedExports = new Map<string, string>();
    let isBroad = false;
    while (pending.length > 0) {
        const modulePath = pending.pop()!;
        if (visited.has(modulePath)) continue;
        const content = tree.files.get(modulePath);
        if (content === undefined) throw new Error("Missing ingress dependency: " + modulePath);
        visited.add(modulePath);
        if (!modulePath.endsWith(".ts") && !modulePath.endsWith(".js") && !modulePath.endsWith(".mjs")) continue;
        const { specifiers, hasComputedImport } = runtimeImportSpecifiers(modulePath, Buffer.from(content).toString("utf8"));
        isBroad ||= hasComputedImport;
        for (const specifier of specifiers) {
            const target = resolveIngressImport(specifier, modulePath, manifest, usedExports);
            if (target !== null) pending.push(target);
        }
    }
    const hash = createHash("sha256");
    hash.update("ingress-runtime-v1\0");
    hash.update(
        JSON.stringify([manifest.name, manifest.type, tree.nodeModules, [...usedExports].sort(([left], [right]) => compareStrings(left, right))])
    );
    const paths = [...(isBroad ? tree.files.keys() : visited)].sort(compareStrings);
    for (const modulePath of paths) {
        const content = Buffer.from(tree.files.get(modulePath)!);
        hash.update(JSON.stringify([modulePath, content.length]) + "\0");
        hash.update(content);
    }
    return hash.digest("hex");
}

/**
Every relative import reachable from the listed TypeScript modules that the
list itself does not contain, as `"<missing> (imported by <module>)"`,
sorted. Empty when the manifest is closed.
*/
export function runtimeManifestGaps(repositoryRoot: string, modules: readonly string[]): string[] {
    const listed = new Set(modules);
    const pending = modules.filter((entry) => entry.endsWith(".ts"));
    const visited = new Set<string>();
    const gaps: string[] = [];
    while (pending.length > 0) {
        const modulePath = pending.pop()!;
        if (visited.has(modulePath)) continue;
        visited.add(modulePath);
        const source = readFileSync(path.join(repositoryRoot, modulePath), "utf8");
        for (const target of relativeImportsFromSource(modulePath, source)) {
            if (!listed.has(target)) gaps.push(`${target} (imported by ${modulePath})`);
            if (target.endsWith(".ts")) pending.push(target);
        }
    }
    return gaps.sort(PATH_ORDER.compare);
}
