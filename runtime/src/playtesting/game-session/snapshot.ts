/**
Materialise the source an operator chose to have played as a read-only,
content-addressed tree that nothing the game does can change.

Git runs with a private index, without hooks, filters, an fsmonitor or a
fetch, and the operator's index and working tree are only ever read.
Credential files are left out even when they are tracked.
*/
import { createHash } from "node:crypto";
import { closeSync, constants, type Stats } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { compareStrings, type PlaytestLaunchSnapshot } from "@simulatorlife/autodev-core";
import { isPathWithin } from "@simulatorlife/autodev-data/files";
import { commandFailureMessage, type CommandOptions, runCommand } from "@simulatorlife/autodev-data/subprocess";

import { mapConcurrentOrdered } from "../../shared/map-concurrent-ordered.ts";
import { ensurePrivateDirectory } from "../../shared/private-service-files.ts";
import { tryAcquireRuntimeDirectoryLease } from "../../shared/runtime-directory-lease.ts";
import { removePrivateTree } from "./private-tree.ts";

export type GameSnapshotFailure = "not-a-repository" | "no-commit" | "snapshot-too-large" | "snapshot-unstable" | "git-failed";

export class GameSnapshotError extends Error {
    readonly code: GameSnapshotFailure;

    constructor(code: GameSnapshotFailure, message: string, cause?: unknown) {
        super(message, { cause });
        this.name = "GameSnapshotError";
        this.code = code;
    }
}

export interface GameSnapshotOmission {
    readonly path: string;
    readonly reason: "credential-file" | "link-leaves-snapshot" | "submodule" | "special-file";
}

interface GameSnapshotBounds {
    readonly maxFiles: number;
    readonly maxBytes: number;
}

const GAME_SNAPSHOT_BOUNDS: GameSnapshotBounds = { maxFiles: 100_000, maxBytes: 2 * 1024 * 1024 * 1024 };

export interface GameSnapshot {
    readonly identity: PlaytestLaunchSnapshot;
    /**
  The read-only tree.
  */
    readonly tree: string;
    /**
  Every file and link in the tree, snapshot-relative and sorted.
  */
    readonly paths: readonly string[];
    readonly omitted: readonly GameSnapshotOmission[];
    /**
  Let the snapshot be pruned once nobody else uses it.
  */
    release(): void;
}

export interface GameSnapshotRequest {
    readonly workspace: string;
    readonly source: "commit" | "working-tree";
    readonly root: string;
    readonly signal?: AbortSignal;
    readonly bounds?: GameSnapshotBounds;
    readonly environment?: NodeJS.ProcessEnv;
    /**
  Test seam: runs after each pass over a working tree.
  */
    readonly afterCopyPass?: () => Promise<void>;
}

type SnapshotIdentityFacts = Pick<PlaytestLaunchSnapshot, "source" | "commit" | "dirty">;

interface CopyContext {
    readonly request: GameSnapshotRequest;
    readonly bounds: GameSnapshotBounds;
    readonly tree: string;
    readonly omitted: Map<string, GameSnapshotOmission["reason"]>;
}

const COPY_CONCURRENCY = 32;
const COPY_BUFFER_BYTES = 256 * 1024;
const MAX_COPY_PASSES = 4;
const UNUSED_SNAPSHOTS_KEPT = 3;
const PUBLISH_ATTEMPTS = 5;
const GIT_TIMEOUT_MS = 120_000;
const GIT_LIST_BYTES = 64 * 1024 * 1024;
const SNAPSHOT_RECORD = "snapshot.json";
const CREDENTIAL_FILES: ReadonlySet<string> = new Set([".npmrc", ".netrc", ".git-credentials"]);
const CREDENTIAL_DIRECTORIES: ReadonlySet<string> = new Set([".ssh", ".aws", ".gnupg"]);
const LINE_BREAK = /\r?\n/u;
const TREE_ENTRY_PATTERN = /^(\d{6}) (?:blob|commit) [a-f\d]+ +(\d+|-)\t([\s\S]+)$/u;
const REGULAR_GIT_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);

/**
Files that hold credentials by convention. Matched without regard to case,
because the operator's filesystem may not distinguish it.
*/
function isCredentialPath(relativePath: string): boolean {
    const segments = relativePath.toLowerCase().split("/");
    const name = segments.at(-1) ?? "";
    return name.startsWith(".env") || CREDENTIAL_FILES.has(name) || segments.some((segment) => CREDENTIAL_DIRECTORIES.has(segment));
}

function gitEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
    // Global configuration stays readable: it names the operator's own ignore
    // file, and an ignored file must never be copied.
    const inherited = ["PATH", "HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"].flatMap((name) => {
        const value = environment[name];
        return value === undefined ? [] : [[name, value] as const];
    });
    return {
        HOME: homedir(),
        ...Object.fromEntries(inherited),
        LC_ALL: "C",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        GIT_NO_LAZY_FETCH: "1"
    };
}

interface GitOptions {
    readonly index?: string;
    readonly input?: string;
    readonly configuration?: readonly string[];
}

function runGit(request: GameSnapshotRequest, arguments_: readonly string[], options: GitOptions = {}) {
    const config = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "core.sparseCheckout=false", ...(options.configuration ?? [])];
    const commandOptions: CommandOptions = {
        cwd: request.workspace,
        env: { ...gitEnvironment(request.environment ?? process.env), ...(options.index !== undefined && { GIT_INDEX_FILE: options.index }) },
        timeoutMs: GIT_TIMEOUT_MS,
        maxOutput: GIT_LIST_BYTES,
        stripFinalNewline: false,
        signal: request.signal,
        ...(options.input !== undefined && { input: options.input })
    };
    return runCommand("git", [...config.flatMap((entry) => ["-c", entry]), ...arguments_], commandOptions);
}

async function git(request: GameSnapshotRequest, arguments_: readonly string[], options: GitOptions = {}): Promise<string> {
    const result = await runGit(request, arguments_, options);
    if (result.status === 0) return result.stdout;
    request.signal?.throwIfAborted();
    throw new GameSnapshotError("git-failed", commandFailureMessage("git", arguments_.slice(0, 1), result).slice(0, 2000));
}

function assertWithinBounds(bounds: GameSnapshotBounds, files: number, bytes: number): void {
    if (files > bounds.maxFiles || bytes > bounds.maxBytes) {
        throw new GameSnapshotError(
            "snapshot-too-large",
            `The game's files exceed what a playtest snapshot may hold (${String(bounds.maxFiles)} files, ${String(bounds.maxBytes)} bytes).`
        );
    }
}

async function resolveHead(request: GameSnapshotRequest): Promise<string | null> {
    const result = await runGit(request, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    return result.status === 0 ? result.stdout.trim() : null;
}

/**
Configuration that turns every content filter the repository defines into a
no-op: a filter is a command line this snapshot must not run.
*/
async function disabledFilters(request: GameSnapshotRequest): Promise<readonly string[]> {
    const result = await runGit(request, ["config", "--name-only", "--get-regexp", String.raw`^filter\..*\.(clean|smudge|process|required)$`]);
    const names = new Set(
        result.stdout
            .split(LINE_BREAK)
            .filter(Boolean)
            .map((key) => key.slice(0, key.lastIndexOf(".")))
    );
    return [...names].flatMap((name) => [`${name}.clean=`, `${name}.smudge=`, `${name}.process=`, `${name}.required=false`]);
}

/**
Check out the tracked files of a commit through a temporary index.
*/
async function checkOutCommit(context: CopyContext, commit: string, index: string): Promise<void> {
    const { request, bounds, omitted } = context;
    const listing = await git(request, ["ls-tree", "-r", "-l", "-z", "--full-tree", commit]);
    const admitted: string[] = [];
    let bytes = 0;
    for (const record of listing.split("\0")) {
        if (record === "") continue;
        const entry = TREE_ENTRY_PATTERN.exec(record);
        if (entry === null) throw new GameSnapshotError("git-failed", "Git listed a tree entry Runtime cannot read.");
        const [, mode = "", size = "0", relativePath = ""] = entry;
        if (isCredentialPath(relativePath)) omitted.set(relativePath, "credential-file");
        else if (mode === "120000" || REGULAR_GIT_MODES.has(mode)) {
            admitted.push(relativePath);
            bytes += Number(size);
        } else omitted.set(relativePath, "submodule");
    }
    assertWithinBounds(bounds, admitted.length, bytes);
    await git(request, ["read-tree", commit], { index });
    await git(request, ["checkout-index", "-z", "--stdin", "--force", `--prefix=${context.tree}/`], {
        index,
        input: admitted.map((entry) => `${entry}\0`).join(""),
        configuration: ["core.symlinks=true", ...(await disabledFilters(request))]
    });
}

/**
What identifies one version of a file on disk.
*/
function fileVersion(stat: Stats): string {
    return [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode].join(":");
}

async function realpathOrNull(target: string): Promise<string | null> {
    try {
        return await realpath(target);
    } catch {
        return null;
    }
}

async function lstatOrNull(target: string): Promise<Stats | null> {
    try {
        return await lstat(target);
    } catch (error) {
        if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
        throw error;
    }
}

/**
Copy the bytes of one opened regular file, up to `limit` of them.
*/
async function copyRegularFile(source: string, target: string, limit: number): Promise<Stats | null> {
    const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await input.stat();
        if (!stat.isFile()) return null;
        const output = await open(target, "wx", stat.mode & 0o100 ? 0o700 : 0o600);
        try {
            const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
            let copied = 0;
            for (;;) {
                // eslint-disable-next-line no-await-in-loop -- one stream, in order
                const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
                if (bytesRead === 0) return stat;
                copied += bytesRead;
                if (copied > limit) throw new GameSnapshotError("snapshot-too-large", "A game file grew beyond what a playtest snapshot may hold.");
                // eslint-disable-next-line no-await-in-loop -- one stream, in order
                await output.write(buffer, 0, bytesRead);
            }
        } finally {
            await output.close();
        }
    } finally {
        await input.close();
    }
}

/**
Copy one working-tree entry and return the version that was copied, or null
when it is not (or no longer) something a snapshot holds.
*/
async function copyWorkingTreeEntry(context: CopyContext, relativePath: string): Promise<string | null> {
    const { request, tree, bounds, omitted } = context;
    const source = path.join(request.workspace, relativePath);
    const target = path.join(tree, relativePath);
    await rm(target, { recursive: true, force: true });
    const stat = await lstatOrNull(source);
    if (stat === null) return null;
    if (stat.isDirectory()) {
        omitted.set(relativePath, "submodule");
        return null;
    }
    // A directory swapped for a link would lead outside the working tree.
    const parent = path.dirname(source);
    if ((await realpathOrNull(parent)) !== parent) return null;
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    if (stat.isSymbolicLink()) {
        await symlink(await readlink(source), target);
        return fileVersion(stat);
    }
    if (!stat.isFile()) {
        omitted.set(relativePath, "special-file");
        return null;
    }
    const copied = await copyRegularFile(source, target, bounds.maxBytes);
    return copied === null ? null : fileVersion(copied);
}

async function listWorkingTree(context: CopyContext): Promise<ReadonlySet<string>> {
    const listing = await git(context.request, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    const paths = new Set<string>();
    for (const entry of listing.split("\0")) {
        if (entry === "") continue;
        // Git lists an embedded repository as a directory.
        const relativePath = entry.endsWith("/") ? entry.slice(0, -1) : entry;
        if (isCredentialPath(relativePath)) context.omitted.set(relativePath, "credential-file");
        else paths.add(relativePath);
    }
    assertWithinBounds(context.bounds, paths.size, 0);
    return paths;
}

/**
Copy the working tree until one pass finds nothing changed since it was
copied, so the snapshot is a state the files were really in together.
*/
async function copyWorkingTree(context: CopyContext): Promise<void> {
    const { request, tree, bounds } = context;
    const copied = new Map<string, string | null>();
    /* eslint-disable no-await-in-loop -- each pass verifies the one before it */
    for (let pass = 0; pass < MAX_COPY_PASSES; pass += 1) {
        const paths = await listWorkingTree(context);
        for (const relativePath of copied.keys()) {
            if (paths.has(relativePath)) continue;
            copied.delete(relativePath);
            context.omitted.delete(relativePath);
            await rm(path.join(tree, relativePath), { force: true });
        }
        const current = await mapConcurrentOrdered([...paths], COPY_CONCURRENCY, async (relativePath) => {
            const stat = await lstatOrNull(path.join(request.workspace, relativePath));
            return { relativePath, bytes: stat?.isFile() ? stat.size : 0, version: stat === null || stat.isDirectory() ? null : fileVersion(stat) };
        });
        assertWithinBounds(
            bounds,
            current.length,
            current.reduce((total, entry) => total + entry.bytes, 0)
        );
        const changed = current.filter((entry) => !copied.has(entry.relativePath) || copied.get(entry.relativePath) !== entry.version);
        if (pass > 0 && changed.length === 0) return;
        await mapConcurrentOrdered(changed, COPY_CONCURRENCY, async ({ relativePath }) => {
            request.signal?.throwIfAborted();
            copied.set(relativePath, await copyWorkingTreeEntry(context, relativePath));
        });
        await request.afterCopyPass?.();
    }
    /* eslint-enable no-await-in-loop */
    throw new GameSnapshotError("snapshot-unstable", "The working tree kept changing while it was copied. Try again once it is still.");
}

async function isWorkingTreeDirty(request: GameSnapshotRequest): Promise<boolean> {
    const result = await runGit(request, ["status", "--porcelain", "-z", "--untracked-files=normal", "--ignore-submodules=all"]);
    if (result.status !== 0 && result.failure !== "output_limit") {
        throw new GameSnapshotError("git-failed", commandFailureMessage("git", ["status"], result).slice(0, 2000));
    }
    return result.stdout.length > 0;
}

async function listTree(directory: string, prefix = ""): Promise<string[]> {
    const paths: string[] = [];
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
        const relativePath = prefix + entry.name;

        if (entry.isDirectory()) {
            // eslint-disable-next-line no-await-in-loop -- one directory at a time bounds open descriptors
            const nested = await listTree(path.join(directory, entry.name), `${relativePath}/`);
            paths.push(...nested);
        } else paths.push(relativePath);
    }
    return paths;
}

/**
Whether following a link can only end inside the tree. A link to something
that is not there is kept when its own target stays inside.
*/
async function isLinkContained(tree: string, relativePath: string): Promise<boolean> {
    const link = path.join(tree, relativePath);
    const target = await readlink(link);
    if (path.isAbsolute(target) || !isPathWithin(tree, path.resolve(path.dirname(link), target))) return false;
    try {
        return isPathWithin(tree, await realpath(link));
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
}

async function removeEscapingLinks(context: CopyContext): Promise<void> {
    const { tree, omitted } = context;
    const paths = await listTree(tree);
    /* eslint-disable no-await-in-loop -- removing one link can change where the next leads */
    for (const relativePath of paths) {
        const target = path.join(tree, relativePath);
        const stat = await lstat(target);
        if (!stat.isSymbolicLink() || (await isLinkContained(tree, relativePath))) continue;
        await rm(target);
        omitted.set(relativePath, "link-leaves-snapshot");
    }
    /* eslint-enable no-await-in-loop */
}

interface TreeEntry {
    readonly path: string;
    readonly identity: string;
    readonly bytes: number;
}

/**
Identify one entry by mode and content, and make it read-only.
*/
async function sealEntry(tree: string, relativePath: string): Promise<TreeEntry> {
    const target = path.join(tree, relativePath);
    const stat = await lstat(target);
    if (stat.isSymbolicLink()) return { path: relativePath, identity: `120000 ${await readlink(target)}`, bytes: 0 };
    const isExecutable = (stat.mode & 0o100) !== 0;
    const handle = await open(target, "r");
    try {
        const hash = createHash("sha256");
        const content = handle.createReadStream({ autoClose: false });
        for await (const chunk of content) hash.update(chunk as Buffer);
        await handle.chmod(isExecutable ? 0o500 : 0o400);
        return { path: relativePath, identity: `${isExecutable ? "100755" : "100644"} ${hash.digest("hex")}`, bytes: stat.size };
    } finally {
        await handle.close();
    }
}

async function sealDirectories(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
        // eslint-disable-next-line no-await-in-loop -- one directory at a time bounds open descriptors
        if (entry.isDirectory()) await sealDirectories(path.join(directory, entry.name));
    }
    await chmod(directory, 0o500);
}

interface SnapshotRecord {
    readonly contentDigest: string;
    readonly bytes: number;
    readonly paths: readonly string[];
}

async function sealTree(tree: string): Promise<SnapshotRecord> {
    const listed = await listTree(tree);
    const paths = listed.toSorted(compareStrings);
    const entries = await mapConcurrentOrdered(paths, COPY_CONCURRENCY, (relativePath) => sealEntry(tree, relativePath));
    await sealDirectories(tree);
    const hash = createHash("sha256");
    for (const entry of entries) hash.update(`${entry.path}\0${entry.identity}\0`);
    return { contentDigest: hash.digest("hex"), bytes: entries.reduce((total, entry) => total + entry.bytes, 0), paths };
}

function snapshotsDirectory(root: string): string {
    return path.join(root, "snapshots");
}

/**
Publish a sealed staging directory under its digest, or use the snapshot that
is already there. The returned descriptor holds the shared lease.
*/
async function publishSnapshot(
    root: string,
    staging: string,
    contentDigest: string
): Promise<{ readonly directory: string; readonly lease: number }> {
    const directory = path.join(snapshotsDirectory(root), contentDigest);
    /* eslint-disable no-await-in-loop -- a concurrent prune may remove the directory between two tries */
    for (let attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt += 1) {
        try {
            await rename(staging, directory);
        } catch (error) {
            if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        }
        const lease = tryAcquireRuntimeDirectoryLease(directory, "shared");
        if (lease !== null) return { directory, lease };
    }
    /* eslint-enable no-await-in-loop */
    throw new GameSnapshotError("snapshot-unstable", "The game snapshot could not be published.");
}

async function assertRepositoryRoot(request: GameSnapshotRequest): Promise<void> {
    const result = await runGit(request, ["rev-parse", "--show-toplevel"]);
    if (result.status !== 0 || (await realpathOrNull(result.stdout.trimEnd())) !== request.workspace) {
        throw new GameSnapshotError("not-a-repository", "The workspace is not the root of a Git checkout.");
    }
}

async function captureSource(context: CopyContext, staging: string): Promise<SnapshotIdentityFacts> {
    const { request } = context;
    const { source } = request;
    const commit = await resolveHead(request);
    if (source === "commit") {
        if (commit === null) throw new GameSnapshotError("no-commit", "The workspace has no commit to play.");
        await checkOutCommit(context, commit, path.join(staging, "index"));
        return { source, commit, dirty: false };
    }
    await copyWorkingTree(context);
    const dirty = commit === null || (await isWorkingTreeDirty(request));
    if ((await resolveHead(request)) !== commit) {
        throw new GameSnapshotError("snapshot-unstable", "The checkout moved to another commit while it was copied. Try again once it is still.");
    }
    return { source, commit, dirty };
}

/**
Materialise one snapshot and hold it until `release`.
*/
export async function materializeGameSnapshot(input: GameSnapshotRequest): Promise<GameSnapshot> {
    const request = { ...input, workspace: await realpath(input.workspace) };
    const { root } = request;
    const stagingRoot = path.join(root, "staging");
    for (const directory of [root, stagingRoot, snapshotsDirectory(root)]) ensurePrivateDirectory(directory);
    await assertRepositoryRoot(request);
    const staging = await mkdtemp(path.join(stagingRoot, "s-"));
    // Held for as long as the copy runs, so a prune never takes it.
    const stagingLease = tryAcquireRuntimeDirectoryLease(staging, "shared");
    try {
        const tree = path.join(staging, "tree");
        await mkdir(tree, { mode: 0o700 });
        const context: CopyContext = { request, bounds: request.bounds ?? GAME_SNAPSHOT_BOUNDS, tree, omitted: new Map() };
        const facts = await captureSource(context, staging);
        await removeEscapingLinks(context);
        const record = await sealTree(tree);
        await rm(path.join(staging, "index"), { force: true });
        await writeFile(path.join(staging, SNAPSHOT_RECORD), JSON.stringify(record), { mode: 0o400 });
        const { directory, lease } = await publishSnapshot(root, staging, record.contentDigest);
        const now = new Date();
        await utimes(directory, now, now);
        let isReleased = false;
        return {
            identity: {
                ...facts,
                contentDigest: record.contentDigest,
                fileCount: record.paths.length,
                bytes: record.bytes,
                omittedCount: context.omitted.size
            },
            tree: path.join(directory, "tree"),
            paths: record.paths,
            omitted: Array.from(context.omitted, ([omittedPath, reason]) => ({ path: omittedPath, reason })),
            release() {
                if (isReleased) return;
                isReleased = true;
                closeSync(lease);
            }
        };
    } finally {
        if (stagingLease !== null) closeSync(stagingLease);
        await removePrivateTree(staging);
    }
}

async function removeUnleased(directory: string): Promise<void> {
    const lease = tryAcquireRuntimeDirectoryLease(directory, "exclusive");
    if (lease === null) return;
    try {
        await removePrivateTree(directory);
    } finally {
        closeSync(lease);
    }
}

/**
Remove abandoned copies and every unused snapshot but the most recent few.
*/
export async function pruneGameSnapshots(root: string, keep: number = UNUSED_SNAPSHOTS_KEPT): Promise<void> {
    const list = async (parent: string) => {
        let names: string[];
        try {
            names = await readdir(parent);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw error;
        }
        const entries = await Promise.all(
            names.map(async (name) => {
                const stat = await lstatOrNull(path.join(parent, name));
                return { directory: path.join(parent, name), usedAt: stat?.mtimeMs ?? 0 };
            })
        );
        return entries.toSorted((left, right) => right.usedAt - left.usedAt).map((entry) => entry.directory);
    };
    const abandoned = await list(path.join(root, "staging"));
    const snapshots = await list(snapshotsDirectory(root));
    for (const directory of [...abandoned, ...snapshots.slice(keep)]) {
        // eslint-disable-next-line no-await-in-loop -- removal is bulk I/O; one tree at a time
        await removeUnleased(directory);
    }
}

/**
One snapshot file read as text.
*/
export type SnapshotTextRead =
    | { readonly status: "read"; readonly text: string; readonly bytes: number }
    | { readonly status: "missing" }
    | { readonly status: "too-large"; readonly bytes: number };

/**
Read one snapshot file as text, refusing anything larger than `maxBytes`.
*/
export async function readSnapshotFile(snapshot: Pick<GameSnapshot, "tree">, relativePath: string, maxBytes: number): Promise<SnapshotTextRead> {
    const target = path.join(snapshot.tree, relativePath);
    const stat = await lstatOrNull(target);
    if (!stat?.isFile()) return { status: "missing" };
    if (stat.size > maxBytes) return { status: "too-large", bytes: stat.size };
    return { status: "read", text: await readFile(target, "utf8"), bytes: stat.size };
}

/**
Read one snapshot file as text, or null when it is missing or larger than
`maxBytes`.
*/
export async function readSnapshotText(snapshot: Pick<GameSnapshot, "tree">, relativePath: string, maxBytes: number): Promise<string | null> {
    const read = await readSnapshotFile(snapshot, relativePath, maxBytes);
    return read.status === "read" ? read.text : null;
}
