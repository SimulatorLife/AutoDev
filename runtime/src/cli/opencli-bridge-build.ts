/**
Build the pinned upstream Browser Bridge into a new operator-loadable release.
This command never touches Chrome, an installed extension or running services.
The source commit is pinned in the versioned patch; the dependency graph comes
from upstream's committed extension lockfile.
*/
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { compareStrings } from "@simulatorlife/autodev-core";
import { autodevHome } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { commandFailureMessage, runCommandSync } from "@simulatorlife/autodev-runtime/shared/subprocess";

import { ensurePrivateDirectory } from "../shared/private-service-files.ts";
import { opencliBridgePatchFileName, pinnedOpencliVersion } from "./opencli-version.ts";

const UPSTREAM_COMMIT = /^# Upstream commit: ([a-f0-9]{40})$/mu;
const PNPM_PIN = /^pnpm@12\.\d+\.\d+$/u;
const MANIFEST_FILE = "package.json";

export function opencliBridgeSource(repositoryRoot: string) {
    const version = pinnedOpencliVersion(readFileSync(path.join(repositoryRoot, "runtime/package.json"), "utf8"));
    if (!version) throw new Error("The Runtime must pin an exact OpenCLI version.");
    const patchFile = path.join(repositoryRoot, opencliBridgePatchFileName(version));
    const patch = readFileSync(patchFile, "utf8");
    const commit = UPSTREAM_COMMIT.exec(patch)?.[1];
    if (!commit) throw new Error("The Browser Bridge patch must pin an immutable upstream source commit.");
    const patchSha256 = createHash("sha256").update(patch).digest("hex");
    return { version, patchFile, commit, patchSha256 };
}

type Run = typeof runCommandSync;

interface PackageManifest {
    readonly dependencies?: Record<string, string>;
    readonly devDependencies?: Record<string, string>;
}

/**
The module specifiers a TypeScript source imports or re-exports statically.
*/
const IMPORT_SPECIFIER = /^\s*(?:import\s*|(?:import|export)\s[^"'(;=]*\sfrom\s*)["']([^"']+)["']/gmu;

/**
The package a bare module specifier names, or null for a relative path or a
Node built-in.
*/
function importedPackage(specifier: string): string | null {
    if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:")) return null;
    const segments = specifier.split("/");
    return specifier.startsWith("@") ? segments.slice(0, 2).join("/") : (segments[0] ?? null);
}

/**
The development dependencies the isolated extension workspace must add so
that its typecheck covers exactly the sources upstream typechecks.

Upstream's extension sources, its tests among them, import packages that
upstream declares only in its root workspace and that the extension resolves
from there: `vitest` since 2.0, `jsdom` since 2.1. The isolated extension
build cannot reach that root, so it supplies each such package at upstream's
own root range, with the `@types/` package upstream pairs it with. A package
neither manifest declares is upstream's own defect and fails the build
rather than resolving at some unpinned version. These are type-only
development dependencies; none is part of the packaged extension.
*/
export function extensionRootDevelopmentDependencies(sources: Iterable<string>, extension: PackageManifest, upstreamRoot: PackageManifest): string[] {
    const declared = (manifest: PackageManifest, name: string) => manifest.dependencies?.[name] ?? manifest.devDependencies?.[name];
    const imported = new Set<string>();
    for (const source of sources)
        for (const match of source.matchAll(IMPORT_SPECIFIER)) {
            const name = importedPackage(match[1] as string);
            if (name !== null && declared(extension, name) === undefined) imported.add(name);
        }
    const additions: string[] = [];
    for (const name of [...imported].toSorted(compareStrings)) {
        const range = declared(upstreamRoot, name)?.trim();
        if (!range) throw new Error(`Upstream does not declare ${name}, which its extension sources import.`);
        additions.push(`${name}@${range}`);
        const types = name.startsWith("@") ? null : `@types/${name}`;
        const typesRange = types === null || declared(extension, types) !== undefined ? undefined : declared(upstreamRoot, types)?.trim();
        if (types !== null && typesRange) additions.push(`${types}@${typesRange}`);
    }
    return additions;
}

/**
The TypeScript sources of the extension at `directory`.
*/
function extensionSources(directory: string): string[] {
    return readdirSync(directory, { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".ts"))
        .map((file) => readFileSync(path.join(directory, file), "utf8"));
}

/**
The published release directory for one patch digest. The builder publishes
exactly one release per digest and never overwrites one.
*/
function opencliBridgeReleaseDirectory(releaseRoot: string, source: { version: string; patchSha256: string }): string {
    return path.join(releaseRoot, `opencli-${source.version}-${source.patchSha256.slice(0, 16)}`);
}

export function buildOpencliBridge(repositoryRoot: string, releaseRoot: string, run: Run = runCommandSync): string {
    const source = opencliBridgeSource(repositoryRoot);
    ensurePrivateDirectory(releaseRoot);
    const release = opencliBridgeReleaseDirectory(releaseRoot, source);
    if (existsSync(release)) throw new Error(`Release already exists: ${release}. Do not overwrite an extension Chrome may have loaded.`);
    const checkout = mkdtempSync(path.join(tmpdir(), "autodev-opencli-source-"));
    const staging = mkdtempSync(path.join(releaseRoot, ".build-"));
    const invoke = (cwd: string, command: string, arguments_: string[]) => {
        const result = run(command, arguments_, { cwd, timeoutMs: 300_000, stdio: "pipe", maxOutput: 8 * 1024 * 1024 });
        // A failed build step is only actionable with its own diagnostics: the
        // failing command's output is the evidence of what went wrong.
        if (result.status !== 0) throw new Error(commandFailureMessage(command, arguments_, result));
        return result.stdout.trim();
    };
    try {
        invoke(checkout, "git", ["init", "--quiet"]);
        invoke(checkout, "git", ["fetch", "--no-tags", "--depth=1", "https://github.com/jackwener/opencli.git", source.commit]);
        invoke(checkout, "git", ["checkout", "--detach", "FETCH_HEAD"]);
        if (invoke(checkout, "git", ["rev-parse", "HEAD"]) !== source.commit) throw new Error("Upstream source commit mismatch.");
        const manifest = JSON.parse(readFileSync(path.join(checkout, MANIFEST_FILE), "utf8")) as { version?: string };
        if (manifest.version !== source.version) throw new Error("Upstream source version mismatch.");
        const patch = readFileSync(source.patchFile);
        if (createHash("sha256").update(patch).digest("hex") !== source.patchSha256) throw new Error("Browser Bridge patch changed during build.");
        const patchSnapshot = path.join(checkout, "autodev-bridge.patch");
        writeFileSync(patchSnapshot, patch);
        invoke(checkout, "git", ["apply", "--check", patchSnapshot]);
        invoke(checkout, "git", ["apply", patchSnapshot]);
        const extension = path.join(checkout, "extension");
        const lockfile = readFileSync(path.join(extension, "package-lock.json"));
        const lockSha256 = createHash("sha256").update(lockfile).digest("hex");
        // pnpm 12 imports the pinned foreign lockfile graph. No arbitrary
        // install-time lifecycle scripts run; esbuild uses its optional binary.
        const packageManager = JSON.parse(readFileSync(path.join(repositoryRoot, MANIFEST_FILE), "utf8")) as { packageManager?: string };
        if (!PNPM_PIN.test(packageManager.packageManager ?? "")) throw new Error("An exact pnpm 12 toolchain pin is required.");
        const extensionManifestFile = path.join(extension, MANIFEST_FILE);
        const extensionManifest = JSON.parse(readFileSync(extensionManifestFile, "utf8")) as Record<string, unknown> & PackageManifest;
        writeFileSync(extensionManifestFile, JSON.stringify({ ...extensionManifest, packageManager: packageManager.packageManager }, null, 2) + "\n");
        // Explicit workspace root confines import/install to the extension, not
        // the upstream CLI or this AutoDev checkout.
        writeFileSync(path.join(extension, "pnpm-workspace.yaml"), "packages: []\n");
        if (`pnpm@${invoke(extension, "pnpm", ["--version"])}` !== packageManager.packageManager) {
            throw new Error("Browser Bridge build is using a different pnpm version than AutoDev pins.");
        }
        invoke(extension, "pnpm", ["import"]);
        const upstreamRoot = JSON.parse(readFileSync(path.join(checkout, MANIFEST_FILE), "utf8")) as PackageManifest;
        const rootDevelopmentDependencies = extensionRootDevelopmentDependencies(
            extensionSources(path.join(extension, "src")),
            extensionManifest,
            upstreamRoot
        );
        if (rootDevelopmentDependencies.length > 0)
            invoke(extension, "pnpm", ["add", "--save-dev", "--ignore-scripts", ...rootDevelopmentDependencies]);
        invoke(extension, "pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"]);
        invoke(extension, "pnpm", ["run", "typecheck"]);
        invoke(extension, "pnpm", ["run", "build"]);
        const packageDirectory = path.join(staging, "extension");
        invoke(extension, "pnpm", ["run", "package:release", "--out", packageDirectory]);
        const packaged = JSON.parse(readFileSync(path.join(packageDirectory, "manifest.json"), "utf8")) as {
            manifest_version?: number;
            background?: { service_worker?: string };
            permissions?: string[];
            externally_connectable?: { matches?: string[] };
        };
        if (
            packaged.manifest_version !== 3 ||
            packaged.background?.service_worker !== "dist/background.js" ||
            !packaged.permissions?.includes("webNavigation") ||
            !packaged.externally_connectable?.matches?.includes("https://*.web-sandbox.oaiusercontent.com/*") ||
            !existsSync(path.join(packageDirectory, "dist/background.js"))
        ) {
            throw new Error("The packaged extension lacks the expected explicit proof capability.");
        }
        const importedLock = readFileSync(path.join(extension, "pnpm-lock.yaml"));
        const background = readFileSync(path.join(packageDirectory, "dist/background.js"), "utf8");
        // The manifest alone does not qualify the release: the packaged bundle
        // must actually carry the explicit conversation binding action and the
        // private enrollment proof it advertises.
        if (!background.includes("bind-conversation") || !background.includes("privateEnrollmentProof")) {
            throw new Error("The packaged extension does not implement the explicit conversation binding and private enrollment proof capability.");
        }
        const pnpmLockSha256 = createHash("sha256").update(importedLock).digest("hex");
        const backgroundSha256 = createHash("sha256").update(background).digest("hex");
        writeFileSync(
            path.join(staging, "build-receipt.json"),
            JSON.stringify(
                {
                    upstreamVersion: source.version,
                    upstreamCommit: source.commit,
                    patchSha256: source.patchSha256,
                    upstreamLockSha256: lockSha256,
                    pnpmLockSha256,
                    packageManager: packageManager.packageManager,
                    rootDevelopmentDependencies,
                    backgroundSha256
                },
                null,
                2
            ) + "\n"
        );
        // Publish only a fully built, checked package. Existing releases and
        // browser state are deliberately untouched.
        if (existsSync(release)) throw new Error(`Another build already published this release: ${path.join(release, "extension")}.`);
        renameSync(staging, release);
        return path.join(release, "extension");
    } finally {
        rmSync(checkout, { recursive: true, force: true });
        rmSync(staging, { recursive: true, force: true });
    }
}

if (isEntryPoint(import.meta.url)) {
    const repositoryRoot = resolveRuntimeSourceRoot(import.meta.dirname);
    const releaseRoot = path.join(autodevHome(), "browser-bridge");
    // The builder publishes one release per patch digest and never overwrites
    // one. A published release is the qualified extension, so the command
    // reports where it is instead of failing the operator's way to it.
    const source = opencliBridgeSource(repositoryRoot);
    const published = path.join(opencliBridgeReleaseDirectory(releaseRoot, source), "extension");
    // Decided once, before building: a fresh build publishes the release, so
    // asking again afterwards would report every new build as a prior one.
    const alreadyPublished = existsSync(published);
    const extension = alreadyPublished ? published : buildOpencliBridge(repositoryRoot, releaseRoot);
    writeLine(alreadyPublished ? `Browser Bridge release already published: ${extension}` : `Browser Bridge built: ${extension}`);
    writeLine(
        "No Chrome changes were made. Follow the operator-approved installation and qualification instructions in docs/chatgpt-secure-mcp-tunnel.md."
    );
}
