import assert from "node:assert/strict";
import test from "node:test";

import { classifyGoalCommandResult, type GoalCommandEvidenceOutcome } from "../src/mcp/chatgpt-backend-pool.ts";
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
    workspaceRevision: "a".repeat(64),
    cleanupVerified: true
};

test("goal command results keep process, freshness, and infrastructure outcomes distinct", () => {
    const cases: readonly [CommandResult | null, boolean, GoalCommandEvidenceOutcome][] = [
        [succeeded, false, "passed"],
        [{ ...succeeded, inputFreshness: "changed" }, false, "unavailable"],
        [{ ...succeeded, inputFreshness: "unverified" }, false, "unavailable"],
        [{ ...succeeded, inputFreshness: undefined }, false, "unavailable"],
        [{ ...succeeded, workspaceRevision: undefined }, false, "unavailable"],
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
        [null, false, "unknown"],
        [succeeded, true, "unknown"]
    ];

    for (const [command, hasToolError, expected] of cases) {
        assert.equal(classifyGoalCommandResult(command, hasToolError), expected);
    }
});
