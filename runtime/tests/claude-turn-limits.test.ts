import assert from "node:assert/strict";
import test from "node:test";

import { RequestError } from "@agentclientprotocol/sdk";

import { ProviderCooldowns } from "../src/router/cooldown/index.ts";
import { acpPromptFailure, turnFailureClass } from "../src/xacpx/acp-errors.ts";

const SENTENCE = "You've hit your 5-hour limit · resets 4am (America/New_York)";
const RESETS_AT = "2027-01-01T09:00:00.000Z";

/**
The error the pinned Claude adapter ends a turn with: the CLI's sentence, and
the limit it met as data.
*/
function claudeLimitError(rateLimit?: Record<string, unknown>): RequestError {
    return new RequestError(-32_603, `Internal error: ${SENTENCE}`, { errorKind: "rate_limit", ...(rateLimit && { rateLimit }) });
}

function rejectedWindow(rateLimitType: string): RequestError {
    return claudeLimitError({ status: "rejected", rateLimitType, resetsAt: Date.parse(RESETS_AT) / 1000 });
}

test("a used-up Claude window holds the provider until the reset Claude states", () => {
    for (const [window, limitClass] of [
        ["five_hour", "session_limit"],
        ["seven_day", "quota_exhausted"],
        ["overage", "quota_exhausted"]
    ] as const) {
        const failure = acpPromptFailure("claude", rejectedWindow(window), "work so far", "claude");
        assert.equal(failure.message, SENTENCE);
        assert.equal(failure.partialOutput, "work so far");
        assert.deepEqual(failure.limit, { limitClass, limitType: window, resetsAt: RESETS_AT, source: "reported" });
        const failureClass = turnFailureClass(failure.failureClass, failure.limit);
        assert.equal(failureClass, limitClass);

        const now = Date.parse("2027-01-01T07:27:41.000Z");
        const held = new ProviderCooldowns().cooldownProvider("claude", {
            now,
            failureClass,
            resetsAt: failure.limit?.resetsAt ?? null,
            structured: failure.limit?.source === "reported"
        });
        assert.equal(held.kind, "hard");
        assert.ok(held.cooldownUntil >= Date.parse(RESETS_AT), "no task is sent to Claude before its limit resets");
    }
});

test("a limit on one Claude model family holds the model, not the provider", () => {
    const failure = acpPromptFailure("claude", rejectedWindow("seven_day_opus"), "", "claude");
    assert.equal(turnFailureClass(failure.failureClass, failure.limit), "model_unavailable");
});

test("a Claude rate limit without a refused window is a short one", () => {
    for (const error of [claudeLimitError(), claudeLimitError({ status: "allowed_warning", rateLimitType: "five_hour", resetsAt: 1_798_794_000 })]) {
        const failure = acpPromptFailure("claude", error, "", "claude");
        assert.equal(turnFailureClass(failure.failureClass, failure.limit), "throttled");
        assert.equal(failure.limit?.resetsAt, null);
    }
});
