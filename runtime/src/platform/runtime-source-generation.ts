/**
The installed Runtime source tree, published as immutable generations.

Bridges run from `$CODEX_HOME/src` under launchd `KeepAlive`, so one can
(re)start at any moment of an install. Rewriting that tree file by file let
a starting process load an updated module beside an old one that lacked a
subpath or symbol the update imported (`ERR_PACKAGE_PATH_NOT_EXPORTED:
'./shared/compaction'`), and `KeepAlive` crash-looped it until the install
finished. No ordering of per-file writes closes that window.

So the tree a process can load is never written in place. Each install
builds a complete, read-only tree at `$CODEX_HOME/.src-<hash>`, named by its
content, and then repoints the `$CODEX_HOME/src` symlink at it with one
`rename`. If a protected generation at the canonical name is corrupt, the
replacement gets a unique incarnation suffix so the old path remains intact
while its workers still hold it.
Node resolves a module's realpath, and every later import -- a lazy
`import()` included -- relative to that, so a process stays on the
generation it started on for its whole life. Generations are siblings at the
top of `$CODEX_HOME`, so module-relative paths (`../..` is `$CODEX_HOME`,
`../../vendor`, the `node_modules` walk-up) resolve as they did when `src`
was a directory.

A replaced generation is kept for {@link GENERATION_RETENTION_MS} after it
stops being current: long-lived Codex sessions and the MCP servers they
started still import from it.
*/
import { randomBytes } from "node:crypto";
import {
    chmodSync,
    closeSync,
    constants,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    renameSync,
    rmSync,
    symlinkSync,
    utimesSync,
    writeFileSync
} from "node:fs";
import path from "node:path";

import { tryAcquireDirectoryLease } from "@simulatorlife/autodev-data/files";
import { isProcessAlive } from "@simulatorlife/autodev-data/subprocess";

import { isPathEntryPresent } from "../shared/path-entry.ts";
import {
    isRuntimeSourceGenerationName,
    isRuntimeSourceGenerationNameMatchingTree,
    RUNTIME_SOURCE_GENERATION_PREFIX,
    runtimeSourceGenerationName,
    type RuntimeSourceTree
} from "../shared/runtime-source-release.ts";
import { compareStrings } from "../shared/sorting.ts";
import { ingressGenerationsStateFile } from "./install-state.ts";
import { doesRuntimeLinkMatch } from "./runtime-files.ts";

/**
The `$CODEX_HOME` entry every launcher, hook and service imports through.
*/
export const RUNTIME_SOURCE_LINK = "src";
/**
In-progress builds: `.src-<hash>.tmp-<pid>`.
*/
const BUILD_MARKER = ".tmp-";
/**
In-progress swaps: `src.swap-<pid>`.
*/
const SWAP_PREFIX = `${RUNTIME_SOURCE_LINK}.swap-`;
/**
How long a replaced generation outlives its replacement.
*/
export const GENERATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface RuntimeSourceGenerationResult {
    /**
  The current generation's directory name, `.src-<hash>`.
  */
    readonly generation: string;
    /**
  Whether `$CODEX_HOME/src` was repointed by this call.
  */
    readonly swapped: boolean;
    /**
  Generations and abandoned build artifacts this call removed.
  */
    readonly collected: readonly string[];
}

/**
The generation `$CODEX_HOME/src` points at, or null when it is not a link.
*/
export function currentRuntimeSourceGeneration(codexHome: string): string | null {
    try {
        return path.basename(readlinkSync(path.join(codexHome, RUNTIME_SOURCE_LINK)));
    } catch {
        return null;
    }
}

/**
Verify that the installed Runtime source generation names the content
tree this checkout expects, and that its package manifest and `node_modules`
link inside the generation match.
*/
export function checkRuntimeSourceGeneration(
    codexHome: string,
    tree: RuntimeSourceTree
): {
    readonly generation: boolean;
    readonly manifest: boolean;
    readonly nodeModules: boolean;
} {
    const generation = currentRuntimeSourceGeneration(codexHome);
    const isGeneration = generation !== null && isRuntimeSourceGenerationNameMatchingTree(generation, tree);
    const manifestPath = path.join(codexHome, RUNTIME_SOURCE_LINK, "package.json");
    const expectedManifest = tree.files.get("package.json");
    let isManifest = false;
    if (expectedManifest !== undefined) {
        try {
            const stat = lstatSync(manifestPath);
            isManifest = stat.isFile() && !stat.isSymbolicLink() && readFileSync(manifestPath).equals(Buffer.from(expectedManifest));
        } catch {
            isManifest = false;
        }
    }
    const nodeModules =
        doesRuntimeLinkMatch(tree.nodeModules, path.join(codexHome, RUNTIME_SOURCE_LINK, "node_modules")) && existsSync(tree.nodeModules);
    return { generation: isGeneration, manifest: isManifest, nodeModules };
}

/**
Publish `tree` as a generation, make it current, and collect generations
past their retention while never collecting releases protected by the live
ingress, its workers, or rollback. Reinstalling an already current tree leaves
the publication link in place.
*/
export function materializeRuntimeSourceGeneration(
    codexHome: string,
    tree: RuntimeSourceTree,
    now = Date.now(),
    protectedGenerations: ReadonlySet<string> = resolveProtectedRuntimeGenerations(codexHome)
): RuntimeSourceGenerationResult {
    const contentName = runtimeSourceGenerationName(tree);
    const generation = generationForTree(codexHome, contentName, tree, protectedGenerations);
    const previous = currentRuntimeSourceGeneration(codexHome);
    let isSwapped = false;
    if (!didPrepareExistingGeneration(codexHome, generation, tree, protectedGenerations)) {
        publishGeneration(codexHome, generation, tree);
    }
    if (previous !== generation) {
        const lease = tryAcquireDirectoryLease(path.join(codexHome, generation), "shared");
        if (lease === null) {
            throw new Error("Runtime release is unavailable for publication: " + generation);
        }
        try {
            swapCurrentGeneration(codexHome, generation, now);
            isSwapped = true;
        } finally {
            closeSync(lease);
        }
    }
    return {
        generation,
        swapped: isSwapped,
        collected: collectGenerations(codexHome, generation, now, protectedGenerations)
    };
}

/**
Read the release names pinned by the Router ingress supervisor for itself,
its workers, and rollback. Keeping a release also retains its dependency closure.
*/
export function resolveProtectedRuntimeGenerations(codexHome: string): Set<string> {
    const protectedSet = new Set<string>();
    const current = currentRuntimeSourceGeneration(codexHome);
    if (current) protectedSet.add(current);
    const stateFile = ingressGenerationsStateFile(codexHome);
    try {
        const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as {
            protectedReleases?: unknown;
        };
        const releases = parsed?.protectedReleases;
        if (!Array.isArray(releases) || !releases.every((item): item is string => typeof item === "string" && isRuntimeSourceGenerationName(item))) {
            throw new Error("Invalid Router release protection snapshot");
        }
        for (const release of releases) protectedSet.add(release);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return protectedSet;
        // An unreadable or malformed snapshot is not evidence that rollback
        // releases are unreferenced. Keep every source generation (and therefore
        // its dependency closure) until the protected state is readable again.
        for (const name of readdirSync(codexHome)) {
            if (name.startsWith(RUNTIME_SOURCE_GENERATION_PREFIX)) {
                protectedSet.add(name);
            }
        }
    }
    return protectedSet;
}

/**
Build the tree beside its final name and rename it into place, so a
generation directory only ever exists complete.
*/
function generationForTree(codexHome: string, contentName: string, tree: RuntimeSourceTree, protectedGenerations: ReadonlySet<string>): string {
    const target = path.join(codexHome, contentName);
    if (isRuntimeGenerationMatchingTree(target, tree)) return contentName;

    const current = currentRuntimeSourceGeneration(codexHome);
    if (
        current !== null &&
        current !== contentName &&
        isRuntimeSourceGenerationNameMatchingTree(current, tree) &&
        isRuntimeGenerationMatchingTree(path.join(codexHome, current), tree)
    )
        return current;
    const incarnations = readdirSync(codexHome)
        .filter((name) => name !== current && name !== contentName && isRuntimeSourceGenerationNameMatchingTree(name, tree))
        .sort(compareStrings);
    for (const incarnation of incarnations) {
        if (isRuntimeGenerationMatchingTree(path.join(codexHome, incarnation), tree)) return incarnation;
    }
    if (!isPathEntryPresent(target) || !isProtectedGeneration(codexHome, contentName, protectedGenerations)) return contentName;

    for (let attempt = 0; attempt < 8; attempt++) {
        const generation = contentName + "-" + randomBytes(8).toString("hex");
        if (!isPathEntryPresent(path.join(codexHome, generation))) return generation;
    }
    throw new Error("Could not allocate a protected Runtime source generation incarnation for " + contentName);
}

function didPrepareExistingGeneration(
    codexHome: string,
    generation: string,
    tree: RuntimeSourceTree,
    protectedGenerations: ReadonlySet<string>
): boolean {
    const target = path.join(codexHome, generation);
    if (!isPathEntryPresent(target)) return false;
    if (isRuntimeGenerationMatchingTree(target, tree)) {
        protectRuntimeGeneration(target);
        return true;
    }

    const targetStat = lstatSync(target, { throwIfNoEntry: false });
    if (!targetStat?.isDirectory() || targetStat.isSymbolicLink()) {
        throw new Error("Runtime source generation path is not a directory: " + generation);
    }
    if (isProtectedGeneration(codexHome, generation, protectedGenerations)) {
        throw new Error("Refusing to replace protected Runtime source generation with mismatched content: " + generation);
    }

    const lease = tryAcquireDirectoryLease(target, "exclusive");
    if (lease === null) {
        throw new Error("Runtime source generation is in use and cannot be repaired: " + generation);
    }
    try {
        if (isRuntimeGenerationMatchingTree(target, tree)) {
            protectRuntimeGeneration(target);
            return true;
        }
        if (isProtectedGeneration(codexHome, generation, protectedGenerations)) {
            throw new Error("Refusing to replace protected Runtime source generation with mismatched content: " + generation);
        }
        removeRuntimeGeneration(target);
        return false;
    } finally {
        closeSync(lease);
    }
}

function isProtectedGeneration(codexHome: string, generation: string, protectedGenerations: ReadonlySet<string>): boolean {
    return (
        protectedGenerations.has(generation) ||
        currentRuntimeSourceGeneration(codexHome) === generation ||
        resolveProtectedRuntimeGenerations(codexHome).has(generation)
    );
}

function protectRuntimeGeneration(directory: string): void {
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory()) protectRuntimeGeneration(entryPath);
        else if (entry.isFile()) chmodSync(entryPath, 0o444);
        else if (!entry.isSymbolicLink()) throw new Error("Unexpected file in Runtime source generation: " + entry.name);
    }
    chmodSync(directory, 0o555);
}

function makeRuntimeGenerationWritable(directory: string): void {
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (!info?.isDirectory() || info.isSymbolicLink()) return;
    chmodSync(directory, (info.mode & 0o777) | 0o700);
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.isDirectory()) makeRuntimeGenerationWritable(path.join(directory, entry.name));
    }
}

function removeRuntimeGeneration(directory: string): void {
    makeRuntimeGenerationWritable(directory);
    rmSync(directory, { recursive: true, force: true });
}

function isRuntimeGenerationMatchingTree(directory: string, tree: RuntimeSourceTree): boolean {
    try {
        const directoryStat = lstatSync(directory);
        if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return false;
        const nodeModulesPath = path.join(directory, "node_modules");
        const nodeModulesStat = lstatSync(nodeModulesPath);
        if (!nodeModulesStat.isSymbolicLink() || readlinkSync(nodeModulesPath) !== tree.nodeModules) return false;

        const actualFiles = new Map<string, Buffer>();
        if (!didReadGenerationFiles(directory, "", actualFiles) || actualFiles.size !== tree.files.size) return false;
        for (const [relativePath, expectedContent] of tree.files) {
            const actualContent = actualFiles.get(relativePath);
            if (!actualContent || !actualContent.equals(Buffer.from(expectedContent))) return false;
        }
        return true;
    } catch {
        return false;
    }
}

function didReadGenerationFiles(directory: string, relative: string, files: Map<string, Buffer>): boolean {
    try {
        const entries = readdirSync(path.join(directory, relative), { withFileTypes: true });
        for (const entry of entries) {
            if (relative === "" && entry.name === "node_modules") continue;
            const child = path.join(relative, entry.name);
            const childPath = path.join(directory, child);
            if (entry.isDirectory()) {
                const info = lstatSync(childPath, { throwIfNoEntry: false });
                if (!info?.isDirectory() || info.isSymbolicLink() || !didReadGenerationFiles(directory, child, files)) return false;
            } else if (entry.isFile()) {
                const content = readGenerationFile(childPath);
                if (content === null) return false;
                files.set(child, content);
            } else {
                return false;
            }
        }
        return true;
    } catch {
        return false;
    }
}

function readGenerationFile(filePath: string): Buffer | null {
    let descriptor: number | null = null;
    try {
        descriptor = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const info = fstatSync(descriptor);
        if (!info.isFile() || info.nlink !== 1) return null;
        return readFileSync(descriptor);
    } catch {
        return null;
    } finally {
        if (descriptor !== null) closeSync(descriptor);
    }
}

function publishGeneration(codexHome: string, generation: string, tree: RuntimeSourceTree): void {
    const target = path.join(codexHome, generation);
    if (isPathEntryPresent(target)) {
        if (isRuntimeGenerationMatchingTree(target, tree)) {
            protectRuntimeGeneration(target);
            return;
        }
        throw new Error("Runtime source generation target changed during publication: " + generation);
    }
    const build = `${target}${BUILD_MARKER}${process.pid}`;
    removeRuntimeGeneration(build);
    for (const [relativePath, content] of tree.files) {
        const filePath = path.join(build, relativePath);
        mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o755 });
        writeFileSync(filePath, content, { mode: 0o644 });
    }
    symlinkSync(tree.nodeModules, path.join(build, "node_modules"));
    protectRuntimeGeneration(build);
    try {
        renameSync(build, target);
    } catch (error) {
        // A concurrent install published the same content first.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
        removeRuntimeGeneration(build);
    }
    if (!isRuntimeGenerationMatchingTree(target, tree)) {
        throw new Error("Published Runtime source generation did not match its content address: " + generation);
    }
}

/**
Repoint `$CODEX_HOME/src` at `generation` with one `rename` over the link.

The replaced generation's mtime records when it stopped being current, which
is what its retention counts from. A `src` that is still a plain directory
-- an installation from before generations -- is moved aside as a
generation first; it ages out like any other.
*/
function swapCurrentGeneration(codexHome: string, generation: string, now: number): void {
    const link = path.join(codexHome, RUNTIME_SOURCE_LINK);
    const previous = currentRuntimeSourceGeneration(codexHome);
    if (previous === null && isPathEntryPresent(link)) {
        const retired = `${RUNTIME_SOURCE_GENERATION_PREFIX}directory-${now}`;
        renameSync(link, path.join(codexHome, retired));
        markReplaced(path.join(codexHome, retired), now);
    }
    const swap = path.join(codexHome, `${SWAP_PREFIX}${process.pid}`);
    rmSync(swap, { force: true });
    symlinkSync(generation, swap);
    renameSync(swap, link);
    if (previous !== null) markReplaced(path.join(codexHome, previous), now);
}

function markReplaced(directory: string, now: number): void {
    const time = new Date(now);
    try {
        utimesSync(directory, time, time);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
}

/**
Remove generations replaced more than the retention ago, and the build
directories and swap links of installs that died before finishing.
*/
function collectGenerations(codexHome: string, current: string, now: number, protectedGenerations: ReadonlySet<string> = new Set()): string[] {
    const collected: string[] = [];
    for (const name of readdirSync(codexHome)) {
        const entry = path.join(codexHome, name);
        const abandoned = (name.startsWith(RUNTIME_SOURCE_GENERATION_PREFIX) && name.includes(BUILD_MARKER)) || name.startsWith(SWAP_PREFIX);
        if (abandoned) {
            const abandonedPid = Number(name.slice(name.lastIndexOf("-") + 1));
            if (isProcessAlive(abandonedPid)) continue;
            removeRuntimeGeneration(entry);
        } else if (
            name === current ||
            !name.startsWith(RUNTIME_SOURCE_GENERATION_PREFIX) ||
            protectedGenerations.has(name) ||
            !didCollectExpiredGeneration(codexHome, name, now)
        ) {
            continue;
        }
        collected.push(name);
    }
    return collected;
}

function didCollectExpiredGeneration(codexHome: string, name: string, now: number): boolean {
    const directory = path.join(codexHome, name);
    if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return false;
    const lease = tryAcquireDirectoryLease(directory, "exclusive");
    if (lease === null) return false;
    try {
        if (now - lstatSync(directory).mtimeMs < GENERATION_RETENTION_MS || resolveProtectedRuntimeGenerations(codexHome).has(name)) {
            return false;
        }
        removeRuntimeGeneration(directory);
        return true;
    } finally {
        closeSync(lease);
    }
}
