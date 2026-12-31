/**
Source-confirmed file-change and commit-creation attribution capture.

Captures actual successful mutations and commits at authenticated execution
boundaries (the shared MCP gateway for `filesystem` and `commands` tools) and
appends bounded, privacy-filtered records to a private JSONL ledger under
`$CODEX_HOME/run/change-attribution.jsonl`.

Never stores file contents, patches, secrets, or raw command payloads. Never
infers authorship from workspace-wide snapshots, HEAD movement alone, or
failed/no-op tool calls.
*/

import { randomUUID } from "node:crypto";
import {
    closeSync,
    constants,
    existsSync,
    fchmodSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    statSync,
    writeSync
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
    CHANGE_ATTRIBUTION_EVENT_SCHEMA,
    type ChangeAttributionLedgerRecord,
    changeAttributionLedgerRecordSchema,
    type CommitAttributionRecord,
    type FileMutationAttributionRecord,
    type FileMutationOperation,
    hasModeBits,
    type LineMeasurementStatus,
    safeAutoDevelopmentSessionId,
    safeRepositoryRelativePath
} from "@simulatorlife/autodev-core";
import { isPathWithin, resolveObservationalPath } from "@simulatorlife/autodev-data/files";
import { runCommand } from "@simulatorlife/autodev-data/subprocess";
import { safeAutoDevelopmentWorkspaceKey } from "@simulatorlife/autodev-runtime/telemetry/resource-context";

import { safeAutoDevelopmentAgentRole } from "../shared/execution-contract.ts";
import { sha256Hex } from "../shared/secure-digest.ts";
import { measureGitCommitDetail } from "./git-change-metrics.ts";

const LEDGER_FILENAME = "change-attribution.jsonl";
const LEDGER_ROTATED_FILENAME = "change-attribution.1.jsonl";
const DEFAULT_MAX_LEDGER_BYTES = 8 * 1024 * 1024;
const MAX_SEED_READ_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_HASH_BYTES = 16 * 1024 * 1024;
const MAX_DIFF_LINES = 8000;
const MAX_DEDUPE_CACHE_PER_LEDGER = 8192;
const GIT_TIMEOUT_MS = 10_000;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/iu;
const SHORT_OR_FULL_SHA_PATTERN = /^[0-9a-f]{7,40}$/u;

export const FILESYSTEM_MUTATION_TOOLS = new Set([
    "write_file",
    "edit_file",
    "append_file",
    "create_directory",
    "move_file",
    "copy_file",
    "delete_file"
]);
export const GIT_COMMIT_COMMANDS = new Set(["git_commit"]);
export const UNSUPPORTED_WORKSPACE_MUTATION_COMMANDS = new Set(["lint_fix", "format_fix", "install_dependencies"]);

const seenEventIdsByLedger = new Map<string, Set<string>>();
const repositoryRootCache = new Map<string, string>();

interface ActiveTargetState {
    readonly tokens: Set<symbol>;
    readonly overlapped: Set<symbol>;
}

const activeTargetMutations = new Map<string, ActiveTargetState>();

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
    readonly operationId?: string | null | undefined;
    readonly clientSurface?: string | null | undefined;
}

export interface ChangeAttributionLedgerOptions {
    readonly codexHome?: string | undefined;
    readonly maxLedgerBytes?: number | undefined;
}

export type ChangeAttributionAppendOutcome = "written" | "duplicate" | "invalid" | "unavailable";

export function changeAttributionLedgerPath(codexHome?: string): string {
    const resolved = codexHome?.trim() || process.env.CODEX_HOME?.trim() || path.join(process.env.HOME?.trim() || homedir(), ".codex");
    return path.join(resolved, "run", LEDGER_FILENAME);
}

/**
Where the ledger's previous file is kept once it reaches its size bound.
*/
export function rotatedChangeAttributionLedgerPath(codexHome?: string): string {
    return path.join(path.dirname(changeAttributionLedgerPath(codexHome)), LEDGER_ROTATED_FILENAME);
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
        workspaceKey: safeAutoDevelopmentWorkspaceKey(context.workspaceKey) ?? boundedOptionalString(context.workspaceKey, 100),
        sessionId: safeAutoDevelopmentSessionId(context.sessionId) ?? null,
        taskId: boundedOptionalString(context.taskId, 128),
        parentSessionId: safeAutoDevelopmentSessionId(context.parentSessionId) ?? null,
        goalId: boundedOptionalString(context.goalId, 64),
        role: safeAutoDevelopmentAgentRole(context.role) ?? null,
        provider: boundedOptionalString(context.provider, 64),
        model: boundedOptionalString(context.model, 128),
        requestId: boundedOptionalString(context.requestId, 128),
        operationId: boundedOptionalString(context.operationId, 160),
        clientSurface: boundedOptionalString(context.clientSurface, 32)
    };
}

/**
Open one ledger file for reading, or null when it is missing or is not a
private regular file. The caller closes it.
*/
export function openPrivateLedgerForRead(filePath: string): number | null {
    let fileDescriptor: number;
    try {
        fileDescriptor = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
        return null;
    }
    try {
        const stats = fstatSync(fileDescriptor);
        if (stats.isFile() && stats.nlink === 1 && !hasModeBits(stats.mode, 0o077, process.platform)) return fileDescriptor;
    } catch {
        // An open file that cannot be inspected is not known to be private.
    }
    closeSync(fileDescriptor);
    return null;
}

function readPersistedEventIds(filePath: string, target: Set<string>): void {
    const fileDescriptor = openPrivateLedgerForRead(filePath);
    if (fileDescriptor === null) return;
    try {
        const raw = readFileSync(fileDescriptor, "utf8");
        const slice = Buffer.byteLength(raw, "utf8") > MAX_SEED_READ_BYTES ? raw.slice(-MAX_SEED_READ_BYTES) : raw;
        for (const line of slice.split("\n")) {
            const trimmed = line.trim();
            if (trimmed.length === 0) continue;
            try {
                const parsed = JSON.parse(trimmed) as { eventId?: unknown };
                if (typeof parsed.eventId === "string" && parsed.eventId.length > 0) {
                    if (target.size >= MAX_DEDUPE_CACHE_PER_LEDGER) {
                        const oldest = target.values().next().value;
                        if (oldest !== undefined) target.delete(oldest);
                    }
                    target.add(parsed.eventId);
                }
            } catch {
                // Skip malformed lines when seeding dedupe cache.
            }
        }
    } catch {
        // Ignore unreadable seed files; persistence checks enforce safety on write.
    } finally {
        closeSync(fileDescriptor);
    }
}

function getLedgerSeenSet(ledgerFile: string): Set<string> {
    let seen = seenEventIdsByLedger.get(ledgerFile);
    if (seen) return seen;
    seen = new Set<string>();
    const runDirectory = path.dirname(ledgerFile);
    readPersistedEventIds(path.join(runDirectory, LEDGER_ROTATED_FILENAME), seen);
    readPersistedEventIds(ledgerFile, seen);
    if (seenEventIdsByLedger.size >= 32) {
        const oldestKey = seenEventIdsByLedger.keys().next().value;
        if (oldestKey !== undefined) seenEventIdsByLedger.delete(oldestKey);
    }
    seenEventIdsByLedger.set(ledgerFile, seen);
    return seen;
}

function rememberPersistedEventId(ledgerFile: string, eventId: string): void {
    const seen = getLedgerSeenSet(ledgerFile);
    if (seen.size >= MAX_DEDUPE_CACHE_PER_LEDGER) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
    }
    seen.add(eventId);
}

function isPrivateRunDirectoryReady(runDirectory: string): boolean {
    if (existsSync(runDirectory)) {
        const stats = lstatSync(runDirectory);
        return !stats.isSymbolicLink() && stats.isDirectory();
    }
    mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    const created = lstatSync(runDirectory);
    return !created.isSymbolicLink() && created.isDirectory();
}

function isSafeRotationTarget(rotatedPath: string): boolean {
    if (!existsSync(rotatedPath)) return true;
    try {
        const stats = lstatSync(rotatedPath);
        return !stats.isSymbolicLink() && stats.isFile() && stats.nlink === 1 && !hasModeBits(stats.mode, 0o077, process.platform);
    } catch {
        return false;
    }
}

function openPrivateLedgerForAppend(ledgerFile: string): { readonly fileDescriptor: number; readonly size: number } | null {
    const existedBefore = existsSync(ledgerFile);
    let fileDescriptor: number;
    try {
        fileDescriptor = openSync(ledgerFile, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    } catch {
        return null;
    }
    try {
        const stats = fstatSync(fileDescriptor);
        if (!stats.isFile() || stats.nlink !== 1) {
            closeSync(fileDescriptor);
            return null;
        }
        if (existedBefore && hasModeBits(stats.mode, 0o077, process.platform)) {
            closeSync(fileDescriptor);
            return null;
        }
        if (hasModeBits(stats.mode, 0o077, process.platform)) {
            fchmodSync(fileDescriptor, 0o600);
        }
        return { fileDescriptor, size: stats.size };
    } catch {
        closeSync(fileDescriptor);
        return null;
    }
}

/**
Append one validated, privacy-filtered attribution record to the private ledger.
Returns `"written"`, `"duplicate"`, `"invalid"`, or `"unavailable"`. Never
throws into the caller's tool execution path.
*/
export function appendChangeAttributionRecord(
    record: ChangeAttributionLedgerRecord,
    options: ChangeAttributionLedgerOptions = {}
): ChangeAttributionAppendOutcome {
    const parsed = changeAttributionLedgerRecordSchema.safeParse(record);
    if (!parsed.success) return "invalid";

    try {
        const ledgerFile = changeAttributionLedgerPath(options.codexHome);
        const runDirectory = path.dirname(ledgerFile);
        if (!isPrivateRunDirectoryReady(runDirectory)) return "unavailable";

        const seen = getLedgerSeenSet(ledgerFile);
        if (seen.has(parsed.data.eventId)) return "duplicate";

        const maxBytes = options.maxLedgerBytes ?? DEFAULT_MAX_LEDGER_BYTES;
        let opened = openPrivateLedgerForAppend(ledgerFile);
        if (!opened) return "unavailable";

        try {
            if (opened.size >= maxBytes) {
                const rotatedPath = path.join(runDirectory, LEDGER_ROTATED_FILENAME);
                if (!isSafeRotationTarget(rotatedPath)) return "unavailable";
                closeSync(opened.fileDescriptor);
                opened = null;
                renameSync(ledgerFile, rotatedPath);
                opened = openPrivateLedgerForAppend(ledgerFile);
                if (!opened) return "unavailable";
            }
            writeSync(opened.fileDescriptor, `${JSON.stringify(parsed.data)}\n`, null, "utf8");
        } finally {
            if (opened) closeSync(opened.fileDescriptor);
        }

        rememberPersistedEventId(ledgerFile, parsed.data.eventId);
        return "written";
    } catch {
        return "unavailable";
    }
}

export function resetChangeAttributionCacheForTest(): void {
    seenEventIdsByLedger.clear();
    repositoryRootCache.clear();
    activeTargetMutations.clear();
}

async function resolveRepositoryRoot(workspacePath: string): Promise<string> {
    const physical = resolveObservationalPath(workspacePath);
    const cached = repositoryRootCache.get(physical);
    if (cached && existsSync(cached)) return cached;
    try {
        const result = await runCommand("git", ["-C", physical, "rev-parse", "--show-toplevel"], {
            timeoutMs: GIT_TIMEOUT_MS
        });
        const topLevel = result.status === 0 ? result.stdout.trim() : "";
        const resolved = topLevel ? resolveObservationalPath(topLevel) : physical;
        if (repositoryRootCache.size >= 256) repositoryRootCache.clear();
        repositoryRootCache.set(physical, resolved);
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
    const candidatePhysical = existsSync(resolved) ? resolveObservationalPath(resolved) : resolved;
    const relative = isPathWithin(repositoryRoot, candidatePhysical)
        ? safeRepositoryRelativePath(path.relative(repositoryRoot, candidatePhysical))
        : null;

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
        const isBinary = isBinaryBuffer(content);
        const lines = !isBinary && stats.size <= MAX_TEXT_DIFF_BYTES ? splitLines(content.toString("utf8")) : null;
        return {
            absolutePath: resolved,
            repoRelativePath: relative,
            exists: true,
            kind: "file",
            size: stats.size,
            sha256: digest,
            isBinary,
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
    for (let rowIndex = 1; rowIndex <= oldSliceLength; rowIndex += 1) {
        const beforeLine = before[start + rowIndex - 1];
        for (let columnIndex = 1; columnIndex <= newSliceLength; columnIndex += 1) {
            if (beforeLine === after[start + columnIndex - 1]) {
                current[columnIndex] = (previous[columnIndex - 1] ?? 0) + 1;
            } else {
                const up = previous[columnIndex] ?? 0;
                const left = current[columnIndex - 1] ?? 0;
                current[columnIndex] = up >= left ? up : left;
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
    after: FileSnapshot,
    hasConcurrentOverlap: boolean
): { readonly linesAdded: number | null; readonly linesRemoved: number | null; readonly lineStatus: LineMeasurementStatus } {
    if (hasConcurrentOverlap) {
        return { linesAdded: null, linesRemoved: null, lineStatus: "unavailable" };
    }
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

function registerTargetMutationLease(keys: readonly string[]): symbol {
    const token = Symbol("target-mutation");
    for (const key of keys) {
        let state = activeTargetMutations.get(key);
        if (!state) {
            state = { tokens: new Set(), overlapped: new Set() };
            activeTargetMutations.set(key, state);
        }
        if (state.tokens.size > 0) {
            for (const existing of state.tokens) state.overlapped.add(existing);
            state.overlapped.add(token);
        }
        state.tokens.add(token);
    }
    return token;
}

function didReleaseOverlappedTargetLease(keys: readonly string[], token: symbol): boolean {
    let didOverlap = false;
    for (const key of keys) {
        const state = activeTargetMutations.get(key);
        if (!state) continue;
        if (state.overlapped.has(token)) didOverlap = true;
        state.tokens.delete(token);
        state.overlapped.delete(token);
        if (state.tokens.size === 0) activeTargetMutations.delete(key);
    }
    return didOverlap;
}

export interface FilesystemMutationPayloadProof {
    readonly expectedContentSha256?: string | null | undefined;
    readonly expectedLines?: readonly string[] | null | undefined;
    readonly appendByteLength?: number | null | undefined;
    readonly expectedAppendedSha256?: string | null | undefined;
}

export interface FilesystemMutationSnapshot {
    readonly tool: string;
    readonly workspace: string;
    readonly repositoryRoot: string;
    readonly worktreeId: string;
    readonly repositoryRootDigest: string;
    readonly targets: readonly string[];
    readonly before: readonly FileSnapshot[];
    readonly payloadProof?: FilesystemMutationPayloadProof | undefined;
    readonly fallbackOperationId: string;
    readonly leaseKeys: readonly string[];
    readonly leaseToken: symbol;
}

export interface FilesystemMutationConfirmProof {
    readonly resultText?: string | null | undefined;
}

/**
Parse operation-owned line additions and removals from a unified diff returned
by `edit_file`. Returns `null` when `diffText` does not carry unified diff
structure so callers never confuse arbitrary text with an empty diff.
*/
export function parseUnifiedDiffLineCounts(
    diffText: string | null | undefined
): { readonly linesAdded: number; readonly linesRemoved: number } | null {
    if (typeof diffText !== "string" || diffText.length === 0) return null;
    let hasHeader = false;
    let isInHunk = false;
    let linesAdded = 0;
    let linesRemoved = 0;
    for (const rawLine of diffText.split("\n")) {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (line.startsWith("```")) {
            isInHunk = false;
            continue;
        }
        if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("Index: ")) {
            hasHeader = true;
            isInHunk = false;
            continue;
        }
        if (line.startsWith("@@ ")) {
            hasHeader = true;
            isInHunk = true;
            continue;
        }
        if (!isInHunk) continue;
        if (line.startsWith("+") && !line.startsWith("+++ ")) {
            linesAdded += 1;
        } else if (line.startsWith("-") && !line.startsWith("--- ")) {
            linesRemoved += 1;
        }
    }
    return hasHeader ? { linesAdded, linesRemoved } : null;
}

function capturePayloadProof(
    tool: string,
    toolArguments: Readonly<Record<string, unknown>>,
    beforeFile: FileSnapshot | undefined
): FilesystemMutationPayloadProof | null {
    if (tool === "write_file" && typeof toolArguments.content === "string") {
        const buffer = Buffer.from(toolArguments.content, "utf8");
        const isBinary = isBinaryBuffer(buffer);
        return {
            expectedContentSha256: sha256Hex(buffer),
            expectedLines: !isBinary && buffer.length <= MAX_TEXT_DIFF_BYTES ? splitLines(toolArguments.content) : null
        };
    }
    if (tool === "append_file" && typeof toolArguments.content === "string") {
        const appendBuffer = Buffer.from(toolArguments.content, "utf8");
        let expectedAppendedSha256: string | null = null;
        if (beforeFile?.exists && beforeFile.kind === "file" && beforeFile.size + appendBuffer.length <= MAX_HASH_BYTES) {
            try {
                const existing = readFileSync(beforeFile.absolutePath);
                expectedAppendedSha256 = sha256Hex(Buffer.concat([existing, appendBuffer]));
            } catch {
                expectedAppendedSha256 = null;
            }
        } else if (!beforeFile?.exists && appendBuffer.length <= MAX_HASH_BYTES) {
            expectedAppendedSha256 = sha256Hex(appendBuffer);
        }
        return {
            appendByteLength: appendBuffer.length,
            expectedAppendedSha256,
            expectedLines: !isBinaryBuffer(appendBuffer) && appendBuffer.length <= MAX_TEXT_DIFF_BYTES ? splitLines(toolArguments.content) : null
        };
    }
    return null;
}

export async function snapshotFilesystemMutation(
    workspace: string,
    tool: string,
    toolArguments: Readonly<Record<string, unknown>>
): Promise<FilesystemMutationSnapshot | null> {
    if (!FILESYSTEM_MUTATION_TOOLS.has(tool)) return null;
    if (tool === "edit_file" && toolArguments.dryRun === true) return null;
    const rawTargets = tool === "move_file" || tool === "copy_file" ? [toolArguments.source, toolArguments.destination] : [toolArguments.path];
    const targets = rawTargets.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
    if (targets.length !== rawTargets.length) return null;

    const physicalWorkspace = resolveObservationalPath(workspace);
    const repositoryRoot = await resolveRepositoryRoot(physicalWorkspace);
    const repositoryRootDigest = shortDigest(repositoryRoot);
    const before = targets.map((target) => snapshotSinglePath(physicalWorkspace, repositoryRoot, target));
    const payloadProof = capturePayloadProof(tool, toolArguments, before[0]);
    const leaseKeys = [
        ...new Set(
            before
                .map((entry) => entry.repoRelativePath)
                .filter((relativePath): relativePath is string => relativePath !== null)
                .map((relativePath) => `${repositoryRootDigest}:${relativePath}`)
        )
    ];
    const leaseToken = registerTargetMutationLease(leaseKeys);
    return {
        tool,
        workspace: physicalWorkspace,
        repositoryRoot,
        worktreeId: shortDigest(physicalWorkspace),
        repositoryRootDigest,
        targets,
        before,
        ...(payloadProof !== null && { payloadProof }),
        fallbackOperationId: randomUUID(),
        leaseKeys,
        leaseToken
    };
}

/**
What a path held, as one comparable value, or null when it could not be read.
*/
function fileState({ kind, size, sha256 }: FileSnapshot): string | null {
    if (kind === "other" || (kind === "file" && sha256 === null)) return null;
    return [kind, size, sha256 ?? ""].join(":");
}

/**
The paths a mutation names inside its workspace, and what each held before it.
*/
export function priorFileStates(snapshot: FilesystemMutationSnapshot) {
    return snapshot.before
        .filter(({ absolutePath, repoRelativePath }) => repoRelativePath !== null && isPathWithin(snapshot.workspace, absolutePath))
        .map((entry) => ({ path: entry.absolutePath, state: fileState(entry) }));
}

export function currentFileState(absolutePath: string): string | null {
    const directory = path.dirname(absolutePath);
    return fileState(snapshotSinglePath(directory, directory, absolutePath));
}

/**
Release any in-flight target concurrency lease when a filesystem mutation
snapshot is abandoned without calling `confirmFilesystemMutation`.
*/
export function abortFilesystemMutationSnapshot(snapshot: FilesystemMutationSnapshot): void {
    didReleaseOverlappedTargetLease(snapshot.leaseKeys, snapshot.leaseToken);
}

function buildFileMutationRecord(
    snapshot: { readonly worktreeId: string; readonly repositoryRootDigest: string; readonly fallbackOperationId: string },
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
        readonly transitionDigest: string;
    }
): FileMutationAttributionRecord {
    const clean = sanitizeContext(context);
    const stableOperationId = clean.operationId ?? clean.requestId ?? snapshot.fallbackOperationId;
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
            stableOperationId,
            fields.transitionDigest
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

function confirmMoveOrCopyMutation(
    snapshot: FilesystemMutationSnapshot,
    after: readonly FileSnapshot[],
    context: AuthenticatedAttributionContext,
    hasConcurrentOverlap: boolean,
    timestamp: string
): readonly FileMutationAttributionRecord[] {
    const beforeSource = snapshot.before[0];
    const beforeDestination = snapshot.before[1];
    const afterDestination = after[1];
    if (!beforeSource || !beforeDestination || !afterDestination) return [];

    if (snapshot.tool === "move_file") {
        const sourcePath = beforeSource.repoRelativePath;
        const destinationPath = afterDestination.repoRelativePath ?? beforeDestination.repoRelativePath;
        if (sourcePath && destinationPath) {
            return [
                buildFileMutationRecord(snapshot, context, {
                    source: "mcp_filesystem",
                    tool: snapshot.tool,
                    operation: "renamed",
                    path: destinationPath,
                    previousPath: sourcePath,
                    linesAdded: 0,
                    linesRemoved: 0,
                    lineStatus: "measured",
                    timestamp,
                    transitionDigest: `move:${beforeSource.sha256 ?? beforeSource.kind}`
                })
            ];
        }
        if (sourcePath && !destinationPath) {
            const lineStats =
                beforeSource.kind === "file"
                    ? computeFileLineStats(
                          beforeSource,
                          { ...beforeSource, exists: false, kind: "missing", lines: null, sha256: null },
                          hasConcurrentOverlap
                      )
                    : { linesAdded: null, linesRemoved: null, lineStatus: "unavailable" as const };
            return [
                buildFileMutationRecord(snapshot, context, {
                    source: "mcp_filesystem",
                    tool: snapshot.tool,
                    operation: "deleted",
                    path: sourcePath,
                    previousPath: null,
                    linesAdded: lineStats.linesAdded,
                    linesRemoved: lineStats.linesRemoved,
                    lineStatus: lineStats.lineStatus,
                    timestamp,
                    transitionDigest: `move_out:${beforeSource.sha256 ?? beforeSource.kind}`
                })
            ];
        }
        if (!sourcePath && destinationPath) {
            const lineStats =
                afterDestination.kind === "file"
                    ? computeFileLineStats(
                          { ...afterDestination, exists: false, kind: "missing", lines: null, sha256: null },
                          afterDestination,
                          hasConcurrentOverlap
                      )
                    : { linesAdded: null, linesRemoved: null, lineStatus: "unavailable" as const };
            return [
                buildFileMutationRecord(snapshot, context, {
                    source: "mcp_filesystem",
                    tool: snapshot.tool,
                    operation: "created",
                    path: destinationPath,
                    previousPath: null,
                    linesAdded: lineStats.linesAdded,
                    linesRemoved: lineStats.linesRemoved,
                    lineStatus: lineStats.lineStatus,
                    timestamp,
                    transitionDigest: `move_in:${afterDestination.sha256 ?? afterDestination.kind}`
                })
            ];
        }
        return [];
    }

    if (!afterDestination.exists || !afterDestination.repoRelativePath) return [];
    const hasCrossProcessRace = beforeSource.sha256 !== null && afterDestination.sha256 !== null && afterDestination.sha256 !== beforeSource.sha256;
    const lineStats = computeFileLineStats(beforeDestination, afterDestination, hasConcurrentOverlap || hasCrossProcessRace);
    return [
        buildFileMutationRecord(snapshot, context, {
            source: "mcp_filesystem",
            tool: snapshot.tool,
            operation: "copied",
            path: afterDestination.repoRelativePath,
            previousPath: beforeSource.repoRelativePath,
            linesAdded: lineStats.linesAdded,
            linesRemoved: lineStats.linesRemoved,
            lineStatus: lineStats.lineStatus,
            timestamp,
            transitionDigest: `${beforeDestination.sha256 ?? "none"}->${beforeSource.sha256 ?? afterDestination.sha256 ?? "copy"}`
        })
    ];
}

function confirmWriteOrAppendOrEditMutation(
    snapshot: FilesystemMutationSnapshot,
    beforeFile: FileSnapshot,
    afterFile: FileSnapshot,
    context: AuthenticatedAttributionContext,
    hasConcurrentOverlap: boolean,
    proof: FilesystemMutationConfirmProof | undefined,
    timestamp: string
): readonly FileMutationAttributionRecord[] {
    const repositoryPath = afterFile.repoRelativePath ?? beforeFile.repoRelativePath;
    if (!repositoryPath) return [];

    if (snapshot.tool === "edit_file") {
        return confirmEditFileMutation(snapshot, beforeFile, context, proof, repositoryPath, timestamp);
    }
    const payloadProof = snapshot.payloadProof;
    if (
        (snapshot.tool === "write_file" && payloadProof?.expectedContentSha256) ||
        (snapshot.tool === "append_file" && payloadProof?.appendByteLength !== undefined && payloadProof.appendByteLength !== null)
    ) {
        return confirmPayloadFileMutation(snapshot, payloadProof, beforeFile, afterFile, context, hasConcurrentOverlap, repositoryPath, timestamp);
    }
    return confirmObservedFileMutation(snapshot, beforeFile, afterFile, context, hasConcurrentOverlap, repositoryPath, timestamp);
}

function singleFileMutationRecord(
    snapshot: FilesystemMutationSnapshot,
    context: AuthenticatedAttributionContext,
    details: {
        readonly operation: FileMutationOperation;
        readonly path: string;
        readonly lineStats: {
            readonly linesAdded: number | null;
            readonly linesRemoved: number | null;
            readonly lineStatus: LineMeasurementStatus;
        };
        readonly timestamp: string;
        readonly transitionDigest: string;
    }
): readonly FileMutationAttributionRecord[] {
    return [
        buildFileMutationRecord(snapshot, context, {
            source: "mcp_filesystem",
            tool: snapshot.tool,
            operation: details.operation,
            path: details.path,
            previousPath: null,
            linesAdded: details.lineStats.linesAdded,
            linesRemoved: details.lineStats.linesRemoved,
            lineStatus: details.lineStats.lineStatus,
            timestamp: details.timestamp,
            transitionDigest: details.transitionDigest
        })
    ];
}

/**
The attribution of an `edit_file` mutation, measured from the diff the tool returned.
*/
function confirmEditFileMutation(
    snapshot: FilesystemMutationSnapshot,
    beforeFile: FileSnapshot,
    context: AuthenticatedAttributionContext,
    proof: FilesystemMutationConfirmProof | undefined,
    repositoryPath: string,
    timestamp: string
): readonly FileMutationAttributionRecord[] {
    const diffCounts = parseUnifiedDiffLineCounts(proof?.resultText);
    if (!diffCounts) return [];
    if (diffCounts.linesAdded === 0 && diffCounts.linesRemoved === 0) return [];
    return singleFileMutationRecord(snapshot, context, {
        operation: "modified",
        path: repositoryPath,
        lineStats: {
            linesAdded: diffCounts.linesAdded,
            linesRemoved: diffCounts.linesRemoved,
            lineStatus: "measured"
        },
        timestamp,
        transitionDigest: `diff:+${diffCounts.linesAdded}/-${diffCounts.linesRemoved}:${beforeFile.sha256 ?? "none"}`
    });
}

/**
The attribution of a `write_file` or `append_file` mutation, measured from the
written or appended payload proof and post-operation file digest.
*/
function confirmPayloadFileMutation(
    snapshot: FilesystemMutationSnapshot,
    payloadProof: FilesystemMutationPayloadProof,
    beforeFile: FileSnapshot,
    afterFile: FileSnapshot,
    context: AuthenticatedAttributionContext,
    hasConcurrentOverlap: boolean,
    repositoryPath: string,
    timestamp: string
): readonly FileMutationAttributionRecord[] {
    const isAppend = snapshot.tool === "append_file";
    const expectedSha = (isAppend ? payloadProof.expectedAppendedSha256 : payloadProof.expectedContentSha256) ?? null;
    if (isAppend ? beforeFile.exists && payloadProof.appendByteLength === 0 : beforeFile.exists && beforeFile.sha256 === expectedSha) {
        return [];
    }
    const hasCrossProcessRace = afterFile.sha256 !== null && afterFile.sha256 !== expectedSha && (!isAppend || expectedSha !== null);
    const lineStats = payloadLineStats(beforeFile, afterFile, payloadProof, hasConcurrentOverlap || hasCrossProcessRace);
    const digestTarget = isAppend ? (expectedSha ?? afterFile.sha256 ?? "append") : String(expectedSha);
    return singleFileMutationRecord(snapshot, context, {
        operation: beforeFile.exists ? "modified" : "created",
        path: repositoryPath,
        lineStats,
        timestamp,
        transitionDigest: `${beforeFile.sha256 ?? "none"}->${digestTarget}`
    });
}

/**
The attribution of a mutation with no payload of its own, measured from the two files.
*/
function confirmObservedFileMutation(
    snapshot: FilesystemMutationSnapshot,
    beforeFile: FileSnapshot,
    afterFile: FileSnapshot,
    context: AuthenticatedAttributionContext,
    hasConcurrentOverlap: boolean,
    repositoryPath: string,
    timestamp: string
): readonly FileMutationAttributionRecord[] {
    if (afterFile.kind !== "file") return [];
    if (!hasConcurrentOverlap && beforeFile.exists && beforeFile.sha256 !== null && beforeFile.sha256 === afterFile.sha256) {
        return [];
    }
    const lineStats = computeFileLineStats(beforeFile, afterFile, hasConcurrentOverlap);
    return singleFileMutationRecord(snapshot, context, {
        operation: beforeFile.exists ? "modified" : "created",
        path: repositoryPath,
        lineStats,
        timestamp,
        transitionDigest: `${beforeFile.sha256 ?? "none"}->${afterFile.sha256 ?? "none"}`
    });
}

/**
The line counts of a mutation whose payload carried its own line count, or a
measurement of the two files when the payload did not.
*/
function payloadLineStats(
    beforeFile: FileSnapshot,
    afterFile: FileSnapshot,
    payloadProof: FilesystemMutationPayloadProof,
    hasConcurrentOverlap: boolean
): { readonly linesAdded: number | null; readonly linesRemoved: number | null; readonly lineStatus: LineMeasurementStatus } {
    if (beforeFile.exists || payloadProof.expectedLines === null || payloadProof.expectedLines === undefined) {
        return computeFileLineStats(beforeFile, afterFile, hasConcurrentOverlap);
    }
    return { linesAdded: payloadProof.expectedLines.length, linesRemoved: 0, lineStatus: "measured" };
}

/**
Confirm whether a `filesystem` MCP mutation tool actually changed the target
file(s) using operation-owned evidence (returned unified diff for `edit_file`,
written/appended payload hashes for `write_file`/`append_file`, and operation
success for `move_file`/`copy_file`/`delete_file`/`create_directory`).

When concurrent in-process or cross-process overlap is detected on a target
without self-contained diff proof, line counts degrade to `unavailable` rather
than attributing another actor's lines.
*/
export function confirmFilesystemMutation(
    snapshot: FilesystemMutationSnapshot,
    context: AuthenticatedAttributionContext,
    isSucceeded: boolean,
    timestamp = new Date().toISOString(),
    proof?: FilesystemMutationConfirmProof
): readonly FileMutationAttributionRecord[] {
    if (!isSucceeded) {
        didReleaseOverlappedTargetLease(snapshot.leaseKeys, snapshot.leaseToken);
        return [];
    }
    const hasConcurrentOverlap = didReleaseOverlappedTargetLease(snapshot.leaseKeys, snapshot.leaseToken);
    const after = snapshot.targets.map((target) => snapshotSinglePath(snapshot.workspace, snapshot.repositoryRoot, target));

    if (snapshot.tool === "create_directory") {
        const beforeDirectory = snapshot.before[0];
        const afterDirectory = after[0];
        if (
            !beforeDirectory ||
            !afterDirectory ||
            beforeDirectory.exists ||
            afterDirectory.kind !== "directory" ||
            !afterDirectory.repoRelativePath
        ) {
            return [];
        }
        return [
            buildFileMutationRecord(snapshot, context, {
                source: "mcp_filesystem",
                tool: snapshot.tool,
                operation: "directory_created",
                path: afterDirectory.repoRelativePath,
                previousPath: null,
                linesAdded: 0,
                linesRemoved: 0,
                lineStatus: "measured",
                timestamp,
                transitionDigest: "dir_created"
            })
        ];
    }

    if (snapshot.tool === "delete_file") {
        const beforeFile = snapshot.before[0];
        const afterFile = after[0];
        if (!beforeFile || !afterFile || !beforeFile.exists || !beforeFile.repoRelativePath || afterFile.exists) {
            return [];
        }
        const lineStats = computeFileLineStats(beforeFile, afterFile, hasConcurrentOverlap);
        return [
            buildFileMutationRecord(snapshot, context, {
                source: "mcp_filesystem",
                tool: snapshot.tool,
                operation: "deleted",
                path: beforeFile.repoRelativePath,
                previousPath: null,
                linesAdded: lineStats.linesAdded,
                linesRemoved: lineStats.linesRemoved,
                lineStatus: lineStats.lineStatus,
                timestamp,
                transitionDigest: `${beforeFile.sha256 ?? "missing"}->deleted`
            })
        ];
    }

    if (snapshot.tool === "move_file" || snapshot.tool === "copy_file") {
        return confirmMoveOrCopyMutation(snapshot, after, context, hasConcurrentOverlap, timestamp);
    }

    const beforeFile = snapshot.before[0];
    const afterFile = after[0];
    if (!beforeFile || !afterFile) return [];
    return confirmWriteOrAppendOrEditMutation(snapshot, beforeFile, afterFile, context, hasConcurrentOverlap, proof, timestamp);
}

export interface GitCommitCommandSnapshot {
    readonly tool: string;
    readonly workspace: string;
    readonly repositoryRoot: string;
    readonly worktreeId: string;
    readonly repositoryRootDigest: string;
    readonly headBefore: string | null;
    readonly headBeforeParent: string | null;
}

export interface GitCommitProof {
    readonly stdout?: string | null | undefined;
    readonly outputTruncated?: boolean | undefined;
    readonly commitSha?: string | null | undefined;
}

/**
Extract the commit SHA printed by `git commit` in its standard header line
(`[branch <sha>]`, `[branch (root-commit) <sha>]`, `[detached HEAD <sha>]`).
*/
export function parseGitCommitStdoutSha(stdout: string | null | undefined): string | null {
    if (typeof stdout !== "string" || stdout.length === 0) return null;
    for (const line of stdout.split("\n")) {
        if (!line.startsWith("[")) continue;
        const closingBracket = line.indexOf("]");
        if (closingBracket <= 1) continue;
        const header = line.slice(1, closingBracket).trim();
        const lastSpace = header.lastIndexOf(" ");
        if (lastSpace === -1) continue;
        const candidate = header.slice(lastSpace + 1).toLowerCase();
        if (SHORT_OR_FULL_SHA_PATTERN.test(candidate)) return candidate;
    }
    return null;
}

async function resolveGitCommitObject(repositoryRoot: string, reference: string): Promise<string | null> {
    try {
        const revSpec = reference + "^{commit}";
        const result = await runCommand("git", ["-C", repositoryRoot, "rev-parse", "--verify", revSpec], {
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
    const physicalWorkspace = resolveObservationalPath(workspace);
    const repositoryRoot = await resolveRepositoryRoot(physicalWorkspace);
    const headBefore = await resolveGitCommitObject(repositoryRoot, "HEAD");
    const headBeforeParent = headBefore ? await resolveGitCommitObject(repositoryRoot, `${headBefore}^`) : null;
    return {
        tool,
        workspace: physicalWorkspace,
        repositoryRoot,
        worktreeId: shortDigest(physicalWorkspace),
        repositoryRootDigest: shortDigest(repositoryRoot),
        headBefore,
        headBeforeParent
    };
}

/**
Confirm that an authenticated `git_commit` command created a specific commit
object proven by its own command output (never merely `HEAD` movement) and
measure its exact file statuses, line counts, and commit-identity actor.
*/
export async function confirmGitCommitCommand(
    snapshot: GitCommitCommandSnapshot,
    context: AuthenticatedAttributionContext,
    isSucceeded: boolean,
    proof?: GitCommitProof,
    timestamp = new Date().toISOString()
): Promise<CommitAttributionRecord | null> {
    if (!isSucceeded) return null;
    const candidateSha = proof?.commitSha?.trim().toLowerCase() || parseGitCommitStdoutSha(proof?.stdout);
    if (!candidateSha) return null;

    const resolvedSha = await resolveGitCommitObject(snapshot.repositoryRoot, candidateSha);
    if (!resolvedSha || resolvedSha === snapshot.headBefore) return null;

    const detail = await measureGitCommitDetail(snapshot.repositoryRoot, resolvedSha);
    if (!detail) return null;

    let isAmend = false;
    if (snapshot.headBefore === null) {
        if (detail.parentSha !== null) return null;
    } else if (detail.parentSha === snapshot.headBefore) {
        isAmend = false;
    } else if (detail.parentSha === snapshot.headBeforeParent) {
        isAmend = true;
    } else {
        // Parent matches neither headBefore (normal commit) nor headBeforeParent (amend).
        return null;
    }

    const clean = sanitizeContext(context);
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

export { CHANGE_ATTRIBUTION_CAPTURED_PATHS, CHANGE_ATTRIBUTION_KNOWN_GAPS, type ChangeAttributionKnownGap } from "@simulatorlife/autodev-core";
