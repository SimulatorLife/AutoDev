/**
One exact task-authorized native Codex transcript, never the operator's broad
session-lineage scan. The caller supplies independently verified task origin
and exclusive bounds; filenames and transcript fields confer no authority.
*/
import { lstatSync, opendirSync, realpathSync } from "node:fs";
import path from "node:path";

import {
    clientSurfaceFromOriginator,
    hasModeBits,
    isCodexNativeThreadId,
    isRecord,
    MAX_NATIVE_TRANSCRIPT_ROWS,
    type NativeCodexTurnModelWindow,
    normalizeNativeTranscriptTimestamp,
    type ScopedCodexTurnDiagnostics
} from "@simulatorlife/autodev-core";

import { isPathWithin, resolveExistingPhysicalDirectory } from "../files/path-containment.ts";
import { isPrivateOwnedDirectory, readPrivateFirstLine, readPrivateTextFile, readPrivateTextWindow } from "../files/private-read.ts";
import { hasMatchingScopedCodexRolloutHeader, projectExactCodexTurnModel, summarizeScopedCodexRolloutTurn } from "./codex-native-rollout.ts";
import { rolloutRoots } from "./rollout-discovery.ts";

const MAX_SCOPED_ROLLOUT_BYTES = 8 * 1024 * 1024;
const MAX_SCOPED_HEADER_BYTES = 64 * 1024;
const MAX_NATIVE_MODEL_WINDOW_BYTES = 512 * 1024;
const MAX_SCOPED_DIRECTORIES = 4096;
const MAX_SCOPED_ENTRIES = MAX_NATIVE_TRANSCRIPT_ROWS;
const MAX_SCOPED_DEPTH = 8;

interface NativeCodexTaskSource {
    readonly nativeRoot: string;
    readonly nativeThreadId: string;
    readonly cwd: string;
    readonly rolloutPath: string | null;
    readonly startExclusive: string;
    readonly endExclusive: string;
}

function unavailable(): ScopedCodexTurnDiagnostics {
    return { coverage: "unavailable", metrics: null };
}

function isTrustedChildDirectory(directory: string): boolean {
    const stat = lstatSync(directory);
    // Codex's date directories are normally 0755 under its private 0700
    // root. They must be owned, not writable by others, and not redirects.
    return (
        stat.isDirectory() &&
        (!process.getuid || stat.uid === process.getuid()) &&
        !hasModeBits(stat.mode, 0o022, process.platform) &&
        realpathSync(directory) === directory
    );
}

interface ScopedRolloutTraversal {
    readonly pending: Array<{ directory: string; depth: number }>;
    entryCount: number;
    match: string | null;
}

function canScanScopedRolloutDirectory(directory: string, depth: number, suffix: string, traversal: ScopedRolloutTraversal): boolean {
    const directoryHandle = opendirSync(directory);
    try {
        for (let entry = directoryHandle.readSync(); entry !== null; entry = directoryHandle.readSync()) {
            // A redirect can conceal another alias; refuse rather than
            // traversing it or treating incomplete discovery as unique.
            if (++traversal.entryCount > MAX_SCOPED_ENTRIES || entry.isSymbolicLink()) return false;
            const filename = entry.name;
            const candidate = path.join(directory, filename);
            if (entry.isDirectory()) traversal.pending.push({ directory: candidate, depth: depth + 1 });
            else if (filename.startsWith("rollout-") && filename.endsWith(suffix)) {
                if (traversal.match !== null || !entry.isFile()) return false;
                traversal.match = candidate;
            }
        }
        return true;
    } finally {
        directoryHandle.closeSync();
    }
}

/**
Only names and directory metadata are inspected, with fresh bounded traversal
of the two exact native roots. Unreadable/truncated/duplicate discovery is not
a unique identity. Never open a candidate by substring or read unrelated heads.
*/
function findExactRollout(source: NativeCodexTaskSource): string | null {
    const traversal: ScopedRolloutTraversal = { pending: [], entryCount: 0, match: null };
    for (const directory of rolloutRoots(source.nativeRoot)) {
        const stat = lstatSync(directory, { throwIfNoEntry: false });
        if (!stat) continue;
        if (!isTrustedChildDirectory(directory)) return null;
        traversal.pending.push({ directory, depth: 0 });
    }
    let directoryCount = 0;
    const suffix = "-" + source.nativeThreadId + ".jsonl";
    while (traversal.pending.length > 0) {
        const { directory, depth } = traversal.pending.pop()!;
        if (
            ++directoryCount > MAX_SCOPED_DIRECTORIES ||
            depth > MAX_SCOPED_DEPTH ||
            !isTrustedChildDirectory(directory) ||
            !canScanScopedRolloutDirectory(directory, depth, suffix, traversal)
        )
            return null;
    }
    return source.rolloutPath === null || source.rolloutPath === traversal.match ? traversal.match : null;
}

/**
Complete JSONL framing only; never normalize malformed or partial rows into a
valid window. Iterate rather than allocating a second full line/record array.
*/
function* scopedRolloutRows(content: string): Generator<unknown> {
    for (let start = 0; start < content.length;) {
        const end = content.indexOf("\n", start);
        if (end === -1) {
            yield null;
            return;
        }
        try {
            yield JSON.parse(content.slice(start, end)) as unknown;
        } catch {
            yield null;
            return;
        }
        start = end + 1;
    }
}

export function readScopedCodexTurnDiagnostics(source: NativeCodexTaskSource): ScopedCodexTurnDiagnostics {
    try {
        if (
            process.platform === "win32" ||
            normalizeNativeTranscriptTimestamp(source.startExclusive) !== source.startExclusive ||
            normalizeNativeTranscriptTimestamp(source.endExclusive) !== source.endExclusive ||
            source.startExclusive >= source.endExclusive ||
            !isCodexNativeThreadId(source.nativeThreadId) ||
            resolveExistingPhysicalDirectory(source.nativeRoot, { rejectLeafSymlink: true }) !== source.nativeRoot ||
            !isPrivateOwnedDirectory(source.nativeRoot) ||
            resolveExistingPhysicalDirectory(source.cwd) !== source.cwd
        )
            return unavailable();
        const file = findExactRollout(source);
        if (!file || realpathSync(file) !== file) return unavailable();
        const before = lstatSync(file, { bigint: true });
        if (!before.isFile()) return unavailable();
        const expected = {
            threadId: source.nativeThreadId,
            sessionId: source.nativeThreadId,
            cwd: source.cwd,
            startExclusive: source.startExclusive,
            endExclusive: source.endExclusive,
            freshSession: true as const
        };
        const read = readPrivateTextFile(file, {
            maxBytes: MAX_SCOPED_ROLLOUT_BYTES,
            // Codex's native rollout files can be 0644 and its date
            // directories 0755 under the private 0700 native source root.
            // The descriptor reader independently rechecks that boundary.
            directoryPolicy: "private-ancestor",
            privateAncestor: source.nativeRoot,
            expectedIdentity: { dev: before.dev, ino: before.ino },
            firstLineAdmission: {
                maxBytes: MAX_SCOPED_HEADER_BYTES,
                accept: (line) => hasMatchingScopedCodexRolloutHeader(JSON.parse(line) as unknown, expected)
            }
        });
        if (!read.ok || !read.content.endsWith("\n") || realpathSync(file) !== file) return unavailable();
        const after = lstatSync(file, { bigint: true });
        if (
            !after.isFile() ||
            after.dev !== before.dev ||
            after.ino !== before.ino ||
            after.size !== before.size ||
            after.mtimeNs !== before.mtimeNs ||
            after.ctimeNs !== before.ctimeNs ||
            resolveExistingPhysicalDirectory(source.nativeRoot, { rejectLeafSymlink: true }) !== source.nativeRoot ||
            !isPrivateOwnedDirectory(source.nativeRoot)
        )
            return unavailable();
        return summarizeScopedCodexRolloutTurn(scopedRolloutRows(read.content), expected, true);
    } catch {
        // Never return or log paths, source contents, or parser/OS errors.
        return unavailable();
    }
}

interface NativeCodexRootSource {
    readonly nativeRoot: string;
    readonly nativeThreadId: string;
    readonly rolloutPath: string;
    /**
    The Router's verified account, not a value inferred from the client.
    */
    readonly expectedAccountId: string | null;
}

interface NativeCodexRootHeader {
    readonly clientSurface: "codex_desktop" | "codex_cli" | "codex_exec" | "codex_vscode";
    /**
    A known managed provider lane only when account and provider both match.
    */
    readonly provider: "codex" | null;
}

export interface NativeCodexRootEvidence extends NativeCodexRootHeader {
    readonly fileIdentity: { readonly dev: string; readonly ino: string };
}

function projectNativeCodexRootHeader(raw: unknown, source: NativeCodexRootSource): NativeCodexRootHeader | null {
    if (!isRecord(raw) || raw.type !== "session_meta" || !isRecord(raw.payload)) return null;
    const meta = raw.payload;
    if (
        normalizeNativeTranscriptTimestamp(raw.timestamp) === null ||
        meta.id !== source.nativeThreadId ||
        (meta.session_id !== undefined && meta.session_id !== source.nativeThreadId) ||
        meta.parent_thread_id !== undefined ||
        meta.thread_source === "subagent" ||
        meta.source === "subagent" ||
        (isRecord(meta.source) && Object.hasOwn(meta.source, "subagent"))
    )
        return null;
    const clientSurface = clientSurfaceFromOriginator(typeof meta.originator === "string" ? meta.originator : null);
    const provider =
        meta.model_provider === "openai" &&
        meta.account_scoped === true &&
        source.expectedAccountId &&
        meta.creator_account_id === source.expectedAccountId
            ? "codex"
            : null;
    switch (clientSurface) {
        case "codex_desktop":
        case "codex_cli":
        case "codex_exec":
        case "codex_vscode": {
            return { clientSurface, provider };
        }
        default: {
            return null;
        }
    }
}

function isExactNativeCodexRootPath(source: NativeCodexRootSource): boolean {
    const file = source.rolloutPath;
    return (
        process.platform !== "win32" &&
        path.isAbsolute(file) &&
        path.resolve(file) === file &&
        isCodexNativeThreadId(source.nativeThreadId) &&
        path.basename(file).startsWith("rollout-") &&
        path.basename(file).endsWith("-" + source.nativeThreadId + ".jsonl") &&
        rolloutRoots(source.nativeRoot).some((root) => root !== file && isPathWithin(root, file)) &&
        resolveExistingPhysicalDirectory(source.nativeRoot, { rejectLeafSymlink: true }) === source.nativeRoot &&
        isPrivateOwnedDirectory(source.nativeRoot) &&
        realpathSync(file) === file
    );
}

/**
Project only a verified exact turn's model evidence from one bounded cursor
window. Never return the raw rollout, body content or account fields to Runtime.
*/
export function readNativeCodexTurnModelWindow(
    source: NativeCodexRootSource,
    identity: NativeCodexRootEvidence["fileIdentity"],
    turnId: string,
    afterByte: number | null
): NativeCodexTurnModelWindow | null {
    try {
        if (!turnId || turnId.length > 512 || !source.expectedAccountId || !isExactNativeCodexRootPath(source)) return null;
        const read = readPrivateTextWindow(
            source.rolloutPath,
            {
                maxBytes: MAX_NATIVE_MODEL_WINDOW_BYTES,
                directoryPolicy: "private-ancestor",
                privateAncestor: source.nativeRoot,
                expectedIdentity: { dev: BigInt(identity.dev), ino: BigInt(identity.ino) },
                firstLineAdmission: {
                    maxBytes: MAX_SCOPED_HEADER_BYTES,
                    accept: (line) => projectNativeCodexRootHeader(JSON.parse(line) as unknown, source)?.provider === "codex"
                }
            },
            afterByte
        );
        if (!read.ok || !read.window) return null;
        const evidence =
            read.window.skippedOversizedRecord || (afterByte !== null && read.window.skippedPrefix)
                ? ({ kind: "conflict" } as const)
                : projectExactCodexTurnModel(scopedRolloutRows(read.content), turnId);
        return { nextOffset: read.window.nextOffset, evidence };
    } catch {
        return null;
    }
}

/**
Observe only the exact native root rollout named by an authenticated local hook.
Unlike scoped task diagnostics, this needs no transcript body or global scan.
Do not persist a raw account identifier, path, model inference or header content.
*/
export function readNativeCodexRootEvidence(source: NativeCodexRootSource): NativeCodexRootEvidence | null {
    try {
        const file = source.rolloutPath;
        if (!isExactNativeCodexRootPath(source)) return null;
        const before = lstatSync(file, { bigint: true });
        if (!before.isFile()) return null;
        const projection: { evidence: NativeCodexRootHeader | null } = { evidence: null };
        const read = readPrivateFirstLine(file, {
            maxBytes: MAX_SCOPED_HEADER_BYTES,
            directoryPolicy: "private-ancestor",
            privateAncestor: source.nativeRoot,
            expectedIdentity: { dev: before.dev, ino: before.ino },
            firstLineAdmission: {
                maxBytes: MAX_SCOPED_HEADER_BYTES,
                accept: (line) => {
                    projection.evidence = projectNativeCodexRootHeader(JSON.parse(line) as unknown, source);
                    return projection.evidence !== null;
                }
            }
        });
        if (!read.ok || realpathSync(file) !== file) return null;
        const after = lstatSync(file, { bigint: true });
        if (
            !after.isFile() ||
            after.dev !== before.dev ||
            after.ino !== before.ino ||
            !isPrivateOwnedDirectory(source.nativeRoot) ||
            projection.evidence === null
        )
            return null;
        return { ...projection.evidence, fileIdentity: { dev: String(after.dev), ino: String(after.ino) } };
    } catch {
        return null;
    }
}
