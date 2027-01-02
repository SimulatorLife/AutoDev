import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

const NEWLINE_BYTE = 0x0a;
const CARRIAGE_RETURN_BYTE = 0x0d;
const LINE_SPLIT_PATTERN = /\r?\n/u;

export const DEFAULT_LOG_SCAN_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_LOG_SCAN_MAX_LINE_BYTES = 64 * 1024;
export const DEFAULT_LOG_SCAN_CHUNK_BYTES = 64 * 1024;
export const DEFAULT_LOG_TAIL_MAX_BYTES = 16_384;

export interface BoundedLogFilesystem {
    readonly openSync: typeof openSync;
    readonly fstatSync: typeof fstatSync;
    readonly readSync: typeof readSync;
    readonly closeSync: typeof closeSync;
}

const DEFAULT_FILESYSTEM: BoundedLogFilesystem = {
    openSync,
    fstatSync,
    readSync,
    closeSync
};

export interface BoundedLogScanOptions {
    readonly maxBytes?: number;
    readonly maxLines?: number;
    readonly maxLineBytes?: number;
    readonly chunkBytes?: number;
    readonly filesystem?: BoundedLogFilesystem;
}

export interface BoundedLogScanResult {
    readonly status: "ok" | "missing" | "unreadable";
    readonly fileBytes: number;
    readonly startOffset: number;
    readonly endOffset: number;
    readonly scannedBytes: number;
    readonly truncatedByBytes: boolean;
    readonly truncatedByLines: boolean;
    readonly oversizedLines: number;
    readonly changedDuringRead: boolean;
}

export type BoundedLogTailPartialReason =
    "byte_budget" | "line_budget" | "partial_first_line_omitted" | "file_changed_during_read" | "after_byte_reset";

export interface BoundedLogTailCoverage {
    readonly status: "complete" | "partial" | "missing" | "unreadable";
    readonly fileBytes: number;
    readonly startOffset: number;
    readonly endOffset: number;
    readonly scannedBytes: number;
    readonly droppedLines: number;
    readonly reasons: readonly BoundedLogTailPartialReason[];
}

export interface BoundedLogTailResult {
    readonly lines: readonly string[];
    readonly coverage: BoundedLogTailCoverage;
}

export interface BoundedLogTailOptions {
    readonly maxLines: number;
    readonly maxBytes?: number;
    readonly afterByte?: number | undefined;
    readonly filesystem?: BoundedLogFilesystem;
}

export interface ExtractLogTailOptions {
    readonly maxLines: number;
    readonly startedMidLine?: boolean;
}

export interface ExtractedLogTail {
    readonly lines: readonly string[];
    readonly droppedLines: number;
    readonly omittedPartialFirstLine: boolean;
}

interface LineScanState {
    readonly maxLineBytes: number;
    readonly maxLines: number | undefined;
    readonly onLine: (line: string) => void;
    isSkippingPartialFirstLine: boolean;
    isDiscardingOversizedLine: boolean;
    pendingChunks: Buffer[];
    pendingBytes: number;
    emittedLines: number;
    oversizedLines: number;
    isTruncatedByLines: boolean;
}

function assertPositiveSafeInteger(value: number, name: string): void {
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(`${name} must be a positive safe integer: ${String(value)}`);
    }
}

function assertNonNegativeSafeInteger(value: number, name: string): void {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(`${name} must be a non-negative safe integer: ${String(value)}`);
    }
}

function errorCode(error: unknown): string | undefined {
    return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

function stripTrailingCarriageReturn(buffer: Buffer): Buffer {
    return buffer.length > 0 && buffer.at(-1) === CARRIAGE_RETURN_BYTE ? buffer.subarray(0, -1) : buffer;
}

function hasFileChanged(before: ReturnType<typeof fstatSync>, after: ReturnType<typeof fstatSync>): boolean {
    const beforeBig = before as { size: bigint; dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint };
    const afterBig = after as { size: bigint; dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint };
    return (
        afterBig.size !== beforeBig.size ||
        afterBig.dev !== beforeBig.dev ||
        afterBig.ino !== beforeBig.ino ||
        afterBig.mtimeNs !== beforeBig.mtimeNs ||
        afterBig.ctimeNs !== beforeBig.ctimeNs
    );
}

function emptyScanResult(status: "missing" | "unreadable"): BoundedLogScanResult {
    return {
        status,
        fileBytes: 0,
        startOffset: 0,
        endOffset: 0,
        scannedBytes: 0,
        truncatedByBytes: false,
        truncatedByLines: false,
        oversizedLines: 0,
        changedDuringRead: false
    };
}

function emptyTailResult(status: "missing" | "unreadable"): BoundedLogTailResult {
    return {
        lines: [],
        coverage: {
            status,
            fileBytes: 0,
            startOffset: 0,
            endOffset: 0,
            scannedBytes: 0,
            droppedLines: 0,
            reasons: []
        }
    };
}

function emitCompletedLine(view: Buffer, cursor: number, segmentEnd: number, state: LineScanState): void {
    if (state.maxLines !== undefined && state.emittedLines >= state.maxLines) {
        state.isTruncatedByLines = true;
        return;
    }
    let line: string;
    if (state.pendingBytes === 0) {
        const effectiveEnd = segmentEnd > cursor && view[segmentEnd - 1] === CARRIAGE_RETURN_BYTE ? segmentEnd - 1 : segmentEnd;
        line = view.toString("utf8", cursor, effectiveEnd);
    } else {
        const segmentLength = segmentEnd - cursor;
        if (segmentLength > 0) state.pendingChunks.push(Buffer.from(view.subarray(cursor, segmentEnd)));
        const combined = stripTrailingCarriageReturn(Buffer.concat(state.pendingChunks, state.pendingBytes + segmentLength));
        state.pendingChunks = [];
        state.pendingBytes = 0;
        line = combined.toString("utf8");
    }
    state.emittedLines += 1;
    state.onLine(line);
}

function consumeSkippedLine(state: LineScanState, newlineIndex: number): number | null {
    if (newlineIndex === -1) return null;
    state.isSkippingPartialFirstLine = false;
    state.isDiscardingOversizedLine = false;
    return newlineIndex + 1;
}

function consumeLineSegment(view: Buffer, cursor: number, newlineIndex: number, state: LineScanState): number | null {
    const hasNewline = newlineIndex !== -1;
    const segmentEnd = hasNewline ? newlineIndex : view.length;
    const segmentLength = segmentEnd - cursor;

    if (state.pendingBytes + segmentLength > state.maxLineBytes) {
        state.pendingChunks = [];
        state.pendingBytes = 0;
        state.oversizedLines += 1;
        if (!hasNewline) {
            state.isDiscardingOversizedLine = true;
            return null;
        }
        return newlineIndex + 1;
    }

    if (!hasNewline) {
        if (segmentLength > 0) {
            state.pendingChunks.push(Buffer.from(view.subarray(cursor, segmentEnd)));
            state.pendingBytes += segmentLength;
        }
        return null;
    }

    emitCompletedLine(view, cursor, segmentEnd, state);
    return newlineIndex + 1;
}

function processChunkBytes(view: Buffer, state: LineScanState): void {
    let cursor: number | null = 0;
    const total = view.length;

    while (cursor !== null && cursor < total && !state.isTruncatedByLines) {
        const newlineIndex: number = view.indexOf(NEWLINE_BYTE, cursor);
        cursor =
            state.isSkippingPartialFirstLine || state.isDiscardingOversizedLine
                ? consumeSkippedLine(state, newlineIndex)
                : consumeLineSegment(view, cursor, newlineIndex, state);
    }
}

function flushUnterminatedLine(state: LineScanState): void {
    if (state.isTruncatedByLines || state.isSkippingPartialFirstLine || state.isDiscardingOversizedLine || state.pendingBytes === 0) return;
    if (state.maxLines !== undefined && state.emittedLines >= state.maxLines) {
        state.isTruncatedByLines = true;
        return;
    }
    const combined = stripTrailingCarriageReturn(Buffer.concat(state.pendingChunks, state.pendingBytes));
    state.emittedLines += 1;
    state.onLine(combined.toString("utf8"));
}

/**
Stream lines from a log file descriptor using a fixed reusable read buffer and
strict per-line and total-byte caps. When the file exceeds `maxBytes`, scans
only the trailing `maxBytes` window and skips the cut first partial line so
callers never observe half-decoded UTF-8 or truncated records. Detects observed
size or inode metadata changes during the read and reports `changedDuringRead`.
*/
export function scanBoundedLogLines(filePath: string, onLine: (line: string) => void, options: BoundedLogScanOptions = {}): BoundedLogScanResult {
    const maxBytes = options.maxBytes ?? DEFAULT_LOG_SCAN_MAX_BYTES;
    const maxLineBytes = options.maxLineBytes ?? DEFAULT_LOG_SCAN_MAX_LINE_BYTES;
    const chunkBytes = options.chunkBytes ?? DEFAULT_LOG_SCAN_CHUNK_BYTES;
    const maxLines = options.maxLines;
    const filesystem = options.filesystem ?? DEFAULT_FILESYSTEM;

    assertNonNegativeSafeInteger(maxBytes, "maxBytes");
    assertPositiveSafeInteger(maxLineBytes, "maxLineBytes");
    assertPositiveSafeInteger(chunkBytes, "chunkBytes");
    if (maxLines !== undefined) assertNonNegativeSafeInteger(maxLines, "maxLines");

    const nonBlockFlag = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
    let descriptor: number;
    try {
        descriptor = filesystem.openSync(filePath, constants.O_RDONLY | nonBlockFlag);
    } catch (error) {
        return emptyScanResult(errorCode(error) === "ENOENT" ? "missing" : "unreadable");
    }

    try {
        const before = filesystem.fstatSync(descriptor, { bigint: true });
        if (!before.isFile()) return emptyScanResult("unreadable");

        const fileBytes = Number(before.size);
        if (fileBytes === 0) {
            return {
                status: "ok",
                fileBytes: 0,
                startOffset: 0,
                endOffset: 0,
                scannedBytes: 0,
                truncatedByBytes: false,
                truncatedByLines: false,
                oversizedLines: 0,
                changedDuringRead: false
            };
        }

        if (maxBytes === 0) {
            return {
                status: "ok",
                fileBytes,
                startOffset: fileBytes,
                endOffset: fileBytes,
                scannedBytes: 0,
                truncatedByBytes: true,
                truncatedByLines: false,
                oversizedLines: 0,
                changedDuringRead: false
            };
        }

        const isTruncatedByBytes = fileBytes > maxBytes;
        const startOffset = isTruncatedByBytes ? fileBytes - maxBytes : 0;
        const chunk = Buffer.allocUnsafe(Math.min(chunkBytes, fileBytes - startOffset));
        const state: LineScanState = {
            maxLineBytes,
            maxLines,
            onLine,
            isSkippingPartialFirstLine: startOffset > 0,
            isDiscardingOversizedLine: false,
            pendingChunks: [],
            pendingBytes: 0,
            emittedLines: 0,
            oversizedLines: 0,
            isTruncatedByLines: false
        };

        let position = startOffset;
        let hasChangedDuringRead = false;

        while (!state.isTruncatedByLines && position < fileBytes) {
            const toRead = Math.min(chunk.length, fileBytes - position);
            const bytesRead = filesystem.readSync(descriptor, chunk, 0, toRead, position);
            if (bytesRead === 0) {
                hasChangedDuringRead = true;
                break;
            }
            position += bytesRead;
            processChunkBytes(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead), state);
        }

        flushUnterminatedLine(state);

        const after = filesystem.fstatSync(descriptor, { bigint: true });
        if (hasFileChanged(before, after)) hasChangedDuringRead = true;

        return {
            status: "ok",
            fileBytes,
            startOffset,
            endOffset: position,
            scannedBytes: position - startOffset,
            truncatedByBytes: isTruncatedByBytes,
            truncatedByLines: state.isTruncatedByLines,
            oversizedLines: state.oversizedLines,
            changedDuringRead: hasChangedDuringRead
        };
    } catch {
        return emptyScanResult("unreadable");
    } finally {
        filesystem.closeSync(descriptor);
    }
}

/**
Extract up to `maxLines` non-blank trailing lines from a byte slice. When
`startedMidLine` is true, omits the partial first record up to and including
its terminating newline so callers never receive a garbled mid-record or
broken UTF-8 prefix.
*/
export function extractBoundedLogTail(slice: Buffer, options: ExtractLogTailOptions): ExtractedLogTail {
    const { maxLines, startedMidLine = false } = options;
    assertNonNegativeSafeInteger(maxLines, "maxLines");
    if (maxLines === 0 || slice.length === 0) {
        return { lines: [], droppedLines: 0, omittedPartialFirstLine: false };
    }

    let effective = slice;
    let isOmittedPartialFirstLine = false;
    if (startedMidLine) {
        const firstNewline = effective.indexOf(NEWLINE_BYTE);
        isOmittedPartialFirstLine = true;
        effective = firstNewline === -1 ? Buffer.alloc(0) : effective.subarray(firstNewline + 1);
    }

    if (effective.length === 0) {
        return { lines: [], droppedLines: 0, omittedPartialFirstLine: isOmittedPartialFirstLine };
    }

    const nonBlank = effective
        .toString("utf8")
        .split(LINE_SPLIT_PATTERN)
        .filter((line) => line.trim().length > 0);
    const droppedLines = Math.max(0, nonBlank.length - maxLines);
    return {
        lines: droppedLines > 0 ? nonBlank.slice(-maxLines) : nonBlank,
        droppedLines,
        omittedPartialFirstLine: isOmittedPartialFirstLine
    };
}

/**
Check whether `offset > 0` starts immediately after a newline byte.
*/
function isOffsetMidLine(descriptor: number, offset: number, filesystem: BoundedLogFilesystem): boolean {
    if (offset <= 0) return false;
    const probe = Buffer.allocUnsafe(1);
    const read = filesystem.readSync(descriptor, probe, 0, 1, offset - 1);
    return read !== 1 || probe[0] !== NEWLINE_BYTE;
}

export function readDescriptorRange(
    descriptor: number,
    startOffset: number,
    length: number,
    filesystem: BoundedLogFilesystem
): { readonly slice: Buffer; readonly bytesRead: number } {
    const buffer = Buffer.allocUnsafe(length);
    let bytesRead = 0;
    while (bytesRead < length) {
        const count = filesystem.readSync(descriptor, buffer, bytesRead, length - bytesRead, startOffset + bytesRead);
        if (count === 0) break;
        bytesRead += count;
    }
    return { slice: buffer.subarray(0, bytesRead), bytesRead };
}

function readTailFromDescriptor(
    descriptor: number,
    maxLines: number,
    maxBytes: number,
    afterByte: number | undefined,
    filesystem: BoundedLogFilesystem
): BoundedLogTailResult {
    const before = filesystem.fstatSync(descriptor, { bigint: true });
    if (!before.isFile()) return emptyTailResult("unreadable");

    const size = Number(before.size);
    const isAfterByteReset = afterByte !== undefined && (afterByte < 0 || afterByte > size);
    const minOffset = afterByte !== undefined && afterByte >= 0 && afterByte <= size ? afterByte : 0;
    const isByteLimited = size - minOffset > maxBytes;
    const startOffset = isByteLimited ? size - maxBytes : minOffset;
    const length = size - startOffset;

    const reasons: BoundedLogTailPartialReason[] = [];
    if (isAfterByteReset) reasons.push("after_byte_reset");
    if (isByteLimited) reasons.push("byte_budget");

    if (maxLines === 0 || length <= 0) {
        if (maxLines === 0 && length > 0) reasons.push("line_budget");
        return {
            lines: [],
            coverage: {
                status: reasons.length === 0 ? "complete" : "partial",
                fileBytes: size,
                startOffset,
                endOffset: startOffset,
                scannedBytes: 0,
                droppedLines: 0,
                reasons
            }
        };
    }

    const isStartedMidLine = isOffsetMidLine(descriptor, startOffset, filesystem);
    const { slice, bytesRead } = readDescriptorRange(descriptor, startOffset, length, filesystem);
    const after = filesystem.fstatSync(descriptor, { bigint: true });
    if (bytesRead < length || hasFileChanged(before, after)) {
        reasons.push("file_changed_during_read");
    }

    const extracted = extractBoundedLogTail(slice, {
        maxLines,
        startedMidLine: isStartedMidLine
    });
    if (extracted.omittedPartialFirstLine) reasons.push("partial_first_line_omitted");
    if (extracted.droppedLines > 0) reasons.push("line_budget");

    return {
        lines: extracted.lines,
        coverage: {
            status: reasons.length === 0 ? "complete" : "partial",
            fileBytes: size,
            startOffset,
            endOffset: startOffset + bytesRead,
            scannedBytes: bytesRead,
            droppedLines: extracted.droppedLines,
            reasons
        }
    };
}

/**
Read at most `maxBytes` from the tail of `filePath` (optionally starting at or
after `afterByte`, resetting to 0 if the file was truncated or rotated below
`afterByte`), align mid-record offsets to clean line/UTF-8 boundaries, and
return both the trailing lines and explicit coverage metadata.
*/
export function readBoundedLogTail(filePath: string, options: BoundedLogTailOptions): BoundedLogTailResult {
    const maxLines = options.maxLines;
    const maxBytes = options.maxBytes ?? DEFAULT_LOG_TAIL_MAX_BYTES;
    const afterByte = options.afterByte;
    const filesystem = options.filesystem ?? DEFAULT_FILESYSTEM;

    assertNonNegativeSafeInteger(maxLines, "maxLines");
    assertNonNegativeSafeInteger(maxBytes, "maxBytes");

    const nonBlockFlag = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
    let descriptor: number | null = null;
    try {
        try {
            descriptor = filesystem.openSync(filePath, constants.O_RDONLY | nonBlockFlag);
        } catch (error) {
            return emptyTailResult(errorCode(error) === "ENOENT" ? "missing" : "unreadable");
        }
        return readTailFromDescriptor(descriptor, maxLines, maxBytes, afterByte, filesystem);
    } catch {
        return emptyTailResult("unreadable");
    } finally {
        if (descriptor !== null) filesystem.closeSync(descriptor);
    }
}

/**
Render a concise operator-facing coverage notice when a log tail is incomplete,
missing, or unreadable. Returns null for complete tails.
*/
export function formatBoundedLogTailCoverageNote(coverage: BoundedLogTailCoverage): string | null {
    if (coverage.status === "complete") return null;
    if (coverage.status === "missing") return "(log tail unavailable: log file not found)";
    if (coverage.status === "unreadable") return "(log tail unavailable: log file could not be read)";
    const reasonText = coverage.reasons.join(", ");
    return `(log tail partial: ${reasonText}; scanned ${coverage.scannedBytes}/${coverage.fileBytes} bytes)`;
}
