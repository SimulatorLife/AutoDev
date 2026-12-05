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
Visit every complete, non-empty line appended since `cursor`.

With no cursor, or a cursor that no longer describes the file, every line
from the first byte is visited and `wasResumed` is false. Returns null when
the file cannot be opened. Lines are split on `\n` only, as `JSON.parse`
already tolerates a trailing `\r`.
*/
export function readAppendedLines(
    file: string,
    cursor: AppendedLinesCursor | null,
    visit: (line: string) => void
): AppendedLinesRead | null {
    let fd: number;
    try {
        fd = openSync(file, "r");
    } catch {
        return null;
    }
    try {
        const stats = fstatSync(fd);
        const identity = fileIdentity(stats);
        const wasResumed = canResume(fd, stats, identity, cursor);
        const start = wasResumed ? cursor.offset : 0;
        // The size is read once: bytes a writer appends during this read are
        // left for the next one rather than read half-written.
        const end = stats.size;
        let lineEnd = start;
        let carry: Buffer | null = null;
        for (let position = start; position < end;) {
            const chunk = readExactly(fd, Math.min(CHUNK_BYTES, end - position), position);
            if (chunk.length === 0) break;
            const buffer: Buffer = carry ? Buffer.concat([carry, chunk]) : chunk;
            const bufferStart = position - (carry?.length ?? 0);
            let lineStart = 0;
            for (let newline = buffer.indexOf(NEWLINE); newline !== -1; newline = buffer.indexOf(NEWLINE, lineStart)) {
                if (newline > lineStart) visit(buffer.toString("utf8", lineStart, newline));
                lineStart = newline + 1;
            }
            lineEnd = bufferStart + lineStart;
            carry = lineStart < buffer.length ? buffer.subarray(lineStart) : null;
            position += chunk.length;
        }
        return {
            cursor: { identity, offset: lineEnd, fingerprint: fingerprintAt(fd, lineEnd) },
            wasResumed,
            tail: carry && carry.length > 0 ? carry.toString("utf8") : null
        };
    } finally {
        closeSync(fd);
    }
}
