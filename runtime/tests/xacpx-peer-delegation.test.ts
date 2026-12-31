import "./support/isolate-autodev-state.ts";

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { AGENT_METHODS, AgentApp, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { providerRoutingIntentSchema } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { createXacpxRecoveryCommandBackend } from "../src/cli/xacpx-recovery.ts";
import { chatgptSupergatewayEnvironment } from "../src/config/render-chatgpt-supergateway.ts";
import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { externalMcpBackend } from "../src/mcp/chatgpt-filesystem-sandbox.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { createXacpxRecoveryCli } from "../src/operations/host/lifecycle.ts";
import { missingRequiredXacpxTools, REQUIRED_XACPX_PEER_TOOLS } from "../src/platform/mcp-gateway-policy-review.ts";
import { mcpGatewayAuthPaths } from "../src/platform/mcp-gateway-service.ts";
import { checkGatewayXacpx } from "../src/platform/mcp-gateway-task-listing.ts";
import { RouterIngress } from "../src/router/ingress.ts";
import { XacpxOrchestrationSocketRouter } from "../src/router/xacpx-ipc-proxy.ts";
import { EXECUTION_CONTEXT_META_KEY } from "../src/shared/execution-context.ts";
import { privateWrite } from "../src/shared/private-service-files.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import {
    orchestrationCoordinatorSession,
    orchestrationPeerRequestId,
    XACPX_WORKSPACE_RETIRE_METHOD
} from "../src/shared/xacpx-coordinator-session.ts";
import {
    inspectCoordinatorCheckpoint,
    lastOperatorExecutorReconciliationAt,
    openXacpxCoordinatorJournal,
    reconcileCoordinatorCheckpoint,
    xacpxCheckpointRequiredVersion
} from "../src/xacpx/coordinator-journal.ts";
import { ExecutorCleanupFailure } from "../src/xacpx/executor-supervisor.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { startXacpxOrchestrationIpcServer, type XacpxPeerRequestRecord, type XacpxPeerWatchResult } from "../src/xacpx/orchestration-ipc.ts";
import { boundPeerResult, sanitizePeerCompletionError } from "../src/xacpx/peer-delegation.ts";
import { acpAdapterSessionConfig } from "./support/acp-session-config.ts";
import { createScriptedAcpManager, createSeededRoutingPolicy, issueTestDelegationContext, rpcOk, sendIpc } from "./support/xacpx-ipc.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
ensureLocalAdmission(process.env.CODEX_HOME!);

async function serveXacpxRecoveryCommand(
    journalRoot: string,
    argv: string[],
    requestOwner?: Parameters<typeof createXacpxRecoveryCommandBackend>[1]
): Promise<{ readonly exitCode: number; readonly output: string }> {
    const output: string[] = [];
    let exitCode: number | undefined;
    const previousExitCode = process.exitCode;
    process.exitCode = 0;
    try {
        const cli = createXacpxRecoveryCli(createXacpxRecoveryCommandBackend(journalRoot, requestOwner));
        await cli.serve([...argv, "--json"], {
            exit: (code) => {
                exitCode = code;
            },
            stdout: (chunk) => {
                output.push(chunk);
            }
        });
        return { exitCode: exitCode ?? process.exitCode ?? 0, output: output.join("") };
    } finally {
        process.exitCode = previousExitCode;
    }
}

async function waitForCoordinatorRecovery(inspect: () => { readonly quarantined: boolean }, timeoutMs: number): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (inspect().quarantined && performance.now() < deadline) {
        await delay(25);
    }
    assert.equal(inspect().quarantined, false, "automatic receipt recovery did not complete");
}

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

test("[host] real upstream xacpx mcp-stdio exercises all seven peer RPC methods end to end", { timeout: 30_000 }, async () => {
    const home = realpathSync(createShortTemporaryDirectory("adpm-", DAEMON_SOCKET_RESERVED_BYTES));
    const codexHome = path.join(home, ".codex");
    const workspace = path.join(home, "workspace");
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const socketPath = path.join(home, "ipc.sock");
    const prompts: string[] = [];
    const slowGate = Promise.withResolvers<void>();
    const slowStarted = Promise.withResolvers<void>();

    const manager = createScriptedAcpManager(async (prompt) => {
        prompts.push(prompt);
        if (prompt.includes("WAIT_FOR_CANCEL")) {
            slowStarted.resolve();
            await slowGate.promise;
            return "LATE_RESULT_AFTER_CANCEL";
        }
        if (prompt.includes("COMPUTE_PEER_ANSWER")) {
            return "PEER_ANSWER_42";
        }
        return "WORKER_READY";
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: workspace,
        repositoryRoot: REPO_ROOT
    });

    const coordinatorSession = "peer-mcp-coordinator";
    const environment = {
        ...chatgptSupergatewayEnvironment(
            { home, codexHome, repositoryRoot: REPO_ROOT },
            workspace,
            process.execPath,
            process.env.PATH ?? "/usr/bin:/bin"
        ),
        XACPX_ORCHESTRATION_SOCKET: socketPath,
        AUTODEV_XACPX_WORKSPACE: workspace,
        AUTODEV_XACPX_COORDINATOR_SESSION: coordinatorSession
    };
    const backend =
        process.platform === "darwin"
            ? externalMcpBackend("xacpx", REPO_ROOT, workspace, process.execPath, home, codexHome, { role: "orchestrator" })
            : {
                  command: process.execPath,
                  args: [path.join(REPO_ROOT, "runtime/src/mcp/launcher.ts"), "xacpx"]
              };

    const client = new Client({
        name: "autodev-peer-e2e",
        version: "1.0.0"
    });
    const transport = new StdioClientTransport({
        ...backend,
        env: environment,
        cwd: workspace,
        stderr: "pipe"
    });

    try {
        await client.connect(transport, { timeout: 20_000 });
        const listed = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
        for (const tool of REQUIRED_XACPX_PEER_TOOLS) {
            assert.ok(listed.has(tool), `xacpx mcp-stdio must expose ${tool}`);
        }
        assert.match(listed.get("peer_delegate")?.description ?? "", /prefer the unique sessionAlias/u);

        // Spawn a child worker through delegate_request + task_watch.
        const signedMeta = () => ({ [EXECUTION_CONTEXT_META_KEY]: issueTestDelegationContext(coordinatorSession, workspace) });
        const delegated = await client.callTool({
            name: "delegate_request",
            arguments: {
                targetAgent: "explorer",
                task: "Initial worker warmup",
                workingDirectory: workspace
            },
            _meta: signedMeta()
        });
        assert.notEqual(delegated.isError, true, JSON.stringify(delegated));
        const taskId = (delegated.structuredContent as { taskId: string }).taskId;
        const watchedTask = await client.callTool({
            name: "task_watch",
            arguments: { taskId, timeoutMs: 5000 }
        });
        assert.notEqual(watchedTask.isError, true);

        const agents = await client.callTool({
            name: "agent_list",
            arguments: {}
        });
        assert.notEqual(agents.isError, true);
        const agentList = (
            agents.structuredContent as {
                agents: Array<{
                    sessionAlias: string;
                    displayName: string;
                    workspace: string;
                }>;
            }
        ).agents;
        assert.equal(agentList.length, 1);
        const targetWorker = agentList[0]!;

        // 1. peer_delegate creates needs_confirmation and does NOT run until approved.
        const promptsBeforeDelegate = prompts.length;
        const created = await client.callTool({
            name: "peer_delegate",
            arguments: {
                targetAlias: targetWorker.displayName,
                targetWorkspace: targetWorker.workspace,
                task: "COMPUTE_PEER_ANSWER",
                requestId: "peer-req-1"
            },
            _meta: signedMeta()
        });
        assert.notEqual(created.isError, true, JSON.stringify(created));
        const createdRecord = created.structuredContent as XacpxPeerRequestRecord;
        assert.equal(createdRecord.requestId, "peer-req-1");
        assert.equal(createdRecord.status, "needs_confirmation");
        assert.equal(prompts.length, promptsBeforeDelegate);

        // Idempotent replay with identical inputs returns the same record.
        const replayed = await client.callTool({
            name: "peer_delegate",
            arguments: {
                targetAlias: targetWorker.displayName,
                targetWorkspace: targetWorker.workspace,
                task: "COMPUTE_PEER_ANSWER",
                requestId: "peer-req-1"
            }
        });
        assert.notEqual(replayed.isError, true);
        assert.equal((replayed.structuredContent as XacpxPeerRequestRecord).createdAt, createdRecord.createdAt);

        // 2. peer_list & 3. peer_get see the pending delegation.
        const listedPending = await client.callTool({
            name: "peer_list",
            arguments: { status: "needs_confirmation" }
        });
        assert.notEqual(listedPending.isError, true);
        assert.equal(
            (
                listedPending.structuredContent as {
                    requests: XacpxPeerRequestRecord[];
                }
            ).requests.length,
            1
        );
        const fetched = await client.callTool({
            name: "peer_get",
            arguments: { requestId: "peer-req-1" }
        });
        assert.notEqual(fetched.isError, true);
        assert.equal((fetched.structuredContent as XacpxPeerRequestRecord).status, "needs_confirmation");

        // 4. peer_approve starts execution and returns running immediately.
        const approved = await client.callTool({
            name: "peer_approve",
            arguments: { requestId: "peer-req-1" }
        });
        assert.notEqual(approved.isError, true, JSON.stringify(approved));
        const approvedRecord = approved.structuredContent as XacpxPeerRequestRecord;
        assert.equal(approvedRecord.status, "running");
        assert.equal(approvedRecord.approvedBy, coordinatorSession);

        // 5. peer_watch observes terminal completion with result.
        const watched = await client.callTool({
            name: "peer_watch",
            arguments: { requestId: "peer-req-1", timeoutMs: 5000 }
        });
        assert.notEqual(watched.isError, true, JSON.stringify(watched));
        const watchResult = watched.structuredContent as XacpxPeerWatchResult;
        assert.equal(watchResult.status, "terminal");
        assert.equal(watchResult.request.status, "completed");
        assert.equal(watchResult.request.result, "PEER_ANSWER_42");
        assert.equal(watchResult.request.resultTruncated, false);

        // 6. peer_confirm marks delivered.
        const confirmed = await client.callTool({
            name: "peer_confirm",
            arguments: { requestId: "peer-req-1" }
        });
        assert.notEqual(confirmed.isError, true, JSON.stringify(confirmed));
        const deliveredRecord = confirmed.structuredContent as XacpxPeerRequestRecord;
        assert.equal(deliveredRecord.status, "delivered");
        assert.ok(deliveredRecord.deliveredAt);

        // 7. peer_cancel withdraws unapproved request and cancels running request without backfilling.
        const withdrawnCreate = await client.callTool({
            name: "peer_delegate",
            arguments: {
                targetAlias: targetWorker.sessionAlias,
                task: "WITHDRAW_BEFORE_APPROVE",
                requestId: "peer-req-withdraw"
            },
            _meta: signedMeta()
        });
        assert.notEqual(withdrawnCreate.isError, true);
        const scopeActivity = () =>
            rpcOk(socketPath, "task.list", {
                coordinatorSession,
                workspace,
                activityOnly: true
            });
        assert.equal(await scopeActivity(), "approval_required");
        const withdrawn = await client.callTool({
            name: "peer_cancel",
            arguments: { requestId: "peer-req-withdraw" }
        });
        assert.notEqual(withdrawn.isError, true);
        assert.equal((withdrawn.structuredContent as XacpxPeerRequestRecord).status, "cancelled");
        assert.match(JSON.stringify(withdrawn.content), /withdrawn before approval; no target turn was started/u);
        assert.doesNotMatch(JSON.stringify(withdrawn.content), /target keeps running/u);
        const approveWithdrawn = await client.callTool({
            name: "peer_approve",
            arguments: { requestId: "peer-req-withdraw" }
        });
        assert.equal(approveWithdrawn.isError, true);

        const runningCreate = await client.callTool({
            name: "peer_delegate",
            arguments: {
                targetAlias: targetWorker.sessionAlias,
                task: "WAIT_FOR_CANCEL",
                requestId: "peer-req-cancel"
            },
            _meta: signedMeta()
        });
        assert.notEqual(runningCreate.isError, true);
        const runningApprove = await client.callTool({
            name: "peer_approve",
            arguments: { requestId: "peer-req-cancel" }
        });
        assert.notEqual(runningApprove.isError, true);
        await slowStarted.promise;

        const cancelled = await client.callTool({
            name: "peer_cancel",
            arguments: { requestId: "peer-req-cancel" }
        });
        assert.notEqual(cancelled.isError, true);
        assert.equal((cancelled.structuredContent as XacpxPeerRequestRecord).status, "cancelled");
        assert.match(JSON.stringify(cancelled.content), /If the target turn has already started, it is not interrupted/u);
        const watchCancelled = await client.callTool({
            name: "peer_watch",
            arguments: { requestId: "peer-req-cancel", timeoutMs: 2000 }
        });
        assert.notEqual(watchCancelled.isError, true);
        assert.equal(await scopeActivity(), "busy");
        assert.equal((watchCancelled.structuredContent as XacpxPeerWatchResult).request.status, "cancelled");

        // Let the underlying turn finish; cancelled record must NOT be overwritten.
        slowGate.resolve();
        await new Promise((resolve) => setTimeout(resolve, 50));
        const afterLateFinish = await client.callTool({
            name: "peer_get",
            arguments: { requestId: "peer-req-cancel" }
        });
        const finalCancelled = afterLateFinish.structuredContent as XacpxPeerRequestRecord;
        assert.equal(finalCancelled.status, "cancelled");
        assert.equal(finalCancelled.result, undefined);
        assert.equal(await scopeActivity(), "idle");
    } finally {
        slowGate.resolve();
        await Promise.allSettled([client.close(), transport.close()]);
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(home, { recursive: true, force: true });
    }
});

test("internal goal resource readiness uses the current Router allocation verdict without allocating work", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adpr-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(root, "ipc.sock");
    const policy = createSeededRoutingPolicy();
    for (const provider of policy.providerIds()) {
        policy.setProviderAssignment(provider, "subagent", { priority: "disabled", model: null });
    }
    const manager = new XacpxSessionManager({ policy });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        repositoryRoot: REPO_ROOT,
        coordinatorJournalDirectory: path.join(root, "journal")
    });
    try {
        const coordinatorSession = "provider-wait-coordinator";
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession, workspace: root });
        const probe = { coordinatorSession, workspace: root, activityOnly: true, providerWaitRole: "worker" };
        assert.deepEqual(await rpcOk(socketPath, "task.list", probe), { activity: "idle", providerReady: false });
        assert.equal((await sendIpc(socketPath, "task.list", { ...probe, workspace: REPO_ROOT })).ok, false);
        assert.equal((await sendIpc(socketPath, "task.list", { ...probe, providerWaitRole: "orchestrator" })).ok, false);

        policy.setProviderAssignment("codex", "subagent", { priority: 1, model: "gpt-6-luna" });
        assert.deepEqual(await rpcOk(socketPath, "task.list", probe), { activity: "idle", providerReady: true });
        assert.deepEqual(await rpcOk(socketPath, "task.list", { coordinatorSession }), []);
        policy.setProviderAssignment("codex", "subagent", { priority: "disabled", model: null });
        assert.deepEqual(await rpcOk(socketPath, "task.list", probe), { activity: "idle", providerReady: false });
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("goal provider readiness rechecks exact coordinator activity after awaiting the Router", { timeout: 20_000 }, async (t) => {
    const root = realpathSync(createShortTemporaryDirectory("adpw-", DAEMON_SOCKET_RESERVED_BYTES));
    const other = path.join(root, "other");
    mkdirSync(other);
    const socketPath = path.join(root, "ipc.sock");
    const policy = createSeededRoutingPolicy();
    for (const provider of policy.providerIds()) {
        policy.setProviderAssignment(provider, "subagent", {
            priority: provider === "claude" ? 1 : "disabled",
            model: provider === "claude" ? "sonnet" : null
        });
    }
    policy.setProviderLimits("claude", { acrossSessions: null, perSession: null });
    const tasks = new Map<
        string,
        { started: ReturnType<typeof Promise.withResolvers<void>>; finish: ReturnType<typeof Promise.withResolvers<void>> }
    >();
    const manager = createScriptedAcpManager(
        async (prompt) => {
            const held = [...tasks].find(([marker]) => prompt.includes(marker))?.[1];
            if (held) {
                held.started.resolve();
                await held.finish.promise;
            }
            return "READY";
        },
        { policy }
    );
    const coordinator = "provider-wait-local";
    const another = "provider-wait-other";
    let pendingReadiness: { started: ReturnType<typeof Promise.withResolvers<void>>; finish: ReturnType<typeof Promise.withResolvers<void>> } | null =
        null;
    const readinessReleases: (() => void)[] = [];
    const readEligibility = manager.hasEligibleProviderForRole.bind(manager);
    t.mock.method(manager, "hasEligibleProviderForRole", async (role: string, session: string) => {
        const eligible = await readEligibility(role, session);
        const held = session === coordinator ? pendingReadiness : null;
        if (held) {
            pendingReadiness = null;
            held.started.resolve();
            await held.finish.promise;
        }
        return eligible;
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        repositoryRoot: REPO_ROOT,
        coordinatorJournalDirectory: path.join(root, "journal")
    });
    const probe = { coordinatorSession: coordinator, workspace: root, activityOnly: true, providerWaitRole: "worker" };
    const holdReadiness = () => {
        const held = { started: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>() };
        pendingReadiness = held;
        readinessReleases.push(held.finish.resolve);
        return { ...held, reply: rpcOk(socketPath, "task.list", probe) };
    };
    const heldTask = async (session: string, cwd: string, marker: string) => {
        const held = { started: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>() };
        tasks.set(marker, held);
        const task = await rpcOk<{ taskId: string; workerSession: string }>(socketPath, "delegate.request", {
            sourceHandle: session,
            targetAgent: "worker",
            cwd,
            task: marker,
            executionContext: issueTestDelegationContext(session, cwd)
        });
        await held.started.promise;
        return {
            ...task,
            async finish() {
                held.finish.resolve();
                const settled = await rpcOk<{ status: string; task: { status: string } }>(socketPath, "task.watch", {
                    coordinatorSession: session,
                    taskId: task.taskId,
                    mode: "until_attention_or_terminal",
                    timeoutMs: 5000
                });
                assert.equal(settled.status, "terminal");
                assert.equal(settled.task.status, "completed");
            }
        };
    };
    try {
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession: coordinator, workspace: root });
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession: another, workspace: other });
        assert.deepEqual(await rpcOk(socketPath, "task.list", probe), { activity: "idle", providerReady: true });

        const busyProbe = holdReadiness();
        await busyProbe.started.promise;
        const localTask = await heldTask(coordinator, root, "HOLD_LOCAL_PROVIDER_READINESS");
        assert.equal(await rpcOk(socketPath, "task.list", { ...probe, providerWaitRole: undefined }), "busy");
        busyProbe.finish.resolve();
        assert.deepEqual(await busyProbe.reply, { activity: "busy", providerReady: false });
        await localTask.finish();

        const independentProbe = holdReadiness();
        await independentProbe.started.promise;
        const foreignTask = await heldTask(another, other, "HOLD_FOREIGN_PROVIDER_READINESS");
        independentProbe.finish.resolve();
        assert.deepEqual(await independentProbe.reply, { activity: "idle", providerReady: true });
        await foreignTask.finish();

        const target = await spawnWorker(socketPath, coordinator, "validator", root);
        const approvalProbe = holdReadiness();
        await approvalProbe.started.promise;
        const peer = await rpcOk<XacpxPeerRequestRecord>(socketPath, "peer.delegate", {
            originatorAlias: localTask.workerSession,
            targetAlias: target.workerSession,
            task: "review the fixture",
            requestId: "provider-wait-peer-approval",
            coordinatorSession: coordinator,
            executionContext: issueTestDelegationContext(coordinator, root)
        });
        assert.equal(peer.status, "needs_confirmation");
        approvalProbe.finish.resolve();
        assert.deepEqual(await approvalProbe.reply, { activity: "approval_required", providerReady: false });
    } finally {
        for (const release of readinessReleases) release();
        for (const held of tasks.values()) held.finish.resolve();
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("peer RPC enforces coordinator/worker authorization, isolation, queueing, bounding, and error sanitization", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adpa-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(root, "ipc.sock");
    const promptOrder: string[] = [];
    const activeTurnGate = Promise.withResolvers<void>();
    const activeTurnStarted = Promise.withResolvers<void>();

    const manager = createScriptedAcpManager(async (prompt) => {
        if (prompt.includes("HOLD_ACTIVE_TURN")) {
            promptOrder.push("active-start");
            activeTurnStarted.resolve();
            await activeTurnGate.promise;
            promptOrder.push("active-end");
            return "ACTIVE_DONE";
        }
        if (prompt.includes("QUEUED_PEER_TASK")) {
            promptOrder.push("peer-run");
            return "QUEUED_PEER_OK";
        }
        if (prompt.includes("FAIL_PEER_TASK")) {
            throw new Error("Boom line 1\n    at internalFrame (file.ts:1:1)\nBoom line 2");
        }
        if (prompt.includes("LARGE_PEER_OUTPUT")) {
            return "😀".repeat(5000);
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
        await rpcOk(socketPath, "coordinator.register_external", {
            coordinatorSession: "coord-a",
            workspace: root
        });
        await rpcOk(socketPath, "coordinator.register_external", {
            coordinatorSession: "coord-b",
            workspace: root
        });

        const workerA = await spawnWorker(socketPath, "coord-a", "explorer", root);
        const workerB = await spawnWorker(socketPath, "coord-a", "validator", root);
        const workerC = await spawnWorker(socketPath, "coord-a", "worker", root);
        const foreignWorker = await spawnWorker(socketPath, "coord-b", "explorer", root);

        // Self-delegation denied.
        const selfDelegation = await sendIpc(socketPath, "peer.delegate", {
            originatorAlias: workerA.workerSession,
            targetAlias: workerA.workerSession,
            task: "self",
            coordinatorSession: "coord-a"
        });
        assert.equal(selfDelegation.ok, false);
        assert.match(selfDelegation.error!.message, /self is not allowed/u);

        // Cross-coordinator target denied.
        const crossTarget = await sendIpc(socketPath, "peer.delegate", {
            originatorAlias: "coord-a",
            targetAlias: foreignWorker.workerSession,
            task: "cross-coord",
            coordinatorSession: "coord-a"
        });
        assert.equal(crossTarget.ok, false);
        assert.match(crossTarget.error!.message, /not found/u);

        // Workspace mismatch denied.
        const wrongWorkspace = await sendIpc(socketPath, "peer.delegate", {
            originatorAlias: "coord-a",
            targetAlias: workerB.workerSession,
            targetWorkspace: "wrong-workspace",
            task: "ws mismatch",
            coordinatorSession: "coord-a"
        });
        assert.equal(wrongWorkspace.ok, false);
        assert.match(wrongWorkspace.error!.message, /is in workspace/u);

        // Unknown parameter rejected fail-closed.
        const extraParameter = await sendIpc(socketPath, "peer.list", {
            callerAlias: "coord-a",
            coordinatorSession: "coord-a",
            unexpected: true
        });
        assert.equal(extraParameter.ok, false);

        // Worker A delegates to Worker B under coord-a.
        const created = await rpcOk<XacpxPeerRequestRecord>(socketPath, "peer.delegate", {
            originatorAlias: workerA.workerSession,
            targetAlias: workerB.workerSession,
            task: "QUEUED_PEER_TASK",
            requestId: "req-a-to-b",
            coordinatorSession: "coord-a",
            executionContext: issueTestDelegationContext("coord-a", root)
        });
        assert.equal(created.status, "needs_confirmation");

        // Conflicting requestId reuse rejected.
        const conflict = await sendIpc(socketPath, "peer.delegate", {
            originatorAlias: workerA.workerSession,
            targetAlias: workerB.workerSession,
            task: "DIFFERENT_TASK",
            requestId: "req-a-to-b",
            coordinatorSession: "coord-a"
        });
        assert.equal(conflict.ok, false);
        assert.match(conflict.error!.message, /already used by a different delegation/u);

        // Visibility: coord-a sees it, workerA & workerB see it, unrelated workerC & coord-b do NOT.
        assert.equal(
            (
                await rpcOk<XacpxPeerRequestRecord[]>(socketPath, "peer.list", {
                    callerAlias: "coord-a",
                    coordinatorSession: "coord-a"
                })
            ).length,
            1
        );
        assert.equal(
            (
                await rpcOk<XacpxPeerRequestRecord[]>(socketPath, "peer.list", {
                    callerAlias: workerA.workerSession,
                    coordinatorSession: "coord-a"
                })
            ).length,
            1
        );
        assert.equal(
            (
                await rpcOk<XacpxPeerRequestRecord[]>(socketPath, "peer.list", {
                    callerAlias: workerB.workerSession,
                    coordinatorSession: "coord-a"
                })
            ).length,
            1
        );
        assert.deepEqual(
            await rpcOk<XacpxPeerRequestRecord[]>(socketPath, "peer.list", {
                callerAlias: workerC.workerSession,
                coordinatorSession: "coord-a"
            }),
            []
        );
        assert.equal(
            await rpcOk<XacpxPeerRequestRecord | null>(socketPath, "peer.get", {
                requestId: "req-a-to-b",
                callerAlias: workerC.workerSession,
                coordinatorSession: "coord-a"
            }),
            null
        );
        assert.equal(
            await rpcOk<XacpxPeerRequestRecord | null>(socketPath, "peer.get", {
                requestId: "req-a-to-b",
                callerAlias: "coord-b",
                coordinatorSession: "coord-b"
            }),
            null
        );

        // Neither originator worker, target worker, nor foreign coordinator can approve.
        const workerApprove = await sendIpc(socketPath, "peer.approve", {
            requestId: "req-a-to-b",
            approverAlias: workerA.workerSession,
            coordinatorSession: "coord-a"
        });
        assert.equal(workerApprove.ok, false);
        const targetApprove = await sendIpc(socketPath, "peer.approve", {
            requestId: "req-a-to-b",
            approverAlias: workerB.workerSession,
            coordinatorSession: "coord-a"
        });
        assert.equal(targetApprove.ok, false);
        assert.match(targetApprove.error!.message, /cannot approve a delegation addressed to itself/u);
        const foreignApprove = await sendIpc(socketPath, "peer.approve", {
            requestId: "req-a-to-b",
            approverAlias: "coord-b",
            coordinatorSession: "coord-b"
        });
        assert.equal(foreignApprove.ok, false);

        // Start an active turn on workerB so peer.approve must queue behind it without interrupting.
        const activeSend = sendIpc(socketPath, "agent.send", {
            coordinatorSession: "coord-a",
            to: workerB.workerSession,
            message: "HOLD_ACTIVE_TURN"
        });
        await activeTurnStarted.promise;

        // Coordinator (even with :reset-<digits> suffix) can approve.
        const approved = await rpcOk<XacpxPeerRequestRecord>(socketPath, "peer.approve", {
            requestId: "req-a-to-b",
            approverAlias: "coord-a:reset-12345",
            coordinatorSession: "coord-a:reset-12345"
        });
        assert.equal(approved.status, "running");

        // Coordinator close is refused while peer work is active.
        const busyClose = await sendIpc(socketPath, "coordinator.close", {
            coordinatorSession: "coord-a"
        });
        assert.equal(busyClose.ok, false);
        assert.equal(busyClose.error?.code, "ORCHESTRATION_COORDINATOR_BUSY");

        // Release active turn; queued peer turn runs strictly after it completes.
        activeTurnGate.resolve();
        const activeSendReply = await activeSend;
        assert.equal(activeSendReply.ok, true);

        const watched = await rpcOk<XacpxPeerWatchResult>(socketPath, "peer.watch", {
            requestId: "req-a-to-b",
            timeoutMs: 5000
        });
        assert.equal(watched.status, "terminal");
        assert.equal(watched.request.status, "completed");
        assert.equal(watched.request.result, "QUEUED_PEER_OK");
        assert.deepEqual(promptOrder, ["active-start", "active-end", "peer-run"]);

        // Only originator (workerA) can confirm, not coordinator or target.
        const coordConfirm = await sendIpc(socketPath, "peer.confirm", {
            requestId: "req-a-to-b",
            originatorAlias: "coord-a"
        });
        assert.equal(coordConfirm.ok, false);
        const confirmed = await rpcOk<XacpxPeerRequestRecord>(socketPath, "peer.confirm", {
            requestId: "req-a-to-b",
            originatorAlias: workerA.workerSession
        });
        assert.equal(confirmed.status, "delivered");

        // Large output truncates cleanly on UTF-8 boundary; failure sanitizes stack lines
        // and retires the provider-failed worker transport so it cannot be reused.
        await rpcOk(socketPath, "peer.delegate", {
            originatorAlias: "coord-a",
            targetAlias: workerB.workerSession,
            task: "LARGE_PEER_OUTPUT",
            requestId: "req-large",
            coordinatorSession: "coord-a",
            executionContext: issueTestDelegationContext("coord-a", root)
        });
        await rpcOk(socketPath, "peer.approve", {
            requestId: "req-large",
            approverAlias: "coord-a",
            coordinatorSession: "coord-a"
        });
        const largeWatch = await rpcOk<XacpxPeerWatchResult>(socketPath, "peer.watch", {
            requestId: "req-large",
            timeoutMs: 5000
        });
        assert.equal(largeWatch.request.status, "completed");
        assert.equal(largeWatch.request.resultTruncated, true);
        assert.ok(Buffer.byteLength(largeWatch.request.result!, "utf8") <= 16 * 1024);
        assert.ok(largeWatch.request.result!.endsWith("\n[xacpx: result truncated]"));

        await rpcOk(socketPath, "peer.delegate", {
            originatorAlias: "coord-a",
            targetAlias: workerB.workerSession,
            task: "FAIL_PEER_TASK",
            requestId: "req-fail",
            coordinatorSession: "coord-a",
            executionContext: issueTestDelegationContext("coord-a", root)
        });
        await rpcOk(socketPath, "peer.approve", {
            requestId: "req-fail",
            approverAlias: "coord-a",
            coordinatorSession: "coord-a"
        });
        const failedWatch = await rpcOk<XacpxPeerWatchResult>(socketPath, "peer.watch", {
            requestId: "req-fail",
            timeoutMs: 5000
        });
        assert.equal(failedWatch.request.status, "failed");
        assert.equal(failedWatch.request.error, "Boom line 1 Boom line 2");
        assert.equal(manager.getPinnedSession(workerB.workerSession), null);
        const reuseFailedWorker = await sendIpc(socketPath, "peer.delegate", {
            originatorAlias: "coord-a",
            targetAlias: workerB.workerSession,
            task: "AFTER_RETIRE",
            requestId: "req-after-retire",
            coordinatorSession: "coord-a"
        });
        assert.equal(reuseFailedWorker.ok, false);

        assert.equal(sanitizePeerCompletionError(""), "Peer turn failed");
        assert.equal(boundPeerResult("short"), "short");
    } finally {
        activeTurnGate.resolve();
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("peer coordinator affinity pins all seven peer RPCs to the owning worker generation across cutover", async () => {
    assert.equal(
        orchestrationCoordinatorSession("peer.delegate", {
            coordinatorSession: "c1:reset-42"
        }),
        "c1"
    );
    assert.equal(
        orchestrationCoordinatorSession("peer.approve", {
            coordinatorSession: "c1"
        }),
        "c1"
    );
    assert.equal(orchestrationCoordinatorSession("peer.list", { coordinatorSession: "c1" }), "c1");
    assert.equal(orchestrationCoordinatorSession("peer.get", { coordinatorSession: "c1" }), "c1");
    assert.equal(orchestrationCoordinatorSession("peer.watch", { requestId: "r1" }), null);
    assert.equal(orchestrationPeerRequestId("peer.watch", { requestId: "r1" }), "r1");
    assert.equal(orchestrationPeerRequestId("peer.confirm", { requestId: "r2" }), "r2");
    assert.equal(orchestrationPeerRequestId("peer.cancel", { requestId: "r3" }), "r3");

    const root = realpathSync(createShortTemporaryDirectory("adpa-", DAEMON_SOCKET_RESERVED_BYTES));
    const publicSocket = path.join(root, "public.sock");
    const gen1Socket = path.join(root, "gen1.sock");
    const gen2Socket = path.join(root, "gen2.sock");

    const startReadinessHttp = async (): Promise<{
        server: HttpServer;
        port: number;
    }> => {
        const server = createHttpServer((_request, response) => {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(
                JSON.stringify({
                    status: "ready",
                    router: "codex-model-router",
                    lifecycle: { state: "ready", draining: false }
                })
            );
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as AddressInfo).port;
        return { server, port };
    };

    const gen1Http = await startReadinessHttp();
    const gen2Http = await startReadinessHttp();
    const gen1Manager = createScriptedAcpManager(async (prompt) => (prompt.includes("GEN1_PEER") ? "GEN1_PEER_DONE" : "GEN1_INIT"));
    const gen2Manager = createScriptedAcpManager(async () => "GEN2_UNEXPECTED");
    const gen1Ipc = await startXacpxOrchestrationIpcServer({
        socketPath: gen1Socket,
        manager: gen1Manager,
        authorizedWorkspaceRoot: root,
        repositoryRoot: REPO_ROOT
    });
    const gen2Ipc = await startXacpxOrchestrationIpcServer({
        socketPath: gen2Socket,
        manager: gen2Manager,
        authorizedWorkspaceRoot: root,
        repositoryRoot: REPO_ROOT
    });

    const ingress = new RouterIngress({ retirementDrainTimeoutMs: 10_000 });
    const router = new XacpxOrchestrationSocketRouter(
        publicSocket,
        (coordinatorSession, isClosingSession) => ingress.admitXacpxRequest(coordinatorSession, isClosingSession),
        (coordinatorSession, generationId) => ingress.releaseXacpxCoordinator(coordinatorSession, generationId)
    );

    try {
        await router.listen();
        router.registerGeneration("gen-1", gen1Socket);
        await ingress.activateGeneration({
            id: "gen-1",
            host: "127.0.0.1",
            port: gen1Http.port
        });

        await rpcOk(publicSocket, "coordinator.register_external", {
            coordinatorSession: "coord-gen1",
            workspace: root
        });
        const workerA = await spawnWorker(publicSocket, "coord-gen1", "explorer", root);
        const workerB = await spawnWorker(publicSocket, "coord-gen1", "validator", root);

        // Worker-originated peer request so originatorAlias !== coordinatorSession.
        const request1 = await rpcOk<XacpxPeerRequestRecord>(publicSocket, "peer.delegate", {
            originatorAlias: workerA.workerSession,
            targetAlias: workerB.workerSession,
            task: "GEN1_PEER",
            requestId: "req-cutover-1",
            coordinatorSession: "coord-gen1",
            executionContext: issueTestDelegationContext("coord-gen1", root)
        });
        assert.equal(request1.status, "needs_confirmation");

        const request2 = await rpcOk<XacpxPeerRequestRecord>(publicSocket, "peer.delegate", {
            originatorAlias: workerA.workerSession,
            targetAlias: workerB.workerSession,
            task: "GEN1_PEER_CANCEL",
            requestId: "req-cutover-2",
            coordinatorSession: "coord-gen1",
            executionContext: issueTestDelegationContext("coord-gen1", root)
        });
        assert.equal(request2.status, "needs_confirmation");

        // Cut over to Generation 2 while coord-gen1 stays pinned on Generation 1.
        router.registerGeneration("gen-2", gen2Socket);
        await ingress.activateGeneration({
            id: "gen-2",
            host: "127.0.0.1",
            port: gen2Http.port
        });

        const activityProbe = {
            coordinatorSession: "coord-gen1",
            workspace: root,
            activityOnly: true
        };
        assert.equal(await rpcOk(publicSocket, "task.list", activityProbe), "approval_required");
        const wrongWorkspace = await sendIpc(publicSocket, "task.list", {
            ...activityProbe,
            workspace: REPO_ROOT
        });
        assert.equal(wrongWorkspace.error?.code, "ORCHESTRATION_INVALID_REQUEST");

        // All peer RPCs for coord-gen1 — including peer.watch, peer.confirm, peer.cancel
        // which carry only requestId (no coordinatorSession) — still hit Generation 1!
        const approved = await rpcOk<XacpxPeerRequestRecord>(publicSocket, "peer.approve", {
            requestId: "req-cutover-1",
            approverAlias: "coord-gen1",
            coordinatorSession: "coord-gen1"
        });
        assert.equal(approved.status, "running");

        const watched = await rpcOk<XacpxPeerWatchResult>(publicSocket, "peer.watch", {
            requestId: "req-cutover-1",
            timeoutMs: 5000
        });
        assert.equal(watched.status, "terminal");
        assert.equal(watched.request.result, "GEN1_PEER_DONE");

        const confirmed = await rpcOk<XacpxPeerRequestRecord>(publicSocket, "peer.confirm", {
            requestId: "req-cutover-1",
            originatorAlias: workerA.workerSession
        });
        assert.equal(confirmed.status, "delivered");

        const cancelled = await rpcOk<XacpxPeerRequestRecord>(publicSocket, "peer.cancel", {
            requestId: "req-cutover-2",
            originatorAlias: workerA.workerSession
        });
        assert.equal(cancelled.status, "cancelled");

        // Unknown peer requestId routes to active gen-2 without leaking a bogus coordinator pin.
        const unknownWatch = await sendIpc(publicSocket, "peer.watch", {
            requestId: "never-created-req",
            timeoutMs: 0
        });
        assert.equal(unknownWatch.ok, false);
        assert.match(unknownWatch.error!.message, /not found/u);

        // If Generation 1 is lost, tracked peer requests fail with SESSION_GENERATION_LOST
        // rather than silently misrouting to Generation 2.
        const request3 = await rpcOk<XacpxPeerRequestRecord>(publicSocket, "peer.delegate", {
            originatorAlias: "coord-gen1",
            targetAlias: workerB.workerSession,
            task: "GEN1_LOST",
            requestId: "req-lost-1",
            coordinatorSession: "coord-gen1",
            executionContext: issueTestDelegationContext("coord-gen1", root)
        });
        assert.equal(request3.status, "needs_confirmation");

        ingress.failGeneration("gen-1");
        router.unregisterGeneration("gen-1");

        for (const [method, parameters] of [
            ["peer.watch", { requestId: "req-lost-1", timeoutMs: 0 }],
            ["peer.confirm", { requestId: "req-lost-1", originatorAlias: "coord-gen1" }],
            ["peer.cancel", { requestId: "req-lost-1", originatorAlias: "coord-gen1" }],
            ["peer.list", { callerAlias: "coord-gen1", coordinatorSession: "coord-gen1" }],
            ["task.list", activityProbe]
        ] as const) {
            const lost = await sendIpc(publicSocket, method, { ...parameters });
            assert.equal(lost.ok, false);
            assert.equal(lost.error?.code, "ORCHESTRATION_SESSION_GENERATION_LOST", `${method} must report lost owning generation`);
        }
    } finally {
        await router.close();
        await gen1Ipc.close();
        await gen2Ipc.close();
        await gen1Manager.closeAllSessions();
        await gen2Manager.closeAllSessions();
        await Promise.all(
            [gen1Http, gen2Http].map(
                ({ server }) =>
                    new Promise<void>((resolve, reject) => {
                        server.close((error) => (error ? reject(error) : resolve()));
                        server.closeAllConnections();
                    })
            )
        );
        rmSync(root, { recursive: true, force: true });
    }
});

test("checkGatewayXacpx verifies live tool surface, peer listing and message lookup readiness", async () => {
    const home = realpathSync(createShortTemporaryDirectory("adxr-", DAEMON_SOCKET_RESERVED_BYTES));
    const codexHome = path.join(home, ".codex");
    const workspace = path.join(home, "workspace");
    mkdirSync(workspace, { recursive: true });
    ensureLocalAdmission(codexHome);

    let mode:
        | "ok"
        | "missing-peer-tools"
        | "missing-eligibility"
        | "missing-batch"
        | "stale-single-constraint"
        | "stale-batch-constraint"
        | "eligibility-unsupported"
        | "invalid-eligibility"
        | "peer-unsupported"
        | "unexpected-peer-list"
        | "message-unsupported"
        | "unexpected-message" = "ok";
    const constraintSchema = z.toJSONSchema(providerRoutingIntentSchema, { io: "input" });
    delete constraintSchema.$schema;
    const httpServer = createHttpServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;

        const mcpServer = new McpServer({ name: "xacpx-readiness-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
        mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
            const tools =
                mode === "missing-peer-tools"
                    ? ["delegate_request", "task_get", "task_list", "task_watch", "task_cancel"]
                    : [...new Set([...missingRequiredXacpxTools([]), "provider_eligibility", "delegate_batch"])]
                          .filter((name) => mode !== "missing-eligibility" || name !== "provider_eligibility")
                          .filter((name) => mode !== "missing-batch" || name !== "delegate_batch");
            return {
                tools: tools.map((name) => ({
                    name,
                    inputSchema: {
                        type: "object",
                        properties:
                            name === "delegate_request" && mode !== "stale-single-constraint"
                                ? { routingConstraint: constraintSchema }
                                : name === "delegate_batch"
                                  ? {
                                        tasks: {
                                            type: "array",
                                            items: {
                                                type: "object",
                                                properties: {
                                                    ...(mode !== "stale-batch-constraint" && { routingConstraint: constraintSchema })
                                                }
                                            }
                                        }
                                    }
                                  : {}
                    }
                }))
            };
        });
        mcpServer.setRequestHandler(CallToolRequestSchema, async (request_) => {
            if (request_.params.name === "task_list") {
                return {
                    content: [{ type: "text", text: "[]" }],
                    structuredContent: { tasks: [] }
                };
            }
            if (request_.params.name === "provider_eligibility") {
                if (mode === "eligibility-unsupported") return { isError: true, content: [{ type: "text", text: "unsupported" }] };
                assert.deepEqual(request_.params.arguments, { role: "explorer" });
                return {
                    content: [{ type: "text", text: "eligibility" }],
                    structuredContent:
                        mode === "invalid-eligibility"
                            ? { capacityAvailable: false }
                            : {
                                  observedAt: "2026-12-24T12:00:00.000Z",
                                  role: "explorer",
                                  tier: "subagent",
                                  roleEnabled: true,
                                  capacityAvailable: false,
                                  recovery: null,
                                  candidates: [
                                      {
                                          provider: "codex",
                                          model: "gpt-6-luna",
                                          status: "excluded",
                                          reason: "quota_exhausted",
                                          detail: "quota exhausted"
                                      }
                                  ]
                              }
                };
            }
            if (request_.params.name === "agent_message_get") {
                if (mode === "message-unsupported") return { isError: true, content: [{ type: "text", text: "unsupported" }] };
                return {
                    content: [{ type: "text", text: "message lookup" }],
                    structuredContent: { message: mode === "unexpected-message" ? { messageId: "foreign" } : null }
                };
            }
            if (request_.params.name === "peer_list") {
                if (mode === "peer-unsupported") {
                    return {
                        isError: true,
                        content: [
                            {
                                type: "text",
                                text: "Unsupported XACPX orchestration RPC method: peer.list"
                            }
                        ]
                    };
                }
                if (mode === "unexpected-peer-list") {
                    return {
                        content: [{ type: "text", text: "unexpected" }],
                        structuredContent: { requests: [{ requestId: "leaked" }] }
                    };
                }
                return {
                    content: [{ type: "text", text: "[]" }],
                    structuredContent: { requests: [] }
                };
            }
            return {
                isError: true,
                content: [{ type: "text", text: "unexpected tool" }]
            };
        });

        const transport = new StreamableHTTPServerTransport({
            enableJsonResponse: true
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(request, response, body);
        await Promise.allSettled([transport.close(), mcpServer.close()]);
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;

    try {
        const gatewayDirectory = path.join(codexHome, "mcp-gateway");
        const generation = "generation-fixture";
        const generationDirectory = path.join(gatewayDirectory, generation);
        mkdirSync(generationDirectory, { recursive: true, mode: 0o700 });
        const { keyFile, headerFile } = mcpGatewayAuthPaths(codexHome);
        privateWrite(keyFile, "fixture-gateway-key\n");
        privateWrite(headerFile, "Bearer fixture-gateway-key\n");
        privateWrite(
            path.join(gatewayDirectory, "gateway.json"),
            JSON.stringify({
                version: 1,
                generation,
                node: process.execPath,
                supergateway: process.execPath,
                servicePath: path.dirname(process.execPath),
                workspace,
                role: "orchestrator",
                roles: ["orchestrator"],
                mcpPort: port,
                policyFile: path.join(REPO_ROOT, ".rulesync/permissions.jsonc"),
                policyDigest: "0".repeat(64),
                reviewed: { xacpx: [...missingRequiredXacpxTools([])] },
                grants: { xacpx: [...missingRequiredXacpxTools([])] }
            }) + "\n"
        );
        privateWrite(
            path.join(generationDirectory, "supergateway.json"),
            JSON.stringify({
                host: "127.0.0.1",
                port,
                logLevel: "none",
                logFormat: "json",
                healthEndpoint: ["/readyz"],
                mcpServers: {
                    "local-orchestrator-xacpx": {
                        path: "/local/orchestrator/xacpx",
                        url: "http://127.0.0.1:1/mcp/fixture",
                        type: "streamableHttp",
                        oauth2Bearer: "fixture",
                        outputTransport: "streamableHttp",
                        streamableHttpPath: "/mcp",
                        stateful: true,
                        apiKeyFile: keyFile
                    }
                }
            }) + "\n"
        );

        mode = "ok";
        assert.deepEqual(await checkGatewayXacpx(codexHome, home), [{ role: "orchestrator", status: "ok" }]);

        mode = "missing-peer-tools";
        assert.deepEqual(await checkGatewayXacpx(codexHome, home), [{ role: "orchestrator", status: "incomplete-tool-surface" }]);

        mode = "missing-eligibility";
        assert.deepEqual(await checkGatewayXacpx(codexHome, home), [{ role: "orchestrator", status: "incomplete-tool-surface" }]);
        mode = "missing-batch";
        assert.deepEqual(await checkGatewayXacpx(codexHome, home), [{ role: "orchestrator", status: "incomplete-tool-surface" }]);
        mode = "stale-single-constraint";
        assert.deepEqual(await checkGatewayXacpx(codexHome, home), [{ role: "orchestrator", status: "routing-constraint-contract-mismatch" }]);
        mode = "stale-batch-constraint";
        assert.deepEqual(await checkGatewayXacpx(codexHome, home), [{ role: "orchestrator", status: "routing-constraint-contract-mismatch" }]);
        mode = "eligibility-unsupported";
        assert.deepEqual(await checkGatewayXacpx(codexHome, home), [{ role: "orchestrator", status: "eligibility-capability-unavailable" }]);
        mode = "invalid-eligibility";
        assert.deepEqual(await checkGatewayXacpx(codexHome, home), [{ role: "orchestrator", status: "invalid-eligibility-verdict" }]);

        mode = "peer-unsupported";
        assert.deepEqual(await checkGatewayXacpx(codexHome, home), [{ role: "orchestrator", status: "peer-capability-unavailable" }]);

        mode = "unexpected-peer-list";
        assert.deepEqual(await checkGatewayXacpx(codexHome, home), [{ role: "orchestrator", status: "unexpected-peer-list" }]);

        mode = "message-unsupported";
        assert.deepEqual(await checkGatewayXacpx(codexHome, home), [{ role: "orchestrator", status: "message-capability-unavailable" }]);

        mode = "unexpected-message";
        assert.deepEqual(await checkGatewayXacpx(codexHome, home), [{ role: "orchestrator", status: "unexpected-message-record" }]);
    } finally {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        rmSync(home, { recursive: true, force: true });
    }
});

test("coordinator journal preserves completed work across IPC worker restart and quarantines uncertain execution", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adxr-", DAEMON_SOCKET_RESERVED_BYTES));
    const workspace = path.join(root, "workspace");
    const foreign = path.join(root, "foreign");
    const journal = path.join(root, "journal");
    const socketPath = path.join(root, "ipc.sock");
    mkdirSync(workspace);
    mkdirSync(foreign);
    const coordinatorSession = "recovery-fixture";
    let prompts = 0;
    const start = () =>
        startXacpxOrchestrationIpcServer({
            socketPath,
            manager: createScriptedAcpManager(async () => `RESULT_${++prompts}`),
            repositoryRoot: REPO_ROOT,
            coordinatorJournalDirectory: journal
        });
    let ipc = await start();
    const register = () =>
        rpcOk(socketPath, "coordinator.register_external", {
            coordinatorSession,
            workspace
        });
    try {
        await register();
        assert.equal(xacpxCheckpointRequiredVersion(journal, coordinatorSession, workspace), null);
        const first = await spawnWorker(socketPath, coordinatorSession, "explorer", workspace);
        const peer = await rpcOk<XacpxPeerRequestRecord>(socketPath, "peer.delegate", {
            coordinatorSession,
            originatorAlias: coordinatorSession,
            targetAlias: first.workerSession,
            task: "unapproved work",
            requestId: "pending-peer",
            executionContext: issueTestDelegationContext(coordinatorSession, workspace)
        });
        assert.equal(peer.status, "needs_confirmation");
        await ipc.close();
        assert.notEqual(xacpxCheckpointRequiredVersion(journal, coordinatorSession, workspace), null);
        assert.equal(xacpxCheckpointRequiredVersion(journal, coordinatorSession, foreign), null);
        ipc = await start();
        await register();
        const restored = await rpcOk<{ status: string; resultText: string }>(socketPath, "task.get", { coordinatorSession, taskId: first.taskId });
        assert.equal(restored.status, "completed");
        assert.equal(restored.resultText, "RESULT_1");
        const restoredPeer = await rpcOk<XacpxPeerRequestRecord>(socketPath, "peer.get", {
            coordinatorSession,
            callerAlias: coordinatorSession,
            requestId: peer.requestId
        });
        assert.equal(restoredPeer.status, "cancelled");
        assert.equal(prompts, 1, "restoration must not replay a task");
        const second = await spawnWorker(socketPath, coordinatorSession, "explorer", workspace);
        assert.notEqual(second.workerSession, first.workerSession);
        assert.equal(prompts, 2);
        const wrongWorkspace = await sendIpc(socketPath, "coordinator.register_external", {
            coordinatorSession,
            workspace: foreign
        });
        assert.equal(wrongWorkspace.ok, false);
        await ipc.close();

        // A terminal task is not proof its old executor exited. A dirty
        // checkpoint containing only terminal tasks must still be quarantined.
        const terminalCheckpoint = openXacpxCoordinatorJournal(journal, coordinatorSession, workspace);
        try {
            assert.ok(terminalCheckpoint.previous);
            const { recoveryTickets: _tickets, ...legacy } = terminalCheckpoint.previous;
            terminalCheckpoint.save({ ...legacy, mayHaveExecuted: true });
        } finally {
            terminalCheckpoint.close();
        }
        ipc = await start();
        await register();
        const terminalHistory = await rpcOk<{ status: string; resultText: string }>(socketPath, "task.get", {
            coordinatorSession,
            taskId: second.taskId
        });
        assert.equal(terminalHistory.status, "completed");
        assert.equal(terminalHistory.resultText, "RESULT_2");
        const deniedTerminal = await sendIpc(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "explorer",
            cwd: workspace,
            task: "must not execute",
            executionContext: issueTestDelegationContext(coordinatorSession, workspace)
        });
        assert.equal(deniedTerminal.error?.code, "ORCHESTRATION_RECOVERY_REQUIRED");
        await ipc.close();

        // Simulate a crash after durable admission, before terminal acknowledgement.
        const checkpoint = openXacpxCoordinatorJournal(journal, coordinatorSession, workspace);
        try {
            assert.ok(checkpoint.previous);
            const snapshot = checkpoint.previous;
            assert.equal(snapshot.mayHaveExecuted, true);
            const unfinished = snapshot.tasks.find((task) => task.taskId === second.taskId)!;
            unfinished.status = "running";
            // A false clean marker cannot make an unfinished record safe.
            checkpoint.save({ ...snapshot, mayHaveExecuted: false });
        } finally {
            checkpoint.close();
        }
        ipc = await start();
        await register();
        const uncertain = await rpcOk<{ status: string; summary: string }>(socketPath, "task.get", { coordinatorSession, taskId: second.taskId });
        assert.equal(uncertain.status, "failed");
        assert.match(uncertain.summary, /uncertain/u);
        const denied = await sendIpc(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "explorer",
            cwd: workspace,
            task: "must not execute",
            executionContext: issueTestDelegationContext(coordinatorSession, workspace)
        });
        assert.equal(denied.error?.code, "ORCHESTRATION_RECOVERY_REQUIRED");
        assert.equal(prompts, 2);
    } finally {
        await ipc.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("live journal owner reconciles only exact idle legacy quarantine without stopping unrelated coordinators", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adxlr-", DAEMON_SOCKET_RESERVED_BYTES));
    const journalRoot = path.join(root, "journal");
    const socketPath = path.join(root, "ipc.sock");
    const foreign = path.join(root, "foreign");
    mkdirSync(foreign);
    const coordinatorSession = "legacy-live";
    let prompts = 0;
    const start = () =>
        startXacpxOrchestrationIpcServer({
            socketPath,
            coordinatorJournalDirectory: journalRoot,
            repositoryRoot: REPO_ROOT,
            manager: createScriptedAcpManager(async () => `RESULT_${++prompts}`)
        });
    const initialIpc = await start();
    const register = (session = coordinatorSession) =>
        rpcOk(socketPath, "coordinator.register_external", {
            coordinatorSession: session,
            workspace: root
        });
    let original: Awaited<ReturnType<typeof spawnWorker>>;
    try {
        await register();
        original = await spawnWorker(socketPath, coordinatorSession, "explorer", root);
    } finally {
        await initialIpc.close();
    }
    const journal = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, root);
    try {
        assert.ok(journal.previous);
        const { recoveryTickets: _tickets, ...legacy } = journal.previous;
        journal.save({ ...legacy, mayHaveExecuted: true });
    } finally {
        journal.close();
    }
    const ipc = await start();
    try {
        await register();
        await register("unrelated");
        const other = await spawnWorker(socketPath, "unrelated", "explorer", root);
        const scope = { coordinatorSession, workspace: root };
        const report = ipc.operatorRecovery({ action: "inspect", ...scope }) as {
            checkpointDigest: string;
            legacyDirty: boolean;
            quarantined: boolean;
            liveOwner: boolean;
            tasks: Array<{ taskId: string }>;
        };
        assert.equal(report.legacyDirty, true);
        assert.equal(report.quarantined, true);
        assert.equal(report.liveOwner, true);
        assert.equal(report.tasks[0]?.taskId, original.taskId);
        const ownerCalls: string[] = [];
        const owner: NonNullable<Parameters<typeof createXacpxRecoveryCommandBackend>[1]> = async (request) => {
            ownerCalls.push(request.action);
            return ipc.operatorRecovery(request);
        };
        const inspected = await serveXacpxRecoveryCommand(journalRoot, ["inspect", coordinatorSession, root], owner);
        assert.equal(inspected.exitCode, 0);
        assert.deepEqual(ownerCalls, ["inspect"]);
        let rejectedCalls = 0;
        const unavailable = await serveXacpxRecoveryCommand(journalRoot, ["inspect", coordinatorSession, root], async () => {
            rejectedCalls++;
            throw new Error("fixture owner response unavailable");
        });
        assert.equal(unavailable.exitCode, 1);
        assert.equal(rejectedCalls, 1, "no alternate owner or retry on ambiguous failure");
        assert.throws(
            () =>
                ipc.operatorRecovery({
                    action: "inspect",
                    ...scope,
                    workspace: foreign
                }),
            /matching live coordinator/u
        );
        assert.throws(
            () =>
                ipc.operatorRecovery({
                    action: "reconcile",
                    ...scope,
                    checkpointDigest: "0".repeat(64),
                    evidence: "test evidence"
                }),
            /exact inspected/u
        );
        const denied = await sendIpc(socketPath, "coordinator.operator_recovery", {
            ...scope,
            action: "reconcile",
            checkpointDigest: report.checkpointDigest,
            evidence: "not an operator"
        });
        assert.equal(denied.ok, false, "ordinary orchestration RPC must never expose operator recovery");
        const reconciledByOwner = await serveXacpxRecoveryCommand(
            journalRoot,
            ["reconcile", coordinatorSession, root, report.checkpointDigest, "fixture verified predecessor settlement"],
            owner
        );
        assert.equal(reconciledByOwner.exitCode, 0);
        assert.deepEqual(ownerCalls, ["inspect", "reconcile"]);
        const restored = await rpcOk<{ resultText: string }>(socketPath, "task.get", { coordinatorSession, taskId: original.taskId });
        assert.equal(restored.resultText, "RESULT_1");
        const fresh = await spawnWorker(socketPath, coordinatorSession, "explorer", root);
        assert.notEqual(fresh.workerSession, original.workerSession);
        const reused = await spawnWorker(socketPath, "unrelated", "explorer", root);
        assert.equal(reused.workerSession, other.workerSession);
        assert.equal(prompts, 4, "no historical task was replayed");
    } finally {
        await ipc.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("[host] ACP launch gate settles even an immediately exiting executor", { timeout: 15_000 }, async () => {
    const root = realpathSync(createShortTemporaryDirectory("adaf-", DAEMON_SOCKET_RESERVED_BYTES));
    const journalRoot = path.join(root, "journal");
    const coordinatorSession = "fast-executor";
    const marker = path.join(root, "provider.json");
    const journal = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, root);
    const ticket = journal.createAttributedTicket(
        (id) => {
            journal.save({
                version: 1,
                coordinatorSession,
                workspaceRoot: root,
                createdAt: new Date().toISOString(),
                mayHaveExecuted: true,
                recoveryTickets: [id],
                tasks: [],
                groups: [],
                peers: []
            });
        },
        {
            workerSession: "fast-worker",
            taskId: "fast-task",
            role: "explorer",
            provider: "fixture",
            model: "fixture-model",
            transport: "acp"
        }
    );
    assert.ok(ticket.diagnostics !== undefined);
    const supervisor = fileURLToPath(new URL("../src/xacpx/executor-supervisor.ts", import.meta.url));
    const child = spawn(process.execPath, [supervisor, "--receipt", "--diagnostics"], {
        stdio: ["pipe", "pipe", "ignore", "ipc", ticket.receipt, "ignore", ticket.diagnostics]
    });
    closeSync(ticket.receipt);
    closeSync(ticket.diagnostics);
    try {
        const exit = once(child, "exit", { signal: AbortSignal.timeout(10_000) });
        child.send({
            type: "start",
            launch: {
                program: process.execPath,
                programArgs: [
                    "-e",
                    "require('node:fs').writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid, hasIpc: typeof process.send === 'function', value: process.env.AUTODEV_GATE_FIXTURE }))"
                ],
                args: [marker],
                env: { AUTODEV_GATE_FIXTURE: 'literal $HOME ; "quoted"' },
                cwd: root,
                command: "fixture",
                provider: "fixture"
            }
        });
        const [code, signal] = await exit;
        assert.equal(code, 0);
        assert.equal(signal, null);
        const provider = JSON.parse(readFileSync(marker, "utf8")) as {
            pid: number;
            hasIpc: boolean;
            value: string;
        };
        assert.equal(provider.hasIpc, false, "provider must not inherit the private gate channel");
        assert.equal(provider.value, 'literal $HOME ; "quoted"');
        const receipt = journal.inspectTickets(journal.readCurrent()?.recoveryTickets)?.[0];
        assert.equal(receipt?.state, "settled");
        const identity = receipt?.diagnostics?.find((event) => event.event === "process_identity");
        assert.equal(identity?.executorPid, provider.pid, "exec must retain the already observed identity");
        assert.equal(receipt?.diagnostics?.at(-1)?.event, "settlement");
    } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        journal.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("[host] independent ACP supervisor settles after broker death and restores coordinator without replay", { timeout: 20_000 }, async () => {
    const root = realpathSync(createShortTemporaryDirectory("adar-", DAEMON_SOCKET_RESERVED_BYTES));
    const journalRoot = path.join(root, "journal");
    const socketPath = path.join(root, "ipc.sock");
    const coordinatorSession = "receipt-fixture";
    const journal = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, root);
    const ids: string[] = [];
    const createdAt = new Date().toISOString();
    const ticket = journal.createAttributedTicket(
        (id) => {
            ids.push(id);
            journal.save({
                version: 1,
                coordinatorSession,
                workspaceRoot: root,
                createdAt,
                mayHaveExecuted: true,
                recoveryTickets: ids,
                tasks: [],
                groups: [],
                peers: []
            });
        },
        {
            workerSession: "fixture-worker",
            taskId: "fixture-task",
            role: "explorer",
            provider: "fixture",
            model: "fixture-model",
            transport: "acp"
        }
    );
    assert.ok(ticket.diagnostics !== undefined);
    const supervisor = fileURLToPath(new URL("../src/xacpx/executor-supervisor.ts", import.meta.url));
    // The disposable broker owns IPC, then dies without requesting cleanup.
    // The actual detached supervisor must settle the real provider process.
    const brokerSource = `
    import { spawn } from "node:child_process";
    const child = spawn(process.execPath, [${JSON.stringify(supervisor)}, "--receipt", "--diagnostics"], {
      detached: true, stdio: ["pipe", "pipe", "ignore", "ipc", 3, "ignore", 4]
    });
    child.stdout.pipe(process.stdout);
    child.send({type:"start", launch:{
      program:process.execPath, programArgs:["-e", "console.log(process.pid); setInterval(()=>{},1000)"],
      args:[], env:process.env, cwd:${JSON.stringify(root)}, command:"fixture", provider:"fixture"
    }});
  `;
    const broker = spawn(process.execPath, ["--input-type=module", "-e", brokerSource], {
        stdio: ["ignore", "pipe", "pipe", ticket.receipt, ticket.diagnostics]
    });
    closeSync(ticket.receipt);
    closeSync(ticket.diagnostics);
    journal.close();
    let ipc: Awaited<ReturnType<typeof startXacpxOrchestrationIpcServer>> | undefined;
    try {
        const [chunk] = await once(broker.stdout!, "data", {
            signal: AbortSignal.timeout(5000)
        });
        const providerPid = Number(String(chunk).trim());
        assert.ok(Number.isSafeInteger(providerPid) && providerPid > 0);
        // Allow the real process-tree observer to establish the provider root.
        await new Promise<void>((resolve) => setTimeout(resolve, 600));
        assert.equal(xacpxCheckpointRequiredVersion(journalRoot, coordinatorSession, root), 2);
        let prompts = 0;
        ipc = await startXacpxOrchestrationIpcServer({
            socketPath,
            coordinatorJournalDirectory: journalRoot,
            repositoryRoot: REPO_ROOT,
            manager: createScriptedAcpManager(async () => `FRESH_${++prompts}`)
        });
        await rpcOk(socketPath, "coordinator.register_external", {
            coordinatorSession,
            workspace: root
        });
        const delegate = () =>
            sendIpc(socketPath, "delegate.request", {
                sourceHandle: coordinatorSession,
                targetAgent: "explorer",
                cwd: root,
                task: "fresh only",
                executionContext: issueTestDelegationContext(coordinatorSession, root)
            });
        assert.equal((await delegate()).error?.code, "ORCHESTRATION_RECOVERY_REQUIRED");
        const inspection = ipc.operatorRecovery({
            action: "inspect",
            coordinatorSession,
            workspace: root
        }) as {
            executorReceipts: Array<{
                state: string;
                diagnostics: Array<Record<string, unknown>>;
            }>;
        };
        const diagnostics = inspection.executorReceipts[0]?.diagnostics ?? [];
        assert.equal(inspection.executorReceipts[0]?.state, "unrecorded");
        assert.deepEqual(diagnostics[0]?.attribution, {
            workerSession: "fixture-worker",
            taskId: "fixture-task",
            role: "explorer",
            provider: "fixture",
            model: "fixture-model",
            transport: "acp"
        });
        const observed = diagnostics.find((entry) => entry.event === "process_identity");
        assert.equal(observed?.executorPid, providerPid);
        assert.equal(typeof observed?.supervisorStart, "string");
        assert.equal(typeof observed?.executorStart, "string");
        const exited = once(broker, "exit");
        broker.kill("SIGKILL");
        await exited;
        // The live successor must reconcile without a new delegate request.
        // Its clean checkpoint retires the settled ticket, so observing the
        // receipt file after automatic recovery would be inherently racy.
        const inspect = () =>
            ipc!.operatorRecovery({
                action: "inspect",
                coordinatorSession,
                workspace: root
            }) as { quarantined: boolean; recoveryTickets: number };
        await waitForCoordinatorRecovery(inspect, 10_000);
        assert.equal(inspect().recoveryTickets, 0);
        assert.throws(() => process.kill(providerPid, 0), { code: "ESRCH" });
        const fresh = await spawnWorker(socketPath, coordinatorSession, "explorer", root);
        assert.ok(fresh.taskId);
        assert.equal(prompts, 1);
    } finally {
        if (broker.exitCode === null && broker.signalCode === null) broker.kill("SIGKILL");
        await ipc?.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("legacy journal recovery requires an exact offline operator attestation", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adal-", DAEMON_SOCKET_RESERVED_BYTES));
    const journalRoot = path.join(root, "journal");
    const coordinatorSession = "legacy-fixture";
    const journal = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, root);
    const snapshot = {
        version: 1 as const,
        coordinatorSession,
        workspaceRoot: root,
        createdAt: new Date().toISOString(),
        mayHaveExecuted: true,
        tasks: [],
        groups: [],
        peers: []
    };
    try {
        journal.save(snapshot);
        const refusedLiveOfflineRead = await serveXacpxRecoveryCommand(journalRoot, ["inspect-offline", coordinatorSession, root]);
        assert.equal(refusedLiveOfflineRead.exitCode, 1);
        journal.close();
        const unexpectedLive = async () => assert.fail("exclusive offline ownership must not contact the live owner");
        const inspectedOffline = await serveXacpxRecoveryCommand(journalRoot, ["inspect", coordinatorSession, root], unexpectedLive);
        assert.equal(inspectedOffline.exitCode, 0);
        const mismatchedWorkspace = await serveXacpxRecoveryCommand(journalRoot, ["inspect", coordinatorSession, journalRoot], unexpectedLive);
        assert.equal(mismatchedWorkspace.exitCode, 1);
        const reopened = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, root);
        const digest = createHash("sha256").update(JSON.stringify(reopened.previous)).digest("hex");
        reopened.close();
        const wrongDigest = await serveXacpxRecoveryCommand(journalRoot, ["reconcile", coordinatorSession, root, "wrong", "fixture evidence"]);
        assert.equal(wrongDigest.exitCode, 1);
        const reconciledCommand = await serveXacpxRecoveryCommand(journalRoot, [
            "reconcile",
            coordinatorSession,
            root,
            digest,
            "fixture: prior executor settlement verified"
        ]);
        assert.equal(reconciledCommand.exitCode, 0);
        const reconciled = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, root);
        try {
            assert.deepEqual(reconciled.previous, {
                ...snapshot,
                mayHaveExecuted: false,
                recoveryTickets: []
            });
            const [directory] = readdirSync(journalRoot);
            assert.ok(readdirSync(path.join(journalRoot, directory!)).some((file) => file.startsWith("operator-reconciliation-")));
        } finally {
            reconciled.close();
        }
    } finally {
        journal.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("settled ephemeral and failed persistent turns publish clean checkpoints before Router shutdown", async () => {
    for (const scenario of [
        { parallel: true, stopReason: "end_turn", status: "completed" },
        { parallel: false, stopReason: "refusal", status: "failed" }
    ] as const) {
        const root = realpathSync(createShortTemporaryDirectory("adxs-", DAEMON_SOCKET_RESERVED_BYTES));
        const journal = path.join(root, "journal");
        const socketPath = path.join(root, "ipc.sock");
        const coordinatorSession = "settled-fixture";
        let closes = 0;
        const manager = createScriptedAcpManager(async () => "fixture result", {
            stopReason: scenario.stopReason,
            onClose: async () => {
                closes += 1;
            }
        });
        const ipc = await startXacpxOrchestrationIpcServer({
            socketPath,
            manager,
            repositoryRoot: REPO_ROOT,
            coordinatorJournalDirectory: journal
        });
        try {
            await rpcOk(socketPath, "coordinator.register_external", {
                coordinatorSession,
                workspace: root
            });
            const { taskId, workerSession } = await rpcOk<{
                taskId: string;
                workerSession: string;
            }>(socketPath, "delegate.request", {
                sourceHandle: coordinatorSession,
                targetAgent: "explorer",
                cwd: root,
                task: "settled fixture",
                parallel: scenario.parallel,
                executionContext: issueTestDelegationContext(coordinatorSession, root)
            });
            const watched = await rpcOk<{ task: { status: string } }>(socketPath, "task.watch", {
                coordinatorSession,
                taskId,
                timeoutMs: 5000
            });
            assert.equal(watched.task.status, scenario.status);
            assert.equal(closes, 1);
            assert.equal(manager.getPinnedSession(workerSession), null);
            // Cross another IPC boundary so the operation's completion finalizer
            // has run, then inspect the durable snapshot while the owner is alive.
            await rpcOk(socketPath, "task.list", { coordinatorSession });
            const [directory] = readdirSync(journal);
            assert.ok(directory);
            const checkpoint = JSON.parse(readFileSync(path.join(journal, directory, "checkpoint.json"), "utf8"));
            assert.equal(checkpoint.mayHaveExecuted, false);
            assert.equal(checkpoint.tasks[0].status, scenario.status);
        } finally {
            await ipc.close();
            rmSync(root, { recursive: true, force: true });
        }
    }
});

test("shutdown checkpoints idle coordinators independently of unsettled work in another scope", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adxd-", DAEMON_SOCKET_RESERVED_BYTES));
    const journal = path.join(root, "journal");
    const socketPath = path.join(root, "ipc.sock");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const manager = createScriptedAcpManager(async (prompt) => {
        if (prompt.includes("HOLD_SHUTDOWN_FIXTURE")) {
            started.resolve();
            await release.promise;
        }
        return "fixture result";
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        repositoryRoot: REPO_ROOT,
        coordinatorJournalDirectory: journal
    });
    try {
        for (const coordinatorSession of ["busy", "idle"]) {
            await rpcOk(socketPath, "coordinator.register_external", {
                coordinatorSession,
                workspace: root
            });
        }
        const idle = await spawnWorker(socketPath, "idle", "explorer", root);
        const busy = await rpcOk<{ taskId: string }>(socketPath, "delegate.request", {
            sourceHandle: "busy",
            targetAgent: "explorer",
            cwd: root,
            task: "HOLD_SHUTDOWN_FIXTURE",
            executionContext: issueTestDelegationContext("busy", root)
        });
        await started.promise;
        const closing = ipc.close();
        assert.equal(ipc.close(), closing, "concurrent shutdown callers share settlement");
        // Wait for the idle owner's lease to be released, while the other
        // coordinator's turn intentionally remains unsettled.
        const deadline = Date.now() + 5000;
        while (xacpxCheckpointRequiredVersion(journal, "idle", root) === null && Date.now() < deadline) {
            await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
        assert.notEqual(xacpxCheckpointRequiredVersion(journal, "idle", root), null);
        assert.equal(xacpxCheckpointRequiredVersion(journal, "busy", root), null);
        const checkpoint = openXacpxCoordinatorJournal(journal, "idle", root);
        try {
            assert.equal(checkpoint.previous?.mayHaveExecuted, false);
            assert.equal(checkpoint.previous?.tasks[0]?.taskId, idle.taskId);
        } finally {
            checkpoint.close();
        }
        release.resolve();
        await closing;
        const settled = openXacpxCoordinatorJournal(journal, "busy", root);
        try {
            const task = settled.previous?.tasks.find(({ taskId }) => taskId === busy.taskId);
            assert.ok(task);
            assert.equal(task.status, "cancelled");
            assert.equal(task.failureKind, "cancelled");
            assert.match(task.summary, /orchestration shutdown/iu);
            assert.ok(task.cancelRequestedAt && task.cancelCompletedAt && task.cancelCompletedAt >= task.cancelRequestedAt);
            assert.ok(task.events.some(({ type, summary }) => type === "cancel_requested" && /orchestration shutdown/iu.test(summary ?? "")));
            assert.match(task.resultText, /fixture result/u);
            assert.match(task.resultText, /Incomplete/u);
            assert.equal(settled.previous?.mayHaveExecuted, false);
        } finally {
            settled.close();
        }
    } finally {
        release.resolve();
        await ipc.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("sequential delegation reuses only an idle persistent worker in the same coordinator and cwd", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adxr-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(root, "ipc.sock");
    const otherCwd = path.join(root, "other");
    mkdirSync(otherCwd);
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const manager = createScriptedAcpManager(async (prompt, sessionId) => {
        if (prompt.includes("HOLD_REUSE_FIXTURE")) {
            started.resolve();
            await gate.promise;
        }
        const label = prompt.endsWith("FIRST") ? "FIRST" : prompt.endsWith("SECOND") ? "SECOND" : "OTHER";
        return `${sessionId}:${label}`;
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        repositoryRoot: REPO_ROOT
    });
    const delegate = (coordinatorSession: string, cwd: string, task: string, isParallel = false) =>
        rpcOk<{ taskId: string; workerSession: string }>(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "explorer",
            cwd,
            task,
            parallel: isParallel,
            executionContext: issueTestDelegationContext(coordinatorSession, root)
        });
    const watch = (coordinatorSession: string, taskId: string) =>
        rpcOk<{ status: string; task: { status: string; resultText: string } }>(socketPath, "task.watch", {
            coordinatorSession,
            taskId,
            mode: "until_attention_or_terminal",
            timeoutMs: 5000
        });
    try {
        for (const coordinatorSession of ["reuse-a", "reuse-b"]) {
            await rpcOk(socketPath, "coordinator.register_external", {
                coordinatorSession,
                workspace: root
            });
        }
        const first = await delegate("reuse-a", root, "FIRST");
        const firstResult = await watch("reuse-a", first.taskId);
        assert.equal(firstResult.task.status, "completed");
        const second = await delegate("reuse-a", root, "SECOND");
        const secondResult = await watch("reuse-a", second.taskId);
        assert.equal(secondResult.task.status, "completed");
        assert.notEqual(first.taskId, second.taskId);
        assert.equal(second.workerSession, first.workerSession);
        assert.match(firstResult.task.resultText, /:FIRST$/u);
        assert.match(secondResult.task.resultText, /:SECOND$/u);
        assert.equal(secondResult.task.resultText.replace(/:SECOND$/u, ""), firstResult.task.resultText.replace(/:FIRST$/u, ""));
        assert.equal(manager.canReuseIdleSession(first.workerSession), true);
        const original = await rpcOk<{ resultText: string; status: string }>(socketPath, "task.get", {
            coordinatorSession: "reuse-a",
            taskId: first.taskId
        });
        assert.equal(original.resultText, firstResult.task.resultText);
        assert.equal(original.status, "completed");
        const parallel = await delegate("reuse-a", root, "PARALLEL", true);
        assert.notEqual(parallel.workerSession, first.workerSession);
        assert.equal((await watch("reuse-a", parallel.taskId)).task.status, "completed");
        assert.equal(manager.getPinnedSession(parallel.workerSession), null);
        const other = await delegate("reuse-a", otherCwd, "OTHER DIRECTORY");
        assert.notEqual(other.workerSession, first.workerSession);
        assert.equal((await watch("reuse-a", other.taskId)).task.status, "completed");
        const foreign = await delegate("reuse-b", root, "OTHER COORDINATOR");
        assert.notEqual(foreign.workerSession, first.workerSession);
        assert.equal((await watch("reuse-b", foreign.taskId)).task.status, "completed");
        const active = await delegate("reuse-a", root, "HOLD_REUSE_FIXTURE");
        assert.equal(active.workerSession, first.workerSession);
        await started.promise;
        const concurrent = await delegate("reuse-a", root, "CONCURRENT");
        assert.notEqual(concurrent.workerSession, active.workerSession);
        gate.resolve();
        assert.equal((await watch("reuse-a", active.taskId)).task.status, "completed");
        assert.equal((await watch("reuse-a", concurrent.taskId)).task.status, "completed");
        await manager.closeSession(first.workerSession);
        assert.equal(manager.canReuseIdleSession(first.workerSession), false);
        const afterClose = await delegate("reuse-a", root, "AFTER CLOSE");
        assert.notEqual(afterClose.workerSession, first.workerSession);
        assert.equal((await watch("reuse-a", afterClose.taskId)).task.status, "completed");
    } finally {
        gate.resolve();
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("recovered receipt-aware coordinator requires exact trusted attestation and retains receipt evidence", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adatr-", DAEMON_SOCKET_RESERVED_BYTES));
    const journalRoot = path.join(root, "journal");
    const socketPath = path.join(root, "ipc.sock");
    const coordinatorSession = "ticket-recovery";
    let prompts = 0;
    const start = () =>
        startXacpxOrchestrationIpcServer({
            socketPath,
            coordinatorJournalDirectory: journalRoot,
            repositoryRoot: REPO_ROOT,
            manager: createScriptedAcpManager(async () => `RESULT_${++prompts}`)
        });
    const initialIpc = await start();
    let descriptor: number | undefined;
    const scope = { coordinatorSession, workspace: root };
    const register = () => rpcOk(socketPath, "coordinator.register_external", scope);
    let original: Awaited<ReturnType<typeof spawnWorker>>;
    try {
        await register();
        original = await spawnWorker(socketPath, coordinatorSession, "explorer", root);
    } finally {
        await initialIpc.close();
    }
    const journal = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, root);
    let ticketId = "";
    try {
        const previous = journal.previous;
        assert.ok(previous);
        descriptor = journal.createTicket((id) => {
            ticketId = id;
            journal.save({
                ...previous,
                mayHaveExecuted: true,
                recoveryTickets: [id]
            });
        });
    } finally {
        journal.close();
    }
    const ipc = await start();
    try {
        await register();
        const delegate = () =>
            sendIpc(socketPath, "delegate.request", {
                sourceHandle: coordinatorSession,
                targetAgent: "explorer",
                cwd: root,
                task: "new work",
                executionContext: issueTestDelegationContext(coordinatorSession, root)
            });
        assert.equal((await delegate()).error?.code, "ORCHESTRATION_RECOVERY_REQUIRED");
        type Report = {
            checkpointDigest: string;
            quarantined: boolean;
            settledTickets: number;
            executorReceipts: Array<{
                ticketId: string;
                state: string;
                reason?: string;
            }>;
        };
        const inspect = () => ipc.operatorRecovery({ action: "inspect", ...scope }) as Report;
        const initial = inspect();
        assert.equal(initial.quarantined, true);
        assert.equal(initial.settledTickets, 0);
        assert.equal(initial.executorReceipts[0]?.state, "unrecorded");
        const retire = () => sendIpc(socketPath, XACPX_WORKSPACE_RETIRE_METHOD, scope);
        assert.equal((await retire()).error?.code, "ORCHESTRATION_RECOVERY_REQUIRED");
        assert.equal(inspect().checkpointDigest, initial.checkpointDigest);
        // The previous supervisor can still write on its original inode.
        writeSync(descriptor, "failed=observation_failed\n");
        closeSync(descriptor);
        descriptor = undefined;
        const failed = inspect();
        assert.notEqual(failed.checkpointDigest, initial.checkpointDigest);
        assert.equal(failed.executorReceipts[0]?.reason, "observation_failed");
        assert.equal(failed.settledTickets, 0);
        assert.throws(
            () =>
                ipc.operatorRecovery({
                    action: "reconcile",
                    ...scope,
                    checkpointDigest: initial.checkpointDigest,
                    evidence: "fixture verified predecessor settlement"
                }),
            /exact inspected/u
        );
        assert.equal((await delegate()).error?.code, "ORCHESTRATION_RECOVERY_REQUIRED");
        const denied = await sendIpc(socketPath, "coordinator.operator_recovery", {
            action: "reconcile",
            ...scope,
            checkpointDigest: failed.checkpointDigest,
            evidence: "ordinary tool caller"
        });
        assert.equal(denied.ok, false);
        assert.deepEqual(
            ipc.operatorRecovery({
                action: "reconcile",
                ...scope,
                checkpointDigest: failed.checkpointDigest,
                evidence: "fixture independently verified predecessor settlement"
            }),
            { reconciled: true, coordinatorSession }
        );
        const [directory] = readdirSync(journalRoot);
        const journalDirectory = path.join(journalRoot, directory!);
        assert.equal(readFileSync(path.join(journalDirectory, `executor-${ticketId}.receipt`), "utf8").trim(), "failed=observation_failed");
        const auditFile = readdirSync(journalDirectory).find((file) => file.startsWith("operator-reconciliation-"));
        assert.ok(auditFile);
        const audit = JSON.parse(readFileSync(path.join(journalDirectory, auditFile), "utf8"));
        assert.equal(audit.executorReceipts[0].ticketId, ticketId);
        assert.equal(audit.executorReceipts[0].state, "failed");
        assert.deepEqual(audit.acpExecutors, [], "legacy tickets contain no trusted executor binding");
        assert.equal(
            lastOperatorExecutorReconciliationAt(journalRoot, {
                coordinatorSession,
                executorId: ticketId,
                workerSession: original.workerSession,
                provider: "fixture",
                model: "fixture",
                receiptDigest: audit.executorReceipts[0].recordDigest
            }),
            null
        );
        const restored = await rpcOk<{ resultText: string }>(socketPath, "task.get", { coordinatorSession, taskId: original.taskId });
        assert.equal(restored.resultText, "RESULT_1");
        const retired = await sendIpc(socketPath, "coordinator.close", {
            ...scope,
            requireIdle: true
        });
        assert.deepEqual(retired.result, { coordinatorSession, closed: true });
        await register();
        const retained = await rpcOk<{ resultText: string }>(socketPath, "task.get", { coordinatorSession, taskId: original.taskId });
        assert.equal(retained.resultText, "RESULT_1");
        const fresh = await spawnWorker(socketPath, coordinatorSession, "explorer", root);
        assert.notEqual(fresh.workerSession, original.workerSession);
        assert.equal(prompts, 2, "no historical work is replayed");
    } finally {
        if (descriptor !== undefined) closeSync(descriptor);
        await ipc.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("offline operator recovery refuses malformed receipts without modifying the checkpoint", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adair-", DAEMON_SOCKET_RESERVED_BYTES));
    const journalRoot = path.join(root, "journal");
    const coordinatorSession = "invalid-receipt";
    const journal = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, root);
    try {
        const descriptor = journal.createTicket((id) =>
            journal.save({
                version: 1,
                coordinatorSession,
                workspaceRoot: root,
                createdAt: new Date().toISOString(),
                mayHaveExecuted: true,
                recoveryTickets: [id],
                tasks: [],
                groups: [],
                peers: []
            })
        );
        try {
            writeSync(descriptor, "settled=1\ninvalid\n");
        } finally {
            closeSync(descriptor);
        }
        const snapshot = journal.readCurrent();
        assert.ok(snapshot);
        const report = inspectCoordinatorCheckpoint(snapshot, journal.inspectTickets(snapshot.recoveryTickets));
        assert.equal(report.executorReceipts?.[0]?.state, "invalid");
        assert.equal(report.settledTickets, 0);
        journal.close();
        let exitCode = 0;
        const cli = createXacpxRecoveryCli(createXacpxRecoveryCommandBackend(journalRoot));
        await cli.serve(["reconcile", coordinatorSession, root, report.checkpointDigest, "fixture evidence"], {
            exit: (code) => {
                exitCode = code;
            }
        });
        assert.equal(exitCode, 1);
        const reopened = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, root);
        try {
            assert.deepEqual(reopened.previous, snapshot);
        } finally {
            reopened.close();
        }
    } finally {
        journal.close();
        rmSync(root, { recursive: true, force: true });
    }
});

for (const scenario of ["startup-rejected", "live-close"] as const) {
    test(`live coordinator automatically recovers late supervisor settlement (${scenario}) without replay`, { timeout: 15_000 }, async () => {
        const root = realpathSync(createShortTemporaryDirectory("adals-", DAEMON_SOCKET_RESERVED_BYTES));
        const isLiveCloseFailure = scenario === "live-close";
        const journalRoot = path.join(root, "journal");
        const socketPath = path.join(root, "ipc.sock");
        const coordinatorSession = "late-settlement";
        let launches = 0;
        let prompts = 0;
        // The detached supervisor that outlives its caller keeps its inherited
        // receipt open until it settles; recovery must wait for it.
        let detachedSupervisorReceipt: number | undefined;
        const manager = new XacpxSessionManager({
            policy: createSeededRoutingPolicy(),
            acpTransportFactory: (launch, receipt) => {
                const config = acpAdapterSessionConfig(launch);
                const isFirst = ++launches === 1;
                if (isFirst && receipt !== undefined) detachedSupervisorReceipt = openSync(`/dev/fd/${receipt}`, "a");
                return {
                    target: new AgentApp({ name: "late-settlement-fixture" })
                        .onRequest(AGENT_METHODS.initialize, async () => ({
                            protocolVersion: PROTOCOL_VERSION,
                            agentCapabilities: { loadSession: false }
                        }))
                        .onRequest(AGENT_METHODS.session_new, async () => {
                            if (isFirst && !isLiveCloseFailure) throw new Error("Fixture rejected startup");
                            return { sessionId: "fresh-after-settlement", configOptions: config.options() };
                        })
                        .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
                        .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                            prompts++;
                            await client.notify("session/update", {
                                sessionId: params.sessionId,
                                update: {
                                    sessionUpdate: "agent_message_chunk",
                                    content: { type: "text", text: "FRESH" }
                                }
                            });
                            return { stopReason: "end_turn" };
                        })
                        .onRequest(AGENT_METHODS.session_close, async () => ({})),
                    close: async () => {
                        if (isFirst) throw new ExecutorCleanupFailure("supervisor_exit_timeout");
                    }
                };
            }
        });
        const ipc = await startXacpxOrchestrationIpcServer({
            socketPath,
            manager,
            repositoryRoot: REPO_ROOT,
            coordinatorJournalDirectory: journalRoot
        });
        const scope = { coordinatorSession, workspace: root };
        const delegate = () =>
            sendIpc(socketPath, "delegate.request", {
                sourceHandle: coordinatorSession,
                targetAgent: "explorer",
                cwd: root,
                parallel: true,
                task: "Fresh work only",
                executionContext: issueTestDelegationContext(coordinatorSession, root)
            });
        const watch = (taskId: string) =>
            rpcOk<{ task: { status: string; resultText: string } }>(socketPath, "task.watch", { coordinatorSession, taskId, timeoutMs: 5000 });
        const inspect = () =>
            ipc.operatorRecovery({ action: "inspect", ...scope }) as {
                quarantined: boolean;
                recoveryReason: string;
                recoveryTickets: number;
                settledTickets: number;
                executorReceipts: Array<{ ticketId: string; state: string }>;
            };
        try {
            await rpcOk(socketPath, "coordinator.register_external", scope);
            const original = await delegate();
            assert.equal(original.ok, true);
            const originalId = (original.result as { taskId: string }).taskId;
            assert.equal((await watch(originalId)).task.status, "failed");
            assert.equal(prompts, isLiveCloseFailure ? 1 : 0);
            if (isLiveCloseFailure) {
                assert.equal(manager.listPinnedSessions().length, 1, "failed close retains its local pin");
            }
            assert.equal((await delegate()).error?.code, "ORCHESTRATION_RECOVERY_REQUIRED");
            const blocked = inspect();
            assert.equal(blocked.quarantined, true);
            assert.equal(blocked.recoveryReason, "cleanup_uncertain");
            assert.equal(blocked.recoveryTickets, 1);
            assert.equal(blocked.settledTickets, 0);
            assert.equal(blocked.executorReceipts[0]?.state, "unrecorded");
            const directory = readdirSync(journalRoot)[0]!;
            const receiptFile = path.join(journalRoot, directory, `executor-${blocked.executorReceipts[0]!.ticketId}.receipt`);
            // Simulate a detached supervisor completing its original receipt after
            // its caller's acknowledgement deadline. Partial evidence never suffices.
            appendFileSync(receiptFile, "settled=");
            assert.equal((await delegate()).error?.code, "ORCHESTRATION_RECOVERY_REQUIRED");
            assert.equal(launches, 1);
            appendFileSync(receiptFile, "1\n");
            if (detachedSupervisorReceipt !== undefined) closeSync(detachedSupervisorReceipt);
            detachedSupervisorReceipt = undefined;
            await waitForCoordinatorRecovery(inspect, 5000);
            assert.equal(inspect().recoveryTickets, 0);
            assert.equal(manager.listPinnedSessions().length, 0);
            const fresh = await delegate();
            assert.equal(fresh.ok, true, fresh.error?.message);
            const freshId = (fresh.result as { taskId: string }).taskId;
            assert.notEqual(freshId, originalId);
            assert.equal((await watch(freshId)).task.resultText, "FRESH");
            assert.equal((await watch(originalId)).task.status, "failed");
            assert.equal(prompts, isLiveCloseFailure ? 2 : 1, "original turn was not replayed");
            assert.equal(launches, 2);
            assert.equal(manager.listPinnedSessions().length, 0);
            await rpcOk(socketPath, "task.list", { coordinatorSession });
            const clean = inspect();
            assert.equal(clean.quarantined, false);
            assert.equal(clean.recoveryReason, "none");
            assert.equal(clean.recoveryTickets, 0);
        } finally {
            if (detachedSupervisorReceipt !== undefined) closeSync(detachedSupervisorReceipt);
            await ipc.close();
            await manager.closeAllSessions();
            rmSync(root, { recursive: true, force: true });
        }
    });
}

test("workspace switch requires owner-acknowledged idle close even when MCP task inventory is empty", { timeout: 30_000 }, async () => {
    const root = realpathSync(createShortTemporaryDirectory("adws-", DAEMON_SOCKET_RESERVED_BYTES));
    const home = path.join(root, "home");
    const codexHome = path.join(home, ".codex");
    const projectA = path.join(home, "AutoDev");
    const projectB = path.join(home, "Desktop", "RacingGame");
    const journalRoot = path.join(root, "journal");
    const socketPath = path.join(root, "ipc.sock");
    for (const project of [projectA, projectB]) mkdirSync(path.join(project, ".git"), { recursive: true });
    ensureLocalAdmission(codexHome);
    const raw = "fixture-workspace-retirement";
    const key = createHash("sha256").update(raw).digest("hex").slice(0, 24);
    const role = "orchestrator";
    const meta = { "openai/session": raw };
    // Deliberately insufficient frontend evidence: no visible active tasks.
    // The real Router, not this MCP list fixture, owns the recovery decision.
    const backend = String.raw`
    const readline = require("node:readline");
    const send = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result})+"\n");
    readline.createInterface({input:process.stdin}).on("line", line => {
      const req = JSON.parse(line);
      if (req.method === "initialize") send(req.id,{protocolVersion:req.params.protocolVersion,serverInfo:{name:"fixture",version:"1"},capabilities:{tools:{}}});
      if (req.method === "tools/list") send(req.id,{tools:[{name:"task_list",inputSchema:{type:"object"}}]});
      if (req.method === "tools/call") send(req.id,{content:[{type:"text",text:"No tasks"}],structuredContent:{tasks:[]}});
    });
  `;
    const admission = createGatewayAdmission({
        repositoryRoot: projectA,
        home,
        codexHome,
        node: process.execPath,
        catalogueWorkspace: projectA,
        runtimeSource: path.join(REPO_ROOT, "runtime/src"),
        backend: () => ({ command: process.execPath, args: ["-e", backend] })
    });
    const control = admission.workspaceControl!;
    const old = control.select(key, role, projectA, false);
    const coordinatorSession = admission.provision("xacpx", role, old.workspace, old.session, "external").env?.AUTODEV_XACPX_COORDINATOR_SESSION;
    assert.ok(coordinatorSession);
    const scope = { coordinatorSession, workspace: projectA };
    const journal = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, projectA);
    const receipt = journal.createTicket((id) =>
        journal.save({
            version: 1,
            coordinatorSession,
            workspaceRoot: projectA,
            createdAt: new Date().toISOString(),
            mayHaveExecuted: true,
            recoveryTickets: [id],
            tasks: [],
            groups: [],
            peers: []
        })
    );
    closeSync(receipt);
    journal.close();
    let ipc: Awaited<ReturnType<typeof startXacpxOrchestrationIpcServer>> | undefined;
    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    const publicSocket = path.join(root, "public.sock");
    const retirements: string[] = [];
    let retirementRequests = 0;
    const proxy = new XacpxOrchestrationSocketRouter(
        publicSocket,
        (session, isClosing) => {
            assert.equal(session, coordinatorSession);
            assert.equal(isClosing, true);
            retirementRequests++;
            return {
                generationId: "original-owner",
                signal: new AbortController().signal,
                finish: () => {}
            };
        },
        (session, generation) => {
            assert.equal(generation, "original-owner");
            retirements.push(session);
        }
    );
    const client = new Client({ name: "retirement-test", version: "1" });
    try {
        ipc = await startXacpxOrchestrationIpcServer({
            socketPath,
            coordinatorJournalDirectory: journalRoot,
            repositoryRoot: REPO_ROOT,
            manager: createScriptedAcpManager(async () => assert.fail("workspace switching must not execute a prompt"))
        });
        await rpcOk(socketPath, "coordinator.register_external", scope);
        const report = ipc.operatorRecovery({ action: "inspect", ...scope }) as {
            checkpointDigest: string;
            quarantined: boolean;
        };
        assert.equal(report.quarantined, true);
        await proxy.listen();
        proxy.registerGeneration("original-owner", socketPath);
        pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "orchestrator.workspace": {
                        kind: "workspace-control",
                        role,
                        server: "workspace",
                        tools: ["get_workspace", "change_workspace"]
                    },
                    "orchestrator.xacpx": {
                        kind: "external-admitted",
                        role,
                        server: "xacpx",
                        tools: ["task_list"]
                    }
                }
            },
            {
                admission,
                gatewayEnv: {
                    HOME: home,
                    CODEX_HOME: codexHome,
                    XACPX_ORCHESTRATION_SOCKET: publicSocket
                }
            }
        );
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.workspace`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            })
        );
        const change = (workspace: string) =>
            client.callTool({
                name: "change_workspace",
                arguments: { workspace },
                _meta: meta
            });
        assert.equal((await change(projectA)).isError ?? false, false, "same-workspace selection never retires coordinator");
        assert.equal((await change(root)).isError, true, "invalid destination is rejected before retirement");
        assert.equal(retirementRequests, 0, "no retirement request for same or invalid destination");
        assert.equal((await change(projectB)).isError, true, "terminal inventory cannot bypass quarantine");
        assert.equal(retirementRequests, 1);
        assert.deepEqual(retirements, [], "failed retirement must not release affinity");
        assert.equal(control.get(key, role)?.session, old.session);
        const stillBlocked = ipc.operatorRecovery({
            action: "inspect",
            ...scope
        }) as typeof report;
        assert.equal(stillBlocked.checkpointDigest, report.checkpointDigest);
        ipc.operatorRecovery({
            action: "reconcile",
            ...scope,
            checkpointDigest: report.checkpointDigest,
            evidence: "fixture independently verified settlement"
        });
        const switched = await change(projectB);
        assert.equal(switched.isError ?? false, false, JSON.stringify(switched));
        assert.equal(retirementRequests, 2);
        assert.deepEqual(retirements, [coordinatorSession]);
        assert.equal(control.get(key, role)?.workspace, projectB);
        assert.notEqual(control.get(key, role)?.session, old.session);
        assert.throws(() => ipc!.operatorRecovery({ action: "inspect", ...scope }), /No matching live coordinator/u);
        const retired = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, projectA);
        try {
            assert.equal(retired.previous?.mayHaveExecuted, false);
            assert.deepEqual(retired.previous?.recoveryTickets, []);
        } finally {
            retired.close();
        }
    } finally {
        try {
            await client.close();
        } catch {
            // The client may already be disconnected.
        }
        await pool?.close();
        await proxy.close();
        await ipc?.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("operator audit binds the exact failed ACP executor and never infers a legacy ticket identity", () => {
    const root = realpathSync(createShortTemporaryDirectory("adbind-", DAEMON_SOCKET_RESERVED_BYTES));
    const journalRoot = path.join(root, "journal");
    const coordinatorSession = "bound-operator";
    const journal = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, root);
    const executorId = randomUUID();
    let ticketId = "";
    let legacyId = "";
    try {
        const save = () =>
            journal.save({
                version: 1,
                coordinatorSession,
                workspaceRoot: root,
                createdAt: new Date().toISOString(),
                mayHaveExecuted: true,
                recoveryTickets: legacyId ? [ticketId, legacyId] : [ticketId],
                ticketMetadata: {
                    [ticketId]: {
                        ticketId,
                        workerSession: "worker-a",
                        taskId: null,
                        role: "explorer",
                        cwd: root,
                        readOnly: true,
                        provider: "fixture",
                        model: "fixture",
                        transport: "acp",
                        executionId: executorId,
                        admittedAt: new Date().toISOString()
                    }
                },
                tasks: [],
                groups: [],
                peers: []
            });
        const bound = journal.createTicket((id) => {
            ticketId = id;
            save();
        });
        const legacy = journal.createTicket((id) => {
            legacyId = id;
            save();
        });
        for (const fd of [bound, legacy]) {
            writeSync(fd, "failed=observation_failed\n");
            closeSync(fd);
        }
        const snapshot = journal.readCurrent();
        assert.ok(snapshot);
        const receipts = journal.inspectTickets(snapshot.recoveryTickets);
        const report = inspectCoordinatorCheckpoint(snapshot, receipts);
        reconcileCoordinatorCheckpoint(journal, snapshot, report.checkpointDigest, "fixture independently verified executor cleanup");
        const query = {
            coordinatorSession,
            executorId,
            workerSession: "worker-a",
            provider: "fixture",
            model: "fixture",
            receiptDigest: createHash("sha256").update("failed=observation_failed").digest("hex")
        };
        assert.ok(lastOperatorExecutorReconciliationAt(journalRoot, query));
        assert.equal(lastOperatorExecutorReconciliationAt(journalRoot, { ...query, executorId: legacyId }), null);
        assert.equal(lastOperatorExecutorReconciliationAt(journalRoot, { ...query, workerSession: "worker-b" }), null);
        assert.equal(lastOperatorExecutorReconciliationAt(journalRoot, { ...query, receiptDigest: "0".repeat(64) }), null);
    } finally {
        journal.close();
        rmSync(root, { recursive: true, force: true });
    }
});
