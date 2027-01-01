/**
Executable source dependency closure for installation and ingress identity.
*/
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import type TypeScript from "typescript6";

import type { RuntimeSourceTree } from "../shared/runtime-source-release.ts";
import { compareStrings } from "../shared/sorting.ts";

const RUNTIME_CODE_EXTENSION = /\.(?:ts|js|mjs)$/u;
const RUNTIME_IMPORT_EXTENSION = /\.(?:ts|js|mjs|json)$/u;
const require = createRequire(import.meta.url);
const URL_SCHEME = /^[a-z][a-z\d+.-]*:/iu;

/**
The compiler is over 9 MB of source, which has to be read and compiled. Only
reading a release's imports needs it, while every Router worker and command loads this
module, so it is loaded on first use.
*/
function typescript(): typeof TypeScript {
    return require("typescript6") as typeof TypeScript;
}

/**
A literal module-relative URL may name a child-process or Worker entrypoint
rather than an import. Its code must be shipped with the importing module.
*/
function runtimeModuleUrl(ts: typeof TypeScript, node: TypeScript.Node): string | null {
    if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== "URL") return null;
    const [target, base] = node.arguments ?? [];
    if (
        !target ||
        !base ||
        !ts.isStringLiteralLike(target) ||
        !ts.isPropertyAccessExpression(base) ||
        base.name.text !== "url" ||
        !ts.isMetaProperty(base.expression) ||
        base.expression.keywordToken !== ts.SyntaxKind.ImportKeyword ||
        !RUNTIME_CODE_EXTENSION.test(target.text) ||
        URL_SCHEME.test(target.text) ||
        target.text.startsWith("/")
    )
        return null;
    return target.text.startsWith(".") ? target.text : "./" + target.text;
}

/**
Find repository-relative runtime dependencies in a module's source. Include
static imports and re-exports that survive type erasure, and dynamic
`import()` calls with a literal specifier. The `TypeKeyword` import phase marks
type-only declarations. Deferred imports still require their target modules.
*/
const RUNTIME_EXTERNAL_IMPORT_ANNOTATION = /(?:^|[^A-Za-z0-9_-])@runtime-external-import(?:$|[^A-Za-z0-9_-])/u;

function hasRuntimeExternalImportAnnotation(file: TypeScript.SourceFile, expression: TypeScript.Expression): boolean {
    const leadingTrivia = file.text.slice(expression.getFullStart(), expression.getStart(file));
    const comments = leadingTrivia.match(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu) ?? [];
    return comments.some((comment) => RUNTIME_EXTERNAL_IMPORT_ANNOTATION.test(comment));
}

function runtimeImportSpecifiers(modulePath: string, source: string): { specifiers: string[]; hasComputedImport: boolean } {
    const ts = typescript();
    const file = ts.createSourceFile(modulePath, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    const specifiers: string[] = [];
    let hasComputedImport = false;
    const addSpecifier = (specifier: TypeScript.Expression | undefined): void => {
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

    const visit = (node: TypeScript.Node): void => {
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            const specifier = node.arguments[0];
            if (specifier === undefined || ts.isStringLiteralLike(specifier) || !hasRuntimeExternalImportAnnotation(file, specifier)) {
                addSpecifier(specifier);
            }
        }
        const moduleUrl = runtimeModuleUrl(ts, node);
        if (moduleUrl !== null) specifiers.push(moduleUrl);
        ts.forEachChild(node, visit);
    };
    visit(file);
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
boundary for external dependencies (including workspace packages). If an
unannotated computed import prevents proving a narrow closure, include the whole
source tree rather than silently ignoring it.
*/
/**
The Runtime package manifest the installed ingress resolves its own imports
through.
*/
interface IngressManifest {
    readonly name: string;
    readonly type: "module";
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
    return { name: manifest.name, type: manifest.type, exports: manifest.exports };
}

/**
Resolve one import specifier of an ingress module to the module it names, or
`null` when the specifier names nothing the closure follows.
*/
function resolveIngressImport(specifier: string, modulePath: string, manifest: IngressManifest, usedExports: Map<string, string>): string | null {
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

function checkedRuntimeSource(root: string, modulePath: string, importer: string, explicit: ReadonlySet<string>): string {
    const isSource = modulePath.startsWith("runtime/src/");
    const isCanonical = modulePath.split("/").every((part) => !["..", ".", ""].includes(part));
    const absolute = path.resolve(root, modulePath);
    if (
        !isCanonical ||
        !absolute.startsWith(root + path.sep) ||
        !modulePath.startsWith("runtime/") ||
        (!explicit.has(modulePath) && (!isSource || !RUNTIME_IMPORT_EXTENSION.test(modulePath)))
    ) {
        throw new Error(`Runtime dependency outside installation scope: ${modulePath} (imported by ${importer})`);
    }
    if (!existsSync(absolute)) throw new Error(`Missing Runtime dependency: ${modulePath} (imported by ${importer})`);
    if (realpathSync(absolute) !== absolute || !lstatSync(absolute).isFile()) {
        throw new Error(`Runtime dependency is not a regular source file: ${modulePath} (imported by ${importer})`);
    }
    return absolute;
}

/**
Resolve the installed source inventory from intentional entry points and
assets, following executable imports (including package self-imports).
Only regular files within Runtime source, or explicitly named external
assets, may be copied. Unannotated computed imports cannot prove this closure.
*/
export function resolveRuntimeModuleClosure(repositoryRoot: string, roots: readonly string[], runtimePackage: unknown): string[] {
    const manifest = parseIngressManifest(JSON.stringify(runtimePackage));
    const root = realpathSync(repositoryRoot);
    const explicit = new Set(roots);
    const pending = roots.map((modulePath) => ({ modulePath, importer: "installation roots" }));
    const visited = new Set<string>();
    const usedExports = new Map<string, string>();
    while (pending.length > 0) {
        const { modulePath, importer } = pending.pop()!;
        if (visited.has(modulePath)) continue;
        const absolute = checkedRuntimeSource(root, modulePath, importer, explicit);
        visited.add(modulePath);
        if (!modulePath.startsWith("runtime/src/") || !RUNTIME_CODE_EXTENSION.test(modulePath)) continue;
        const { specifiers, hasComputedImport } = runtimeImportSpecifiers(modulePath, readFileSync(absolute, "utf8"));
        if (hasComputedImport) throw new Error(`Computed Runtime import cannot be materialized: ${modulePath}`);
        for (const specifier of specifiers) {
            const target = resolveIngressImport(specifier, modulePath.slice("runtime/".length), manifest, usedExports);
            if (target !== null) pending.push({ modulePath: "runtime/" + target.split(path.sep).join("/"), importer: modulePath });
        }
    }
    return [...visited].sort(compareStrings);
}
