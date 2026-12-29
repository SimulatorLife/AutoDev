import assert from "node:assert/strict";
import { realpathSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { chatgptGoalConversationDigest } from "@simulatorlife/autodev-core";

import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { lookupScopedCoordinatorTaskEvidence, readXacpxCoordinatorCheckpoint } from "../src/xacpx/coordinator-journal.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { createScriptedAcpManager, issueTestDelegationContext, rpcOk } from "./support/xacpx-ipc.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

test("a real parallel IPC task emits a clean candidate diagnostic interval after its ephemeral worker retires", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adri-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(root, "ipc.sock");
    const journal = path.join(root, "journal");
    const coordinatorSession = "interval-fixture-coordinator";
    const conversationDigest = chatgptGoalConversationDigest("a".repeat(24));
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const manager = createScriptedAcpManager(async () => {
        started.resolve();
        await gate.promise;
        return "PRIVATE PROVIDER OUTPUT";
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        repositoryRoot: REPO_ROOT,
        coordinatorJournalDirectory: journal
    });
    try {
        // Capture a binding admission before the actual signed IPC delegation.
        const admittedAt = new Date().toISOString();
        const scope = { coordinatorSession, workspace: root, conversationDigest, admittedAt };
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession, workspace: root });
        const worker = await rpcOk<{ taskId: string; workerSession: string }>(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "explorer",
            cwd: root,
            task: "PRIVATE TASK",
            parallel: true,
            executionContext: issueTestDelegationContext(coordinatorSession, root, { conversation: conversationDigest })
        });
        await started.promise;
        const activeSnapshot = lookupScopedCoordinatorTaskEvidence(journal, scope, worker.taskId, true);
        assert.equal(activeSnapshot.lifecycle.status, "resolved");
        if (activeSnapshot.lifecycle.status === "resolved") assert.equal(activeSnapshot.lifecycle.task.status, "running");
        assert.equal(activeSnapshot.nativeOrigin, null);
        const active = activeSnapshot.diagnostic;
        assert.ok(active);
        assert.deepEqual(active.interval, { status: "unavailable", reason: "task_not_completed" });
        assert.equal(active.terminalAt, null);
        assert.equal(active.workerSession, worker.workerSession);
        const foreignDigest = chatgptGoalConversationDigest("b".repeat(24));
        assert.equal(
            lookupScopedCoordinatorTaskEvidence(journal, { ...scope, conversationDigest: foreignDigest }, worker.taskId, true).diagnostic,
            null
        );

        // The held prompt ensures a positive duration independently of clock
        // resolution. No synthesized checkpoint or lifecycle events are involved.
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        gate.resolve();
        const watched = await rpcOk<{ status: string; task: { status: string } }>(socketPath, "task.watch", {
            coordinatorSession,
            taskId: worker.taskId,
            mode: "until_attention_or_terminal",
            timeoutMs: 5000
        });
        assert.equal(watched.status, "terminal");
        assert.equal(watched.task.status, "completed");
        // This independent RPC observes completion after the task finalizer. The
        // worker's real successful close, not server shutdown, permits a clean
        // checkpoint to be emitted.
        const activity = await rpcOk<string>(socketPath, "task.list", {
            filter: { coordinatorSession, activityOnly: true, workspace: root }
        });
        assert.equal(activity, "idle");
        assert.equal(manager.getPinnedSession(worker.workerSession), null);

        const checkpoint = readXacpxCoordinatorCheckpoint(journal, coordinatorSession, root);
        assert.ok(checkpoint && checkpoint !== "unavailable");
        assert.equal(checkpoint.mayHaveExecuted, false);
        assert.deepEqual(checkpoint.recoveryTickets, []);
        assert.equal(checkpoint.ticketMetadata, undefined);
        assert.deepEqual(checkpoint.messages, []);
        assert.deepEqual(checkpoint.peers, []);
        assert.equal(checkpoint.tasks.length, 1);
        const task = checkpoint.tasks[0]!;
        assert.equal(task.ephemeralWorkerSession, true);
        assert.equal(task.provenance?.conversation, conversationDigest);

        const completedSnapshot = lookupScopedCoordinatorTaskEvidence(journal, scope, worker.taskId, true);
        assert.equal(completedSnapshot.lifecycle.status, "resolved");
        if (completedSnapshot.lifecycle.status === "resolved") assert.equal(completedSnapshot.lifecycle.task.status, "completed");
        assert.equal(completedSnapshot.nativeOrigin, null);
        const result = completedSnapshot.diagnostic;
        assert.deepEqual(result, {
            taskId: worker.taskId,
            workerSession: worker.workerSession,
            coordinatorSession,
            workspace: root,
            cwd: root,
            admittedAt: task.provenance!.admittedAt,
            createdAt: task.createdAt,
            terminalAt: task.updatedAt,
            interval: { status: "candidate", startExclusive: task.createdAt, endExclusive: task.updatedAt }
        });
        assert.doesNotMatch(JSON.stringify(result), /PRIVATE TASK|PRIVATE PROVIDER OUTPUT/u);
        await ipc.close();
        assert.deepEqual(lookupScopedCoordinatorTaskEvidence(journal, scope, worker.taskId, true).diagnostic, result);
    } finally {
        gate.resolve();
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});
