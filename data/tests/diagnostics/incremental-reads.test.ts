/**
The diagnostics engine reads append-only files incrementally: a rollout or
router log that grew since the last read costs its new lines, not the whole
file. These tests pin both halves of that contract -- only appended bytes are
read, and the result is still exactly what a whole-file read returns.
*/

import assert from "node:assert/strict";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

import { readAppendedLines } from "../../src/diagnostics/appended-lines.ts";
import { scanRecentSessions } from "../../src/diagnostics/fleet-scan.ts";
import { listRecentSessions, rolloutFiles, rolloutRoots } from "../../src/diagnostics/rollout-discovery.ts";
import { readRouterEvents } from "../../src/diagnostics/router-events.ts";
import { clearThreadTraceCache, traceThread } from "../../src/diagnostics/thread-tracer.ts";
import { CHILD, fixture, OTHER, rolloutLine, ROOT, routerEvent } from "./fixture.ts";

function readLines(file: string, cursor: Parameters<typeof readAppendedLines>[1]) {
    const lines: string[] = [];
    const read = readAppendedLines(file, cursor, (line) => {
        lines.push(line);
    });
    assert.ok(read);
    return { read, lines };
}

/**
Overwrite bytes in place, keeping the file's identity and size.
*/
function overwriteInPlace(file: string, position: number, text: string): void {
    const fd = openSync(file, "r+");
    try {
        writeSync(fd, text, position);
    } finally {
        closeSync(fd);
    }
}

function childRollout(home: string): string {
    return path.join(home, "sessions", "2026", "09", "18", `rollout-2026-09-18T17-00-00-${CHILD}.jsonl`);
}

/**
The trace a cold, whole-file read returns.
*/
function coldTrace(file: string) {
    clearThreadTraceCache();
    return traceThread(file, { items: false });
}

const CHILD_APPENDED = [
    rolloutLine("2026-09-18T21:33:00.000Z", "event_msg", { type: "task_started", turn_id: "t-child-2" }),
    rolloutLine("2026-09-18T21:33:01.000Z", "response_item", {
        type: "function_call",
        name: "shell",
        call_id: "call_rg",
        arguments: JSON.stringify({ command: ["rg", "-n", "needle"] })
    }),
    rolloutLine("2026-09-18T21:33:02.000Z", "response_item", {
        type: "function_call_output",
        call_id: "call_rg",
        output: "Command blocked by PreToolUse hook: search is delegated"
    }),
    rolloutLine("2026-09-18T21:33:03.000Z", "event_msg", {
        type: "token_count",
        info: {
            total_token_usage: { input_tokens: 20_000, cached_input_tokens: 15_000, output_tokens: 500, total_tokens: 20_500 },
            last_token_usage: { input_tokens: 20_000, cached_input_tokens: 15_000 }
        }
    }),
    rolloutLine("2026-09-18T21:34:30.000Z", "event_msg", { type: "task_complete", turn_id: "t-child-2", last_agent_message: "done" })
];

test("a resumed read visits only the lines appended since the cursor", () => {
    const { home, cleanup } = fixture();
    try {
        const file = path.join(home, "log.jsonl");
        writeFileSync(file, "one\ntwo\n");
        const first = readLines(file, null);
        assert.deepEqual(first.lines, ["one", "two"]);
        assert.equal(first.read.wasResumed, false);

        appendFileSync(file, "three\n\nfour\n");
        const second = readLines(file, first.read.cursor);
        assert.equal(second.read.wasResumed, true);
        assert.deepEqual(second.lines, ["three", "four"]);

        const unchanged = readLines(file, second.read.cursor);
        assert.equal(unchanged.read.wasResumed, true);
        assert.deepEqual(unchanged.lines, []);
    } finally {
        cleanup();
    }
});

test("an unterminated last line is reported apart and read again once it is complete", () => {
    const { home, cleanup } = fixture();
    try {
        const file = path.join(home, "log.jsonl");
        writeFileSync(file, "one\npart");
        const first = readLines(file, null);
        assert.deepEqual(first.lines, ["one"]);
        assert.equal(first.read.tail, "part");

        appendFileSync(file, "ial\n");
        const second = readLines(file, first.read.cursor);
        assert.equal(second.read.wasResumed, true);
        assert.deepEqual(second.lines, ["partial"]);
        assert.equal(second.read.tail, null);
    } finally {
        cleanup();
    }
});

test("a cursor survives a rename but not a truncation, a rewrite or a replacement", () => {
    const { home, cleanup } = fixture();
    try {
        const file = path.join(home, "log.jsonl");
        writeFileSync(file, "one\ntwo\n");
        const { read } = readLines(file, null);

        const renamed = path.join(home, "log.jsonl.1");
        renameSync(file, renamed);
        appendFileSync(renamed, "three\n");
        const afterRename = readLines(renamed, read.cursor);
        assert.equal(afterRename.read.wasResumed, true);
        assert.deepEqual(afterRename.lines, ["three"]);

        writeFileSync(renamed, "x\n");
        const afterTruncation = readLines(renamed, afterRename.read.cursor);
        assert.equal(afterTruncation.read.wasResumed, false);
        assert.deepEqual(afterTruncation.lines, ["x"]);

        writeFileSync(renamed, "aaaa\nbbbb\n");
        const before = readLines(renamed, null);
        overwriteInPlace(renamed, 5, "cccc");
        appendFileSync(renamed, "dddd\n");
        const afterRewrite = readLines(renamed, before.read.cursor);
        assert.equal(afterRewrite.read.wasResumed, false);
        assert.deepEqual(afterRewrite.lines, ["aaaa", "cccc", "dddd"]);

        rmSync(renamed);
        writeFileSync(renamed, "aaaa\ncccc\ndddd\neeee\n");
        const afterReplacement = readLines(renamed, afterRewrite.read.cursor);
        assert.equal(afterReplacement.read.wasResumed, false);
        assert.equal(afterReplacement.lines.length, 4);
    } finally {
        cleanup();
    }
});

test("a grown rollout's summary trace equals a whole-file read of it", () => {
    const { home, cleanup } = fixture();
    try {
        const file = childRollout(home);
        clearThreadTraceCache();
        const before = traceThread(file, { items: false });
        appendFileSync(file, `${CHILD_APPENDED.join("\n")}\n`);
        const incremental = traceThread(file, { items: false });
        assert.deepEqual(incremental, coldTrace(file));
        assert.equal(incremental.turns.length, 2);
        assert.equal(incremental.end, "2026-09-18T21:34:30.000Z");
        assert.equal(incremental.efficiency?.tokens.totalTokens, 20_500);
        // The trace returned before the append is a snapshot, not a view of
        // the state the later read folded into.
        assert.equal(before.turns.length, 1);
        assert.equal(before.end, "2026-09-18T21:32:48.000Z");
    } finally {
        cleanup();
    }
});

test("a summary read of an unchanged rollout does not read its folded records again", () => {
    const { home, cleanup } = fixture();
    try {
        const file = childRollout(home);
        clearThreadTraceCache();
        const first = traceThread(file, { items: false });
        // Rewrite an already-folded record in place, well before the
        // fingerprint the cursor keeps: a re-read would see a different model.
        const marker = '"model":"autodev/worker"';
        const contents = readFileSync(file, "utf8");
        overwriteInPlace(file, contents.indexOf(marker), '"model":"autodev/xxxxxx"');
        assert.deepEqual(traceThread(file, { items: false }), first);
        assert.equal(coldTrace(file).model, "autodev/xxxxxx");
    } finally {
        cleanup();
    }
});

test("a rollout line still being written is read like a whole-file read, then folded once complete", () => {
    const { home, cleanup } = fixture();
    try {
        const file = childRollout(home);
        clearThreadTraceCache();
        traceThread(file, { items: false });
        const [started, call, output, tokens, complete] = CHILD_APPENDED as [string, string, string, string, string];
        appendFileSync(file, `${started}\n${call}`);
        assert.deepEqual(traceThread(file, { items: false }), coldTrace(file));

        clearThreadTraceCache();
        traceThread(file, { items: false });
        appendFileSync(file, `\n${output}\n${tokens}\n${complete.slice(0, 20)}`);
        const partial = traceThread(file, { items: false });
        assert.deepEqual(partial, coldTrace(file));
        traceThread(file, { items: false });
        appendFileSync(file, `${complete.slice(20)}\n`);
        assert.deepEqual(traceThread(file, { items: false }), coldTrace(file));
    } finally {
        cleanup();
    }
});

test("a session_meta that arrives after other records refolds the rollout with its cwd", () => {
    const { home, cleanup } = fixture();
    try {
        const file = path.join(home, "sessions", "2026", "09", "18", `rollout-2026-09-18T18-00-00-${OTHER}.jsonl`);
        writeFileSync(
            file,
            `${rolloutLine("2026-09-18T22:00:00.000Z", "event_msg", { type: "task_started", turn_id: "t-late" })}\n` +
                `${rolloutLine("2026-09-18T22:00:01.000Z", "event_msg", {
                    type: "exec_command_end",
                    command: ["cat", "src/a.ts"],
                    parsed_cmd: [{ type: "read", path: "src/a.ts" }]
                })}\n`
        );
        clearThreadTraceCache();
        traceThread(file, { items: false });
        appendFileSync(
            file,
            `${rolloutLine("2026-09-18T22:00:02.000Z", "session_meta", { id: OTHER, session_id: OTHER, cwd: "/tmp/late" })}\n`
        );
        const incremental = traceThread(file, { items: false });
        assert.equal(incremental.cwd, "/tmp/late");
        assert.deepEqual(incremental, coldTrace(file));
    } finally {
        cleanup();
    }
});

test("router events appended or rotated since the last read are read exactly", () => {
    const { routerLog, cleanup } = fixture();
    try {
        const window = ["2026-09-18T00:00:00.000Z", "2026-09-19T00:00:00.000Z"] as const;
        const before = readRouterEvents(routerLog, ...window);
        appendFileSync(
            routerLog,
            // The fixture's log ends without a newline: the last event is a tail.
            `\n${routerEvent("2026-09-18T21:40:00.000Z", { requestId: "req-late", thread: CHILD, phase: "selected", provider: "kimi" })}\n`
        );
        const appended = readRouterEvents(routerLog, ...window);
        assert.equal(appended.length, before.length + 1);
        assert.equal(appended.at(-1)?.requestId, "req-late");

        // launchd rotates the live log to `.1` and starts a new one.
        renameSync(routerLog, `${routerLog}.1`);
        writeFileSync(
            routerLog,
            `${routerEvent("2026-09-18T21:41:00.000Z", { requestId: "req-new", thread: CHILD, phase: "selected", provider: "codex" })}\n` +
                routerEvent("2026-09-18T21:42:00.000Z", { requestId: "req-tail", thread: CHILD, phase: "selected", provider: "codex" })
        );
        const rotated = readRouterEvents(routerLog, ...window);
        assert.deepEqual(
            rotated.slice(-3).map((row) => row.requestId),
            ["req-late", "req-new", "req-tail"]
        );
        assert.equal(rotated.length, appended.length + 2);
        assert.deepEqual(readRouterEvents(routerLog, "2026-09-18T21:41:30.000Z", "2026-09-18T21:43:00.000Z").map((row) => row.requestId), [
            "req-tail"
        ]);
    } finally {
        cleanup();
    }
});

test("a rollout written into an already-listed day directory is discovered", () => {
    const { home, sessionsRoot, cleanup } = fixture();
    try {
        const before = rolloutFiles(sessionsRoot);
        const day = path.join(sessionsRoot, "2026", "09", "18");
        const added = path.join(day, `rollout-2026-09-18T23-00-00-${ROOT.replace("0001", "0009")}.jsonl`);
        writeFileSync(added, "");
        const nextDay = path.join(sessionsRoot, "2026", "09", "20");
        mkdirSync(nextDay);
        const later = path.join(nextDay, `rollout-2026-09-20T00-00-00-${ROOT.replace("0001", "0010")}.jsonl`);
        writeFileSync(later, "");
        assert.deepEqual(rolloutFiles(sessionsRoot), [...before, added, later].sort(compareStrings));
        rmSync(added);
        assert.deepEqual(rolloutFiles(sessionsRoot), [...before, later].sort(compareStrings));
        assert.ok(listRecentSessions(rolloutRoots(home), 10).length > 0);
    } finally {
        cleanup();
    }
});

test("a warm fleet scan answers what a cold scan of the grown files answers", () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        scanRecentSessions({ codexHome: home, routerLog, limit: 10 });
        appendFileSync(childRollout(home), `${CHILD_APPENDED.join("\n")}\n`);
        appendFileSync(
            routerLog,
            // The fixture's log ends without a newline: the last event is a tail.
            `\n${routerEvent("2026-09-18T21:33:01.500Z", { requestId: "req-c", thread: CHILD, phase: "selected", provider: "kimi" })}\n`
        );
        const warm = scanRecentSessions({ codexHome: home, routerLog, limit: 10 });
        clearThreadTraceCache();
        assert.deepEqual(warm, scanRecentSessions({ codexHome: home, routerLog, limit: 10 }));
        assert.equal(warm.sessions.find((row) => row.id === ROOT)?.preToolUseBlocks, 1);
    } finally {
        cleanup();
    }
});
