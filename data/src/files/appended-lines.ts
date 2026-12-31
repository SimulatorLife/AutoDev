/**
Incremental reads of append-only line logs.

A Codex rollout and the router's stderr log are only ever appended to, yet a
diagnostics read used to parse every byte of every file on every request:
a live session's rollout reaches hundreds of megabytes, so the fleet scan
spent seconds re-reading lines it had already read. This module reads only
the bytes appended since a cursor, and falls back to a whole-file read when
the file is no longer the one the cursor was taken from.

A cursor names the file by identity (device, inode and birth time), not by
path, so a rename -- launchd rotating a log, the Codex app archiving a
rollout -- keeps the bytes already read. It also keeps a fingerprint of the
bytes just before its offset, so a file truncated or rewritten in place is
read again from the start instead of being trusted.
*/

import { closeSync, fstatSync, openSync, readSync, type Stats } from "node:fs";

const CHUNK_BYTES = 4 * 1024 * 1024;
const FINGERPRINT_BYTES = 64;
const NEWLINE = 10;

/**
Where a previous read of an append-only file stopped.
*/
export interface AppendedLinesCursor {
    /**
    The file's identity: device, inode and birth time.
    */
    readonly identity: string;
    /**
    The byte offset just after the last complete line read.
    */
    readonly offset: number;
    /**
    The bytes just before `offset`, compared before resuming.
    */
    readonly fingerprint: Buffer;
}

/**
The outcome of one incremental read.
*/
export interface AppendedLinesRead {
    readonly cursor: AppendedLinesCursor;
    /**
    True when the read resumed from the given cursor; false when the file was
    read from its first byte, so state built from earlier reads is stale.
    */
    readonly wasResumed: boolean;
    /**
    The unterminated last line, if the file does not end in a newline.

    A writer may be part-way through that line, so it is reported apart from
    the complete lines and is not covered by the returned cursor.
    */
    readonly tail: string | null;
    /**
    True when the visitor stopped the read; the cursor then points at the line
    it stopped on, so the next read visits that line again.
    */
    readonly wasStopped: boolean;
    /**
    How many lines were longer than the caller's limit and were not visited.
    */
    readonly oversizedLines: number;
}

/**
The identity a cursor carries: it survives a rename but not a replacement.
*/
export function fileIdentity(stats: Stats): string {
    return `${stats.dev}:${stats.ino}:${stats.birthtimeMs}`;
}

function readExactly(fd: number, length: number, position: number): Buffer {
    const buffer = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
        const read = readSync(fd, buffer, filled, length - filled, position + filled);
        if (read === 0) break;
        filled += read;
    }
    return filled === length ? buffer : buffer.subarray(0, filled);
}

function fingerprintAt(fd: number, offset: number): Buffer {
    const length = Math.min(FINGERPRINT_BYTES, offset);
    return readExactly(fd, length, offset - length);
}

function canResume(fd: number, stats: Stats, identity: string, cursor: AppendedLinesCursor | null): cursor is AppendedLinesCursor {
    if (!cursor || cursor.identity !== identity || stats.size < cursor.offset) return false;
    return fingerprintAt(fd, cursor.offset).equals(cursor.fingerprint);
}

/**
Visit every complete, non-empty line appended since `cursor` to the open file.

With no cursor, or a cursor that no longer describes the file, every line
from the first byte is visited and `wasResumed` is false. The read stops
before the line on which `didVisit` returns false. No more than one chunk and
one line of `maxLineBytes` is held at a time. Lines are split on `\n` only,
as `JSON.parse` already tolerates a trailing `\r`.
*/
export function readAppendedLinesFrom(
    fd: number,
    cursor: AppendedLinesCursor | null,
    didVisit: (line: string) => boolean,
    maxLineBytes = Infinity
): AppendedLinesRead {
    const stats = fstatSync(fd);
    const identity = fileIdentity(stats);
    const wasResumed = canResume(fd, stats, identity, cursor);
    // The size is read once: bytes a writer appends during this read are left
    // for the next one rather than read half-written.
    const end = stats.size;
    let lineEnd = wasResumed ? cursor.offset : 0;
    let position = lineEnd;
    let carry: Buffer | null = null;
    let isOversized = false;
    let oversizedLines = 0;
    const finish = (tail: Buffer | null, wasStopped: boolean): AppendedLinesRead => ({
        cursor: { identity, offset: lineEnd, fingerprint: fingerprintAt(fd, lineEnd) },
        wasResumed,
        tail: tail && tail.length > 0 ? tail.toString("utf8") : null,
        wasStopped,
        oversizedLines
    });
    while (position < end) {
        const chunk = readExactly(fd, Math.min(CHUNK_BYTES, end - position), position);
        if (chunk.length === 0) break;
        const buffer: Buffer = carry ? Buffer.concat([carry, chunk]) : chunk;
        const bufferStart = position - (carry?.length ?? 0);
        let lineStart = 0;
        for (let newline = buffer.indexOf(NEWLINE); newline !== -1; newline = buffer.indexOf(NEWLINE, lineStart)) {
            if (isOversized || newline - lineStart > maxLineBytes) oversizedLines += 1;
            else if (newline > lineStart && !didVisit(buffer.toString("utf8", lineStart, newline))) return finish(null, true);
            isOversized = false;
            lineStart = newline + 1;
            lineEnd = bufferStart + lineStart;
        }
        position += chunk.length;
        // The start of a line already past the limit is dropped, not carried.
        isOversized ||= buffer.length - lineStart > maxLineBytes;
        carry = isOversized || lineStart === buffer.length ? null : buffer.subarray(lineStart);
    }
    return finish(carry, false);
}

/**
`readAppendedLinesFrom` for a path. Returns null when it cannot be opened.
*/
export function readAppendedLines(file: string, cursor: AppendedLinesCursor | null, visit: (line: string) => void): AppendedLinesRead | null {
    let fd: number;
    try {
        fd = openSync(file, "r");
    } catch {
        return null;
    }
    try {
        return readAppendedLinesFrom(fd, cursor, (line) => {
            visit(line);
            return true;
        });
    } finally {
        closeSync(fd);
    }
}
