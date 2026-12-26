import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { chatgptSupergatewayEnvironment } from "../src/config/render-chatgpt-supergateway.ts";
import { resolveMcpCommand } from "../src/mcp/launcher.ts";
import { privateWrite } from "../src/shared/private-service-files.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { AgentMessagingController } from "../src/xacpx/agent-messaging.ts";
import { withXacpxLaunchEnvironment } from "../src/xacpx/mcp-launch-environment.ts";
import { startXacpxOrchestrationIpcServer, type XacpxAgentMessageReceipt, type XacpxAgentMessageRecord } from "../src/xacpx/orchestration-ipc.ts";
import { createScriptedAcpManager, issueTestDelegationContext, rpcOk, sendIpc } from "./support/xacpx-ipc.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
Wait until a condition holds, so a test observes the delivery that follows
the admission instead of the admission alone.
*/
async function waitFor(isReady: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!(await isReady())) {
        if (Date.now() > deadline) throw new Error("condition was not met before the deadline");
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
}

/**
Spawn one persistent worker the coordinator owns and can message.
*/
async function spawnWorker(socketPath: string, coordinatorSession: string, cwd: string): Promise<{ taskId: string; workerSession: string }> {
    const created = await rpcOk<{ taskId: string; workerSession: string }>(socketPath, "delegate.request", {
        sourceHandle: coordinatorSession,
        targetAgent: "explorer",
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
The peer messages one worker reports to its coordinator.
*/
async function workerMessages(socketPath: string, coordinatorSession: string, workerSession: string): Promise<Array<Record<string, unknown>>> {
    const agents = await rpcOk<Array<{ handle: string; messages?: Array<Record<string, unknown>> }>>(socketPath, "agent.list", {
        coordinatorSession
    });
    return agents.find((agent) => agent.handle === workerSession)?.messages ?? [];
}

async function messageRecord(socketPath: string, coordinatorSession: string, messageId: string): Promise<XacpxAgentMessageRecord | null> {
    return rpcOk<XacpxAgentMessageRecord | null>(socketPath, "agent.message.get", { coordinatorSession, messageId });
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
        const worker = await spawnWorker(socketPath, coordinatorSession, root);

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
        assert.equal((await messageRecord(socketPath, coordinatorSession, receipt.messageId))?.status, "queued");
        assert.equal((await messageRecord(socketPath, coordinatorSession, receipt.messageId))?.deliveredAt, undefined);

        busyGate.resolve();
        await waitFor(async () => (await messageRecord(socketPath, coordinatorSession, receipt.messageId))?.status === "completed");

        // The peer sees the message identity it was admitted with.
        const delivered = prompts.find((prompt) => prompt.includes("QUEUED_MESSAGE"))!;
        assert.match(delivered, new RegExp(String.raw`\[xacpx-peer-message id=${receipt.messageId} `, "u"));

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

test("an ephemeral worker drains its admitted messages before retiring", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adag-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(root, "ipc.sock");
    const coordinatorSession = "ephemeral-message-coordinator";
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const observed: string[] = [];
    const manager = createScriptedAcpManager(async (prompt) => {
        if (prompt.includes("EPHEMERAL_TASK")) {
            started.resolve();
            await gate.promise;
            return "TASK_DONE";
        }
        if (prompt.includes("init worker")) return "READY";
        const message = prompt.includes("FIRST_MESSAGE") ? "FIRST_MESSAGE" : "SECOND_MESSAGE";
        observed.push(message);
        return message;
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        repositoryRoot: REPO_ROOT,
        coordinatorJournalDirectory: path.join(root, "journal")
    });
    try {
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession, workspace: root });
        const worker = await rpcOk<{ workerSession: string }>(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "explorer",
            cwd: root,
            task: "EPHEMERAL_TASK",
            parallel: true,
            executionContext: issueTestDelegationContext(coordinatorSession, root)
        });
        await started.promise;
        for (const message of ["FIRST_MESSAGE", "SECOND_MESSAGE"]) {
            const receipt = await rpcOk<XacpxAgentMessageReceipt>(socketPath, "agent.send", {
                coordinatorSession,
                ...(message === "FIRST_MESSAGE" ? { to: worker.workerSession } : { selector: { agent: "explorer" } }),
                message,
                messageId: message,
                mode: "queue",
                completion: "result"
            });
            assert.equal(receipt.status, "queued");
        }
        assert.deepEqual(observed, []);
        gate.resolve();
        for (const message of ["FIRST_MESSAGE", "SECOND_MESSAGE"]) {
            const record = await rpcOk<XacpxAgentMessageRecord>(socketPath, "agent.message.get", {
                coordinatorSession,
                messageId: message,
                timeoutMs: 5000
            });
            assert.equal(record.status, "completed");
            assert.equal(record.resultText, message);
        }
        assert.deepEqual(observed, ["FIRST_MESSAGE", "SECOND_MESSAGE"]);
        await waitFor(() => manager.getPinnedSession(worker.workerSession) === null);
        assert.equal((await messageRecord(socketPath, coordinatorSession, "SECOND_MESSAGE"))?.status, "completed");
        const firstRetry = await rpcOk<XacpxAgentMessageReceipt>(socketPath, "agent.send", {
            coordinatorSession,
            to: worker.workerSession,
            message: "FIRST_MESSAGE",
            messageId: "FIRST_MESSAGE",
            mode: "queue",
            completion: "result"
        });
        assert.equal(firstRetry.status, "completed");
        assert.equal(firstRetry.targetState, "busy");
        assert.equal(firstRetry.deduplicated, true);

        const replacement = await spawnWorker(socketPath, coordinatorSession, root);
        assert.notEqual(replacement.workerSession, worker.workerSession);
        const secondRetry = {
            coordinatorSession,
            selector: { agent: "explorer" },
            message: "SECOND_MESSAGE",
            messageId: "SECOND_MESSAGE",
            mode: "queue",
            completion: "result"
        };
        const repeated = await rpcOk<XacpxAgentMessageReceipt>(socketPath, "agent.send", secondRetry);
        assert.equal(repeated.deduplicated, true);
        assert.equal(repeated.status, "completed");
        assert.equal(repeated.targetState, "busy");
        const retained = await messageRecord(socketPath, coordinatorSession, "SECOND_MESSAGE");
        assert.equal(retained?.targetSession, worker.workerSession);
        assert.equal(retained?.targetStateAtAdmission, "busy");
        assert.equal(
            retained?.targetIntentHash,
            createHash("sha256")
                .update(JSON.stringify(["selector", "explorer", null, null]))
                .digest("hex")
        );
        const unrelatedSession = "unrelated-message-owner";
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession: unrelatedSession, workspace: root });
        assert.equal(await messageRecord(socketPath, unrelatedSession, "SECOND_MESSAGE"), null);
        const foreign = await sendIpc(socketPath, "agent.send", { ...secondRetry, coordinatorSession: unrelatedSession });
        assert.equal(foreign.ok, false);
        assert.equal(await messageRecord(socketPath, unrelatedSession, "SECOND_MESSAGE"), null);
        for (const changed of [{ selector: { agent: "explorer", workspace: root } }, { message: "ALTERED_MESSAGE" }]) {
            const conflict = await sendIpc(socketPath, "agent.send", { ...secondRetry, ...changed });
            assert.equal(conflict.ok, false);
            assert.match(conflict.error!.message, /already admitted for a different message/u);
        }
        assert.deepEqual(
            observed.filter((message) => message === "FIRST_MESSAGE"),
            ["FIRST_MESSAGE"]
        );
        assert.deepEqual(observed, ["FIRST_MESSAGE", "SECOND_MESSAGE"]);
    } finally {
        gate.resolve();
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
        const worker = await spawnWorker(socketPath, coordinatorSession, root);

        const request = {
            coordinatorSession,
            to: worker.workerSession,
            message: "AMBIGUOUS_MESSAGE",
            messageId: "lost_receipt"
        };
        // Submit via a connection that never consumes the response, then retry
        // the caller-owned identity after independently observing admission.
        const socket = createConnection(socketPath);
        try {
            await once(socket, "connect");
            socket.write(`${JSON.stringify({ id: "lost-response", method: "agent.send", params: request })}\n`);
            await waitFor(async () => (await messageRecord(socketPath, coordinatorSession, request.messageId)) !== null);
        } finally {
            socket.destroy();
        }
        const retried = await rpcOk<XacpxAgentMessageReceipt>(socketPath, "agent.send", request);
        assert.equal(retried.messageId, request.messageId);
        assert.equal(retried.deduplicated, true);

        await waitFor(() => prompts.some((prompt) => prompt.includes("AMBIGUOUS_MESSAGE")));
        assert.equal(prompts.filter((prompt) => prompt.includes("AMBIGUOUS_MESSAGE")).length, 1);
        const intentionalRepeat = await rpcOk<XacpxAgentMessageReceipt>(socketPath, "agent.send", {
            ...request,
            messageId: "intentional_repeat"
        });
        assert.notEqual(intentionalRepeat.messageId, retried.messageId);
        await waitFor(async () => (await messageRecord(socketPath, coordinatorSession, intentionalRepeat.messageId))?.status === "completed");
        assert.equal(prompts.filter((prompt) => prompt.includes("AMBIGUOUS_MESSAGE")).length, 2);
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("message identity is coordinator scoped and retained throughout the coordinator lifetime", () => {
    const ledger = new AgentMessagingController();
    const request = {
        coordinatorSession: "owner",
        sourceHandle: "owner",
        targetSession: "worker",
        targetIntent: { to: "worker" },
        targetState: "idle" as const,
        targetRole: "worker",
        targetWorkspace: "workspace",
        content: "same",
        requestedMode: "queue" as const,
        mode: "queue" as const,
        completion: "result" as const
    };
    const initial = ledger.admit({ ...request, messageId: "first" });
    ledger.markDelivering("owner", initial.record.messageId);
    ledger.markCompleted("owner", initial.record.messageId, "done");
    for (let index = 0; index < 201; index++) {
        const next = ledger.admit({ ...request, messageId: `other-${index}` });
        ledger.markDelivering("owner", next.record.messageId);
        ledger.markCompleted("owner", next.record.messageId, "done");
    }
    assert.equal(ledger.admit({ ...request, messageId: "first" }).deduplicated, true);
    assert.equal(ledger.admit({ ...request, coordinatorSession: "other", sourceHandle: "other", messageId: "first" }).deduplicated, false);
    assert.notEqual(ledger.admit(request).record.messageId, ledger.admit(request).record.messageId);
    assert.equal(ledger.record("owner", "first")?.status, "completed");
    assert.equal(ledger.record("other", "first")?.status, "queued");
    ledger.forget("owner");
    assert.equal(ledger.record("owner", "first"), undefined);
    assert.equal(ledger.record("other", "first")?.status, "queued");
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
        const worker = await spawnWorker(socketPath, coordinatorSession, root);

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
        for (const changed of [{ mode: "interrupt" }, { completion: "result" }, { replyTo: "another-message" }]) {
            const semanticConflict = await sendIpc(socketPath, "agent.send", {
                coordinatorSession,
                to: worker.workerSession,
                message: "IDENTITY_MESSAGE",
                messageId: "msg_test_identity",
                ...changed
            });
            assert.equal(semanticConflict.ok, false);
            assert.match(semanticConflict.error!.message, /already admitted for a different message/u);
        }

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
        const worker = await spawnWorker(socketPath, coordinatorSession, root);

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
        await waitFor(async () => (await messageRecord(socketPath, coordinatorSession, interruptIdle.messageId))?.status === "completed");

        // A busy target is interrupted. This fixture can finish its current
        // prompt when released, as ACP does not promise immediate cancellation.
        await rpcOk(socketPath, "agent.send", {
            coordinatorSession,
            to: worker.workerSession,
            message: "BUSY_TURN",
            mode: "queue"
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

        busyGate.resolve();
        await waitFor(async () => (await messageRecord(socketPath, coordinatorSession, interruptBusy.messageId))?.status === "completed");
        assert.equal((await messageRecord(socketPath, coordinatorSession, interruptBusy.messageId))?.interruptOutcome, "requested");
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
    const targetIntentHash = createHash("sha256")
        .update(JSON.stringify(["selector", "explorer", null, null]))
        .digest("hex");
    const checkpointDirectory = path.join(journal, createHash("sha256").update(coordinatorSession).digest("hex"));
    mkdirSync(checkpointDirectory, { recursive: true, mode: 0o700 });
    const checkpointPath = path.join(checkpointDirectory, "checkpoint.json");
    privateWrite(
        checkpointPath,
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
                },
                {
                    messageId: "msg_never_dispatched",
                    coordinatorSession,
                    sourceHandle: coordinatorSession,
                    targetSession: "child-explorer-lost",
                    targetRole: "explorer",
                    targetWorkspace: path.basename(root),
                    targetIntentHash,
                    targetStateAtAdmission: "busy",
                    contentHash: createHash("sha256").update(content, "utf8").digest("hex"),
                    contentLength: Buffer.byteLength(content, "utf8"),
                    requestedMode: "queue",
                    mode: "queue",
                    completion: "none",
                    status: "queued",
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

        const checkpoint = JSON.parse(readFileSync(checkpointPath, "utf8"));
        const recovered = checkpoint.messages.find((message: { messageId: string }) => message.messageId === "msg_across_restart");
        assert.ok(recovered, "the admitted message is recovered from the journal");
        assert.equal(recovered.status, "uncertain");
        assert.match(recovered.error, /Previous Router generation lost/u);
        assert.equal((await messageRecord(socketPath, coordinatorSession, "msg_across_restart"))?.status, "uncertain");
        assert.equal((await messageRecord(socketPath, coordinatorSession, "msg_never_dispatched"))?.status, "cancelled");

        const historicalRetry = await rpcOk<XacpxAgentMessageReceipt>(socketPath, "agent.send", {
            coordinatorSession,
            to: "child-explorer-lost",
            message: content,
            messageId: "msg_across_restart",
            mode: "queue",
            completion: "result"
        });
        assert.equal(historicalRetry.status, "uncertain");
        assert.equal(historicalRetry.deduplicated, true);
        assert.equal(historicalRetry.targetState, "unknown");
        const unverifiable = await sendIpc(socketPath, "agent.send", {
            coordinatorSession,
            selector: { agent: "explorer" },
            message: content,
            messageId: "msg_across_restart",
            mode: "queue",
            completion: "result"
        });
        assert.equal(unverifiable.ok, false);
        assert.match(unverifiable.error!.message, /cannot be verified/u);

        const cancelledRetry = await rpcOk<XacpxAgentMessageReceipt>(socketPath, "agent.send", {
            coordinatorSession,
            selector: { agent: "explorer" },
            message: content,
            messageId: "msg_never_dispatched",
            mode: "queue",
            completion: "none"
        });
        assert.equal(cancelledRetry.status, "cancelled");
        assert.equal(cancelledRetry.deduplicated, true);
        assert.equal(cancelledRetry.targetState, "busy");
        assert.equal(prompts.length, 0);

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

test("stale owned worker handles are not confused with foreign coordinator targets", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adsg-", DAEMON_SOCKET_RESERVED_BYTES));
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
        const ownerCoordinator = "stale-worker-owner";
        const foreignCoordinator = "other-worker-owner";
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession: ownerCoordinator, workspace: root });
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession: foreignCoordinator, workspace: root });
        const staleWorker = await spawnWorker(socketPath, ownerCoordinator, root);
        const foreignWorker = await spawnWorker(socketPath, foreignCoordinator, root);
        await manager.closeSession(staleWorker.workerSession);

        const staleTarget = await sendIpc(socketPath, "agent.send", {
            coordinatorSession: ownerCoordinator,
            to: staleWorker.workerSession,
            messageId: "stale-owned-worker-message",
            message: "STALE_OWNED_WORKER_MESSAGE"
        });
        assert.equal(staleTarget.ok, false);
        assert.equal(staleTarget.error?.code, "TARGET_NOT_FOUND");
        assert.equal(await messageRecord(socketPath, ownerCoordinator, "stale-owned-worker-message"), null);

        const foreignTarget = await sendIpc(socketPath, "agent.send", {
            coordinatorSession: ownerCoordinator,
            to: foreignWorker.workerSession,
            messageId: "foreign-worker-message",
            message: "FOREIGN_WORKER_MESSAGE"
        });
        assert.equal(foreignTarget.ok, false);
        assert.equal(foreignTarget.error?.code, "DELIVERY_DENIED");
        assert.equal(await messageRecord(socketPath, ownerCoordinator, "foreign-worker-message"), null);
        assert.equal(
            prompts.some((prompt) => prompt.includes("STALE_OWNED_WORKER_MESSAGE")),
            false
        );
        assert.equal(
            prompts.some((prompt) => prompt.includes("FOREIGN_WORKER_MESSAGE")),
            false
        );
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("pinned native xacpx MCP admits a busy-worker message and exposes its eventual result", { timeout: 30_000 }, async () => {
    const root = realpathSync(createShortTemporaryDirectory("adnm-", DAEMON_SOCKET_RESERVED_BYTES));
    const workspace = path.join(root, "workspace");
    const codexHome = path.join(root, ".codex");
    mkdirSync(workspace);
    mkdirSync(codexHome);
    const socketPath = path.join(root, "ipc.sock");
    const coordinatorSession = "native-message-coordinator";
    const busyStarted = Promise.withResolvers<void>();
    const busyGate = Promise.withResolvers<void>();
    const prompts: string[] = [];
    const manager = createScriptedAcpManager(async (prompt) => {
        prompts.push(prompt);
        if (prompt.includes("NATIVE_BUSY")) {
            busyStarted.resolve();
            await busyGate.promise;
        }
        return prompt.includes("NATIVE_RESULT") ? "NATIVE_ANSWER" : "READY";
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: workspace,
        repositoryRoot: REPO_ROOT,
        coordinatorJournalDirectory: path.join(root, "journal")
    });
    const client = new Client({ name: "native-message-test", version: "1.0.0" });
    try {
        const environment = {
            ...chatgptSupergatewayEnvironment(
                { home: root, codexHome, repositoryRoot: REPO_ROOT },
                workspace,
                process.execPath,
                process.env.PATH ?? ""
            ),
            XACPX_ORCHESTRATION_SOCKET: socketPath,
            AUTODEV_XACPX_WORKSPACE: workspace,
            AUTODEV_XACPX_COORDINATOR_SESSION: coordinatorSession
        };
        await withXacpxLaunchEnvironment(workspace, environment, ["explorer"], async (projected) => {
            const command = resolveMcpCommand("xacpx", projected);
            const transport = new StdioClientTransport({
                command: command.binary,
                args: command.args,
                env: Object.fromEntries(Object.entries(projected).filter((entry): entry is [string, string] => entry[1] !== undefined)),
                cwd: workspace,
                stderr: "pipe"
            });
            try {
                await client.connect(transport, { timeout: 10_000 });
                const listed = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
                assert.ok(listed.get("agent_send")?.inputSchema.required?.includes("messageId"));
                assert.ok(listed.has("agent_message_get"));
                const worker = await spawnWorker(socketPath, coordinatorSession, workspace);
                const target = worker.workerSession;
                const busy = await client.callTool({
                    name: "agent_send",
                    arguments: { to: target, messageId: "native-busy", message: "NATIVE_BUSY", mode: "queue" }
                });
                assert.notEqual(busy.isError, true, JSON.stringify(busy));
                await busyStarted.promise;
                const arguments_ = { to: target, messageId: "native-result", message: "NATIVE_RESULT", mode: "queue", completion: "result" };
                const receipt = await client.callTool({ name: "agent_send", arguments: arguments_ });
                assert.notEqual(receipt.isError, true, JSON.stringify(receipt));
                assert.equal((receipt.structuredContent as XacpxAgentMessageReceipt).status, "queued");
                assert.equal(prompts.filter((prompt) => prompt.includes("NATIVE_RESULT")).length, 0);
                const replayed = await client.callTool({ name: "agent_send", arguments: arguments_ });
                assert.notEqual(replayed.isError, true, JSON.stringify(replayed));
                assert.equal((replayed.structuredContent as XacpxAgentMessageReceipt).deduplicated, true);
                const waiting = client.callTool({
                    name: "agent_message_get",
                    arguments: { messageId: "native-result", timeoutMs: 5000 }
                });
                busyGate.resolve();
                const outcome = await waiting;
                assert.notEqual(outcome.isError, true, JSON.stringify(outcome));
                const message = (outcome.structuredContent as { message: XacpxAgentMessageRecord }).message;
                assert.equal(message.status, "completed");
                assert.equal(message.resultText, "NATIVE_ANSWER");
                assert.equal(prompts.filter((prompt) => prompt.includes("NATIVE_RESULT")).length, 1);
                const later = await client.callTool({
                    name: "agent_send",
                    arguments: { to: target, messageId: "native-notify", message: "notify", completion: "notify" }
                });
                assert.notEqual(later.isError, true, JSON.stringify(later));
                const notification = await client.callTool({
                    name: "agent_message_get",
                    arguments: { messageId: "native-notify", timeoutMs: 5000 }
                });
                assert.notEqual(notification.isError, true, JSON.stringify(notification));
                const notified = (notification.structuredContent as { message: XacpxAgentMessageRecord }).message;
                assert.equal(notified.status, "completed");
                assert.equal(notified.resultText, undefined);
                const unknown = await client.callTool({ name: "agent_message_get", arguments: { messageId: "unknown-message" } });
                assert.notEqual(unknown.isError, true);
                assert.deepEqual(unknown.structuredContent, { message: null });
            } finally {
                busyGate.resolve();
                await client.close();
            }
        });
    } finally {
        busyGate.resolve();
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});
