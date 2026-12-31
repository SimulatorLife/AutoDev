import {
    closeSync,
    existsSync,
    fstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readdirSync,
    readFileSync,
    readSync,
    renameSync,
    rmSync,
    unlinkSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { redactSecrets } from "@simulatorlife/autodev-data/diagnostics";
import { commandFailureMessage, isProcessAlive, runCommandSync } from "@simulatorlife/autodev-data/subprocess";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { privateWrite } from "../shared/private-service-files.ts";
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
    readonly recordFailure?: (repositoryRoot: string, inputFingerprint: string, phase: string, error: unknown) => void;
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
        run: runConsoleNextBuild,
        recordFailure: recordConsoleFailure
    };
}

// The raw stream is disk-backed and never becomes a new child output limit.
// Only a complete bounded input is read for redaction; very large output is
// reported as omitted instead of risking disclosure through split credentials.
const MAX_STDERR_REDACTION_BYTES = 1024 * 1024;
const MAX_CONSOLE_DIAGNOSTIC_CHARS = 32 * 1024;
const LAST_CONSOLE_FAILURE_LOG = ".next-build-last-failure.log";

function boundedConsoleDiagnostic(redacted: string): string {
    if (redacted.length <= MAX_CONSOLE_DIAGNOSTIC_CHARS) return redacted;
    const half = MAX_CONSOLE_DIAGNOSTIC_CHARS / 2;
    const headEnd = redacted.lastIndexOf("\n", half);
    const tailStart = redacted.indexOf("\n", redacted.length - half);
    const head = headEnd === -1 ? "" : redacted.slice(0, headEnd + 1);
    const tail = tailStart === -1 ? "" : redacted.slice(tailStart + 1);
    return `${head}[Console diagnostic shortened after redaction]\n${tail}`;
}

interface ConsoleStderrCapture {
    readonly directory: string;
    readonly descriptor: number;
}

function disposeConsoleStderrCapture(capture: { readonly directory: string; readonly descriptor?: number }): void {
    try {
        if (capture.descriptor !== undefined) closeSync(capture.descriptor);
    } catch {
        writeErrorLine("Could not close the temporary Console stderr capture.");
    } finally {
        try {
            rmSync(capture.directory, { recursive: true, force: true });
        } catch {
            writeErrorLine("Could not remove the owner-only temporary Console stderr capture:", capture.directory);
        }
    }
}

function tryCaptureConsoleStderr(): ConsoleStderrCapture | null {
    let directory: string | undefined;
    let descriptor: number | undefined;
    try {
        directory = mkdtempSync(path.join(tmpdir(), "autodev-console-diagnostic-"));
        const file = path.join(directory, "stderr");
        descriptor = openSync(file, "wx+", 0o600);
        // On POSIX the descriptor remains usable by Next even after unlinking;
        // an interrupted installer cannot leave a named raw diagnostics file.
        if (process.platform !== "win32") unlinkSync(file);
        return { directory, descriptor };
    } catch {
        if (directory !== undefined) disposeConsoleStderrCapture({ directory, ...(descriptor !== undefined && { descriptor }) });
        return null;
    }
}

function readConsoleStderr(capture: ConsoleStderrCapture): string {
    try {
        const size = fstatSync(capture.descriptor).size;
        if (size > MAX_STDERR_REDACTION_BYTES) {
            return `Console stderr omitted: ${size} bytes exceeded the safe complete-redaction capacity.`;
        }
        const bytes = Buffer.alloc(size);
        let count = 0;
        while (count < size) {
            const read = readSync(capture.descriptor, bytes, count, size - count, count);
            if (read === 0) return "Console stderr could not be read completely.";
            count += read;
        }
        return boundedConsoleDiagnostic(redactSecrets(bytes.toString("utf8")));
    } catch {
        return "Console stderr could not be read from its temporary capture.";
    }
}

function runConsoleNextBuild(executable: string, arguments_: readonly string[], cwd: string, environment: NodeJS.ProcessEnv): void {
    const capture = tryCaptureConsoleStderr();
    if (capture === null) writeErrorLine("Console stderr capture is unavailable; the Next diagnostic will be printed directly.");
    try {
        const result = runCommandSync(executable, arguments_, {
            cwd,
            env: environment,
            stdio: ["inherit", "inherit", capture?.descriptor ?? "inherit"]
        });
        if (result.status === 0) {
            if (capture !== null) {
                const stderr = readConsoleStderr(capture);
                if (stderr.length > 0) writeErrorLine(stderr);
            }
            return;
        }
        const stderr =
            capture === null ? "Console stderr capture was unavailable; the Next diagnostic was printed directly." : readConsoleStderr(capture);
        const message = commandFailureMessage(executable, arguments_, { ...result, stderr });
        throw new Error(boundedConsoleDiagnostic(redactSecrets(message)));
    } finally {
        if (capture !== null) disposeConsoleStderrCapture(capture);
    }
}

function readBuildStartFingerprint(repositoryRoot: string): string {
    try {
        return computeConsoleBuildFingerprint(repositoryRoot);
    } catch {
        return "unavailable";
    }
}

function recordConsoleFailure(repositoryRoot: string, inputFingerprint: string, phase: string, error: unknown): void {
    const file = path.join(repositoryRoot, "console", LAST_CONSOLE_FAILURE_LOG);
    // A single owner-only record of the last failed attempt, independent
    // of staged build/cache cleanup. The fingerprint describes build start.
    const diagnostic = boundedConsoleDiagnostic(redactSecrets(errorMessage(error)));
    privateWrite(
        file,
        `Console build failed at ${new Date().toISOString()}\nPhase: ${phase}\nBuild-start input fingerprint: ${inputFingerprint}\n${diagnostic}\n`
    );
    writeErrorLine(`Last failed Console build diagnostic: ${file}`);
}

const PRODUCTION_DIST_DIR = ".next";
const PREVIOUS_DIST_DIR = ".next-previous";
const CONSOLE_BUILD_STAMP_FILE = ".autodev-build-stamp";
/**
Everything the built artifact is made from. `console/.env.local` is not part
of it: its server-only values are read when the Console serves a request and
never reach the output, and a sandboxed build may not read it.
*/
const CONSOLE_BUILD_FINGERPRINT_PATHS = [
    "package.json",
    "pnpm-lock.yaml",
    "tsconfig.json",
    "console/package.json",
    "console/next.config.ts",
    "console/tsconfig.json",
    "console/app",
    "console/src",
    "console/public",
    "core/package.json",
    "core/src",
    "data/package.json",
    "data/src"
] as const;

function computeConsoleBuildFingerprint(repositoryRoot: string): string {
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

        const inputFingerprint = dependencies.recordFailure === undefined ? "unavailable" : readBuildStartFingerprint(options.repositoryRoot);
        let phase = "next build";
        try {
            dependencies.run(options.nodeBin ?? process.execPath, [nextCli, "build"], consoleRoot, {
                ...process.env,
                AUTODEV_CONSOLE_BUILD_DIST_DIR: stagingDistributionDirectory
            });
            phase = "validate staged artifact";
            if (!dependencies.fileExists(buildIdPath)) {
                throw new Error("Next.js completed without producing the staged Console BUILD_ID.");
            }
            normalizeGeneratedTypeReference(consoleRoot, stagingDistributionDirectory, dependencies);
            dependencies.writeFile(path.join(stagingPath, CONSOLE_BUILD_STAMP_FILE), `${computeConsoleBuildFingerprint(options.repositoryRoot)}\n`);
            phase = "publish staged artifact";
            publishStagedBuild(stagingPath, buildPath, previousPath, dependencies);
        } catch (error) {
            try {
                dependencies.recordFailure?.(options.repositoryRoot, inputFingerprint, phase, error);
            } catch {
                writeErrorLine("Could not retain the last failed Console build diagnostic.");
            }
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

function runConsoleBuildCli(arguments_: readonly string[] = process.argv.slice(2), environment: NodeJS.ProcessEnv = process.env): void {
    const repositoryRoot = path.resolve(environment.AUTODEV_REPO_ROOT?.trim() || resolveRuntimeSourceRoot(import.meta.dirname));
    if (environment.AUTODEV_CONSOLE_BUILD_DIST_DIR) {
        const consoleRoot = path.join(repositoryRoot, "console");
        const nextCli = path.join(consoleRoot, "node_modules", "next", "dist", "bin", "next");
        runConsoleNextBuild(process.execPath, [nextCli, "build", ...arguments_], consoleRoot, environment);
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
