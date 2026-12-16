/**
Keeps the active repository's CodeGraphContext graph present and current.

Session start owns graph creation and refresh so agents never index a
repository themselves: CGC answers structural queries against a repository
it has not indexed with a successful, empty result, which reads as "no
callers" rather than as missing context. Session start spawns a detached
worker and returns at once; the worker indexes a repository the graph does
not know, refreshes one whose checkout changed since the last successful
run, and otherwise does nothing. Its lock, freshness stamp, and log live in
AutoDev's own state directory, never in the repository.
*/

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, rmSync, type Stats, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { atomicWriteSync, isPathWithin, physicalPath, resolvePathWithExistingAncestor } from "@simulatorlife/autodev-data/files";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { resolveCodeGraphContextBinary } from "@simulatorlife/autodev-runtime/shared/executables";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";

import { codeGraphWorkspaceEnvironment } from "../shared/code-graph-workspace.ts";
import { isRecord } from "../shared/core-contract.ts";
import { ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { tryAcquireRuntimeDirectoryLease } from "../shared/runtime-directory-lease.ts";
import { compareStrings } from "../shared/sorting.ts";
import { type CommandOptions, type CommandOutcome, isProcessAlive, runCommand, runCommandSync } from "../shared/subprocess.ts";

const WORKER_FLAG = "--worker";
const CHECKOUT_STAMP_FLAG = "--checkout-stamp";
const CGC_STAMP_TIMEOUT_MS = 60_000;
const REPOSITORIES_QUERY =
    "MATCH (r:Repository) OPTIONAL MATCH (r)-[:CONTAINS*]->(f:File) OPTIONAL MATCH (f)-[:CONTAINS]->(s) RETURN r.path AS path, count(DISTINCT f) AS files, count(DISTINCT CASE WHEN f.language IS NOT NULL THEN f END) AS codeFiles, count(DISTINCT s) AS symbols";
const JSON_RESULT_START = /^\[/m;
/**
The digest shape a code-graph state stamp carries.
*/
const STATE_STAMP_PATTERN = /^[0-9a-f]{64}$/u;
// Python's `rich` console wraps output at 80 columns by default when stdout is
// piped, or whenever `is_dumb_terminal` is true (`is_terminal && TERM=dumb`),
// inserting raw newlines inside long JSON string values (such as long indexed
// repository paths). Disabling terminal mode (`TTY_COMPATIBLE=0`,
// `FORCE_COLOR=""`, `NO_COLOR=1`), clearing `TERM`, and setting a wide `COLUMNS`
// keeps the emitted JSON unwrapped and color-free even when the caller sets
// `FORCE_COLOR=1` or `TERM=dumb`.
const CGC_QUERY_COLUMNS = "10000";
const CGC_PROBE_TIMEOUT_MS = 30_000;
const CGC_INDEX_TIMEOUT_MS = 15 * 60_000;
const CGC_RETRY_INTERVAL_MS = 30_000;
const ATTEMPT_FILE = "failure.json";
const RESERVATION_FILE = "launch.json";

export interface CodeGraphState {
    stamp: string;
    refreshedAt: string;
    action: "index" | "update";
    summary: CodeGraphRepositorySummary;
}

export interface CodeGraphRepositorySummary {
    readonly path: string;
    readonly files: number;
    readonly codeFiles: number;
    readonly symbols: number;
}

export type CodeGraphWorkerResult = "indexed" | "updated" | "fresh" | "locked" | "failed";

type CodeGraphAttemptStage = "checkout" | "backend" | "index" | "coverage" | "freshness";
type CodeGraphAttemptStatus = "indexing" | "failed" | "recovery_required";

const UNSETTLED_MUTATION_MESSAGE = "index/update process settlement is unverified; operator must reconcile the managed graph writer before retrying";

const ATTEMPT_STAGE_MESSAGES: Readonly<Record<CodeGraphAttemptStage, string>> = {
    checkout: "checkout observation failed",
    backend: "graph backend or repository scope check failed",
    index: "index or update command failed or exceeded its deadline",
    coverage: "indexed repository coverage could not be verified",
    freshness: "checkout changed while indexing"
};

const ATTEMPT_STAGE_NAMES: Readonly<Record<CodeGraphAttemptStage, string>> = {
    checkout: "observing checkout",
    backend: "checking graph backend",
    index: "indexing or updating graph",
    coverage: "verifying graph coverage",
    freshness: "verifying checkout freshness"
};

/**
The repository's git top level, or null outside a git checkout.
*/
const GIT_ROOT_ARGUMENTS = ["rev-parse", "--show-toplevel"] as const;

function gitRootOptions(cwd: string): CommandOptions {
    return { cwd, timeoutMs: CGC_PROBE_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] };
}

function resolvedGitRoot(result: CommandOutcome): string | null {
    return result.status === 0 ? result.stdout.trim() : null;
}

export function gitRoot(cwd: string): string | null {
    return resolvedGitRoot(runCommandSync("git", GIT_ROOT_ARGUMENTS, gitRootOptions(cwd)));
}

/**
AutoDev's per-repository CGC state directory.
*/
export function codeGraphStateDirectory(root: string, environment: NodeJS.ProcessEnv = process.env): string {
    const codexHome = environment.CODEX_HOME ?? path.join(environment.HOME ?? homedir(), ".codex");
    const key = createHash("sha256").update(physicalPath(root)).digest("hex").slice(0, 16);
    return path.join(codexHome, "provider-runtime", "code-graph", key);
}

function git(root: string, arguments_: string[]): string {
    return commandOutput("git", ["--no-optional-locks", ...arguments_], {
        cwd: root,
        timeoutMs: CGC_PROBE_TIMEOUT_MS,
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "pipe"]
    });
}

const GIT_STATUS_ARGUMENTS = ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=none"];
const GIT_INVENTORY_ARGUMENTS = ["ls-files", "-v", "--stage", "-z"];
const TRAILING_DIRECTORY_SEPARATOR = /\/$/u;

interface CheckoutEntry {
    readonly mode: string;
    readonly object: string;
}

/**
Git index identities for unchanged files. The index is an inventory, not the
freshness authority: changed paths below are replaced with working-tree bytes.
*/
function indexedCheckoutEntries(listing: string): { entries: Map<string, CheckoutEntry>; inspect: Set<string> } {
    const entries = new Map<string, CheckoutEntry>();
    const inspect = new Set<string>();
    for (const entry of listing.split("\0")) {
        if (!entry) continue;
        const tab = entry.indexOf("\t");
        const [tag, mode, object, stage] = entry.slice(0, tab).split(" ", 4);
        const relative = entry.slice(tab + 1);
        if (!tag || !mode || !object || !stage || !relative || tab === -1) throw new Error("Invalid Git checkout inventory.");
        if (stage === "0") entries.set(relative, { mode, object });
        // Git status can omit assume-unchanged/skip-worktree entries. Gitlinks
        // must also observe the nested checkout, not merely its staged commit.
        if (tag !== "H" || stage !== "0" || mode === "160000") inspect.add(relative);
    }
    return { entries, inspect };
}

function gitBlob(content: Buffer, algorithm: string): string {
    return createHash(algorithm).update(`blob ${content.length}\0`).update(content).digest("hex");
}

function isSameCheckoutFile(before: Stats, after: Stats): boolean {
    return (
        before.dev === after.dev &&
        before.ino === after.ino &&
        before.size === after.size &&
        before.mode === after.mode &&
        before.mtimeMs === after.mtimeMs &&
        before.ctimeMs === after.ctimeMs
    );
}

function fileGitBlob(file: string, stat: Stats, algorithm: string): string {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || !isSameCheckoutFile(stat, opened)) throw new Error("Git checkout file changed during freshness observation.");
        const hash = createHash(algorithm).update(`blob ${opened.size}\0`);
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let bytes = 0;
        for (;;) {
            const length = readSync(fd, buffer, 0, buffer.length, null);
            if (length === 0) break;
            bytes += length;
            if (bytes > opened.size) throw new Error("Git checkout file changed during freshness observation.");
            hash.update(buffer.subarray(0, length));
        }
        if (bytes !== opened.size || !isSameCheckoutFile(opened, fstatSync(fd)) || !isSameCheckoutFile(opened, lstatSync(file)))
            throw new Error("Git checkout file changed during freshness observation.");
        return hash.digest("hex");
    } finally {
        closeSync(fd);
    }
}

function checkoutEntryStat(file: string): Stats | null {
    try {
        return lstatSync(file, { throwIfNoEntry: false }) ?? null;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
        throw error;
    }
}

function workingCheckoutEntry(root: string, relative: string, algorithm: string): CheckoutEntry | null {
    const file = path.resolve(root, relative);
    if (file === root || !isPathWithin(root, file)) throw new Error("Git checkout inventory escaped its repository.");
    const stat = checkoutEntryStat(file);
    if (!stat) return null;
    if (!isPathWithin(root, resolvePathWithExistingAncestor(path.dirname(file)))) throw new Error("Git checkout inventory escaped its repository.");
    if (stat.isSymbolicLink()) {
        const object = gitBlob(readlinkSync(file, { encoding: "buffer" }), algorithm);
        if (!isSameCheckoutFile(stat, lstatSync(file))) throw new Error("Git checkout symlink changed during freshness observation.");
        return { mode: "120000", object };
    }
    if (stat.isFile()) {
        return { mode: stat.mode & 0o100 ? "100755" : "100644", object: fileGitBlob(file, stat, algorithm) };
    }
    if (stat.isDirectory()) {
        const nestedRoot = gitRoot(file);
        if (nestedRoot && physicalPath(nestedRoot) === physicalPath(file)) {
            // A nested repository contributes its own working-tree content.
            return { mode: "160000", object: checkoutStamp(file) };
        }
        // A tracked file can become a directory. Git reports its new files
        // independently; a directory is not an indexed file.
        return null;
    }
    throw new Error("Unsupported Git checkout entry.");
}

/**
Identify working-tree content rather than commit identities or staging labels.
A normal stage or commit of already-indexed bytes does not require a rebuild.
Git's clean-file object identities avoid rereading every tracked file; dirty
and nonignored untracked paths are always hashed from disk.
*/
export function checkoutStamp(root: string): string {
    root = physicalPath(root);
    const listing = git(root, GIT_INVENTORY_ARGUMENTS);
    const { entries, inspect } = indexedCheckoutEntries(listing);
    const algorithm = git(root, ["rev-parse", "--show-object-format"]);
    if (algorithm !== "sha1" && algorithm !== "sha256") throw new Error("Unsupported Git object format.");
    const status = git(root, GIT_STATUS_ARGUMENTS);
    for (const entry of status.split("\0")) {
        if (entry) inspect.add(entry.slice(3).replace(TRAILING_DIRECTORY_SEPARATOR, ""));
    }
    for (const relative of inspect) {
        const working = workingCheckoutEntry(root, relative, algorithm);
        if (working) entries.set(relative, working);
        else entries.delete(relative);
    }
    // A change to the inventory or status during observation is not evidence
    // of a settled checkout. Retry rather than publishing a mixed revision.
    if (git(root, GIT_INVENTORY_ARGUMENTS) !== listing || git(root, GIT_STATUS_ARGUMENTS) !== status)
        throw new Error("Git checkout changed during freshness observation.");
    const hash = createHash("sha256").update("working-tree-v1\0");
    for (const relative of entries.keys().toArray().sort(compareStrings)) {
        const entry = entries.get(relative);
        if (!entry) throw new Error("Invalid Git checkout entry.");
        hash.update(relative).update("\0").update(entry.mode).update("\0").update(entry.object).update("\0");
    }
    return hash.digest("hex");
}

/**
Run the same checkout observation as the indexing worker in a bounded child.
Git inspection and hashing dirty files must not block the serving gateway.
*/
async function observeCheckoutStamp(root: string, environment: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
    const result = await runCommand(process.execPath, [fileURLToPath(import.meta.url), CHECKOUT_STAMP_FLAG, root], {
        cwd: root,
        env: environment,
        timeoutMs: CGC_STAMP_TIMEOUT_MS,
        maxOutput: 4096,
        killSignal: "SIGKILL",
        signal
    });
    signal?.throwIfAborted();
    const stamp = result.stdout.trim();
    if (result.status !== 0 || !STATE_STAMP_PATTERN.test(stamp)) {
        throw new Error("CodeGraphContext checkout freshness could not be verified.");
    }
    return stamp;
}

function readState(file: string): CodeGraphState | null {
    try {
        const parsed: unknown = JSON.parse(privateRead(file, 64 * 1024));
        if (
            !isRecord(parsed) ||
            typeof parsed.stamp !== "string" ||
            !STATE_STAMP_PATTERN.test(parsed.stamp) ||
            typeof parsed.refreshedAt !== "string" ||
            !Number.isFinite(Date.parse(parsed.refreshedAt)) ||
            (parsed.action !== "index" && parsed.action !== "update") ||
            !isRecord(parsed.summary) ||
            typeof parsed.summary.path !== "string"
        )
            return null;
        const summary = {
            path: parsed.summary.path,
            files: numericField(parsed.summary.files, "files"),
            codeFiles: numericField(parsed.summary.codeFiles, "codeFiles"),
            symbols: numericField(parsed.summary.symbols, "symbols")
        };
        if (!isCodeGraphRepositoryHealthy(summary)) return null;
        return {
            stamp: parsed.stamp,
            refreshedAt: parsed.refreshedAt,
            action: parsed.action,
            summary
        };
    } catch {
        return null;
    }
}

/**
Take the per-repository lock, replacing one whose owner has exited.
*/
function didAcquireLock(lock: string): boolean {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            const fd = openSync(lock, "wx", 0o600);
            try {
                writeSync(fd, String(process.pid));
            } finally {
                closeSync(fd);
            }
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            const owner = Number(readFileSync(lock, "utf8").trim());
            if (isProcessAlive(owner)) return false;
            rmSync(lock, { force: true });
        }
    }
    return false;
}

function numericField(value: unknown, field: string): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
        throw new Error(`codegraphcontext query returned invalid ${field} count`);
    return value;
}

/**
Whether an indexed repository has files and, when it contains recognized code
files, linked symbol edges (`(File)-[:CONTAINS]->(symbol)`).
*/
export function isCodeGraphRepositoryHealthy(summary: CodeGraphRepositorySummary): boolean {
    return summary.files > 0 && summary.codeFiles <= summary.files && (summary.codeFiles === 0 || summary.symbols > 0);
}

function codeGraphRepositoryHealthError(root: string, summary: CodeGraphRepositorySummary | undefined): string {
    if (!summary) return `repository ${root} is missing from the graph`;
    if (summary.files === 0) return `repository ${root} has 0 indexed files`;
    if (summary.codeFiles > summary.files) return `repository ${root} has inconsistent file coverage counts`;
    return `repository ${root} has ${summary.codeFiles} indexed code files (${summary.files} files) but 0 linked symbols`;
}

function findRepositorySummary(repositories: readonly CodeGraphRepositorySummary[], root: string): CodeGraphRepositorySummary | undefined {
    const canonical = physicalPath(root);
    if (repositories.some((entry) => !path.isAbsolute(entry.path) || physicalPath(entry.path) !== canonical))
        throw new Error("CodeGraphContext workspace graph contains a foreign repository.");
    return repositories.find((entry) => physicalPath(entry.path) === canonical);
}

/**
The indexed repositories and their file/symbol linkage counts, parsed from
`query`'s JSON.
*/
function indexedRepositories(binary: string, environment: NodeJS.ProcessEnv): CodeGraphRepositorySummary[] {
    const queryEnvironment: NodeJS.ProcessEnv = {
        ...environment,
        COLUMNS: CGC_QUERY_COLUMNS,
        FORCE_COLOR: "",
        NO_COLOR: "1",
        TTY_COMPATIBLE: "0"
    };
    delete queryEnvironment.TERM;
    const output = commandOutput(binary, ["query", REPOSITORIES_QUERY], {
        env: queryEnvironment,
        timeoutMs: CGC_PROBE_TIMEOUT_MS,
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "pipe"]
    });
    const start = output.search(JSON_RESULT_START);
    if (start < 0) throw new Error("codegraphcontext query returned no JSON result");
    const rows: unknown = JSON.parse(output.slice(start));
    if (!Array.isArray(rows)) throw new TypeError("CodeGraphContext repository coverage is not a list.");
    return rows.map((row: unknown) => {
        if (!isRecord(row) || typeof row.path !== "string" || !path.isAbsolute(row.path))
            throw new Error("CodeGraphContext repository coverage has an invalid path.");
        return {
            path: row.path,
            files: numericField(row.files, "files"),
            codeFiles: numericField(row.codeFiles, "codeFiles"),
            symbols: numericField(row.symbols, "symbols")
        };
    });
}

/**
Read the indexed file and linked-symbol counts for `root`, or null if `root` is
not present in the graph.
*/
export function inspectCodeGraphRepository(root: string, environment: NodeJS.ProcessEnv = process.env): CodeGraphRepositorySummary | null {
    const binary = resolveCodeGraphContextBinary(environment);
    if (!binary) throw new Error("CodeGraphContext binary is missing; install codegraphcontext or set AUTODEV_CODEGRAPHCONTEXT_BIN");
    return findRepositorySummary(indexedRepositories(binary, codeGraphWorkspaceEnvironment(root, environment)), root) ?? null;
}

/**
The standard output of a command that has to succeed, through the Runtime's
one subprocess runner. A command that exits non-zero, or never produces a
status at all, throws with the child's own account of why.
*/
function commandOutput(command: string, arguments_: readonly string[], options: CommandOptions): string {
    const result = runCommandSync(command, arguments_, options);
    if (result.status === 0) return result.stdout;
    throw new Error(failureReason(result), { cause: result.error });
}

/**
The child's own account of a failed command.

The bare fact that a command failed names nothing the operator can act on.
The reason is in the child's output: which database it was using, and why
the connection did not hold. A graph that cannot be reached is a graph whose
reason has to be read out of it rather than inferred from the fact that it
failed.

A traceback's frames are dropped: they say which line of which library
failed, not why. The cause is the last unindented line, and the database the
command reached is named by the first. A child that said nothing (its output
went to the terminal, or it never started) is described by its status, or by
the runner's account of why it produced none.
*/
function failureReason(result: CommandOutcome): string {
    const lines = `${result.stderr}\n${result.stdout}`
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
    const database = lines.find((line) => line.startsWith("Using database:"));
    const cause = lines.findLast((line) => !line.startsWith(" ")) ?? "";
    const reason = [database, cause].filter((part) => part !== "").join(" — ");
    if (reason !== "") return reason;
    return result.status === null
        ? (result.error?.message ?? "the command did not exit")
        : `the command exited with status ${result.status} without saying why`;
}

/**
Whether the graph database answers a query and, when `repositoryRoot` is
indexed, exposes linked symbols for its code files.

The MCP server and the indexing worker read the same graph, and a database
that is down takes both with it: the MCP server exits before it answers its
first request, so the client reports "Connection closed" and names nothing,
and the session-start refresh fails into a log the operator does not read.
Likewise, a graph whose repository has indexed code files but zero linked
symbols reports empty stats and drops containment edges until repaired.

The graph is a dependency this repository's own tooling needs, so the check
that names it belongs beside the check that says the executable is there.
*/
export function checkCodeGraphDatabase(environment: NodeJS.ProcessEnv = process.env, repositoryRoot?: string): number {
    const binary = resolveCodeGraphContextBinary(environment);
    if (!binary) {
        writeErrorLine("missing CodeGraphContext executable, so its graph database cannot be reached");
        return 1;
    }
    try {
        const repositories = indexedRepositories(binary, repositoryRoot ? codeGraphWorkspaceEnvironment(repositoryRoot, environment) : environment);
        if (repositoryRoot) {
            const repository = findRepositorySummary(repositories, repositoryRoot);
            if (repository && !isCodeGraphRepositoryHealthy(repository)) {
                writeErrorLine(`CodeGraphContext graph database is unhealthy: ${codeGraphRepositoryHealthError(repositoryRoot, repository)}`);
                return 1;
            }
        }
        writeLine("ok CodeGraphContext graph database");
        return 0;
    } catch (error) {
        writeErrorLine(`CodeGraphContext graph database is not answering: ${error instanceof Error ? error.message : error}`);
        return 1;
    }
}

function isCurrentIndex(previous: CodeGraphState | null, existing: CodeGraphRepositorySummary | undefined, stamp: string): boolean {
    return (
        previous?.stamp === stamp &&
        existing !== undefined &&
        isCodeGraphRepositoryHealthy(existing) &&
        previous.summary.path === existing.path &&
        previous.summary.files === existing.files &&
        previous.summary.codeFiles === existing.codeFiles &&
        previous.summary.symbols === existing.symbols
    );
}

function recordAttempt(file: string, at: string, stage: CodeGraphAttemptStage, status: CodeGraphAttemptStatus): void {
    privateWrite(file, JSON.stringify({ status, at, stage }));
}

function parseAttempt(raw: string): Record<string, unknown> | null {
    try {
        const record: unknown = JSON.parse(raw);
        if (
            !isRecord(record) ||
            typeof record.stage !== "string" ||
            !Object.hasOwn(ATTEMPT_STAGE_MESSAGES, record.stage) ||
            typeof record.status !== "string" ||
            !["indexing", "failed", "recovery_required"].includes(record.status) ||
            typeof record.at !== "string" ||
            !Number.isFinite(Date.parse(record.at))
        ) {
            return null;
        }
        return record;
    } catch {
        return null;
    }
}

function requiresMutationRecovery(raw: string): boolean {
    if (!raw) return false;
    const attempt = parseAttempt(raw);
    if (!attempt || attempt.status === "recovery_required") return true;
    return attempt.stage === "index" && attempt.status === "indexing";
}

class CodeGraphMutationUnsettledError extends Error {}

interface CodeGraphRefresh {
    readonly root: string;
    readonly binary: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly stamp: string;
    readonly isIndexed: boolean;
    readonly advance: (stage: CodeGraphAttemptStage) => void;
}

/**
Run one upstream refresh; update is not a guaranteed incremental operation.
*/
function refreshCodeGraph({ root, binary, environment, stamp, isIndexed, advance }: CodeGraphRefresh): CodeGraphState {
    const action = isIndexed ? "update" : "index";
    advance("index");
    let result: CommandOutcome;
    try {
        result = runCommandSync(binary, isIndexed ? ["update", "--quiet", root] : ["index", "--no-progress", root], {
            cwd: root,
            env: environment,
            timeoutMs: CGC_INDEX_TIMEOUT_MS,
            killSignal: "SIGKILL",
            stdio: ["ignore", "inherit", "inherit"]
        });
    } catch (error) {
        throw new CodeGraphMutationUnsettledError("CodeGraphContext mutation command outcome could not be established.", { cause: error });
    }
    // A timeout or signal is not evidence that all graph-writing work stopped.
    // Never allow a second mutation after an ambiguous process termination.
    if (result.status === null) throw new CodeGraphMutationUnsettledError(failureReason(result));
    if (result.status !== 0) throw new Error(failureReason(result));
    advance("coverage");
    const refreshed = findRepositorySummary(indexedRepositories(binary, environment), root);
    if (!refreshed || !isCodeGraphRepositoryHealthy(refreshed)) throw new Error(codeGraphRepositoryHealthError(root, refreshed));
    advance("freshness");
    if (checkoutStamp(root) !== stamp) throw new Error("Checkout changed during indexing. Retry against a settled revision.");
    return { stamp, refreshedAt: new Date().toISOString(), action, summary: refreshed };
}

function didRecordFailure(stateDirectory: string, startedAt: string, stage: CodeGraphAttemptStage, error: unknown): boolean {
    try {
        recordAttempt(
            path.join(stateDirectory, ATTEMPT_FILE),
            startedAt,
            stage,
            error instanceof CodeGraphMutationUnsettledError ? "recovery_required" : "failed"
        );
        // Back off from settlement, not launch.
        privateWrite(path.join(stateDirectory, RESERVATION_FILE), String(Date.now()));
        return true;
    } catch (recordError) {
        // Retain the interrupted lock if failure evidence cannot be persisted.
        writeErrorLine(`code-graph-ensure: failure record could not be written: ${recordError instanceof Error ? recordError.message : recordError}`);
        return false;
    }
}

/**
Index or refresh `root` unless its graph is current and healthy or another run holds it.
*/
export function runCodeGraphWorker(workspace: string, environment: NodeJS.ProcessEnv = process.env): CodeGraphWorkerResult {
    const root = physicalPath(workspace);
    const stateDirectory = codeGraphStateDirectory(root, environment);
    ensurePrivateDirectory(stateDirectory);
    const lease = tryAcquireRuntimeDirectoryLease(stateDirectory, "exclusive");
    if (lease === null) return "locked";
    const lock = path.join(stateDirectory, "lock");
    const stateFile = path.join(stateDirectory, "state.json");
    const failureFile = path.join(stateDirectory, ATTEMPT_FILE);
    let isLocked = false;
    let stage: CodeGraphAttemptStage = "checkout";
    const startedAt = new Date().toISOString();
    const advance = (next: CodeGraphAttemptStage): void => {
        stage = next;
        recordAttempt(failureFile, startedAt, stage, "indexing");
    };
    try {
        const previousAttempt = privateRead(failureFile, 4096);
        if (requiresMutationRecovery(previousAttempt)) {
            writeErrorLine(`code-graph-ensure: ${root}: ${UNSETTLED_MUTATION_MESSAGE}`);
            return "failed";
        }
        const wasInterrupted = lstatSync(lock, { throwIfNoEntry: false }) !== undefined;
        isLocked = didAcquireLock(lock);
        if (!isLocked) return "locked";
        const previous = readState(stateFile);
        const wasPreviouslyFailed = Boolean(previousAttempt);
        advance("checkout");
        const checkout = gitRoot(root);
        if (checkout === null || physicalPath(checkout) !== root) throw new Error("CodeGraphContext requires the repository root.");
        const stamp = checkoutStamp(root);
        advance("backend");
        const binary = resolveCodeGraphContextBinary(environment);
        if (!binary) throw new Error("CodeGraphContext binary is missing; install codegraphcontext or set AUTODEV_CODEGRAPHCONTEXT_BIN");
        const graphEnvironment = codeGraphWorkspaceEnvironment(root, environment);
        const existing = findRepositorySummary(indexedRepositories(binary, graphEnvironment), root);
        const isIndexed = existing !== undefined;
        if (!wasInterrupted && !wasPreviouslyFailed && isCurrentIndex(previous, existing, stamp)) {
            rmSync(failureFile, { force: true });
            return "fresh";
        }
        // Retain last-success evidence, but do not certify it while an
        // interrupted or failed attempt marker exists.
        const state = refreshCodeGraph({ root, binary, environment: graphEnvironment, stamp, isIndexed, advance });
        atomicWriteSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, {
            mode: 0o600
        });
        rmSync(failureFile, { force: true });
        return isIndexed ? "updated" : "indexed";
    } catch (error) {
        if (isLocked) isLocked = didRecordFailure(stateDirectory, startedAt, stage, error);
        writeErrorLine(`code-graph-ensure: ${root}: ${error instanceof Error ? error.message : error}`);
        return "failed";
    } finally {
        try {
            if (isLocked) rmSync(lock, { force: true });
        } finally {
            closeSync(lease);
        }
    }
}

function attemptAge(at: number): string {
    return `attempt age ${Math.max(0, Math.floor((Date.now() - at) / 1000))}s`;
}

function lastSuccessDescription(state: CodeGraphState | null): string {
    return state ? `last successful index ${state.refreshedAt}` : "no verified successful index";
}

function attemptDescription(raw: string, isActive = false): string {
    const record = parseAttempt(raw);
    if (record && (!isActive || record.status === "indexing")) {
        const stage = record.stage;
        const at = typeof record.at === "string" ? Date.parse(record.at) : NaN;
        const stages = isActive ? ATTEMPT_STAGE_NAMES : ATTEMPT_STAGE_MESSAGES;
        const reason = typeof stage === "string" && Object.hasOwn(stages, stage) ? stages[stage as CodeGraphAttemptStage] : "stage unavailable";
        const status = isActive ? "indexing in progress" : record.status === "indexing" ? "indexing was interrupted" : "last indexing attempt failed";
        return `${status}: ${reason}${Number.isFinite(at) ? `; ${attemptAge(at)}` : ""}`;
    }
    return isActive ? "indexing pending or in progress; stage unavailable" : "last indexing attempt failed; failure record unavailable";
}

/**
Hold a shared lease for the complete graph read. An indexing worker cannot
mutate the graph while a gateway query is in flight, and a repository
registration by itself is never treated as a completed index.
*/
export async function acquireCodeGraphReadLease(
    root: string,
    environment: NodeJS.ProcessEnv = process.env,
    signal?: AbortSignal
): Promise<{ readonly summary: CodeGraphRepositorySummary; verifyCurrent(): Promise<void>; release(): void }> {
    signal?.throwIfAborted();
    const stateDirectory = codeGraphStateDirectory(physicalPath(root), environment);
    const lease = tryAcquireRuntimeDirectoryLease(stateDirectory, "shared");
    if (lease === null) {
        const lock = lstatSync(path.join(stateDirectory, "lock"), { throwIfNoEntry: false });
        const state = readState(path.join(stateDirectory, "state.json"));
        const attempt = privateRead(path.join(stateDirectory, ATTEMPT_FILE), 4096);
        const progress = attempt
            ? attemptDescription(attempt, true)
            : `indexing is pending or in progress${lock ? `; ${attemptAge(lock.mtimeMs)}` : ""}`;
        throw new Error(
            `CodeGraphContext ${progress}; ${lastSuccessDescription(state)}. Retry after indexing completes; inspect the managed worker if the attempt exceeds its deadline.`
        );
    }
    try {
        const lock = lstatSync(path.join(stateDirectory, "lock"), { throwIfNoEntry: false });
        const state = readState(path.join(stateDirectory, "state.json"));
        const lastSuccess = lastSuccessDescription(state);
        const failure = privateRead(path.join(stateDirectory, ATTEMPT_FILE), 4096);
        if (requiresMutationRecovery(failure))
            throw new Error(`CodeGraphContext ${UNSETTLED_MUTATION_MESSAGE}; ${lastSuccess}. See the managed graph worker log.`);
        if (lock)
            throw new Error(
                `CodeGraphContext indexing is in progress or was interrupted; ${attemptAge(lock.mtimeMs)}; ${lastSuccess}. Retry after recovery; inspect the managed worker if the attempt does not settle.`
            );
        if (failure)
            throw new Error(
                `CodeGraphContext ${attemptDescription(failure)}; ${lastSuccess}. Retry on a subsequent call; see the managed graph worker log for details.`
            );
        if (!state || physicalPath(state.summary.path) !== physicalPath(root))
            throw new Error("CodeGraphContext has no verified completed index; indexing is pending.");
        const verifyCurrent = async (): Promise<void> => {
            if ((await observeCheckoutStamp(root, environment, signal)) !== state.stamp)
                throw new Error(`CodeGraphContext index is stale; ${lastSuccess}. Retry after the checkout refresh completes.`);
        };
        await verifyCurrent();
        let isReleased = false;
        return {
            summary: state.summary,
            verifyCurrent,
            release() {
                if (isReleased) return;
                isReleased = true;
                closeSync(lease);
            }
        };
    } catch (error) {
        closeSync(lease);
        throw error;
    }
}

export type SpawnCodeGraphWorker = (root: string, log: string, environment: NodeJS.ProcessEnv) => void;

function spawnDetachedWorker(root: string, log: string, environment: NodeJS.ProcessEnv): void {
    const fd = openSync(log, "a", 0o600);
    try {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), WORKER_FLAG, root], {
            cwd: root,
            env: environment,
            detached: true,
            stdio: ["ignore", fd, fd]
        });
        child.once("error", (error) => {
            writeErrorLine(`code-graph-ensure: worker launch failed: ${error.message}`);
        });
        child.unref();
    } finally {
        closeSync(fd);
    }
}

/**
Start the background worker for the checkout containing `cwd`. Returns the
repository root it was started for, or null outside a git checkout.
*/
export function ensureCodeGraph(
    cwd: string,
    environment: NodeJS.ProcessEnv = process.env,
    spawnWorker: SpawnCodeGraphWorker = spawnDetachedWorker
): string | null {
    const root = gitRoot(cwd);
    if (!root) return null;
    const canonical = physicalPath(root);
    scheduleCodeGraphWorker(canonical, environment, spawnWorker, Date.now());
    return canonical;
}

function scheduleCodeGraphWorker(root: string, environment: NodeJS.ProcessEnv, spawnWorker: SpawnCodeGraphWorker, now: number): void {
    const stateDirectory = codeGraphStateDirectory(root, environment);
    ensurePrivateDirectory(stateDirectory);
    // The shared directory lease serializes reservation across gateway
    // generations and CLI entrypoints. Keep the reservation until its bounded
    // retry deadline, including if a launcher dies before spawning its worker.
    const lease = tryAcquireRuntimeDirectoryLease(stateDirectory, "exclusive");
    if (lease === null) return;
    try {
        if (requiresMutationRecovery(privateRead(path.join(stateDirectory, ATTEMPT_FILE), 4096))) return;
        const reservation = path.join(stateDirectory, RESERVATION_FILE);
        const raw = privateRead(reservation, 128);
        const previous = Number(raw);
        if (raw && Number.isFinite(previous) && previous <= now && now - previous < CGC_RETRY_INTERVAL_MS) return;
        privateWrite(reservation, String(now));
    } finally {
        closeSync(lease);
    }
    spawnWorker(root, path.join(stateDirectory, "worker.log"), environment);
}

/**
Gateway calls are bound to the admitted physical workspace, not to a
caller-provided repository path. Never expand a nested grant to its parent
checkout. Coalesce launch attempts across roles; the worker's process lock
and checkout stamp remain the authoritative concurrency/freshness guards.
*/
export function createAdmittedCodeGraphEnsurer(
    environment: NodeJS.ProcessEnv,
    spawnWorker: SpawnCodeGraphWorker = spawnDetachedWorker,
    now: () => number = Date.now
): (workspace: string, signal?: AbortSignal) => Promise<void> {
    return async (workspace, signal) => {
        signal?.throwIfAborted();
        const root = physicalPath(workspace);
        const checkout = resolvedGitRoot(await runCommand("git", GIT_ROOT_ARGUMENTS, { ...gitRootOptions(root), env: environment, signal }));
        signal?.throwIfAborted();
        if (checkout === null || physicalPath(checkout) !== root) throw new Error("CodeGraphContext requires an admitted repository root.");
        scheduleCodeGraphWorker(root, environment, spawnWorker, now());
    };
}

function runEntryPoint(): void {
    const [flag, root] = process.argv.slice(2);
    if (flag === CHECKOUT_STAMP_FLAG && root) {
        writeLine(checkoutStamp(root));
    } else if (flag === WORKER_FLAG && root) {
        const result = runCodeGraphWorker(root);
        writeLine(`${new Date().toISOString()} ${root}: ${result}`);
        process.exitCode = result === "failed" ? 1 : 0;
    } else {
        writeErrorLine(`usage: code-graph-ensure.ts ${WORKER_FLAG}|${CHECKOUT_STAMP_FLAG} <repo-root>`);
        process.exitCode = 2;
    }
}

if (isEntryPoint(import.meta.url)) {
    runEntryPoint();
}
