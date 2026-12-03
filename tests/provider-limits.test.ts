import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
    classifyCliLimit,
    INCOMPLETE_REASON_CLIENT_DISCONNECTED,
    INCOMPLETE_REASON_INTERRUPTED,
    INCOMPLETE_REASON_PROVIDER_LIMIT,
    INCOMPLETE_REASON_TIMEOUT,
    incompleteDetails,
    isHardLimitClass,
    LIMIT_HEADER_CLASS,
    LIMIT_HEADER_RESETS_AT,
    LIMIT_HEADER_SOURCE,
    LIMIT_HEADER_TYPE,
    LIMIT_SOURCE_INFERRED,
    LIMIT_SOURCE_REPORTED,
    limitPayload,
    limitResponseHeaders,
    normalizeResetsAt,
    type ProviderLimit,
    readLimitHeaders,
    readResetAtFromHeaders,
    retryAfterSecondsFromLimit,
    terminalIncompleteEvents,
    truncationNotice
} from "@simulatorlife/autodev-runtime/shared/provider-limits";

import { normalizedSource } from "./source-text.ts";

const read = (path: string) => {
    const text = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    return path.endsWith(".ts") ? normalizedSource(text) : text;
};

test("normalizes the shapes providers actually state a reset in", () => {
    assert.equal(normalizeResetsAt(1_757_174_400), "2025-09-06T16:00:00.000Z");
    assert.equal(normalizeResetsAt(1_757_174_400_000), "2025-09-06T16:00:00.000Z");
    assert.equal(normalizeResetsAt("1757174400"), "2025-09-06T16:00:00.000Z");
    assert.equal(normalizeResetsAt("2026-09-06T15:40:00Z"), "2026-09-06T15:40:00.000Z");
    // A wrong reset time is worse than none: the router stops routing to a
    // provider until whatever it is handed, so anything unparseable is dropped
    // rather than guessed.
    for (const rubbish of ["garbage", "", null, undefined, {}, NaN]) {
        assert.equal(normalizeResetsAt(rubbish), null);
    }
});

test("a limit read out of a CLI error message is only ever inferred", () => {
    const quota = classifyCliLimit("agy exited with code 1: quota exceeded for this account");
    assert.ok(quota);
    assert.equal(quota.limitClass, "quota_exhausted");
    assert.equal(quota.source, LIMIT_SOURCE_INFERRED);

    const throttled = classifyCliLimit("copilot: 429 too many requests");
    assert.ok(throttled);
    assert.equal(throttled.limitClass, "throttled");

    const session = classifyCliLimit("session limit reached for this account");
    assert.ok(session);
    assert.equal(session.limitClass, "session_limit");

    assert.equal(classifyCliLimit("agy exited on SIGSEGV"), null);
    assert.equal(classifyCliLimit(""), null);

    // Hard classes hold a provider back for a long window, and a bridge shipping a
    // 4000-character stderr tail must never be able to trigger one. Two things
    // stop it, and both are load-bearing: a bare mention is not a match at all,
    // and even a real match is only ever `inferred`.
    assert.equal(classifyCliLimit("Traceback ... KeyError: 'quota' ... at line 22"), null);
    assert.equal(classifyCliLimit("wrote quota.json and exited"), null);
    assert.ok(isHardLimitClass(quota.limitClass));
    assert.notEqual(quota.source, LIMIT_SOURCE_REPORTED);
});

test("limit headers round-trip through the reader the router uses", () => {
    const limit: ProviderLimit = {
        limitClass: "quota_exhausted",
        limitType: "weekly",
        resetsAt: "2026-09-06T15:40:00.000Z",
        source: LIMIT_SOURCE_REPORTED
    };
    const headers = limitResponseHeaders(limit);
    assert.deepEqual(headers, {
        [LIMIT_HEADER_CLASS]: "quota_exhausted",
        [LIMIT_HEADER_TYPE]: "weekly",
        [LIMIT_HEADER_RESETS_AT]: "2026-09-06T15:40:00.000Z",
        [LIMIT_HEADER_SOURCE]: LIMIT_SOURCE_REPORTED
    });
    assert.deepEqual(readLimitHeaders(new Headers(headers)), limit);
    assert.deepEqual(limitResponseHeaders(null), {});
    assert.equal(readLimitHeaders(new Headers()), null);

    // An absent reset stays absent rather than becoming an empty header the
    // reader would have to treat as a value.
    assert.equal(LIMIT_HEADER_RESETS_AT in limitResponseHeaders({ limitClass: "throttled" }), false);
    assert.equal(retryAfterSecondsFromLimit({ limitClass: "throttled" }), null);
    assert.equal(retryAfterSecondsFromLimit(limit, Date.parse("2026-09-06T15:39:00.000Z")), 60);
});

test("a declared limit survives any header bag a pluggable fetch could produce", () => {
    // What reaches readLimitHeaders came off an injectable fetch, so it is never
    // more specific than unknown. These are the shapes that actually occur: the
    // global Headers, a plain record, and substitute implementations of the
    // Headers contract -- workerd, Bun and node-fetch v2 all look like the last
    // ones, and an `instanceof Headers` check silently read those as empty.
    const limit: ProviderLimit = {
        limitClass: "quota_exhausted",
        limitType: "weekly",
        resetsAt: "2026-09-06T15:40:00.000Z",
        source: LIMIT_SOURCE_REPORTED
    };
    const headers = limitResponseHeaders(limit);
    const backing = new Headers(headers);
    const substitute = {
        get: (name: string) => backing.get(name) ?? null,
        has: (name: string) => backing.has(name)
    };
    // A substitute whose storage is not enumerable, the way a real Headers is.
    const opaqueSubstitute = {
        get: (name: string) => backing.get(name) ?? null,
        [Symbol.toStringTag]: "Headers"
    };

    for (const [label, bag] of [
        ["global Headers", new Headers(headers)],
        ["plain record", headers],
        ["substitute { get }", substitute],
        ["substitute with opaque storage", opaqueSubstitute]
    ] as const) {
        assert.deepEqual(readLimitHeaders(bag), limit, `${label} must round-trip the declared limit`);
    }

    assert.equal(
        readLimitHeaders({ "X-AutoDev-Limit-Class": "quota_exhausted" })?.limitClass,
        "quota_exhausted",
        "a record must still match its header name case-insensitively"
    );

    // A substitute that reports nothing is a substitute, not a crash.
    assert.equal(readLimitHeaders({ get: () => null }), null);
    assert.equal(readLimitHeaders(undefined), null);
    assert.equal(readLimitHeaders(null), null);
    assert.equal(readLimitHeaders("not-headers"), null);
    assert.equal(readLimitHeaders({ get: "not-callable" }), null);
});

test("an incomplete turn carries its work, and says plainly that it is partial", () => {
    const limit: ProviderLimit = {
        limitClass: "session_limit",
        limitType: "session",
        resetsAt: "2026-09-06T15:40:00.000Z",
        source: LIMIT_SOURCE_REPORTED
    };
    const events = terminalIncompleteEvents({
        responseId: "resp_1",
        itemId: "msg_1",
        reasoningId: "rs_1",
        text: "the work so far",
        reasoningText: "thinking",
        reason: INCOMPLETE_REASON_PROVIDER_LIMIT,
        limit,
        provider: "claude"
    });
    assert.deepEqual(
        events.map(([name]) => name),
        [
            "response.output_text.delta",
            "response.reasoning_summary_text.done",
            "response.reasoning_summary_part.done",
            "response.output_item.done",
            "response.output_text.done",
            "response.content_part.done",
            "response.output_item.done",
            "response.completed"
        ]
    );
    const completed = events.at(-1)?.[1].response as {
        status: string;
        incomplete_details: Record<string, unknown>;
        output_text: string;
        output: Array<{ status: string }>;
    };
    assert.ok(completed);
    assert.equal(completed.status, "incomplete");
    assert.deepEqual(completed.incomplete_details, {
        reason: INCOMPLETE_REASON_PROVIDER_LIMIT,
        provider_limit: limitPayload(limit)
    });
    assert.match(completed.output_text, /^the work so far/);
    // A partial answer read as a complete one is worse than a failure, so the
    // notice has to be in the text a model will actually read.
    assert.match(completed.output_text, /\[Incomplete: The claude provider reached its session limit/);
    assert.match(completed.output_text, /nothing after it ran/);
    assert.match(completed.output_text, /resets at 2026-09-06T15:40:00\.000Z/);
    for (const item of completed.output) assert.equal(item.status, "incomplete");

    assert.match(truncationNotice({ reason: INCOMPLETE_REASON_TIMEOUT }), /timed out/);
    assert.match(truncationNotice({ reason: INCOMPLETE_REASON_INTERRUPTED }), /stopped unexpectedly/);
    // The new client-disconnected reason names the cause precisely so a model
    // reading the partial turn can tell that the upstream went away mid-
    // delegation rather than chase a phantom provider stall.
    const disconnectedNotice = truncationNotice({
        reason: INCOMPLETE_REASON_CLIENT_DISCONNECTED,
        provider: "antigravity"
    });
    assert.match(disconnectedNotice, /The antigravity provider was disconnected mid-delegation/);
    assert.match(disconnectedNotice, /nothing after it ran/);
    assert.deepEqual(incompleteDetails(INCOMPLETE_REASON_INTERRUPTED), {
        reason: INCOMPLETE_REASON_INTERRUPTED
    });
    assert.deepEqual(incompleteDetails(INCOMPLETE_REASON_CLIENT_DISCONNECTED), {
        reason: INCOMPLETE_REASON_CLIENT_DISCONNECTED
    });
});

test("a classified Antigravity permission denial survives the incomplete boundary", () => {
    const providerFailure = {
        code: "AGY_PERMISSION_DENIED",
        phase: "tool_permission",
        tool: "read_file"
    };
    const events = terminalIncompleteEvents({
        responseId: "resp_permission",
        itemId: "msg_permission",
        reasoningId: "rs_permission",
        text: "partial work",
        reason: INCOMPLETE_REASON_INTERRUPTED,
        provider: "antigravity",
        providerFailure
    });
    const completed = events.at(-1)?.[1].response as {
        status: string;
        incomplete_details: Record<string, unknown>;
        output_text: string;
    };

    assert.equal(completed.status, "incomplete");
    assert.deepEqual(completed.incomplete_details, {
        reason: INCOMPLETE_REASON_INTERRUPTED,
        provider_failure: providerFailure
    });
    assert.match(completed.output_text, /^partial work/);
    assert.match(completed.output_text, /read_file permission was denied in headless mode/);
    assert.match(completed.output_text, /nothing after it ran/);
    assert.doesNotMatch(completed.output_text, /stderr:|\/Users\/|settings\.json/);

    // An unclassified interruption keeps its established generic diagnosis.
    const generic = terminalIncompleteEvents({
        responseId: "resp_generic",
        itemId: "msg_generic",
        reasoningId: "rs_generic",
        reason: INCOMPLETE_REASON_INTERRUPTED,
        provider: "antigravity"
    }).at(-1)?.[1].response as { output_text: string };
    assert.match(generic.output_text, /stopped unexpectedly/);
});

test("an exhausted subscription quota is a hard limit, not a transient rate limit", () => {
    // The exact wording agy emits when the account's individual quota is spent,
    // as captured from the bridge log. The `429` in `RESOURCE_EXHAUSTED (code
    // 429)` used to carry it past the quota pattern to the rate-limit catch-all,
    // so an exhausted quota was classified `throttled`: a transient cooldown on a
    // failure streak, scoped to the whole provider instead of the exhausted model
    // family, which kept every retry aimed at a quota that had already said no.
    const limit = classifyCliLimit(
        "status ERROR; Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 33m13s.; exit code 3; stderr: error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 33m13s.",
        3
    );
    assert.equal(limit?.limitClass, "quota_exhausted");
    assert.equal(limit?.limitType, "quota");
    // `inferred` still holds: this is prose on stderr, so it picks the class and
    // the status without being able to take the provider out for the hard window.
    assert.equal(limit?.source, LIMIT_SOURCE_INFERRED);
    assert.ok(isHardLimitClass(limit?.limitClass ?? ""), "an exhausted quota is one of the classes that must not be retried into");
});

test("a bare 429 with no quota wording is still a rate limit", () => {
    // The fix must not swallow genuine throttling: widening the quota pattern is
    // only correct while an unqualified 429 still classifies as throttled.
    const limit = classifyCliLimit("upstream returned 429 Too Many Requests", 1);
    assert.equal(limit?.limitClass, "throttled");
    assert.equal(limit?.limitType, "rate");
});

test("a stated reset duration becomes the reset time it names", () => {
    const now = Date.parse("2026-10-14T14:53:09.219Z");
    const limit = classifyCliLimit("Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 24m43s.", 3, now);
    assert.equal(limit?.limitClass, "quota_exhausted");
    // Before this, `Resets in 24m43s` matched nothing at all -- the absolute
    // pattern admits no `h`/`m`/`s` and needs four characters -- so the router was
    // told only the streak, never the window the provider had just named.
    assert.equal(limit?.resetsAt, "2026-10-14T15:17:52.219Z");
    assert.equal(retryAfterSecondsFromLimit(limit, now), 1483);
});

test("reset durations parse in every unit combination agy states them in", () => {
    const now = Date.parse("2026-10-14T14:53:09.219Z");
    const cases: readonly [string, string][] = [
        ["Resets in 24m43s.", "2026-10-14T15:17:52.219Z"],
        ["Resets in 33m13s.", "2026-10-14T15:26:22.219Z"],
        ["Resets in 8h40m0s.", "2026-10-14T23:33:09.219Z"],
        ["Resets in 14h23m32s.", "2026-10-15T05:16:41.219Z"]
    ];
    for (const [stated, expected] of cases) {
        assert.equal(classifyCliLimit(`Individual quota reached. ${stated}`, 3, now)?.resetsAt, expected, stated);
    }
    // "Resets in" with no window after it states nothing, so it must not resolve
    // to the current instant -- that would cool a provider down for zero time and
    // invite the immediate retry this exists to prevent.
    assert.equal(classifyCliLimit("Individual quota reached. Resets in .", 3, now)?.resetsAt, null);
});

test("an absolute reset time still wins over a duration in the same message", () => {
    const now = Date.parse("2026-10-14T14:53:09.219Z");
    const limit = classifyCliLimit("quota exhausted; resets at 2026-10-14T18:00:00Z and in 24m43s", 3, now);
    assert.equal(limit?.resetsAt, "2026-10-14T18:00:00.000Z");
});

test("readResetAtFromHeaders reads the first value from a mixed-case header record", () => {
    const now = Date.parse("2026-10-14T14:00:00.000Z");
    assert.equal(readResetAtFromHeaders({ "Retry-After": [" 90 ", "120"] }, now), "2026-10-14T14:01:30.000Z");
    assert.equal(
        readResetAtFromHeaders(
            {
                "Retry-After": [" \t", "120"],
                "X-RateLimit-Reset-Requests": "30s"
            },
            now
        ),
        "2026-10-14T14:00:30.000Z"
    );
});

test("readResetAtFromHeaders parses Codex, Retry-After, and OpenAI rate-limit headers", () => {
    const now = Date.parse("2026-10-14T14:00:00.000Z");
    assert.equal(
        readResetAtFromHeaders(
            new Headers({
                "x-codex-primary-used-percent": "10",
                "x-codex-primary-reset-at": "1791990000",
                "x-codex-secondary-used-percent": "100",
                "x-codex-secondary-reset-at": "1792072800"
            }),
            now
        ),
        new Date(1_792_072_800 * 1000).toISOString()
    );
    assert.equal(readResetAtFromHeaders({ "x-codex-primary-reset-after-seconds": "120" }, now), "2026-10-14T14:02:00.000Z");
    assert.equal(readResetAtFromHeaders({ "retry-after": "90" }, now), "2026-10-14T14:01:30.000Z");
    assert.equal(readResetAtFromHeaders({ "x-ratelimit-reset-requests": "6m30s" }, now), "2026-10-14T14:06:30.000Z");
    assert.equal(readResetAtFromHeaders({ "x-ratelimit-reset-tokens": "500ms" }, now), "2026-10-14T14:00:00.500Z");
});
