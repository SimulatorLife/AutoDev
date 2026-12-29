import assert from "node:assert/strict";
import { appendFileSync, closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    type BoundedLogFilesystem,
    DEFAULT_LOG_TAIL_MAX_BYTES,
    extractBoundedLogTail,
    formatBoundedLogTailCoverageNote,
    readBoundedLogTail,
    scanBoundedLogLines
} from "../../src/files/bounded-log.ts";

const REPLACEMENT_CHARACTER = "\u{FFFD}";

function makeTemporaryDirectory(prefix: string): { readonly directory: string; readonly cleanup: () => void } {
    const directory = mkdtempSync(path.join(tmpdir(), prefix));
    return {
        directory,
        cleanup: () => rmSync(directory, { recursive: true, force: true })
    };
}

test("scanBoundedLogLines streams CRLF, multi-byte UTF-8 across chunk boundaries, and unterminated last lines", () => {
    const { directory, cleanup } = makeTemporaryDirectory("autodev-bounded-log-scan-");
    try {
        const file = path.join(directory, "events.log");
        const content = "first-line\r\n日本語-🚀-middle\r\nthird-line-unterminated";
        writeFileSync(file, content, "utf8");

        const seen: string[] = [];
        // Tiny chunkBytes forces both CRLF and multi-byte UTF-8 sequences to split across chunks.
        const result = scanBoundedLogLines(
            file,
            (line) => {
                seen.push(line);
            },
            {
                chunkBytes: 5,
                maxBytes: 1024,
                maxLineBytes: 1024
            }
        );

        assert.equal(result.status, "ok");
        assert.equal(result.truncatedByBytes, false);
        assert.equal(result.truncatedByLines, false);
        assert.equal(result.oversizedLines, 0);
        assert.equal(result.changedDuringRead, false);
        assert.equal(result.startOffset, 0);
        assert.equal(result.endOffset, Buffer.byteLength(content, "utf8"));
        assert.equal(result.scannedBytes, result.fileBytes);
        assert.deepEqual(seen, ["first-line", "日本語-🚀-middle", "third-line-unterminated"]);
    } finally {
        cleanup();
    }
});

test("scanBoundedLogLines skips oversized lines without buffering and enforces byte and line budgets", () => {
    const { directory, cleanup } = makeTemporaryDirectory("autodev-bounded-log-limits-");
    try {
        const file = path.join(directory, "mixed.log");
        const lines = ["ok-1", "x".repeat(200), "ok-2", "y".repeat(300), "ok-3"];
        writeFileSync(file, `${lines.join("\n")}\n`, "utf8");

        const seenOversized: string[] = [];
        const oversizedResult = scanBoundedLogLines(
            file,
            (line) => {
                seenOversized.push(line);
            },
            {
                chunkBytes: 32,
                maxBytes: 4096,
                maxLineBytes: 64
            }
        );
        assert.equal(oversizedResult.status, "ok");
        assert.equal(oversizedResult.oversizedLines, 2);
        assert.equal(oversizedResult.truncatedByBytes, false);
        assert.deepEqual(seenOversized, ["ok-1", "ok-2", "ok-3"]);

        const tailFile = path.join(directory, "tail-window.log");
        const tailContent = ["header-日本語-🚀-0001", "keep-after-cut-1", "keep-after-cut-2"].join("\n") + "\n";
        writeFileSync(tailFile, tailContent, "utf8");
        const suffixBytes = Buffer.byteLength("keep-after-cut-1\nkeep-after-cut-2\n", "utf8") + 7;

        const seenSuffix: string[] = [];
        const suffixResult = scanBoundedLogLines(
            tailFile,
            (line) => {
                seenSuffix.push(line);
            },
            {
                chunkBytes: 16,
                maxBytes: suffixBytes,
                maxLineBytes: 1024
            }
        );
        assert.equal(suffixResult.status, "ok");
        assert.equal(suffixResult.truncatedByBytes, true);
        assert.equal(suffixResult.scannedBytes, suffixBytes);
        assert.deepEqual(seenSuffix, ["keep-after-cut-1", "keep-after-cut-2"]);

        const seenLineCap: string[] = [];
        const lineCapResult = scanBoundedLogLines(
            tailFile,
            (line) => {
                seenLineCap.push(line);
            },
            {
                maxLines: 2
            }
        );
        assert.equal(lineCapResult.status, "ok");
        assert.equal(lineCapResult.truncatedByLines, true);
        assert.deepEqual(seenLineCap, ["header-日本語-🚀-0001", "keep-after-cut-1"]);

        const sparseFile = path.join(directory, "sparse.log");
        writeFileSync(sparseFile, "early\n", "utf8");
        truncateSync(sparseFile, 8 * 1024 * 1024);
        const sparseResult = scanBoundedLogLines(sparseFile, () => {}, { maxBytes: 4096 });
        assert.equal(sparseResult.status, "ok");
        assert.equal(sparseResult.truncatedByBytes, true);
        assert.equal(sparseResult.scannedBytes, 4096);

        const missingResult = scanBoundedLogLines(path.join(directory, "missing.log"), () => {});
        assert.equal(missingResult.status, "missing");

        const directoryResult = scanBoundedLogLines(directory, () => {});
        assert.equal(directoryResult.status, "unreadable");
    } finally {
        cleanup();
    }
});

test("scanBoundedLogLines deterministically flags growth, same-size writes, and truncation during a read", () => {
    const { directory, cleanup } = makeTemporaryDirectory("autodev-bounded-log-mutated-");
    try {
        const growingFile = path.join(directory, "growing.log");
        writeFileSync(growingFile, "line-1\nline-2\n", "utf8");

        let growStats = 0;
        const growingFs: BoundedLogFilesystem = {
            openSync,
            closeSync,
            readSync,
            fstatSync: ((descriptor: number, options?: unknown) => {
                const stat = fstatSync(descriptor, options as Parameters<typeof fstatSync>[1]);
                growStats += 1;
                if (growStats === 1) appendFileSync(growingFile, "line-3-appended-during-read\n", "utf8");
                return stat;
            }) as typeof fstatSync
        };

        const growResult = scanBoundedLogLines(growingFile, () => {}, { filesystem: growingFs });
        assert.equal(growResult.status, "ok");
        assert.equal(growResult.changedDuringRead, true);

        const sameSizeFile = path.join(directory, "same-size.log");
        writeFileSync(sameSizeFile, "before\nsecond\n", "utf8");
        const sameSizeBytes = Buffer.byteLength("before\nsecond\n", "utf8");
        utimesSync(sameSizeFile, new Date("2000-01-01T00:00:00.000Z"), new Date("2000-01-01T00:00:00.000Z"));
        let sameSizeStats = 0;
        const sameSizeFs: BoundedLogFilesystem = {
            openSync,
            closeSync,
            readSync,
            fstatSync: ((descriptor: number, options?: unknown) => {
                const stat = fstatSync(descriptor, options as Parameters<typeof fstatSync>[1]);
                sameSizeStats += 1;
                if (sameSizeStats === 1) writeFileSync(sameSizeFile, "after!\nsecond\n", "utf8");
                return stat;
            }) as typeof fstatSync
        };
        const sameSizeResult = scanBoundedLogLines(sameSizeFile, () => {}, { filesystem: sameSizeFs });
        assert.equal(sameSizeResult.status, "ok");
        assert.equal(sameSizeResult.fileBytes, sameSizeBytes);
        assert.equal(sameSizeResult.changedDuringRead, true);

        const shrinkingFile = path.join(directory, "shrinking.log");
        writeFileSync(shrinkingFile, "line-1\nline-2\nline-3\n", "utf8");

        let shrinkStats = 0;
        const shrinkingFs: BoundedLogFilesystem = {
            openSync,
            closeSync,
            readSync,
            fstatSync: ((descriptor: number, options?: unknown) => {
                const stat = fstatSync(descriptor, options as Parameters<typeof fstatSync>[1]);
                shrinkStats += 1;
                if (shrinkStats === 1) truncateSync(shrinkingFile, 4);
                return stat;
            }) as typeof fstatSync
        };

        const shrinkResult = scanBoundedLogLines(shrinkingFile, () => {}, { filesystem: shrinkingFs });
        assert.equal(shrinkResult.status, "ok");
        assert.equal(shrinkResult.changedDuringRead, true);
    } finally {
        cleanup();
    }
});

test("readBoundedLogTail reports explicit coverage for complete, byte-limited 40x1KiB, mid-record afterByte, and rotated logs", () => {
    const { directory, cleanup } = makeTemporaryDirectory("autodev-bounded-log-tail-");
    try {
        const missing = readBoundedLogTail(path.join(directory, "absent.log"), { maxLines: 8 });
        assert.deepEqual(missing.lines, []);
        assert.equal(missing.coverage.status, "missing");
        assert.match(formatBoundedLogTailCoverageNote(missing.coverage) ?? "", /not found/u);

        const unreadable = readBoundedLogTail(directory, { maxLines: 8 });
        assert.deepEqual(unreadable.lines, []);
        assert.equal(unreadable.coverage.status, "unreadable");

        const file = path.join(directory, "service.err.log");
        const initial = "old-1\r\nold-2\r\n";
        writeFileSync(file, initial, "utf8");
        const initialBytes = Buffer.byteLength(initial, "utf8");

        const noNew = readBoundedLogTail(file, { maxLines: 8, afterByte: initialBytes });
        assert.deepEqual(noNew.lines, []);
        assert.equal(noNew.coverage.status, "complete");
        assert.equal(formatBoundedLogTailCoverageNote(noNew.coverage), null);

        const appended = "new-🚀-line-1\r\n\r\nnew-日本語-line-2\r\nnew-line-3";
        writeFileSync(file, initial + appended, "utf8");
        const completeTail = readBoundedLogTail(file, { maxLines: 8, afterByte: initialBytes });
        assert.deepEqual(completeTail.lines, ["new-🚀-line-1", "new-日本語-line-2", "new-line-3"]);
        assert.equal(completeTail.coverage.status, "complete");

        const lineLimited = readBoundedLogTail(file, { maxLines: 2, afterByte: initialBytes });
        assert.deepEqual(lineLimited.lines, ["new-日本語-line-2", "new-line-3"]);
        assert.equal(lineLimited.coverage.status, "partial");
        assert.equal(lineLimited.coverage.droppedLines, 1);
        assert.deepEqual(lineLimited.coverage.reasons, ["line_budget"]);

        // Resuming mid-record (inside a multi-byte UTF-8 character) cleanly omits the partial first line and reports it.
        const midUtf8Offset = initialBytes + Buffer.byteLength("new-", "utf8") + 1;
        const midRecordResumed = readBoundedLogTail(file, { maxLines: 8, afterByte: midUtf8Offset });
        assert.deepEqual(midRecordResumed.lines, ["new-日本語-line-2", "new-line-3"]);
        assert.equal(midRecordResumed.coverage.status, "partial");
        assert.deepEqual(midRecordResumed.coverage.reasons, ["partial_first_line_omitted"]);
        for (const line of midRecordResumed.lines) assert.equal(line.includes(REPLACEMENT_CHARACTER), false);

        // Regression for 40 x ~1 KiB lines under the 16 KiB byte cap: reports partial coverage instead of silently losing lines.
        const fortyOneKibFile = path.join(directory, "forty-1kib.log");
        const fortyLines = Array.from({ length: 40 }, (_, index) => `row-${String(index + 1).padStart(2, "0")}-${"k".repeat(1024)}`);
        const fortyContent = `${fortyLines.join("\n")}\n`;
        writeFileSync(fortyOneKibFile, fortyContent, "utf8");
        const byteLimited40 = readBoundedLogTail(fortyOneKibFile, { maxLines: 40, maxBytes: DEFAULT_LOG_TAIL_MAX_BYTES });
        assert.equal(byteLimited40.coverage.status, "partial");
        assert.ok(byteLimited40.coverage.reasons.includes("byte_budget"));
        assert.ok(byteLimited40.coverage.reasons.includes("partial_first_line_omitted"));
        assert.ok(byteLimited40.lines.length > 0 && byteLimited40.lines.length < 40);
        assert.equal(byteLimited40.lines.at(-1), fortyLines.at(-1));
        assert.equal(byteLimited40.coverage.scannedBytes, DEFAULT_LOG_TAIL_MAX_BYTES);
        assert.equal(byteLimited40.coverage.fileBytes, Buffer.byteLength(fortyContent, "utf8"));
        assert.match(formatBoundedLogTailCoverageNote(byteLimited40.coverage) ?? "", /byte_budget/u);

        // File rotated/truncated to smaller than afterByte resets offset to 0 and records after_byte_reset.
        writeFileSync(file, "rotated-line-1\nrotated-line-2\n", "utf8");
        const rotated = readBoundedLogTail(file, { maxLines: 8, afterByte: 999_999 });
        assert.deepEqual(rotated.lines, ["rotated-line-1", "rotated-line-2"]);
        assert.equal(rotated.coverage.status, "partial");
        assert.deepEqual(rotated.coverage.reasons, ["after_byte_reset"]);

        // Single partial UTF-8 line without newline omits the broken fragment instead of emitting U+FFFD.
        const utf8Line = Buffer.from("🚀日本語", "utf8");
        const extracted = extractBoundedLogTail(utf8Line.subarray(1), { maxLines: 4, startedMidLine: true });
        assert.deepEqual(extracted.lines, []);
        assert.equal(extracted.omittedPartialFirstLine, true);
    } finally {
        cleanup();
    }
});
