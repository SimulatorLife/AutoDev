import assert from "node:assert/strict";
import test from "node:test";

import { hostedCommandOutcome } from "../src/mcp/chatgpt-backend-pool.ts";
import { classifyGoalCommandResult, type GoalCommandEvidenceOutcome } from "../src/mcp/chatgpt-backend-pool-attribution.ts";
import type { CommandResult } from "../src/mcp/commands-catalogue.ts";

const succeeded: CommandResult = {
    commandId: "test",
    status: "succeeded",
    exitCode: 0,
    durationMs: 1,
    stdout: "",
    stderr: "",
    outputTruncated: false,
    inputFreshness: "unchanged",
    inputRevision: "a".repeat(64),
    inputCoverage: { version: 1, roots: ["."], excluded: [] },
    cleanupVerified: true
};

test("goal command results keep process, freshness, and infrastructure outcomes distinct", () => {
    const cases: readonly [CommandResult | null, boolean, GoalCommandEvidenceOutcome][] = [
        [succeeded, false, "passed"],
        // A real pass stays a pass whatever its input freshness; freshness is
        // recorded beside it (stale or unverified) and decides whether it can
        // back a completion criterion.
        [{ ...succeeded, inputFreshness: "changed" }, false, "passed"],
        [{ ...succeeded, inputFreshness: "unverified" }, false, "passed"],
        [{ ...succeeded, inputFreshness: undefined }, false, "passed"],
        [{ ...succeeded, inputRevision: undefined }, false, "passed"],
        [{ ...succeeded, cleanupVerified: false }, false, "blocked"],
        [{ ...succeeded, status: "failed", exitCode: 2 }, false, "failed"],
        [{ ...succeeded, status: "failed", exitCode: 2 }, true, "failed"],
        [{ ...succeeded, status: "failed", exitCode: 0 }, false, "unknown"],
        [{ ...succeeded, status: "failed", exitCode: null }, false, "unknown"],
        [{ ...succeeded, status: "cancelled", exitCode: null }, false, "interrupted"],
        [{ ...succeeded, status: "timed_out", exitCode: null }, false, "blocked"],
        [{ ...succeeded, status: "output_limit", exitCode: null }, false, "blocked"],
        [{ ...succeeded, status: "startup_failure", exitCode: null }, false, "unavailable"],
        [{ ...succeeded, status: "infrastructure_error", exitCode: null }, false, "blocked"],
        [{ ...succeeded, status: "running", exitCode: null }, false, "pending"],
        [null, false, "unknown"],
        [succeeded, true, "unknown"]
    ];

    for (const [command, hasToolError, expected] of cases) {
        assert.equal(classifyGoalCommandResult(command, hasToolError), expected);
    }
});

test("hosted command results include visible status when structured output has no content", () => {
    const failed = { ...succeeded, status: "failed" as const, exitCode: 128 };
    const outcome = { jsonrpc: "2.0", id: 1, result: { isError: true, content: [], structuredContent: failed } };
    assert.deepEqual(hostedCommandOutcome(outcome), {
        ...outcome,
        result: {
            ...outcome.result,
            isError: false,
            content: [{ type: "text", text: JSON.stringify(failed) }]
        }
    });

    const succeededWithoutContent = {
        jsonrpc: "2.0",
        id: 2,
        result: { content: [], structuredContent: succeeded }
    };
    assert.deepEqual(hostedCommandOutcome(succeededWithoutContent), {
        ...succeededWithoutContent,
        result: {
            ...succeededWithoutContent.result,
            content: [{ type: "text", text: JSON.stringify(succeeded) }]
        }
    });

    const existingContent = {
        jsonrpc: "2.0",
        id: 3,
        result: {
            isError: true,
            content: [{ type: "text", text: "The command failed." }],
            structuredContent: failed
        }
    };
    assert.deepEqual(hostedCommandOutcome(existingContent), {
        ...existingContent,
        result: { ...existingContent.result, isError: false }
    });

    // Not a command outcome: an error ChatGPT must still see as one.
    const denied = { jsonrpc: "2.0", id: 4, result: { isError: true, content: [{ type: "text", text: "Role is not authorized." }] } };
    assert.equal(hostedCommandOutcome(denied), denied);
    const protocol = { jsonrpc: "2.0", id: 5, error: { code: -32_603, message: "Backend closed." } };
    assert.equal(hostedCommandOutcome(protocol), protocol);
    const malformed = {
        jsonrpc: "2.0",
        id: 6,
        result: { isError: true, content: [], structuredContent: { ...failed, status: "exploded" } }
    };
    assert.equal(hostedCommandOutcome(malformed), malformed);
});
