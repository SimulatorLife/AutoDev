import assert from "node:assert/strict";
import test from "node:test";

import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { classifyGoalCommandResult, type GoalCommandEvidenceOutcome, isTaskPinActiveWork } from "../src/mcp/chatgpt-backend-pool-attribution.ts";
import {
    hostedCommandOutcome,
    hostedCommandSettledReceiptResult,
    hostedCommandSettledResultResponse
} from "../src/mcp/chatgpt-backend-pool-hosted-command.ts";
import { type CommandResult, commandResultSchema } from "../src/mcp/commands-catalogue.ts";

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
        [{ ...succeeded, status: "settled", exitCode: null }, false, "unknown"],
        [null, false, "unknown"],
        [succeeded, true, "unknown"]
    ];

    for (const [command, hasToolError, expected] of cases) {
        assert.equal(classifyGoalCommandResult("test", command, hasToolError), expected);
    }
    assert.equal(classifyGoalCommandResult("format_check", { ...succeeded, status: "failed", exitCode: 2 }, true), "unavailable");
    assert.equal(classifyGoalCommandResult("format_check", { ...succeeded, status: "failed", exitCode: 1 }, true), "failed");
});

test("terminal task pins do not hold active work after command settlement", () => {
    const goalCommand = {
        attempt: { expectedGoalId: "goal-1", startedAt: "2026-12-27T00:00:00.000Z" },
        scope: { conversationKey: "conversation", role: "worker", workspace: "/workspace", session: "session" },
        isGoalWorkspaceRoot: true
    };
    assert.equal(isTaskPinActiveWork({ status: "working", goalCommand }), true);
    assert.equal(isTaskPinActiveWork({ status: "terminal_unknown", goalCommand }), true);
    for (const status of ["completed", "failed", "cancelled"] as const) {
        assert.equal(isTaskPinActiveWork({ status, goalCommand }), false);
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

test("recovered hosted command results preserve authoritative terminal evidence", () => {
    const taskId = "task-native-123";
    const submissionKey = "sub-key-1";
    const createdAt = 1_700_000_000_000;
    const result = {
        isError: true,
        content: [{ type: "text" as const, text: "native terminal result" }],
        structuredContent: {
            ...succeeded,
            status: "failed" as const,
            exitCode: 23,
            durationMs: 412,
            stdout: "captured stdout",
            stderr: "captured stderr",
            outputTruncated: true,
            inputFreshness: "unverified" as const,
            cleanupVerified: false,
            workspaceMayHaveChanged: true
        },
        _meta: { nativeEvidence: "preserved" }
    };
    const response = hostedCommandSettledResultResponse(7, result, { status: "settled", taskId, createdAt }, submissionKey);
    const delivered = hostedCommandOutcome(response);
    const callToolResult = CallToolResultSchema.parse(delivered.result);
    const structured = commandResultSchema.parse(callToolResult.structuredContent);

    assert.equal(delivered.id, 7);
    assert.equal(callToolResult.isError, false);
    assert.deepEqual(structured, { ...result.structuredContent, executionId: taskId });
    assert.deepEqual(callToolResult._meta?.nativeEvidence, "preserved");
    const hostedMeta = callToolResult._meta?.["autodev/hosted-command"] as {
        status?: string;
        taskId?: string;
        idempotencyKey?: string;
        createdAt?: number;
        elapsedMs?: number;
    };
    assert.deepEqual(
        { status: hostedMeta.status, taskId: hostedMeta.taskId, idempotencyKey: hostedMeta.idempotencyKey, createdAt: hostedMeta.createdAt },
        { status: "settled", taskId, idempotencyKey: submissionKey, createdAt }
    );
    assert.ok(typeof hostedMeta.elapsedMs === "number" && hostedMeta.elapsedMs >= 0);
});

test("hosted settled resubmission receipts are schema-valid, truthful, and omit terminal outcomes", () => {
    const createdAt = 1_700_000_000_000;
    const cases = [
        { flags: {}, expectedDetail: /has already settled/u },
        { flags: { notAdmitted: true as const }, expectedDetail: /did not start before native admission/u },
        { flags: { uncertain: true as const }, expectedDetail: /ended with an uncertain outcome/u },
        { flags: { resultExpired: true as const }, expectedDetail: /terminal result expired/u }
    ] as const;

    for (const { flags, expectedDetail } of cases) {
        const receipt = hostedCommandSettledReceiptResult("test", "sub-key-1", { status: "settled", taskId: "task-123", createdAt }, 4200.6, flags);
        const callToolResult = CallToolResultSchema.parse(receipt);
        const structured = commandResultSchema.parse(callToolResult.structuredContent);

        assert.equal(callToolResult.isError, undefined);
        assert.deepEqual(structured, {
            commandId: "test",
            status: "settled",
            exitCode: null,
            durationMs: 4201,
            stdout: "",
            stderr: "",
            outputTruncated: false,
            ...("resultExpired" in flags && flags.resultExpired && { resultExpired: true }),
            ...("uncertain" in flags && flags.uncertain && { uncertain: true }),
            executionId: "task-123"
        });
        assert.equal(structured.cleanupVerified, undefined);
        assert.equal(structured.settledAt, undefined);
        assert.equal(structured.inputFreshness, undefined);
        assert.equal(structured.workspaceMayHaveChanged, undefined);
        assert.deepEqual(callToolResult._meta?.["autodev/hosted-command"], {
            status: "settled",
            taskId: "task-123",
            idempotencyKey: "sub-key-1",
            createdAt,
            elapsedMs: 4201
        });
        const text = callToolResult.content[0]?.type === "text" ? callToolResult.content[0].text : "";
        assert.match(text, expectedDetail);
        assert.match(text, /task-123/u);
        assert.match(text, /"sub-key-1"/u);
        if ("resultExpired" in flags && flags.resultExpired) {
            assert.match(text, /result is no longer available and no second run was started/u);
            assert.match(text, /new idempotencyKey/u);
        } else {
            assert.match(text, /execution_result or tasks\/result/u);
        }

        const envelope = { jsonrpc: "2.0", id: 7, result: receipt };
        assert.equal(hostedCommandOutcome(envelope), envelope);
    }
});
