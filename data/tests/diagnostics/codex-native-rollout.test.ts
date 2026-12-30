import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    MAX_NATIVE_TRANSCRIPT_TURNS,
    renderSessionDiagnosticsReport,
    sessionDiagnosticsReportSchema,
    standaloneNativeTranscriptTurnsEvidenceSchema
} from "@simulatorlife/autodev-core";

import { summarizeCodexRolloutTurns } from "../../src/diagnostics/codex-native-rollout.ts";
import { buildSessionDiagnosticsReport } from "../../src/diagnostics/session-report.ts";
import { clearThreadTraceCache, traceThread } from "../../src/diagnostics/thread-tracer.ts";
import { rolloutLine } from "./fixture.ts";

const THREAD_ID = "01a0b662-0000-7000-8000-000000000101";
const SESSION_ID = "01a0b662-0000-7000-8000-000000000100";
const OTHER_ID = "01a0b662-0000-7000-8000-000000000999";
const SECRET = "private codex prompt and argument sentinel";

test("codex rollout adapter requires authoritative canonical session_meta identity", () => {
    const validRows = [
        {
            timestamp: "2026-12-27T03:00:00.000Z",
            type: "session_meta",
            payload: { id: THREAD_ID, session_id: SESSION_ID, thread_source: "user", model_provider: "openai" }
        },
        { timestamp: "2026-12-27T03:00:01.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }
    ];
    assert.equal(summarizeCodexRolloutTurns(validRows, { threadId: THREAD_ID, sessionId: SESSION_ID }).coverage, "observed");
    assert.equal(summarizeCodexRolloutTurns(validRows, { threadId: OTHER_ID, sessionId: SESSION_ID }).coverage, "unavailable");
    assert.equal(summarizeCodexRolloutTurns(validRows, { threadId: THREAD_ID, sessionId: OTHER_ID }).coverage, "unavailable");
    assert.equal(summarizeCodexRolloutTurns(validRows.slice(1), { threadId: THREAD_ID }).coverage, "unavailable");
    const conflictingMeta = [
        ...validRows,
        {
            timestamp: "2026-12-27T03:00:02.000Z",
            type: "session_meta",
            payload: { id: OTHER_ID, session_id: OTHER_ID }
        }
    ];
    assert.equal(summarizeCodexRolloutTurns(conflictingMeta, { threadId: THREAD_ID, sessionId: SESSION_ID }).coverage, "unavailable");
});

test("codex rollout adapter computes incremental deduplicated token deltas, resets, origins, and redacted operations", () => {
    const t0 = "2026-12-27T03:00:00.000Z";
    const t1 = "2026-12-27T03:00:01.000Z";
    const t2 = "2026-12-27T03:00:05.000Z";
    const t3 = "2026-12-27T03:00:10.000Z";
    const t4 = "2026-12-27T03:01:00.000Z";
    const t5 = "2026-12-27T03:01:05.000Z";
    const t6 = "2026-12-27T03:02:00.000Z";
    const t7 = "2026-12-27T03:02:05.000Z";
    const rows = [
        {
            timestamp: t0,
            type: "session_meta",
            payload: { id: THREAD_ID, session_id: SESSION_ID, thread_source: "user", model_provider: "openai" }
        },
        { timestamp: t0, type: "turn_context", payload: { model: "gpt-5.4" } },
        { timestamp: t1, type: "event_msg", payload: { type: "task_started", turn_id: "private-turn-1" } },
        // Duplicate task_started with identical turn_id is deduplicated.
        { timestamp: t1, type: "event_msg", payload: { type: "task_started", turn_id: "private-turn-1" } },
        {
            timestamp: t2,
            type: "response_item",
            payload: { type: "function_call", name: "mcp__secret_srv__secret_tool", call_id: "private-call-1", arguments: SECRET }
        },
        // Duplicate identical call_id is deduplicated.
        {
            timestamp: t2,
            type: "response_item",
            payload: { type: "function_call", name: "mcp__secret_srv__secret_tool", call_id: "private-call-1", arguments: SECRET }
        },
        {
            timestamp: t2,
            type: "response_item",
            payload: { type: "custom_tool_call", name: "apply_patch", call_id: "private-call-2", input: SECRET }
        },
        {
            timestamp: t2,
            type: "event_msg",
            payload: {
                type: "token_count",
                info: {
                    total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 200, total_tokens: 1200 }
                }
            }
        },
        // Exact duplicate token_count emission is ignored.
        {
            timestamp: t2,
            type: "event_msg",
            payload: {
                type: "token_count",
                info: {
                    total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 200, total_tokens: 1200 }
                }
            }
        },
        // Incremental delta in same turn: +300 input (+100 cached), +50 output.
        {
            timestamp: t3,
            type: "event_msg",
            payload: {
                type: "token_count",
                info: {
                    total_token_usage: { input_tokens: 1300, cached_input_tokens: 900, output_tokens: 250, total_tokens: 1550 }
                }
            }
        },
        // Turn 2 with explicit host_synthetic origin and counter reset to observed zero.
        { timestamp: t4, type: "event_msg", payload: { type: "task_started", turn_id: "private-turn-2", turn_origin: "host_synthetic" } },
        {
            timestamp: t5,
            type: "event_msg",
            payload: {
                type: "token_count",
                info: {
                    total_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 }
                }
            }
        },
        // Turn 3 with missing cached_input_tokens (partial usage) and conflicting + unidentified tool calls.
        { timestamp: t6, type: "event_msg", payload: { type: "task_started", turn_id: "private-turn-3", turn_origin: "peer" } },
        {
            timestamp: t7,
            type: "response_item",
            payload: { type: "function_call", name: "read_file", call_id: "conflict-call", arguments: SECRET }
        },
        {
            timestamp: t7,
            type: "response_item",
            payload: { type: "function_call", name: "shell", call_id: "conflict-call", arguments: SECRET }
        },
        {
            timestamp: t7,
            type: "response_item",
            payload: { type: "function_call", name: "grep", arguments: SECRET }
        },
        {
            timestamp: t7,
            type: "event_msg",
            payload: {
                type: "token_count",
                info: {
                    last_token_usage: { input_tokens: 40, output_tokens: 10 }
                }
            }
        }
    ];

    const result = summarizeCodexRolloutTurns(rows, { threadId: THREAD_ID, sessionId: SESSION_ID });
    assert.equal(standaloneNativeTranscriptTurnsEvidenceSchema.safeParse(result).success, true);
    assert.equal(result.coverage, "partial");
    assert.equal(result.totalStarts, 3);
    assert.equal(result.truncated, false);
    assert.equal(result.unattributedRequests, 0);
    assert.equal(result.segments.length, 3);

    const [turn0, turn1, turn2] = result.segments;
    assert.ok(turn0 && turn1 && turn2);

    assert.equal(turn0.origin, "human");
    assert.equal(turn0.boundary, "ended_by_next_start");
    assert.equal(turn0.startedAt, t1);
    assert.equal(turn0.firstRequestAt, t2);
    assert.equal(turn0.lastRequestAt, t3);
    assert.equal(turn0.provider, "openai");
    assert.deepEqual(turn0.models, ["gpt-5.4"]);
    assert.equal(turn0.requests, 2);
    assert.equal(turn0.usage.coverage, "observed");
    assert.equal(turn0.usage.totalTokens, 1550);
    assert.deepEqual(turn0.usage.input, { observedRequests: 2, tokens: 400 });
    assert.deepEqual(turn0.usage.cacheReadInput, { observedRequests: 2, tokens: 900 });
    assert.deepEqual(turn0.usage.cacheCreationInput, { observedRequests: 2, tokens: 0 });
    assert.deepEqual(turn0.usage.output, { observedRequests: 2, tokens: 250 });
    assert.equal(turn0.operations.coverage, "observed");
    assert.equal(turn0.operations.totalOperations, 2);
    assert.equal(turn0.operations.byCategory.mcp, 1);
    assert.equal(turn0.operations.byCategory.file_write, 1);

    assert.equal(turn1.origin, "host_synthetic");
    assert.equal(turn1.boundary, "ended_by_next_start");
    assert.equal(turn1.usage.coverage, "observed");
    assert.equal(turn1.usage.totalTokens, 0);
    assert.equal(turn1.operations.coverage, "observed");
    assert.equal(turn1.operations.totalOperations, 0);

    assert.equal(turn2.origin, "peer");
    assert.equal(turn2.boundary, "open");
    assert.equal(turn2.usage.coverage, "partial");
    assert.equal(turn2.usage.totalTokens, null);
    assert.deepEqual(turn2.usage.output, { observedRequests: 1, tokens: 10 });
    assert.deepEqual(turn2.usage.cacheReadInput, { observedRequests: 0, tokens: null });
    assert.equal(turn2.operations.coverage, "partial");
    assert.equal(turn2.operations.conflictingOperations, 1);
    assert.equal(turn2.operations.unidentifiedOperations, 1);

    const serialized = JSON.stringify(result);
    assert.doesNotMatch(serialized, /private codex|private-turn|private-call|secret_srv|secret_tool|conflict-call|apply_patch/u);
});

test("incremental traceThread and session report match cold whole-file Codex per-turn evidence and CLI output", async () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "codex-turns-incremental-"));
    const day = path.join(temporary.path, "sessions", "2026", "12", "27");
    mkdirSync(day, { recursive: true });
    mkdirSync(path.join(temporary.path, "run"), { recursive: true });
    const rollout = path.join(day, `rollout-2026-12-27T03-00-00-${THREAD_ID}.jsonl`);
    const initial = [
        rolloutLine("2026-12-27T03:00:00.000Z", "session_meta", {
            id: THREAD_ID,
            session_id: THREAD_ID,
            thread_source: "user",
            model_provider: "openai",
            originator: "Codex Desktop",
            cwd: temporary.path
        }),
        rolloutLine("2026-12-27T03:00:00.100Z", "turn_context", { model: "gpt-5.4" }),
        rolloutLine("2026-12-27T03:00:01.000Z", "event_msg", { type: "task_started", turn_id: "t-1" }),
        rolloutLine("2026-12-27T03:00:02.000Z", "response_item", {
            type: "function_call",
            name: "read_file",
            call_id: "call-1",
            arguments: SECRET
        }),
        rolloutLine("2026-12-27T03:00:03.000Z", "event_msg", {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 100, total_tokens: 600 } }
        })
    ];
    writeFileSync(rollout, `${initial.join("\n")}\n`);
    clearThreadTraceCache();
    const first = traceThread(rollout, { items: false });
    assert.equal(first.turnEvidence?.coverage, "observed");
    assert.equal(first.turnEvidence?.segments.length, 1);

    const appended = [
        rolloutLine("2026-12-27T03:01:00.000Z", "event_msg", { type: "task_started", turn_id: "t-2" }),
        rolloutLine("2026-12-27T03:01:02.000Z", "event_msg", {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 700, cached_input_tokens: 400, output_tokens: 150, total_tokens: 850 } }
        })
    ];
    appendFileSync(rollout, `${appended.join("\n")}\n`);
    const incremental = traceThread(rollout, { items: false });
    clearThreadTraceCache();
    const cold = traceThread(rollout, { items: false });
    assert.deepEqual(incremental.turnEvidence, cold.turnEvidence);
    assert.equal(incremental.turnEvidence?.segments.length, 2);
    assert.equal(incremental.turnEvidence?.segments[0]?.usage.totalTokens, 600);
    assert.equal(incremental.turnEvidence?.segments[1]?.usage.totalTokens, 250);

    const report = await buildSessionDiagnosticsReport({
        id: THREAD_ID,
        codexHome: temporary.path,
        routerLog: path.join(temporary.path, "run", "missing.log"),
        offline: true,
        includeEfficiency: false,
        includeEvents: false,
        includeItems: false,
        eventsLimit: 50,
        eventsOffset: 0,
        itemsLimit: 50,
        itemsOffset: 0
    });
    assert.equal(sessionDiagnosticsReportSchema.safeParse(report).success, true);
    assert.equal(report.aggregates.routerRequests, 0);
    assert.equal(report.aggregates.totalTokens, 850);
    assert.equal(report.aggregates.nativeUsage, undefined);
    const text = renderSessionDiagnosticsReport(report);
    assert.match(text, /per-turn segments coverage=observed starts=2 shown=2/u);
    assert.match(
        text,
        /tokens input=200 \(1\/1 requests\) cache-read=300 \(1\/1 requests\) cache-creation=0 \(1\/1 requests\) output=100 \(1\/1 requests\)/u
    );
    assert.match(
        text,
        /tokens input=100 \(1\/1 requests\) cache-read=100 \(1\/1 requests\) cache-creation=0 \(1\/1 requests\) output=50 \(1\/1 requests\)/u
    );
    assert.doesNotMatch(`${text}\n${JSON.stringify(report)}`, /private codex/u);
});

test("codex rollout adapter enforces MAX_NATIVE_TRANSCRIPT_TURNS and degrades on malformed lines", () => {
    const rows: unknown[] = [
        { timestamp: "2026-12-27T03:00:00.000Z", type: "session_meta", payload: { id: THREAD_ID, session_id: SESSION_ID, thread_source: "subagent" } }
    ];
    for (let index = 0; index < MAX_NATIVE_TRANSCRIPT_TURNS + 2; index += 1) {
        rows.push({ timestamp: "2026-12-27T03:00:01.000Z", type: "event_msg", payload: { type: "task_started", turn_id: `turn-${index}` } });
    }
    const truncated = summarizeCodexRolloutTurns(rows, { threadId: THREAD_ID, sessionId: SESSION_ID });
    assert.equal(standaloneNativeTranscriptTurnsEvidenceSchema.safeParse(truncated).success, true);
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.coverage, "partial");
    assert.equal(truncated.totalStarts, MAX_NATIVE_TRANSCRIPT_TURNS + 2);
    assert.equal(truncated.segments.length, MAX_NATIVE_TRANSCRIPT_TURNS);
    assert.equal(truncated.segments[0]?.origin, "task_notification");
    assert.equal(truncated.segments.at(-1)?.boundary, "ended_by_next_start");

    const malformed = summarizeCodexRolloutTurns(
        [
            {
                timestamp: "2026-12-27T03:00:00.000Z",
                type: "session_meta",
                payload: { id: THREAD_ID, session_id: SESSION_ID, thread_source: "user" }
            },
            { timestamp: "2026-12-27T03:00:01.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
            null
        ],
        { threadId: THREAD_ID, sessionId: SESSION_ID }
    );
    assert.equal(standaloneNativeTranscriptTurnsEvidenceSchema.safeParse(malformed).success, true);
    assert.equal(malformed.coverage, "partial");
    assert.equal(malformed.segments[0]?.boundary, "unknown");
});
