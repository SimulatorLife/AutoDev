import assert from "node:assert/strict";
import test from "node:test";

import { MAX_NATIVE_TRANSCRIPT_ROWS, nativeTranscriptEvidenceSchema } from "@simulatorlife/autodev-core";

import { summarizeClaudeNativeTranscript } from "../../src/diagnostics/claude-native-transcript.ts";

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
    assert.ok(result.requests && result.userEvents);
    const requests = result.requests;
    assert.equal(nativeTranscriptEvidenceSchema.safeParse(result).success, true);
    for (const invalid of [
        { ...result, status: "unavailable" },
        { ...result, requests: null },
        { ...result, requests: { ...requests, requests: 0 } },
        { ...result, requests: { ...requests, usage: { ...requests.usage, totalTokens: 0 } } },
        { ...result, requests: { ...requests, usage: { ...requests.usage, input: { observedRequests: 0, tokens: 3 } } } },
        { ...result, userEvents: { ...result.userEvents, humanStarts: 0 } }
    ]) {
        assert.equal(nativeTranscriptEvidenceSchema.safeParse(invalid).success, false);
    }
});
