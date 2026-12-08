/**
Source-confirmed file-change and commit-creation attribution capture.

Captures actual successful mutations and commits at authenticated execution
boundaries (the shared MCP gateway for `filesystem` and `commands` tools) and
appends bounded, privacy-filtered records to a private JSONL ledger under
`$CODEX_HOME/run/change-attribution.jsonl`.

Never stores file contents, patches, secrets, or raw command payloads. Never
infers authorship from workspace diffs, timestamps, or failed/no-op tool calls.
*/

import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
    CHANGE_ATTRIBUTION_EVENT_SCHEMA,
    type ChangeAttributionLedgerRecord,
    changeAttributionLedgerRecordSchema,
    type CommitAttributionRecord,
    type FileMutationAttributionRecord,
    type FileMutationOperation,
    type LineMeasurementStatus,
    safeAutoDevelopmentSessionId,
    safeRepoRelativePath
} from "@simulatorlife/autodev-core";
import { isPathWithin, physicalPath } from "@simulatorlife/autodev-data/files";

import { safeAutoDevelopmentAgentRole } from "../shared/execution-contract.ts";
import { runCommand } from "../shared/subprocess.ts";
import { safeAutoDevWorkspaceKey } from "@simulatorlife/autodev-runtime/telemetry/resource-context";
import { measureGitCommitDetail } from "./git-change-metrics.ts";

const LEDGER_FILENAME = "change-attribution.jsonl";
const LEDGER_ROTATED_FILENAME = "change-attribution.1.jsonl";
const MAX_LEDGER_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_HASH_BYTES = 16 * 1024 * 1024;
const MAX_DIFF_LINES = 8_000;
const MAX_COMMAND_SNAPSHOT_FILES = 500;
const MAX_DEDUPE_CACHE = 4096;
const GIT_TIMEOUT_MS = 10_000;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/iu;

const recentEventIds = new Set<string>();
const repoRootCache = new Map<string, string>();

export const FILESYSTEM_MUTATION_TOOLS = new Set(["write_file", "edit_file", "append_file", "create_directory", "move_file", "copy_file"]);
export const GIT_COMMIT_COMMANDS = new Set(["git_commit"]);
export const WORKSPACE_MUTATION_NON_GIT_COMMANDS = new Set(["lint_fix", "format_fix", "install_dependencies"]);

export interface AuthenticatedAttributionContext {
    readonly workspaceKey: string | null;
    readonly sessionId: string | null;
    readonly taskId?: string | null | undefined;
    readonly parentSessionId?: string | null | undefined;
    readonly goalId?: string | null | undefined;
    readonly role: string | null;
    readonly provider?: string | null | undefined;
    readonly model?: string | null | undefined;
    readonly requestId?: string | null | undefined;
    readonly clientSurface?: string | null | undefined;
}

export interface ChangeAttributionLedgerOptions {
    readonly codexHome?: string | undefined;
}

export function changeAttributionLedgerPath(codexHome?: string): string {
    const resolved = codexHome?.trim() || process.env.CODEX_HOME?.trim() || path.join(process.env.HOME?.trim() || homedir(), ".codex");
    return path.join(resolved, "run", LEDGER_FILENAME);
}

function sha256Hex(input: string | Buffer): string {
    return createHash("sha256").update(input).digest("hex");
}

function shortDigest(value: string): string {
    return sha256Hex(value).slice(0, 16);
}

function boundedOptionalString(value: string | null | undefined, maxLength = 160): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : null;
}

function sanitizeContext(context: AuthenticatedAttributionContext) {
    return {
        workspaceKey: safeAutoDevWorkspaceKey(context.workspaceKey) ?? boundedOptionalString(context.workspaceKey, 100),
        sessionId: safeAutoDevelopmentSessionId(context.sessionId) ?? null,
        taskId: boundedOptionalString(context.taskId, 128),
        parentSessionId: safeAutoDevelopmentSessionId(context.parentSessionId) ?? null,
        goalId: boundedOptionalString(context.goalId, 64),
        role: safeAutoDevelopmentAgentRole(context.role) ?? null,
        provider: boundedOptionalString(context.provider, 64),
        model: boundedOptionalString(context.model, 128),
        requestId: boundedOptionalString(context.requestId, 128),
        clientSurface: boundedOptionalString(context.clientSurface, 32)
    };
}

function rememberEventId(eventId: string): boolean {
    if (recentEventIds.has(eventId)) return false;
    if (recentEventIds.size >= MAX_DEDUPE_CACHE) {
        const oldest = recentEventIds.values().next().value;
        if (oldest !== undefined) recentEventIds.delete(oldest);
    }
    recentEventIds.add(eventId);
    return true;
}

/**
Append one validated, privacy-filtered attribution record to the private ledger.
Returns false if the record is invalid, a duplicate within this process, or
could not be written. Never throws into the caller's tool execution path.
*/
export function appendChangeAttributionRecord(record: ChangeAttributionLedgerRecord, options: ChangeAttributionLedgerOptions = {}): boolean {
    const parsed = changeAttributionLedgerRecordSchema.safeParse(record);
    if (!parsed.success) return false;
    if (!rememberEventId(parsed.data.eventId)) return false;
    try {
        const ledgerFile = changeAttributionLedgerPath(options.codexHome);
        const runDirectory = path.dirname(ledgerFile);
        mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
        try {
            const current = lstatSync(ledgerFile);
            if (current.isSymbolicLink() || !current.isFile()) return false;
            if (current.size >= MAX_LEDGER_BYTES) {
                const rotated = path.join(runDirectory, LEDGER_ROTATED_FILENAME);
                renameSync(ledgerFile, rotated);
            }
        } catch {
            // File does not exist yet.
        }
        appendFileSync(ledgerFile, `${JSON.stringify(parsed.data)}\n`, { encoding: "utf8", mode: 0o600 });
        try {
            chmodSync(ledgerFile, 0o600);
        } catch {
            // Best-effort permission hardening.
        }
        return true;
    } catch {
        return false;
    }
}

export function resetChangeAttributionCacheForTest(): void {
    recentEventIds.clear();
    repoRootCache.clear();
}

async function resolveRepositoryRoot(workspacePath: string): Promise<string> {
    const physical = physicalPath(workspacePath);
    const cached = repoRootCache.get(physical);
    if (cached && existsSync(cached)) return cached;
    try {
        const result = await runCommand("git", ["-C", physical, "rev-parse", "--show-toplevel"], {
            timeoutMs: GIT_TIMEOUT_MS
        });
        const topLevel = result.status === 0 ? result.stdout.trim() : "";
        const resolved = topLevel ? physicalPath(topLevel) : physical;
        if (repoRootCache.size >= 256) repoRootCache.clear();
        repoRootCache.set(physical, resolved);
        return resolved;
    } catch {
        return physical;
    }
}

interface FileSnapshot {
    readonly absolutePath: string;
    readonly repoRelativePath: string | null;
    readonly exists: boolean;
    readonly kind: "file" | "directory" | "other" | "missing";
    readonly size: number;
    readonly sha256: string | null;
    readonly isBinary: boolean;
    readonly lines: readonly string[] | null;
}

function isBinaryBuffer(buffer: Buffer): boolean {
    const checkLength = Math.min(buffer.length, 8192);
    for (let index = 0; index < checkLength; index += 1) {
        if (buffer[index] === 0) return true;
    }
    return false;
}

function splitLines(text: string): readonly string[] {
    if (text.length === 0) return [];
    const normalized = text.replaceAll("\r\n", "\n");
    const lines = normalized.split("\n");
    if (lines.at(-1) === "") lines.pop();
    return lines;
}

function snapshotSinglePath(workspace: string, repositoryRoot: string, rawTarget: string): FileSnapshot {
    const resolved = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(workspace, rawTarget);
    const candidatePhysical = existsSync(resolved) ? physicalPath(resolved) : resolved;
    const relative = isPathWithin(candidatePhysical, repositoryRoot) ? safeRepoRelativePath(path.relative(repositoryRoot, candidatePhysical)) : null;

    let stats;
    try {
        stats = lstatSync(resolved);
    } catch {
        return {
            absolutePath: resolved,
            repoRelativePath: relative,
            exists: false,
            kind: "missing",
            size: 0,
            sha256: null,
            isBinary: false,
            lines: null
        };
    }

    if (stats.isDirectory()) {
        return {
            absolutePath: resolved,
            repoRelativePath: relative,
            exists: true,
            kind: "directory",
            size: 0,
            sha256: null,
            isBinary: false,
            lines: null
        };
    }

    if (!stats.isFile()) {
        return {
            absolutePath: resolved,
            repoRelativePath: relative,
            exists: true,
            kind: "other",
            size: stats.size,
            sha256: null,
            isBinary: false,
            lines: null
        };
    }

    if (stats.size > MAX_HASH_BYTES) {
        return {
            absolutePath: resolved,
            repoRelativePath: relative,
            exists: true,
            kind: "file",
            size: stats.size,
            sha256: `oversized:${stats.size}:${stats.mtimeMs}`,
            isBinary: false,
            lines: null
        };
    }

    try {
        const content = readFileSync(resolved);
        const digest = sha256Hex(content);
        const binary = isBinaryBuffer(content);
        const lines = !binary && stats.size <= MAX_TEXT_DIFF_BYTES ? splitLines(content.toString("utf8")) : null;
        return {
            absolutePath: resolved,
            repoRelativePath: relative,
            exists: true,
            kind: "file",
            size: stats.size,
            sha256: digest,
            isBinary: binary,
            lines
        };
    } catch {
        return {
            absolutePath: resolved,
            repoRelativePath: relative,
            exists: true,
            kind: "file",
            size: stats.size,
            sha256: null,
            isBinary: false,
            lines: null
        };
    }
}

/**
Compute exact inserted/removed line counts between two text line arrays.
Uses prefix/suffix trimming plus bounded LCS dynamic programming so typical
edits run in O(changed_lines) memory and time.
*/
export function measureLineDiff(
    before: readonly string[],
    after: readonly string[]
): { readonly linesAdded: number | null; readonly linesRemoved: number | null; readonly lineStatus: LineMeasurementStatus } {
    let start = 0;
    const minLength = Math.min(before.length, after.length);
    while (start < minLength && before[start] === after[start]) start += 1;

    let beforeEnd = before.length;
    let afterEnd = after.length;
    while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
        beforeEnd -= 1;
        afterEnd -= 1;
    }

    const oldSliceLength = beforeEnd - start;
    const newSliceLength = afterEnd - start;
    if (oldSliceLength === 0 && newSliceLength === 0) {
        return { linesAdded: 0, linesRemoved: 0, lineStatus: "measured" };
    }
    if (oldSliceLength === 0) {
        return { linesAdded: newSliceLength, linesRemoved: 0, lineStatus: "measured" };
    }
    if (newSliceLength === 0) {
        return { linesAdded: 0, linesRemoved: oldSliceLength, lineStatus: "measured" };
    }
    if (oldSliceLength > MAX_DIFF_LINES || newSliceLength > MAX_DIFF_LINES || oldSliceLength * newSliceLength > 4_000_000) {
        return { linesAdded: null, linesRemoved: null, lineStatus: "unavailable" };
    }

    let previous = new Int32Array(newSliceLength + 1);
    let current = new Int32Array(newSliceLength + 1);
    for (let i = 1; i <= oldSliceLength; i += 1) {
        const beforeLine = before[start + i - 1];
        for (let j = 1; j <= newSliceLength; j += 1) {
            if (beforeLine === after[start + j - 1]) {
                current[j] = (previous[j - 1] ?? 0) + 1;
            } else {
                const up = previous[j] ?? 0;
                const left = current[j - 1] ?? 0;
                current[j] = up >= left ? up : left;
            }
        }
        const swap = previous;
        previous = current;
        current = swap;
        current.fill(0);
    }
    const lcs = previous[newSliceLength] ?? 0;
    return {
        linesAdded: newSliceLength - lcs,
        linesRemoved: oldSliceLength - lcs,
        lineStatus: "measured"
    };
}

function computeFileLineStats(
    before: FileSnapshot,
    after: FileSnapshot
): { readonly linesAdded: number | null; readonly linesRemoved: number | null; readonly lineStatus: LineMeasurementStatus } {
    if (before.isBinary || after.isBinary) {
        return { linesAdded: null, linesRemoved: null, lineStatus: "binary" };
    }
    if (!before.exists && after.kind === "file") {
        if (after.lines === null) return { linesAdded: null, linesRemoved: null, lineStatus: "unavailable" };
        return { linesAdded: after.lines.length, linesRemoved: 0, lineStatus: "measured" };
    }
    if (before.kind === "file" && !after.exists) {
        if (before.lines === null) return { linesAdded: null, linesRemoved: null, lineStatus: "unavailable" };
        return { linesAdded: 0, linesRemoved: before.lines.length, lineStatus: "measured" };
    }
    if (before.kind === "file" && after.kind === "file") {
        if (before.lines === null || after.lines === null) {
            return { linesAdded: null, linesRemoved: null, lineStatus: "unavailable" };
        }
        return measureLineDiff(before.lines, after.lines);
    }
    return { linesAdded: null, linesRemoved: null, lineStatus: "unavailable" };
}

export interface FilesystemMutationSnapshot {
    readonly tool: string;
    readonly workspace: string;
    readonly repositoryRoot: string;
    readonly worktreeId: string;
    readonly repositoryRootDigest: string;
    readonly targets: readonly string[];
    readonly before: readonly FileSnapshot[];
}

export async function snapshotFilesystemMutation(
    workspace: string,
    tool: string,
    args: Readonly<Record<string, unknown>>
): Promise<FilesystemMutationSnapshot | null> {
    if (!FILESYSTEM_MUTATION_TOOLS.has(tool)) return null;
    if (tool === "edit_file" && args.dryRun === true) return null;
    const rawTargets = tool === "move_file" || tool === "copy_file" ? [args.source, args.destination] : [args.path];
    const targets = rawTargets.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
    if (targets.length !== rawTargets.length) return null;

    const physicalWorkspace = physicalPath(workspace);
    const repositoryRoot = await resolveRepositoryRoot(physicalWorkspace);
    const before = targets.map((target) => snapshotSinglePath(physicalWorkspace, repositoryRoot, target));
    return {
        tool,
        workspace: physicalWorkspace,
        repositoryRoot,
        worktreeId: shortDigest(physicalWorkspace),
        repositoryRootDigest: shortDigest(repositoryRoot),
        targets,
        before
    };
}

function buildFileMutationRecord(
    snapshot: { readonly worktreeId: string; readonly repositoryRootDigest: string },
    context: AuthenticatedAttributionContext,
    fields: {
        readonly source: "mcp_filesystem" | "mcp_commands";
        readonly tool: string;
        readonly operation: FileMutationOperation;
        readonly path: string;
        readonly previousPath: string | null;
        readonly linesAdded: number | null;
        readonly linesRemoved: number | null;
        readonly lineStatus: LineMeasurementStatus;
        readonly timestamp: string;
        readonly dedupeSalt: string;
    }
): FileMutationAttributionRecord {
    const clean = sanitizeContext(context);
    const eventId = `fm:${sha256Hex(
        JSON.stringify([
            fields.source,
            fields.tool,
            fields.operation,
            snapshot.repositoryRootDigest,
            fields.path,
            fields.previousPath,
            clean.sessionId,
            clean.taskId,
            clean.requestId,
            fields.dedupeSalt
        ])
    ).slice(0, 32)}`;
    return {
        schema: CHANGE_ATTRIBUTION_EVENT_SCHEMA,
        eventId,
        kind: "file_mutation",
        source: fields.source,
        tool: fields.tool,
        operation: fields.operation,
        timestamp: fields.timestamp,
        workspaceKey: clean.workspaceKey,
        worktreeId: snapshot.worktreeId,
        repositoryRootDigest: snapshot.repositoryRootDigest,
        path: fields.path,
        previousPath: fields.previousPath,
        linesAdded: fields.linesAdded,
        linesRemoved: fields.linesRemoved,
        lineStatus: fields.lineStatus,
        sessionId: clean.sessionId,
        taskId: clean.taskId,
        parentSessionId: clean.parentSessionId,
        goalId: clean.goalId,
        role: clean.role,
        provider: clean.provider,
        model: clean.model,
        requestId: clean.requestId,
        clientSurface: clean.clientSurface
    };
}

/**
Confirm whether a `filesystem` MCP mutation tool actually changed the target
file(s) and return zero or one verified attribution record.
*/
export function confirmFilesystemMutation(
    snapshot: FilesystemMutationSnapshot,
    context: AuthenticatedAttributionContext,
    succeeded: boolean,
    timestamp = new Date().toISOString()
): readonly FileMutationAttributionRecord[] {
    if (!succeeded) return [];
    const after = snapshot.targets.map((target) => snapshotSinglePath(snapshot.workspace, snapshot.repositoryRoot, target));

    if (snapshot.tool === "create_directory") {
        const beforeDir = snapshot.before[0];
        const afterDir = after[0];
        if (!beforeDir || !afterDir || beforeDir.exists || afterDir.kind !== "directory" || !afterDir.repoRelativePath) {
            return [];
        }
        return [
            buildFileMutationRecord(snapshot, context, {
                source: "mcp_filesystem",
                tool: snapshot.tool,
                operation: "directory_created",
                path: afterDir.repoRelativePath,
                previousPath: null,
                linesAdded: 0,
                linesRemoved: 0,
                lineStatus: "measured",
                timestamp,
                dedupeSalt: timestamp
            })
        ];
    }

    if (snapshot.tool === "move_file") {
        const beforeSource = snapshot.before[0];
        const beforeDest = snapshot.before[1];
        const afterSource = after[0];
        const afterDest = after[1];
        if (!beforeSource || !beforeDest || !afterSource || !afterDest) return [];
        if (!beforeSource.exists || afterSource.exists || !afterDest.exists || !afterDest.repoRelativePath) return [];
        const lineStats = beforeDest.exists
            ? computeFileLineStats(beforeDest, afterDest)
            : { linesAdded: 0, linesRemoved: 0, lineStatus: "measured" as const };
        return [
            buildFileMutationRecord(snapshot, context, {
                source: "mcp_filesystem",
                tool: snapshot.tool,
                operation: "renamed",
                path: afterDest.repoRelativePath,
                previousPath: beforeSource.repoRelativePath,
                linesAdded: lineStats.linesAdded,
                linesRemoved: lineStats.linesRemoved,
                lineStatus: lineStats.lineStatus,
                timestamp,
                dedupeSalt: `${afterDest.sha256 ?? "dir"}:${timestamp}`
            })
        ];
    }

    if (snapshot.tool === "copy_file") {
        const beforeSource = snapshot.before[0];
        const beforeDest = snapshot.before[1];
        const afterDest = after[1];
        if (!beforeSource || !beforeDest || !afterDest || !afterDest.exists || !afterDest.repoRelativePath) return [];
        if (beforeDest.exists && beforeDest.sha256 !== null && beforeDest.sha256 === afterDest.sha256) return [];
        const lineStats = computeFileLineStats(beforeDest, afterDest);
        return [
            buildFileMutationRecord(snapshot, context, {
                source: "mcp_filesystem",
                tool: snapshot.tool,
                operation: "copied",
                path: afterDest.repoRelativePath,
                previousPath: beforeSource.repoRelativePath,
                linesAdded: lineStats.linesAdded,
                linesRemoved: lineStats.linesRemoved,
                lineStatus: lineStats.lineStatus,
                timestamp,
                dedupeSalt: `${afterDest.sha256 ?? "copy"}:${timestamp}`
            })
        ];
    }

    // write_file, edit_file, append_file
    const beforeFile = snapshot.before[0];
    const afterFile = after[0];
    if (!beforeFile || !afterFile || !afterFile.exists || afterFile.kind !== "file" || !afterFile.repoRelativePath) {
        return [];
    }
    // Source-confirm actual change: no-op writes with identical content produce no event.
    if (beforeFile.exists && beforeFile.sha256 !== null && afterFile.sha256 !== null && beforeFile.sha256 === afterFile.sha256) {
        return [];
    }
    const operation: FileMutationOperation = beforeFile.exists ? "modified" : "created";
    const lineStats = computeFileLineStats(beforeFile, afterFile);
    return [
        buildFileMutationRecord(snapshot, context, {
            source: "mcp_filesystem",
            tool: snapshot.tool,
            operation,
            path: afterFile.repoRelativePath,
            previousPath: null,
            linesAdded: lineStats.linesAdded,
            linesRemoved: lineStats.linesRemoved,
            lineStatus: lineStats.lineStatus,
            timestamp,
            dedupeSalt: `${beforeFile.sha256 ?? "none"}->${afterFile.sha256 ?? "none"}:${timestamp}`
        })
    ];
}

export interface GitCommitCommandSnapshot {
    readonly tool: string;
    readonly workspace: string;
    readonly repositoryRoot: string;
    readonly worktreeId: string;
    readonly repositoryRootDigest: string;
    readonly headBefore: string | null;
}

async function readGitHead(repositoryRoot: string): Promise<string | null> {
    try {
        const result = await runCommand("git", ["-C", repositoryRoot, "rev-parse", "--verify", "HEAD"], {
            timeoutMs: GIT_TIMEOUT_MS
        });
        if (result.status !== 0) return null;
        const sha = result.stdout.trim().toLowerCase();
        return COMMIT_SHA_PATTERN.test(sha) ? sha : null;
    } catch {
        return null;
    }
}

export async function snapshotGitCommitCommand(workspace: string, tool: string): Promise<GitCommitCommandSnapshot | null> {
    if (!GIT_COMMIT_COMMANDS.has(tool)) return null;
    const physicalWorkspace = physicalPath(workspace);
    const repositoryRoot = await resolveRepositoryRoot(physicalWorkspace);
    const headBefore = await readGitHead(repositoryRoot);
    return {
        tool,
        workspace: physicalWorkspace,
        repositoryRoot,
        worktreeId: shortDigest(physicalWorkspace),
        repositoryRootDigest: shortDigest(repositoryRoot),
        headBefore
    };
}

/**
Confirm that an authenticated `git_commit` command created a new commit object
and measure its exact file statuses, line counts, and commit-identity actor.
*/
export async function confirmGitCommitCommand(
    snapshot: GitCommitCommandSnapshot,
    context: AuthenticatedAttributionContext,
    succeeded: boolean,
    timestamp = new Date().toISOString()
): Promise<CommitAttributionRecord | null> {
    if (!succeeded) return null;
    const headAfter = await readGitHead(snapshot.repositoryRoot);
    if (!headAfter || headAfter === snapshot.headBefore) return null;

    const detail = await measureGitCommitDetail(snapshot.repositoryRoot, headAfter);
    if (!detail) return null;

    const clean = sanitizeContext(context);
    const isAmend = snapshot.headBefore !== null && detail.parentSha !== snapshot.headBefore;
    const eventId = `commit:${snapshot.repositoryRootDigest}:${detail.commit}`;
    return {
        schema: CHANGE_ATTRIBUTION_EVENT_SCHEMA,
        eventId,
        kind: "git_commit",
        source: "mcp_commands",
        tool: snapshot.tool,
        timestamp,
        workspaceKey: clean.workspaceKey,
        worktreeId: snapshot.worktreeId,
        repositoryRootDigest: snapshot.repositoryRootDigest,
        commitSha: detail.commit,
        parentSha: detail.parentSha,
        isAmend,
        filesChanged: detail.filesChanged,
        filesAdded: detail.filesAdded,
        filesModified: detail.filesModified,
        filesDeleted: detail.filesDeleted,
        filesRenamed: detail.filesRenamed,
        linesAdded: detail.partial ? null : detail.linesAdded,
        linesRemoved: detail.partial ? null : detail.linesRemoved,
        partial: detail.partial,
        files: [...detail.files],
        commitActorRole: detail.actor?.role ?? null,
        commitActorProvider: detail.actor?.provider ?? null,
        attribution: detail.actor ? "commit_identity" : "unattributed",
        sessionId: clean.sessionId,
        taskId: clean.taskId,
        parentSessionId: clean.parentSessionId,
        goalId: clean.goalId,
        role: clean.role,
        provider: clean.provider,
        model: clean.model,
        requestId: clean.requestId,
        clientSurface: clean.clientSurface
    };
}

export interface WorkspaceMutationCommandSnapshot {
    readonly tool: string;
    readonly workspace: string;
    readonly repositoryRoot: string;
    readonly worktreeId: string;
    readonly repositoryRootDigest: string;
    readonly filesBefore: ReadonlyMap<string, FileSnapshot>;
}

async function listWorkingTreeChangedPaths(repositoryRoot: string): Promise<readonly string[]> {
    try {
        const result = await runCommand("git", ["-C", repositoryRoot, "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
            timeoutMs: GIT_TIMEOUT_MS
        });
        if (result.status !== 0) return [];
        const tokens = result.stdout.split("\0");
        const paths: string[] = [];
        for (let index = 0; index < tokens.length && paths.length < MAX_COMMAND_SNAPSHOT_FILES; index += 1) {
            const entry = tokens[index];
            if (!entry || entry.length < 4) continue;
            const statusCode = entry.slice(0, 2);
            const rawPath = entry.slice(3);
            const normalized = safeRepoRelativePath(rawPath);
            if (normalized) paths.push(normalized);
            if (statusCode.includes("R") || statusCode.includes("C")) {
                index += 1; // skip original path token in -z rename/copy format
            }
        }
        return [...new Set(paths)];
    } catch {
        return [];
    }
}

export async function snapshotWorkspaceMutationCommand(workspace: string, tool: string): Promise<WorkspaceMutationCommandSnapshot | null> {
    if (!WORKSPACE_MUTATION_NON_GIT_COMMANDS.has(tool)) return null;
    const physicalWorkspace = physicalPath(workspace);
    const repositoryRoot = await resolveRepositoryRoot(physicalWorkspace);
    const changedPaths = await listWorkingTreeChangedPaths(repositoryRoot);
    const filesBefore = new Map<string, FileSnapshot>();
    for (const relPath of changedPaths) {
        filesBefore.set(relPath, snapshotSinglePath(repositoryRoot, repositoryRoot, path.join(repositoryRoot, relPath)));
    }
    return {
        tool,
        workspace: physicalWorkspace,
        repositoryRoot,
        worktreeId: shortDigest(physicalWorkspace),
        repositoryRootDigest: shortDigest(repositoryRoot),
        filesBefore
    };
}

/**
Confirm which files a non-git workspace mutation command (`lint_fix`,
`format_fix`, `install_dependencies`) actually created, modified, or deleted.
Pre-existing dirty files whose content hash did not change are excluded.
*/
export async function confirmWorkspaceMutationCommand(
    snapshot: WorkspaceMutationCommandSnapshot,
    context: AuthenticatedAttributionContext,
    succeeded: boolean,
    timestamp = new Date().toISOString()
): Promise<readonly FileMutationAttributionRecord[]> {
    if (!succeeded) return [];
    const pathsAfter = await listWorkingTreeChangedPaths(snapshot.repositoryRoot);
    const allPaths = new Set([...snapshot.filesBefore.keys(), ...pathsAfter]);
    const records: FileMutationAttributionRecord[] = [];
    for (const relPath of allPaths) {
        const before =
            snapshot.filesBefore.get(relPath) ??
            ({
                absolutePath: path.join(snapshot.repositoryRoot, relPath),
                repoRelativePath: relPath,
                exists: false,
                kind: "missing",
                size: 0,
                sha256: null,
                isBinary: false,
                lines: null
            } satisfies FileSnapshot);
        const after = snapshotSinglePath(snapshot.repositoryRoot, snapshot.repositoryRoot, path.join(snapshot.repositoryRoot, relPath));
        // Skip files unchanged during the command (pre-existing dirty/operator files).
        if (before.exists === after.exists && before.sha256 !== null && before.sha256 === after.sha256) continue;
        if (!before.exists && !after.exists) continue;
        let operation: FileMutationOperation;
        if (!before.exists && after.exists) {
            operation = after.kind === "directory" ? "directory_created" : "created";
        } else if (before.exists && !after.exists) {
            operation = "deleted";
        } else {
            operation = "modified";
        }
        const lineStats =
            operation === "directory_created"
                ? { linesAdded: 0, linesRemoved: 0, lineStatus: "measured" as const }
                : computeFileLineStats(before, after);
        records.push(
            buildFileMutationRecord(snapshot, context, {
                source: "mcp_commands",
                tool: snapshot.tool,
                operation,
                path: relPath,
                previousPath: null,
                linesAdded: lineStats.linesAdded,
                linesRemoved: lineStats.linesRemoved,
                lineStatus: lineStats.lineStatus,
                timestamp,
                dedupeSalt: `${before.sha256 ?? "none"}->${after.sha256 ?? "none"}:${timestamp}`
            })
        );
    }
    return records;
}

/**
Helper to read file size safely for tests/diagnostics.
*/
export function isChangeAttributionLedgerReadable(codexHome?: string): boolean {
    try {
        const file = changeAttributionLedgerPath(codexHome);
        return statSync(file).isFile();
    } catch {
        return false;
    }
}
