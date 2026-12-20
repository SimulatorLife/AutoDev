import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { isSessionDiagnosticsReport, isSessionFleetScanResponse } from "@simulatorlife/autodev-core";

import { scanRecentSessions } from "../../src/diagnostics/fleet-scan.ts";
import { buildSessionDiagnosticsReport } from "../../src/diagnostics/session-report.ts";
import { traceThread } from "../../src/diagnostics/thread-tracer.ts";
import { rolloutLine } from "./fixture.ts";

const ORCHESTRATOR = "01b0c001-0000-7000-8000-000000000001";
/**
A coordinator handle that does not name the Codex thread that delegated
through it, as a Codex Desktop root's gateway handle does not.
*/
const COORDINATOR = "local:orchestrator:repo:OpaqueHandle0000000000";

function mcpCall(at: string, server: string, tool: string, arguments_: Record<string, unknown>, structuredContent?: unknown): string {
    return rolloutLine(at, "event_msg", {
        type: "item_completed",
        thread_id: ORCHESTRATOR,
        item: {
            type: "McpToolCall",
            id: `exec-${at}`,
            server,
            tool,
            arguments: arguments_,
            status: "completed",
            result: { content: [{ type: "text", text: "PRIVATE RESULT TEXT" }], ...(structuredContent !== undefined && { structuredContent }) }
        }
    });
}

/**
A code-mode `exec` cell whose source Codex recorded only encrypted.
*/
function encryptedExec(at: string, callId: string): string {
    return rolloutLine(at, "response_item", {
        type: "custom_tool_call",
        name: "exec",
        call_id: callId,
        status: "completed",
        encrypted_content: "gAAAAABencryptedcellsource"
    });
}

interface DelegationFixture {
    readonly home: string;
    readonly routerLog: string;
    readonly rollout: string;
    readonly cleanup: () => void;
}

function delegationFixture(): DelegationFixture {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-delegation-"));
    const day = path.join(home, "sessions", "2026", "12", "19");
    mkdirSync(day, { recursive: true });
    const rollout = path.join(day, `rollout-2026-12-19T10-00-00-${ORCHESTRATOR}.jsonl`);
    const lines = [
        rolloutLine("2026-12-19T15:00:00.000Z", "session_meta", {
            id: ORCHESTRATOR,
            session_id: ORCHESTRATOR,
            thread_source: "user",
            originator: "Codex Desktop",
            cwd: "/tmp/repo",
            timestamp: "2026-12-19T15:00:00.000Z"
        }),
        rolloutLine("2026-12-19T15:00:00.100Z", "turn_context", { model: "gpt-5.5" }),
        rolloutLine("2026-12-19T15:00:00.200Z", "event_msg", { type: "task_started", turn_id: "t-1" }),
        encryptedExec("2026-12-19T15:00:01.000Z", "call-1"),
        mcpCall("2026-12-19T15:00:01.500Z", "filesystem", "read_text_file", { path: "/tmp/repo/README.md" }),
        mcpCall("2026-12-19T15:00:01.600Z", "code-graph", "find_symbols", { query: "Report" }),
        encryptedExec("2026-12-19T15:00:02.000Z", "call-2"),
        mcpCall(
            "2026-12-19T15:00:02.500Z",
            "xacpx",
            "delegate_request",
            { targetAgent: "explorer", role: "explorer", task: "PRIVATE PROMPT" },
            { taskId: "task-explorer-001", status: "running", workerSession: "child-explorer-0001" }
        ),
        mcpCall(
            "2026-12-19T15:00:03.000Z",
            "xacpx",
            "delegate_batch",
            {
                title: "Review",
                tasks: [
                    { targetAgent: "validator", role: "validator", task: "PRIVATE PROMPT" },
                    { targetAgent: "implementer", role: "implementer", task: "PRIVATE PROMPT" }
                ]
            },
            {
                groupId: "grp-0001",
                tasks: [
                    { index: 0, taskId: "task-validator-002", status: "running" },
                    { index: 1, taskId: "task-implementer-003", status: "running" }
                ]
            }
        ),
        encryptedExec("2026-12-19T15:00:04.000Z", "call-3"),
        mcpCall(
            "2026-12-19T15:00:04.500Z",
            "xacpx",
            "task_watch",
            { taskId: "task-explorer-001" },
            { status: "timeout", task: { taskId: "task-explorer-001", role: "explorer", status: "running" } }
        ),
        mcpCall(
            "2026-12-19T15:00:05.000Z",
            "xacpx",
            "task_watch",
            { taskId: "task-explorer-001" },
            { status: "terminal", task: { taskId: "task-explorer-001", role: "explorer", status: "completed" } }
        ),
        mcpCall(
            "2026-12-19T15:00:05.500Z",
            "xacpx",
            "task_watch",
            { taskId: "task-implementer-003" },
            { status: "terminal", task: { taskId: "task-implementer-003", role: "implementer", status: "failed" } }
        ),
        rolloutLine("2026-12-19T15:00:06.000Z", "event_msg", { type: "task_complete", turn_id: "t-1", last_agent_message: "done" })
    ];
    writeFileSync(rollout, `${lines.join("\n")}\n`);

    // The coordinator holds the explorer and validator tasks, and classified
    // the validator's failure as a startup failure; the implementer
    // task's record is not retained, so its state comes from the rollout.
    // The coordinator also holds a task another session delegated.
    const name = createHash("sha256").update(COORDINATOR).digest("hex");
    const journal = path.join(home, "run", "xacpx-coordinators", name);
    mkdirSync(journal, { recursive: true, mode: 0o700 });
    const record = (taskId: string, role: string, status: string, workerSession: string, failureKind?: string) => ({
        taskId,
        ...(failureKind && { failureKind }),
        coordinatorSession: COORDINATOR,
        workerSession,
        workspace: "/tmp/repo",
        role,
        task: "PRIVATE PROMPT",
        status,
        createdAt: "2026-12-19T15:00:02.400Z",
        updatedAt: "2026-12-19T15:00:05.400Z"
    });
    writeFileSync(
        path.join(journal, "checkpoint.json"),
        JSON.stringify({
            version: 1,
            coordinatorSession: COORDINATOR,
            workspaceRoot: "/tmp/repo",
            tasks: [
                record("task-explorer-001", "explorer", "completed", "child-explorer-0001"),
                record("task-validator-002", "validator", "failed", "child-validator-0002", "startup"),
                record("task-other-session-009", "explorer", "running", "child-explorer-0009")
            ],
            groups: [],
            peers: []
        }),
        { mode: 0o600 }
    );
    return {
        home,
        routerLog: path.join(home, "missing-router.log"),
        rollout,
        cleanup: () => rmSync(home, { recursive: true, force: true })
    };
}

async function report(fixture: DelegationFixture, id: string) {
    return buildSessionDiagnosticsReport({
        id,
        codexHome: fixture.home,
        routerLog: fixture.routerLog,
        offline: true,
        includeEfficiency: false,
        includeEvents: false,
        eventsLimit: 50,
        eventsOffset: 0,
        includeItems: false,
        itemsLimit: 50,
        itemsOffset: 0
    });
}

test("MCP calls are counted from McpToolCall items when the exec cells are encrypted", () => {
    const fixture = delegationFixture();
    try {
        const trace = traceThread(fixture.rollout, { items: false });
        assert.deepEqual(trace.tools, {
            exec: 3,
            mcp__filesystem__read_text_file: 1,
            mcp__code_graph__find_symbols: 1,
            mcp__xacpx__delegate_request: 1,
            mcp__xacpx__delegate_batch: 1,
            mcp__xacpx__task_watch: 3
        });
        assert.deepEqual(trace.observedDelegations, [
            { id: "task-explorer-001", kind: "task", role: "explorer", status: "completed" },
            { id: "task-validator-002", kind: "task", role: "validator", status: "running" },
            { id: "task-implementer-003", kind: "task", role: "implementer", status: "failed" }
        ]);
        assert.doesNotMatch(JSON.stringify(trace), /PRIVATE/u);
    } finally {
        fixture.cleanup();
    }
});

test("a session report counts delegations and joins the coordinator's task records by id", async () => {
    const fixture = delegationFixture();
    try {
        const result = await report(fixture, ORCHESTRATOR);
        assert.ok(isSessionDiagnosticsReport(result));
        assert.deepEqual(result.delegation, {
            coverage: "observed",
            delegationCalls: 2,
            delegationCallsByTool: { delegate_request: 1, delegate_batch: 1 },
            taskWatchCalls: 3,
            orchestratorMcpCalls: 7,
            inlineMcpCalls: 2,
            tasks: [
                {
                    id: "task-explorer-001",
                    kind: "task",
                    role: "explorer",
                    status: "completed",
                    terminal: true,
                    statusSource: "coordinator",
                    failureKind: null
                },
                {
                    id: "task-validator-002",
                    kind: "task",
                    role: "validator",
                    status: "failed",
                    terminal: true,
                    statusSource: "coordinator",
                    failureKind: "startup"
                },
                {
                    id: "task-implementer-003",
                    kind: "task",
                    role: "implementer",
                    status: "failed",
                    terminal: true,
                    statusSource: "rollout",
                    failureKind: null
                }
            ]
        });
        // The coordinator handle names no session, so its other session's task
        // is not this session's.
        assert.deepEqual(
            result.delegatedTasks?.map((task) => task.taskId),
            ["task-explorer-001", "task-validator-002"]
        );
        assert.equal(result.aggregates.toolCallsCoverage, "observed");
        assert.equal(result.aggregates.toolCallsTotal, 10);
    } finally {
        fixture.cleanup();
    }
});

test("a session no rollout covers reports its tool calls and delegation as not covered", async () => {
    const fixture = delegationFixture();
    try {
        const result = await report(fixture, "01b0c0ff-0000-7000-8000-0000000000ff");
        assert.ok(isSessionDiagnosticsReport(result));
        assert.equal(result.aggregates.toolCallsCoverage, "not_covered");
        assert.equal(result.aggregates.toolCallsTotal, null);
        assert.deepEqual(result.delegation, {
            coverage: "not_covered",
            delegationCalls: null,
            delegationCallsByTool: {},
            taskWatchCalls: null,
            orchestratorMcpCalls: null,
            inlineMcpCalls: null,
            tasks: []
        });
    } finally {
        fixture.cleanup();
    }
});

test("the fleet scan carries each session's delegation and the fleet's totals", () => {
    const fixture = delegationFixture();
    try {
        const scan = scanRecentSessions({ codexHome: fixture.home, routerLog: fixture.routerLog, limit: 10 });
        assert.ok(isSessionFleetScanResponse(scan));
        const row = scan.sessions.find((session) => session.id === ORCHESTRATOR);
        assert.equal(row?.delegation.delegationCalls, 2);
        assert.deepEqual(
            row?.delegation.tasks.map((task) => [task.id, task.status, task.statusSource]),
            [
                ["task-explorer-001", "completed", "coordinator"],
                ["task-validator-002", "failed", "coordinator"],
                ["task-implementer-003", "failed", "rollout"]
            ]
        );
        assert.deepEqual(scan.totals.delegation, {
            sessionsObserved: 1,
            sessionsDelegating: 1,
            delegationCalls: 2,
            taskWatchCalls: 3,
            orchestratorMcpCalls: 7,
            inlineMcpCalls: 2,
            delegatedTasks: 3,
            tasksByStatus: { completed: 1, failed: 2 },
            // The implementer's failure has no coordinator record to classify it.
            failedTasksByKind: { startup: 1, unknown: 1 }
        });
    } finally {
        fixture.cleanup();
    }
});
