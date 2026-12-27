/**
Exact native Claude Desktop project transcript discovery. The Runtime supplies
the process user's standard project root only after its existing diagnostics
authorization. Never use a hook-provided or requested transcript path.
*/
import { type BigIntStats, closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";

import { type NativeTranscriptEvidence } from "@simulatorlife/autodev-core";

import { isClaudeTranscriptSessionId, summarizeClaudeNativeTranscript } from "./claude-native-transcript.ts";

const MAX_PROJECT_ENTRIES = 1024;
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const READ_BYTES = 64 * 1024;
const MAX_CACHED_TRANSCRIPTS = 16;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

interface PathStamp {
    readonly file: string;
    readonly stat: BigIntStats;
}

interface DirectoryStamp extends PathStamp {
    readonly trackListing: boolean;
}

interface TranscriptLocation {
    readonly leaf: PathStamp;
    readonly directories: readonly DirectoryStamp[];
}

const cache = new Map<string, NativeTranscriptEvidence>();

function hasSameIdentity(a: BigIntStats, b: BigIntStats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode;
}

function hasSameStamp(a: BigIntStats, b: BigIntStats): boolean {
    return hasSameIdentity(a, b) && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readStamp(file: string): PathStamp {
    return { file, stat: lstatSync(file, { bigint: true }) };
}

function isOwned(stat: BigIntStats, uid: bigint): boolean {
    return stat.uid === uid && (stat.mode & 0o022n) === 0n;
}

function ownedDirectory(
    file: string,
    uid: bigint,
    { privateRoot = false, trackListing = false }: { privateRoot?: boolean; trackListing?: boolean } = {}
): DirectoryStamp {
    const stamp = readStamp(file);
    if (!stamp.stat.isDirectory() || !isOwned(stamp.stat, uid) || (privateRoot && (stamp.stat.mode & 0o077n) !== 0n)) {
        throw new Error("Unverified native project directory");
    }
    return { ...stamp, trackListing };
}

function ownedLeaf(file: string, uid: bigint): PathStamp | null {
    let stamp: PathStamp;
    try {
        stamp = readStamp(file);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
    if (!stamp.stat.isFile() || stamp.stat.nlink !== 1n || !isOwned(stamp.stat, uid)) {
        throw new Error("Unverified native project transcript");
    }
    return stamp;
}

function areAllUnchanged(stamps: readonly DirectoryStamp[]): boolean {
    return stamps.every(({ file, stat, trackListing }) => {
        const current = readStamp(file).stat;
        return trackListing ? hasSameStamp(stat, current) : hasSameIdentity(stat, current);
    });
}

function locateTranscript(projectsRoot: string, sessionId: string, uid: bigint): TranscriptLocation | null {
    const claudeRoot = path.dirname(projectsRoot);
    // Requiring the standard direct root also prevents an internal caller from
    // accidentally turning this exact-session reader into arbitrary path IO.
    if (!path.isAbsolute(projectsRoot) || path.basename(projectsRoot) !== "projects" || path.basename(claudeRoot) !== ".claude") return null;
    const home = realpathSync(path.dirname(claudeRoot));
    const homeStamp = ownedDirectory(home, uid);
    const config = ownedDirectory(path.join(home, ".claude"), uid);
    const root = ownedDirectory(path.join(config.file, "projects"), uid, { privateRoot: true, trackListing: true });
    // The private projects root protects even vendor-created 0755/0644
    // descendants. All descendants must still be owned and non-writable by others.
    const directories = [homeStamp, config, root];
    let leaf: PathStamp | null = null;
    const listing = opendirSync(root.file);
    try {
        let count = 0;
        for (;;) {
            const entry = listing.readSync();
            if (entry === null) break;
            count += 1;
            if (count > MAX_PROJECT_ENTRIES || entry.isSymbolicLink()) return null;
            if (!entry.isDirectory()) continue;
            const project = ownedDirectory(path.join(root.file, entry.name), uid, { trackListing: true });
            directories.push(project);
            const match = ownedLeaf(path.join(project.file, `${sessionId}.jsonl`), uid);
            if (match === null) continue;
            if (leaf !== null) return null;
            leaf = match;
        }
    } finally {
        listing.closeSync();
    }
    return leaf !== null && areAllUnchanged(directories) ? { leaf, directories } : null;
}

function decodeLine(line: Buffer): unknown {
    try {
        return JSON.parse(UTF8.decode(line)) as unknown;
    } catch {
        return null;
    }
}

class BoundedLine {
    private fragments: Buffer[] = [];
    private length = 0;

    append(piece: Buffer): void {
        this.length += piece.length;
        if (this.length <= MAX_LINE_BYTES) this.fragments.push(Buffer.from(piece));
        else this.fragments = [];
    }

    finish(): unknown {
        const row = this.length > MAX_LINE_BYTES ? null : decodeLine(Buffer.concat(this.fragments, this.length));
        this.fragments = [];
        this.length = 0;
        return row;
    }

    get hasPendingBytes(): boolean {
        return this.length > 0;
    }
}

/**
Read only complete bounded JSONL records. A null sentinel marks truncated,
oversized, unreadable UTF-8 or malformed records so the normalizer cannot
claim whole-snapshot coverage. Never retain the original transcript.
*/
function* snapshotRows(fd: number, size: bigint): Generator<unknown> {
    const limit = Number(size > BigInt(MAX_SNAPSHOT_BYTES) ? BigInt(MAX_SNAPSHOT_BYTES) : size);
    const buffer = Buffer.allocUnsafe(READ_BYTES);
    let offset = 0;
    const line = new BoundedLine();
    while (offset < limit) {
        const read = readSync(fd, buffer, 0, Math.min(buffer.length, limit - offset), offset);
        if (read === 0) {
            yield null;
            return;
        }
        offset += read;
        let start = 0;
        while (start < read) {
            const newline = buffer.subarray(start, read).indexOf(10);
            const end = newline === -1 ? read : start + newline;
            line.append(buffer.subarray(start, end));
            if (newline !== -1) yield line.finish();
            start = newline === -1 ? read : end + 1;
        }
    }
    if (line.hasPendingBytes || BigInt(limit) < size) yield null;
}

function cacheKey(sessionId: string, leaf: PathStamp): string {
    const s = leaf.stat;
    return [sessionId, leaf.file, s.dev, s.ino, s.uid, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join("\0");
}

function cacheAggregate(key: string, evidence: NativeTranscriptEvidence): NativeTranscriptEvidence {
    cache.delete(key);
    cache.set(key, evidence);
    if (cache.size > MAX_CACHED_TRANSCRIPTS) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
    }
    return structuredClone(evidence);
}

function readLocation(location: TranscriptLocation, sessionId: string): NativeTranscriptEvidence | null {
    const { leaf, directories } = location;
    const fd = openSync(leaf.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const isSameFile = () =>
            hasSameStamp(leaf.stat, fstatSync(fd, { bigint: true })) &&
            hasSameStamp(leaf.stat, readStamp(leaf.file).stat) &&
            areAllUnchanged(directories);
        if (!isSameFile()) return null;
        const key = cacheKey(sessionId, leaf);
        const evidence = cache.get(key) ?? summarizeClaudeNativeTranscript(snapshotRows(fd, leaf.stat.size), sessionId);
        return isSameFile() ? cacheAggregate(key, evidence) : null;
    } finally {
        closeSync(fd);
    }
}

/**
POSIX private-root authority only. Windows lacks a verified ACL owner here.
*/
export function readClaudeNativeTranscript(projectsRoot: string, sessionId: string): NativeTranscriptEvidence {
    const unavailable = () => summarizeClaudeNativeTranscript([], sessionId);
    if (process.platform === "win32" || !isClaudeTranscriptSessionId(sessionId) || typeof process.getuid !== "function") return unavailable();
    try {
        const location = locateTranscript(projectsRoot, sessionId, BigInt(process.getuid()));
        return location === null ? unavailable() : (readLocation(location, sessionId) ?? unavailable());
    } catch {
        return unavailable();
    }
}
