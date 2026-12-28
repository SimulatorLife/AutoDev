import assert from "node:assert/strict";
import { realpathSync, rmSync } from "node:fs";
import test from "node:test";

import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { operatorRecoveryRequestSchema } from "../src/shared/xacpx-recovery-contract.ts";
import { openXacpxCoordinatorJournal } from "../src/xacpx/coordinator-journal.ts";
import {
    xacpxGroupRecordSchema,
    xacpxPeerRequestRecordSchema,
    xacpxRpcRequestSchema,
    xacpxTaskRecordSchema
} from "../src/xacpx/orchestration-contracts.ts";

/**
A task record shaped the way the orchestration IPC server produces one.
*/
function taskRecord(overrides: Record<string, unknown> = {}) {
    return {
        taskId: "task-1",
        sourceHandle: "coordinator-1",
        sourceKind: "coordinator",
        coordinatorSession: "coordinator-1",
        workerSession: "child-explorer-1",
        workspace: "workspace",
        cwd: "/tmp/workspace",
        targetAgent: "explorer",
        role: "explorer",
        task: "read the repository",
        status: "running",
        summary: "Delegated explorer task running",
        resultText: "",
        createdAt: "2026-12-01T12:00:00.000Z",
        updatedAt: "2026-12-01T12:00:00.000Z",
        eventSeq: 1,
        events: [
            {
                seq: 1,
                at: "2026-12-01T12:00:00.000Z",
                type: "created",
                status: "running",
                summary: "Delegated explorer task started"
            }
        ],
        ...overrides
    };
}

function peerRecord(overrides: Record<string, unknown> = {}) {
    return {
        requestId: "peer-1",
        originator: { alias: "lead" },
        target: { alias: "worker", workspace: "/tmp/workspace" },
        coordinator: "coordinator-1",
        task: "review the diff",
        status: "needs_confirmation",
        createdAt: "2026-12-01T12:00:00.000Z",
        updatedAt: "2026-12-01T12:00:00.000Z",
        ...overrides
    };
}

test("the shared recovery contract accepts only scoped operator requests", () => {
    const scope = {
        coordinatorSession: "coordinator-1",
        workspace: "/tmp/workspace"
    };
    const inspect = { action: "inspect", ...scope };
    const reconcile = {
        action: "reconcile",
        ...scope,
        checkpointDigest: "a".repeat(64),
        evidence: "Verified executor cleanup"
    };
    assert.deepEqual(operatorRecoveryRequestSchema.parse(inspect), inspect);
    assert.deepEqual(operatorRecoveryRequestSchema.parse(reconcile), reconcile);
    const invalid = [
        { ...inspect, workspace: "relative" },
        { ...inspect, coordinatorSession: " " },
        { ...inspect, unexpected: true },
        { ...reconcile, checkpointDigest: "wrong" },
        { ...reconcile, evidence: " " },
        { ...reconcile, action: "inspect" }
    ];
    for (const request of invalid) {
        assert.equal(operatorRecoveryRequestSchema.safeParse(request).success, false);
    }
});

test("the task record contract accepts the record the IPC server produces", () => {
    assert.equal(xacpxTaskRecordSchema.safeParse(taskRecord()).success, true);
});

test("the task record contract refuses a status outside the state machine", () => {
    assert.equal(xacpxTaskRecordSchema.safeParse(taskRecord({ status: "thinking" })).success, false);
});

test("the task record contract refuses an unknown field", () => {
    assert.equal(xacpxTaskRecordSchema.safeParse(taskRecord({ retryCount: 3 })).success, false);
});

test("the task record contract accepts a known failure kind and refuses an unknown one", () => {
    for (const failureKind of ["startup", "cleanup", "turn", "cancelled", "generation_lost"]) {
        const record = taskRecord({ status: "failed", failureKind });
        assert.equal(xacpxTaskRecordSchema.safeParse(record).success, true);
    }
    assert.equal(xacpxTaskRecordSchema.safeParse(taskRecord({ status: "failed", failureKind: "timeout" })).success, false);
});

test("the task record contract allows structured verdict only on completed validator tasks", () => {
    for (const verdict of ["passed", "failed", "inconclusive"] as const) {
        assert.equal(xacpxTaskRecordSchema.safeParse(taskRecord({ role: "validator", status: "completed", verdict })).success, true);
    }
    assert.equal(xacpxTaskRecordSchema.safeParse(taskRecord({ role: "validator", status: "completed", verdict: "approved" })).success, false);
    assert.equal(xacpxTaskRecordSchema.safeParse(taskRecord({ role: "worker", status: "completed", verdict: "passed" })).success, false);
    for (const status of ["running", "failed", "cancelled"] as const) {
        assert.equal(xacpxTaskRecordSchema.safeParse(taskRecord({ role: "validator", status, verdict: "passed" })).success, false);
    }
});

test("a task record refuses an event without a sequence", () => {
    assert.equal(
        xacpxTaskRecordSchema.safeParse(
            taskRecord({
                events: [{ at: "2026-12-01T12:00:00.000Z", type: "progress" }]
            })
        ).success,
        false
    );
});

test("the group record contract refuses a group without an identifier", () => {
    assert.equal(
        xacpxGroupRecordSchema.safeParse({
            coordinatorSession: "coordinator-1",
            title: "Delegated batch",
            createdAt: "2026-12-01T12:00:00.000Z",
            updatedAt: "2026-12-01T12:00:00.000Z"
        }).success,
        false
    );
});

test("the peer record contract accepts the record the peer controller produces", () => {
    assert.equal(xacpxPeerRequestRecordSchema.safeParse(peerRecord()).success, true);
    assert.equal(
        xacpxPeerRequestRecordSchema.safeParse(
            peerRecord({
                status: "delivered",
                result: "done",
                resultTruncated: false
            })
        ).success,
        true
    );
});

test("the peer record contract refuses a status outside the peer state machine", () => {
    assert.equal(xacpxPeerRequestRecordSchema.safeParse(peerRecord({ status: "queued" })).success, false);
});

test("the RPC envelope refuses a request without a method", () => {
    assert.equal(xacpxRpcRequestSchema.safeParse({ id: "1" }).success, false);
    assert.equal(xacpxRpcRequestSchema.safeParse({ method: "peer.list" }).success, false);
});

test("the RPC envelope ignores unknown envelope keys", () => {
    const parsed = xacpxRpcRequestSchema.safeParse({
        id: "1",
        method: "peer.list",
        extra: "ignored"
    });
    assert.equal(parsed.success, true);
    assert.equal(parsed.success && parsed.data.id, "1");
});

test("the RPC envelope degrades a non-object params to an empty object", () => {
    // The official `xacpx mcp-stdio` frontend omits `params` for parameterless
    // methods, and a malformed client must not fail the envelope.
    for (const parameters of [undefined, null, "peer.list", 7, ["peer.list"]]) {
        const parsed = xacpxRpcRequestSchema.safeParse({
            id: "1",
            method: "peer.list",
            params: parameters
        });
        assert.equal(parsed.success, true);
        assert.equal(parsed.success && parsed.data.params.constructor, Object);
        assert.equal(parsed.success && Object.keys(parsed.data.params).length > 0, false);
    }
});

test("the coordinator journal refuses a checkpoint whose task breaks the contract", () => {
    const root = realpathSync(createShortTemporaryDirectory("adxc-", DAEMON_SOCKET_RESERVED_BYTES));
    try {
        const journal = openXacpxCoordinatorJournal(`${root}/journal`, "coordinator-1", root);
        try {
            assert.throws(
                () =>
                    journal.save({
                        version: 1,
                        coordinatorSession: "coordinator-1",
                        workspaceRoot: root,
                        createdAt: "2026-12-01T12:00:00.000Z",
                        mayHaveExecuted: false,
                        // A status outside the task state machine must never reach disk.
                        tasks: [taskRecord({ status: "thinking" }) as never],
                        groups: [],
                        peers: []
                    }),
                /Invalid input|invalid_type|invalid_enum|Invalid/
            );
        } finally {
            journal.close();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
