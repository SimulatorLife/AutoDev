import assert from "node:assert/strict";
import test from "node:test";

import { scopedCodexTurnDiagnosticsSchema } from "@simulatorlife/autodev-core";

import { summarizeScopedCodexRolloutTurn } from "../../src/diagnostics/codex-native-rollout.ts";

const THREAD = "private-thread-a";
const SESSION = "private-session-a";
const CWD = "/private/workspace/a";
const SECRET = "PRIVATE PROMPT INPUT OUTPUT TOOL";
const TURN = "private-turn-a";
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 27, 3, 0, seconds)).toISOString();
const scope = { threadId: THREAD, sessionId: SESSION, cwd: CWD, startExclusive: at(0), endExclusive: at(15), freshSession: true as const };
const unavailable = { coverage: "unavailable", metrics: null };

function row(seconds: number, type: string, payload: Record<string, unknown>) {
    return { timestamp: at(seconds), type, payload };
}
function event(seconds: number, type: string, payload: Record<string, unknown> = {}) {
    return row(seconds, "event_msg", { type, ...payload });
}
function token(seconds: number, input: number, cached: number, output: number) {
    return event(seconds, "token_count", {
        info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output } }
    });
}
function positive() {
    return [
        row(1, "session_meta", { id: THREAD, session_id: SESSION, cwd: CWD, model_provider: "private-provider" }),
        row(2, "turn_context", { model: "private-model" }),
        event(3, "task_started", { turn_id: TURN }),
        row(4, "response_item", { type: "function_call", name: "mcp__private_name", call_id: "private-call", arguments: SECRET }),
        row(4, "response_item", { type: "function_call", name: "mcp__private_name", call_id: "private-call", arguments: SECRET }),
        token(5, 100, 20, 10),
        token(5, 100, 20, 10),
        token(7, 200, 50, 20),
        row(8, "response_item", { type: "custom_tool_call", name: "apply_patch", call_id: "private-write", input: SECRET }),
        event(10, "task_complete", { turn_id: TURN, last_agent_message: SECRET })
    ];
}
function fold(rows: Iterable<unknown>, expected = scope, isComplete = true) {
    return summarizeScopedCodexRolloutTurn(rows, expected, isComplete);
}

test("one fresh exact completed Codex turn has only bounded numeric metrics, never raw content or identities", () => {
    const observed = fold(positive());
    assert.equal(observed.coverage, "observed");
    assert.deepEqual(observed.metrics, {
        requests: 2,
        successfulRequests: 2,
        apiErrorRequests: 0,
        unknownOutcomeRequests: 0,
        usage: {
            coverage: "observed",
            completeRequests: 2,
            input: { observedRequests: 2, tokens: 150 },
            cacheReadInput: { observedRequests: 2, tokens: 50 },
            cacheCreationInput: { observedRequests: 2, tokens: 0 },
            output: { observedRequests: 2, tokens: 20 },
            totalTokens: 220
        },
        operations: {
            coverage: "observed",
            totalOperations: 2,
            conflictingOperations: 0,
            unidentifiedOperations: 0,
            byCategory: { file_read: 0, file_write: 1, shell: 0, search: 0, web: 0, mcp: 1, agent: 0, planning: 0, other: 0 }
        },
        investigation: {
            observed: false,
            firstEditAt: null,
            toolCalls: 0,
            tokens: 220,
            filesRead: 0,
            repeatedReads: 0,
            searches: 0,
            repeatedSearches: 0,
            context: { ccc: 0, graph: 0, lsp: 0 }
        }
    });
    assert.doesNotMatch(JSON.stringify(observed), /private|PRIVATE|timestamp|thread|session|turn_id|cwd|model|provider|apply_patch/u);
    assert.equal(scopedCodexTurnDiagnosticsSchema.safeParse(observed).success, true);
    assert.equal(scopedCodexTurnDiagnosticsSchema.safeParse({ ...observed, raw: SECRET }).success, false);
    assert.equal(scopedCodexTurnDiagnosticsSchema.safeParse({ ...observed, metrics: { ...observed.metrics, cwd: CWD } }).success, false);
    assert.equal(scopedCodexTurnDiagnosticsSchema.safeParse({ ...observed, metrics: { ...observed.metrics, requests: 900 } }).success, false);
});

test("scoped identity, freshness, and complete snapshot are mandatory; later cohort cannot affect metrics", () => {
    const rows = positive();
    for (const expected of [
        { ...scope, threadId: "private-thread-b" },
        { ...scope, sessionId: "private-session-b" },
        { ...scope, cwd: "/private/workspace/b" },
        { ...scope, startExclusive: at(1) },
        { ...scope, endExclusive: at(10) }
    ])
        assert.deepEqual(fold(rows, expected), unavailable);
    assert.deepEqual(fold(rows, scope, false), unavailable);
    assert.deepEqual(summarizeScopedCodexRolloutTurn(rows, { ...scope, freshSession: false } as never, true), unavailable);
    assert.deepEqual(fold(rows.slice(1)), unavailable);
    assert.deepEqual(
        fold([
            ...rows,
            event(16, "task_started", { turn_id: "private-turn-b" }),
            token(17, 9000, 4000, 800),
            event(18, "task_complete", { turn_id: "private-turn-b" })
        ]),
        fold(rows)
    );
    const noSession = positive();
    delete noSession[0]!.payload.session_id;
    assert.deepEqual(fold(noSession), unavailable);
    assert.equal(fold(noSession, { ...scope, sessionId: THREAD }).coverage, "observed");
});

test("scoped turn rejects prior usage/turns, equal boundary metrics, duplicate starts/ends, gaps and conflicting identities", () => {
    const rows = positive();
    const cases: unknown[][] = [
        [row(-1, "session_meta", rows[0]!.payload), ...rows.slice(1)],
        [
            rows[0],
            event(2, "task_started", { turn_id: "prior" }),
            token(2, 800, 200, 100),
            event(2, "task_complete", { turn_id: "prior" }),
            ...rows.slice(2)
        ],
        [rows[0], token(2, 80, 20, 5), ...rows.slice(1)],
        [...rows, token(15, 1000, 200, 20)],
        [rows[0], rows[1], rows[2], token(3, 80, 20, 5), ...rows.slice(3)],
        [...rows.slice(0, -1), token(10, 300, 50, 30), rows.at(-1)],
        [...rows.slice(0, 3), rows[2], ...rows.slice(3)],
        [...rows, event(12, "task_complete", { turn_id: TURN })],
        rows.slice(0, -1),
        [...rows.slice(0, -1), event(10, "task_complete", { turn_id: "different" })],
        [...rows.slice(0, -1), event(10, "task_complete", { turn_id: TURN, error: { message: SECRET } })],
        [...rows.slice(0, -1), event(10, "turn_aborted", { turn_id: TURN })],
        [...rows.slice(0, -1), event(10, "task_complete")],
        [...rows, token(12, 300, 100, 30)],
        [...rows, event(12, "task_started", { turn_id: "other" })],
        [...rows, { type: "event_msg", payload: { type: "token_count" } }],
        [...rows, null],
        [...rows, event(9, "event")],
        [...rows, row(16, "session_meta", rows[0]!.payload)],
        [
            ...rows.slice(0, 4),
            row(4, "response_item", { type: "function_call", session_id: "private-other", name: "read_file", call_id: "oops" }),
            ...rows.slice(4)
        ]
    ];
    for (const [index, records] of cases.entries()) assert.deepEqual(fold(records), unavailable, `case ${index}`);
});

test("scoped cumulative token counters require complete monotonic baseline and cannot reset or switch representation", () => {
    const rows = positive();
    const invalid = [
        token(6, 10, 5, 2),
        token(6, 120, 10, 11),
        token(6, 110, 80, 12),
        event(6, "token_count", { info: { last_token_usage: { input_tokens: 250, output_tokens: 10 } } }),
        event(6, "token_count", { info: { total_token_usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } }),
        event(6, "token_count", {
            info: {
                total_token_usage: {
                    input_tokens: 100,
                    cached_input_tokens: 20,
                    output_tokens: 10,
                    cache_creation_input_tokens: 0,
                    total_tokens: 110
                }
            }
        }),
        event(6, "token_count", {
            info: { total_token_usage: { input_tokens: 110, cached_input_tokens: 20, output_tokens: 10, total_tokens: 5000 } }
        })
    ];
    for (const sample of invalid) assert.deepEqual(fold([...rows.slice(0, 7), sample, ...rows.slice(7)]), unavailable);
    const noUsage = rows.filter((record) => record.payload.type !== "token_count");
    const partial = fold(noUsage);
    assert.equal(partial.coverage, "partial");
    assert.equal(partial.metrics?.usage.totalTokens, null);
    assert.equal(partial.metrics?.usage.coverage, "unavailable");
    assert.equal(partial.metrics?.operations.totalOperations, 2);
});

test("native session creation can precede rollout materialization only inside the exact task interval", () => {
    const records = positive();
    const header = records[0]!;
    const materialized = { ...header, timestamp: at(2), payload: { ...header.payload, timestamp: at(1) } };
    assert.equal(fold([materialized, ...records.slice(1)]).coverage, "observed");
    for (const timestamp of [at(0), at(-1), at(3), at(15), "invalid"]) {
        assert.deepEqual(fold([{ ...materialized, payload: { ...materialized.payload, timestamp } }, ...records.slice(1)]), unavailable);
    }
});

test("scoped usage refuses unknown nonzero or malformed native cache writes rather than reporting them as zero", () => {
    const records = positive();
    const original = fold(records);
    for (const cacheWrite of [0, 1, -1, null, "0"]) {
        const sample = event(5, "token_count", {
            info: {
                total_token_usage: {
                    input_tokens: 100,
                    cached_input_tokens: 20,
                    output_tokens: 10,
                    total_tokens: 110,
                    cache_write_input_tokens: cacheWrite
                }
            }
        });
        assert.deepEqual(fold([...records.slice(0, 5), sample, ...records.slice(6)]), cacheWrite === 0 ? original : unavailable);
    }
});

test("a scoped turn counts what it read and searched before its first edit, without a path or a query", () => {
    const call = (seconds: number, server: string, tool: string, arguments_: Record<string, unknown> = {}) =>
        event(seconds, "item_completed", { turn_id: TURN, item: { type: "McpToolCall", server, tool, arguments: arguments_ } });
    const rows = positive();
    const observed = fold([
        ...rows.slice(0, 7),
        call(6, "filesystem", "read_text_file", { path: SECRET }),
        call(6, "filesystem", "read_text_file", { path: `${CWD}/${SECRET}` }),
        call(6, "filesystem", "search_files", { pattern: SECRET }),
        call(6, "code-graph", "find_callers"),
        rows[7],
        call(7, "filesystem", "edit_file", { path: SECRET }),
        call(8, "filesystem", "read_text_file", { path: "after-the-edit" }),
        ...rows.slice(8)
    ]);
    assert.deepEqual(observed.metrics?.investigation, {
        observed: true,
        firstEditAt: at(7),
        toolCalls: 4,
        tokens: 220,
        filesRead: 1,
        repeatedReads: 1,
        searches: 1,
        repeatedSearches: 0,
        context: { ccc: 0, graph: 1, lsp: 0 }
    });
    assert.doesNotMatch(JSON.stringify(observed), /private|PRIVATE|after-the-edit/u);
});

test("replayed completion IDs are not repeated investigation and failed edits do not end the investigation", () => {
    const call = (seconds: number, id: string, tool: string, arguments_: Record<string, unknown>, result?: Record<string, unknown>) =>
        event(seconds, "item_completed", {
            turn_id: TURN,
            item: {
                type: "McpToolCall",
                id,
                server: "filesystem",
                tool,
                arguments: arguments_,
                status: "completed",
                result: result ?? { isError: false }
            }
        });
    const rows = positive();
    const read = call(6, "read-1", "read_text_file", { path: SECRET });
    const search = call(6, "search-1", "search_files", { path: CWD, pattern: SECRET });
    const observed = fold([
        ...rows.slice(0, 7),
        read,
        read,
        search,
        search,
        call(6, "write-failed", "write_file", { path: SECRET }, { isError: true }),
        call(6, "dry-run", "edit_file", { path: SECRET, dryRun: true }),
        call(6, "read-failed", "read_text_file", { path: "not-read" }, { isError: true }),
        call(6, "read-2", "read_text_file", { path: `${CWD}/${SECRET}` }),
        event(6, "item_completed", { turn_id: TURN, item: { type: "FileChange", id: "failed-patch", status: "failed" } }),
        rows[7],
        call(7, "delete", "delete_file", { path: SECRET }),
        call(8, "read-after-delete", "read_text_file", { path: "after-delete" }),
        ...rows.slice(8)
    ]);
    assert.deepEqual(observed.metrics?.investigation, {
        observed: true,
        firstEditAt: at(7),
        toolCalls: 6,
        tokens: 220,
        filesRead: 1,
        repeatedReads: 1,
        searches: 1,
        repeatedSearches: 0,
        context: { ccc: 0, graph: 0, lsp: 0 }
    });
    assert.doesNotMatch(JSON.stringify(observed), /PRIVATE|read-1|search-1|not-read|after-delete|failed-patch/u);
});
