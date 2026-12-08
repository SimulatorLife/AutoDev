import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { runCheckedCommandSync } from "../shared/subprocess.ts";
import { computeRepositoryPathsFingerprint as computeRepositoryPathsFingerprint } from "./runtime-files.ts";

export interface ConsoleBuildOptions {
    readonly repositoryRoot: string;
    readonly nodeBin?: string;
    readonly forceRebuild?: boolean;
}

export interface ConsoleBuildDependencies {
    readonly fileExists: (filePath: string) => boolean;
    readonly mkdir?: (directoryPath: string) => void;
    readonly tryCreateDir?: (directoryPath: string) => boolean;
    readonly sleepSync?: (ms: number) => void;
    readonly now?: () => number;
    readonly readDir?: (directoryPath: string) => readonly string[];
    readonly isProcessAlive?: (pid: number) => boolean;
    readonly remove: (filePath: string) => void;
    readonly rename: (from: string, to: string) => void;
    readonly readFile: (filePath: string) => string;
    readonly writeFile: (filePath: string, content: string) => void;
    readonly run: (executable: string, arguments_: readonly string[], cwd: string, environment: NodeJS.ProcessEnv) => void;
}

function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
    }
}

function didCreateDirectory(directoryPath: string): boolean {
    try {
        mkdirSync(directoryPath);
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
    }
}

function sleepSyncDefault(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function defaultDependencies(): ConsoleBuildDependencies {
    return {
        fileExists: existsSync,
        mkdir: (directoryPath) => mkdirSync(directoryPath, { recursive: true }),
        tryCreateDir: didCreateDirectory,
        sleepSync: sleepSyncDefault,
        now: Date.now,
        readDir: (directoryPath) => readdirSync(directoryPath),
        isProcessAlive: isProcessAlive,
        remove: (filePath) => rmSync(filePath, { recursive: true, force: true }),
        rename: renameSync,
        readFile: (filePath) => readFileSync(filePath, "utf8"),
        writeFile: (filePath, content) => writeFileSync(filePath, content, "utf8"),
        run: (executable, arguments_, cwd, environment) => {
            runCheckedCommandSync(executable, arguments_, {
                cwd,
                env: environment,
                stdio: "inherit"
            });
        }
    };
}

const PRODUCTION_DIST_DIR = ".next";
const PREVIOUS_DIST_DIR = ".next-previous";
const CONSOLE_BUILD_STAMP_FILE = ".autodev-build-stamp";
const CONSOLE_BUILD_FINGERPRINT_PATHS = [
    "package.json",
    "pnpm-lock.yaml",
    "tsconfig.json",
    "console/package.json",
    "console/next.config.ts",
    "console/tsconfig.json",
    "console/.env.local",
    "console/app",
    "console/src",
    "console/public",
    "core/package.json",
    "core/src",
    "data/package.json",
    "data/src"
] as const;

export function computeConsoleBuildFingerprint(repositoryRoot: string): string {
    return computeRepositoryPathsFingerprint(repositoryRoot, CONSOLE_BUILD_FINGERPRINT_PATHS);
}
const NEXT_ENV_FILE = "next-env.d.ts";
const CACHE_DIR = "cache";
const RSC_INFO_FILE = ".rscinfo";
const SEEDED_CACHE_ENTRIES = ["turbopack", "webpack", "swc", ".tsbuildinfo", ".previewinfo"] as const;
const DIGITS_ONLY_PATTERN = /^\d+$/u;

function parseStagingDirectoryPid(entry: string): number | null {
    if (!entry.startsWith(".next-staging-")) return null;
    const suffix = entry.slice(".next-staging-".length);
    const normalized = suffix.startsWith("e2e-") ? suffix.slice("e2e-".length) : suffix;
    const separatorIndex = normalized.indexOf("-");
    const pidToken = separatorIndex === -1 ? normalized : normalized.slice(0, separatorIndex);
    if (!DIGITS_ONLY_PATTERN.test(pidToken)) return null;
    const pid = Number(pidToken);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function normalizeGeneratedTypeReference(consoleRoot: string, stagingDistributionDirectory: string, dependencies: ConsoleBuildDependencies): void {
    const nextEnvironmentPath = path.join(consoleRoot, NEXT_ENV_FILE);
    if (!dependencies.fileExists(nextEnvironmentPath)) return;
    const content = dependencies.readFile(nextEnvironmentPath);
    const normalized = content.replaceAll(`./${stagingDistributionDirectory}/`, () => `./${PRODUCTION_DIST_DIR}/`);
    if (normalized !== content) dependencies.writeFile(nextEnvironmentPath, normalized);
}

function cleanStaleStagingDirectories(
    consoleRoot: string,
    currentStagingDistributionDirectory: string,
    dependencies: ConsoleBuildDependencies
): void {
    const readDirectory = dependencies.readDir ?? ((directoryPath: string) => readdirSync(directoryPath));
    const isAlive = dependencies.isProcessAlive ?? isProcessAlive;
    let entries: readonly string[];
    try {
        entries = readDirectory(consoleRoot);
    } catch {
        return;
    }
    for (const entry of entries) {
        if (entry === currentStagingDistributionDirectory) continue;
        const pid = parseStagingDirectoryPid(entry);
        if (pid !== null && pid !== process.pid && !isAlive(pid)) {
            dependencies.remove(path.join(consoleRoot, entry));
        }
    }
}

function seedStagingBuildCache(buildPath: string, stagingPath: string, dependencies: ConsoleBuildDependencies): readonly string[] {
    const buildCachePath = path.join(buildPath, CACHE_DIR);
    if (!dependencies.fileExists(buildCachePath)) return [];
    const stagingCachePath = path.join(stagingPath, CACHE_DIR);
    const ensureDirectory = dependencies.mkdir ?? ((directoryPath: string) => mkdirSync(directoryPath, { recursive: true }));
    const movedSubdirs = SEEDED_CACHE_ENTRIES.filter((subdir) => dependencies.fileExists(path.join(buildCachePath, subdir)));
    const rscInfoSource = path.join(buildCachePath, RSC_INFO_FILE);
    const hasRscInfo = dependencies.fileExists(rscInfoSource);
    if (!hasRscInfo && movedSubdirs.length === 0) return [];
    ensureDirectory(stagingCachePath);
    if (hasRscInfo) {
        dependencies.writeFile(path.join(stagingCachePath, RSC_INFO_FILE), dependencies.readFile(rscInfoSource));
    }
    // The renames in this file move whole build directories, which write-file-atomic cannot.
    for (const subdir of movedSubdirs) {
        dependencies.rename(path.join(buildCachePath, subdir), path.join(stagingCachePath, subdir));
    }
    return movedSubdirs;
}

function restoreBuildCacheOnFailure(
    buildPath: string,
    stagingPath: string,
    movedSubdirs: readonly string[],
    dependencies: ConsoleBuildDependencies
): void {
    if (movedSubdirs.length === 0 || !dependencies.fileExists(buildPath)) return;
    const buildCachePath = path.join(buildPath, CACHE_DIR);
    const stagingCachePath = path.join(stagingPath, CACHE_DIR);
    const ensureDirectory = dependencies.mkdir ?? ((directoryPath: string) => mkdirSync(directoryPath, { recursive: true }));
    ensureDirectory(buildCachePath);
    for (const subdir of movedSubdirs) {
        const stagedSubdir = path.join(stagingCachePath, subdir);
        const buildSubdir = path.join(buildCachePath, subdir);
        if (dependencies.fileExists(stagedSubdir) && !dependencies.fileExists(buildSubdir)) {
            try {
                dependencies.rename(stagedSubdir, buildSubdir);
            } catch {
                // Best-effort cache restoration on failed build.
            }
        }
    }
}

function restoreOptionalFile(filePath: string, previousContent: string | null, dependencies: ConsoleBuildDependencies): void {
    if (previousContent === null) {
        if (dependencies.fileExists(filePath)) dependencies.remove(filePath);
    } else {
        dependencies.writeFile(filePath, previousContent);
    }
}

function publishStagedBuild(stagingPath: string, buildPath: string, previousPath: string, dependencies: ConsoleBuildDependencies): void {
    if (dependencies.fileExists(previousPath)) dependencies.remove(previousPath);
    const hadCurrentBuild = dependencies.fileExists(buildPath);
    if (hadCurrentBuild) dependencies.rename(buildPath, previousPath);
    try {
        dependencies.rename(stagingPath, buildPath);
    } catch (error) {
        if (hadCurrentBuild && !dependencies.fileExists(buildPath)) {
            dependencies.rename(previousPath, buildPath);
        }
        throw error;
    }
    if (hadCurrentBuild) {
        try {
            dependencies.remove(previousPath);
        } catch {
            // A published build is usable; stale backup cleanup cannot invalidate it.
        }
    }
}

function recoverPreviousBuild(consoleRoot: string, dependencies: ConsoleBuildDependencies): void {
    const current = path.join(consoleRoot, PRODUCTION_DIST_DIR);
    const previous = path.join(consoleRoot, PREVIOUS_DIST_DIR);
    if (!dependencies.fileExists(current) && dependencies.fileExists(previous)) {
        dependencies.rename(previous, current);
    }
}

const BUILD_LOCK_DIR = ".next-build.lock";
const BUILD_LOCK_PID_FILE = "pid";
const BUILD_LOCK_POLL_MS = 100;
const BUILD_LOCK_TIMEOUT_MS = 300_000;
const BUILD_LOCK_EMPTY_GRACE_MS = 2000;

function readLockPid(pidFile: string, dependencies: ConsoleBuildDependencies): number | null {
    if (!dependencies.fileExists(pidFile)) return null;
    const raw = dependencies.readFile(pidFile).trim();
    if (!DIGITS_ONLY_PATTERN.test(raw)) return null;
    const pid = Number(raw);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function assessStaleLock(
    lockDirectory: string,
    pidFile: string,
    dependencies: ConsoleBuildDependencies,
    missingPidSince: number | null,
    nowMs: number
): { readonly stale: boolean; readonly missingPidSince: number | null } {
    const pid = readLockPid(pidFile, dependencies);
    if (pid !== null) {
        const isAlive = dependencies.isProcessAlive ?? isProcessAlive;
        return {
            stale: pid !== process.pid && !isAlive(pid),
            missingPidSince: null
        };
    }
    if (!dependencies.fileExists(lockDirectory)) {
        return { stale: false, missingPidSince: null };
    }
    const since = missingPidSince ?? nowMs;
    return {
        stale: nowMs - since >= BUILD_LOCK_EMPTY_GRACE_MS,
        missingPidSince: since
    };
}

function acquireBuildLock(consoleRoot: string, dependencies: ConsoleBuildDependencies): () => void {
    const tryCreate = dependencies.tryCreateDir ?? (existsSync(consoleRoot) ? didCreateDirectory : undefined);
    if (!tryCreate) return () => {};

    const lockDirectory = path.join(consoleRoot, BUILD_LOCK_DIR);
    const pidFile = path.join(lockDirectory, BUILD_LOCK_PID_FILE);
    const sleep = dependencies.sleepSync ?? sleepSyncDefault;
    const now = dependencies.now ?? Date.now;
    const start = now();
    let missingPidSince: number | null = null;

    for (;;) {
        if (tryCreate(lockDirectory)) {
            try {
                dependencies.writeFile(pidFile, `${process.pid}\n`);
            } catch (error) {
                dependencies.remove(lockDirectory);
                throw error;
            }
            return () => {
                dependencies.remove(lockDirectory);
            };
        }

        const nowMs = now();
        const staleCheck = assessStaleLock(lockDirectory, pidFile, dependencies, missingPidSince, nowMs);
        missingPidSince = staleCheck.missingPidSince;
        if (staleCheck.stale) {
            dependencies.remove(lockDirectory);
            missingPidSince = null;
            continue;
        }

        if (nowMs - start >= BUILD_LOCK_TIMEOUT_MS) {
            const holder = readLockPid(pidFile, dependencies);
            throw new Error(`Timed out waiting for Console build lock at ${lockDirectory}${holder === null ? "" : ` (held by pid ${holder})`}.`);
        }
        sleep(BUILD_LOCK_POLL_MS);
    }
}

/**
Build in an isolated Next output directory, preserve the serving build until
compilation succeeds, then publish the new build for the managed Console
restart. A failed build must not damage the currently served artifact.
*/
export function buildConsole(options: ConsoleBuildOptions, dependencies: ConsoleBuildDependencies = defaultDependencies()): void {
    const consoleRoot = path.join(options.repositoryRoot, "console");
    const nextCli = path.join(consoleRoot, "node_modules", "next", "dist", "bin", "next");
    if (!dependencies.fileExists(nextCli)) {
        throw new Error(`Console dependencies are missing at ${nextCli}; run pnpm install --frozen-lockfile first.`);
    }

    const releaseLock = acquireBuildLock(consoleRoot, dependencies);
    try {
        const stagingDistributionDirectory = `.next-staging-${process.pid}`;
        const stagingPath = path.join(consoleRoot, stagingDistributionDirectory);
        const buildPath = path.join(consoleRoot, PRODUCTION_DIST_DIR);
        const previousPath = path.join(consoleRoot, PREVIOUS_DIST_DIR);
        const buildIdPath = path.join(stagingPath, "BUILD_ID");
        const stampPath = path.join(buildPath, CONSOLE_BUILD_STAMP_FILE);
        const nextEnvironmentPath = path.join(consoleRoot, NEXT_ENV_FILE);
        recoverPreviousBuild(consoleRoot, dependencies);
        if (
            !options.forceRebuild &&
            process.env.AUTODEV_FORCE_CONSOLE_BUILD !== "1" &&
            dependencies.fileExists(path.join(buildPath, "BUILD_ID")) &&
            dependencies.fileExists(stampPath) &&
            dependencies.readFile(stampPath).trim() === computeConsoleBuildFingerprint(options.repositoryRoot)
        ) {
            cleanStaleStagingDirectories(consoleRoot, stagingDistributionDirectory, dependencies);
            return;
        }
        cleanStaleStagingDirectories(consoleRoot, stagingDistributionDirectory, dependencies);
        dependencies.remove(stagingPath);
        const previousNextEnvironment = dependencies.fileExists(nextEnvironmentPath) ? dependencies.readFile(nextEnvironmentPath) : null;
        const movedCacheSubdirs = seedStagingBuildCache(buildPath, stagingPath, dependencies);

        try {
            dependencies.run(options.nodeBin ?? process.execPath, [nextCli, "build"], consoleRoot, {
                ...process.env,
                AUTODEV_CONSOLE_BUILD_DIST_DIR: stagingDistributionDirectory
            });
            if (!dependencies.fileExists(buildIdPath)) {
                throw new Error("Next.js completed without producing the staged Console BUILD_ID.");
            }
            normalizeGeneratedTypeReference(consoleRoot, stagingDistributionDirectory, dependencies);
            dependencies.writeFile(path.join(stagingPath, CONSOLE_BUILD_STAMP_FILE), `${computeConsoleBuildFingerprint(options.repositoryRoot)}\n`);
            publishStagedBuild(stagingPath, buildPath, previousPath, dependencies);
        } catch (error) {
            restoreBuildCacheOnFailure(buildPath, stagingPath, movedCacheSubdirs, dependencies);
            restoreOptionalFile(nextEnvironmentPath, previousNextEnvironment, dependencies);
            throw error;
        } finally {
            dependencies.remove(stagingPath);
        }
    } finally {
        releaseLock();
    }
}

export function runConsoleBuildCli(arguments_: readonly string[] = process.argv.slice(2), environment: NodeJS.ProcessEnv = process.env): void {
    const repositoryRoot = path.resolve(environment.AUTODEV_REPO_ROOT?.trim() || resolveRuntimeSourceRoot(import.meta.dirname));
    if (environment.AUTODEV_CONSOLE_BUILD_DIST_DIR) {
        const consoleRoot = path.join(repositoryRoot, "console");
        const nextCli = path.join(consoleRoot, "node_modules", "next", "dist", "bin", "next");
        runCheckedCommandSync(process.execPath, [nextCli, "build", ...arguments_], {
            cwd: consoleRoot,
            env: environment,
            stdio: "inherit"
        });
        return;
    }
    buildConsole({
        repositoryRoot,
        forceRebuild: !arguments_.includes("--if-needed")
    });
}

function runEntryPoint(): void {
    try {
        runConsoleBuildCli();
    } catch (error) {
        writeErrorLine(`console-build: ${errorMessage(error)}`);
        process.exitCode = 1;
    }
}

if (isEntryPoint(import.meta.url)) {
    runEntryPoint();
}
