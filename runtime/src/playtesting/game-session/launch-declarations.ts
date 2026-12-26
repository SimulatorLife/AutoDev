/**
What a snapshot declares about running its game: packages and their scripts,
lockfiles, HTML documents and contributor docs.

These are facts for the player agent, which decides what to try. Nothing here
ranks, scores or recommends a way to launch.
*/
import path from "node:path";

import { asRecord, compareStrings, PLAYTEST_PACKAGE_MANAGERS, type PlaytestPackageManager } from "@simulatorlife/autodev-core";

import { type GameSnapshot, readSnapshotText } from "./snapshot.ts";

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_PACKAGES = 500;
const MAX_LISTED_FILES = 200;
const MAX_SCRIPT_COMMAND_LENGTH = 2000;
const HTML_DOCUMENT_PATTERN = /\.html?$/iu;
const CONTRIBUTOR_DOC_PATTERN = /^(?:readme|contributing|agents|claude|development|building|install)(?:\.(?:md|mdx|markdown|txt|rst))?$/iu;

const LOCKFILES: Readonly<Record<string, PlaytestPackageManager>> = {
    "package-lock.json": "npm",
    "npm-shrinkwrap.json": "npm",
    "pnpm-lock.yaml": "pnpm",
    "yarn.lock": "yarn",
    "bun.lock": "bun",
    "bun.lockb": "bun"
};

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

/**
Which package manager owns a package, read from the nearest lockfile and
`packageManager` field at or above it.
*/
export type GamePackageManagerDetection =
    | {
          readonly status: "resolved";
          readonly name: PlaytestPackageManager;
          /**
      The directory that owns the installation.
      */
          readonly root: string;
          readonly lockfile: string | null;
      }
    | { readonly status: "undetermined"; readonly evidence: readonly string[] }
    | { readonly status: "ambiguous"; readonly evidence: readonly string[] };

export interface GamePackageDeclaration {
    readonly path: string;
    readonly manifest: string;
    readonly name: string | null;
    readonly scripts: Readonly<Record<string, string>>;
    readonly declaresDependencies: boolean;
    readonly packageManager: GamePackageManagerDetection;
}

export interface GameLaunchDeclarations {
    readonly packages: readonly GamePackageDeclaration[];
    /**
  Manifests that are not readable JSON objects.
  */
    readonly unreadableManifests: readonly string[];
    readonly lockfiles: readonly string[];
    readonly htmlDocuments: readonly string[];
    readonly contributorDocuments: readonly string[];
    /**
  True when a list was cut to its bound.
  */
    readonly truncated: boolean;
}

interface Manifest {
    readonly path: string;
    readonly name: string | null;
    readonly scripts: Readonly<Record<string, string>>;
    readonly declaresDependencies: boolean;
    readonly packageManagerField: string | null;
}

function parentDirectories(directory: string): string[] {
    const directories = [directory];
    let current = directory;
    while (current !== ".") {
        current = path.posix.dirname(current);
        directories.push(current);
    }
    return directories;
}

function parseManifest(manifestPath: string, text: string): Manifest | null {
    let value: Record<string, unknown> | null;
    try {
        value = asRecord(JSON.parse(text)) ?? null;
    } catch {
        return null;
    }
    if (value === null) return null;
    const scripts = Object.entries(asRecord(value.scripts) ?? {}).flatMap(([name, command]) =>
        typeof command === "string" ? [[name, command.slice(0, MAX_SCRIPT_COMMAND_LENGTH)] as const] : []
    );
    return {
        path: manifestPath,
        name: typeof value.name === "string" ? value.name : null,
        scripts: Object.fromEntries(scripts),
        declaresDependencies: DEPENDENCY_FIELDS.some((field) => Object.keys(asRecord(value[field]) ?? {}).length > 0),
        packageManagerField: typeof value.packageManager === "string" ? value.packageManager : null
    };
}

function namedPackageManager(field: string): PlaytestPackageManager | null {
    const separator = field.indexOf("@");
    const name = separator === -1 ? field : field.slice(0, separator);
    return PLAYTEST_PACKAGE_MANAGERS.find((manager) => manager === name) ?? null;
}

/**
Detect the manager of one package. A `packageManager` field settles which of
several lockfiles counts; without one, two managers' lockfiles in the same
directory are ambiguous, and a field that no present lockfile matches is too.
*/
function detectPackageManager(
    packagePath: string,
    lockfiles: ReadonlyMap<string, readonly string[]>,
    manifests: ReadonlyMap<string, Manifest>
): GamePackageManagerDetection {
    const directories = parentDirectories(packagePath);
    const lockRoot = directories.find((directory) => lockfiles.has(directory));
    const declaring = directories.map((directory) => manifests.get(directory)).find((manifest) => (manifest?.packageManagerField ?? null) !== null);
    const present = lockRoot === undefined ? [] : lockfiles.get(lockRoot)!;
    const evidence = [...present, ...(declaring ? [declaring.path] : [])];
    const declared = declaring ? namedPackageManager(declaring.packageManagerField!) : null;
    if (declaring && declared === null) return { status: "undetermined", evidence };
    const managers = new Set(present.map((lockfile) => LOCKFILES[path.posix.basename(lockfile)]!));
    if (declared !== null) {
        const lockfile = present.find((candidate) => LOCKFILES[path.posix.basename(candidate)] === declared) ?? null;
        if (lockfile === null && present.length > 0) return { status: "ambiguous", evidence };
        return { status: "resolved", name: declared, root: lockRoot ?? path.posix.dirname(declaring!.path), lockfile };
    }
    const [only, ...others] = managers;
    if (only === undefined) return { status: "undetermined", evidence };
    if (others.length > 0) return { status: "ambiguous", evidence };
    return { status: "resolved", name: only, root: lockRoot!, lockfile: present[0]! };
}

function groupByDirectory(files: readonly string[]): Map<string, string[]> {
    const groups = new Map<string, string[]>();
    for (const file of files) {
        const directory = path.posix.dirname(file);
        groups.set(directory, [...(groups.get(directory) ?? []), file]);
    }
    return groups;
}

export async function readGameLaunchDeclarations(snapshot: Pick<GameSnapshot, "tree" | "paths">): Promise<GameLaunchDeclarations> {
    const named = (isMatch: (name: string) => boolean) => snapshot.paths.filter((file) => isMatch(path.posix.basename(file)));
    const manifestPaths = named((name) => name === "package.json");
    const lockfiles = named((name) => Object.hasOwn(LOCKFILES, name));
    const htmlDocuments = named((name) => HTML_DOCUMENT_PATTERN.test(name));
    const contributorDocuments = named((name) => CONTRIBUTOR_DOC_PATTERN.test(name));
    const manifests = new Map<string, Manifest>();
    const unreadableManifests: string[] = [];
    for (const manifestPath of manifestPaths.slice(0, MAX_PACKAGES)) {
        // eslint-disable-next-line no-await-in-loop -- bounded reads of small files
        const text = await readSnapshotText(snapshot, manifestPath, MAX_MANIFEST_BYTES);
        const manifest = text === null ? null : parseManifest(manifestPath, text);
        if (manifest === null) unreadableManifests.push(manifestPath);
        else manifests.set(path.posix.dirname(manifestPath), manifest);
    }
    const lockfilesByDirectory = groupByDirectory(lockfiles);
    return {
        packages: Array.from(manifests, ([packagePath, manifest]) => ({
            path: packagePath,
            manifest: manifest.path,
            name: manifest.name,
            scripts: manifest.scripts,
            declaresDependencies: manifest.declaresDependencies,
            packageManager: detectPackageManager(packagePath, lockfilesByDirectory, manifests)
        })).toSorted((left, right) => compareStrings(left.path, right.path)),
        unreadableManifests,
        lockfiles: lockfiles.slice(0, MAX_LISTED_FILES),
        htmlDocuments: htmlDocuments.slice(0, MAX_LISTED_FILES),
        contributorDocuments: contributorDocuments.slice(0, MAX_LISTED_FILES),
        truncated:
            manifestPaths.length > MAX_PACKAGES || [lockfiles, htmlDocuments, contributorDocuments].some((files) => files.length > MAX_LISTED_FILES)
    };
}
