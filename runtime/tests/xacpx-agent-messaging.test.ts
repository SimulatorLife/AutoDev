import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { fileURLToPath } from "node:url";

import { privateWrite } from "../src/shared/private-service-files.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { startXacpxOrchestrationIpcServer, type XacpxAgentMessageReceipt } from "../src/xacpx/orchestration-ipc.ts";
import { createScriptedAcpManager, issueTestDelegationContext, rpcOk, sendIpc } from "./support/xacpx-ipc.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Wait until a condition holds, so a test observes the delivery that follows
 * the admission instead of the admission alone.
 */
async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error("condition was not met before the deadline");
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
}

/**
 * Spawn one persistent worker the coordinator owns and can message.
 */
async function spawnWorker(
    socketPath: string,
    coordinatorSession: string,
    role: string,
    cwd: string
): Promise<{ taskId: string; workerSession: string }> {
    const created = await rpcOk<{ taskId: string; workerSession: string }>(socketPath, "delegate.request", {
        sourceHandle: coordinatorSession,
        targetAgent: role,
        cwd,
        task: "init worker",
        executionContext: issueTestDelegationContext(coordinatorSession, cwd)
    });
    const watched = await rpcOk<{ status: string; task: { status: string } }>(socketPath, "task.watch", {
        coordinatorSession,
        taskId: created.taskId,
        mode: "until_attention_or_terminal",
        timeoutMs: 5000
    });
    assert.equal(watched.status, "terminal");
    assert.equal(watched.task.status, "completed");
    return created;
}

/**
 * The peer messages one worker reports to its coordinator.
 */
async function workerMessages(
    socketPath: string,
    coordinatorSession: string,
    workerSession: string
): Promise<Array<Record<string, unknown>>> {
    const agents = await rpcOk<Array<{ handle: string; messages?: Array<Record<string, unknown>> }>>(
        socketPath,
        "agent.list",
        { coordinatorSession }
    );
    return agents.find((agent) => agent.handle === workerSession)?.messages ?? [];
}

test("a peer message is admitted while its worker is busy and is delivered after the running turn", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adag-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(root, "ipc.sock");
    const prompts: string[] = [];
    const busyStarted = Promise.withResolvers<void>();
    const busyGate = Promise.withResolvers<void>();
    const manager = createScriptedAcpManager(async (prompt) => {
        prompts.push(prompt);
        if (prompt.includes("BUSY_TURN")) {
            busyStarted.resolve();
            await busyGate.promise;
            return "BUSY_DONE";
        }
        if (prompt.includes("QUEUED_MESSAGE")) return "MESSAGE_DONE";
        return "READY";
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        repositoryRoot: REPO_ROOT,
        coordinatorJournalDirectory: path.join(root, "journal")
    });
    try {
        const coordinatorSession = "peer-message-coordinator";
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession, workspace: root });
        const worker = await spawnWorker(socketPath, coordinatorSession, "explorer", root);

        // The worker runs a turn of its own, so the peer message meets a busy target.
        await rpcOk(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "explorer",
            cwd: root,
            task: "BUSY_TURN",
            executionContext: issueTestDelegationContext(coordinatorSession, root)
        });
        await busyStarted.promise;

        const startedAt = Date.now();
        const receipt = await rpcOk<XacpxAgentMessageReceipt>(socketPath, "agent.send", {
            coordinatorSession,
            to: worker.workerSession,
            message: "QUEUED_MESSAGE",
            mode: "queue",
            completion: "result"
        });
        const elapsedMs = Date.now() - startedAt;

        // The admission answers while the worker is still busy: it never waits
        // for the worker's completion.
        assert.ok(elapsedMs < 2000, `admission waited for the worker (${elapsedMs}ms)`);
        assert.equal(receipt.status, "queued");
        assert.equal(receipt.modeUsed, "queue");
        assert.equal(receipt.targetState, "busy");
        assert.equal(receipt.route, "local");
        assert.equal(receipt.completion, "result");
        assert.ok(receipt.messageId.length > 0);
        assert.equal(receipt.deduplicated, undefined);

        // The message is queued behind the running turn, not delivered in parallel.
        assert.equal(prompts.filter((prompt) => prompt.includes("QUEUED_MESSAGE")).length, 0);

        busyGate.resolve();
        await waitFor(() => prompts.some((prompt) => prompt.includes("QUEUED_MESSAGE")));

        // The peer sees the message identity it was admitted with.
        const delivered = prompts.find((prompt) => prompt.includes("QUEUED_MESSAGE"))!;
        assert.match(delivered, new RegExp(`\\[xacpx-peer-message id=${receipt.messageId} `, "u"));

        const messages = await workerMessages(socketPath, coordinatorSession, worker.workerSession);
        const recorded = messages.find((message) => message.messageId === receipt.messageId);
        assert.ok(recorded, "the admitted message stays observable");
        assert.equal(recorded.status, "completed");
        assert.equal(recorded.resultText, "MESSAGE_DONE");
    } finally {
        busyGate.resolve();
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("an ambiguous admission is answered with the admitted message and is never delivered twice", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adag-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(root, "ipc.sock");
    const prompts: string[] = [];
    const manager = createScriptedAcpManager(async (prompt) => {
        prompts.push(prompt);
        return "READY";
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        repositoryRoot: REPO_ROOT,
        coordinatorJournalDirectory: path.join(root, "journal")
    });
    try {
        const coordinatorSession = "ambiguous-coordinator";
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession, workspace: root });
        const worker = await spawnWorker(socketPath, coordinatorSession, "explorer", root);

        const admitted = await rpcOk<XacpxAgentMessageReceipt>(socketPath, "agent.send", {
            coordinatorSession,
            to: worker.workerSession,
            message: "AMBIGUOUS_MESSAGE"
        });
        // The coordinator retries the send it could not observe.
        const retried = await rpcOk<XacpxAgentMessageReceipt>(socketPath, "agent.send", {
            coordinatorSession,
            to: worker.workerSession,
            message: "AMBIGUOUS_MESSAGE"
        });

        assert.equal(retried.messageId, admitted.messageId);
        assert.equal(retried.deduplicated, true);

        await waitFor(() => prompts.some((prompt) => prompt.includes("AMBIGUOUS_MESSAGE")));
        assert.equal(prompts.filter((prompt) => prompt.includes("AMBIGUOUS_MESSAGE")).length, 1);
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("an explicit message identity is idempotent and a conflicting identity is refused", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adag-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(root, "ipc.sock");
    const prompts: string[] = [];
    const manager = createScriptedAcpManager(async (prompt) => {
        prompts.push(prompt);
        return "READY";
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        repositoryRoot: REPO_ROOT
    });
    try {
        const coordinatorSession = "identity-coordinator";
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession, workspace: root });
        const worker = await spawnWorker(socketPath, coordinatorSession, "explorer", root);

        const admitted = await rpcOk<XacpxAgentMessageReceipt>(socketPath, "agent.send", {
            coordinatorSession,
            to: worker.workerSession,
            message: "IDENTITY_MESSAGE",
            messageId: "msg_test_identity"
        });
        assert.equal(admitted.messageId, "msg_test_identity");

        const retried = await rpcOk<XacpxAgentMessageReceipt>(socketPath, "agent.send", {
            coordinatorSession,
            to: worker.workerSession,
            message: "IDENTITY_MESSAGE",
            messageId: "msg_test_identity"
        });
        assert.equal(retried.messageId, "msg_test_identity");
        assert.equal(retried.deduplicated, true);

        const conflict = await sendIpc(socketPath, "agent.send", {
            coordinatorSession,
            to: worker.workerSession,
            message: "A_DIFFERENT_MESSAGE",
            messageId: "msg_test_identity"
        });
        assert.equal(conflict.ok, false);
        assert.match(conflict.error!.message, /already admitted for a different message/u);

        await waitFor(() => prompts.some((prompt) => prompt.includes("IDENTITY_MESSAGE")));
        assert.equal(prompts.filter((prompt) => prompt.includes("IDENTITY_MESSAGE")).length, 1);
        assert.equal(prompts.filter((prompt) => prompt.includes("A_DIFFERENT_MESSAGE")).length, 0);
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("peer message delivery is capability-aware: steering is refused and an interrupt cancels the running turn", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adag-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(root, "ipc.sock");
    const prompts: string[] = [];
    const busyStarted = Promise.withResolvers<void>();
    const busyGate = Promise.withResolvers<void>();
    const manager = createScriptedAcpManager(async (prompt) => {
        prompts.push(prompt);
        if (prompt.includes("BUSY_TURN")) {
            busyStarted.resolve();
            await busyGate.promise;
            return "BUSY_DONE";
        }
        return "READY";
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        repositoryRoot: REPO_ROOT
    });
    try {
        const coordinatorSession = "capability-coordinator";
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession, workspace: root });
        const worker = await spawnWorker(socketPath, coordinatorSession, "explorer", root);

        // The target cannot steer its current turn, so a steer request is refused.
        const steer = await sendIpc(socketPath, "agent.send", {
            coordinatorSession,
            to: worker.workerSession,
            message: "STEER_MESSAGE",
            mode: "steer"
        });
        assert.equal(steer.ok, false);
        assert.equal(steer.error?.code, "TARGET_NOT_STEERABLE");

        const agents = await rpcOk<Array<{ handle: string; capabilities: { steer: boolean } }>>(socketPath, "agent.list", {
            coordinatorSession
        });
        assert.equal(agents.find((agent) => agent.handle === worker.workerSession)?.capabilities.steer, false);

        // An idle target needs no cancellation, so an interrupt is queued.
        const interruptIdle = await rpcOk<XacpxAgentMessageReceipt>(socketPath, "agent.send", {
            coordinatorSession,
            to: worker.workerSession,
            message: "INTERRUPT_IDLE_MESSAGE",
            mode: "interrupt"
        });
        assert.equal(interruptIdle.modeUsed, "queue");

        // A busy target is interrupted: the message runs without waiting for the
        // running turn to finish on its own.
        await rpcOk(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "explorer",
            cwd: root,
            task: "BUSY_TURN",
            executionContext: issueTestDelegationContext(coordinatorSession, root)
        });
        await busyStarted.promise;

        const interruptBusy = await rpcOk<XacpxAgentMessageReceipt>(socketPath, "agent.send", {
            coordinatorSession,
            to: worker.workerSession,
            message: "INTERRUPT_BUSY_MESSAGE",
            mode: "interrupt"
        });
        assert.equal(interruptBusy.modeUsed, "interrupt");
        assert.equal(interruptBusy.targetState, "busy");

        await waitFor(() => prompts.some((prompt) => prompt.includes("INTERRUPT_BUSY_MESSAGE")));
        assert.equal(
            prompts.filter((prompt) => prompt.includes("INTERRUPT_BUSY_MESSAGE")).length,
            1,
            "the interrupted message is delivered exactly once"
        );
    } finally {
        busyGate.resolve();
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("an admitted peer message survives a Router restart as an uncertain outcome and is never replayed", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adag-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(root, "ipc.sock");
    const journal = path.join(root, "journal");
    const coordinatorSession = "restart-coordinator";
    const createdAt = new Date().toISOString();
    const content = "MESSAGE_ACROSS_RESTART";
    const checkpointDirectory = path.join(journal, createHash("sha256").update(coordinatorSession).digest("hex"));
    mkdirSync(checkpointDirectory, { recursive: true, mode: 0o700 });
    privateWrite(
        path.join(checkpointDirectory, "checkpoint.json"),
        JSON.stringify({
            version: 1,
            coordinatorSession,
            workspaceRoot: root,
            createdAt,
            mayHaveExecuted: true,
            recoveryTickets: [],
            tasks: [],
            groups: [],
            peers: [],
            messages: [
                {
                    messageId: "msg_across_restart",
                    coordinatorSession,
                    sourceHandle: coordinatorSession,
                    targetSession: "child-explorer-lost",
                    targetRole: "explorer",
                    targetWorkspace: path.basename(root),
                    contentHash: createHash("sha256").update(content, "utf8").digest("hex"),
                    contentLength: Buffer.byteLength(content, "utf8"),
                    requestedMode: "queue",
                    mode: "queue",
                    completion: "result",
                    status: "delivering",
                    createdAt,
                    updatedAt: createdAt
                }
            ]
        })
    );

    const prompts: string[] = [];
    const manager = createScriptedAcpManager(async (prompt) => {
        prompts.push(prompt);
        return "READY";
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        repositoryRoot: REPO_ROOT,
        coordinatorJournalDirectory: journal
    });
    try {
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession, workspace: root });

        // The lost generation's message is never replayed.
        assert.equal(prompts.length, 0);

        const [directory] = readdirSync(journal);
        const checkpoint = JSON.parse(readFileSync(path.join(journal, directory, "checkpoint.json"), "utf8"));
        const recovered = checkpoint.messages.find((message: { messageId: string }) => message.messageId === "msg_across_restart");
        assert.ok(recovered, "the admitted message is recovered from the journal");
        assert.equal(recovered.status, "failed");
        assert.match(recovered.error, /Previous Router generation lost/u);

        // The worker the message targeted did not survive, so the message is
        // not delivered again.
        const retry = await sendIpc(socketPath, "agent.send", {
            coordinatorSession,
            to: "child-explorer-lost",
            message: content
        });
        assert.equal(retry.ok, false);
        assert.equal(retry.error?.code, "TARGET_NOT_FOUND");
        assert.equal(prompts.length, 0);
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});
