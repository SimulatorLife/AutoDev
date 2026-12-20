import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";

import { atomicWriteSync } from "@simulatorlife/autodev-data/files";
import { runCheckedCommandSync } from "@simulatorlife/autodev-data/subprocess";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";

import { compareStrings } from "../shared/sorting.ts";

export type RuntimeFileMode = 0o644 | 0o755;

export interface RulesyncGenerateOptions {
    readonly configPath?: string;
    readonly inputRoots?: readonly string[];
    readonly targets?: readonly string[];
    readonly features?: readonly string[];
    readonly outputRoots?: readonly string[];
    readonly global?: boolean;
    readonly check?: boolean;
    readonly silent?: boolean;
    readonly delete?: boolean;
}

const RULESYNC_WORKER_SCRIPT = String.raw`
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { parentPort } from "node:worker_threads";
const origCwd = process.cwd.bind(process);
let activeCwd = origCwd();
process.cwd = () => activeCwd;
const origReadFile = fsPromises.readFile.bind(fsPromises);
let activeReadRoot = null;
let activeReadCache = null;
function resolveReadCacheKey(filePath, options) {
  if (typeof filePath !== "string" || !activeReadRoot || !activeReadCache) return null;
  let encKey;
  if (options == null) {
    encKey = "buffer";
  } else if (options === "utf8" || options === "utf-8") {
    encKey = "utf8";
  } else if (
    typeof options === "object" &&
    !options.signal &&
    !options.flag &&
    (options.encoding === "utf8" || options.encoding === "utf-8")
  ) {
    encKey = "utf8";
  } else {
    return null;
  }
  const resolved = path.isAbsolute(filePath)
    ? path.normalize(filePath)
    : path.resolve(activeReadRoot, filePath);
  const rulesyncPrefix = activeReadRoot + path.sep + ".rulesync" + path.sep;
  if (!resolved.startsWith(rulesyncPrefix)) return null;
  return resolved + "\0" + encKey;
}
fsPromises.readFile = function cachedRulesyncReadFile(filePath, options) {
  const key = resolveReadCacheKey(filePath, options);
  if (!key) return origReadFile(filePath, options);
  let pending = activeReadCache.get(key);
  if (!pending) {
    pending = origReadFile(filePath, options);
    activeReadCache.set(key, pending);
  }
  return pending.then((value) => (Buffer.isBuffer(value) ? Buffer.from(value) : value));
};
syncBuiltinESMExports();
async function runWithRulesyncReadCache(resolvedCwd, fn) {
  activeReadRoot = resolvedCwd;
  activeReadCache = new Map();
  try {
    return await fn();
  } finally {
    activeReadCache = null;
    activeReadRoot = null;
  }
}
let cachedUrl = null;
let cachedMod = null;
parentPort.on("message", async ({ rulesyncUrl, cwd, home, options, port, signal }) => {
  const prevCwd = activeCwd;
  const prevHome = process.env.HOME;
  const prevHomeDir = process.env.HOME_DIR;
  try {
    if (cachedUrl !== rulesyncUrl) {
      cachedMod = await import(rulesyncUrl);
      cachedUrl = rulesyncUrl;
    }
    const resolvedCwd = path.resolve(cwd);
    activeCwd = resolvedCwd;
    if (home !== undefined) {
      const resolvedHome = path.resolve(home);
      process.env.HOME = resolvedHome;
      process.env.HOME_DIR = resolvedHome;
    }
    const result = await runWithRulesyncReadCache(resolvedCwd, () =>
      cachedMod.generate(options)
    );
    if (result.sourceLoadFailed) {
      throw new Error(
        "Failed to load rulesync sources: " +
          result.sourceLoadFailedFeatures.join(", ")
      );
    }
    if (options.check && result.hasDiff) {
      throw new Error(
        "Files are not up to date. Run 'rulesync generate' to update."
      );
    }
    port.postMessage({ ok: true });
  } catch (error) {
    port.postMessage({
      ok: false,
      message: error && typeof error === "object" && "message" in error ? String(error.message) : String(error)
    });
  } finally {
    activeCwd = prevCwd;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = prevHomeDir;
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
    port.close();
  }
});
`;

const DIRECTORY_ENTRY_COLLATOR = new Intl.Collator();

/**
The shared Rulesync worker and its lifetime. The worker is owned by a closure
so the module itself holds no mutable top-level state.
*/
function createRulesyncWorkerHolder(): { readonly get: () => Worker; readonly release: (worker: Worker) => void } {
    let worker: Worker | null = null;
    return {
        get: () => {
            if (worker === null) {
                const created = new Worker(RULESYNC_WORKER_SCRIPT, { eval: true, execArgv: [] });
                created.unref();
                created.on("exit", () => {
                    if (worker === created) worker = null;
                });
                worker = created;
            }
            return worker;
        },
        release: (candidate) => {
            if (worker === candidate) worker = null;
        }
    };
}

const rulesyncWorkerHolder = createRulesyncWorkerHolder();

function getRulesyncWorker(): Worker {
    return rulesyncWorkerHolder.get();
}

const REPO_INSTALL_CACHE_SCHEMA = "autodev-install-cache-v1";

export interface RepositoryInstallCache {
    schema: string;
    rulesyncInstallFingerprint?: string;
    /**
  The fingerprint of the repository generation, recorded after the run that
  produced it. The repository runs the whole Rulesync configuration, so one
  fingerprint covers the run.
  */
    rulesyncGenerate?: string;
    rulesyncGitignore?: string;
    [key: string]: unknown;
}

const memoryRepositoryInstallCache = new Map<string, RepositoryInstallCache>();

function repositoryInstallCachePath(repositoryRoot: string): string | null {
    const gitDirectory = path.join(path.resolve(repositoryRoot), ".git");
    try {
        if (!lstatSync(gitDirectory).isDirectory()) return null;
    } catch {
        return null;
    }
    return path.join(gitDirectory, "autodev-install-cache.json");
}

function readDiskInstallCache(cachePath: string | null): RepositoryInstallCache | null {
    if (!cachePath || !existsSync(cachePath)) return null;
    try {
        const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<RepositoryInstallCache>;
        if (parsed.schema === REPO_INSTALL_CACHE_SCHEMA) {
            return {
                ...parsed,
                schema: REPO_INSTALL_CACHE_SCHEMA,
                ...(typeof parsed.rulesyncInstallFingerprint === "string" && {
                    rulesyncInstallFingerprint: parsed.rulesyncInstallFingerprint
                }),
                ...(typeof parsed.rulesyncGenerate === "string" && {
                    rulesyncGenerate: parsed.rulesyncGenerate
                }),
                ...(typeof parsed.rulesyncGitignore === "string" && {
                    rulesyncGitignore: parsed.rulesyncGitignore
                })
            };
        }
    } catch {
        /*
    Ignore corrupt cache file and recompute cleanly.
    */
    }
    return null;
}

/**
Reads the cached install-fingerprint record for `repositoryRoot` (memory + `.git` cache).
*/
export function readRepositoryInstallCache(repositoryRoot: string): RepositoryInstallCache {
    const resolved = path.resolve(repositoryRoot);
    const disk = readDiskInstallCache(repositoryInstallCachePath(resolved));
    if (disk) {
        memoryRepositoryInstallCache.set(resolved, disk);
        return disk;
    }
    return (
        memoryRepositoryInstallCache.get(resolved) ?? {
            schema: REPO_INSTALL_CACHE_SCHEMA
        }
    );
}

/**
Persists `cache` in memory and (when `.git` is a directory) to `.git/autodev-install-cache.json`.
*/
export function writeRepositoryInstallCache(repositoryRoot: string, cache: RepositoryInstallCache): void {
    const resolved = path.resolve(repositoryRoot);
    const cachePath = repositoryInstallCachePath(resolved);
    const onDisk = readDiskInstallCache(cachePath);
    const next: RepositoryInstallCache = {
        ...onDisk,
        ...cache,
        schema: REPO_INSTALL_CACHE_SCHEMA,
        ...(cache.rulesyncInstallFingerprint !== undefined && {
            rulesyncInstallFingerprint: cache.rulesyncInstallFingerprint
        }),
        ...(cache.rulesyncGenerate !== undefined && {
            rulesyncGenerate: cache.rulesyncGenerate
        }),
        ...(cache.rulesyncGitignore !== undefined && {
            rulesyncGitignore: cache.rulesyncGitignore
        })
    };
    memoryRepositoryInstallCache.set(resolved, next);
    if (!cachePath) return;
    try {
        atomicWriteSync(cachePath, `${JSON.stringify(next, null, 2)}\n`);
    } catch {
        /*
    Cache persistence failure is non-fatal.
    */
    }
}

function hashTreePath(hash: ReturnType<typeof createHash>, absolutePath: string, logicalName: string): void {
    let stat;
    try {
        stat = lstatSync(absolutePath);
    } catch {
        hash.update(`missing:${logicalName}\0`);
        return;
    }
    if (stat.isSymbolicLink()) {
        hash.update(`symlink:${logicalName}:${readlinkSync(absolutePath)}\0`);
        return;
    }
    if (stat.isDirectory()) {
        hash.update(`dir:${logicalName}\0`);
        const entries = readdirSync(absolutePath, { withFileTypes: true }).sort((a, b) => DIRECTORY_ENTRY_COLLATOR.compare(a.name, b.name));
        for (const entry of entries) {
            hashTreePath(hash, path.join(absolutePath, entry.name), `${logicalName}/${entry.name}`);
        }
        return;
    }
    if (!stat.isFile()) {
        return;
    }

    hash.update(`file:${logicalName}:${stat.mode & 0o777}:${stat.size}\0`);
    hash.update(readFileSync(absolutePath));
    hash.update("\0");
}

/**
Computes a deterministic SHA-256 fingerprint across relative repo paths and extra strings.
*/
export function computeRepositoryPathsFingerprint(repositoryRoot: string, relativePaths: readonly string[], extras: readonly string[] = []): string {
    const resolvedRoot = path.resolve(repositoryRoot);
    const hash = createHash("sha256");
    hash.update(`${REPO_INSTALL_CACHE_SCHEMA}\0`);
    for (const extra of extras) {
        hash.update(`extra:${extra}\0`);
    }
    const uniquePaths = [...new Set(relativePaths)].sort(compareStrings);
    for (const relativePath of uniquePaths) {
        hashTreePath(hash, path.join(resolvedRoot, relativePath), relativePath);
    }
    return hash.digest("hex");
}

/**
Reads the installed `rulesync` package version for fingerprint invalidation.
*/
export function readRulesyncPackageVersion(repositoryRoot: string): string {
    const packageJsonPath = path.join(repositoryRoot, "node_modules", "rulesync", "package.json");
    try {
        const parsed = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
            version?: unknown;
        };
        return typeof parsed.version === "string" ? parsed.version : "unknown";
    } catch {
        return "unknown";
    }
}

function computeRulesyncInstallFingerprint(repositoryRoot: string): string {
    const curatedRelative = path.join(".rulesync", "skills", ".curated");
    return computeRepositoryPathsFingerprint(
        repositoryRoot,
        [
            "rulesync.lock",
            // The npm-transport sources are pinned in their own lockfile, so a
            // changed pin must invalidate the frozen install just like a changed
            // git-transport pin does.
            "rulesync-npm.lock.json",
            "rulesync.jsonc",
            curatedRelative
        ],
        [`rulesync:${readRulesyncPackageVersion(repositoryRoot)}`]
    );
}

/**
Write the repository's generated-output exclusions with stock Rulesync.

`rulesync gitignore` reads the repository's `rulesync.jsonc` and derives the
paths the configured targets own. The repository routes those entries to
`.git/info/exclude` with `"gitignoreDestination": "gitexclude"`, which keeps
them out of the tracked `.gitignore` and out of the reach of the tools that
refuse to read a gitignored `.agents/skills/` -- Antigravity among them.

The command reads the configuration from the working directory and resolves
the exclude file through Git, so it has to run from the repository root.
*/
function computeRulesyncGitignoreFingerprint(repositoryRoot: string): string {
    return computeRepositoryPathsFingerprint(
        repositoryRoot,
        ["rulesync.jsonc", path.join(".git", "info", "exclude")],
        [`rulesync:${readRulesyncPackageVersion(repositoryRoot)}`]
    );
}

export function runRulesyncGitignore(repositoryRoot: string): void {
    const normalizedRoot = path.resolve(repositoryRoot);
    const rulesyncBin = path.join(normalizedRoot, "node_modules", ".bin", "rulesync");
    if (!existsSync(rulesyncBin)) {
        throw new Error(`missing-rulesync ${rulesyncBin}; run pnpm install --frozen-lockfile`);
    }
    const cache = process.env.AUTODEV_FORCE_RULESYNC === "1" ? null : readRepositoryInstallCache(normalizedRoot);
    const preFingerprint = computeRulesyncGitignoreFingerprint(normalizedRoot);
    if (cache?.rulesyncGitignore === preFingerprint) {
        return;
    }
    runCheckedCommandSync(rulesyncBin, ["gitignore", "--silent"], {
        cwd: normalizedRoot
    });
    const latestCache = readRepositoryInstallCache(normalizedRoot);
    writeRepositoryInstallCache(normalizedRoot, {
        ...latestCache,
        rulesyncGitignore: computeRulesyncGitignoreFingerprint(normalizedRoot)
    });
}

export function runRulesyncInstallFrozen(repositoryRoot: string): void {
    const normalizedRoot = path.resolve(repositoryRoot);
    // A repository with no lockfile has no declarative sources to install.
    // The npm-transport sources pin into their own lockfile, so either one
    // makes the frozen install meaningful.
    const hasGitLock = existsSync(path.join(normalizedRoot, "rulesync.lock"));
    const hasNpmLock = existsSync(path.join(normalizedRoot, "rulesync-npm.lock.json"));
    if (!hasGitLock && !hasNpmLock) {
        return;
    }
    const cache = process.env.AUTODEV_FORCE_RULESYNC === "1" ? null : readRepositoryInstallCache(normalizedRoot);
    const preFingerprint = computeRulesyncInstallFingerprint(normalizedRoot);
    if (cache?.rulesyncInstallFingerprint === preFingerprint) {
        return;
    }
    const rulesyncBin = path.join(normalizedRoot, "node_modules", ".bin", "rulesync");
    if (!existsSync(rulesyncBin)) {
        throw new Error(`missing-rulesync ${rulesyncBin}; run pnpm install --frozen-lockfile`);
    }
    runCheckedCommandSync(rulesyncBin, ["install", "--frozen", "--silent"], {
        cwd: normalizedRoot
    });
    const latestCache = readRepositoryInstallCache(normalizedRoot);
    writeRepositoryInstallCache(normalizedRoot, {
        ...latestCache,
        rulesyncInstallFingerprint: computeRulesyncInstallFingerprint(normalizedRoot)
    });
}

export function runRulesyncGenerate(repositoryRoot: string, options: RulesyncGenerateOptions, home?: string): void {
    const normalizedRoot = path.resolve(repositoryRoot);
    const rulesyncBin = path.join(normalizedRoot, "node_modules", ".bin", "rulesync");
    if (!existsSync(rulesyncBin)) {
        throw new Error(`missing-rulesync ${rulesyncBin}; run pnpm install --frozen-lockfile`);
    }
    const rulesyncEntry = path.join(normalizedRoot, "node_modules", "rulesync", "dist", "index.js");
    const rulesyncUrl = pathToFileURL(rulesyncEntry).href;
    const worker = getRulesyncWorker();
    const { port1, port2 } = new MessageChannel();
    const signal = new Int32Array(new SharedArrayBuffer(4));
    worker.postMessage(
        {
            rulesyncUrl,
            cwd: normalizedRoot,
            home: home === undefined ? undefined : path.resolve(home),
            options: { silent: true, ...options },
            port: port2,
            signal
        },
        [port2]
    );
    const waitStatus = Atomics.wait(signal, 0, 0, 60_000);
    const response = receiveMessageOnPort(port1)?.message as { ok: boolean; message?: string } | undefined;
    port1.close();
    if (waitStatus === "timed-out" || !response) {
        rulesyncWorkerHolder.release(worker);
        void worker.terminate();
        throw new Error(waitStatus === "timed-out" ? "rulesync generate worker timed out" : "rulesync generate worker exited unexpectedly");
    }
    if (!response.ok) {
        throw new Error(response.message ?? "rulesync generate failed");
    }
}

export function runtimeTarget(repositoryPath: string, codexHome: string, hooksDirectory = path.join(codexHome, "hooks")): string {
    if (repositoryPath.startsWith("scripts/")) return path.join(hooksDirectory, repositoryPath.slice("scripts/".length));
    const installedPath = repositoryPath.startsWith("runtime/") ? repositoryPath.slice("runtime/".length) : repositoryPath;
    return path.join(codexHome, installedPath);
}

function ensureParent(filePath: string): void {
    mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
}

/**
Atomically materialize a versioned runtime file with its execution mode.
*/
export function materializeRuntimeFile(source: string, target: string, mode: RuntimeFileMode): void {
    ensureParent(target);
    try {
        const stat = lstatSync(target);
        if (stat.isSymbolicLink()) {
            unlinkSync(target);
        } else if (stat.isFile() && (stat.mode & 0o777) === mode && readFileSync(source).equals(readFileSync(target))) {
            return;
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    atomicWriteSync(target, readFileSync(source), { mode });
}

/**
Atomically materialize generated Runtime content with its execution mode.

The installed tree's package manifest is derived from the workspace package
manifest rather than copied, so it is written from memory instead of from a
repository file.
*/
export function materializeRuntimeContent(content: string, target: string, mode: RuntimeFileMode): void {
    ensureParent(target);
    try {
        const stat = lstatSync(target);
        if (stat.isSymbolicLink()) {
            unlinkSync(target);
        } else if (stat.isFile() && (stat.mode & 0o777) === mode && readFileSync(target, "utf8") === content) {
            return;
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    atomicWriteSync(target, content, { mode });
}

export function linkRuntimeSource(source: string, target: string): void {
    if (!path.isAbsolute(source)) throw new Error(`refusing-relative-symlink-source ${source}`);
    ensureParent(target);
    try {
        const stat = lstatSync(target);
        if (stat.isSymbolicLink()) {
            if (readlinkSync(target) === source) return;
            unlinkSync(target);
        } else if (stat.isDirectory()) {
            throw new Error(`refusing to replace directory ${target}`);
        } else {
            unlinkSync(target);
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
        symlinkSync(source, target);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            const stat = lstatSync(target);
            if (stat.isSymbolicLink() && readlinkSync(target) === source) return;
            unlinkSync(target);
            symlinkSync(source, target);
        } else {
            throw error;
        }
    }
}

export function doesRuntimeLinkMatch(source: string, target: string): boolean {
    try {
        return path.isAbsolute(source) && lstatSync(target).isSymbolicLink() && readlinkSync(target) === source;
    } catch {
        return false;
    }
}

export function validateSkillSource(source: string): void {
    if (!path.isAbsolute(source)) throw new Error(`refusing-relative-skill-source ${source}`);
    const directory = lstatSync(source);
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error(`invalid-skill-directory ${source}`);
    const document = lstatSync(path.join(source, "SKILL.md"));
    if (!document.isFile() || document.isSymbolicLink()) throw new Error(`invalid-skill-document ${source}/SKILL.md`);
}

export function linkSkillSource(source: string, target: string): void {
    validateSkillSource(source);
    linkRuntimeSource(source, target);
}

export function doesSkillLinkMatch(source: string, target: string): boolean {
    try {
        validateSkillSource(source);
        if (!doesRuntimeLinkMatch(source, target)) return false;
        const skillDocument = lstatSync(path.join(target, "SKILL.md"));
        return skillDocument.isFile() && !skillDocument.isSymbolicLink();
    } catch {
        return false;
    }
}

export function doesRuntimeFileMatch(source: string, target: string): boolean {
    try {
        const stat = lstatSync(target);
        if (!stat.isFile() || stat.isSymbolicLink()) return false;
        return readFileSync(source).equals(readFileSync(target));
    } catch {
        return false;
    }
}

export function doesFileExist(filePath: string): boolean {
    try {
        lstatSync(filePath);
        return true;
    } catch {
        return false;
    }
}

export function isSymlink(filePath: string): boolean {
    try {
        return lstatSync(filePath).isSymbolicLink();
    } catch {
        return false;
    }
}

function parseMode(value: string | undefined): RuntimeFileMode {
    if (value === "0644") return 0o644;
    if (value === "0755") return 0o755;
    throw new Error(`unsupported runtime file mode: ${value ?? "(missing)"}`);
}

function cli(argv: string[]): number {
    const [command, ...arguments_] = argv;
    if (command === "target" && arguments_.length === 3) {
        writeLine(runtimeTarget(arguments_[2]!, arguments_[0]!, arguments_[1]!));
        return 0;
    }
    if (command === "copy" && arguments_.length === 3) {
        materializeRuntimeFile(arguments_[1]!, arguments_[2]!, parseMode(arguments_[0]));
        return 0;
    }
    if (command === "check" && arguments_.length === 2) return doesRuntimeFileMatch(arguments_[0]!, arguments_[1]!) ? 0 : 1;
    if (command === "link" && arguments_.length === 2) {
        linkRuntimeSource(arguments_[0]!, arguments_[1]!);
        return 0;
    }
    if (command === "check-link" && arguments_.length === 2) return doesRuntimeLinkMatch(arguments_[0]!, arguments_[1]!) ? 0 : 1;
    if (command === "link-skill" && arguments_.length === 2) {
        linkSkillSource(arguments_[0]!, arguments_[1]!);
        return 0;
    }
    if (command === "check-skill" && arguments_.length === 2) return doesSkillLinkMatch(arguments_[0]!, arguments_[1]!) ? 0 : 1;
    throw new Error(
        "usage: runtime-files target <codex-home> <hooks-dir> <repo-path> | copy <0644|0755> <source> <target> | check <source> <target> | link <source> <target> | check-link <source> <target> | link-skill <source> <target> | check-skill <source> <target>"
    );
}

function runEntryPoint(): void {
    try {
        process.exitCode = cli(process.argv.slice(2));
    } catch (error) {
        writeErrorLine(`runtime-files: ${errorMessage(error)}`);
        process.exitCode = 1;
    }
}

if (isEntryPoint(import.meta.url)) {
    runEntryPoint();
}
