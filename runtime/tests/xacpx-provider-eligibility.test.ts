import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { delegatedRoleEligibilitySchema } from "@simulatorlife/autodev-core";

import { chatgptSupergatewayEnvironment } from "../src/config/render-chatgpt-supergateway.ts";
import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { resolveMcpCommand } from "../src/mcp/launcher.ts";
import { COOLDOWNS } from "../src/router/cooldown/index.ts";
import { roleContract } from "../src/shared/execution-contract.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { isReadOnlyXacpxRpc, orchestrationCoordinatorSession } from "../src/shared/xacpx-coordinator-session.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { withXacpxLaunchEnvironment } from "../src/xacpx/mcp-launch-environment.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { selectFixtureWorkspace } from "./support/external-workspace-store.ts";
import { createScriptedAcpManager, createSeededRoutingPolicy, rpcOk, sendIpc } from "./support/xacpx-ipc.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

test(
    "registered cross-project orchestrators read the canonical child allocation verdict without reserving or mutating",
    { timeout: 30_000 },
    async () => {
        const root = realpathSync(createShortTemporaryDirectory("adpe-", DAEMON_SOCKET_RESERVED_BYTES));
        const workspace = path.join(root, "project");
        const codexHome = path.join(root, ".codex");
        mkdirSync(workspace);
        mkdirSync(codexHome);
        const socketPath = path.join(root, "ipc.sock");
        const coordinatorSession = "native-eligibility-coordinator";
        const policy = createSeededRoutingPolicy();
        // A disabled candidate should have exactly the same decision that a
        // real allocation sees. The lookup must not invent a separate policy.
        policy.setProviderAssignment("claude", "subagent", { priority: "disabled", model: null });
        const manager = new XacpxSessionManager({ policy });
        const before = structuredClone(policy.config);
        let isAuthorityReady = true;
        const ipc = await startXacpxOrchestrationIpcServer({
            socketPath,
            manager,
            isAuthorityReady: () => isAuthorityReady,
            authorizedWorkspaceRoot: workspace,
            repositoryRoot: REPO_ROOT,
            coordinatorJournalDirectory: path.join(root, "journal")
        });
        const client = new Client({ name: "native-eligibility-test", version: "1.0.0" });
        COOLDOWNS.cooldownProvider("codex", { failureClass: "upstream_error" });
        const role = "explorer";
        try {
            const request = { coordinatorSession, role };
            assert.equal(orchestrationCoordinatorSession("provider.eligibility", request), coordinatorSession);
            assert.equal(isReadOnlyXacpxRpc("provider.eligibility"), true);
            assert.equal(isReadOnlyXacpxRpc("provider.update"), false);
            assert.ok(roleContract("orchestrator").mcp.includes("xacpx"));
            assert.ok(!roleContract("worker").mcp.includes("xacpx"));
            const unregistered = await sendIpc(socketPath, "provider.eligibility", request);
            assert.equal(unregistered.ok, false);
            assert.equal(unregistered.error?.code, "ORCHESTRATION_INVALID_REQUEST");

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
                    const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
                    const eligibility = tools.get("provider_eligibility");
                    assert.ok(eligibility, "the pinned native frontend advertises the bounded read-only tool");
                    assert.deepEqual(eligibility.inputSchema.required, ["role"]);
                    assert.deepEqual(Object.keys(eligibility.inputSchema.properties ?? {}), ["role"]);
                    assert.ok(!tools.has("update-provider-routing"));

                    const result = await client.callTool({ name: "provider_eligibility", arguments: { role } });
                    assert.notEqual(result.isError, true);
                    const content = delegatedRoleEligibilitySchema.parse(result.structuredContent);
                    assert.deepEqual(content.candidates, policy.allocationRoleVerdict(role).candidates);
                    const held = content.candidates.find((candidate) => candidate.provider === "codex");
                    assert.equal(held?.reason, "cooling_down");
                    assert.equal(held?.cooldown?.failureClass, "upstream_error", "the agent reads why the provider is held");
                    assert.ok(Date.parse(held!.cooldown!.until) > Date.now(), "and when the hold ends");
                    assert.equal(content.role, role);
                    assert.equal(content.recovery, null, "a coordinator with nothing unresolved has no recovery to report");
                    assert.equal(content.tier, "subagent");
                    assert.equal(content.capacityAvailable, await policy.hasEligibleRoleCapacity(role, coordinatorSession));
                    assert.deepEqual(
                        new Set(Object.keys(content)),
                        new Set(["candidates", "capacityAvailable", "observedAt", "recovery", "role", "roleEnabled", "tier"])
                    );
                    assert.equal(
                        policy.allocationRoleVerdict(role).candidates.find((candidate) => candidate.provider === "claude")?.status,
                        "excluded"
                    );

                    isAuthorityReady = false;
                    const unavailable = await sendIpc(socketPath, "provider.eligibility", request);
                    assert.equal(unavailable.ok, false);
                    assert.equal(unavailable.error?.code, "ORCHESTRATION_UNAVAILABLE");
                    const nativeUnavailable = await client.callTool({ name: "provider_eligibility", arguments: { role } });
                    assert.equal(nativeUnavailable.isError, true);
                    assert.equal(
                        (nativeUnavailable.structuredContent as { error?: { code?: string } } | undefined)?.error?.code,
                        "ORCHESTRATION_UNAVAILABLE"
                    );
                    assert.equal(delegatedRoleEligibilitySchema.safeParse(nativeUnavailable.structuredContent).success, false);
                    isAuthorityReady = true;
                    const inspectRoleEligibility = policy.inspectRoleEligibility.bind(policy);
                    try {
                        policy.inspectRoleEligibility = async () => {
                            isAuthorityReady = false;
                            throw new Error("Shared state IPC socket closed");
                        };
                        const interrupted = await sendIpc(socketPath, "provider.eligibility", request);
                        assert.equal(interrupted.error?.code, "ORCHESTRATION_UNAVAILABLE");
                        assert.equal(interrupted.ok, false);
                    } finally {
                        policy.inspectRoleEligibility = inspectRoleEligibility;
                        isAuthorityReady = true;
                    }

                    // Neither a root-only role nor a foreign coordinator/workspace
                    // can be nominated from the native tool's strict call schema.
                    const invalidRole = await client.callTool({ name: "provider_eligibility", arguments: { role: "orchestrator" } });
                    assert.equal(invalidRole.isError, true);
                    // Native MCP retains error semantics and machine-readable
                    // authority/validation detail; no synthetic verdict.
                    assert.equal(
                        (invalidRole.structuredContent as { error?: { code?: string } } | undefined)?.error?.code,
                        "ORCHESTRATION_INVALID_REQUEST"
                    );
                    assert.equal(delegatedRoleEligibilitySchema.safeParse(invalidRole.structuredContent).success, false);
                    await assert.rejects(
                        client.callTool({ name: "provider_eligibility", arguments: { role, coordinatorSession: "other" } }),
                        /Unrecognized key/u
                    );
                    const rejectedUpdate = await sendIpc(socketPath, "provider.update", { coordinatorSession });
                    assert.equal(rejectedUpdate.ok, false);
                    assert.match(rejectedUpdate.error?.message ?? "", /AutoDev repository coordinator/u);
                    assert.deepEqual(await rpcOk(socketPath, "task.list", { filter: { coordinatorSession } }), []);
                    assert.deepEqual(manager.listPinnedSessions(), []);
                    assert.deepEqual(policy.config, before);
                } finally {
                    await client.close();
                    await transport.close();
                }
            });
        } finally {
            COOLDOWNS.clear("codex");
            await ipc.close();
            await manager.closeAllSessions();
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test("hosted XACPX observations preserve typed failure and recover the same task without replay", { timeout: 90_000 }, async (t) => {
    const root = realpathSync(createShortTemporaryDirectory("ader-", DAEMON_SOCKET_RESERVED_BYTES));
    const home = path.join(root, "home");
    const workspace = path.join(home, "project");
    const codexHome = path.join(home, ".codex");
    mkdirSync(path.join(workspace, ".git"), { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    const ownerSocket = path.join(root, "owner.sock");
    const frontendSocket = path.join(root, "frontend.sock");
    const held = Promise.withResolvers<string>();
    const entered = Promise.withResolvers<void>();
    let launches = 0;
    const manager = createScriptedAcpManager(
        async () => {
            launches++;
            entered.resolve();
            return held.promise;
        },
        { policy: createSeededRoutingPolicy({ HOME: home, CODEX_HOME: codexHome }) }
    );
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath: ownerSocket,
        manager,
        authorizedWorkspaceRoot: workspace,
        repositoryRoot: REPO_ROOT,
        coordinatorJournalDirectory: path.join(root, "journal"),
        env: { ...process.env, HOME: home, CODEX_HOME: codexHome }
    });
    let behavior: "normal" | "unregistered" | "disconnect" = "normal";
    let eligibilityCalls = 0;
    let watchCalls = 0;
    let getCalls = 0;
    let isTaskObservationDisconnected = false;
    let heldObservation: "task.watch" | "task.get" | null = null;
    let notifyHeldWatch: (() => void) | undefined;
    const proxy = createServer((socket) => {
        let buffer = "";
        socket.setEncoding("utf8");
        socket.on("error", () => socket.destroy());
        socket.on("data", (chunk: string) => {
            buffer += chunk;
            const newline = buffer.indexOf("\n");
            if (newline === -1) return;
            socket.removeAllListeners("data");
            const request = JSON.parse(buffer.slice(0, newline)) as { id: string; method: string; params: Record<string, unknown> };
            if (request.method === "provider.eligibility") {
                eligibilityCalls++;
                if (behavior === "disconnect") {
                    socket.end();
                    return;
                }
                if (behavior === "unregistered") {
                    request.params.coordinatorSession = "unregistered-fixture-coordinator";
                }
            } else if (request.method === "task.watch" || request.method === "task.get") {
                if (request.method === "task.watch") watchCalls++;
                else getCalls++;
                if (isTaskObservationDisconnected) {
                    socket.end();
                    return;
                }
                if (heldObservation === request.method) {
                    if (request.method === "task.watch") notifyHeldWatch?.();
                    return;
                }
            }
            const relay = async (): Promise<void> => {
                try {
                    const reply = await sendIpc(ownerSocket, request.method, request.params);
                    socket.end(JSON.stringify({ ...reply, id: request.id }) + "\n");
                } catch {
                    socket.destroy();
                }
            };
            void relay();
        });
    });
    proxy.listen(frontendSocket);
    await once(proxy, "listening");
    const conversation = "eligibility-error-fixture";
    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    const client = new Client({ name: "eligibility-hosted-test", version: "1" });
    try {
        ensureLocalAdmission(codexHome);
        selectFixtureWorkspace({
            codexHome,
            conversationKey: createHash("sha256").update(conversation).digest("hex").slice(0, 24),
            role: "orchestrator",
            workspace
        });
        const runtimeSource = path.join(REPO_ROOT, "runtime", "src");
        const admission = createGatewayAdmission({
            repositoryRoot: REPO_ROOT,
            node: process.execPath,
            home,
            codexHome,
            catalogueWorkspace: workspace,
            runtimeSource,
            // Real canonical launcher and vendor MCP frontend, with test-owned
            // IPC. No provider executor is launched for any of these reads.
            backend: () => ({ command: process.execPath, args: [path.join(runtimeSource, "mcp", "launcher.ts"), "xacpx"] })
        });
        const gatewayEnvironment = chatgptSupergatewayEnvironment(
            { home, codexHome, repositoryRoot: REPO_ROOT },
            workspace,
            process.execPath,
            process.env.PATH ?? "/usr/bin:/bin",
            { role: "orchestrator", xacpxSocketPath: frontendSocket }
        );
        pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "orchestrator.xacpx": {
                        kind: "external-admitted",
                        role: "orchestrator",
                        server: "xacpx",
                        tools: ["provider_eligibility", "task_watch", "task_get", "delegate_request"]
                    }
                }
            },
            { gatewayEnv: gatewayEnvironment, admission, codexHome, toolCallTimeoutMs: 1000 }
        );
        const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.xacpx`), {
            requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
        });
        await client.connect(transport, { timeout: 15_000 });
        const call = (role: unknown) =>
            client.callTool({
                name: "provider_eligibility",
                arguments: { role },
                _meta: { "openai/session": conversation }
            });
        const success = await call("explorer");
        assert.notEqual(success.isError, true);
        const snapshot = delegatedRoleEligibilitySchema.parse(success.structuredContent);
        assert.equal(snapshot.role, "explorer");
        assert.ok(snapshot.candidates.length > 0);

        behavior = "unregistered";
        const refused = await call("explorer");
        behavior = "disconnect";
        const disconnected = await call("explorer");
        behavior = "normal";

        const beforeMalformed = eligibilityCalls;
        let malformed: unknown;
        try {
            malformed = await call(7);
        } catch (error) {
            malformed = error;
        }
        assert.equal(eligibilityCalls, beforeMalformed, "invalid argument must never reach IPC");
        assert.ok(malformed instanceof Error || (malformed as { isError?: boolean }).isError === true);

        await t.test("real owner refusal remains an explicit non-verdict hosted outcome", () => {
            assert.notEqual(refused.isError, true);
            assert.deepEqual(refused.structuredContent, {
                status: "refused",
                error: {
                    code: "ORCHESTRATION_INVALID_REQUEST",
                    message: "The XACPX eligibility request was refused (invalid delegated role or unauthorized workspace coordinator)."
                }
            });
            assert.equal(delegatedRoleEligibilitySchema.safeParse(refused.structuredContent).success, false);
        });
        await t.test("actual socket loss is transport-unavailable, not argument validation", () => {
            assert.notEqual(disconnected.isError, true);
            assert.deepEqual(disconnected.structuredContent, {
                status: "unavailable",
                error: {
                    code: "ORCHESTRATION_TRANSPORT_UNAVAILABLE",
                    message: "XACPX eligibility could not be observed because the orchestration transport is unavailable."
                }
            });
            assert.equal(delegatedRoleEligibilitySchema.safeParse(disconnected.structuredContent).success, false);
        });
        assert.equal(eligibilityCalls, 3, "the pool must not replay a disconnected observation or execute anything");
        const taskCall = (name: string, arguments_: Record<string, unknown>) =>
            client.callTool({
                name,
                arguments: arguments_,
                _meta: { "openai/session": conversation }
            });
        const delegation = await taskCall("delegate_request", {
            targetAgent: "worker",
            role: "worker",
            workingDirectory: workspace,
            task: "scripted read observation",
            routingConstraint: { provider: "codex", model: "gpt-6-luna" }
        });
        assert.notEqual(delegation.isError, true, JSON.stringify(delegation));
        const taskId = (delegation.structuredContent as { taskId: string }).taskId;
        assert.ok(taskId);
        await entered.promise;
        const baselineWatch = await taskCall("task_watch", { taskId, timeoutMs: 20, mode: "until_attention_or_terminal" });
        assert.notEqual(baselineWatch.isError, true);
        assert.equal((baselineWatch.structuredContent as { status: string }).status, "timeout");
        const baselineGet = await taskCall("task_get", { taskId });
        assert.equal((baselineGet.structuredContent as { task: { taskId: string } }).task.taskId, taskId);
        isTaskObservationDisconnected = true;
        const beforeWatch = watchCalls,
            beforeGet = getCalls;
        const lostWatch = await taskCall("task_watch", { taskId, timeoutMs: 100 });
        const lostGet = await taskCall("task_get", { taskId });
        isTaskObservationDisconnected = false;
        assert.equal(watchCalls, beforeWatch + 1);
        assert.equal(getCalls, beforeGet + 1);
        await t.test("socket loss in watch and get is a typed unavailable observation, not invalid arguments or fabricated task state", () => {
            for (const result of [lostWatch, lostGet]) {
                assert.notEqual(result.isError, true);
                const received = result.structuredContent as { status?: string; error?: { code?: string }; task?: unknown };
                assert.equal(received.status, "unavailable");
                assert.equal(received.error?.code, "ORCHESTRATION_TRANSPORT_UNAVAILABLE");
                assert.equal(received.task, undefined);
            }
        });
        const malformedWatchBefore = watchCalls;
        await assert.rejects(taskCall("task_watch", { taskId, timeoutMs: "bad" }), /number|invalid/i);
        assert.equal(watchCalls, malformedWatchBefore);
        const unknown = await taskCall("task_watch", { taskId: "not-an-owned-task", timeoutMs: 0 });
        assert.equal((unknown.structuredContent as { status: string }).status, "not_found");
        assert.equal((unknown.structuredContent as { task: unknown }).task, null);
        const watchesBeforeDeadline = watchCalls;
        // A real long-poll socket remains open without a reply. Its native RPC deadline is
        // independent of the legitimate watch timeout; unrelated owner reads still work.
        heldObservation = "task.watch";
        const watchArrived = Promise.withResolvers<void>();
        notifyHeldWatch = watchArrived.resolve;
        const watchDeadline = taskCall("task_watch", { taskId, timeoutMs: 20 });
        await watchArrived.promise;
        notifyHeldWatch = undefined;
        assert.equal(watchCalls, watchesBeforeDeadline + 1);
        const [concurrentGet, concurrentEligibility] = await Promise.all([taskCall("task_get", { taskId }), call("explorer")]);
        assert.equal((concurrentGet.structuredContent as { task: { taskId: string } }).task.taskId, taskId);
        assert.equal(delegatedRoleEligibilitySchema.parse(concurrentEligibility.structuredContent).role, "explorer");
        const nativeDeadline = await watchDeadline;
        assert.notEqual(nativeDeadline.isError, true);
        assert.equal((nativeDeadline.structuredContent as { error: { code: string } }).error.code, "ORCHESTRATION_TRANSPORT_TIMEOUT");
        // A held get reaches the gateway's earlier fixture deadline, without treating the
        // lost observation as invalid arguments or fabricating a task state.
        heldObservation = "task.get";
        const poolDeadline = await taskCall("task_get", { taskId });
        heldObservation = null;
        await t.test("gateway-observed deadline is a typed unavailable read", () => {
            assert.notEqual(poolDeadline.isError, true);
            assert.equal((poolDeadline.structuredContent as { error: { code: string } }).error.code, "ORCHESTRATION_GATEWAY_TIMEOUT");
        });
        held.resolve("scripted task result");
        const recovered = await taskCall("task_watch", { taskId, timeoutMs: 5000 });
        assert.notEqual(recovered.isError, true);
        assert.equal((recovered.structuredContent as { status: string }).status, "terminal");
        assert.match(JSON.stringify(recovered.structuredContent), /scripted task result/u);
        const result = await taskCall("task_get", { taskId });
        assert.match(JSON.stringify(result.structuredContent), /scripted task result/u);
        assert.equal(launches, 1, "observation loss never admits a second delegated turn");
    } finally {
        held.resolve("fixture cleanup");
        await client.close();
        await pool?.close();
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});
