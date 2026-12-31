import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { chatgptSupergatewayEnvironment } from "../src/config/render-chatgpt-supergateway.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { resolveMcpCommand } from "../src/mcp/launcher.ts";
import { AllocationAttemptRejected, AllocationUnavailableError } from "../src/router/routing.ts";
import { EXECUTION_CONTEXT_META_KEY } from "../src/shared/execution-context.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { withXacpxLaunchEnvironment } from "../src/xacpx/mcp-launch-environment.ts";
import { type XacpxTaskRecord } from "../src/xacpx/orchestration-contracts.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { createScriptedAcpManager, createSeededRoutingPolicy, issueTestDelegationContext, rpcOk, sendIpc } from "./support/xacpx-ipc.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

test("native delegation constrains each child's provider and exact model without changing routing settings", { timeout: 30_000 }, async () => {
    const root = realpathSync(createShortTemporaryDirectory("adrc-", DAEMON_SOCKET_RESERVED_BYTES));
    const workspace = path.join(root, "project");
    const codexHome = path.join(root, ".codex");
    mkdirSync(workspace);
    mkdirSync(codexHome);
    ensureLocalAdmission(process.env.CODEX_HOME!);
    const socketPath = path.join(root, "ipc.sock");
    const coordinatorSession = "native-constrained-coordinator";
    const policy = createSeededRoutingPolicy();
    for (const provider of policy.providerIds()) policy.setProviderAssignment(provider, "subagent", { priority: "disabled", model: null });
    policy.setProviderAssignment("claude", "subagent", { priority: 1, model: "sonnet" });
    policy.setProviderAssignment("codex", "subagent", { priority: 2, model: "gpt-6-luna" });
    const initial = structuredClone(policy.config);
    const prompts: string[] = [];
    const manager = createScriptedAcpManager(
        async (prompt) => {
            prompts.push(prompt);
            return "DONE";
        },
        { policy }
    );
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: workspace,
        repositoryRoot: REPO_ROOT,
        coordinatorJournalDirectory: path.join(root, "journal")
    });
    const client = new Client({ name: "native-constraint-test", version: "1.0.0" });
    const role = "explorer";
    const exact = { provider: "codex", model: "gpt-6-luna" };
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
        await withXacpxLaunchEnvironment(workspace, environment, [role], async (projected) => {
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
                await client.callTool({ name: "provider_eligibility", arguments: { role } });
                // A native child cannot nominate the authenticated root-only
                // intent, even if its coordinator is an admitted orchestrator.
                await assert.rejects(
                    client.callTool({
                        name: "delegate_request",
                        arguments: { targetAgent: role, task: "INVALID_ROOT_INTENT", workingDirectory: workspace, rootRoutingIntent: exact }
                    }),
                    /Unrecognized key/u
                );
                await assert.rejects(
                    client.callTool({
                        name: "delegate_batch",
                        arguments: {
                            tasks: [{ targetAgent: role, task: "INVALID_ROOT_BATCH", workingDirectory: workspace, rootRoutingIntent: exact }]
                        }
                    }),
                    /Unrecognized key/u
                );
                const context = () => ({ [EXECUTION_CONTEXT_META_KEY]: issueTestDelegationContext(coordinatorSession, workspace) });
                const watch = async (taskId: string) => {
                    const watched = await rpcOk<{ task: XacpxTaskRecord }>(socketPath, "task.watch", {
                        coordinatorSession,
                        taskId,
                        mode: "until_attention_or_terminal",
                        timeoutMs: 5000
                    });
                    return watched.task;
                };
                const arguments_ = { targetAgent: role, workingDirectory: workspace };
                const delegate = async (task: string, routingConstraint: object) => {
                    const result = await client.callTool({
                        name: "delegate_request",
                        arguments: { ...arguments_, task, routingConstraint },
                        _meta: context()
                    });
                    assert.notEqual(result.isError, true, JSON.stringify(result));
                    return watch((result.structuredContent as { taskId: string }).taskId);
                };
                // Preferred Claude cannot displace the exact Codex intent.
                const first = await delegate("EXACT_CODEX", exact);
                assert.equal(first.status, "completed", first.resultText);
                assert.deepEqual(first.routingConstraint, exact);
                assert.equal(manager.getPinnedSession(first.workerSession)?.provider, "codex");
                assert.equal(manager.getPinnedSession(first.workerSession)?.model, exact.model);
                const second = await delegate("EXACT_CLAUDE", { provider: "claude" });
                assert.equal(second.status, "completed", second.resultText);
                assert.notEqual(second.workerSession, first.workerSession);
                assert.equal(manager.getPinnedSession(second.workerSession)?.provider, "claude");
                const third = await delegate("REUSE_CLAUDE", { provider: "claude" });
                assert.equal(third.workerSession, second.workerSession);
                const batch = await client.callTool({
                    name: "delegate_batch",
                    arguments: {
                        tasks: [
                            { ...arguments_, task: "BATCH_CODEX", parallel: true, routingConstraint: exact },
                            { ...arguments_, task: "BATCH_CLAUDE", parallel: true, routingConstraint: { provider: "claude", model: "sonnet" } }
                        ]
                    },
                    _meta: context()
                });
                assert.notEqual(batch.isError, true, JSON.stringify(batch));
                const ids = (batch.structuredContent as { tasks: { taskId: string }[] }).tasks.map((item) => item.taskId);
                const records = await Promise.all(ids.map(watch));
                assert.deepEqual(
                    records.map((record) => record.routingConstraint),
                    [exact, { provider: "claude", model: "sonnet" }]
                );
                assert.ok(records.every((record) => record.status === "completed"));
                assert.deepEqual(policy.config, initial);
                policy.setProviderAssignment("codex", "subagent", { priority: "disabled", model: null });
                const promptCount = prompts.length;
                const refused = await delegate("MUST_NOT_FALL_THROUGH", exact);
                assert.equal(refused.status, "failed");
                assert.equal(refused.allocationUnavailable, true);
                assert.equal(prompts.length, promptCount);
                const invalid = await sendIpc(socketPath, "delegate.request", {
                    coordinatorSession,
                    targetAgent: role,
                    task: "INVALID",
                    cwd: workspace,
                    routingConstraint: { provider: "codex", unexpected: true },
                    executionContext: issueTestDelegationContext(coordinatorSession, workspace)
                });
                assert.equal(invalid.ok, false);
                assert.equal(invalid.error?.code, "ORCHESTRATION_INVALID_REQUEST");
                assert.equal(prompts.length, promptCount);
            } finally {
                await client.close();
                await transport.close();
            }
        });
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("an exact model uses its own Router verdict and never falls back after a safe rejection", async () => {
    const policy = createSeededRoutingPolicy();
    for (const provider of policy.providerIds()) policy.setProviderAssignment(provider, "subagent", { priority: "disabled", model: null });
    policy.setProviderAssignment("claude", "subagent", { priority: 1, model: "sonnet" });
    policy.setProviderAssignment("codex", "subagent", { priority: 2, model: "gpt-6-luna" });
    policy.setDiscoveredProviderModels(
        "claude",
        [
            { id: "sonnet", displayName: "Sonnet", routeability: { status: "supported" } },
            { id: "opus", displayName: "Opus", routeability: { status: "supported" } }
        ],
        { status: "observed" }
    );
    const constraints = { provider: "claude", model: "opus" };
    const chosen = policy.selectSessionCandidate("explorer", { constraints });
    assert.equal(chosen.model, "opus");
    const verdict = policy.allocationRoleVerdict("explorer", constraints).candidates;
    assert.deepEqual(
        verdict.find((candidate) => candidate.status === "preferred"),
        {
            provider: "claude",
            model: "opus",
            status: "preferred",
            reason: null,
            detail: null
        }
    );
    assert.equal(verdict.find((candidate) => candidate.provider === "codex")?.reason, "intent_mismatch");
    const attempted: string[] = [];
    await assert.rejects(
        policy.executeWithAllocationFallback("explorer", async (excluded) => {
            const candidate = policy.selectSessionCandidate("explorer", { constraints, excluded });
            attempted.push(candidate.provider + "/" + candidate.model);
            throw new AllocationAttemptRejected(candidate, new Error("proved pre-submission refusal"));
        }),
        AllocationUnavailableError
    );
    assert.deepEqual(attempted, ["claude/opus"]);
    policy.setModelEnabled("claude", "opus", false);
    assert.throws(() => policy.selectSessionCandidate("explorer", { constraints }), AllocationUnavailableError);
    assert.equal(policy.selectSessionCandidate("explorer", { constraints: { provider: "claude" } }).model, "sonnet");
});
