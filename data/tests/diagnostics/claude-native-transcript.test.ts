import assert from "node:assert/strict";
import test from "node:test";

import {
    MAX_NATIVE_TRANSCRIPT_ROWS,
    MAX_NATIVE_TRANSCRIPT_TURNS,
    nativeTranscriptEvidenceSchema,
    standaloneNativeTranscriptTurnsEvidenceSchema
} from "@simulatorlife/autodev-core";

import { ClaudeNativeTranscriptAccumulator, summarizeClaudeNativeTranscript } from "../../src/diagnostics/claude-native-transcript.ts";

const SESSION = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const OTHER_SESSION = "00000000-1111-2222-3333-444444444444";
const AT = "2026-12-27T03:00:00.000Z";
const LATER = "2026-12-27T03:01:00.000Z";
const SECRET_SENTINEL = "private fixture payload that must not escape";
const USAGE = { input_tokens: 3, cache_read_input_tokens: 7, cache_creation_input_tokens: 2, output_tokens: 4 };

function assistant(
    requestId: string,
    messageId: string,
    { row = {}, message = {} }: { row?: Record<string, unknown>; message?: Record<string, unknown> } = {}
) {
    return {
        type: "assistant",
        sessionId: SESSION,
        entrypoint: "claude-desktop",
        isSidechain: false,
        timestamp: AT,
        version: "2.1.353",
        requestId,
        ...row,
        message: {
            id: messageId,
            model: "claude-fixture",
            stop_reason: "tool_use",
            usage: USAGE,
            content: [{ type: "tool_use", name: SECRET_SENTINEL, input: { secret: SECRET_SENTINEL } }],
            ...message
        }
    };
}

function user(
    uuid: string,
    turnOrigin: string | undefined,
    { isToolResult = false, row = {} }: { isToolResult?: boolean; row?: Record<string, unknown> } = {}
) {
    return {
        type: "user",
        sessionId: SESSION,
        entrypoint: "claude-desktop",
        isSidechain: false,
        timestamp: LATER,
        version: "2.1.358",
        uuid,
        ...(turnOrigin !== undefined && { turnOrigin }),
        message: { content: isToolResult ? [{ type: "tool_result", tool_use_id: "private-tool-id", content: SECRET_SENTINEL }] : SECRET_SENTINEL },
        ...row
    };
}

function repeatedRequestFixture(): unknown[] {
    const rows: unknown[] = [];
    for (let index = 0; index < 851; index += 1) {
        // 545 repeated identities, largest multiplicity 6; exactly 1,699
        // assistant rows, matching the observed source's duplication pattern.
        const copies = index === 0 ? 6 : index <= 299 ? 3 : index < 545 ? 2 : 1;
        const isError = index >= 848;
        const row = assistant(`private-request-${index}`, `private-message-${index}`, {
            row: { ...(isError && { isApiErrorMessage: true }), ...(index < 57 && { clientPlatform: "desktop_app" }) },
            message: isError
                ? {
                      stop_reason: "stop_sequence",
                      usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }
                  }
                : { stop_reason: index < 785 ? "tool_use" : "end_turn" }
        });
        for (let copy = 0; copy < copies; copy += 1) rows.push({ ...row, uuid: `assistant-block-${index}-${copy}` });
    }
    return rows;
}
function userEventFixture(): unknown[] {
    const rows: unknown[] = [];
    for (let index = 0; index < 910; index += 1) rows.push(user(`tool-${index}`, undefined, { isToolResult: true }));
    for (const [origin, count] of [
        ["human", 37],
        ["host_synthetic", 24],
        ["task_notification", 9],
        ["peer", 1],
        [undefined, 3]
    ] as const) {
        for (let index = 0; index < count; index += 1) rows.push(user(`user-${origin}-${index}`, origin));
    }
    return rows;
}

test("native Desktop transcript counts exact requests despite repeated assistant blocks; user starts are separate evidence", () => {
    const rows = [...repeatedRequestFixture(), ...userEventFixture()];
    const result = summarizeClaudeNativeTranscript(rows, SESSION);
    assert.equal(nativeTranscriptEvidenceSchema.safeParse(result).success, true);
    assert.equal(result.status, "observed");
    assert.deepEqual(result.requests, {
        coverage: "observed",
        assistantRows: 1699,
        requests: 851,
        successfulRequests: 848,
        apiErrorRequests: 3,
        unknownOutcomeRequests: 0,
        repeatedRequestRows: 848,
        conflictingPairs: 0,
        unidentifiedRows: 0,
        usage: {
            coverage: "observed",
            completeRequests: 851,
            input: { observedRequests: 851, tokens: 848 * 3 },
            cacheReadInput: { observedRequests: 851, tokens: 848 * 7 },
            cacheCreationInput: { observedRequests: 851, tokens: 848 * 2 },
            output: { observedRequests: 851, tokens: 848 * 4 },
            totalTokens: 848 * 16
        }
    });
    assert.deepEqual(result.userEvents, {
        coverage: "observed",
        userRows: 984,
        events: 984,
        repeatedUserRows: 0,
        conflictingRows: 0,
        unidentifiedRows: 0,
        toolResultContinuations: 910,
        humanStarts: 37,
        hostSyntheticStarts: 24,
        taskNotificationStarts: 9,
        peerStarts: 1,
        unknownStarts: 3
    });
    assert.deepEqual(result.host, {
        entrypoint: "claude-desktop",
        clientPlatform: "desktop_app",
        transcriptVersions: ["2.1.353", "2.1.358"],
        desktopAppVersion: null
    });
    assert.equal(result.firstRecordedAt, AT);
    assert.equal(result.lastRecordedAt, LATER);
    assert.doesNotMatch(
        JSON.stringify(result),
        /private fixture|private-request|private-message|private-tool-id|assistant-block|tool-[0-9]|user-human/u
    );
    assert.equal(nativeTranscriptEvidenceSchema.safeParse({ ...result, transcript: SECRET_SENTINEL }).success, false);
});

test("incremental transcript accumulation matches a cold fold across append batches", () => {
    const rows = [
        user("start-one", "human"),
        assistant("request-one", "message-one", {
            message: {
                stop_reason: null,
                usage: { input_tokens: USAGE.input_tokens },
                content: [{ type: "tool_use", id: "tool-read", name: "Read", input: { path: SECRET_SENTINEL } }]
            }
        }),
        assistant("request-one", "message-one", {
            message: {
                stop_reason: "tool_use",
                usage: USAGE,
                content: [
                    { type: "tool_use", id: "tool-read", name: "Read", input: { path: SECRET_SENTINEL } },
                    { type: "tool_use", id: "tool-shell", name: "Bash", input: { command: SECRET_SENTINEL } }
                ]
            }
        }),
        user("tool-result-one", "human", { isToolResult: true }),
        assistant("request-two", "message-two"),
        user("start-two", "host_synthetic")
    ];
    const accumulator = new ClaudeNativeTranscriptAccumulator(SESSION);
    accumulator.appendMany(rows.slice(0, 2));
    const partial = accumulator.summarize(false);
    assert.equal(partial.status, "partial");
    assert.equal(partial.requests?.requests, 1);
    assert.equal(partial.requests?.usage.totalTokens, null);

    accumulator.appendMany(rows.slice(2, 4));
    assert.equal(accumulator.summarize(false).requests?.repeatedRequestRows, 1);
    accumulator.appendMany(rows.slice(4));
    const incremental = accumulator.summarize();
    const cold = summarizeClaudeNativeTranscript(rows, SESSION);
    assert.deepEqual(incremental, cold);
    assert.equal(incremental.requests?.usage.totalTokens, 2 * (3 + 7 + 2 + 4));
    assert.doesNotMatch(JSON.stringify(incremental), /private fixture|message-one|request-one|tool-read|tool-shell/u);
});

test("conflicting request/message identities, token totals, and terminal evidence are omitted, never summed or arbitrarily selected", () => {
    const rows = [
        assistant("same-request", "same-message"),
        assistant("same-request", "same-message", { row: {}, message: { usage: { ...USAGE, output_tokens: 9 } } }),
        assistant("one-to-many", "first"),
        assistant("one-to-many", "second"),
        assistant("first-to-one", "many-to-one"),
        assistant("second-to-one", "many-to-one"),
        assistant("outcome", "outcome-message"),
        assistant("outcome", "outcome-message", { row: { isApiErrorMessage: true } }),
        assistant("valid", "valid-message", { row: {}, message: { stop_reason: null, usage: { input_tokens: 3 } } }),
        assistant("valid", "valid-message")
    ];
    const result = summarizeClaudeNativeTranscript(rows, SESSION);
    assert.equal(result.status, "partial");
    assert.equal(result.requests?.coverage, "partial");
    assert.equal(result.requests?.conflictingPairs, 6);
    assert.equal(result.requests?.repeatedRequestRows, 3);
    assert.equal(result.requests?.requests, 1);
    assert.equal(result.requests?.successfulRequests, 1);
    assert.equal(result.requests?.usage.coverage, "partial");
    assert.equal(result.requests?.usage.totalTokens, null);
    assert.deepEqual(result.requests?.usage.input, { observedRequests: 1, tokens: 3 });
    assert.deepEqual(result.requests?.usage.output, { observedRequests: 1, tokens: 4 });
    assert.equal(result.userEvents?.coverage, "observed");
});

test("missing usage is unknown, explicit zero is observed, and tool results do not become human starts", () => {
    const result = summarizeClaudeNativeTranscript(
        [
            assistant("zero", "zero-message", { row: {}, message: { stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } }),
            assistant("unknown", "unknown-message", { row: {}, message: { stop_reason: null, usage: undefined } }),
            user("tool-human", "human", { isToolResult: true }),
            user("human", "human"),
            user("human", "human"),
            user("conflict", "human"),
            user("conflict", "host_synthetic"),
            user("missing", undefined),
            user("", "human")
        ],
        SESSION
    );
    assert.equal(result.requests?.coverage, "observed");
    assert.equal(result.requests?.unknownOutcomeRequests, 2);
    assert.equal(result.requests?.usage.coverage, "partial");
    assert.deepEqual(result.requests?.usage.input, { observedRequests: 1, tokens: 0 });
    assert.deepEqual(result.requests?.usage.cacheReadInput, { observedRequests: 0, tokens: null });
    assert.equal(result.requests?.usage.totalTokens, null);
    assert.deepEqual(result.userEvents, {
        coverage: "partial",
        userRows: 7,
        events: 3,
        repeatedUserRows: 2,
        conflictingRows: 1,
        unidentifiedRows: 1,
        toolResultContinuations: 1,
        humanStarts: 1,
        hostSyntheticStarts: 0,
        taskNotificationStarts: 0,
        peerStarts: 0,
        unknownStarts: 1
    });
});

test("foreign session, non-Desktop source, malformed and bounded partial scans never invent observations", () => {
    const foreign = assistant("foreign", "foreign-message", { row: { sessionId: OTHER_SESSION } });
    const otherClient = assistant("other-client", "other-message", { row: { entrypoint: "cli" } });
    const unavailable = summarizeClaudeNativeTranscript([foreign, otherClient], SESSION);
    assert.equal(unavailable.status, "unavailable");
    assert.equal(unavailable.requests, null);
    assert.equal(unavailable.userEvents, null);
    assert.equal(unavailable.host, null);
    assert.equal(summarizeClaudeNativeTranscript([assistant("a", "b")], "../untrusted").status, "unavailable");
    const partial = summarizeClaudeNativeTranscript(
        [foreign, null, { type: "progress", content: SECRET_SENTINEL }, otherClient, assistant("a", "b")],
        SESSION,
        false
    );
    assert.equal(partial.status, "partial");
    assert.equal(partial.requests?.requests, 1);
    assert.equal(partial.requests?.usage.totalTokens, null);
    assert.equal(partial.userEvents?.coverage, "partial");
    assert.equal(partial.host?.clientPlatform, null);
    assert.equal(partial.host?.desktopAppVersion, null);
    assert.doesNotMatch(JSON.stringify(partial), /foreign|private fixture/u);
});

test("native evidence read has a hard row cap and cannot overflow safe usage totals", () => {
    const row = assistant("bounded", "bounded-message");
    let consumed = 0;
    function* unbounded() {
        while (true) {
            consumed += 1;
            yield row;
        }
    }
    const bounded = summarizeClaudeNativeTranscript(unbounded(), SESSION);
    assert.equal(consumed, MAX_NATIVE_TRANSCRIPT_ROWS + 1);
    assert.equal(bounded.status, "partial");
    assert.equal(bounded.requests?.assistantRows, MAX_NATIVE_TRANSCRIPT_ROWS);
    assert.equal(bounded.requests?.requests, 1);
    const oversized = summarizeClaudeNativeTranscript(
        [
            assistant("overflow-a", "a", { row: {}, message: { usage: { ...USAGE, input_tokens: Number.MAX_SAFE_INTEGER } } }),
            assistant("overflow-b", "b")
        ],
        SESSION
    );
    assert.equal(oversized.requests?.usage.input.tokens, null);
    assert.equal(oversized.requests?.usage.input.observedRequests, 2);
    assert.equal(oversized.requests?.usage.coverage, "partial");
    assert.equal(oversized.requests?.usage.totalTokens, null);
});

test("same-session sidechain or agent evidence and absent main-chain provenance are excluded", () => {
    const side = assistant("side", "side-message", { row: { isSidechain: true } });
    const agent = assistant("agent", "agent-message", { row: { agentId: "private-agent-id" } });
    const unknown = user("unknown", "human", { isToolResult: false, row: { isSidechain: undefined } });
    assert.equal(summarizeClaudeNativeTranscript([side, agent, unknown], SESSION).status, "unavailable");
    const mixed = summarizeClaudeNativeTranscript([side, agent, unknown, assistant("root", "root-message"), user("root-user", "human")], SESSION);
    assert.equal(mixed.status, "partial");
    assert.equal(mixed.requests?.requests, 1);
    assert.equal(mixed.userEvents?.humanStarts, 1);
    assert.equal(mixed.requests?.usage.totalTokens, null);
});

test("terminating provider responses are not inferred human completions", () => {
    const rows = ["tool_use", "end_turn", "max_tokens", "refusal", "pause_turn", "stop_sequence"].map((reason, index) =>
        assistant(`request-${index}`, `message-${index}`, { message: { stop_reason: reason } })
    );
    const result = summarizeClaudeNativeTranscript(rows, SESSION);
    assert.equal(result.requests?.successfulRequests, 6);
    assert.equal(result.userEvents?.events, 0);
    assert.equal(result.userEvents?.humanStarts, 0);
});

test("non-ISO timestamps and malformed records do not invent time or full coverage", () => {
    const result = summarizeClaudeNativeTranscript(
        [assistant("bad-time", "bad-message", { row: { timestamp: "1" } }), { sessionId: SESSION, message: {} }],
        SESSION
    );
    assert.equal(result.status, "partial");
    assert.equal(result.firstRecordedAt, null);
    assert.equal(result.lastRecordedAt, null);
    assert.equal(result.requests?.requests, 1);
    assert.equal(result.requests?.usage.totalTokens, null);
    assert.equal(nativeTranscriptEvidenceSchema.safeParse(result).success, true);
});

test("public evidence schema rejects impossible observed, token and event totals", () => {
    const result = summarizeClaudeNativeTranscript([assistant("valid", "valid-message"), user("human", "human")], SESSION);
    assert.ok(result.requests && result.userEvents && result.turns);
    const requests = result.requests;
    const turns = result.turns;
    const firstSegment = turns.segments[0];
    assert.ok(firstSegment);
    assert.equal(nativeTranscriptEvidenceSchema.safeParse(result).success, true);
    for (const invalid of [
        { ...result, status: "unavailable" },
        { ...result, requests: null },
        { ...result, turns: null },
        { ...result, requests: { ...requests, requests: 0 } },
        { ...result, requests: { ...requests, usage: { ...requests.usage, totalTokens: 0 } } },
        { ...result, requests: { ...requests, usage: { ...requests.usage, input: { observedRequests: 0, tokens: 3 } } } },
        { ...result, userEvents: { ...result.userEvents, humanStarts: 0 } },
        { ...result, turns: { ...turns, coverage: "observed" } },
        { ...result, turns: { ...turns, segments: [{ ...firstSegment, boundary: "completed" }] } },
        { ...result, turns: { ...turns, segments: [{ ...firstSegment, boundary: "ended_by_next_start" }] } },
        {
            ...result,
            turns: {
                ...turns,
                segments: [
                    {
                        ...firstSegment,
                        operations: {
                            ...firstSegment.operations,
                            byCategory: { ...firstSegment.operations.byCategory, Bash: 1 }
                        }
                    }
                ]
            }
        }
    ]) {
        assert.equal(nativeTranscriptEvidenceSchema.safeParse(invalid).success, false);
    }
});

test("transcript and standalone turn schemas enforce the same segment invariants", () => {
    const evidence = summarizeClaudeNativeTranscript([user("human", "human"), assistant("request", "message")], SESSION);
    assert.ok(evidence.turns);
    const turns = evidence.turns;
    const segment = turns.segments[0];
    assert.ok(segment);
    assert.equal(nativeTranscriptEvidenceSchema.safeParse(evidence).success, true);
    assert.equal(standaloneNativeTranscriptTurnsEvidenceSchema.safeParse(turns).success, true);

    for (const invalidSegment of [
        { ...segment, index: 1 },
        { ...segment, boundary: "ended_by_next_start" },
        { ...segment, firstRequestAt: LATER, lastRequestAt: AT },
        { ...segment, models: ["duplicate", "duplicate"] },
        { ...segment, successfulRequests: segment.successfulRequests + 1 }
    ]) {
        const invalidTurns = { ...turns, segments: [invalidSegment] };
        assert.equal(nativeTranscriptEvidenceSchema.safeParse({ ...evidence, turns: invalidTurns }).success, false);
        assert.equal(standaloneNativeTranscriptTurnsEvidenceSchema.safeParse(invalidTurns).success, false);
    }
});

test("per-turn segments derive strictly from explicit user starts with redacted operations, timing, models, and source-confirmed provider", () => {
    const t0 = "2026-12-27T03:00:00.000Z";
    const t1 = "2026-12-27T03:00:05.000Z";
    const t2 = "2026-12-27T03:00:12.000Z";
    const t3 = "2026-12-27T03:01:00.000Z";
    const t4 = "2026-12-27T03:01:10.000Z";
    const t5 = "2026-12-27T03:02:00.000Z";
    const t6 = "2026-12-27T03:03:00.000Z";
    const t7 = "2026-12-27T03:04:00.000Z";
    const rows = [
        user("start-human-1", "human", { row: { timestamp: t0 } }),
        // Repeated streaming rows for req-1/msg-1 share toolu_read_1 and add toolu_mcp_1.
        assistant("req-1", "msg-1", {
            row: { timestamp: t1 },
            message: {
                model: "claude-sonnet-4-6",
                stop_reason: null,
                usage: { input_tokens: 10 },
                content: [{ type: "tool_use", id: "toolu_read_1", name: "Read", input: { file_path: SECRET_SENTINEL } }]
            }
        }),
        assistant("req-1", "msg-1", {
            row: { timestamp: t2 },
            message: {
                model: "claude-sonnet-4-6",
                stop_reason: "tool_use",
                usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 5, output_tokens: 15 },
                content: [
                    { type: "tool_use", id: "toolu_read_1", name: "Read", input: { file_path: SECRET_SENTINEL } },
                    { type: "tool_use", id: "toolu_mcp_1", name: "mcp__secret_server__secret_tool", input: { token: SECRET_SENTINEL } }
                ]
            }
        }),
        // Tool result continuation stays in turn 0 and does not start a new turn.
        user("tool-result-1", "human", { isToolResult: true, row: { timestamp: t2 } }),
        assistant("req-2", "msg-2", {
            row: { timestamp: t2 },
            message: {
                model: "claude-opus-4-6",
                stop_reason: "end_turn",
                usage: { input_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 8 },
                content: [{ type: "tool_use", id: "toolu_bash_1", name: "Bash", input: { command: SECRET_SENTINEL } }]
            }
        }),
        // Adjacent turns across all non-human origins.
        user("start-host-2", "host_synthetic", { row: { timestamp: t3 } }),
        assistant("req-3", "msg-3", {
            row: { timestamp: t4, provider: "anthropic" },
            message: {
                model: "claude-sonnet-4-6",
                stop_reason: "end_turn",
                usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
                content: [{ type: "tool_use", id: "toolu_custom_1", name: "CustomPrivateTool", input: { arg: SECRET_SENTINEL } }]
            }
        }),
        user("start-task-3", "task_notification", { row: { timestamp: t5 } }),
        user("start-peer-4", "peer", { row: { timestamp: t6 } }),
        user("start-unknown-5", undefined, { row: { timestamp: t7 } })
    ];

    const result = summarizeClaudeNativeTranscript(rows, SESSION);
    assert.equal(nativeTranscriptEvidenceSchema.safeParse(result).success, true);
    assert.equal(result.status, "observed");
    assert.ok(result.turns);
    assert.equal(result.turns.coverage, "observed");
    assert.equal(result.turns.totalStarts, 5);
    assert.equal(result.turns.truncated, false);
    assert.equal(result.turns.unattributedRequests, 0);
    assert.equal(result.turns.segments.length, 5);

    const [turn0, turn1, turn2, turn3, turn4] = result.turns.segments;
    assert.ok(turn0 && turn1 && turn2 && turn3 && turn4);

    assert.equal(turn0.index, 0);
    assert.equal(turn0.origin, "human");
    assert.equal(turn0.boundary, "ended_by_next_start");
    assert.equal(turn0.startedAt, t0);
    assert.equal(turn0.firstRequestAt, t1);
    assert.equal(turn0.lastRequestAt, t2);
    assert.equal(turn0.provider, null);
    assert.deepEqual(turn0.models, ["claude-sonnet-4-6", "claude-opus-4-6"]);
    assert.equal(turn0.requests, 2);
    assert.equal(turn0.successfulRequests, 2);
    assert.equal(turn0.usage.coverage, "observed");
    assert.equal(turn0.usage.totalTokens, 60);
    assert.deepEqual(turn0.operations, {
        coverage: "observed",
        totalOperations: 3,
        conflictingOperations: 0,
        unidentifiedOperations: 0,
        byCategory: {
            file_read: 1,
            file_write: 0,
            shell: 1,
            search: 0,
            web: 0,
            mcp: 1,
            agent: 0,
            planning: 0,
            other: 0
        }
    });

    // Explicit-zero tokens stay observed (0) and source-confirmed provider is retained.
    assert.equal(turn1.origin, "host_synthetic");
    assert.equal(turn1.boundary, "ended_by_next_start");
    assert.equal(turn1.provider, "anthropic");
    assert.equal(turn1.usage.coverage, "observed");
    assert.equal(turn1.usage.totalTokens, 0);
    assert.equal(turn1.operations.byCategory.other, 1);

    assert.equal(turn2.origin, "task_notification");
    assert.equal(turn2.boundary, "ended_by_next_start");
    assert.equal(turn2.requests, 0);
    assert.equal(turn2.usage.coverage, "unavailable");
    assert.equal(turn2.usage.totalTokens, null);

    assert.equal(turn3.origin, "peer");
    assert.equal(turn3.boundary, "ended_by_next_start");

    assert.equal(turn4.origin, "unknown");
    assert.equal(turn4.boundary, "open");

    const serialized = JSON.stringify(result);
    assert.doesNotMatch(
        serialized,
        /private fixture|toolu_read_1|toolu_mcp_1|toolu_bash_1|toolu_custom_1|secret_server|secret_tool|CustomPrivateTool|start-human-1|req-1|msg-1/u
    );
});

test("stop_reason end_turn never marks a human turn completed; incomplete scans mark final boundary unknown", () => {
    const complete = summarizeClaudeNativeTranscript(
        [
            user("human-open", "human"),
            assistant("req-end", "msg-end", {
                message: {
                    stop_reason: "end_turn",
                    content: [{ type: "tool_use", id: "toolu_grep_1", name: "Grep", input: { pattern: SECRET_SENTINEL } }]
                }
            })
        ],
        SESSION,
        true
    );
    assert.equal(nativeTranscriptEvidenceSchema.safeParse(complete).success, true);
    assert.equal(complete.turns?.coverage, "observed");
    assert.equal(complete.turns?.segments[0]?.boundary, "open");
    assert.equal(complete.turns?.segments[0]?.successfulRequests, 1);

    const incomplete = summarizeClaudeNativeTranscript(
        [
            user("human-incomplete", "human"),
            assistant("req-end-2", "msg-end-2", {
                message: {
                    stop_reason: "end_turn",
                    content: [{ type: "tool_use", id: "toolu_grep_2", name: "Grep", input: { pattern: SECRET_SENTINEL } }]
                }
            })
        ],
        SESSION,
        false
    );
    assert.equal(nativeTranscriptEvidenceSchema.safeParse(incomplete).success, true);
    assert.equal(incomplete.status, "partial");
    assert.equal(incomplete.turns?.coverage, "partial");
    assert.equal(incomplete.turns?.segments[0]?.boundary, "unknown");
    assert.equal(incomplete.turns?.segments[0]?.usage.coverage, "partial");
    assert.equal(incomplete.turns?.segments[0]?.usage.totalTokens, null);
    assert.equal(incomplete.turns?.segments[0]?.operations.coverage, "partial");
});

test("conflicting and unidentified tool_use IDs, partial/missing tokens, and pre-start requests mark turn coverage partial", () => {
    const rows = [
        // Pre-start request must remain unattributed rather than inventing a turn start.
        assistant("pre-req", "pre-msg", { message: { content: [] } }),
        user("turn-conflict", "human"),
        assistant("req-a", "msg-a", {
            message: {
                usage: { input_tokens: 5 },
                content: [
                    { type: "tool_use", id: "toolu_conflict", name: "Read", input: {} },
                    { type: "tool_use", id: "toolu_ok", name: "Edit", input: {} },
                    { type: "tool_use", name: "Bash", input: {} }
                ]
            }
        }),
        assistant("req-a", "msg-a", {
            message: {
                usage: { input_tokens: 5 },
                content: [{ type: "tool_use", id: "toolu_conflict", name: "Bash", input: {} }]
            }
        }),
        user("turn-missing-usage", "host_synthetic"),
        assistant("req-b", "msg-b", {
            message: {
                usage: undefined,
                content: [{ type: "tool_use", id: "toolu_web", name: "WebFetch", input: {} }]
            }
        })
    ];
    const result = summarizeClaudeNativeTranscript(rows, SESSION);
    assert.equal(nativeTranscriptEvidenceSchema.safeParse(result).success, true);
    assert.equal(result.turns?.coverage, "partial");
    assert.equal(result.turns?.unattributedRequests, 1);
    const [seg0, seg1] = result.turns?.segments ?? [];
    assert.ok(seg0 && seg1);
    assert.equal(seg0.usage.coverage, "partial");
    assert.equal(seg0.usage.totalTokens, null);
    assert.equal(seg0.operations.coverage, "partial");
    assert.equal(seg0.operations.totalOperations, 1);
    assert.equal(seg0.operations.byCategory.file_write, 1);
    assert.equal(seg0.operations.conflictingOperations, 1);
    assert.equal(seg0.operations.unidentifiedOperations, 1);
    assert.equal(seg1.usage.coverage, "unavailable");
    assert.equal(seg1.usage.totalTokens, null);
    assert.equal(seg1.operations.coverage, "observed");
    assert.equal(seg1.operations.byCategory.web, 1);
    assert.doesNotMatch(JSON.stringify(result), /toolu_conflict|toolu_ok|toolu_web/u);
});

test("turn segments enforce MAX_NATIVE_TRANSCRIPT_TURNS truncation with explicit ended_by_next_start boundary", () => {
    const rows: unknown[] = [];
    for (let index = 0; index < MAX_NATIVE_TRANSCRIPT_TURNS + 3; index += 1) {
        rows.push(user(`turn-${index}`, "human"));
    }
    const result = summarizeClaudeNativeTranscript(rows, SESSION);
    assert.equal(nativeTranscriptEvidenceSchema.safeParse(result).success, true);
    assert.equal(result.turns?.totalStarts, MAX_NATIVE_TRANSCRIPT_TURNS + 3);
    assert.equal(result.turns?.truncated, true);
    assert.equal(result.turns?.coverage, "partial");
    assert.equal(result.turns?.segments.length, MAX_NATIVE_TRANSCRIPT_TURNS);
    assert.equal(result.turns?.segments.at(-1)?.boundary, "ended_by_next_start");
});
