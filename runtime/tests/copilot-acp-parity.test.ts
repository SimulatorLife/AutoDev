import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  AGENT_METHODS,
  AgentApp,
  CLIENT_METHODS,
  PROTOCOL_VERSION
} from "@agentclientprotocol/sdk";

import { buildAcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import {
  ensureLocalAdmission,
  readLocalAdmission
} from "../src/mcp/gateway-admission.ts";
import { MCP_GRANT_ENV } from "../src/mcp/gateway-client.ts";
import { verifySessionGrant } from "../src/mcp/session-grant.ts";
import { COOLDOWNS } from "../src/router/cooldown/index.ts";
import { ROUTING_POLICY, RoutingPolicy } from "../src/router/routing.ts";
import { roleContract } from "../src/shared/execution-contract.ts";
import { didHandleAcpRoute } from "../src/xacpx/http.ts";
import {
  resolveAcpPermissionResponse,
  XacpxSessionManager
} from "../src/xacpx/manager.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const COPILOT_MODEL = "gpt-5.3-codex";
ensureLocalAdmission(process.env.CODEX_HOME!);

interface RpcReply {
  readonly id?: string;
  readonly result?: unknown;
  readonly error?: { readonly code?: string; readonly message?: string };
}

async function sendIpcRequest(
  socketPath: string,
  method: string,
  params: Record<string, unknown>
): Promise<RpcReply> {
  return await new Promise<RpcReply>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    socket.on("error", reject);
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id: "req-1", method, params })}\n`);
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
  const policy = new RoutingPolicy(
    ROUTING_POLICY.config,
    ROUTING_POLICY.configFile,
    {}
  );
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
  COOLDOWNS.clearAfterSuccess("copilot", COPILOT_MODEL);
  return policy;
}

test("Copilot ACP launch specs enforce canonical role MCP grants, isolation flags, and secret hygiene", () => {
  const env = {
    ...process.env,
    CONTEXT7_API_KEY: "context7-secret",
    GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY: "google-secret",
    MINIMAX_API_KEY: "minimax-secret"
  };

  for (const role of [
    "orchestrator",
    "worker",
    "explorer",
    "browser-tester",
    "docs-researcher"
  ] as const) {
    const spec = buildAcpProviderLaunchSpec({
      provider: "copilot",
      role,
      model: COPILOT_MODEL,
      cwd: REPO_ROOT,
      systemPrompt: `Prompt for ${role}`,
      sessionId: `copilot-spec-${role}`,
      reasoningEffort: "high",
      env
    });

    assert.equal(spec.provider, "copilot");
    assert.equal(spec.command, "copilot");
    assert.ok(spec.args.includes("--acp"));
    assert.ok(spec.args.includes("--stdio"));
    assert.equal(
      spec.args[spec.args.indexOf("--model") + 1],
      COPILOT_MODEL
    );
    assert.ok(spec.args.includes("--no-custom-instructions"));
    assert.ok(spec.args.includes("--disable-builtin-mcps"));
    assert.ok(spec.args.includes("--excluded-tools"));
    assert.ok(spec.args.includes("--reasoning-effort"));
    assert.equal(
      spec.args[spec.args.indexOf("--reasoning-effort") + 1],
      "high"
    );

    const excluded =
      spec.args[spec.args.indexOf("--excluded-tools") + 1]?.split(",") ?? [];
    for (const nativeTool of [
      "view",
      "edit",
      "create",
      "apply_patch",
      "glob",
      "grep",
      "task",
      "web_search",
      "web_fetch"
    ]) {
      assert.ok(
        excluded.includes(nativeTool),
        `copilot ${role} must exclude native tool ${nativeTool}`
      );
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
      const grant = server.env.find(
        (item) => item.name === MCP_GRANT_ENV
      )?.value;
      const verified = verifySessionGrant(
        readLocalAdmission(process.env.CODEX_HOME!)!.secret,
        grant
      );
      assert.equal(verified?.role, role);
      assert.equal(verified?.session, `copilot-spec-${role}`);
      assert.equal(verified?.workspace, realpathSync(REPO_ROOT));
      assert.equal(verified?.runtimeSession, true);
    }
  }
});

test("Copilot uses its native default and refuses undeclared model arguments", () => {
  const options = {
    provider: "copilot",
    role: "worker",
    cwd: REPO_ROOT,
    systemPrompt: "",
    sessionId: "copilot-model-args"
  } as const;

  const spec = buildAcpProviderLaunchSpec({ ...options, model: "copilot" });
  assert.equal(spec.args.includes("--model"), false);
  assert.throws(
    () => buildAcpProviderLaunchSpec({ ...options, model: "gpt-undeclared" }),
    /outside the documented declaration/u
  );
});

test("ACP permission boundary enforces exclusive XACPX delegation and role contracts uniformly", () => {
  const options = [
    { optionId: "allow", name: "Allow", kind: "allow_once" as const },
    { optionId: "reject", name: "Reject", kind: "reject_once" as const }
  ];

  const cases: readonly (readonly [
    string,
    string,
    string,
    Record<string, unknown>?
  ])[] = [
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

  for (const [role, name, expected, rawInput] of cases) {
    const response = resolveAcpPermissionResponse(role, {
      sessionId: `perm-${role}`,
      toolCall: {
        toolCallId: `tc-${role}-${name}`,
        name,
        ...(rawInput !== undefined && { rawInput })
      },
      options
    });
    assert.deepEqual(
      response,
      { outcome: { outcome: "selected", optionId: expected } },
      `role=${role} tool=${name}`
    );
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
  assert.equal(
    manager.selectCandidateForSession("new-copilot-session", "worker").model,
    replacement
  );

  const restorePinnedModel = policy.setModelEnabled(
    "copilot",
    COPILOT_MODEL,
    false
  );
  assert.ok(restorePinnedModel);
  assert.throws(
    () => manager.planDispatch(request),
    /pinned model .* disabled/iu
  );
  assert.equal(manager.getPinnedSession(request.sessionId)?.model, COPILOT_MODEL);

  restorePinnedModel();
  assert.ok(policy.setModelEnabled("copilot", replacement, false));
  assert.equal(manager.planDispatch(request).session.model, COPILOT_MODEL);

  policy.setProviderEnabled("copilot", false);
  assert.throws(
    () => manager.planDispatch(request),
    /pinned provider .* no longer eligible/iu
  );
});

test("Copilot native ACP parity: session pinning, XACPX child lifecycle, in-host visibility, cancellation, and typed failure", { timeout: 15_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "autodev-copilot-parity-"));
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
  let releaseHangingTurn: (() => void) | null = null;
  let notifyHangingTurnStarted: (() => void) | null = null;
  const hangingTurnStarted = new Promise<void>((resolve) => {
    notifyHangingTurnStarted = resolve;
  });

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
          .onRequest(
            AGENT_METHODS.session_prompt,
            async ({ params, client }) => {
              const promptText = params.prompt
                .map((block) => (block.type === "text" ? block.text : ""))
                .join("");

              if (promptText.includes("TRIGGER_FAILURE")) {
                throw new Error("simulated copilot acp turn error");
              }

              if (promptText.includes("WAIT_FOR_FOLLOW_UP")) {
                followUpStarted.resolve();
                await releaseFollowUp.promise;
              }

              if (promptText.includes("WAIT_FOR_CANCEL")) {
                notifyHangingTurnStarted?.();
                await new Promise<void>((resolve) => {
                  releaseHangingTurn = resolve;
                });
                return { stopReason: "cancelled" };
              }

              // Exercise native delegation denial + authorized MCP grant inside live ACP turn.
              for (const toolName of [
                "task",
                launch.role === "orchestrator"
                  ? "mcp__xacpx__delegate_request"
                  : "mcp__filesystem__read_text_file"
              ]) {
                const permission = await client.request(
                  CLIENT_METHODS.session_request_permission,
                  {
                    sessionId: params.sessionId,
                    toolCall: {
                      toolCallId: `tc-${toolName}`,
                      name: toolName,
                      rawInput: { path: path.join(workspace, "README.md") }
                    },
                    options: [
                      { optionId: "allow", name: "Allow", kind: "allow_once" },
                      {
                        optionId: "reject",
                        name: "Reject",
                        kind: "reject_once"
                      }
                    ]
                  }
                );
                observedPermissionDecisions.push({
                  role: launch.role,
                  tool: toolName,
                  outcome:
                    permission.outcome.outcome === "selected"
                      ? permission.outcome.optionId
                      : permission.outcome.outcome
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
            }
          )
          .onNotification(AGENT_METHODS.session_cancel, () => {
            cancelledAcpSessions += 1;
            releaseHangingTurn?.();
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

  const socketPath = path.join(root, "xacpx-copilot.sock");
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
      const handled = await didHandleAcpRoute(
        request,
        response,
        pathname,
        manager
      );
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
    const register = await sendIpcRequest(
      socketPath,
      "coordinator.register_external",
      {
        coordinatorSession: "copilot-root-1",
        workspace: "copilot-parity",
        cwd: workspace
      }
    );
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
      groupId
    });
    assert.equal(delegated.error, undefined);
    const taskId = (delegated.result as { taskId: string }).taskId;
    const workerSession = (delegated.result as { workerSession: string })
      .workerSession;

    // Wait for worker completion via task.watch.
    const watched = await sendIpcRequest(socketPath, "task.watch", {
      coordinatorSession: "copilot-root-1",
      taskId,
      timeoutMs: 5000
    });
    assert.equal(watched.error, undefined);
    assert.equal(
      (watched.result as { task: { status: string; resultText: string } }).task
        .status,
      "completed"
    );
    assert.equal(
      (watched.result as { task: { resultText: string } }).task.resultText,
      "[copilot:worker] completed"
    );

    // 3. Follow-up message reuses the exact pinned Copilot ACP session (no second session/new).
    const sessionsBeforeFollowUp = createdAcpSessions;
    const followUp = sendIpcRequest(socketPath, "agent.send", {
      coordinatorSession: "copilot-root-1",
      to: workerSession,
      message: "WAIT_FOR_FOLLOW_UP"
    });
    try {
      await followUpStarted.promise;
      const closingDuringFollowUp = await sendIpcRequest(
        socketPath,
        "coordinator.close",
        { coordinatorSession: "copilot-root-1" }
      );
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
        (agent) =>
          agent.handle === workerSession &&
          agent.displayName.includes("copilot/")
      ),
      true
    );

    const taskList = await sendIpcRequest(socketPath, "task.list", {
      coordinatorSession: "copilot-root-1"
    });
    assert.equal(
      (taskList.result as Array<{ taskId: string; status: string }>).some(
        (task) => task.taskId === taskId && task.status === "completed"
      ),
      true
    );

    const sessionsResponse = await fetch(
      `http://127.0.0.1:${httpPort}/v1/acp/sessions`
    );
    assert.equal(sessionsResponse.status, 200);
    const sessionsBody = (await sessionsResponse.json()) as {
      sessions: Array<{ sessionId: string; provider: string; role: string }>;
    };
    assert.ok(
      sessionsBody.sessions.some(
        (session) =>
          session.sessionId === "copilot-root-1" &&
          session.provider === "copilot" &&
          session.role === "orchestrator"
      )
    );
    assert.ok(
      sessionsBody.sessions.some(
        (session) =>
          session.sessionId === workerSession &&
          session.provider === "copilot" &&
          session.role === "worker"
      )
    );

    // 5. Cooperative cancellation propagates to ACP session/cancel.
    const cancelTask = await sendIpcRequest(socketPath, "delegate.request", {
      sourceHandle: "copilot-root-1",
      targetAgent: "explorer",
      role: "explorer",
      task: "WAIT_FOR_CANCEL",
      cwd: workspace
    });
    const cancelTaskId = (cancelTask.result as { taskId: string }).taskId;
    await hangingTurnStarted;

    const closingActiveCoordinator = await sendIpcRequest(
      socketPath, "coordinator.close", { coordinatorSession: "copilot-root-1" }
    );
    assert.equal(closingActiveCoordinator.error?.code, "ORCHESTRATION_COORDINATOR_BUSY");
    const retainedTask = await sendIpcRequest(socketPath, "task.get", {
      coordinatorSession: "copilot-root-1",
      taskId: cancelTaskId
    });
    assert.equal((retainedTask.result as { status: string }).status, "running");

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
        afterSeq: 1,
        timeoutMs: 0
      });
      const pending = duringCleanup.result as {
        status: string;
        task: { status: string; cancelRequestedAt?: string; cancelCompletedAt?: string };
        events: Array<{ type: string }>;
      };
      assert.equal(pending.status, "event");
      assert.equal(pending.task.status, "running");
      assert.ok(pending.task.cancelRequestedAt);
      assert.equal(pending.task.cancelCompletedAt, undefined);
      assert.deepEqual(pending.events.map(({ type }) => type), ["cancel_requested"]);

      const unregisterDuringCleanup = await sendIpcRequest(
        socketPath, "coordinator.unregister_external", { coordinatorSession: "copilot-root-1" }
      );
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
      cancelRequestedAt: string;
      cancelCompletedAt: string;
      events: Array<{ type: string }>;
    };
    assert.equal(cancelled.status, "cancelled");
    assert.ok(cancelled.cancelCompletedAt >= cancelled.cancelRequestedAt);
    assert.deepEqual(cancelled.events.map(({ type }) => type), [
      "created", "cancel_requested", "status_changed"
    ]);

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
      cwd: workspace
    });
    const failingTaskId = (failingTask.result as { taskId: string }).taskId;
    const watchedFail = await sendIpcRequest(socketPath, "task.watch", {
      coordinatorSession: "copilot-root-1",
      taskId: failingTaskId,
      timeoutMs: 5000
    });
    assert.equal(
      (watchedFail.result as { task: { status: string; summary: string } }).task
        .status,
      "failed"
    );
    assert.match(
      (watchedFail.result as { task: { summary: string } }).task.summary,
      /Delegated worker task failed:/iu
    );

    const closed = await sendIpcRequest(
      socketPath, "coordinator.close", { coordinatorSession: "copilot-root-1" }
    );
    assert.deepEqual(closed.result, {
      coordinatorSession: "copilot-root-1",
      closed: true
    });

    // Verify permission decisions across both root orchestrator and worker turns.
    assert.deepEqual(
      observedPermissionDecisions.filter((d) => d.tool === "task"),
      observedPermissionDecisions
        .filter((d) => d.tool === "task")
        .map((d) => ({ ...d, outcome: "reject" }))
    );
    assert.ok(
      observedPermissionDecisions.some(
        (d) =>
          d.role === "orchestrator" &&
          d.tool === "mcp__xacpx__delegate_request" &&
          d.outcome === "allow"
      )
    );
    assert.ok(
      observedLaunches.every(
        (launch) =>
          launch.provider === "copilot" && launch.modelArg === COPILOT_MODEL
      )
    );
  } finally {
    httpServer.close();
    await ipc.close();
    await manager.closeAllSessions();
    COOLDOWNS.clearAfterSuccess("copilot", COPILOT_MODEL);
    rmSync(root, { recursive: true, force: true });
  }
});

for (const failCleanup of [false, true]) {
  test(`cancelling during ACP startup reports ${failCleanup ? "failed cleanup" : "completed cancellation"} without dispatching the prompt`, { timeout: 10_000 }, async () => {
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
    const root = mkdtempSync("/tmp/ad-acp-cancel-");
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
        task: "Fixture prompt"
      });
      assert.equal(delegated.error, undefined);
      const { taskId } = delegated.result as { taskId: string };
      await startupEntered.promise;

      const identity = { coordinatorSession, taskId };
      const cancellation = sendIpcRequest(socketPath, "task.cancel", identity);
      const repeatedCancellation = sendIpcRequest(socketPath, "task.cancel", identity);
      const pending = await sendIpcRequest(socketPath, "task.watch", {
        ...identity,
        mode: "next_event",
        afterSeq: 1,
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
        events: Array<{ type: string }>;
      };
      assert.equal(task.status, failCleanup ? "failed" : "cancelled");
      assert.equal(Boolean(task.cancelCompletedAt), !failCleanup);
      assert.deepEqual(task.events.map(({ type }) => type), [
        "created", "cancel_requested", "status_changed"
      ]);
      assert.equal(promptCount, 0);
      assert.equal(transportCloseCount, 1);
    } finally {
      releaseStartup.resolve();
      await server.close();
      await manager.closeAllSessions();
      COOLDOWNS.clearAfterSuccess("copilot", COPILOT_MODEL);
      rmSync(root, { recursive: true, force: true });
    }
  });
}
