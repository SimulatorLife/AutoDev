/**
One exact task-authorized native Codex transcript, never the operator's broad
session-lineage scan. The caller supplies independently verified task origin
and exclusive bounds; filenames and transcript fields confer no authority.
*/
import { lstatSync, opendirSync, realpathSync } from "node:fs";
import path from "node:path";

import {
    hasModeBits,
    MAX_NATIVE_TRANSCRIPT_ROWS,
    normalizeNativeTranscriptTimestamp,
    type ScopedCodexTurnDiagnostics
} from "@simulatorlife/autodev-core";

import { resolveExistingPhysicalDirectory } from "../files/path-containment.ts";
import { isPrivateOwnedDirectory, readPrivateTextFile } from "../files/private-read.ts";
import { hasMatchingScopedCodexRolloutHeader, summarizeScopedCodexRolloutTurn } from "./codex-native-rollout.ts";
import { rolloutRoots } from "./rollout-discovery.ts";

const MAX_SCOPED_ROLLOUT_BYTES = 8 * 1024 * 1024;
const MAX_SCOPED_HEADER_BYTES = 64 * 1024;
const MAX_SCOPED_DIRECTORIES = 4096;
const MAX_SCOPED_ENTRIES = MAX_NATIVE_TRANSCRIPT_ROWS;
const MAX_SCOPED_DEPTH = 8;
const NATIVE_THREAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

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
            !NATIVE_THREAD_ID_PATTERN.test(source.nativeThreadId) ||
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
