import { type BigIntStats, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from "node:fs";
import path from "node:path";

import { hasModeBits } from "@simulatorlife/autodev-core";

import { readDescriptorRange } from "./bounded-log.ts";

const READ_CHUNK_BYTES = 64 * 1024;
const PRIVATE_DISALLOWED_MODE_BITS = 0o077;
/**
How often a read starts again after its file was atomically replaced.
*/
const MAX_REPLACED_READS = 8;
const CURRENT_USER_OWNER_POLICY = "current-user";

export type PrivateDirectoryPolicy = "private-owned" | "private-ancestor" | "none";

export type PrivateOwnerPolicy =
    | typeof CURRENT_USER_OWNER_POLICY
    | {
          readonly kind: "uid";
          readonly uid: number;
      };

export interface PrivateFileIdentity {
    readonly dev: number | bigint;
    readonly ino: number | bigint;
}

export type PrivateFileUnsafeReason =
    | "unsafe_parent_directory"
    | "symlink"
    | "not_regular_file"
    | "multiple_links"
    | "replaced"
    | "insecure_permissions"
    | "wrong_owner"
    | "identity_mismatch"
    | "changed_during_read"
    | "open_failed";

export type PrivateFileMalformedReason = "invalid_utf8" | "invalid_json";

export type PrivateFileReadFailure =
    | {
          readonly ok: false;
          readonly status: "missing";
          readonly file: string;
          readonly detail: string;
          readonly cause?: unknown;
      }
    | {
          readonly ok: false;
          readonly status: "unsafe";
          readonly reason: PrivateFileUnsafeReason;
          readonly file: string;
          readonly detail: string;
          readonly cause?: unknown;
      }
    | {
          readonly ok: false;
          readonly status: "too_large";
          readonly file: string;
          readonly maxBytes: number;
          readonly observedBytes: number | bigint;
          readonly detail: string;
      }
    | {
          readonly ok: false;
          readonly status: "malformed";
          readonly reason: PrivateFileMalformedReason;
          readonly file: string;
          readonly detail: string;
          readonly cause?: unknown;
      };

/**
A complete-line window of the admitted source; the cursor never jumps backward.
*/
export interface PrivateTextWindow {
    readonly startOffset: number;
    readonly nextOffset: number;
    readonly fileBytes: number;
    readonly skippedPrefix: boolean;
    readonly skippedOversizedRecord: boolean;
}

export type PrivateTextReadResult =
    | PrivateFileReadFailure
    | {
          readonly ok: true;
          readonly status: "ok";
          readonly file: string;
          readonly content: string;
          readonly bytes: number;
          readonly window?: PrivateTextWindow;
      };

export type PrivateJsonReadResult =
    | PrivateFileReadFailure
    | {
          readonly ok: true;
          readonly status: "ok";
          readonly file: string;
          readonly value: unknown;
          readonly bytes: number;
      };

export interface PrivateFileReadFilesystem {
    readonly lstatSync: typeof lstatSync;
    readonly openSync: typeof openSync;
    readonly fstatSync: typeof fstatSync;
    readonly readSync: typeof readSync;
    readonly closeSync: typeof closeSync;
}

export interface PrivateFileReadOptions {
    readonly maxBytes: number;
    readonly directoryPolicy: PrivateDirectoryPolicy;
    /**
    For a source-owned file whose producer uses group/world read bits inside
    a truly private root. Requires exact inode and first-line admission, and
    verifies all intervening directory components. Never alters default policy.
    */
    readonly privateAncestor?: string;
    readonly ownerPolicy?: PrivateOwnerPolicy;
    readonly expectedIdentity?: PrivateFileIdentity;
    readonly platform?: NodeJS.Platform;
    readonly filesystem?: PrivateFileReadFilesystem;
    /**
    Optional source-identity gate evaluated on the first complete UTF-8 line
    of the same opened descriptor before reading any subsequent bytes.
    */
    readonly firstLineAdmission?: { readonly maxBytes: number; readonly accept: (line: string) => boolean };
}

const DEFAULT_FILESYSTEM: PrivateFileReadFilesystem = {
    lstatSync,
    openSync,
    fstatSync,
    readSync,
    closeSync
};

function isMatchingOwner(uid: number | bigint, ownerPolicy: PrivateOwnerPolicy, platform: NodeJS.Platform): boolean {
    if (platform === "win32") return true;
    if (ownerPolicy === CURRENT_USER_OWNER_POLICY) {
        return !process.getuid || Number(uid) === process.getuid();
    }
    return Number(uid) === ownerPolicy.uid;
}

export interface PrivateDirectoryCheckOptions {
    readonly ownerPolicy?: PrivateOwnerPolicy;
    readonly platform?: NodeJS.Platform;
    readonly filesystem?: Pick<PrivateFileReadFilesystem, "lstatSync">;
}

/**
Verify that an already-observed `lstat` result represents a private, owned directory.
*/
export function isPrivateOwnedDirectoryStat(
    stat: Stats | BigIntStats,
    ownerPolicy: PrivateOwnerPolicy = CURRENT_USER_OWNER_POLICY,
    platform: NodeJS.Platform = process.platform
): boolean {
    return (
        stat.isDirectory() &&
        !hasModeBits(Number(stat.mode), PRIVATE_DISALLOWED_MODE_BITS, platform) &&
        isMatchingOwner(stat.uid, ownerPolicy, platform)
    );
}

/**
Verify that `directory` is an existing, non-symlink, private, owned directory.
*/
export function isPrivateOwnedDirectory(directory: string, options: PrivateDirectoryCheckOptions = {}): boolean {
    const { ownerPolicy = CURRENT_USER_OWNER_POLICY, platform = process.platform, filesystem = DEFAULT_FILESYSTEM } = options;
    try {
        return isPrivateOwnedDirectoryStat(filesystem.lstatSync(directory), ownerPolicy, platform);
    } catch {
        return false;
    }
}

function errorCode(error: unknown): string | undefined {
    return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

function checkParentDirectory(
    file: string,
    ownerPolicy: PrivateOwnerPolicy,
    platform: NodeJS.Platform,
    filesystem: PrivateFileReadFilesystem
): PrivateFileReadFailure | null {
    const parentDirectory = path.dirname(file);
    let directoryStat: Stats;
    try {
        directoryStat = filesystem.lstatSync(parentDirectory);
    } catch (error) {
        if (errorCode(error) === "ENOENT") {
            return {
                ok: false,
                status: "missing",
                file,
                detail: `Parent directory does not exist: ${parentDirectory}`,
                cause: error
            };
        }
        return {
            ok: false,
            status: "unsafe",
            reason: "unsafe_parent_directory",
            file,
            detail: `Parent directory cannot be verified as private and owned: ${parentDirectory}`,
            cause: error
        };
    }

    if (!isPrivateOwnedDirectoryStat(directoryStat, ownerPolicy, platform)) {
        return {
            ok: false,
            status: "unsafe",
            reason: "unsafe_parent_directory",
            file,
            detail: `Parent directory must be private and owned: ${parentDirectory}`
        };
    }
    return null;
}

function checkPrivateAncestorDirectory(
    file: string,
    ancestor: string,
    ownerPolicy: PrivateOwnerPolicy,
    platform: NodeJS.Platform,
    filesystem: PrivateFileReadFilesystem
): PrivateFileReadFailure | null {
    const failure: PrivateFileReadFailure = {
        ok: false,
        status: "unsafe",
        reason: "unsafe_parent_directory",
        file,
        detail: "Private ancestor directory could not be verified."
    };
    try {
        if (platform === "win32" || !path.isAbsolute(ancestor) || path.resolve(file) !== file || realpathSync(ancestor) !== ancestor) return failure;
        const relative = path.relative(ancestor, file);
        if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return failure;
        if (!isPrivateOwnedDirectoryStat(filesystem.lstatSync(ancestor), ownerPolicy, platform)) return failure;
        let directory = ancestor;
        const parentComponents = relative.split(path.sep).slice(0, -1);
        for (const component of parentComponents) {
            directory = path.join(directory, component);
            const stat = filesystem.lstatSync(directory);
            if (!stat.isDirectory() || hasModeBits(stat.mode, 0o022, platform) || !isMatchingOwner(stat.uid, ownerPolicy, platform)) return failure;
        }
        return null;
    } catch {
        return failure;
    }
}

function openPrivateDescriptor(
    file: string,
    filesystem: PrivateFileReadFilesystem
): PrivateFileReadFailure | { readonly ok: true; readonly descriptor: number } {
    const noFollowFlag = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    const nonBlockFlag = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;

    if (noFollowFlag === 0) {
        try {
            const leafStat = filesystem.lstatSync(file);
            if (leafStat.isSymbolicLink()) {
                return {
                    ok: false,
                    status: "unsafe",
                    reason: "symlink",
                    file,
                    detail: `Private file must not be a symlink: ${file}`
                };
            }
        } catch (error) {
            if (errorCode(error) === "ENOENT") {
                return {
                    ok: false,
                    status: "missing",
                    file,
                    detail: `Private file does not exist: ${file}`,
                    cause: error
                };
            }
            return {
                ok: false,
                status: "unsafe",
                reason: "open_failed",
                file,
                detail: `Private file cannot be inspected safely: ${file}`,
                cause: error
            };
        }
    }

    try {
        const descriptor = filesystem.openSync(file, constants.O_RDONLY | noFollowFlag | nonBlockFlag);
        return { ok: true, descriptor };
    } catch (error) {
        const code = errorCode(error);
        if (code === "ENOENT") {
            return {
                ok: false,
                status: "missing",
                file,
                detail: `Private file does not exist: ${file}`,
                cause: error
            };
        }
        if (code === "ELOOP") {
            return {
                ok: false,
                status: "unsafe",
                reason: "symlink",
                file,
                detail: `Private file must not be a symlink: ${file}`,
                cause: error
            };
        }
        if (code === "EISDIR" || code === "ENXIO") {
            return {
                ok: false,
                status: "unsafe",
                reason: "not_regular_file",
                file,
                detail: `Private file must be a regular file: ${file}`,
                cause: error
            };
        }
        return {
            ok: false,
            status: "unsafe",
            reason: "open_failed",
            file,
            detail: `Private file could not be opened safely: ${file}`,
            cause: error
        };
    }
}

/**
The opened file no longer has a name: its owner replaced or removed it.
*/
function replacedFile(file: string): PrivateFileReadFailure {
    return { ok: false, status: "unsafe", reason: "replaced", file, detail: `Private file was replaced during read: ${file}` };
}

function validateOpenedFileStat(
    file: string,
    stat: BigIntStats,
    maxBytes: number | null,
    ownerPolicy: PrivateOwnerPolicy,
    platform: NodeJS.Platform,
    expectedIdentity: PrivateFileIdentity | undefined,
    disallowedModeBits: number
): PrivateFileReadFailure | null {
    if (!stat.isFile()) {
        return {
            ok: false,
            status: "unsafe",
            reason: "not_regular_file",
            file,
            detail: `Private file must be a regular file: ${file}`
        };
    }
    if (stat.nlink === 0n) return replacedFile(file);
    if (stat.nlink !== 1n) {
        return {
            ok: false,
            status: "unsafe",
            reason: "multiple_links",
            file,
            detail: `Private file must have a single link: ${file}`
        };
    }
    if (hasModeBits(Number(stat.mode), disallowedModeBits, platform)) {
        return {
            ok: false,
            status: "unsafe",
            reason: "insecure_permissions",
            file,
            detail: `Private file must not grant group or world permissions: ${file}`
        };
    }
    if (!isMatchingOwner(stat.uid, ownerPolicy, platform)) {
        return {
            ok: false,
            status: "unsafe",
            reason: "wrong_owner",
            file,
            detail: `Private file is not owned by the expected user: ${file}`
        };
    }
    if (expectedIdentity && (stat.dev !== BigInt(expectedIdentity.dev) || stat.ino !== BigInt(expectedIdentity.ino))) {
        return {
            ok: false,
            status: "unsafe",
            reason: "identity_mismatch",
            file,
            detail: `Private file inode identity does not match expected receipt: ${file}`
        };
    }
    if (maxBytes !== null && stat.size > BigInt(maxBytes)) {
        return {
            ok: false,
            status: "too_large",
            file,
            maxBytes,
            observedBytes: stat.size,
            detail: `Private file exceeds ${maxBytes} bytes: ${file}`
        };
    }
    return null;
}

function readBoundedDescriptor(
    descriptor: number,
    expectedSize: number,
    filesystem: PrivateFileReadFilesystem
): { readonly buffer: Buffer; readonly totalBytes: number } {
    // Read at most expectedSize + 1 bytes (which is <= maxBytes + 1) in bounded
    // chunks so a concurrently growing file cannot force unbounded allocation
    // or reads beyond the caller's byte budget.
    const readBudget = expectedSize + 1;
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    while (totalBytes < readBudget) {
        const remaining = readBudget - totalBytes;
        const chunkSize = Math.min(READ_CHUNK_BYTES, remaining);
        const chunk = Buffer.allocUnsafe(chunkSize);
        const count = filesystem.readSync(descriptor, chunk, 0, chunkSize, null);
        if (count === 0) break;
        chunks.push(count === chunkSize ? chunk : chunk.subarray(0, count));
        totalBytes += count;
    }

    const [firstChunk] = chunks;
    const buffer = chunks.length === 0 ? Buffer.alloc(0) : firstChunk && chunks.length === 1 ? firstChunk : Buffer.concat(chunks, totalBytes);
    return { buffer, totalBytes };
}

/**
Read exactly through the first newline (not a read-ahead chunk), because a
foreign file's later content must not be observed before admitting its header.
The bounded byte-at-a-time path is only used for explicit identity gates.
*/
function admitFirstLine(
    descriptor: number,
    expectedSize: number,
    admission: NonNullable<PrivateFileReadOptions["firstLineAdmission"]>,
    filesystem: PrivateFileReadFilesystem
): Buffer | null {
    const budget = Math.min(admission.maxBytes, expectedSize);
    const prefix = Buffer.allocUnsafe(budget);
    for (let offset = 0; offset < budget; offset++) {
        if (filesystem.readSync(descriptor, prefix, offset, 1, null) !== 1) return null;
        if (prefix[offset] === 10) {
            const line = prefix.subarray(0, offset + 1);
            const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(line);
            return admission.accept(text) ? line : null;
        }
    }
    return null;
}

function hasUnchangedFileSnapshot(before: BigIntStats, observed: BigIntStats): boolean {
    return observed.size === before.size && observed.mtimeNs === before.mtimeNs && observed.ctimeNs === before.ctimeNs;
}

/**
A descriptor can retain a single link after its enclosing directory is moved.
Verify that the requested name still points to this snapshot, not merely that
the old inode remains readable. Repeat the directory policy at every boundary.
*/
function verifyNamedSnapshot(
    file: string,
    expected: BigIntStats,
    maxBytes: number | null,
    filesystem: PrivateFileReadFilesystem,
    verifyDirectory: () => PrivateFileReadFailure | null
): PrivateFileReadFailure | null {
    const directoryFailure = verifyDirectory();
    if (directoryFailure) return directoryFailure;
    try {
        const named = filesystem.lstatSync(file, { bigint: true });
        if (!named.isFile() || named.dev !== expected.dev || named.ino !== expected.ino) return replacedFile(file);
        if (maxBytes !== null && named.size > BigInt(maxBytes)) {
            return {
                ok: false,
                status: "too_large",
                file,
                maxBytes,
                observedBytes: named.size,
                detail: `Private file exceeds ${maxBytes} bytes: ${file}`
            };
        }
        if (
            !hasUnchangedFileSnapshot(expected, named) ||
            named.mode !== expected.mode ||
            named.uid !== expected.uid ||
            named.nlink !== expected.nlink
        ) {
            return { ok: false, status: "unsafe", reason: "changed_during_read", file, detail: "Private named file changed during read." };
        }
        return null;
    } catch (error) {
        if (errorCode(error) === "ENOENT") return replacedFile(file);
        return { ok: false, status: "unsafe", reason: "open_failed", file, detail: "Private named file could not be verified.", cause: error };
    }
}

function assertPrivateReadBudget(maxBytes: number, firstLineAdmission: PrivateFileReadOptions["firstLineAdmission"]): void {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes >= Number.MAX_SAFE_INTEGER) {
        throw new RangeError(`maxBytes must be a non-negative safe integer below MAX_SAFE_INTEGER: ${String(maxBytes)}`);
    }

    if (
        firstLineAdmission &&
        (!Number.isSafeInteger(firstLineAdmission.maxBytes) || firstLineAdmission.maxBytes < 1 || firstLineAdmission.maxBytes > maxBytes)
    ) {
        throw new RangeError("First-line admission requires a positive bounded byte budget.");
    }
}

/**
Read UTF-8 text from a private, single-link, owned regular file without
following a leaf symlink or blocking on a FIFO, enforcing `maxBytes` during
the actual descriptor read and verifying the inode did not change mid-read.
A file its owner atomically replaced meanwhile is opened and checked again.
*/
export function readPrivateTextFile(file: string, options: PrivateFileReadOptions): PrivateTextReadResult {
    return readPrivateText(file, options, { kind: "whole" });
}

/**
Read only one admitted, bounded, complete first line. The file may be much
larger than the header budget; no byte after the newline is read. Ownership,
identity, private ancestor policy and snapshot consistency checks still apply.
*/
export function readPrivateFirstLine(
    file: string,
    options: PrivateFileReadOptions & { readonly firstLineAdmission: NonNullable<PrivateFileReadOptions["firstLineAdmission"]> }
): PrivateTextReadResult {
    return readPrivateText(file, options, { kind: "header" });
}

type PrivateReadMode = { readonly kind: "whole" | "header" } | { readonly kind: "window"; readonly afterByte: number | null };

/**
Read a bounded complete-line window only after verifying the same descriptor's
header and source identity. A null cursor begins at the bounded tail; a known
cursor progresses forward without silently jumping over unread complete rows.
The byte budget includes header admission and the preceding-byte alignment probe.
*/
export function readPrivateTextWindow(
    file: string,
    options: PrivateFileReadOptions & { readonly firstLineAdmission: NonNullable<PrivateFileReadOptions["firstLineAdmission"]> },
    afterByte: number | null
): PrivateTextReadResult {
    if (afterByte !== null && (!Number.isSafeInteger(afterByte) || afterByte < 0)) throw new RangeError("Invalid private window cursor.");
    if (options.firstLineAdmission.maxBytes >= options.maxBytes - 1) throw new RangeError("Private window requires room beyond header admission.");
    return readPrivateText(file, options, { kind: "window", afterByte });
}

type DescriptorRead =
    PrivateFileReadFailure | { readonly ok: true; readonly buffer: Buffer; readonly totalBytes: number; readonly window?: PrivateTextWindow };

function readAdmittedWindow(
    file: string,
    descriptor: number,
    before: BigIntStats,
    prefix: Buffer,
    maxBytes: number,
    afterByte: number | null,
    filesystem: PrivateFileReadFilesystem
): DescriptorRead {
    const size = Number(before.size);
    // Never reset a cursor after truncation or unsafely large file coordinates.
    if (!Number.isSafeInteger(size) || (afterByte !== null && afterByte > size)) {
        return { ok: false, status: "unsafe", reason: "changed_during_read", file, detail: "Private window source no longer contains its cursor." };
    }
    const budget = maxBytes - prefix.length - 1;
    const start = Math.max(prefix.length, afterByte === null ? size - budget : afterByte);
    const previous = readDescriptorRange(descriptor, start - 1, 1, filesystem);
    const range = readDescriptorRange(descriptor, start, Math.min(budget, size - start), filesystem);
    if (previous.bytesRead !== 1 || range.bytesRead !== Math.min(budget, size - start)) {
        return { ok: false, status: "unsafe", reason: "changed_during_read", file, detail: "Private window source changed while reading." };
    }
    const hasSkippedPrefix = previous.slice[0] !== 10;
    const firstNewline = range.slice.indexOf(10);
    const begin = hasSkippedPrefix ? (firstNewline === -1 ? range.bytesRead : firstNewline + 1) : 0;
    const end = Math.max(begin, range.slice.lastIndexOf(10) + 1);
    // A record larger than the entire window cannot be held forever; discard
    // it explicitly, and the next cursor will align through its remainder.
    const hasSkippedOversizedRecord = begin === 0 && end === 0 && range.bytesRead === budget;
    const nextOffset = start + (hasSkippedOversizedRecord ? range.bytesRead : end);
    return {
        ok: true,
        buffer: range.slice.subarray(begin, end),
        totalBytes: prefix.length + previous.bytesRead + range.bytesRead,
        window: {
            startOffset: start,
            nextOffset,
            fileBytes: size,
            skippedPrefix: hasSkippedPrefix,
            skippedOversizedRecord: hasSkippedOversizedRecord
        }
    };
}

function readAdmittedDescriptor(
    file: string,
    descriptor: number,
    before: BigIntStats,
    filesystem: PrivateFileReadFilesystem,
    firstLineAdmission: PrivateFileReadOptions["firstLineAdmission"],
    mode: PrivateReadMode,
    maxBytes: number,
    verifySource: (stat: BigIntStats) => PrivateFileReadFailure | null
): DescriptorRead {
    if (!firstLineAdmission && mode.kind !== "whole") {
        return { ok: false, status: "unsafe", reason: "identity_mismatch", file, detail: "First-line admission is required." };
    }
    const initialSourceFailure = verifySource(before);
    if (initialSourceFailure) return initialSourceFailure;
    const expectedSize = Number(before.size);
    const prefix = firstLineAdmission ? admitFirstLine(descriptor, expectedSize, firstLineAdmission, filesystem) : null;
    if (firstLineAdmission) {
        const admittedStat = filesystem.fstatSync(descriptor, { bigint: true });
        if (!prefix || !hasUnchangedFileSnapshot(before, admittedStat)) {
            return { ok: false, status: "unsafe", reason: "identity_mismatch", file, detail: "Private file header admission failed." };
        }
        const sourceFailure = verifySource(admittedStat);
        if (sourceFailure) return sourceFailure;
    }
    if (mode.kind === "header") return { ok: true, buffer: prefix!, totalBytes: prefix!.length };
    if (mode.kind === "window") return readAdmittedWindow(file, descriptor, before, prefix!, maxBytes, mode.afterByte, filesystem);
    const tail = readBoundedDescriptor(descriptor, expectedSize - (prefix?.length ?? 0), filesystem);
    const totalBytes = (prefix?.length ?? 0) + tail.totalBytes;
    const buffer = prefix ? Buffer.concat([prefix, tail.buffer], totalBytes) : tail.buffer;
    return { ok: true, buffer, totalBytes };
}

function readPrivateText(file: string, options: PrivateFileReadOptions, mode: PrivateReadMode): PrivateTextReadResult {
    let result = readPrivateTextOnce(file, options, mode);
    for (let read = 1; read < MAX_REPLACED_READS && result.status === "unsafe" && result.reason === "replaced"; read += 1) {
        result = readPrivateTextOnce(file, options, mode);
    }
    return result;
}

function readPrivateTextOnce(file: string, options: PrivateFileReadOptions, mode: PrivateReadMode): PrivateTextReadResult {
    const {
        maxBytes,
        directoryPolicy,
        privateAncestor,
        ownerPolicy = CURRENT_USER_OWNER_POLICY,
        expectedIdentity,
        firstLineAdmission,
        platform = process.platform,
        filesystem = DEFAULT_FILESYSTEM
    } = options;
    assertPrivateReadBudget(maxBytes, firstLineAdmission);
    const isWholeFile = mode.kind === "whole";

    const hasPrivateAncestorPolicy = directoryPolicy === "private-ancestor";
    if (hasPrivateAncestorPolicy && (!privateAncestor || !expectedIdentity || !firstLineAdmission)) {
        return {
            ok: false,
            status: "unsafe",
            reason: "unsafe_parent_directory",
            file,
            detail: "Private ancestor access requires exact source identity and header admission."
        };
    }
    const verifyDirectory = () =>
        hasPrivateAncestorPolicy
            ? checkPrivateAncestorDirectory(file, privateAncestor!, ownerPolicy, platform, filesystem)
            : directoryPolicy === "private-owned"
              ? checkParentDirectory(file, ownerPolicy, platform, filesystem)
              : null;
    const directoryFailure = verifyDirectory();
    if (directoryFailure) return directoryFailure;
    // Read-only group/world bits cannot be reached beneath a verified 0700
    // root. No other caller gains this exception, and writes/execute remain
    // forbidden for group/world even inside that root.
    const disallowedModeBits = hasPrivateAncestorPolicy ? 0o033 : PRIVATE_DISALLOWED_MODE_BITS;

    const opened = openPrivateDescriptor(file, filesystem);
    if (!opened.ok) return opened;

    try {
        const before = filesystem.fstatSync(opened.descriptor, { bigint: true });
        const beforeFailure = validateOpenedFileStat(
            file,
            before,
            isWholeFile ? maxBytes : null,
            ownerPolicy,
            platform,
            expectedIdentity,
            disallowedModeBits
        );
        if (beforeFailure) return beforeFailure;

        const verifySource = (stat: BigIntStats) => verifyNamedSnapshot(file, stat, isWholeFile ? maxBytes : null, filesystem, verifyDirectory);
        const read = readAdmittedDescriptor(file, opened.descriptor, before, filesystem, firstLineAdmission, mode, maxBytes, verifySource);
        if (!read.ok) return read;
        const { buffer, totalBytes } = read;
        const after = filesystem.fstatSync(opened.descriptor, { bigint: true });

        if (totalBytes > maxBytes || (isWholeFile && after.size > BigInt(maxBytes))) {
            return {
                ok: false,
                status: "too_large",
                file,
                maxBytes,
                observedBytes: after.size > BigInt(totalBytes) ? after.size : totalBytes,
                detail: `Private file grew beyond ${maxBytes} bytes during read: ${file}`
            };
        }

        if (after.nlink === 0n) return replacedFile(file);
        if (
            (isWholeFile && BigInt(totalBytes) !== before.size) ||
            !hasUnchangedFileSnapshot(before, after) ||
            !after.isFile() ||
            after.nlink !== 1n ||
            hasModeBits(Number(after.mode), disallowedModeBits, platform) ||
            !isMatchingOwner(after.uid, ownerPolicy, platform)
        ) {
            return {
                ok: false,
                status: "unsafe",
                reason: "changed_during_read",
                file,
                detail: `Private file changed during read: ${file}`
            };
        }

        const finalSourceFailure = verifySource(after);
        if (finalSourceFailure) return finalSourceFailure;

        let content: string;
        try {
            content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
        } catch (error) {
            return {
                ok: false,
                status: "malformed",
                reason: "invalid_utf8",
                file,
                detail: `Private file is not valid UTF-8: ${file}`,
                cause: error
            };
        }

        return { ok: true, status: "ok", file, content, bytes: totalBytes, ...(read.window && { window: read.window }) };
    } catch (error) {
        return {
            ok: false,
            status: "unsafe",
            reason: "open_failed",
            file,
            detail: `Private file read failed: ${file}`,
            cause: error
        };
    } finally {
        filesystem.closeSync(opened.descriptor);
    }
}

/**
Read and parse bounded JSON from a private, single-link, owned regular file.
Domain callers own schema validation and record authorization.
*/
export function readPrivateJsonFile(file: string, options: PrivateFileReadOptions): PrivateJsonReadResult {
    const textResult = readPrivateTextFile(file, options);
    if (!textResult.ok) return textResult;

    try {
        const value = JSON.parse(textResult.content) as unknown;
        return { ok: true, status: "ok", file, value, bytes: textResult.bytes };
    } catch (error) {
        return {
            ok: false,
            status: "malformed",
            reason: "invalid_json",
            file,
            detail: `Private JSON file is malformed: ${file}`,
            cause: error
        };
    }
}
