import assert from "node:assert/strict";
import test from "node:test";

import { classifyOpencliFailure, opencliRefusalFailureClass } from "../src/providers/opencli-readiness.ts";
import { OpencliCommandError, parseOpencliOutput } from "../src/providers/opencli-turn.ts";

test("each browser refusal is named by the part of the path that refused it", () => {
    const cases: readonly { readonly error: OpencliCommandError; readonly dimension: string; readonly code: string }[] = [
        {
            error: new OpencliCommandError("Browser Bridge not connected.", "BROWSER_UNAVAILABLE", null),
            dimension: "bridge",
            code: "BRIDGE_UNAVAILABLE"
        },
        {
            error: new OpencliCommandError("ChatGPT requires a logged-in browser session.", "AUTH_REQUIRED", null),
            dimension: "site_auth",
            code: "SITE_AUTH_REQUIRED"
        },
        {
            error: new OpencliCommandError("ChatGPT ask requires a logged-in ChatGPT session with a visible composer.", "PRE_SUBMIT_REJECTED", 1),
            dimension: "composer_model",
            code: "COMPOSER_UNAVAILABLE"
        },
        {
            error: new OpencliCommandError(
                "ChatGPT did not open the requested conversation with a visible, unique composer.",
                "PRE_SUBMIT_REJECTED",
                1
            ),
            dimension: "composer_model",
            code: "COMPOSER_UNAVAILABLE"
        },
        {
            error: new OpencliCommandError("Could not find the ChatGPT model selector in the composer.", "PRE_SUBMIT_REJECTED", 1),
            dimension: "composer_model",
            code: "MODEL_UNAVAILABLE"
        },
        {
            error: new OpencliCommandError('ChatGPT could not attach the "AutoDev" app: the composer menu did not open.', "PRE_SUBMIT_REJECTED", 1),
            dimension: "mcp_integration",
            code: "MCP_APP_UNAVAILABLE"
        },
        {
            error: new OpencliCommandError(
                'ChatGPT could not attach the "AutoDev" app: the composer menu does not offer the "AutoDev" app.',
                "PRE_SUBMIT_REJECTED",
                1
            ),
            dimension: "mcp_integration",
            code: "MCP_APP_UNAVAILABLE"
        },
        {
            error: new OpencliCommandError("ChatGPT app did not switch to AutoDev.", "PRE_SUBMIT_REJECTED", 1),
            dimension: "mcp_integration",
            code: "MCP_APP_UNAVAILABLE"
        },
        {
            error: new OpencliCommandError("workspace__set_workspace is not available to the explorer role", "COMMAND_EXEC", 1),
            dimension: "role_capability",
            code: "ROLE_CAPABILITY_UNAVAILABLE"
        }
    ];
    for (const entry of cases) {
        const readiness = classifyOpencliFailure(entry.error);
        assert.equal(readiness?.dimension, entry.dimension, entry.error.message);
        assert.equal(readiness?.code, entry.code, entry.error.message);
        assert.ok(readiness?.remedy, "every readiness refusal names the action that resolves it");
    }
});

test("a failure that is not a readiness refusal is left unclassified", () => {
    assert.equal(classifyOpencliFailure(new OpencliCommandError("opencli returned no JSON result", "INVALID_OUTPUT", 1)), null);
    assert.equal(classifyOpencliFailure(new OpencliCommandError('Gemini model "3.1-pro" is out of usage', "MODEL_LIMIT", 1)), null);
    assert.equal(classifyOpencliFailure(new Error("transport closed")), null);
    assert.equal(
        classifyOpencliFailure(new OpencliCommandError("ChatGPT composer readiness returned malformed extraction payload", "PRE_SUBMIT_REJECTED", 1)),
        null
    );
});

test("a proven refusal holds only what it was about", () => {
    const refused = (message: string) =>
        opencliRefusalFailureClass(
            new OpencliCommandError(message, "PRE_SUBMIT_REJECTED", 1, { settled: true, settlementReason: "rejected_before_start" })
        );
    for (const message of [
        "Could not focus the ChatGPT reasoning slider (slider row did not take focus).",
        "ChatGPT reasoning slider is ambiguous.",
        "ChatGPT reasoning control is ambiguous.",
        "ChatGPT returned an unknown reasoning effort.",
        "ChatGPT reasoning effort did not switch to Balanced.",
        "Could not find the ChatGPT model selector in the composer.",
        "Could not click the ChatGPT Balanced model option.",
        "ChatGPT model did not switch to Balanced.",
        "ChatGPT did not retain the requested model Balanced."
    ])
        assert.equal(refused(message), "model_unavailable", message);
    // These stop every model of the site, and none proves a cause.
    for (const message of [
        "ChatGPT ask requires a logged-in ChatGPT session with a visible composer.",
        'ChatGPT could not attach the "AutoDev" app: the composer menu did not open.',
        "ChatGPT did not retain the requested app AutoDev.",
        "ChatGPT did not open the requested conversation.",
        "ChatGPT did not open the requested conversation with a visible, unique composer."
    ])
        assert.equal(refused(message), null, message);
});

test("a browser visibility refusal is actionable but only typed pre-submit evidence changes settlement", () => {
    const message = "Native input requires a visible browser page; input was not dispatched.";
    const parse = (code: string, outcome?: string) =>
        parseOpencliOutput(JSON.stringify({ ok: false, error: { code, message, ...(outcome && { outcome }) } }), 1);
    assert.throws(
        () => parse("PRE_SUBMIT_NATIVE_INPUT_HIDDEN"),
        (error: unknown) =>
            error instanceof OpencliCommandError &&
            error.code === "NATIVE_INPUT_HIDDEN" &&
            error.settled === true &&
            error.settlementReason === "rejected_before_start" &&
            classifyOpencliFailure(error)?.code === "NATIVE_INPUT_HIDDEN" &&
            classifyOpencliFailure(error)?.dimension === "browser_visibility" &&
            opencliRefusalFailureClass(error) === "request_error"
    );
    assert.throws(
        () => parse("PRE_SUBMIT_NATIVE_INPUT_HIDDEN", "unknown"),
        (error: unknown) =>
            error instanceof OpencliCommandError &&
            error.settled === false &&
            error.settlementReason === "cleanup_unverified" &&
            opencliRefusalFailureClass(error) === null
    );
    assert.throws(
        () => parse("COMMAND_EXEC"),
        (error: unknown) =>
            error instanceof OpencliCommandError &&
            error.settlementReason === null &&
            classifyOpencliFailure(error)?.dimension === "browser_visibility" &&
            opencliRefusalFailureClass(error) === null
    );
    assert.equal(
        opencliRefusalFailureClass(
            new OpencliCommandError(message, "PRE_SUBMIT_REJECTED", 1, { settled: true, settlementReason: "rejected_before_start" })
        ),
        null,
        "generic text does not authorize narrowed failure classification"
    );
});
