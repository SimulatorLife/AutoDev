import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AGENT_METHODS, AgentApp, CLIENT_METHODS, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";

import { buildAcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { MCP_GRANT_ENV } from "../src/mcp/gateway-client.ts";
import { verifySessionGrant } from "../src/mcp/session-grant.ts";
import { COOLDOWNS } from "../src/router/cooldown/index.ts";
import { RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { roleContract } from "../src/shared/execution-contract.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { classifyAcpError } from "../src/xacpx/acp-errors.ts";
import { createAcpRoleClient } from "../src/xacpx/acp-permissions.ts";
import { didHandleAcpRoute } from "../src/xacpx/http.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { issueTestDelegationContext } from "./support/xacpx-ipc.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const COPILOT_MODEL = "gpt-5.3-codex";
ensureLocalAdmission(process.env.CODEX_HOME!);

interface RpcReply {
    readonly id?: string;
    readonly result?: unknown;
    readonly error?: { readonly code?: string; readonly message?: string };
}

async function sendIpcRequest(socketPath: string, method: string, parameters: Record<string, unknown>): Promise<RpcReply> {
    return new Promise<RpcReply>((resolve, reject) => {
        const socket = createConnection(socketPath);
        let buffer = "";
        socket.on("error", reject);
        socket.on("connect", () => {
            socket.write(`${JSON.stringify({ id: "req-1", method, params: parameters })}\n`);
        });
        socket.on("data", (chunk) => {
            buffer += chunk.toString("utf8");
            const newline = buffer.indexOf("\n");
            if (newline === -1) return;
            const line = buffer.slice(0, newline);
            socket.end();
            resolve(JSON.parse(line) as RpcReply);
        });
    });
}

function copilotOnlyPolicy(): RoutingPolicy {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} });
    for (const provider of policy.providerIds()) {
        for (const tier of ["orchestrator", "subagent"] as const) {
            policy.setProviderAssignment(provider, tier, {
                priority: "disabled",
                model: null
            });
        }
    }
    policy.setDiscoveredProviderModels("copilot", [
        {
            id: COPILOT_MODEL,
            displayName: null,
            routeability: { status: "supported" }
        }
    ]);
    for (const tier of ["orchestrator", "subagent"] as const) {
        policy.setProviderAssignment("copilot", tier, {
            priority: 1,
            model: COPILOT_MODEL
        });
    }
    COOLDOWNS.clear("copilot");
    return policy;
}

test("Copilot ACP launch specs enforce canonical role MCP grants, isolation flags, and secret hygiene", () => {
    const environment = {
        ...process.env,
        CONTEXT7_API_KEY: "context7-secret",
        GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY: "google-secret",
        MINIMAX_API_KEY: "minimax-secret"
    };

    for (const role of ["orchestrator", "worker", "explorer", "browser-tester", "docs-researcher"] as const) {
        const spec = buildAcpProviderLaunchSpec({
            provider: "copilot",
            role,
            model: COPILOT_MODEL,
            cwd: REPO_ROOT,
            systemPrompt: `Prompt for ${role}`,
            sessionId: `copilot-spec-${role}`,
            reasoningEffort: "high",
            env: environment
        });

        assert.equal(spec.provider, "copilot");
        assert.equal(spec.command, "copilot");
        assert.ok(spec.args.includes("--acp"));
        assert.ok(spec.args.includes("--stdio"));
        assert.equal(spec.args[spec.args.indexOf("--model") + 1], COPILOT_MODEL);
        // Custom instructions load so the user-level agent baseline reaches the role.
        assert.equal(spec.args.includes("--no-custom-instructions"), false);
        assert.ok(spec.args.includes("--disable-builtin-mcps"));
        assert.ok(spec.args.includes("--excluded-tools"));
        assert.ok(spec.args.includes("--reasoning-effort"));
        assert.equal(spec.args[spec.args.indexOf("--reasoning-effort") + 1], "high");

        const excluded = spec.args[spec.args.indexOf("--excluded-tools") + 1]?.split(",") ?? [];
        for (const nativeTool of ["view", "edit", "create", "apply_patch", "glob", "grep", "task", "web_search", "web_fetch"]) {
            assert.ok(excluded.includes(nativeTool), `copilot ${role} must exclude native tool ${nativeTool}`);
        }

        assert.equal(spec.env.CONTEXT7_API_KEY, undefined);
        assert.equal(spec.env.GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY, undefined);
        assert.equal(spec.env.MINIMAX_API_KEY, undefined);

        const expectedServers = roleContract(role).mcp;
        assert.deepEqual(
            spec.acpMcpServers.map((server) => server.name),
            expectedServers
        );
        assert.equal(
            spec.acpMcpServers.some((server) => server.name === "xacpx"),
            role === "orchestrator"
        );
        for (const server of spec.acpMcpServers) {
            assert.ok("command" in server);
            const grant = server.env.find((item) => item.name === MCP_GRANT_ENV)?.value;
            const verified = verifySessionGrant(readLocalAdmission(process.env.CODEX_HOME!)!.secret, grant);
            assert.equal(verified?.role, role);
            assert.equal(verified?.session, `copilot-spec-${role}`);
            assert.equal(verified?.workspace, realpathSync(REPO_ROOT));
            assert.equal(verified?.runtimeSession, true);
        }
    }
});

test("Copilot is started on exactly the allocated model", () => {
    const options = {
        provider: "copilot",
        role: "worker",
        cwd: REPO_ROOT,
        systemPrompt: "",
        sessionId: "copilot-model-args"
    } as const;

    for (const model of ["auto", "gpt-listed-later"]) {
        const { args } = buildAcpProviderLaunchSpec({ ...options, model });
        assert.equal(args[args.indexOf("--model") + 1], model);
    }
});

test("a model the Copilot account does not have is that model's fault, not the provider's", () => {
    const refusal = new RequestError(
        -32_603,
        'Request session.create failed with message: session construction failed: Model "claude-haiku-4.5" is not available.'
    );
    assert.equal(classifyAcpError("copilot", refusal)?.failureClass, "invalid_model");
    assert.equal(classifyAcpError("copilot", new RequestError(-32_603, "Request session.create failed with message: fetch failed")), null);
});

test("ACP permission boundary enforces exclusive XACPX delegation and role contracts uniformly", async () => {
    const options = [
        { optionId: "allow", name: "Allow", kind: "allow_once" as const },
        { optionId: "reject", name: "Reject", kind: "reject_once" as const }
    ];

    const cases: readonly (readonly [string, string, string, Record<string, unknown>?])[] = [
        ["orchestrator", "mcp__xacpx__delegate_request", "allow"],
        ["orchestrator", "mcp__filesystem__read_text_file", "allow"],
        ["orchestrator", "task", "reject"],
        ["orchestrator", "Agent", "reject"],
        ["orchestrator", "spawn_agent", "reject"],
        ["orchestrator", "multi_agent_v1__spawn_agent", "reject"],
        ["orchestrator", "bash", "reject", { command: "git log -n 5" }],
        ["orchestrator", "bash", "allow", { command: "git status --short" }],
        ["worker", "mcp__xacpx__delegate_request", "reject"],
        ["worker", "mcp__filesystem__write_file", "allow"],
        ["worker", "task", "reject"],
        ["worker", "invoke_subagent", "reject"],
        ["worker", "edit", "reject"],
        ["worker", "web_search", "reject"],
        ["explorer", "mcp__filesystem__read_text_file", "allow"],
        ["explorer", "mcp__filesystem__write_file", "reject"],
        ["explorer", "task", "reject"],
        ["browser-tester", "mcp__playwright__browser_navigate", "allow"],
        ["browser-tester", "bash", "reject"],
        ["browser-tester", "mcp__xacpx__delegate_request", "reject"]
    ];

    const casesByRole = new Map<string, Array<readonly [string, string, Record<string, unknown> | undefined]>>();
    for (const [role, name, expected, rawInput] of cases) {
        const list = casesByRole.get(role) ?? [];
        list.push([name, expected, rawInput]);
        casesByRole.set(role, list);
    }

    for (const [role, roleCases] of casesByRole) {
        const agent = new AgentApp({ name: `copilot-parity-${role}` }).onRequest(AGENT_METHODS.session_prompt, async ({ client }) => {
            for (const [name, expected, rawInput] of roleCases) {
                const response = await client.request(CLIENT_METHODS.session_request_permission, {
                    sessionId: `perm-${role}`,
                    toolCall: {
                        toolCallId: `tc-${role}-${name}`,
                        name,
                        ...(rawInput !== undefined && { rawInput })
                    },
                    options
                });
                assert.deepEqual(response, { outcome: { outcome: "selected", optionId: expected } }, `role=${role} tool=${name}`);
            }
            return { stopReason: "end_turn" };
        });
        const connection = createAcpRoleClient(role, "copilot-acp-parity-permissions-test").connect(agent);
        try {
            const promptResult = await connection.agent.request(AGENT_METHODS.session_prompt, { sessionId: `perm-${role}`, prompt: [] });
            assert.equal(promptResult.stopReason, "end_turn");
        } finally {
            connection.close();
        }
    }
});

test("Copilot pins enforce enablement for the pinned model after a role assignment changes", () => {
    const policy = copilotOnlyPolicy();
    const replacement = "gpt-5.4";
    policy.setDiscoveredProviderModels(
        "copilot",
        [COPILOT_MODEL, replacement].map((id) => ({
            id,
            displayName: null,
            routeability: { status: "supported" }
        }))
    );
    const manager = new XacpxSessionManager({ policy });
    const request = {
        sessionId: "copilot-model-pin",
        role: "worker",
        cwd: REPO_ROOT,
        systemPrompt: "",
        promptOrTask: "Offline model pin fixture"
    };

    assert.equal(manager.planDispatch(request).session.model, COPILOT_MODEL);
    policy.setProviderAssignment("copilot", "subagent", {
        priority: 1,
        model: replacement
    });
    assert.equal(manager.selectCandidateForSession("new-copilot-session", "worker").model, replacement);

    const restorePinnedModel = policy.setModelEnabled("copilot", COPILOT_MODEL, false);
    assert.ok(restorePinnedModel);
    assert.throws(() => manager.planDispatch(request), /pinned model .* disabled/iu);
    assert.equal(manager.getPinnedSession(request.sessionId)?.model, COPILOT_MODEL);

    restorePinnedModel();
    assert.ok(policy.setModelEnabled("copilot", replacement, false));
    assert.equal(manager.planDispatch(request).session.model, COPILOT_MODEL);

    policy.setProviderEnabled("copilot", false);
    assert.throws(() => manager.planDispatch(request), /pinned provider .* no longer eligible/iu);
});

test(
    "Copilot native ACP parity: session pinning, XACPX child lifecycle, in-host visibility, cancellation, and typed failure",
    { timeout: 15_000 },
    async () => {
        const rawRoot = mkdtempSync(path.join(tmpdir(), "autodev-copilot-parity-"));
        const root = realpathSync(rawRoot);
        const workspace = path.join(root, "workspace");
        const outside = path.join(root, "outside");
        mkdirSync(workspace, { recursive: true });
        mkdirSync(outside, { recursive: true });

        const policy = copilotOnlyPolicy();
        const observedLaunches: Array<{
            readonly provider: string;
            readonly role: string;
            readonly mcpServers: readonly string[];
            readonly modelArg: string | undefined;
        }> = [];
        const observedPermissionDecisions: Array<{
            readonly role: string;
            readonly tool: string;
            readonly outcome: string;
        }> = [];
        let createdAcpSessions = 0;
        let cancelledAcpSessions = 0;

        const followUpStarted = Promise.withResolvers<void>();
        const releaseFollowUp = Promise.withResolvers<void>();
        const cancelCleanupStarted = Promise.withResolvers<void>();
        const releaseCancelCleanup = Promise.withResolvers<void>();
        let isCancelCleanupHeld = false;
        const { promise: hangingTurnStarted, resolve: notifyHangingTurnStarted } = Promise.withResolvers<void>();
        const { promise: hangingTurnReleased, resolve: releaseHangingTurn } = Promise.withResolvers<void>();

        const manager = new XacpxSessionManager({
            policy,
            acpTransportFactory: (launch) => {
                observedLaunches.push({
                    provider: launch.provider,
                    role: launch.role,
                    mcpServers: launch.acpMcpServers.map((server) => server.name),
                    modelArg: launch.args[launch.args.indexOf("--model") + 1]
                });
                return {
                    target: new AgentApp({ name: `mock-copilot-${launch.role}` })
                        .onRequest(AGENT_METHODS.initialize, async () => ({
                            protocolVersion: PROTOCOL_VERSION,
                            agentCapabilities: { loadSession: false }
                        }))
                        .onRequest(AGENT_METHODS.session_new, async () => {
                            createdAcpSessions += 1;
                            return { sessionId: `copilot-acp-${createdAcpSessions}` };
                        })
                        .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                            const promptText = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("");

                            if (promptText.includes("TRIGGER_FAILURE")) {
                                throw new Error("simulated copilot acp turn error");
                            }

                            if (promptText.includes("WAIT_FOR_FOLLOW_UP")) {
                                followUpStarted.resolve();
                                await releaseFollowUp.promise;
                            }

                            if (promptText.includes("WAIT_FOR_CANCEL")) {
                                notifyHangingTurnStarted();
                                await hangingTurnReleased;
                                return { stopReason: "cancelled" };
                            }

                            // Exercise native delegation denial + authorized MCP grant inside live ACP turn.
                            for (const toolName of [
                                "task",
                                launch.role === "orchestrator" ? "mcp__xacpx__delegate_request" : "mcp__filesystem__read_text_file"
                            ]) {
                                const permission = await client.request(CLIENT_METHODS.session_request_permission, {
                                    sessionId: params.sessionId,
                                    toolCall: {
                                        toolCallId: `tc-${toolName}`,
                                        name: toolName,
                                        rawInput: { path: path.join(workspace, "README.md") }
                                    },
                                    options: [
                                        {
                                            optionId: "allow",
                                            name: "Allow",
                                            kind: "allow_once"
                                        },
                                        {
                                            optionId: "reject",
                                            name: "Reject",
                                            kind: "reject_once"
                                        }
                                    ]
                                });
                                observedPermissionDecisions.push({
                                    role: launch.role,
                                    tool: toolName,
                                    outcome: permission.outcome.outcome === "selected" ? permission.outcome.optionId : permission.outcome.outcome
                                });
                            }

                            await client.notify("session/update", {
                                sessionId: params.sessionId,
                                update: {
                                    sessionUpdate: "agent_message_chunk",
                                    content: {
                                        type: "text",
                                        text: `[copilot:${launch.role}] completed`
                                    }
                                }
                            });
                            return { stopReason: "end_turn" };
                        })
                        .onNotification(AGENT_METHODS.session_cancel, () => {
                            cancelledAcpSessions += 1;
                            releaseHangingTurn();
                        })
                        .onRequest(AGENT_METHODS.session_close, async () => {
                            if (isCancelCleanupHeld && launch.role === "explorer") {
                                cancelCleanupStarted.resolve();
                                await releaseCancelCleanup.promise;
                            }
                            return {};
                        })
                };
            }
        });

        const socketDirectory = createShortTemporaryDirectory("adcp-", DAEMON_SOCKET_RESERVED_BYTES);
        const socketPath = path.join(socketDirectory, "xacpx-copilot.sock");
        const ipc = await startXacpxOrchestrationIpcServer({
            socketPath,
            manager,
            authorizedWorkspaceRoot: workspace,
            repositoryRoot: REPO_ROOT,
            maxConcurrentChildrenPerCoordinator: 2
        });

        const httpServer = createServer((request, response) => {
            const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
            void (async () => {
                const handled = await didHandleAcpRoute(request, response, pathname, manager);
                if (!handled) response.writeHead(404).end();
            })();
        });
        httpServer.listen(0, "127.0.0.1");
        await once(httpServer, "listening");
        const httpPort = (httpServer.address() as AddressInfo).port;

        try {
            // 1. Root orchestrator turn pins to Copilot with xacpx MCP granted and native task denied.
            const rootTurn = await manager.executeTurn({
                sessionId: "copilot-root-1",
                role: "orchestrator",
                cwd: workspace,
                systemPrompt: "Orchestrator prompt",
                promptOrTask: "Coordinate work"
            });
            assert.equal(rootTurn.kind, "acp");
            assert.equal(rootTurn.session.provider, "copilot");
            assert.equal(rootTurn.session.model, COPILOT_MODEL);
            assert.equal(rootTurn.outputText, "[copilot:orchestrator] completed");

            // 2. Register coordinator & delegate a worker child via XACPX IPC.
            const register = await sendIpcRequest(socketPath, "coordinator.register_external", {
                coordinatorSession: "copilot-root-1",
                workspace: "copilot-parity",
                cwd: workspace
            });
            assert.equal(register.error, undefined);

            const group = await sendIpcRequest(socketPath, "group.new", {
                coordinatorSession: "copilot-root-1",
                title: "Copilot parity batch"
            });
            const groupId = (group.result as { groupId: string }).groupId;
            assert.ok(groupId);

            const delegated = await sendIpcRequest(socketPath, "delegate.request", {
                sourceHandle: "copilot-root-1",
                targetAgent: "worker",
                role: "worker",
                task: "Inspect workspace",
                cwd: workspace,
                groupId,
                executionContext: issueTestDelegationContext("copilot-root-1", workspace)
            });
            assert.equal(delegated.error, undefined);
            const taskId = (delegated.result as { taskId: string }).taskId;
            const workerSession = (delegated.result as { workerSession: string }).workerSession;

            // Wait for worker completion via task.watch.
            const watched = await sendIpcRequest(socketPath, "task.watch", {
                coordinatorSession: "copilot-root-1",
                taskId,
                timeoutMs: 5000
            });
            assert.equal(watched.error, undefined);
            assert.equal((watched.result as { task: { status: string; resultText: string } }).task.status, "completed");
            assert.equal((watched.result as { task: { resultText: string } }).task.resultText, "[copilot:worker] completed");

            // 3. Follow-up message reuses the exact pinned Copilot ACP session (no second session/new).
            const sessionsBeforeFollowUp = createdAcpSessions;
            const followUp = sendIpcRequest(socketPath, "agent.send", {
                coordinatorSession: "copilot-root-1",
                to: workerSession,
                message: "WAIT_FOR_FOLLOW_UP"
            });
            try {
                await followUpStarted.promise;
                const closingDuringFollowUp = await sendIpcRequest(socketPath, "coordinator.close", { coordinatorSession: "copilot-root-1" });
                assert.equal(closingDuringFollowUp.error?.code, "ORCHESTRATION_COORDINATOR_BUSY");
            } finally {
                releaseFollowUp.resolve();
            }
            assert.equal((await followUp).error, undefined);
            assert.equal(createdAcpSessions, sessionsBeforeFollowUp);

            // 4. In-host visibility via agent.list, task.list, and GET /v1/acp/sessions.
            const agentList = await sendIpcRequest(socketPath, "agent.list", {
                coordinatorSession: "copilot-root-1"
            });
            assert.equal(
                (agentList.result as Array<{ handle: string; displayName: string }>).some(
                    (agent) => agent.handle === workerSession && agent.displayName.includes("copilot/")
                ),
                true
            );

            const taskList = await sendIpcRequest(socketPath, "task.list", {
                coordinatorSession: "copilot-root-1"
            });
            assert.equal(
                (taskList.result as Array<{ taskId: string; status: string }>).some((task) => task.taskId === taskId && task.status === "completed"),
                true
            );

            const sessionsResponse = await fetch(`http://127.0.0.1:${httpPort}/v1/acp/sessions`);
            assert.equal(sessionsResponse.status, 200);
            const sessionsBody = (await sessionsResponse.json()) as {
                sessions: Array<{ sessionId: string; provider: string; role: string }>;
            };
            assert.ok(
                sessionsBody.sessions.some(
                    (session) => session.sessionId === "copilot-root-1" && session.provider === "copilot" && session.role === "orchestrator"
                )
            );
            assert.ok(
                sessionsBody.sessions.some(
                    (session) => session.sessionId === workerSession && session.provider === "copilot" && session.role === "worker"
                )
            );

            // 5. Cooperative cancellation propagates to ACP session/cancel.
            const cancelTask = await sendIpcRequest(socketPath, "delegate.request", {
                sourceHandle: "copilot-root-1",
                targetAgent: "explorer",
                role: "explorer",
                task: "WAIT_FOR_CANCEL",
                cwd: workspace,
                executionContext: issueTestDelegationContext("copilot-root-1", workspace)
            });
            const cancelTaskId = (cancelTask.result as { taskId: string }).taskId;
            await hangingTurnStarted;

            const closingActiveCoordinator = await sendIpcRequest(socketPath, "coordinator.close", { coordinatorSession: "copilot-root-1" });
            assert.equal(closingActiveCoordinator.error?.code, "ORCHESTRATION_COORDINATOR_BUSY");
            const retainedTask = await sendIpcRequest(socketPath, "task.get", {
                coordinatorSession: "copilot-root-1",
                taskId: cancelTaskId
            });
            assert.equal((retainedTask.result as { status: string }).status, "running");
            const beforeCancelSeq = (retainedTask.result as { eventSeq: number }).eventSeq;
            assert.ok(beforeCancelSeq > 1);

            isCancelCleanupHeld = true;
            const cancellation = sendIpcRequest(socketPath, "task.cancel", {
                coordinatorSession: "copilot-root-1",
                taskId: cancelTaskId
            });
            try {
                await cancelCleanupStarted.promise;
                const duringCleanup = await sendIpcRequest(socketPath, "task.watch", {
                    coordinatorSession: "copilot-root-1",
                    taskId: cancelTaskId,
                    mode: "next_event",
                    afterSeq: beforeCancelSeq,
                    timeoutMs: 0
                });
                const pending = duringCleanup.result as {
                    status: string;
                    task: {
                        status: string;
                        cancelRequestedAt?: string;
                        cancelCompletedAt?: string;
                    };
                    events: Array<{ type: string }>;
                };
                assert.equal(pending.status, "event");
                assert.equal(pending.task.status, "running");
                assert.ok(pending.task.cancelRequestedAt);
                assert.equal(pending.task.cancelCompletedAt, undefined);
                assert.deepEqual(
                    pending.events.map(({ type }) => type),
                    ["cancel_requested"]
                );

                const unregisterDuringCleanup = await sendIpcRequest(socketPath, "coordinator.unregister_external", {
                    coordinatorSession: "copilot-root-1"
                });
                assert.equal(unregisterDuringCleanup.error?.code, "ORCHESTRATION_COORDINATOR_BUSY");
            } finally {
                isCancelCleanupHeld = false;
                releaseCancelCleanup.resolve();
            }
            assert.equal((await cancellation).error, undefined);
            assert.ok(cancelledAcpSessions >= 1);
            const cancelledState = await sendIpcRequest(socketPath, "task.get", {
                coordinatorSession: "copilot-root-1",
                taskId: cancelTaskId
            });
            const cancelled = cancelledState.result as {
                status: string;
                summary: string;
                cancelRequestedAt: string;
                cancelCompletedAt: string;
                events: Array<{ type: string }>;
            };
            assert.equal(cancelled.status, "cancelled");
            assert.match(cancelled.summary, /by coordinator request/u);
            assert.ok(cancelled.cancelCompletedAt >= cancelled.cancelRequestedAt);
            assert.deepEqual(
                cancelled.events.filter(({ type }) => type !== "progress").map(({ type }) => type),
                ["created", "cancel_requested", "status_changed"]
            );

            // 6. Typed failures: role escalation, workspace escape, unknown role, and ACP turn error.
            const escalation = await sendIpcRequest(socketPath, "delegate.request", {
                sourceHandle: "copilot-root-1",
                targetAgent: "orchestrator",
                role: "orchestrator",
                task: "Escalate",
                cwd: workspace
            });
            assert.equal(escalation.error?.code, "ORCHESTRATION_INVALID_REQUEST");
            assert.match(escalation.error?.message ?? "", /escalation/iu);

            const escape = await sendIpcRequest(socketPath, "delegate.request", {
                sourceHandle: "copilot-root-1",
                targetAgent: "worker",
                role: "worker",
                task: "Escape workspace",
                cwd: outside
            });
            assert.equal(escape.error?.code, "ORCHESTRATION_INVALID_REQUEST");
            assert.match(escape.error?.message ?? "", /confinement/iu);

            const unknownRole = await sendIpcRequest(socketPath, "delegate.request", {
                sourceHandle: "copilot-root-1",
                targetAgent: "nonexistent",
                role: "nonexistent",
                task: "Unknown",
                cwd: workspace
            });
            assert.equal(unknownRole.error?.code, "ORCHESTRATION_INVALID_REQUEST");
            assert.match(unknownRole.error?.message ?? "", /Unknown/iu);

            const failingTask = await sendIpcRequest(socketPath, "delegate.request", {
                sourceHandle: "copilot-root-1",
                targetAgent: "worker",
                role: "worker",
                task: "TRIGGER_FAILURE",
                cwd: workspace,
                executionContext: issueTestDelegationContext("copilot-root-1", workspace)
            });
            const failingTaskId = (failingTask.result as { taskId: string }).taskId;
            const watchedFail = await sendIpcRequest(socketPath, "task.watch", {
                coordinatorSession: "copilot-root-1",
                taskId: failingTaskId,
                timeoutMs: 5000
            });
            assert.equal((watchedFail.result as { task: { status: string; summary: string } }).task.status, "failed");
            assert.match((watchedFail.result as { task: { summary: string } }).task.summary, /Delegated worker task failed:/iu);

            const closed = await sendIpcRequest(socketPath, "coordinator.close", {
                coordinatorSession: "copilot-root-1"
            });
            assert.deepEqual(closed.result, {
                coordinatorSession: "copilot-root-1",
                closed: true
            });

            // Verify permission decisions across both root orchestrator and worker turns.
            assert.deepEqual(
                observedPermissionDecisions.filter((d) => d.tool === "task"),
                observedPermissionDecisions.filter((d) => d.tool === "task").map((d) => ({ ...d, outcome: "reject" }))
            );
            assert.ok(
                observedPermissionDecisions.some(
                    (d) => d.role === "orchestrator" && d.tool === "mcp__xacpx__delegate_request" && d.outcome === "allow"
                )
            );
            assert.ok(observedLaunches.every((launch) => launch.provider === "copilot" && launch.modelArg === COPILOT_MODEL));
        } finally {
            httpServer.close();
            await ipc.close();
            await manager.closeAllSessions();
            COOLDOWNS.clear("copilot");
            rmSync(socketDirectory, { recursive: true, force: true });
            rmSync(root, { recursive: true, force: true });
        }
    }
);

for (const failCleanup of [false, true]) {
    test(
        `cancelling during ACP startup reports ${failCleanup ? "failed cleanup" : "completed cancellation"} without dispatching the prompt`,
        { timeout: 10_000 },
        async () => {
            const startupEntered = Promise.withResolvers<void>();
            const releaseStartup = Promise.withResolvers<void>();
            let promptCount = 0;
            let transportCloseCount = 0;
            const manager = new XacpxSessionManager({
                policy: copilotOnlyPolicy(),
                acpTransportFactory: () => ({
                    target: new AgentApp({ name: "cancelled-startup-fixture" })
                        .onRequest(AGENT_METHODS.initialize, async () => ({
                            protocolVersion: PROTOCOL_VERSION,
                            agentCapabilities: { loadSession: false }
                        }))
                        .onRequest(AGENT_METHODS.session_new, async () => {
                            startupEntered.resolve();
                            await releaseStartup.promise;
                            return { sessionId: "cancelled-startup-acp" };
                        })
                        .onRequest(AGENT_METHODS.session_prompt, async () => {
                            promptCount += 1;
                            return { stopReason: "end_turn" };
                        })
                        .onRequest(AGENT_METHODS.session_close, async () => ({})),
                    close: () => {
                        transportCloseCount += 1;
                        if (failCleanup) throw new Error("Fixture transport cleanup failed");
                    }
                })
            });
            const root = createShortTemporaryDirectory("adac-", DAEMON_SOCKET_RESERVED_BYTES);
            const socketPath = path.join(root, "ipc.sock");
            const server = await startXacpxOrchestrationIpcServer({
                socketPath,
                manager,
                authorizedWorkspaceRoot: root,
                repositoryRoot: REPO_ROOT
            });
            try {
                const coordinatorSession = "starting-child";
                const register = await sendIpcRequest(socketPath, "coordinator.register_external", {
                    coordinatorSession,
                    workspace: root
                });
                assert.equal(register.error, undefined);
                const delegated = await sendIpcRequest(socketPath, "delegate.request", {
                    sourceHandle: coordinatorSession,
                    targetAgent: "worker",
                    cwd: root,
                    task: "Fixture prompt",
                    executionContext: issueTestDelegationContext(coordinatorSession, realpathSync(root))
                });
                assert.equal(delegated.error, undefined);
                const { taskId } = delegated.result as { taskId: string };
                await startupEntered.promise;

                const identity = { coordinatorSession, taskId };
                const beforeCancel = await sendIpcRequest(socketPath, "task.get", identity);
                const startupTask = beforeCancel.result as {
                    eventSeq: number;
                    lastProgressSummary: string;
                };
                const beforeCancelSeq = startupTask.eventSeq;
                assert.match(startupTask.lastProgressSummary, /ACP session\/new/u);
                const cancellation = sendIpcRequest(socketPath, "task.cancel", identity);
                const repeatedCancellation = sendIpcRequest(socketPath, "task.cancel", identity);
                const pending = await sendIpcRequest(socketPath, "task.watch", {
                    ...identity,
                    mode: "next_event",
                    afterSeq: beforeCancelSeq,
                    timeoutMs: 2000
                });
                assert.equal((pending.result as { status: string }).status, "event");
                releaseStartup.resolve();

                const [first, second] = await Promise.all([cancellation, repeatedCancellation]);
                assert.equal(first.error, undefined);
                assert.deepEqual(second.result, first.result);
                const task = first.result as {
                    status: string;
                    cancelCompletedAt?: string;
                    events: Array<{ type: string; message?: string }>;
                };
                assert.equal(task.status, failCleanup ? "failed" : "cancelled");
                if (failCleanup) {
                    assert.match(task.events.at(-1)?.message ?? "", /cleanup_unverified.*session_new cancelled/u);
                    assert.doesNotMatch(task.events.at(-1)?.message ?? "", /Fixture transport cleanup failed/u);
                }
                assert.equal(Boolean(task.cancelCompletedAt), !failCleanup);
                assert.deepEqual(
                    task.events.filter(({ type }) => type !== "progress").map(({ type }) => type),
                    ["created", "cancel_requested", "status_changed"]
                );
                assert.equal(promptCount, 0);
                assert.equal(transportCloseCount, 1);
            } finally {
                releaseStartup.resolve();
                await server.close();
                await manager.closeAllSessions();
                COOLDOWNS.clear("copilot");
                rmSync(root, { recursive: true, force: true });
            }
        }
    );
}

test("XACPX reports real ACP progress, distinguishes silence, and filters stuck tasks", { timeout: 15_000 }, async (t) => {
    const root = createShortTemporaryDirectory("adap-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath = path.join(root, "ipc.sock");
    const entered = Promise.withResolvers<void>();
    const releaseUpdate = Promise.withResolvers<void>();
    const releaseTurn = Promise.withResolvers<void>();
    const manager = new XacpxSessionManager({
        policy: copilotOnlyPolicy(),
        acpTransportFactory: () => ({
            target: new AgentApp({ name: "progress-fixture" })
                .onRequest(AGENT_METHODS.initialize, async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentCapabilities: { loadSession: false }
                }))
                .onRequest(AGENT_METHODS.session_new, async () => ({
                    sessionId: "progress-acp"
                }))
                .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                    entered.resolve();
                    await releaseUpdate.promise;
                    await client.notify(CLIENT_METHODS.session_update, {
                        sessionId: params.sessionId,
                        update: {
                            sessionUpdate: "tool_call",
                            toolCallId: "fixture-call",
                            title: "PRIVATE_TOOL_ARGUMENT",
                            status: "in_progress"
                        }
                    });
                    await releaseTurn.promise;
                    await client.notify(CLIENT_METHODS.session_update, {
                        sessionId: params.sessionId,
                        update: {
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: "PONG" }
                        }
                    });
                    return { stopReason: "end_turn" };
                })
                .onRequest(AGENT_METHODS.session_close, async () => ({}))
        })
    });
    const server = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        repositoryRoot: REPO_ROOT
    });
    const coordinatorSession = "progress-coordinator";
    const call = (method: string, parameters: Record<string, unknown> = {}) =>
        sendIpcRequest(socketPath, method, { coordinatorSession, ...parameters });
    try {
        assert.equal((await call("coordinator.register_external", { workspace: root })).error, undefined);
        const delegated = await call("delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "worker",
            cwd: root,
            task: "Observe progress",
            executionContext: issueTestDelegationContext(coordinatorSession, realpathSync(root))
        });
        assert.equal(delegated.error, undefined);
        const { taskId, workerSession } = delegated.result as {
            taskId: string;
            workerSession: string;
        };
        await entered.promise;
        const initial = (await call("task.get", { taskId })).result as {
            eventSeq: number;
            lastProgressAt: string;
            lastProgressSummary: string;
        };
        assert.ok(initial.eventSeq > 1);
        assert.match(initial.lastProgressSummary, /awaiting provider/);
        assert.equal(manager.describeSessionActivity(workerSession).activity.status, "waiting");
        assert.deepEqual((await call("task.list", { stuck: true })).result, []);
        const watching = call("task.watch", {
            taskId,
            afterSeq: initial.eventSeq,
            mode: "next_event",
            timeoutMs: 5000
        });
        releaseUpdate.resolve();
        const observed = (await watching).result as {
            status: string;
            nextAfterSeq: number;
            events: Array<{ type: string; summary: string }>;
            task: { lastProgressSummary: string; lastProgressAt: string; toolCalls: number };
        };
        assert.equal(observed.status, "event");
        assert.ok(observed.nextAfterSeq > initial.eventSeq);
        assert.equal(observed.task.lastProgressSummary, "Provider reported a tool call");
        assert.equal(observed.task.toolCalls, 1);
        assert.equal(observed.events[0]?.type, "progress");
        assert.doesNotMatch(JSON.stringify(observed), /PRIVATE_TOOL_ARGUMENT/);
        assert.equal(manager.describeSessionActivity(workerSession).activity.status, "working");
        const now = Date.now();
        const clock = t.mock.method(Date, "now", () => now + 6 * 60_000);
        try {
            const stale = (await call("task.list", { stuck: true })).result as Array<{ taskId: string }>;
            assert.deepEqual(
                stale.map((task) => task.taskId),
                [taskId]
            );
            const agents = (await call("agent.list")).result as Array<{
                handle: string;
                activity: { status: string; summary: string };
            }>;
            const agent = agents.find((entry) => entry.handle === workerSession);
            assert.equal(agent?.activity.status, "waiting");
            assert.match(agent?.activity.summary ?? "", /no recent progress/);
        } finally {
            clock.mock.restore();
        }
        releaseTurn.resolve();
        const terminal = (
            await call("task.watch", {
                taskId,
                afterSeq: observed.nextAfterSeq,
                timeoutMs: 5000
            })
        ).result as {
            status: string;
            task: { status: string; resultText: string };
        };
        assert.equal(terminal.status, "terminal");
        assert.equal(terminal.task.status, "completed");
        assert.equal(terminal.task.resultText, "PONG");
        assert.deepEqual((await call("task.list", { stuck: true, status: "completed" })).result, []);
    } finally {
        releaseUpdate.resolve();
        releaseTurn.resolve();
        await server.close();
        await manager.closeAllSessions();
        COOLDOWNS.clear("copilot");
        rmSync(root, { recursive: true, force: true });
    }
});

test("unresponsive ACP prompt cancellation settles through transport cleanup", { timeout: 15_000 }, async () => {
    const root = createShortTemporaryDirectory("adanc-", DAEMON_SOCKET_RESERVED_BYTES);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let closed = 0;
    const manager = new XacpxSessionManager({
        policy: copilotOnlyPolicy(),
        acpTransportFactory: () => ({
            target: new AgentApp({ name: "unresponsive-cancel-fixture" })
                .onRequest(AGENT_METHODS.initialize, async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentCapabilities: { loadSession: false }
                }))
                .onRequest(AGENT_METHODS.session_new, async () => ({
                    sessionId: "no-cancel-acp"
                }))
                .onRequest(AGENT_METHODS.session_prompt, async () => {
                    entered.resolve();
                    await release.promise;
                    return { stopReason: "end_turn" };
                })
                .onNotification(AGENT_METHODS.session_cancel, () => {})
                .onRequest(AGENT_METHODS.session_close, async () => ({})),
            close: () => {
                closed += 1;
            }
        })
    });
    const socketPath = path.join(root, "ipc.sock");
    const server = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        repositoryRoot: REPO_ROOT
    });
    const coordinatorSession = "cancel-unresponsive";
    try {
        assert.equal(
            (
                await sendIpcRequest(socketPath, "coordinator.register_external", {
                    coordinatorSession,
                    workspace: root
                })
            ).error,
            undefined
        );
        const delegated = await sendIpcRequest(socketPath, "delegate.request", {
            coordinatorSession,
            sourceHandle: coordinatorSession,
            targetAgent: "worker",
            cwd: root,
            task: "Never acknowledge cancellation",
            executionContext: issueTestDelegationContext(coordinatorSession, realpathSync(root))
        });
        assert.equal(delegated.error, undefined);
        const { taskId, workerSession } = delegated.result as {
            taskId: string;
            workerSession: string;
        };
        await entered.promise;
        const cancelled = await sendIpcRequest(socketPath, "task.cancel", {
            coordinatorSession,
            taskId
        });
        assert.equal(cancelled.error, undefined);
        assert.equal((cancelled.result as { status: string }).status, "cancelled");
        assert.equal(closed, 1);
        assert.equal(manager.getPinnedSession(workerSession), null);
    } finally {
        release.resolve();
        await server.close();
        await manager.closeAllSessions();
        COOLDOWNS.clear("copilot");
        rmSync(root, { recursive: true, force: true });
    }
});
