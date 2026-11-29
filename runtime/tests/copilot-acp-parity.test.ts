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
  for (const tier of ["orchestrator", "subagent"] as const) {
    policy.setProviderAssignment("copilot", tier, {
      priority: 1,
      model: "copilot"
    });
  }
  COOLDOWNS.clearAfterSuccess("copilot", "copilot");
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
      model: "copilot",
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

test("Copilot native ACP parity: session pinning, XACPX child lifecycle, in-host visibility, cancellation, and typed failure", async () => {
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
  }> = [];
  const observedPermissionDecisions: Array<{
    readonly role: string;
    readonly tool: string;
    readonly outcome: string;
  }> = [];
  let createdAcpSessions = 0;
  let cancelledAcpSessions = 0;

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
        mcpServers: launch.acpMcpServers.map((server) => server.name)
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
          .onRequest(AGENT_METHODS.session_close, async () => ({}))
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
    const followUp = await sendIpcRequest(socketPath, "agent.send", {
      coordinatorSession: "copilot-root-1",
      to: workerSession,
      message: "Follow-up instruction"
    });
    assert.equal(followUp.error, undefined);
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
    const cancelReply = await sendIpcRequest(socketPath, "task.cancel", {
      coordinatorSession: "copilot-root-1",
      taskId: cancelTaskId
    });
    assert.equal(cancelReply.error, undefined);
    assert.ok(cancelledAcpSessions >= 1);
    const cancelledState = await sendIpcRequest(socketPath, "task.get", {
      coordinatorSession: "copilot-root-1",
      taskId: cancelTaskId
    });
    assert.equal(
      (cancelledState.result as { status: string }).status,
      "cancelled"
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
      observedLaunches.every((launch) => launch.provider === "copilot")
    );
  } finally {
    httpServer.close();
    await ipc.close();
    await manager.closeAllSessions();
    COOLDOWNS.clearAfterSuccess("copilot", "copilot");
    rmSync(root, { recursive: true, force: true });
  }
});
