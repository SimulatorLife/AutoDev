import assert from "node:assert/strict";
import test from "node:test";

import { classifyOpencliFailure } from "../src/providers/opencli-readiness.ts";
import { OpencliCommandError } from "../src/providers/opencli-turn.ts";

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
});
