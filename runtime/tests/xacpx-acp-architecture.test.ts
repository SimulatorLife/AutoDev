import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AGENT_METHODS, AgentApp, type AnyMessage, CLIENT_METHODS, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type ManagedTurnDenial, PLAYTESTS_ANALYST_ROLE } from "@simulatorlife/autodev-core";

import { type AcpProviderLaunchSpec, buildAcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import { renderBridgeMcpCatalogue } from "../src/config/render-bridge-mcp-catalogue.ts";
import { evaluatePreToolUse as evaluateBlockCcc } from "../src/hooks/block-ccc-cli.ts";
import { evaluateFileSurfaceHook } from "../src/hooks/file-surface.ts";
import { extractHookContext, extractHookToolCall } from "../src/hooks/hook-payload.ts";
import { evaluateRoleSandboxHook } from "../src/hooks/role-sandbox.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { MCP_ATTRIBUTION_CONTEXT_ENV, MCP_GRANT_ENV } from "../src/mcp/gateway-client.ts";
import { resolveMcpCommand } from "../src/mcp/launcher.ts";
import { verifySessionAttributionContext, verifySessionGrant } from "../src/mcp/session-grant.ts";
import { buildOpencliRoleTaskSpec, GITHUB_WORKER_ROLE, OpencliRoleTurnRejected } from "../src/providers/opencli-role.ts";
import { OpencliCommandError } from "../src/providers/opencli-turn.ts";
import { COOLDOWNS } from "../src/router/cooldown/index.ts";
import { getRouterStatus, providerState } from "../src/router/http.ts";
import { QuotaPoll } from "../src/router/quota-poll.ts";
import { AllocationUnavailableError, type ManagedTurnAdmission, RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { ACP_PROVIDER_IDS } from "../src/shared/acp-executors.ts";
import { autodevHome, autodevStateHome } from "../src/shared/autodev-home.ts";
import { createChatgptConversationRoleStore } from "../src/shared/chatgpt-conversation-roles.ts";
import { findMcodeBinary } from "../src/shared/executables.ts";
import { configuredRoleExposure, declaredDelegatedRoleNames, declaredRoleNames, roleContract } from "../src/shared/execution-contract.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";
import { findPnpmGlobalBinary } from "../src/shared/managed-toolchain.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { filesystemMcpBareToolName, identifySkillRead } from "../src/shared/skill-reads.ts";
import { AcpStartupRejected, AcpTurnFailure, verifyAcpTurnCompletion, type XacpxTurnEvent } from "../src/xacpx/acp-errors.ts";
import { createAcpRoleClient, validateDelegatedRole, validateDelegatedWorkspace } from "../src/xacpx/acp-permissions.ts";
import { connectLiveAcpSession, defaultAcpTransportFactory } from "../src/xacpx/acp-session-connect.ts";
import { didHandleAcpRoute, XACPX_TURN_OBSERVATION } from "../src/xacpx/http.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { withXacpxLaunchEnvironment } from "../src/xacpx/mcp-launch-environment.ts";
import type { XacpxTaskRecord } from "../src/xacpx/orchestration-contracts.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { AcpPinLedgerPublisher, acpPinsFile } from "../src/xacpx/pin-ledger.ts";
import { delegatedFailureKind } from "../src/xacpx/task-failure-kind.ts";
import { acpAdapterSessionConfig } from "./support/acp-session-config.ts";
import { temporaryDirectory } from "./support/temporary-directory.ts";
import { issueTestDelegationContext } from "./support/xacpx-ipc.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
// ACP sessions are admitted to the shared MCP gateway: give this run's
// isolated CODEX_HOME the gateway's admission files.
ensureLocalAdmission(process.env.CODEX_HOME!);

const TEST_DISCOVERED_MODELS: Readonly<Record<string, readonly string[]>> = {
    claude: ["claude-opus-5-5"],
    codex: ["gpt-6-luna"],
    minimax: ["MiniMax-M3"],
    "antigravity-gemini": ["gemini-3.8-flash-medium"],
    "antigravity-claude-gpt": ["claude-sonnet-5-5-medium"],
    copilot: ["copilot"],
    lattice: ["lattice-auto"],
    "opencli-chatgpt": ["opencli-chatgpt-balanced"],
    "opencli-gemini": ["opencli-gemini-4-hydrogen"]
};

function seedTestDiscoveredModels(policy: RoutingPolicy): RoutingPolicy {
    for (const [provider, ids] of Object.entries(TEST_DISCOVERED_MODELS)) {
        if (!policy.providerRoute(provider)) continue;
        policy.setDiscoveredProviderModels(
            provider,
            ids.map((id) => ({ id, displayName: id, routeability: { status: "supported" as const } })),
            { status: "observed" }
        );
    }
    return policy;
}

seedTestDiscoveredModels(ROUTING_POLICY);

/**
One ACP conversation of two turns, observed at the adapter boundary: the
sessions it opened and the prompts it received. The stub offers the session
configuration the Runtime confirms its allocation against, so the confirmation
runs for every executor the conversation can be launched as, and one
conversation is one session whatever provider serves it.
*/
async function observeTwoTurnAcpConversation(options: { readonly policy: RoutingPolicy; readonly cwd: string }): Promise<{
    readonly sessions: Array<{ cwd: string; mcpServers: unknown[] }>;
    readonly prompts: string[];
}> {
    const sessions: Array<{ cwd: string; mcpServers: unknown[] }> = [];
    const prompts: string[] = [];
    const manager = new XacpxSessionManager({
        policy: options.policy,
        acpTransportFactory: (launch) => {
            const config = acpAdapterSessionConfig(launch);
            return {
                target: new AgentApp({ name: `mock-${launch.provider}` })
                    .onRequest(AGENT_METHODS.initialize, async () => ({
                        protocolVersion: PROTOCOL_VERSION,
                        agentCapabilities: { loadSession: false }
                    }))
                    .onRequest(AGENT_METHODS.session_new, async ({ params }) => {
                        sessions.push({
                            cwd: params.cwd,
                            mcpServers: [...(params.mcpServers ?? [])]
                        });
                        return { sessionId: "acp-mcp-1", configOptions: config.options() };
                    })
                    .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({
                        configOptions: config.confirm(params)
                    }))
                    .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                        const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
                        prompts.push(text);
                        await client.notify("session/update", {
                            sessionId: params.sessionId,
                            update: {
                                sessionUpdate: "agent_message_chunk",
                                content: { type: "text", text: "ok" }
                            }
                        });
                        return { stopReason: "end_turn" };
                    })
                    .onRequest(AGENT_METHODS.session_close, async () => ({}))
            };
        }
    });
    await manager.executeTurn({
        sessionId: "sess-mcp-gw-1",
        role: "worker",
        cwd: options.cwd,
        systemPrompt: "CANONICAL_ROLE_INSTRUCTIONS",
        promptOrTask: "first turn"
    });
    await manager.promptSession("sess-mcp-gw-1", "second turn");
    await manager.closeSession("sess-mcp-gw-1");
    return { sessions, prompts };
}

test("autodevHome resolves $AUTODEV_HOME and autodevStateHome honors transition fallback", () => {
    assert.equal(autodevHome({ AUTODEV_HOME: "/tmp/custom-autodev" }, "/Users/example"), "/tmp/custom-autodev");
    assert.equal(autodevHome({}, "/Users/example"), path.join("/Users/example", ".autodev"));
    assert.equal(autodevStateHome({ CODEX_HOME: "/tmp/legacy-codex" }, "/Users/example"), "/tmp/legacy-codex");
    assert.equal(autodevStateHome({ AUTODEV_HOME: "/tmp/custom-autodev", CODEX_HOME: "/tmp/legacy-codex" }, "/Users/example"), "/tmp/custom-autodev");
});

test("hook payload normalization handles Antigravity toolCall and call_mcp_tool wrappers", () => {
    const agyDirect = {
        toolCall: {
            name: "read_file",
            arguments: { path: `${REPO_ROOT}/.rulesync/skills/ccc/SKILL.md` }
        },
        conversation_id: "agy-session-1"
    };
    const directCall = extractHookToolCall(agyDirect);
    assert.equal(directCall?.toolName, "read_file");
    const roots = [path.join(REPO_ROOT, ".rulesync", "skills")];
    assert.equal(identifySkillRead(directCall?.toolName, directCall?.toolInput, { roots })?.skill, "ccc");

    const agyMcp = {
        toolCall: {
            name: "call_mcp_tool",
            arguments: {
                ServerName: "filesystem",
                ToolName: "read_text_file",
                Arguments: {
                    path: path.join(REPO_ROOT, ".rulesync", "skills", "lsp-mcp-server", "SKILL.md")
                }
            }
        }
    };
    const unwrapped = extractHookToolCall(agyMcp);
    assert.equal(unwrapped?.toolName, "mcp__filesystem__read_text_file");
    // The unwrapped call is a `filesystem` MCP call: the gateway observes its skill read, not the hook.
    assert.equal(filesystemMcpBareToolName(unwrapped?.toolName), "read_text_file");
    assert.equal(identifySkillRead(unwrapped?.toolName, unwrapped?.toolInput, { roots }), null);

    const hookContext = extractHookContext(agyDirect, {
        AUTODEV_SESSION_ID: "runtime-session-1",
        AUTODEV_AGENT_ROLE: "explorer",
        AUTODEV_PROVIDER: "antigravity"
    });
    assert.equal(hookContext.origin, "runtime");
    assert.equal(hookContext.sessionId, "runtime-session-1");
    assert.equal(hookContext.role, "explorer");
    assert.equal(hookContext.provider, "antigravity");

    // The same payload in a native Antigravity chat carries no AutoDev role.
    const nativeContext = extractHookContext(agyDirect, {});
    assert.equal(nativeContext.origin, "unmanaged");
    assert.equal(nativeContext.sessionId, "agy-session-1");
    assert.equal(nativeContext.role, null);
});

test("Antigravity PreToolUse payloads enforce file-surface, ccc block, and read-only sandbox", () => {
    const runtimeEnvironment = {
        AUTODEV_SESSION_ID: "runtime-session-1",
        AUTODEV_AGENT_ROLE: "explorer",
        AUTODEV_PROVIDER: "antigravity"
    };
    const nativeWrite = JSON.stringify({
        toolCall: { name: "write_to_file", arguments: { TargetFile: "a.ts" } }
    });
    assert.equal(evaluateFileSurfaceHook(nativeWrite, runtimeEnvironment).denied, true);
    // A native Antigravity chat keeps its own file tools.
    assert.equal(evaluateFileSurfaceHook(nativeWrite, {}).denied, false);

    const cccRun = JSON.stringify({
        toolCall: { name: "run_command", arguments: { command: "ccc search foo" } }
    });
    assert.equal(evaluateBlockCcc(cccRun).blocked, true);

    const readonlyMcpWrite = JSON.stringify({
        agent_type: "explorer",
        toolCall: {
            name: "call_mcp_tool",
            arguments: {
                ServerName: "filesystem",
                ToolName: "write_file",
                Arguments: { path: "foo.ts", content: "x" }
            }
        }
    });
    assert.equal(evaluateRoleSandboxHook(readonlyMcpWrite, runtimeEnvironment).denied, true);
    assert.equal(evaluateRoleSandboxHook(readonlyMcpWrite, {}).denied, false);
});

test("[host] MCP launcher resolves newly added github and xacpx servers", () => {
    const githubCommand = resolveMcpCommand("github", {
        ...process.env,
        AUTODEV_GITHUB_MCP_BIN: process.env.AUTODEV_GITHUB_MCP_BIN || process.execPath
    });
    assert.equal(existsSync(githubCommand.binary), true);
    assert.deepEqual(githubCommand.args, ["stdio", "--toolsets", "context,repos,issues,pull_requests,users"]);
    const xacpxCommand = resolveMcpCommand("xacpx", {
        AUTODEV_XACPX_COORDINATOR_SESSION: "coord-1",
        AUTODEV_XACPX_WORKSPACE: "AutoDev"
    });
    assert.equal(xacpxCommand.binary, process.execPath);
    assert.equal(existsSync(xacpxCommand.args[0]!), true);
    assert.deepEqual(xacpxCommand.args.slice(1), ["mcp-stdio", "--coordinator-session", "coord-1", "--workspace", "AutoDev"]);
});

test("ACP sessions reach their role's MCP servers only through the gateway client under their own grant", (t) => {
    const options = {
        provider: "claude" as const,
        role: "docs-researcher",
        model: "sonnet",
        cwd: REPO_ROOT,
        systemPrompt: "Research",
        sessionId: "sess-gateway",
        env: {
            ...process.env,
            AUTODEV_REPO_ROOT: "/not-the-runtime",
            CONTEXT7_API_KEY: "context7-secret",
            GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY: "google-secret"
        }
    };
    const spec = buildAcpProviderLaunchSpec(options);
    // Backend credentials stay with the gateway.
    assert.equal(spec.env.CONTEXT7_API_KEY, undefined);
    assert.equal(spec.env.GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY, undefined);
    // The gateway client of this Runtime, never one a repository override names.
    const client = realpathSync(new URL("../src/mcp/gateway-client.ts", import.meta.url));
    assert.deepEqual(
        spec.acpMcpServers.map((server) => server.name),
        roleContract("docs-researcher").mcp
    );
    for (const server of spec.acpMcpServers) {
        assert.ok("command" in server);
        assert.equal(server.command, process.execPath);
        assert.deepEqual(server.args, [client, server.name]);
        assert.equal(JSON.stringify(server).includes("context7-secret"), false);
        const grant = server.env.find((entry) => entry.name === MCP_GRANT_ENV)?.value;
        const attributionToken = server.env.find((entry) => entry.name === MCP_ATTRIBUTION_CONTEXT_ENV)?.value;
        assert.ok(attributionToken);
        const admissionSecret = readLocalAdmission(process.env.CODEX_HOME!)!.secret;
        const attribution = verifySessionAttributionContext(admissionSecret, attributionToken, grant);
        assert.equal(attribution?.provider, "claude");
        assert.equal(attribution?.model, "sonnet");
        // The session's grant names its own workspace, role and session. A session
        // the Runtime issued is marked as its own, so telemetry can join it to the
        // AutoDev session rather than to a random client session.
        assert.deepEqual(
            {
                ...verifySessionGrant(readLocalAdmission(process.env.CODEX_HOME!)!.secret, grant),
                expiresAt: 0
            },
            {
                workspace: realpathSync(REPO_ROOT),
                role: "docs-researcher",
                session: "sess-gateway",
                runtimeSession: true,
                expiresAt: 0
            }
        );
    }
    // Without an installed gateway, or in the home directory, no MCP is offered.
    // The empty home belongs to the test context, so it is gone when the test
    // finishes, whether the assertions passed or one of them threw.
    const empty = temporaryDirectory(t, "autodev-no-gateway-");
    assert.throws(
        () =>
            buildAcpProviderLaunchSpec({
                ...options,
                env: { ...options.env, CODEX_HOME: empty }
            }),
        /MCP gateway is not installed/u
    );
    assert.throws(() => buildAcpProviderLaunchSpec({ ...options, cwd: homedir() }), /AutoDev MCP is unavailable here/u);
});

test("ACP MCP tools are checked against canonical role permissions through the client", async () => {
    const options = [
        { optionId: "allow", name: "Allow", kind: "allow_once" as const },
        { optionId: "reject", name: "Reject", kind: "reject_once" as const }
    ];
    const cases = [
        ["worker", "mcp__filesystem__write_file", "allow"],
        ["explorer", "mcp__filesystem__write_file", "reject"],
        ["explorer", "mcp__filesystem__read_text_file", "allow"],
        ["worker", "mcp__cocoindex-code__search", "allow"],
        ["worker", "mcp__code-graph__delete_repository", "reject"],
        ["worker", "mcp__commands__test", "allow"],
        ["explorer", "mcp__commands__test", "reject"],
        ["worker", "mcp__playwright__browser_navigate", "reject"],
        ["docs-researcher", "mcp__exa__web_search_exa", "allow"],
        ["docs-researcher", "mcp__context7__resolve-library-id", "allow"],
        ["docs-researcher", "mcp__googleDeveloperKnowledge__search_documents", "allow"],
        ["docs-researcher", "mcp__openaiDeveloperDocs__search_openai_docs", "allow"],
        ["docs-researcher", "mcp__filesystem__write_file", "reject"],
        ["docs-researcher", "mcp__commands__git_push", "reject"],
        ["docs-researcher", "mcp__commands__test", "reject"],
        ["docs-researcher", "mcp__lsp__lsp_rename", "reject"],
        ["docs-researcher", "mcp__xacpx__delegate_request", "reject"],
        ["docs-researcher", "mcp__custom__lookup", "reject"],
        ["smart", "mcp__exa__web_fetch_exa", "allow"],
        ["worker", "mcp__exa__web_search_exa", "reject"],
        ["docs-researcher", "web_search", "reject"],
        ["docs-researcher", "web_fetch", "reject"],
        ["smart", "WebSearch", "reject"],
        ["smart", "WebFetch", "reject"],
        ["smart", "search_web", "reject"],
        ["smart", "read_url_content", "reject"],
        ["worker", "mcp__filesystem", "reject"],
        ["worker", "mcp__cocoindex_code__search", "reject"],
        ["worker", "mcp__malformed", "reject"],
        ["worker", " ".repeat(3), "reject"]
    ] as const;
    const roles = [...new Set(cases.map(([role]) => role))];
    for (const role of roles) {
        const roleCases = cases.filter(([caseRole]) => caseRole === role);
        const agent = new AgentApp({ name: "canonical-role-permissions" }).onRequest(AGENT_METHODS.session_prompt, async ({ client }) => {
            for (const [, name, expected] of roleCases) {
                const response = await client.request(CLIENT_METHODS.session_request_permission, {
                    sessionId: "fixture",
                    toolCall: { toolCallId: name, name, kind: "execute", status: "pending" },
                    options
                });
                assert.deepEqual(response, { outcome: { outcome: "selected", optionId: expected } }, name);
            }
            if (role === "worker") {
                const request = {
                    sessionId: "fixture",
                    toolCall: {
                        toolCallId: "read",
                        name: "mcp__filesystem__read_text_file",
                        kind: "execute" as const,
                        status: "pending" as const
                    }
                };
                assert.deepEqual(
                    await client.request(CLIENT_METHODS.session_request_permission, {
                        ...request,
                        options: [options[1]!]
                    }),
                    { outcome: { outcome: "selected", optionId: "reject" } }
                );
                assert.deepEqual(
                    await client.request(CLIENT_METHODS.session_request_permission, {
                        ...request,
                        options: []
                    }),
                    { outcome: { outcome: "cancelled" } }
                );
            }
            return { stopReason: "end_turn" };
        });
        const connection = createAcpRoleClient(role, "canonical-role-permissions-test").connect(agent);
        try {
            const response = await connection.agent.request(AGENT_METHODS.session_prompt, { sessionId: "fixture", prompt: [] });
            assert.equal(response.stopReason, "end_turn");
        } finally {
            connection.close();
        }
    }
});

test("ACP correlates sparse MCP approvals without sharing tool identity across sessions or bypassing role policy", async () => {
    const cases = [
        { label: "role allows this read", announcementSession: "session", tool: "read_text_file", expected: "allow" },
        { label: "role disallows this write", announcementSession: "session", tool: "write_file", expected: "reject" },
        { label: "call ID from another session", announcementSession: "other-session", tool: "read_text_file", expected: "reject" },
        { label: "missing announcement", expected: "reject" },
        { label: "completed call", announcementSession: "session", tool: "read_text_file", completed: true, expected: "reject" }
    ];
    const agent = new AgentApp({ name: "sparse-acp-approvals" }).onRequest(AGENT_METHODS.session_prompt, async ({ client }) => {
        for (const { label, announcementSession, tool, completed, expected } of cases) {
            if (announcementSession) {
                await client.notify("session/update", {
                    sessionId: announcementSession,
                    update: {
                        sessionUpdate: "tool_call",
                        toolCallId: label,
                        title: "filesystem: " + tool,
                        status: "in_progress",
                        _meta: { is_mcp_tool_call: true },
                        rawInput: { server: "filesystem", tool, arguments: { path: "/workspace/file" } }
                    }
                });
            }
            if (completed) {
                await client.notify("session/update", {
                    sessionId: "session",
                    update: { sessionUpdate: "tool_call_update", toolCallId: label, status: "completed" }
                });
            }
            const decision = await client.request(CLIENT_METHODS.session_request_permission, {
                sessionId: "session",
                _meta: { is_mcp_tool_approval: true },
                toolCall: { toolCallId: label, kind: "execute", status: "pending" },
                options: [
                    { optionId: "allow", name: "Allow once", kind: "allow_once" },
                    { optionId: "reject", name: "Reject once", kind: "reject_once" }
                ]
            });
            assert.deepEqual(decision, { outcome: { outcome: "selected", optionId: expected } }, label);
        }
        return { stopReason: "end_turn" };
    });
    const client = createAcpRoleClient("explorer", "sparse-acp-approvals-test").connect(agent);
    try {
        const response = await client.agent.request(AGENT_METHODS.session_prompt, { sessionId: "session", prompt: [] });
        assert.equal(response.stopReason, "end_turn");
    } finally {
        client.close();
    }
});

test("every ACP provider gives every declared role exactly its granted MCP servers, and only the orchestrator delegates", () => {
    const roles = declaredRoleNames();
    assert.ok(roles.includes("orchestrator") && roles.includes("worker"));
    for (const provider of ACP_PROVIDER_IDS) {
        for (const role of roles) {
            const { acpMcpServers } = buildAcpProviderLaunchSpec({
                provider,
                role,
                model: provider === "copilot" ? "copilot" : `${provider}-model`,
                cwd: REPO_ROOT,
                systemPrompt: "Static role prompt",
                sessionId: `grants-${provider}-${role}`
            });
            const names = acpMcpServers.map((server) => server.name);
            assert.deepEqual(names, roleContract(role).mcp, `${provider}/${role}`);
            assert.equal(names.includes("xacpx"), role === "orchestrator", `${provider}/${role} delegation`);
        }
    }
});

test("ACP provider profiles project canonical role capabilities, native mcpServers, bounded commit identity, and truthful isolation", () => {
    for (const provider of ACP_PROVIDER_IDS) {
        const model = provider === "copilot" ? "copilot" : `${provider}-model`;
        const spec = buildAcpProviderLaunchSpec({
            provider,
            role: "worker",
            model,
            cwd: REPO_ROOT,
            systemPrompt: "Static role prompt",
            sessionId: `sess-${provider}`
        });
        assert.equal(spec.compactionManagedByProvider, true);
        assert.match(spec.env.GIT_COMMITTER_EMAIL ?? "", /^autodev-worker-[a-z0-9-]+@agents\.autodev\.local$/u);
        assert.equal(spec.env.GIT_AUTHOR_EMAIL, spec.env.GIT_COMMITTER_EMAIL);
        assert.equal(spec.readOnly, false);
        assert.equal(spec.shell, true);
        assert.equal(spec.hooks, true);
        assert.ok(spec.mcpServers.includes("filesystem"));
        assert.deepEqual(
            spec.acpMcpServers.map((server) => server.name),
            roleContract("worker").mcp
        );
        assert.ok(spec.isolation.nativeTools);
        if (provider === "claude") {
            assert.equal(spec.isolation.nativeTools, "enforced");
            assert.equal(spec.isolation.systemPromptInjection, "session_meta");
            assert.deepEqual(spec.args, []);
            assert.equal(spec.env.ANTHROPIC_MODEL, model);
            // User-level settings load so the shared agent baseline reaches the role.
            assert.deepEqual(spec.sessionMeta, {
                systemPrompt: "Static role prompt",
                claudeCode: {
                    options: {
                        tools: [],
                        strictMcpConfig: true,
                        settingSources: ["user"],
                        skills: roleContract("worker").skills,
                        allowDangerouslySkipPermissions: false,
                        extraArgs: { "disable-slash-commands": null }
                    }
                }
            });
            assert.equal(spec.isolation.nativeSkills, "unverified_gap");
            assert.equal(spec.isolation.gaps.length, 1);
        } else {
            // MiniMax Code takes the role as its system prompt; the rest get it ahead of the first message.
            const isLaunchArgument = provider === "mcode";
            assert.equal(spec.isolation.systemPromptInjection, isLaunchArgument ? "launch_argument" : "initial_turn");
            assert.equal(spec.args.includes("Static role prompt"), isLaunchArgument);
            if (isLaunchArgument) assert.deepEqual(spec.args, ["acp", "--system-prompt", "Static role prompt"]);
            assert.equal(spec.sessionMeta, null);
            assert.ok(spec.isolation.gaps.length > 0);
        }

        const browserSpec = buildAcpProviderLaunchSpec({
            provider,
            role: "browser-tester",
            model,
            cwd: REPO_ROOT,
            systemPrompt: "Browser tester prompt",
            sessionId: `sess-bt-${provider}`
        });
        assert.equal(browserSpec.readOnly, true);
        assert.equal(browserSpec.shell, false);
        assert.equal(browserSpec.hooks, false);
        assert.equal(browserSpec.env.AUTODEV_MCP_READ_ONLY, "1");
        assert.equal(browserSpec.env.AUTODEV_ROLE_SHELL_ENABLED, "0");
        assert.ok(browserSpec.acpMcpServers.some((server) => server.name === "playwright"));
    }

    const sharedExecutorLaunch = buildAcpProviderLaunchSpec({
        provider: "mcode",
        routingProvider: "minimax",
        role: "worker",
        model: "MiniMax-M3",
        cwd: REPO_ROOT,
        systemPrompt: "Worker",
        sessionId: "sess-routed-provider-identity"
    });
    assert.equal(sharedExecutorLaunch.env.GIT_COMMITTER_EMAIL, "autodev-worker-minimax@agents.autodev.local");
    const routedMcpServer = sharedExecutorLaunch.acpMcpServers[0]!;
    assert.ok("command" in routedMcpServer);
    const routedGrant = routedMcpServer.env.find((entry) => entry.name === MCP_GRANT_ENV)?.value;
    const routedAttributionToken = routedMcpServer.env.find((entry) => entry.name === MCP_ATTRIBUTION_CONTEXT_ENV)?.value;
    const routedAttribution = verifySessionAttributionContext(
        readLocalAdmission(process.env.CODEX_HOME!)!.secret,
        routedAttributionToken,
        routedGrant
    );
    assert.equal(routedAttribution?.provider, "minimax");
    assert.equal(routedAttribution?.model, "MiniMax-M3");

    assert.throws(
        () =>
            buildAcpProviderLaunchSpec({
                provider: "claude",
                role: "nonexistent-role",
                model: "claude-sonnet",
                cwd: REPO_ROOT,
                systemPrompt: "x",
                sessionId: "sess-bad"
            }),
        /Unknown AutoDev agent role/u
    );

    const ghTask = buildOpencliRoleTaskSpec({
        role: GITHUB_WORKER_ROLE,
        provider: "opencli-chatgpt",
        model: "opencli-chatgpt-advanced",
        repository: "SimulatorLife/AutoDev",
        task: "Raise a PR to AutoDev to update README",
        sessionId: "gh-sess-1",
        workspace: REPO_ROOT,
        systemPrompt: "",
        mcpApp: "AutoDev"
    });
    assert.equal(ghTask.role, GITHUB_WORKER_ROLE);
    assert.match(ghTask.prompt, /Raise a PR to AutoDev/u);
    assert.equal(ghTask.mcpApp, "AutoDev");
    assert.equal(ghTask.site, "chatgpt");
});

test("Antigravity app-data names are relative, stable, and isolated by session and Runtime home", () => {
    const options = {
        provider: "antigravity" as const,
        role: "worker",
        model: "gemini-3.8-flash",
        cwd: REPO_ROOT,
        systemPrompt: "Worker",
        // A session id that is not a safe name never reaches the app-data path:
        // the gateway session grant refuses it first. The name is a digest, so
        // even a valid id with dot segments cannot shape the directory.
        sessionId: "session:..:one"
    };
    const directory = (overrides: Partial<typeof options> = {}, home = "/tmp/autodev-a") => {
        const spec = buildAcpProviderLaunchSpec({
            ...options,
            ...overrides,
            env: { ...process.env, AUTODEV_HOME: home }
        });
        const flag = spec.args.indexOf("--app-data-dir");
        assert.ok(flag !== -1);
        const value = spec.args[flag + 1]!;
        assert.match(value, /^autodev-acp-[0-9a-f]{64}$/u);
        assert.equal(path.isAbsolute(value), false);
        return value;
    };
    const first = directory();
    assert.equal(directory(), first);
    assert.notEqual(directory({ sessionId: "session:..:two" }), first);
    assert.notEqual(directory({}, "/tmp/autodev-b"), first);
});

test("XACPX config advertises exactly canonical delegated roles", async () => {
    await withXacpxLaunchEnvironment(REPO_ROOT, {}, declaredDelegatedRoleNames(), (environment) => {
        const projected = JSON.parse(readFileSync(environment.XACPX_CONFIG!, "utf8"));
        assert.deepEqual(Object.keys(projected.agents), declaredDelegatedRoleNames());
        for (const denied of ["codex", "claude", "orchestrator", "retired"]) {
            assert.equal(Object.hasOwn(projected.agents, denied), false);
        }
        const workspace = realpathSync(REPO_ROOT);
        assert.deepEqual(projected.workspaces, {
            [workspace]: { cwd: workspace }
        });
    });
});

test("a vendor ACP executor is spawned from where it is installed, with only the host variables it needs", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "autodev-acp-bin-"));
    try {
        const executor = path.join(bin, "agy");
        writeFileSync(executor, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const spec = buildAcpProviderLaunchSpec({
            provider: "antigravity",
            role: "worker",
            model: "gemini-3.8-flash",
            cwd: REPO_ROOT,
            systemPrompt: "Worker",
            sessionId: "sess-executor-path",
            env: {
                PATH: ["/usr/bin", "/bin", bin].join(path.delimiter),
                HOME: homedir(),
                USER: "operator",
                LANG: "en_US.UTF-8",
                AGY_CLI_PATH: executor,
                CODEX_HOME: process.env.CODEX_HOME!,
                AUTODEV_CONTROL_API_TOKEN: "control-secret",
                PNPM_HOME: path.join(bin, "pnpm")
            }
        });
        // The name an operator types stays the command; the file found is spawned.
        assert.equal(spec.command, "agy");
        assert.equal(spec.program, executor);
        assert.deepEqual(spec.programArgs, []);
        // Runtime Node precedes the executor directory and the remaining search path.
        assert.equal(spec.env.PATH, [...new Set([path.dirname(process.execPath), bin, "/usr/bin", "/bin"])].join(path.delimiter));
        assert.equal(spec.env.HOME, homedir());
        assert.equal(spec.env.USER, "operator");
        assert.equal(spec.env.LANG, "en_US.UTF-8");
        // Runtime tokens and unrelated variables are never handed over.
        assert.equal(spec.env.AUTODEV_CONTROL_API_TOKEN, undefined);
        assert.equal(spec.env.AGY_CLI_PATH, undefined);
        assert.equal(spec.env.PNPM_HOME, undefined);
    } finally {
        rmSync(bin, { recursive: true, force: true });
    }
});

test("the Claude and Codex ACP adapters run from the Runtime's own dependencies under its Node, whatever PATH says", () => {
    for (const [provider, packageName, command] of [
        ["claude", "@agentclientprotocol/claude-agent-acp", "claude-agent-acp"],
        ["codex", "@agentclientprotocol/codex-acp", "codex-acp"]
    ] as const) {
        const spec = buildAcpProviderLaunchSpec({
            provider,
            role: "worker",
            model: "model",
            cwd: REPO_ROOT,
            systemPrompt: "Worker",
            sessionId: `sess-runtime-adapter-${provider}`,
            env: {
                PATH: "/nonexistent",
                HOME: homedir(),
                CODEX_HOME: process.env.CODEX_HOME!
            }
        });
        assert.equal(spec.command, command);
        assert.equal(spec.program, process.execPath);
        const [entry, ...rest] = spec.programArgs;
        assert.deepEqual(rest, []);
        const packageSegment = `${path.sep}${path.join(...packageName.split("/"))}${path.sep}`;
        assert.ok(entry?.includes(packageSegment), `${provider} entry ${entry} is in ${packageName}`);
        // The managed toolchain leads PATH, so the adapter's own Node
        // subprocesses resolve the same Node, and an agent's shell finds the
        // same pnpm Commands runs.
        const lead = spec.env.PATH!.split(path.delimiter)[0]!;
        assert.equal(realpathSync(path.join(lead, "node")), realpathSync(process.execPath));
        const pnpm = findPnpmGlobalBinary("pnpm", homedir(), {});
        if (pnpm) assert.equal(realpathSync(path.join(lead, "pnpm")), realpathSync(pnpm));
        // The adapter actually starts from that launch.
        const version = spawnSync(spec.program, [...spec.programArgs, "--version"], { env: spec.env, encoding: "utf8", input: "", timeout: 20_000 });
        assert.equal(version.status, 0, version.stderr);
        assert.match(version.stdout, /\d+\.\d+\.\d+/u);
    }
});

test("the default ACP transport rejects a program that is not an installed absolute file", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-acp-program-"));
    const launch = buildAcpProviderLaunchSpec({
        provider: "codex",
        role: "worker",
        model: "gpt-6-luna",
        cwd: REPO_ROOT,
        systemPrompt: "Worker prompt",
        sessionId: "missing-acp-executor"
    });
    try {
        for (const program of ["codex", path.join(home, "missing.js")]) {
            await assert.rejects(
                defaultAcpTransportFactory({ ...launch, program }),
                /ACP executor 'codex-acp' for provider 'codex' is not installed/u
            );
        }
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("a turn on a provider whose ACP executor is not installed fails the turn instead of the Runtime", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-acp-missing-"));
    // Only an Antigravity worker is routable: its vendor CLI is looked up in
    // this empty home, so it is not installed whatever this machine has.
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const provider of policy.providerIds()) {
        policy.setProviderAssignment(provider, "subagent", {
            priority: provider === "antigravity-gemini" ? 1 : "disabled",
            model: null
        });
    }
    const events: XacpxTurnEvent[] = [];
    const manager = new XacpxSessionManager({
        policy,
        eventSink: {
            emit: (event) => {
                events.push(event);
            }
        }
    });
    try {
        const environment = {
            PATH: home,
            HOME: home,
            CODEX_HOME: process.env.CODEX_HOME!
        };
        const plan = manager.planDispatch(
            {
                sessionId: "acp-missing-executor",
                role: "worker",
                cwd: REPO_ROOT,
                systemPrompt: "Worker",
                promptOrTask: "Implement"
            },
            environment
        );
        assert.equal(plan.kind, "acp");
        assert.equal(plan.session.provider, "antigravity-gemini");
        await assert.rejects(
            manager.executeTurn(
                {
                    sessionId: "acp-missing-executor",
                    role: "worker",
                    cwd: REPO_ROOT,
                    systemPrompt: "Worker",
                    promptOrTask: "Implement"
                },
                environment
            ),
            /ACP executor '[^']+' for provider '[^']+' is not installed\./u
        );
        assert.deepEqual(
            events.map((event) => event.type),
            ["turn_started", "turn_failed"]
        );
        // The executor never ran, so this is a launch failure.
        const failed = events[1];
        assert.equal(failed?.type === "turn_failed" && failed.started, false);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("a new session falls through cooling providers to the tier's last healthy one", () => {
    COOLDOWNS.clearAll();
    const manager = new XacpxSessionManager();
    const eligible = ROUTING_POLICY.roleCandidates("smart").filter((candidate) => ROUTING_POLICY.providerReachesRoleMcp(candidate.provider, "smart"));
    assert.ok(eligible.length > 1, "the smart tier ranks a fallback provider");
    const cooled = eligible.slice(0, -1);
    const last = eligible.at(-1)!;
    for (const candidate of cooled) {
        COOLDOWNS.cooldownProvider(candidate.provider, {
            failureClass: "quota_exhausted",
            model: candidate.model
        });
    }
    try {
        const chosen = manager.selectCandidateForSession("smart-fallback", "smart");
        assert.equal(chosen.provider, last.provider);
        assert.equal(chosen.model, last.model);
    } finally {
        for (const candidate of cooled) {
            COOLDOWNS.clear(candidate.provider);
        }
    }
});

test("a dispatch plan carries the allocation verdict of the request", () => {
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const provider of policy.providerIds()) {
        policy.setProviderAssignment(provider, "subagent", {
            priority: provider === "codex" ? 1 : "disabled",
            model: provider === "codex" ? "gpt-6-luna" : null
        });
    }
    const manager = new XacpxSessionManager({ policy });
    const plan = manager.planDispatch({
        sessionId: "acp-worker-allocation",
        role: "worker",
        cwd: REPO_ROOT,
        systemPrompt: "Worker prompt",
        promptOrTask: "Implement feature"
    });
    assert.equal(plan.kind, "acp");
    // The plan carries the request's own record of the decision: every
    // candidate the role names, each with the reason it was refused, and the
    // candidate this request used marked as the one that was chosen.
    assert.ok(plan.allocation.length > 0, "the worker role has candidates");
    const selected = plan.allocation.filter((candidate) => candidate.status === "selected");
    assert.equal(selected.length, 1);
    assert.equal(selected[0]?.provider, plan.session.provider);
    assert.equal(selected[0]?.model, plan.session.model);
    assert.equal(selected[0]?.reason, null);
    for (const candidate of plan.allocation) {
        if (candidate.status !== "excluded") continue;
        assert.ok(candidate.reason, `${candidate.provider} is excluded without a reason`);
    }
});

test("XacpxSessionManager dispatches every transport and pins sessions", () => {
    const acpFirstPolicy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    acpFirstPolicy.setProviderAssignment("opencli-chatgpt", "subagent", { priority: 2, model: null });
    acpFirstPolicy.setProviderAssignment("opencli-gemini", "subagent", { priority: 2, model: null });
    const manager = new XacpxSessionManager({ policy: acpFirstPolicy });

    const workerPlan = manager.planDispatch({
        sessionId: "acp-worker-1",
        role: "worker",
        cwd: REPO_ROOT,
        systemPrompt: "Worker prompt",
        promptOrTask: "Implement feature"
    });
    assert.equal(workerPlan.kind, "acp");

    const parentSessionId = "chatgpt:orchestrator:AutoDev:conversation";
    for (const authorizedWorkspaceRoot of [undefined, REPO_ROOT]) {
        const sessionId = authorizedWorkspaceRoot ? "scoped-delegate" : "caller-supplied-parent";
        const plan = manager.planDispatch({
            sessionId,
            role: "worker",
            cwd: REPO_ROOT,
            systemPrompt: "Worker prompt",
            promptOrTask: "Implement feature",
            parentSessionId,
            ...(authorizedWorkspaceRoot && { authorizedWorkspaceRoot })
        });
        assert.equal(plan.kind, "acp");
        const server = plan.launch.acpMcpServers[0];
        assert.ok(server && "command" in server);
        const grant = server.env.find((entry) => entry.name === MCP_GRANT_ENV)?.value;
        const claims = verifySessionGrant(readLocalAdmission(process.env.CODEX_HOME!)!.secret, grant);
        assert.equal(claims?.session, sessionId);
        assert.equal(claims?.parentCoordinator, authorizedWorkspaceRoot ? parentSessionId : undefined);
    }

    // Re-dispatching on the same session stays pinned.
    const resumedPlan = manager.planDispatch({
        sessionId: "acp-worker-1",
        role: "worker",
        cwd: REPO_ROOT,
        systemPrompt: "Worker prompt",
        promptOrTask: "Follow-up"
    });
    assert.equal(resumedPlan.kind, "acp");
    assert.equal(resumedPlan.session.provider, workerPlan.session.provider);

    // Switching roles on an already-pinned session is refused.
    assert.throws(() =>
        manager.planDispatch({
            sessionId: "acp-worker-1",
            role: "explorer",
            cwd: REPO_ROOT,
            systemPrompt: "Explorer prompt",
            promptOrTask: "Explore"
        })
    );

    // Cooling down the pinned provider refuses mid-session hopping.
    COOLDOWNS.cooldownProvider(workerPlan.session.provider, {
        failureClass: "rate_limit",
        model: workerPlan.session.model
    });
    try {
        assert.throws(
            () =>
                manager.planDispatch({
                    sessionId: "acp-worker-1",
                    role: "worker",
                    cwd: REPO_ROOT,
                    systemPrompt: "Worker prompt",
                    promptOrTask: "Retry"
                }),
            /start a new session instead of hopping/u
        );
    } finally {
        COOLDOWNS.clear(workerPlan.session.provider);
    }

    // The `github-worker` role is served by an opencli site when prioritized/selected.
    mkdirSync(REPO_ROOT, { recursive: true });
    const opencliPolicy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const provider of opencliPolicy.providerIds()) {
        if (!provider.startsWith("opencli-")) {
            opencliPolicy.setProviderAssignment(provider, "subagent", { priority: "disabled", model: null });
        }
    }
    const ghManager = new XacpxSessionManager({ policy: opencliPolicy });
    const ghPlan = ghManager.planDispatch({
        sessionId: "gh-worker-1",
        role: GITHUB_WORKER_ROLE,
        cwd: REPO_ROOT,
        systemPrompt: "GitHub worker prompt",
        promptOrTask: "Raise a PR to AutoDev",
        repository: "SimulatorLife/AutoDev"
    });
    assert.equal(ghPlan.kind, "opencli");
    assert.match(ghPlan.session.provider, /^opencli-(?:chatgpt|gemini)$/u);
    assert.equal(ghPlan.task.role, GITHUB_WORKER_ROLE);
});

test("an opencli-backed provider serves every role its transport can reach", async () => {
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const provider of policy.providerIds()) {
        policy.setProviderAssignment(provider, "subagent", {
            priority: "disabled",
            model: null
        });
        policy.setProviderAssignment(provider, "orchestrator", {
            priority: "disabled",
            model: null
        });
    }
    policy.setProviderAssignment("opencli-chatgpt", "subagent", {
        priority: 1,
        model: "opencli-chatgpt-balanced"
    });
    policy.setProviderAssignment("opencli-chatgpt", "orchestrator", {
        priority: 1,
        model: "opencli-chatgpt-advanced"
    });
    assert.deepEqual(
        policy.roleCandidates("worker").map((candidate) => candidate.provider),
        ["opencli-chatgpt"]
    );

    const manager = new XacpxSessionManager({
        policy,
        opencliRunner: async () => ({
            outputText: "done",
            exitCode: 0,
            conversationId: "chat-1",
            phases: null
        })
    });
    try {
        // A leaf role: the site drives it with AutoDev's one MCP app selected,
        // and its new conversation carries the challenge that binds it to the role.
        const worker = manager.selectCandidateForSession("opencli-parity-worker", "worker");
        assert.equal(worker.provider, "opencli-chatgpt");
        const workerPlan = manager.planDispatch({
            sessionId: "opencli-parity-worker",
            role: "worker",
            cwd: REPO_ROOT,
            systemPrompt: "Worker prompt",
            promptOrTask: "Implement the feature"
        });
        assert.equal(workerPlan.kind, "opencli");
        assert.equal(workerPlan.task.role, "worker");
        assert.equal(workerPlan.task.mcpApp, "AutoDev");
        const workerBinding = workerPlan.task.roleBinding;
        assert.ok(workerBinding);
        // The gateway binds whichever conversation presents the challenge to the role.
        const roles = createChatgptConversationRoleStore(process.env.CODEX_HOME!);
        assert.equal(roles.presentedBy(workerBinding.id), null);
        assert.equal(roles.confirm(workerBinding.challenge, "0123456789abcdef01234567")?.role, "worker");
        assert.equal(roles.presentedBy(workerBinding.id), "0123456789abcdef01234567");
        assert.equal(roles.roleOf("0123456789abcdef01234567"), "worker");
        // A challenge binds once.
        assert.equal(roles.confirm(workerBinding.challenge, "76543210fedcba9876543210"), null);
        assert.match(workerPlan.task.prompt, /Worker prompt/u);
        assert.match(workerPlan.task.prompt, /Implement the feature/u);

        // The orchestrator tier: the same transport now holds the delegation path.
        const orchestrator = manager.selectCandidateForSession("opencli-parity-orchestrator", "orchestrator");
        assert.equal(orchestrator.provider, "opencli-chatgpt");
        const orchestratorPlan = manager.planDispatch({
            sessionId: "opencli-parity-orchestrator",
            role: "orchestrator",
            cwd: REPO_ROOT,
            systemPrompt: "Orchestrator prompt",
            promptOrTask: "Plan and delegate"
        });
        assert.equal(orchestratorPlan.kind, "opencli");
        assert.equal(orchestratorPlan.task.role, "orchestrator");
        assert.equal(orchestratorPlan.task.mcpApp, "AutoDev");
        assert.ok(orchestratorPlan.task.roleBinding);
    } finally {
        await manager.closeAllSessions();
    }
});

test("a site without a gateway ingress is refused for roles the gateway owns, with the reason named", () => {
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const provider of policy.providerIds()) {
        policy.setProviderAssignment(provider, "subagent", {
            priority: "disabled",
            model: null
        });
    }
    policy.setProviderAssignment("opencli-gemini", "subagent", {
        priority: 1,
        model: "opencli-gemini-4-neon"
    });
    const manager = new XacpxSessionManager({ policy });
    // The `github` surface is the site's own integration, so that role is
    // deliverable; a role whose tools live in the gateway is not.
    assert.equal(policy.providerReachesRoleMcp("opencli-gemini", "github-worker"), true);
    assert.equal(policy.providerReachesRoleMcp("opencli-gemini", "worker"), false);
    assert.throws(() => manager.selectCandidateForSession("gemini-parity-worker", "worker"), /cannot reach the MCP surface of role 'worker'/u);
    assert.equal(manager.getPinnedSession("gemini-parity-worker"), null);
});

test("a gateway-ingress site serves only the roles the gateway's surface serves", () => {
    let published: ReadonlySet<string> | null = new Set(["orchestrator", "explorer"]);
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, {
        environment: {},
        runtime: { publishedGatewayRoles: () => published }
    });
    // ChatGPT reaches a role's tools only through the gateway's one surface,
    // which serves only the published roles: an unpublished role has no tools there.
    assert.equal(policy.providerReachesRoleMcp("opencli-chatgpt", "explorer"), true);
    assert.equal(policy.providerReachesRoleMcp("opencli-chatgpt", "worker"), false);
    // A role whose servers the site itself carries needs nothing from the gateway.
    assert.equal(policy.providerReachesRoleMcp("opencli-chatgpt", GITHUB_WORKER_ROLE), true);
    // A local transport reaches every role's surface whatever the gateway publishes.
    assert.equal(policy.providerReachesRoleMcp("codex", "worker"), true);
    // Unknown gateway state leaves the site's own pre-submit refusal as the check.
    published = null;
    assert.equal(policy.providerReachesRoleMcp("opencli-chatgpt", "worker"), true);
});

test("OpenCLI admission rejection settles its ticket without quarantining the coordinator", async () => {
    const temporaryRoot = tmpdir();
    const root = realpathSync(mkdtempSync(path.join(temporaryRoot, "autodev-opencli-admission-")));
    const provider = "opencli-chatgpt";
    const model = "opencli-chatgpt-balanced";
    const coordinator = "opencli-admission-fixture";
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const name of policy.providerIds()) {
        policy.setProviderAssignment(name, "subagent", {
            priority: name === provider ? 1 : "disabled",
            model: name === provider ? model : null
        });
    }
    COOLDOWNS.clear(provider);
    let calls = 0;
    const receipts: string[] = [];
    const manager = new XacpxSessionManager({
        policy,
        opencliRunner: async () => {
            if (++calls === 1) {
                throw new OpencliRoleTurnRejected("Role admission refused.", "AUTH_REQUIRED", null);
            }
            return {
                outputText: "PONG",
                exitCode: 0,
                conversationId: "replacement-chat",
                phases: null
            };
        }
    });
    manager.registerCoordinatorRecovery(coordinator, () => {
        const file = path.join(root, `receipt-${receipts.length}`);
        receipts.push(file);
        return { receipt: openSync(file, "wx", 0o600) };
    });
    const request = {
        sessionId: "rejected-worker",
        parentSessionId: coordinator,
        role: GITHUB_WORKER_ROLE,
        cwd: REPO_ROOT,
        systemPrompt: "",
        promptOrTask: "PONG",
        repository: "SimulatorLife/AutoDev"
    };
    try {
        await assert.rejects(manager.executeTurn(request), (error: unknown) => {
            assert.ok(error instanceof AllocationUnavailableError);
            assert.ok(error.cause instanceof OpencliRoleTurnRejected);
            assert.equal(error.cause.code, "AUTH_REQUIRED");
            return true;
        });
        assert.equal(readFileSync(receipts[0]!, "utf8"), "settled=1\n");
        await manager.closeSession(request.sessionId);
        assert.equal(manager.hasUncertainCoordinatorCleanup(coordinator), false);
        COOLDOWNS.clear(provider);
        const result = await manager.executeTurn({
            ...request,
            sessionId: "replacement-worker"
        });
        assert.equal(result.outputText, "PONG");
        assert.equal(calls, 2);
        assert.equal(readFileSync(receipts[1]!, "utf8"), "settled=1\n");
    } finally {
        await manager.closeAllSessions();
        manager.unregisterCoordinatorRecovery(coordinator);
        COOLDOWNS.clear(provider);
        rmSync(root, { recursive: true, force: true });
    }
});

test("OpenCLI sessions resume the verified conversation and never replay an uncertain turn", async () => {
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const provider of policy.providerIds()) {
        policy.setProviderAssignment(provider, "subagent", {
            priority: "disabled",
            model: null
        });
    }
    const provider = "opencli-chatgpt";
    const model = "opencli-chatgpt-balanced";
    policy.setProviderAssignment(provider, "subagent", { priority: 1, model });
    COOLDOWNS.clear(provider);
    const calls: Array<{
        conversationId: string | null;
        repository: string | null;
    }> = [];
    const manager = new XacpxSessionManager({
        policy,
        opencliRunner: async (task) => {
            calls.push({
                conversationId: task.conversationId,
                repository: task.repository
            });
            return {
                outputText: "done",
                exitCode: 0,
                conversationId: calls.length === 3 ? "wrong-chat" : "verified-chat",
                phases: null
            };
        }
    });
    const request = {
        sessionId: "opencli-persistent",
        role: GITHUB_WORKER_ROLE,
        cwd: REPO_ROOT,
        systemPrompt: "",
        promptOrTask: "inspect",
        repository: "SimulatorLife/AutoDev"
    };
    try {
        COOLDOWNS.cooldownProvider(provider, {
            failureClass: "rate_limit",
            model
        });
        let admissions = 0;
        const onAdmission = () => {
            admissions += 1;
        };
        await assert.rejects(
            manager.executeTurn(request, undefined, undefined, undefined, onAdmission),
            /All eligible provider candidates.*cooling down/u
        );
        assert.equal(manager.getPinnedSession(request.sessionId), null);
        assert.equal(calls.length, 0);
        assert.equal(admissions, 0, "a turn no provider could take was never admitted");
        COOLDOWNS.clear(provider);
        const first = await manager.executeTurn(request, undefined, undefined, undefined, onAdmission);
        assert.equal(admissions, 1);
        assert.equal(first.conversationId, "verified-chat");
        const next = await manager.promptSession(request.sessionId, "follow-up");
        assert.equal(next.conversationId, first.conversationId);
        assert.deepEqual(calls, [
            { conversationId: null, repository: request.repository },
            { conversationId: "verified-chat", repository: request.repository }
        ]);
        await assert.rejects(manager.executeTurn({ ...request, repository: "another/repo" }), /repository cannot change/u);
        await assert.rejects(manager.executeTurn({ ...request, cwd: path.dirname(REPO_ROOT) }), /workspace or parent identity cannot change/u);
        await assert.rejects(manager.promptSession(request.sessionId, "mismatched reply"), /does not match the pinned conversation/u);
        await assert.rejects(manager.promptSession(request.sessionId, "do not replay"), /outcome is uncertain/u);
        assert.equal(calls.length, 3);
    } finally {
        await manager.closeAllSessions();
        COOLDOWNS.clear(provider);
    }

    const { promise: runnerStarted, resolve: markRunnerStarted } = Promise.withResolvers<void>();
    const cancellingManager = new XacpxSessionManager({
        policy,
        opencliRunner: (_task, signal) =>
            new Promise((_resolve, reject) => {
                signal?.addEventListener("abort", () => reject(new Error("OpenCLI turn cancelled")), { once: true });
                markRunnerStarted();
            })
    });
    try {
        const turn = cancellingManager.executeTurn(request);
        const rejection = assert.rejects(turn, /cancelled/u);
        await runnerStarted;
        assert.equal(await cancellingManager.cancelSession(request.sessionId), true);
        await rejection;
        assert.equal(COOLDOWNS.isCooling(provider, Date.now(), model), false);
        await assert.rejects(cancellingManager.promptSession(request.sessionId, "do not replay"), /outcome is uncertain/u);
    } finally {
        await cancellingManager.closeAllSessions();
        COOLDOWNS.clear(provider);
    }
});

test("Codex ACP reports full error envelopes as failed turns, not quoted diagnostic examples", () => {
    const error = JSON.stringify({
        type: "error",
        status: 400,
        error: {
            type: "invalid_request_error",
            message: "The requested model is not supported.",
            code: "model_not_found",
            subreason: "model_not_in_accessible_catalog"
        }
    });
    const warning =
        "Warning: Model metadata for `gpt-6.2-sol` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.";
    for (const output of [error, warning + "\n\n" + error + "\n\n"]) {
        assert.throws(
            () => verifyAcpTurnCompletion("codex", "end_turn", output),
            (failure: unknown) => failure instanceof AcpTurnFailure && failure.failureClass === "invalid_model" && failure.message === output.trim()
        );
    }
    for (const output of ["Example error: " + error, "```json\n" + error + "\n```", "PONG", warning]) {
        assert.doesNotThrow(() => verifyAcpTurnCompletion("codex", "end_turn", output));
    }
    assert.throws(
        () => verifyAcpTurnCompletion("claude", "end_turn", "Authentication required"),
        (failure: unknown) => failure instanceof AcpTurnFailure && failure.failureClass === "sign_in_required"
    );
    assert.doesNotThrow(() => verifyAcpTurnCompletion("claude", "end_turn", "Authentication required for the example."));
});

test("ACP cancellation preserves the actual response received before settlement without accepting completion", () => {
    const controller = new AbortController();
    controller.abort();
    assert.throws(
        () => verifyAcpTurnCompletion("codex", "end_turn", "partial provider report", controller.signal),
        (failure: unknown) => failure instanceof AcpTurnFailure && failure.partialOutput === "partial provider report"
    );
});

test("Codex ACP disables native multi-agent tools and keeps XACPX available", () => {
    const spec = buildAcpProviderLaunchSpec({
        provider: "codex",
        role: "orchestrator",
        model: "gpt-6-luna",
        reasoningEffort: "high",
        cwd: REPO_ROOT,
        systemPrompt: "orchestrator",
        sessionId: "codex-allocation",
        env: {
            ...process.env,
            CODEX_CONFIG: '{"model":"unrelated-model","api_key":"do-not-forward"}'
        }
    });
    assert.deepEqual(JSON.parse(spec.env.CODEX_CONFIG!), {
        model: "gpt-6-luna",
        model_reasoning_effort: "high",
        mcp_optional_startup_grace_ms: 0,
        mcp_servers: Object.fromEntries(
            configuredRoleExposure("mcp")
                .filter(({ name }) => !roleContract("orchestrator").mcp.includes(name))
                .map(({ name }) => [
                    name,
                    {
                        enabled: false,
                        command: process.execPath,
                        args: [realpathSync(new URL("../src/mcp/gateway-client.ts", import.meta.url)), name]
                    }
                ])
        ),
        agents: { enabled: false },
        features: { multi_agent_v2: false }
    });
    assert.equal(spec.env.DISABLE_MCP_CONFIG_FILTERING, "true");
    assert.ok(spec.mcpServers.includes("xacpx"));
    assert.equal(spec.env.AUTODEV_MODEL, spec.model);
});

test("Codex native config merging replaces a disabled registration with the managed ACP session registration", () => {
    const temporaryPrefix = path.join(tmpdir(), "autodev-codex-mcp-merge-");
    const home = realpathSync(mkdtempSync(temporaryPrefix));
    try {
        const codexHome = path.join(home, ".codex");
        const workspace = path.join(home, "workspace");
        mkdirSync(workspace);
        ensureLocalAdmission(codexHome);
        writeFileSync(
            path.join(codexHome, "config.toml"),
            [
                "[mcp_servers.context7]",
                'command = "global-context7"',
                "enabled = false",
                "[mcp_servers.commands]",
                'command = "global-commands"',
                "enabled = true"
            ].join("\n")
        );
        const spec = buildAcpProviderLaunchSpec({
            provider: "codex",
            role: "docs-researcher",
            model: "gpt-6-luna",
            cwd: workspace,
            systemPrompt: "Research",
            sessionId: "codex-merge-fixture",
            env: { ...process.env, HOME: home, CODEX_HOME: codexHome }
        });
        assert.ok(spec.env.CODEX_PATH);
        // Match the pinned adapter's stdio normalization, excluding the grant
        // (listing the config must never launch a server or need credentials).
        const server = spec.acpMcpServers.find((entry) => entry.name === "context7");
        assert.ok(server && "command" in server);
        const config = JSON.parse(spec.env.CODEX_CONFIG!) as { mcp_servers: Record<string, { command: string; args: string[]; enabled?: boolean }> };
        const servers = { ...config.mcp_servers, context7: { command: server.command, args: server.args, enabled: true } };
        const table = Object.entries(servers)
            .map(
                ([name, entry]) =>
                    `${JSON.stringify(name)} = { command = ${JSON.stringify(entry.command)}, args = ${JSON.stringify(entry.args)}${entry.enabled === undefined ? "" : `, enabled = ${entry.enabled}`} }`
            )
            .join(", ");
        const result = spawnSync(spec.env.CODEX_PATH, ["-c", `mcp_servers={ ${table} }`, "mcp", "list", "--json"], {
            cwd: workspace,
            env: { ...spec.env, CODEX_HOME: codexHome },
            encoding: "utf8",
            timeout: 20_000
        });
        assert.equal(result.status, 0, result.stderr);
        const entries = JSON.parse(result.stdout) as Array<{ name: string; enabled: boolean }>;
        assert.equal(entries.find((entry) => entry.name === "context7")?.enabled, true);
        assert.equal(entries.find((entry) => entry.name === "commands")?.enabled, false);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("managed Codex ACP rejects incomplete MCP inventory before the first prompt and settles the executor", async () => {
    const request = {
        sessionId: "codex-required-mcp",
        role: "docs-researcher",
        cwd: REPO_ROOT,
        systemPrompt: "Research",
        promptOrTask: "Read documentation"
    };
    const launch = buildAcpProviderLaunchSpec({ ...request, provider: "codex", model: "gpt-6-luna" });
    let prompts = 0;
    let closes = 0;
    await assert.rejects(
        connectLiveAcpSession(request, launch, () => ({
            target: new AgentApp({ name: "required-mcp-fixture" })
                .onRequest(AGENT_METHODS.initialize, async () => ({ protocolVersion: PROTOCOL_VERSION }))
                .onRequest(AGENT_METHODS.session_new, async ({ params }) => {
                    assert.deepEqual(
                        params.mcpServers.map((server) => server.name),
                        roleContract("docs-researcher").mcp
                    );
                    throw RequestError.internalError({
                        autodevFailureClass: "tool_channel_unavailable",
                        details: "private upstream diagnostics must not be published"
                    });
                })
                .onRequest(AGENT_METHODS.session_prompt, async () => {
                    prompts++;
                    return { stopReason: "end_turn" };
                }),
            close: async () => {
                closes++;
            }
        })),
        (error: unknown) =>
            error instanceof AcpStartupRejected && error.failureClass === "tool_channel_unavailable" && !error.message.includes("private upstream")
    );
    assert.equal(prompts, 0);
    assert.equal(closes, 1);
});

test("Codex ACP confirms routed model before prompting and retires a provider-failed worker", async () => {
    const provider = "codex";
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const candidate of policy.providerIds()) {
        policy.setProviderAssignment(candidate, "subagent", {
            priority: candidate === provider ? 1 : "disabled",
            model: null
        });
    }
    COOLDOWNS.clear(provider);
    const selected = policy.roleCandidates("explorer")[0]!;
    assert.equal(selected.provider, provider);
    const events: XacpxTurnEvent[] = [];
    let currentModel = "different-default";
    const currentEffort = selected.reasoningEffort ?? "medium";
    let prompts = 0;
    let closed = 0;
    const selections: string[] = [];
    const configOptions = () => [
        {
            id: "model",
            name: "Model",
            type: "select" as const,
            currentValue: currentModel,
            options: [
                { value: "different-default", name: "Default" },
                { value: selected.model, name: "Selected" }
            ]
        },
        {
            id: "reasoning_effort",
            name: "Effort",
            type: "select" as const,
            currentValue: currentEffort,
            options: [{ value: currentEffort, name: currentEffort }]
        }
    ];
    const manager = new XacpxSessionManager({
        policy,
        eventSink: {
            emit: (event) => {
                events.push(event);
            }
        },
        acpTransportFactory: (launch) => ({
            target: new AgentApp({ name: "codex-allocation-fixture" })
                .onRequest(AGENT_METHODS.initialize, async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentCapabilities: { loadSession: false }
                }))
                .onRequest(AGENT_METHODS.session_new, async () => ({
                    sessionId: "codex-fixture",
                    configOptions: configOptions()
                }))
                .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => {
                    selections.push(params.configId);
                    assert.equal(params.configId, "model");
                    assert.equal(params.value, launch.model);
                    currentModel = String(params.value);
                    return { configOptions: configOptions() };
                })
                .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                    assert.equal(currentModel, launch.model);
                    prompts++;
                    await client.notify("session/update", {
                        sessionId: params.sessionId,
                        update: {
                            sessionUpdate: "agent_message_chunk",
                            content: {
                                type: "text",
                                text: JSON.stringify({
                                    type: "error",
                                    status: 400,
                                    error: {
                                        code: "model_not_found",
                                        message: "Model unavailable."
                                    }
                                })
                            }
                        }
                    });
                    return { stopReason: "end_turn" };
                })
                .onRequest(AGENT_METHODS.session_close, async () => {
                    closed++;
                    return {};
                })
        })
    });
    const request = {
        sessionId: "codex-invalid-model-fixture",
        role: "explorer",
        cwd: REPO_ROOT,
        systemPrompt: "Read only",
        promptOrTask: "PONG"
    };
    try {
        await assert.rejects(
            manager.executeTurn(request),
            (error: unknown) => error instanceof AcpTurnFailure && error.failureClass === "invalid_model"
        );
        assert.deepEqual(selections, ["model"]);
        assert.equal(prompts, 1);
        assert.equal(closed, 1);
        assert.equal(manager.canReuseIdleSession(request.sessionId), false);
        assert.equal(manager.getPinnedSession(request.sessionId), null);
        assert.equal(COOLDOWNS.get(provider, Date.now(), selected.model)?.failureClass, "invalid_model");
        assert.equal(COOLDOWNS.isCooling(provider, Date.now(), "unrelated-model"), false);
        assert.deepEqual(
            events.map((event) => event.type),
            ["turn_started", "turn_first_output", "turn_failed"]
        );
    } finally {
        await manager.closeAllSessions();
        COOLDOWNS.clear(provider);
    }
});

test("delegated ACP quota banners are failed tasks with a provider cooldown, not successful work", { timeout: 15_000 }, async () => {
    const provider = "antigravity-gemini";
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const candidate of policy.providerIds()) {
        policy.setProviderAssignment(candidate, "subagent", {
            priority: candidate === provider ? 1 : "disabled",
            model: null
        });
    }
    COOLDOWNS.clear(provider);
    const banner = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 46m11s.";
    const events: XacpxTurnEvent[] = [];
    let prompts = 0;
    const manager = new XacpxSessionManager({
        policy,
        eventSink: {
            emit: (event) => {
                events.push(event);
            }
        },
        acpTransportFactory: () => ({
            target: new AgentApp({ name: "quota-banner-fixture" })
                .onRequest(AGENT_METHODS.initialize, async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentCapabilities: { loadSession: false }
                }))
                .onRequest(AGENT_METHODS.session_new, async () => ({
                    sessionId: "acp-quota-fixture"
                }))
                .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                    prompts++;
                    const prompt = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("");
                    const isQuota = prompt.includes("RETURN_QUOTA_BANNER");
                    await client.notify("session/update", {
                        sessionId: params.sessionId,
                        update: {
                            sessionUpdate: "agent_message_chunk",
                            content: {
                                type: "text",
                                text: isQuota ? "\n" + banner + "\n" : "Example error: " + banner
                            }
                        }
                    });
                    return {
                        stopReason: prompt.includes("RETURN_MAX_TOKENS") ? "max_tokens" : "end_turn"
                    };
                })
                .onRequest(AGENT_METHODS.session_close, async () => ({}))
        })
    });
    const directory = realpathSync(createShortTemporaryDirectory("adaq-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(directory, "ipc.sock");
    const handle = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: REPO_ROOT,
        repositoryRoot: REPO_ROOT
    });
    const rpc = async (method: string, parameters: Record<string, unknown>): Promise<unknown> => {
        const socket = createConnection(socketPath);
        try {
            await once(socket, "connect");
            const response = new Promise<unknown>((resolve, reject) => {
                let buffer = "";
                socket.setEncoding("utf8");
                socket.on("data", (chunk: string) => {
                    buffer += chunk;
                    const newline = buffer.indexOf("\n");
                    if (newline === -1) return;
                    try {
                        const reply = JSON.parse(buffer.slice(0, newline)) as {
                            ok: boolean;
                            result?: unknown;
                            error?: { message: string };
                        };
                        if (reply.ok) {
                            resolve(reply.result);
                        } else {
                            reject(new Error(reply.error?.message ?? "RPC failed"));
                        }
                    } catch (error) {
                        reject(error);
                    }
                });
                socket.once("error", reject);
                socket.once("end", () => reject(new Error("RPC ended before response")));
                socket.setTimeout(5000, () => reject(new Error("RPC timed out")));
            });
            socket.write(JSON.stringify({ id: method, method, params: parameters }) + "\n");
            return await response;
        } finally {
            socket.destroy();
        }
    };
    const coordinatorSession = "quota-fixture";
    const delegate = async (task: string) => {
        const created = (await rpc("delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "explorer",
            cwd: REPO_ROOT,
            task,
            executionContext: issueTestDelegationContext(coordinatorSession, REPO_ROOT)
        })) as { taskId: string };
        return (await rpc("task.watch", {
            coordinatorSession,
            taskId: created.taskId,
            mode: "until_attention_or_terminal",
            timeoutMs: 4000
        })) as {
            status: string;
            task: XacpxTaskRecord;
        };
    };
    try {
        await rpc("coordinator.register_external", {
            coordinatorSession,
            workspace: REPO_ROOT
        });
        const quoted = await delegate("QUOTE_WARNING_AS_EXAMPLE");
        assert.equal(quoted.status, "terminal");
        assert.equal(quoted.task.status, "completed");
        assert.equal(quoted.task.resultText, "Example error: " + banner);
        assert.equal(COOLDOWNS.isCooling(provider), false);
        const incomplete = await delegate("RETURN_MAX_TOKENS");
        assert.equal(incomplete.status, "terminal");
        assert.equal(incomplete.task.status, "failed");
        assert.equal(
            incomplete.task.resultText,
            "Example error: " + banner + "\n\n[Incomplete: ACP turn ended without completion (stopReason: max_tokens).]"
        );
        assert.equal(COOLDOWNS.isCooling(provider), false);
        const before = Date.now();
        const quota = await delegate("RETURN_QUOTA_BANNER");
        assert.equal(quota.status, "terminal");
        assert.equal(quota.task.status, "failed");
        assert.equal(quota.task.allocationUnavailable, undefined);
        assert.equal(quota.task.resultText, banner);
        const cooldown = COOLDOWNS.get(provider);
        assert.equal(cooldown?.kind, "hard");
        assert.equal(cooldown?.failureClass, "quota_exhausted");
        assert.ok(cooldown?.resetsAt);
        const reset = Date.parse(cooldown.resetsAt);
        assert.ok(reset >= before + 2_771_000);
        assert.ok(reset <= Date.now() + 2_771_000);
        const next = await delegate("MUST_NOT_DISPATCH_COOLING_PROVIDER");
        assert.equal(next.task.status, "failed");
        assert.equal(next.task.allocationUnavailable, true);
        assert.equal(next.task.allocationLimited, true);
        assert.match(next.task.resultText, /cooling down/u);
        await withXacpxLaunchEnvironment(REPO_ROOT, { AUTODEV_XACPX_COORDINATOR_SESSION: coordinatorSession }, ["explorer"], async (environment) => {
            const launch = resolveMcpCommand("xacpx", environment);
            const frontend = new Client({ name: "autodev-allocation-evidence", version: "1" });
            try {
                await frontend.connect(
                    new StdioClientTransport({
                        command: launch.binary,
                        args: launch.args,
                        env: {
                            XACPX_ORCHESTRATION_SOCKET: socketPath,
                            XACPX_CONFIG: environment.XACPX_CONFIG!,
                            XACPX_STATE: environment.XACPX_STATE!
                        },
                        stderr: "inherit",
                        cwd: REPO_ROOT
                    })
                );
                const list = await frontend.callTool({ name: "task_list", arguments: {} });
                assert.notEqual(list.isError, true);
                const { tasks } = list.structuredContent as { tasks: XacpxTaskRecord[] };
                assert.partialDeepStrictEqual(
                    tasks.find((task) => task.taskId === next.task.taskId),
                    { status: "failed", allocationUnavailable: true, allocationLimited: true }
                );
            } finally {
                await frontend.close();
            }
        });
        assert.equal(prompts, 3);
        assert.deepEqual(
            events.map((event) => event.type),
            ["turn_completed", "turn_failed", "turn_failed"].flatMap((end) => ["turn_started", "turn_first_output", end])
        );
    } finally {
        await handle.close();
        await manager.closeAllSessions();
        COOLDOWNS.clear(provider);
        rmSync(directory, { recursive: true, force: true });
    }
});

test("XacpxSessionManager executes live ACP turns, enforces read-only permissions, and serves /v1/acp/sessions", async () => {
    const permissionOutcomes: string[] = [];
    let createdSessions = 0;
    let cancelledSessions = 0;
    let closedSessions = 0;

    const createMockAcpAgent = (launch: AcpProviderLaunchSpec) => {
        const config = acpAdapterSessionConfig(launch);
        return new AgentApp({ name: "mock-acp-agent" })
            .onRequest(AGENT_METHODS.initialize, async () => ({
                protocolVersion: PROTOCOL_VERSION,
                agentCapabilities: { loadSession: false }
            }))
            .onRequest(AGENT_METHODS.session_new, async () => {
                createdSessions += 1;
                return { sessionId: `acp-live-${createdSessions}`, configOptions: config.options() };
            })
            .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
            .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                const promptText = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("");
                const permission = await client.request(CLIENT_METHODS.session_request_permission, {
                    sessionId: params.sessionId,
                    toolCall: {
                        toolCallId: "tc-1",
                        name: promptText.includes("attempt-write") ? "mcp__filesystem__write_file" : "mcp__filesystem__read_text_file",
                        rawInput: { path: "/tmp/example.ts" }
                    },
                    options: [
                        {
                            optionId: "allow",
                            name: "Allow once",
                            kind: "allow_once"
                        },
                        {
                            optionId: "reject",
                            name: "Reject once",
                            kind: "reject_once"
                        }
                    ]
                });
                permissionOutcomes.push(permission.outcome.outcome === "selected" ? permission.outcome.optionId : permission.outcome.outcome);
                await client.notify("session/update", {
                    sessionId: params.sessionId,
                    update: {
                        sessionUpdate: "agent_message_chunk",
                        content: {
                            type: "text",
                            text: `echo:${promptText}`
                        }
                    }
                });
                return { stopReason: "end_turn" };
            })
            .onNotification(AGENT_METHODS.session_cancel, () => {
                cancelledSessions += 1;
            })
            .onRequest(AGENT_METHODS.session_close, async () => {
                closedSessions += 1;
                return {};
            });
    };

    const events: XacpxTurnEvent[] = [];
    const transportProviders: string[] = [];
    let launchedPromptMode: string | undefined;
    const opencliCalls: string[] = [];
    const acpFirstPolicy = seedTestDiscoveredModels(
        new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, { environment: {} })
    );
    for (const provider of acpFirstPolicy.providerIds()) {
        acpFirstPolicy.setProviderEnabled(provider, provider === "claude");
    }
    acpFirstPolicy.setProviderAssignment("claude", "subagent", { priority: 1, model: "claude-opus-5-5" });
    COOLDOWNS.clear("claude");
    const admitted: string[] = [];
    const bindings: Array<{ id: string; existingId?: string }> = [];
    const released: string[] = [];
    const registered: string[] = [];
    acpFirstPolicy.setManagedTurnAdmission({
        hasEligibleRoleCapacity: async () => true,
        inspectRoleEligibility: async (role) => ({
            observedAt: new Date().toISOString(),
            ...acpFirstPolicy.allocationRoleVerdict(role),
            roleEnabled: true,
            capacityAvailable: true
        }),
        agentOccupancy: () => null,
        reportLifecycle: () => {},
        acquire: async (reservation) => {
            admitted.push(reservation.id);
            return null;
        },
        bindExecutor: async (id, existingId) => {
            bindings.push({ id, ...(existingId && { existingId }) });
            return {
                id: existingId ?? id,
                receiptPath: "/fixture/receipt",
                registerSupervisor: async () => {
                    registered.push(id);
                }
            };
        },
        release: async (id, isSettled) => {
            assert.equal(isSettled, true);
            released.push(id);
        }
    });
    const manager = new XacpxSessionManager({
        policy: acpFirstPolicy,
        eventSink: {
            emit: (event) => {
                events.push(event);
            }
        },
        acpTransportFactory: async (launch, _receipt, _diagnostics, binding) => {
            transportProviders.push(launch.routingProvider);
            assert.ok(binding);
            await binding.registerSupervisor(process.pid);
            launchedPromptMode = launch.isolation.systemPromptInjection;
            return { target: createMockAcpAgent(launch) };
        },
        opencliRunner: async (task) => {
            opencliCalls.push(`${task.provider}:${task.prompt}`);
            return {
                outputText: "github pr #42 opened",
                exitCode: 0,
                conversationId: "github-chat-42",
                phases: null
            };
        }
    });

    // Read-only explorer denies mutating tools and allows read-only tools across
    // two turns sharing one pinned ACP session.
    const firstTurn = await manager.executeTurn({
        sessionId: "sess-ro-1",
        role: "explorer",
        cwd: REPO_ROOT,
        systemPrompt: "Explorer prompt",
        promptOrTask: "attempt-write"
    });
    assert.equal(firstTurn.kind, "acp");
    assert.equal(
        firstTurn.outputText,
        launchedPromptMode === "initial_turn"
            ? "echo:<system_instructions>\nExplorer prompt\n</system_instructions>\n\nattempt-write"
            : "echo:attempt-write"
    );
    assert.equal(firstTurn.stopReason, "end_turn");
    assert.deepEqual(transportProviders, ["claude"]);

    const followUpTurn = await manager.promptSession("sess-ro-1", "read-file-next");
    assert.equal(followUpTurn.acpSessionId, firstTurn.acpSessionId);
    assert.equal(followUpTurn.outputText, "echo:read-file-next");
    assert.deepEqual(transportProviders, ["claude"]);
    assert.deepEqual(permissionOutcomes, ["reject", "allow"]);
    assert.equal(admitted.length, 2);
    assert.notEqual(admitted[0], admitted[1]);
    assert.deepEqual(bindings, [{ id: admitted[0] }, { id: admitted[1], existingId: admitted[0] }]);
    assert.deepEqual(registered, [admitted[0]]);
    assert.deepEqual(released, admitted);

    // Direct github-worker web execution bypasses ACP and /v1/responses.
    acpFirstPolicy.setProviderAssignment("claude", "subagent", { priority: 2, model: "claude-opus-5-5" });
    acpFirstPolicy.setProviderEnabled("opencli-chatgpt", true);
    acpFirstPolicy.setProviderAssignment("opencli-chatgpt", "subagent", { priority: 1, model: "opencli-chatgpt-balanced" });
    COOLDOWNS.clear("opencli-chatgpt");
    const ghResult = await manager.executeTurn({
        sessionId: "sess-gh-1",
        role: GITHUB_WORKER_ROLE,
        cwd: REPO_ROOT,
        systemPrompt: "",
        promptOrTask: "Inspect PR checks",
        repository: "SimulatorLife/AutoDev"
    });
    assert.equal(ghResult.kind, "opencli");
    assert.equal(ghResult.outputText, "github pr #42 opened");
    assert.equal(ghResult.conversationId, "github-chat-42");
    assert.equal(opencliCalls.length, 1);
    assert.equal(admitted.length, 3);
    assert.equal(bindings.length, 2, "browser turns do not bind ACP supervisors");
    assert.deepEqual(released, admitted);

    // Every turn, on either transport, starts and then completes exactly once,
    // labelled with the session's pinned provider and the turn's own id.
    const lifecycle = events.filter((event) => event.type !== "turn_first_output");
    assert.deepEqual(
        lifecycle.map(({ type, sessionId, transport }) => ({
            type,
            sessionId,
            transport
        })),
        [
            { type: "turn_started", sessionId: "sess-ro-1", transport: "acp" },
            { type: "turn_completed", sessionId: "sess-ro-1", transport: "acp" },
            { type: "turn_started", sessionId: "sess-ro-1", transport: "acp" },
            { type: "turn_completed", sessionId: "sess-ro-1", transport: "acp" },
            { type: "turn_started", sessionId: "sess-gh-1", transport: "opencli" },
            { type: "turn_completed", sessionId: "sess-gh-1", transport: "opencli" }
        ]
    );
    for (let index = 0; index < lifecycle.length; index += 2) {
        assert.equal(lifecycle[index]!.turnId, lifecycle[index + 1]!.turnId);
    }
    assert.notEqual(lifecycle[0]!.turnId, lifecycle[2]!.turnId);
    assert.equal(lifecycle[0]!.role, "explorer");
    assert.match(lifecycle[4]!.provider, /^opencli-/u);
    assert.equal(lifecycle[5]!.provider, lifecycle[4]!.provider);

    // HTTP /v1/acp/sessions endpoint round-trip.
    const server = createServer((request, response) => {
        const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        void (async () => {
            const handled = await didHandleAcpRoute(request, response, pathname, manager);
            if (!handled) {
                response.writeHead(404).end();
            }
        })();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
        const port = (server.address() as AddressInfo).port;
        const listResponse = await fetch(`http://127.0.0.1:${port}/v1/acp/sessions`);
        assert.equal(listResponse.status, 200);
        const listBody = (await listResponse.json()) as {
            sessions: { sessionId: string }[];
        };
        assert.equal(listBody.sessions.length, 2);

        const cancelResponse = await fetch(`http://127.0.0.1:${port}/v1/acp/sessions/sess-ro-1/cancel`, { method: "POST" });
        assert.equal(cancelResponse.status, 200);
        assert.equal(cancelledSessions, 1);

        const deleteResponse = await fetch(`http://127.0.0.1:${port}/v1/acp/sessions/sess-ro-1`, { method: "DELETE" });
        assert.equal(deleteResponse.status, 200);
        assert.equal(closedSessions, 1);
        assert.equal(manager.hasLiveAcpSession("sess-ro-1"), false);
    } finally {
        await manager.closeAllSessions();
        server.close();
    }

    // Minimax routes cleanly through mcode ACP and binary discovery, and receives
    // MINIMAX_API_KEY only for mcode while CONTEXT7_API_KEY is injected only for
    // roles that enable context7.
    const mcodeLaunch = buildAcpProviderLaunchSpec({
        provider: "mcode",
        role: "worker",
        model: "MiniMax-M3",
        cwd: REPO_ROOT,
        systemPrompt: "Worker",
        sessionId: "sess-mcode-1",
        env: {
            CODEX_HOME: process.env.CODEX_HOME!,
            // The launch spec takes the home a provider profile lives under from
            // the environment it is handed, so the environment it is handed has
            // to say which home that is.
            AUTODEV_HOME: process.env.AUTODEV_HOME!,
            MAVIS_REGION: "cn",
            MINIMAX_API_KEY: "minimax-secret",
            CONTEXT7_API_KEY: "context7-secret"
        }
    });
    assert.equal(mcodeLaunch.command, "mcode");
    assert.deepEqual(mcodeLaunch.args, ["acp", "--system-prompt", "Worker"]);
    assert.equal(mcodeLaunch.env.MINIMAX_API_KEY, "minimax-secret");
    assert.equal(mcodeLaunch.env.CONTEXT7_API_KEY, undefined);
    // MiniMax Code reads its profile from MINIMAX_DATA_DIR and never from
    // MCODE_HOME, so the AutoDev-managed profile is handed over that way.
    assert.equal(mcodeLaunch.env.MINIMAX_DATA_DIR, path.join(autodevHome(), "providers", "mcode"));
    assert.equal(mcodeLaunch.env.MCODE_HOME, undefined);
    assert.equal(mcodeLaunch.env.MAVIS_REGION, "en");

    const claudeWorker = buildAcpProviderLaunchSpec({
        provider: "claude",
        role: "worker",
        model: "sonnet",
        cwd: REPO_ROOT,
        systemPrompt: "Worker",
        sessionId: "sess-claude-worker",
        env: {
            CODEX_HOME: process.env.CODEX_HOME!,
            MINIMAX_API_KEY: "minimax-secret",
            CONTEXT7_API_KEY: "context7-secret"
        }
    });
    assert.equal(claudeWorker.env.MINIMAX_API_KEY, undefined);
    assert.equal(claudeWorker.env.MAVIS_REGION, undefined);
    assert.equal(claudeWorker.env.CONTEXT7_API_KEY, undefined);

    const documentationResearcher = buildAcpProviderLaunchSpec({
        provider: "claude",
        role: "docs-researcher",
        model: "sonnet",
        cwd: REPO_ROOT,
        systemPrompt: "Docs",
        sessionId: "sess-docs-1",
        env: {
            CODEX_HOME: process.env.CODEX_HOME!,
            MINIMAX_API_KEY: "minimax-secret",
            CONTEXT7_API_KEY: "context7-secret"
        }
    });
    assert.equal(documentationResearcher.env.MINIMAX_API_KEY, undefined);
    // Documentation servers are reached through the gateway, which alone holds
    // their credentials.
    assert.equal(documentationResearcher.env.CONTEXT7_API_KEY, undefined);
    assert.equal(
        findMcodeBinary({
            PATH: "",
            HOME: "/nonexistent-home",
            MCODE_BIN: "/nonexistent-home/mcode"
        }),
        null
    );
});

test("a two-turn ACP conversation negotiates one session for every provider the worker role can reach", async (t) => {
    const root = temporaryDirectory(t, "autodev-xacpx-per-provider-");
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    // The Router spreads a priority band across its providers, so the
    // provider that serves a conversation is a policy decision, not a
    // constant. Every provider the role can reach must serve one
    // conversation as one session: the second turn continues the session it
    // opened, whatever executor answered the first turn. This proves the
    // manager's session contract per provider; that a provider's executor
    // serves every model the Router discovered for it is a separate
    // catalogue question.
    const eligible = [
        ...new Set(
            seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }))
                .roleCandidates("worker")
                .map((candidate) => candidate.provider)
        )
    ].filter((provider) => provider !== "lattice" && !provider.startsWith("opencli-"));
    assert.ok(eligible.length > 0, "the worker role must reach at least one provider");
    for (const provider of eligible) {
        const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
        for (const candidate of policy.providerIds()) {
            policy.setProviderAssignment(candidate, "subagent", {
                priority: candidate === provider ? 1 : "disabled",
                model: null
            });
        }
        const conversation = await observeTwoTurnAcpConversation({ policy, cwd: workspace });
        assert.equal(conversation.sessions.length, 1, `provider ${provider} must negotiate one ACP session`);
        assert.equal(conversation.prompts.length, 2, `provider ${provider} must receive both turns`);
        assert.match(conversation.prompts[1] ?? "", /^second turn$/u);
    }
});

test("XACPX role permissions, anti-escalation, workspace confinement, and orchestration IPC enforce canonical contracts", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-xacpx-ipc-"));
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });

    // Anti-escalation and unknown role denial.
    assert.equal(validateDelegatedRole("worker"), "worker");
    assert.equal(validateDelegatedRole("explorer"), "explorer");
    assert.throws(() => validateDelegatedRole("orchestrator"), /escalation/i);
    assert.throws(() => validateDelegatedRole("nonexistent"), /Unknown/i);

    // Workspace confinement: exact root and nested subdirectories pass; siblings and ancestors fail.
    const nested = path.join(workspace, "packages", "sub");
    mkdirSync(nested, { recursive: true });
    assert.equal(validateDelegatedWorkspace(workspace, workspace), realpathSync(workspace));
    assert.equal(validateDelegatedWorkspace(nested, workspace), realpathSync(nested));
    assert.throws(() => validateDelegatedWorkspace(outside, workspace), /confinement/i);
    assert.throws(() => validateDelegatedWorkspace(root, workspace), /confinement/i);
    assert.throws(() => validateDelegatedWorkspace("/", workspace), /confinement/i);

    // Per-role MCP server + read-only permission enforcement through the client.
    const permissionOptions = [
        { optionId: "allow", name: "Allow", kind: "allow_once" as const },
        { optionId: "reject", name: "Reject", kind: "reject_once" as const }
    ];
    const requestPermission = async (role: string, name: string, toolCallId: string) => {
        let decision: unknown;
        const agent = new AgentApp({ name: "role-permission-check" }).onRequest(AGENT_METHODS.session_prompt, async ({ client }) => {
            decision = await client.request(CLIENT_METHODS.session_request_permission, {
                sessionId: "permission-check",
                toolCall: { toolCallId, name, kind: "execute", status: "pending" },
                options: permissionOptions
            });
            return { stopReason: "end_turn" };
        });
        const connection = createAcpRoleClient(role, "role-permission-check-test").connect(agent);
        try {
            await connection.agent.request(AGENT_METHODS.session_prompt, { sessionId: "permission-check", prompt: [] });
        } finally {
            connection.close();
        }
        return decision;
    };
    assert.deepEqual(await requestPermission("worker", "mcp__filesystem__write_file", "1"), {
        outcome: { outcome: "selected", optionId: "allow" }
    });
    assert.deepEqual(await requestPermission("explorer", "mcp__filesystem__write_file", "2"), {
        outcome: { outcome: "selected", optionId: "reject" }
    });
    assert.deepEqual(await requestPermission("worker", "mcp__playwright__browser_navigate", "3"), {
        outcome: { outcome: "selected", optionId: "reject" }
    });
    assert.deepEqual(await requestPermission("worker", "mcp__code-graph__delete_repository", "4"), {
        outcome: { outcome: "selected", optionId: "reject" }
    });

    // Shell-disabled roles deny host shell tools; writable worker allows shell.
    assert.deepEqual(await requestPermission("browser-tester", "bash", "5"), {
        outcome: { outcome: "selected", optionId: "reject" }
    });
    assert.deepEqual(await requestPermission(PLAYTESTS_ANALYST_ROLE, "exec_command", "6"), {
        outcome: { outcome: "selected", optionId: "reject" }
    });
    assert.deepEqual(await requestPermission("worker", "bash", "7"), {
        outcome: { outcome: "selected", optionId: "allow" }
    });

    // Provider-native file tools are denied across all roles in favor of filesystem MCP.
    for (const nativeFileTool of ["apply_patch", "view_image", "write_to_file", "replace_file_content"]) {
        assert.deepEqual(
            await requestPermission("worker", nativeFileTool, `nf-${nativeFileTool}`),
            { outcome: { outcome: "selected", optionId: "reject" } },
            `native file tool ${nativeFileTool} must be denied even for writable worker`
        );
    }

    // Unknown role fails closed.
    assert.deepEqual(await requestPermission("nonexistent", "mcp__filesystem__read_text_file", "9"), {
        outcome: { outcome: "selected", optionId: "reject" }
    });

    // Direct canonical `.rulesync/mcp.jsonc` catalogue rendering (no temp Codex TOML detour).
    const catalogue = JSON.parse(renderBridgeMcpCatalogue(path.join(REPO_ROOT, ".rulesync", "mcp.jsonc"))) as Record<string, Record<string, unknown>>;
    for (const requiredServer of [
        "filesystem",
        "lsp",
        "cocoindex-code",
        "code-graph",
        "xacpx",
        "github",
        "playwright",
        "playtest",
        "openaiDeveloperDocs",
        "context7",
        "googleDeveloperKnowledge"
    ]) {
        assert.ok(catalogue[requiredServer], `canonical MCP catalogue must include ${requiredServer}`);
    }
    assert.equal(roleContract("orchestrator").mcp.includes("codex_app"), false);
    assert.deepEqual(catalogue.googleDeveloperKnowledge?.http_headers, {
        "X-Goog-Api-Key": "${GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY}"
    });

    // ACP session/new delivers native mcpServers and injects canonical system prompt on initial turn only.
    const acpOnlyPolicy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const provider of acpOnlyPolicy.providerIds()) {
        if (provider === "lattice" || provider.startsWith("opencli-")) {
            acpOnlyPolicy.setProviderAssignment(provider, "subagent", { priority: "disabled", model: null });
        }
    }
    const conversation = await observeTwoTurnAcpConversation({ policy: acpOnlyPolicy, cwd: workspace });
    assert.equal(conversation.sessions.length, 1);
    assert.deepEqual(
        conversation.sessions[0]?.mcpServers.map((server) => (server as { name: string }).name),
        roleContract("worker").mcp
    );
    assert.equal(conversation.prompts.length, 2);
    assert.match(conversation.prompts[1] ?? "", /^second turn$/u);

    // Orchestration IPC server lifecycle check.
    const socketPath = path.join(root, "xacpx.sock");
    const manager = new XacpxSessionManager();
    const handle = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: workspace,
        repositoryRoot: REPO_ROOT
    });
    try {
        assert.equal(existsSync(socketPath), true);
    } finally {
        await handle.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("root and delegated selection share Router quota eligibility and never launch an exhausted candidate", async () => {
    const poll = new QuotaPoll({
        credentials: { claude: () => ({ accountId: null, generation: "a".repeat(64) }) }
    });
    const policy = seedTestDiscoveredModels(
        new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, {
            environment: {},
            runtime: { quotaExclusion: (candidate, now) => poll.exclusion(candidate, now) }
        })
    );
    for (const provider of policy.providerIds()) {
        for (const scope of ["orchestrator", "subagent"] as const) {
            policy.setProviderAssignment(provider, scope, {
                priority: provider === "claude" ? 1 : provider === "codex" ? 2 : "disabled",
                model: null
            });
        }
    }
    const now = Date.now();
    poll.beginRead(now)!.accept(
        {
            generatedAt: new Date(now).toISOString(),
            schemaVersion: 5,
            providers: [
                {
                    provider: "claude",
                    accountKeys: ["default"],
                    source: "oauth",
                    attempts: [{ source: "env", status: "success" }],
                    windows: [
                        {
                            id: "weekly",
                            label: "Weekly",
                            kind: "weekly",
                            resetsAt: new Date(now + 86_400_000).toISOString()
                        }
                    ],
                    state: { status: "fresh", stale: false },
                    quotaSemantics: {
                        status: "known",
                        effectiveAvailability: [
                            {
                                scope: "all_models",
                                status: "known",
                                boundedBy: ["weekly"],
                                runway: { status: "exhausted_now", limitingWindowId: "weekly" }
                            }
                        ]
                    }
                }
            ]
        },
        now
    );
    const observedQuota = policy.routingQuota("claude", now);
    assert.ok(observedQuota.models.length > 0);
    for (const { model, exclusion } of observedQuota.models) {
        const expected = poll.exclusion({ provider: "claude", model }, now);
        assert.ok(expected, "the authoritative policy dependency verifies exhaustion for this exact model");
        assert.deepEqual(exclusion, expected, "the quota view uses the same authority as allocation");
    }
    assert.ok(policy.routingQuota("codex", now).models.every(({ exclusion }) => exclusion === null));
    const afterReset = now + 86_400_001;
    assert.ok(policy.routingQuota("claude", afterReset).models.every(({ exclusion }) => exclusion === null));
    assert.equal(
        policy.allocationRoleVerdict("worker", {}, undefined, afterReset).candidates.find((candidate) => candidate.provider === "claude")?.status,
        "preferred"
    );
    const manager = new XacpxSessionManager({ policy });
    try {
        for (const role of ["orchestrator", "worker"]) {
            assert.equal(policy.selectSessionCandidate(role).provider, "codex");
            assert.equal(manager.selectCandidateForSession("quota-" + role, role).provider, "codex");
            assert.throws(
                () => manager.selectCandidateForSession("exact-quota-" + role, role, new Map(), { provider: "claude" }),
                /quota exhausted/u
            );
        }
        assert.throws(
            () =>
                policy.selectSessionCandidate("worker", {
                    pinned: {
                        sessionId: "pinned-claude",
                        provider: "claude",
                        model: "claude-opus-4-7",
                        role: "worker",
                        reasoningEffort: null
                    }
                }),
            /quota exhausted/u
        );
    } finally {
        await manager.closeAllSessions();
    }
});

test("advertised ACP auth status enables safe same-task fallback without replay", async (t) => {
    for (const scenario of [
        "unauthenticated",
        "typed-startup",
        "typed-prompt",
        "unknown",
        "cleanup-failure",
        "startup-timeout",
        "timeout-cleanup-failure"
    ] as const) {
        await t.test(scenario, async (subtest) => {
            const isTimeoutScenario = scenario === "startup-timeout" || scenario === "timeout-cleanup-failure";
            if (isTimeoutScenario) {
                const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
                subtest.mock.method(AbortSignal, "timeout", (ms: number) => {
                    if (ms !== 60_000) return originalTimeout(ms);
                    const controller = new AbortController();
                    const timer = setTimeout(() => controller.abort(new DOMException("Fixture startup deadline", "TimeoutError")), 100);
                    subtest.after(() => clearTimeout(timer));
                    return controller.signal;
                });
            }
            const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
            for (const provider of policy.providerIds()) {
                policy.setProviderAssignment(provider, "subagent", {
                    priority: provider === "claude" ? 1 : provider === "codex" ? 2 : "disabled",
                    model: null
                });
            }
            const calls: string[] = [];
            const events: XacpxTurnEvent[] = [];
            COOLDOWNS.clear("claude");
            COOLDOWNS.clear("codex");
            const manager = new XacpxSessionManager({
                policy,
                eventSink: {
                    emit: (event) => {
                        events.push(event);
                    }
                },
                acpTransportFactory: (launch) => {
                    calls.push("launch:" + launch.provider);
                    const isPrimary = launch.provider === "claude";
                    const config = acpAdapterSessionConfig(launch);
                    return {
                        target: new AgentApp({ name: "auth-preflight-fixture" })
                            .onRequest(AGENT_METHODS.initialize, async () => ({
                                protocolVersion: PROTOCOL_VERSION,
                                agentCapabilities: {
                                    loadSession: false,
                                    ...(isPrimary && { auth: { status: {}, logout: {} } })
                                }
                            }))
                            .onRequest("auth/status", { parse: (value: unknown) => value }, async () => {
                                calls.push("status:" + launch.provider);
                                return {
                                    state: scenario === "unauthenticated" || scenario === "cleanup-failure" ? "unauthenticated" : "unknown"
                                };
                            })
                            .onRequest(AGENT_METHODS.session_new, async () => {
                                calls.push("new:" + launch.provider);
                                if (isPrimary && scenario === "typed-startup")
                                    throw RequestError.authRequired({ startupFailureReason: "gateway_signin_required" }, "Sign in again.");
                                if (isPrimary && isTimeoutScenario) await new Promise<never>(() => {});
                                return { sessionId: "auth-fixture-" + launch.provider, configOptions: config.options() };
                            })
                            .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
                            .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                                calls.push("prompt:" + launch.provider);
                                if (isPrimary && scenario === "typed-prompt") throw RequestError.authRequired(undefined, "Sign in again.");
                                await client.notify("session/update", {
                                    sessionId: params.sessionId,
                                    update: {
                                        sessionUpdate: "agent_message_chunk",
                                        content: { type: "text", text: "PONG" }
                                    }
                                });
                                return { stopReason: "end_turn" };
                            })
                            .onRequest(AGENT_METHODS.session_close, async () => ({})),
                        close: async () => {
                            calls.push("close:" + launch.provider);
                            if (isPrimary && (scenario === "cleanup-failure" || scenario === "timeout-cleanup-failure"))
                                throw new Error("Unverified cleanup");
                        }
                    };
                }
            });
            const request = {
                sessionId: "auth-preflight-" + scenario,
                role: "worker",
                cwd: REPO_ROOT,
                systemPrompt: "Worker",
                promptOrTask: "PONG"
            };
            try {
                if (["typed-prompt", "cleanup-failure", "timeout-cleanup-failure"].includes(scenario)) {
                    await assert.rejects(manager.executeTurn(request), /Authentication required|Sign in again|cleanup/iu);
                    assert.ok(!calls.includes("launch:codex"), "never fall back after prompt submission or uncertain cleanup");
                    assert.equal(calls.includes("prompt:claude"), scenario === "typed-prompt");
                } else {
                    const result = await manager.executeTurn(request);
                    const expected = scenario === "unknown" ? "claude" : "codex";
                    assert.equal(result.outputText, "PONG");
                    assert.equal(result.session.provider, expected);
                    assert.deepEqual(
                        calls.filter((call) => call.startsWith("prompt:")),
                        ["prompt:" + expected]
                    );
                    assert.equal(manager.getPinnedSession(request.sessionId)?.provider, expected);
                    if (expected === "codex") {
                        assert.ok(calls.indexOf("close:claude") < calls.indexOf("launch:codex"));
                        if (isTimeoutScenario) {
                            assert.ok(
                                events.some(
                                    (event) => event.type === "turn_failed" && event.detail.includes("startup deadline elapsed at session_new")
                                )
                            );
                        } else {
                            assert.equal(COOLDOWNS.get("claude")?.failureClass, "sign_in_required");
                            assert.equal(COOLDOWNS.get("claude")?.kind, "config");
                        }
                        assert.equal(events.filter((event) => event.type === "turn_completed").length, 1);
                    }
                }
                assert.equal(calls.filter((call) => call === "status:claude").length, 1);
                if (scenario === "unauthenticated" || scenario === "cleanup-failure")
                    assert.ok(!calls.includes("new:claude"), "reject known sign-out before creating a session");
            } finally {
                await manager.closeAllSessions();
                COOLDOWNS.clear("claude");
                COOLDOWNS.clear("codex");
            }
        });
    }
});

test("a definitively rejected ACP startup falls back once without replaying a submitted task", async () => {
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const provider of policy.providerIds()) {
        policy.setProviderAssignment(provider, "subagent", {
            priority: provider === "codex" ? 1 : provider === "claude" ? 2 : "disabled",
            model: null
        });
    }
    const launches: string[] = [];
    const prompts: string[] = [];
    const closed: string[] = [];
    const events: XacpxTurnEvent[] = [];
    COOLDOWNS.clear("codex");
    COOLDOWNS.clear("claude");
    const manager = new XacpxSessionManager({
        policy,
        eventSink: {
            emit: (event) => {
                events.push(event);
            }
        },
        acpTransportFactory: (launch) => {
            launches.push(launch.provider);
            const config = acpAdapterSessionConfig(launch);
            return {
                target: new AgentApp({ name: "allocation-fallback-fixture" })
                    .onRequest(AGENT_METHODS.initialize, async () => ({
                        protocolVersion: PROTOCOL_VERSION,
                        agentCapabilities: { loadSession: false }
                    }))
                    .onRequest(AGENT_METHODS.session_new, async () => ({
                        sessionId: "allocation-" + launch.provider,
                        configOptions: launch.provider === "codex" ? [] : config.options()
                    }))
                    .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
                    .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                        prompts.push(launch.provider);
                        await client.notify("session/update", {
                            sessionId: params.sessionId,
                            update: {
                                sessionUpdate: "agent_message_chunk",
                                content: { type: "text", text: "PONG" }
                            }
                        });
                        return { stopReason: "end_turn" };
                    })
                    .onRequest(AGENT_METHODS.session_close, async () => ({})),
                close: async () => {
                    closed.push(launch.provider);
                }
            };
        }
    });
    try {
        const result = await manager.executeTurn({
            sessionId: "startup-fallback",
            role: "worker",
            cwd: REPO_ROOT,
            systemPrompt: "Worker",
            promptOrTask: "PONG"
        });
        assert.deepEqual(launches, ["codex", "claude"]);
        assert.deepEqual(prompts, ["claude"]);
        assert.ok(closed.includes("codex"));
        assert.equal(result.outputText, "PONG");
        assert.equal(result.session.provider, "claude");
        assert.equal(manager.getPinnedSession("startup-fallback")?.provider, "claude");
        assert.deepEqual(
            events.map((event) => [event.provider, event.type]),
            [
                ["codex", "turn_started"],
                ["codex", "turn_failed"],
                ["claude", "turn_started"],
                ["claude", "turn_first_output"],
                ["claude", "turn_completed"]
            ]
        );
    } finally {
        await manager.closeAllSessions();
        COOLDOWNS.clear("codex");
        COOLDOWNS.clear("claude");
    }
});

test("a prompt-time ACP RPC model rejection cannot trigger fallback after submission", async () => {
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const provider of policy.providerIds()) {
        policy.setProviderAssignment(provider, "subagent", {
            priority: provider === "codex" ? 1 : provider === "claude" ? 2 : "disabled",
            model: null
        });
    }
    COOLDOWNS.clear("codex");
    COOLDOWNS.clear("claude");
    const launches: string[] = [];
    let prompts = 0;
    const manager = new XacpxSessionManager({
        policy,
        acpTransportFactory: (launch) => {
            launches.push(launch.provider);
            return {
                target: new AgentApp({ name: "post-prompt-rejection-fixture" })
                    .onRequest(AGENT_METHODS.initialize, async () => ({ protocolVersion: PROTOCOL_VERSION }))
                    .onRequest(AGENT_METHODS.session_new, async () => ({
                        sessionId: "post-prompt-rejection",
                        configOptions: [
                            {
                                id: "model",
                                name: "Model",
                                type: "select" as const,
                                currentValue: launch.model,
                                options: [{ value: launch.model, name: launch.model }]
                            },
                            ...(launch.reasoningEffort
                                ? [
                                      {
                                          id: "reasoning_effort",
                                          name: "Effort",
                                          type: "select" as const,
                                          currentValue: launch.reasoningEffort,
                                          options: [{ value: launch.reasoningEffort, name: launch.reasoningEffort }]
                                      }
                                  ]
                                : [])
                        ]
                    }))
                    .onRequest(AGENT_METHODS.session_prompt, async () => {
                        prompts += 1;
                        throw new Error(
                            JSON.stringify({
                                type: "error",
                                status: 400,
                                error: { code: "model_not_found", message: "Model unavailable after accepted prompt." }
                            })
                        );
                    })
                    .onRequest(AGENT_METHODS.session_close, async () => ({})),
                close: async () => {}
            };
        }
    });
    try {
        await assert.rejects(
            manager.executeTurn({
                sessionId: "post-prompt-rejection",
                role: "worker",
                cwd: REPO_ROOT,
                systemPrompt: "Worker",
                promptOrTask: "Perform one logical operation"
            }),
            /model_not_found/u
        );
        assert.equal(prompts, 1);
        assert.deepEqual(launches, ["codex"]);
    } finally {
        await manager.closeAllSessions();
        COOLDOWNS.clear("codex");
        COOLDOWNS.clear("claude");
    }
});

test("MiniMax Code's credential-store refusal at session/new cools the provider down and falls back before any prompt", async () => {
    const policy = seedTestDiscoveredModels(
        new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: { MINIMAX_API_KEY: "fixture" } })
    );
    for (const provider of policy.providerIds()) {
        policy.setProviderAssignment(provider, "subagent", {
            priority: provider === "minimax" ? 1 : provider === "claude" ? 2 : "disabled",
            model: null
        });
    }
    const launches: string[] = [];
    const prompts: string[] = [];
    const closed: string[] = [];
    COOLDOWNS.clear("minimax");
    COOLDOWNS.clear("claude");
    const manager = new XacpxSessionManager({
        policy,
        acpTransportFactory: (launch) => {
            launches.push(launch.provider);
            const config = acpAdapterSessionConfig(launch);
            return {
                target: new AgentApp({ name: "mcode-credential-store-fixture" })
                    .onRequest(AGENT_METHODS.initialize, async () => ({
                        protocolVersion: PROTOCOL_VERSION,
                        agentCapabilities: { loadSession: false }
                    }))
                    .onRequest(AGENT_METHODS.session_new, async () => {
                        // MiniMax Code's own refusal when a credential-home
                        // component is a link; the SDK carries it as data.details.
                        if (launch.provider === "mcode") throw new Error("The OAuth credential file permissions are not private.");
                        return { sessionId: "credential-store-" + launch.provider, configOptions: config.options() };
                    })
                    .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
                    .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                        prompts.push(launch.provider);
                        await client.notify("session/update", {
                            sessionId: params.sessionId,
                            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PONG" } }
                        });
                        return { stopReason: "end_turn" };
                    })
                    .onRequest(AGENT_METHODS.session_close, async () => ({})),
                close: async () => {
                    closed.push(launch.provider);
                }
            };
        }
    });
    try {
        const result = await manager.executeTurn({
            sessionId: "mcode-credential-store",
            role: "worker",
            cwd: REPO_ROOT,
            systemPrompt: "Worker",
            promptOrTask: "PONG"
        });
        assert.deepEqual(launches, ["mcode", "claude"]);
        assert.deepEqual(prompts, ["claude"]);
        assert.ok(closed.includes("mcode"), "the refused executor is settled before fallback");
        assert.equal(result.session.provider, "claude");
        assert.equal(COOLDOWNS.get("minimax")?.failureClass, "authentication");
    } finally {
        await manager.closeAllSessions();
        COOLDOWNS.clear("minimax");
        COOLDOWNS.clear("claude");
    }
});

test("MiniMax Code token-plan exhaustion is a reported quota and routes new work to another enabled provider", async () => {
    const policy = seedTestDiscoveredModels(
        new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: { MINIMAX_API_KEY: "fixture" } })
    );
    for (const provider of policy.providerIds()) {
        policy.setProviderAssignment(provider, "subagent", {
            priority: provider === "minimax" ? 1 : provider === "claude" ? 2 : "disabled",
            model: null
        });
    }
    const failure = "MiniMax Code Runtime failed: Token Plan usage limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)";
    const launches: string[] = [];
    const prompts: string[] = [];
    COOLDOWNS.clear("minimax");
    COOLDOWNS.clear("claude");
    const manager = new XacpxSessionManager({
        policy,
        acpTransportFactory: (launch) => {
            launches.push(launch.provider);
            const config = acpAdapterSessionConfig(launch);
            return {
                target: new AgentApp({ name: "mcode-token-plan-fixture" })
                    .onRequest(AGENT_METHODS.initialize, async () => ({
                        protocolVersion: PROTOCOL_VERSION,
                        agentCapabilities: { loadSession: false }
                    }))
                    .onRequest(AGENT_METHODS.session_new, async () => {
                        if (launch.provider === "mcode") throw new Error(failure);
                        return { sessionId: "token-plan-" + launch.provider, configOptions: config.options() };
                    })
                    .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
                    .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                        prompts.push(launch.provider);
                        await client.notify("session/update", {
                            sessionId: params.sessionId,
                            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PONG" } }
                        });
                        return { stopReason: "end_turn" };
                    })
                    .onRequest(AGENT_METHODS.session_close, async () => ({})),
                close: async () => {}
            };
        }
    });
    try {
        const first = await manager.executeTurn({
            sessionId: "mcode-token-plan-first",
            role: "worker",
            cwd: REPO_ROOT,
            systemPrompt: "Worker",
            promptOrTask: "PONG"
        });
        assert.deepEqual(launches, ["mcode", "claude"]);
        assert.deepEqual(prompts, ["claude"]);
        assert.equal(first.session.provider, "claude");

        const cooldown = COOLDOWNS.get("minimax");
        assert.equal(cooldown?.kind, "hard");
        assert.equal(cooldown?.failureClass, "quota_exhausted");
        assert.equal(cooldown?.resetsAt, null);
        assert.ok(COOLDOWNS.persistedEntries().some((entry) => entry.provider === "minimax"));

        const second = await manager.executeTurn({
            sessionId: "mcode-token-plan-follow-up",
            role: "worker",
            cwd: REPO_ROOT,
            systemPrompt: "Worker",
            promptOrTask: "PONG"
        });
        assert.equal(second.session.provider, "claude");
        assert.deepEqual(launches, ["mcode", "claude", "claude"]);
        assert.deepEqual(prompts, ["claude", "claude"]);
    } finally {
        await manager.closeAllSessions();
        COOLDOWNS.clear("minimax");
        COOLDOWNS.clear("claude");
    }
});

test("MiniMax Code token-plan exhaustion after prompt submission cools future allocations without replaying the turn", async () => {
    const savedMinimaxState = { ...providerState("minimax") };
    const policy = seedTestDiscoveredModels(
        new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: { MINIMAX_API_KEY: "fixture" } })
    );
    for (const provider of policy.providerIds()) {
        policy.setProviderAssignment(provider, "subagent", {
            priority: provider === "minimax" ? 1 : provider === "claude" ? 2 : "disabled",
            model: null
        });
    }
    const tokenPlanError =
        "MiniMax Code Runtime failed: Token Plan usage limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)";
    const launches: string[] = [];
    const prompts: string[] = [];
    const failures: Extract<XacpxTurnEvent, { readonly type: "turn_failed" }>[] = [];
    COOLDOWNS.clear("minimax");
    COOLDOWNS.clear("claude");

    const manager = new XacpxSessionManager({
        policy,
        eventSink: {
            emit(event) {
                if (event.type === "turn_failed") failures.push(event);
                XACPX_TURN_OBSERVATION.emit(event);
            }
        },
        acpTransportFactory: (launch) => {
            const route = launch.routingProvider ?? launch.provider;
            launches.push(route);
            const sessionConfig = acpAdapterSessionConfig(launch);
            return {
                target: new AgentApp({ name: "mcode-token-plan-after-prompt-fixture" })
                    .onRequest(AGENT_METHODS.initialize, async () => ({
                        protocolVersion: PROTOCOL_VERSION,
                        agentCapabilities: { loadSession: false }
                    }))
                    .onRequest(AGENT_METHODS.session_new, async () => ({
                        sessionId: "token-plan-after-prompt-" + route,
                        configOptions: sessionConfig.options()
                    }))
                    .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => {
                        return { configOptions: sessionConfig.confirm(params) };
                    })
                    .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                        prompts.push(route);
                        // The installed adapter states the failure in the message, behind the SDK's own framing.
                        if (route === "minimax") throw RequestError.internalError(undefined, tokenPlanError);
                        await client.notify("session/update", {
                            sessionId: params.sessionId,
                            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PONG" } }
                        });
                        return { stopReason: "end_turn" };
                    })
                    .onRequest(AGENT_METHODS.session_close, async () => ({})),
                close: async () => {}
            };
        }
    });

    try {
        await assert.rejects(
            () =>
                manager.executeTurn({
                    sessionId: "mcode-token-plan-after-prompt",
                    role: "worker",
                    cwd: REPO_ROOT,
                    systemPrompt: "Worker",
                    promptOrTask: "PONG"
                }),
            /Token Plan usage limit reached.*2056/u
        );

        assert.deepEqual(launches, ["minimax"]);
        assert.deepEqual(prompts, ["minimax"]);
        assert.equal(failures.length, 1);
        assert.equal(failures[0]?.failureClass, "quota_exhausted");
        assert.equal(COOLDOWNS.get("minimax")?.kind, "hard");
        assert.equal(COOLDOWNS.get("minimax")?.failureClass, "quota_exhausted");
        assert.ok(COOLDOWNS.persistedEntries().some((entry) => entry.provider === "minimax"));

        const followUp = await manager.executeTurn({
            sessionId: "mcode-token-plan-follow-up-after-prompt",
            role: "worker",
            cwd: REPO_ROOT,
            systemPrompt: "Worker",
            promptOrTask: "PONG"
        });
        assert.equal(followUp.session.provider, "claude");
        assert.deepEqual(launches, ["minimax", "claude"]);
        assert.deepEqual(prompts, ["minimax", "claude"]);
    } finally {
        await manager.closeAllSessions();
        COOLDOWNS.clear("minimax");
        COOLDOWNS.clear("claude");
        Object.assign(providerState("minimax"), savedMinimaxState);
    }
});

test("MiniMax Code BYOK upstream failures are read in every form the adapter reports", async (t) => {
    // The details are the ones MiniMax Code 0.8.7 reported for a loopback
    // upstream: `<status> <body>` for an HTTP failure, and the client's own
    // message for a connection that failed or a stream that was cut off.
    const provider = "lattice";
    const prefix = "MiniMax Code Runtime failed: BYOK provider custom_provider:lattice upstream error:";
    for (const { detail, status, failureClass, cools } of [
        { detail: "503 The inference service could not complete the request", status: 503, failureClass: "unavailable", cools: true },
        { detail: "401 Incorrect API key provided", status: 401, failureClass: "authentication", cools: true },
        { detail: "429 Usage limit reached. Resets in 2h30m.", status: 429, failureClass: "quota_exhausted", cools: true },
        { detail: "400 messages.0.content must be a string", status: 400, failureClass: "request_error", cools: false },
        { detail: "500 Internal error\ntrace line two", status: 500, failureClass: "upstream_error", cools: true },
        {
            detail: "522 <html>\n<head><title>522: Connection timed out</title></head>\n<body>Monthly quota</body>\n</html>",
            status: 522,
            failureClass: "timeout",
            cools: true
        },
        { detail: "Connection error.", status: null, failureClass: "unavailable", cools: true },
        { detail: "terminated", status: null, failureClass: "unavailable", cools: true },
        { detail: "Stream ended without finish_reason", status: null, failureClass: "unavailable", cools: true },
        { detail: "upstream exploded", status: null, failureClass: "upstream_error", cools: true }
    ]) {
        await t.test(detail, async () => {
            const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
            for (const candidate of policy.providerIds()) {
                policy.setProviderAssignment(candidate, "subagent", { priority: candidate === provider ? 1 : "disabled", model: null });
            }
            COOLDOWNS.clear(provider);
            const { model } = policy.selectSessionCandidate("smart");
            const value = `custom_provider:lattice/${model}`;
            const failures: Extract<XacpxTurnEvent, { readonly type: "turn_failed" }>[] = [];
            const manager = new XacpxSessionManager({
                policy,
                eventSink: {
                    emit: (event) => {
                        if (event.type === "turn_failed") failures.push(event);
                    }
                },
                acpTransportFactory: () => ({
                    target: new AgentApp({ name: "mcode-lattice-upstream-body-fixture" })
                        .onRequest(AGENT_METHODS.initialize, async () => ({ protocolVersion: PROTOCOL_VERSION }))
                        .onRequest(AGENT_METHODS.session_new, async () => ({
                            sessionId: "mcode-lattice-upstream-body",
                            configOptions: [
                                {
                                    id: "model",
                                    name: "Model",
                                    category: "model",
                                    type: "select" as const,
                                    currentValue: value,
                                    options: [{ value, name: model }]
                                }
                            ]
                        }))
                        .onRequest(AGENT_METHODS.session_prompt, async ({ client }) => {
                            await client.notify("session/update", {
                                sessionId: "mcode-lattice-upstream-body",
                                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Edited one file." } }
                            });
                            throw new Error(`${prefix} ${detail}`);
                        }),
                    close: async () => {}
                })
            });
            try {
                await assert.rejects(
                    manager.executeTurn({
                        sessionId: "lattice-upstream-body",
                        role: "smart",
                        cwd: REPO_ROOT,
                        systemPrompt: "Smart",
                        promptOrTask: "PONG"
                    }),
                    // The task keeps what the agent said before the failure, and
                    // the failure is one line without the page's markup.
                    (error: unknown) => error instanceof AcpTurnFailure && error.partialOutput === "Edited one file." && !/[\n<]/u.test(error.message)
                );
                assert.equal(failures.length, 1);
                assert.equal(failures[0]?.status, status);
                assert.equal(failures[0]?.failureClass, failureClass);
                const cooldown = COOLDOWNS.get(provider, Date.now(), model);
                assert.equal(cooldown?.failureClass ?? null, cools ? failureClass : null);
                // A reset the upstream stated is kept.
                assert.equal(Boolean(cooldown?.resetsAt), detail.includes("Resets in"));
            } finally {
                await manager.closeAllSessions();
                COOLDOWNS.clear(provider);
            }
        });
    }
    // Another provider's failure, and an answer that quotes one, are not this turn's failure.
    const quoted = `${prefix} 503 The inference service could not complete the request`;
    assert.throws(() => verifyAcpTurnCompletion("mcode", "end_turn", quoted, undefined, provider), AcpTurnFailure);
    assert.doesNotThrow(() => verifyAcpTurnCompletion("mcode", "end_turn", quoted, undefined, "minimax"));
    assert.doesNotThrow(() => verifyAcpTurnCompletion("mcode", "end_turn", `The log says: ${quoted}`, undefined, provider));
    assert.doesNotThrow(() => verifyAcpTurnCompletion("mcode", "end_turn", `${quoted}\n\nThe upstream was down.`, undefined, provider));
});

test("MiniMax Code BYOK upstream failures preserve HTTP status in Router health without replaying the submitted task", async () => {
    const provider = "lattice";
    const savedState = { ...providerState(provider) };
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const candidate of policy.providerIds()) {
        policy.setProviderAssignment(candidate, "subagent", {
            priority: candidate === provider ? 1 : candidate === "claude" ? 2 : "disabled",
            model: null
        });
    }
    COOLDOWNS.clear(provider);
    const launches: string[] = [];
    let promptCount = 0;
    const failures: Extract<XacpxTurnEvent, { readonly type: "turn_failed" }>[] = [];
    const upstreamError = "MiniMax Code Runtime failed: BYOK provider custom_provider:lattice upstream error: 502 status code (no body)";
    const model = policy.selectSessionCandidate("smart").model;
    const wrong = `minimax/${model}`;
    const correct = `custom_provider:lattice/${model}`;
    let selected = wrong;
    const configOptions = () => [
        {
            id: "model",
            name: "Model",
            category: "model",
            type: "select" as const,
            currentValue: selected,
            options: [
                { value: wrong, name: model },
                { value: correct, name: model }
            ]
        }
    ];
    const manager = new XacpxSessionManager({
        policy,
        eventSink: {
            emit(event) {
                if (event.type === "turn_failed") failures.push(event);
                XACPX_TURN_OBSERVATION.emit(event);
            }
        },
        acpTransportFactory: (launch) => {
            launches.push(launch.provider);
            assert.equal(launch.routingProvider, provider);
            return {
                target: new AgentApp({ name: "mcode-lattice-upstream-error-fixture" })
                    .onRequest(AGENT_METHODS.initialize, async () => ({
                        protocolVersion: PROTOCOL_VERSION,
                        agentCapabilities: { loadSession: false }
                    }))
                    .onRequest(AGENT_METHODS.session_new, async () => ({
                        sessionId: "mcode-lattice-upstream-error",
                        configOptions: configOptions()
                    }))
                    .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => {
                        selected = String(params.value);
                        return { configOptions: configOptions() };
                    })
                    .onRequest(AGENT_METHODS.session_prompt, async () => {
                        promptCount += 1;
                        throw new Error(upstreamError);
                    })
                    .onRequest(AGENT_METHODS.session_close, async () => ({})),
                close: async () => {}
            };
        }
    });

    try {
        await assert.rejects(
            () =>
                manager.executeTurn({
                    sessionId: "lattice-upstream-error",
                    role: "smart",
                    cwd: REPO_ROOT,
                    systemPrompt: "Smart",
                    promptOrTask: "Read the fixture and report its marker."
                }),
            /502 status code/u
        );

        assert.deepEqual(launches, ["mcode"]);
        assert.equal(promptCount, 1);
        assert.equal(failures.length, 1);
        assert.equal(failures[0]?.failureClass, "unavailable");
        assert.equal(failures[0]?.status, 502);
        assert.equal(providerState(provider).lastFailure?.class, "unavailable");
        assert.equal(providerState(provider).lastFailure?.status, 502);
        assert.equal(COOLDOWNS.get(provider, Date.now(), model)?.failureClass, "unavailable");
    } finally {
        await manager.closeAllSessions();
        COOLDOWNS.clear(provider);
        Object.assign(providerState(provider), savedState);
    }
});

test("an earlier admitted managed success cannot erase a later turn's quota hold", { timeout: 15_000 }, async () => {
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    const provider = "opencli-chatgpt";
    const model = "opencli-chatgpt-balanced";
    for (const name of policy.providerIds()) {
        policy.setProviderAssignment(name, "subagent", {
            priority: name === provider ? 1 : "disabled",
            model: name === provider ? model : null
        });
    }
    policy.setProviderLimits(provider, { perSession: null, acrossSessions: 2 });
    const started = Promise.withResolvers<void>();
    const settle = Promise.withResolvers<void>();
    const launched: string[] = [];
    const manager = new XacpxSessionManager({
        policy,
        opencliRunner: async (task) => {
            launched.push(task.sessionId);
            if (task.sessionId === "quota-race-earlier") {
                started.resolve();
                await settle.promise;
                return { outputText: "PONG", exitCode: 0, conversationId: "quota-race-chat", phases: null };
            }
            throw new OpencliCommandError("429 Usage limit reached. Resets in 2h30m.", "QUOTA_EXHAUSTED", 1, {
                settled: true,
                settlementReason: "failed"
            });
        }
    });
    const request = {
        sessionId: "quota-race-earlier",
        role: GITHUB_WORKER_ROLE,
        cwd: REPO_ROOT,
        systemPrompt: "",
        promptOrTask: "PONG",
        repository: "SimulatorLife/AutoDev"
    };
    COOLDOWNS.clear(provider);
    const earlier = manager.executeTurn(request);
    try {
        await Promise.race([
            started.promise,
            (async () => {
                await earlier;
                throw new Error("Earlier turn unexpectedly completed");
            })()
        ]);
        await assert.rejects(manager.executeTurn({ ...request, sessionId: "quota-race-later" }), /Usage limit reached/u);
        assert.deepEqual(launched, ["quota-race-earlier", "quota-race-later"]);
        const newer = COOLDOWNS.get(provider, Date.now(), model);
        assert.equal(newer?.kind, "hard");
        assert.equal(newer?.failureClass, "quota_exhausted");
        settle.resolve();
        assert.equal((await earlier).outputText, "PONG", "a successful turn remains a success");
        assert.deepEqual(COOLDOWNS.get(provider, Date.now(), model), newer);
        await assert.rejects(manager.executeTurn({ ...request, sessionId: "quota-race-refused" }), /cooling down/u);
        assert.equal(launched.length, 2, "no replay or quota-exhausted launch");
    } finally {
        settle.resolve();
        try {
            await earlier;
        } catch {
            // The original assertion reports any failed admitted turn.
        }
        await manager.closeAllSessions();
        COOLDOWNS.clear(provider);
    }
});

test("managed session reservation survives cancellation until the executor settles", async () => {
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    const provider = "opencli-chatgpt";
    const model = "opencli-chatgpt-balanced";
    for (const name of policy.providerIds()) {
        policy.setProviderAssignment(name, "subagent", {
            priority: name === provider ? 1 : "disabled",
            model: name === provider ? model : null
        });
    }
    policy.setProviderLimits(provider, { perSession: null, acrossSessions: 1 });
    const started = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const settle = Promise.withResolvers<void>();
    let calls = 0;
    const manager = new XacpxSessionManager({
        policy,
        opencliRunner: async (_task, signal) => {
            calls += 1;
            if (calls > 1)
                return {
                    outputText: "PONG",
                    exitCode: 0,
                    conversationId: "replacement-chat",
                    phases: null
                };
            signal?.addEventListener("abort", () => cancelled.resolve(), {
                once: true
            });
            started.resolve();
            await settle.promise;
            throw new OpencliCommandError("OpenCLI turn cancelled", "CANCELLED", null, { settled: true, settlementReason: "cancelled" });
        }
    });
    const request = {
        sessionId: "reserved-turn",
        role: GITHUB_WORKER_ROLE,
        cwd: REPO_ROOT,
        systemPrompt: "",
        promptOrTask: "PONG",
        repository: "SimulatorLife/AutoDev"
    };
    const replacement = { ...request, sessionId: "replacement-turn" };
    COOLDOWNS.clear(provider);
    try {
        const turn = manager.executeTurn(request);
        const rejected = assert.rejects(turn, /cancelled/u);
        await started.promise;
        await assert.rejects(manager.executeTurn(request), /session_turn_in_progress/u);
        await assert.rejects(manager.executeTurn(replacement), /agent_limit_across_sessions/u);
        assert.equal(manager.getPinnedSession(replacement.sessionId), null);
        const closed = manager.closeSession(request.sessionId);
        await cancelled.promise;
        await assert.rejects(manager.executeTurn(replacement), /agent_limit_across_sessions/u);
        assert.equal(calls, 1, "cancellation alone does not release the provider slot");
        settle.resolve();
        await rejected;
        await closed;
        assert.equal(manager.getPinnedSession(request.sessionId), null);
        const result = await manager.executeTurn(replacement);
        assert.equal(result.outputText, "PONG");
        assert.equal(calls, 2);
    } finally {
        settle.resolve();
        await manager.closeAllSessions();
        COOLDOWNS.clear(provider);
    }
});

test("generalized ACP allocation confirmation selects model and effort across non-Codex adapters", { timeout: 15_000 }, async () => {
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const candidate of policy.providerIds()) {
        policy.setProviderAssignment(candidate, "subagent", {
            priority: candidate === "claude" ? 1 : "disabled",
            model: candidate === "claude" ? "claude-opus-5-5" : null,
            ...(candidate === "claude" && { reasoningEffort: "high" })
        });
    }
    COOLDOWNS.clear("claude");
    let currentModel = "default";
    let isVerified = false;
    let currentEffort = "medium";
    const applied: Array<{ configId: string; value: unknown }> = [];
    const configOptions = () => [
        {
            id: "model",
            name: "Model",
            category: "model" as const,
            type: "select" as const,
            currentValue: currentModel,
            ...(isVerified && { _meta: { autodev: { appliedModel: currentModel, source: "cli_get_settings" } } }),
            options: [
                { value: "default", name: "Default" },
                { value: "claude-opus-5-5", name: "Opus" }
            ]
        },
        {
            id: "effort",
            name: "Effort",
            category: "thought_level" as const,
            type: "select" as const,
            currentValue: currentEffort,
            options: [
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" }
            ]
        }
    ];
    const manager = new XacpxSessionManager({
        policy,
        acpTransportFactory: () => ({
            target: new AgentApp({ name: "claude-config-fixture" })
                .onRequest(AGENT_METHODS.initialize, async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentCapabilities: { loadSession: false }
                }))
                .onRequest(AGENT_METHODS.session_new, async () => ({
                    sessionId: "claude-config-1",
                    configOptions: configOptions()
                }))
                .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => {
                    applied.push({ configId: params.configId, value: params.value });
                    if (params.configId === "model") {
                        assert.deepEqual(params._meta?.autodev, { requireExactModel: true });
                        currentModel = String(params.value);
                        isVerified = true;
                    } else if (params.configId === "effort") currentEffort = String(params.value);
                    return { configOptions: configOptions() };
                })
                .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                    assert.equal(currentModel, "claude-opus-5-5");
                    assert.equal(currentEffort, "high");
                    await client.notify("session/update", {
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
    try {
        const result = await manager.executeTurn({
            sessionId: "claude-config-session",
            role: "worker",
            cwd: REPO_ROOT,
            systemPrompt: "Worker",
            promptOrTask: "PONG"
        });
        assert.equal(result.outputText, "PONG");
        assert.deepEqual(applied, [
            { configId: "model", value: "claude-opus-5-5" },
            { configId: "effort", value: "high" }
        ]);
    } finally {
        await manager.closeAllSessions();
        COOLDOWNS.clear("claude");
    }
});

test("missing ACP executor cools that provider and falls back to the next installed candidate", { timeout: 15_000 }, async () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-acp-fallback-"));
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const candidate of policy.providerIds()) {
        policy.setProviderAssignment(candidate, "subagent", {
            priority: candidate === "antigravity-gemini" ? 1 : candidate === "claude" ? 2 : "disabled",
            model: null
        });
    }
    COOLDOWNS.clear("antigravity-gemini");
    COOLDOWNS.clear("claude");
    const attempted: string[] = [];
    const manager = new XacpxSessionManager({
        policy,
        acpTransportFactory: async (launch, receipt) => {
            attempted.push(launch.provider);
            if (launch.provider === "antigravity") {
                // Trigger the real missing-executor start path (program is bare command name).
                const { startExecutor } = await import("../src/xacpx/executor-supervisor.ts");
                await startExecutor({ ...launch, program: "agy" });
            }
            assert.equal(receipt, undefined);
            const config = acpAdapterSessionConfig(launch);
            return {
                target: new AgentApp({ name: "fallback-claude-fixture" })
                    .onRequest(AGENT_METHODS.initialize, async () => ({
                        protocolVersion: PROTOCOL_VERSION,
                        agentCapabilities: { loadSession: false }
                    }))
                    .onRequest(AGENT_METHODS.session_new, async () => ({
                        sessionId: "fallback-claude-1",
                        configOptions: config.options()
                    }))
                    .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
                    .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                        await client.notify("session/update", {
                            sessionId: params.sessionId,
                            update: {
                                sessionUpdate: "agent_message_chunk",
                                content: { type: "text", text: "PONG" }
                            }
                        });
                        return { stopReason: "end_turn" };
                    })
                    .onRequest(AGENT_METHODS.session_close, async () => ({}))
            };
        }
    });
    try {
        const result = await manager.executeTurn(
            {
                sessionId: "missing-executor-fallback",
                role: "worker",
                cwd: REPO_ROOT,
                systemPrompt: "Worker",
                promptOrTask: "PONG"
            },
            { PATH: home, HOME: home, CODEX_HOME: process.env.CODEX_HOME! }
        );
        assert.deepEqual(attempted, ["antigravity", "claude"]);
        assert.equal(result.session.provider, "claude");
        assert.equal(result.outputText, "PONG");
        assert.equal(COOLDOWNS.isCooling("antigravity-gemini", Date.now()), true);
    } finally {
        await manager.closeAllSessions();
        COOLDOWNS.clear("antigravity-gemini");
        COOLDOWNS.clear("claude");
        rmSync(home, { recursive: true, force: true });
    }
});

test("ACP session cleanup failure marks coordinator cleanup uncertain without cooling down the provider", { timeout: 15_000 }, async () => {
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const candidate of policy.providerIds()) {
        policy.setProviderAssignment(candidate, "subagent", {
            priority: candidate === "codex" ? 1 : "disabled",
            model: null
        });
    }
    COOLDOWNS.clear("codex");
    const manager = new XacpxSessionManager({
        policy,
        acpTransportFactory: () => ({
            target: new AgentApp({ name: "cleanup-fail-fixture" }).onRequest(AGENT_METHODS.initialize, async () => {
                throw RequestError.authRequired();
            }),
            close: async () => {
                throw new Error("descendant did not exit");
            }
        })
    });
    try {
        await assert.rejects(
            manager.executeTurn({
                sessionId: "cleanup-uncertain-child",
                parentSessionId: "coord-cleanup-uncertain",
                role: "worker",
                cwd: REPO_ROOT,
                systemPrompt: "Worker",
                promptOrTask: "PONG"
            }),
            /ACP session cleanup failed/u
        );
        assert.equal(manager.hasUncertainCoordinatorCleanup("coord-cleanup-uncertain"), true);
        assert.equal(COOLDOWNS.isCooling("codex", Date.now()), false);
    } finally {
        await manager.closeAllSessions();
        COOLDOWNS.clear("codex");
    }
});

test("confirmAcpSessionAllocation decomposes Antigravity compound models and pins the exact Claude version", { timeout: 15_000 }, async () => {
    // 1. Antigravity compound model id (`gemini-4-hydrogen-medium`) splits into
    //    base `model="gemini-4-hydrogen"` + `thought_level="medium"`.
    const agPolicy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const candidate of agPolicy.providerIds()) {
        agPolicy.setProviderAssignment(candidate, "subagent", {
            priority: candidate === "antigravity-gemini" ? 1 : "disabled",
            model: null
        });
    }
    const agCandidateModel = agPolicy.selectSessionCandidate("explorer").model;
    assert.match(agCandidateModel, /-(low|medium|high|xhigh)$/u);
    const agDash = agCandidateModel.lastIndexOf("-");
    const expectedAgBase = agCandidateModel.slice(0, agDash);
    const expectedAgEffort = agCandidateModel.slice(agDash + 1);
    COOLDOWNS.clear("antigravity-gemini");
    let agModel = "other-default-model";
    let agThought = expectedAgEffort === "high" ? "low" : "high";
    const agConfigSets: Array<[string, string]> = [];
    const agConfigOptions = () => [
        {
            id: "model",
            name: "Model",
            category: "model",
            type: "select" as const,
            currentValue: agModel,
            options: [
                { value: "other-default-model", name: "Other Default" },
                { value: expectedAgBase, name: expectedAgBase }
            ]
        },
        {
            id: "thought_level",
            name: "Thought Level",
            category: "thought_level",
            type: "select" as const,
            currentValue: agThought,
            options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
                { value: "xhigh", name: "XHigh" }
            ]
        }
    ];
    const agManager = new XacpxSessionManager({
        policy: agPolicy,
        acpTransportFactory: () => ({
            target: new AgentApp({ name: "ag-compound-fixture" })
                .onRequest(AGENT_METHODS.initialize, async () => ({
                    protocolVersion: PROTOCOL_VERSION
                }))
                .onRequest(AGENT_METHODS.session_new, async () => ({
                    sessionId: "ag-compound-session",
                    configOptions: agConfigOptions()
                }))
                .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => {
                    agConfigSets.push([params.configId, String(params.value)]);
                    if (params.configId === "model") agModel = String(params.value);
                    else if (params.configId === "thought_level") agThought = String(params.value);
                    return { configOptions: agConfigOptions() };
                })
                .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                    await client.notify("session/update", {
                        sessionId: params.sessionId,
                        update: {
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: "PONG" }
                        }
                    });
                    return { stopReason: "end_turn" as const };
                }),
            close: async () => {}
        })
    });
    try {
        const turnResult = await agManager.executeTurn({
            sessionId: "ag-compound-child",
            role: "explorer",
            cwd: REPO_ROOT,
            systemPrompt: "Explorer",
            promptOrTask: "PONG"
        });
        assert.equal(turnResult.outputText, "PONG");
        assert.deepEqual(agConfigSets, [
            ["model", expectedAgBase],
            ["thought_level", expectedAgEffort]
        ]);
    } finally {
        await agManager.closeAllSessions();
        COOLDOWNS.clear("antigravity-gemini");
    }

    // 2. Claude exact version + OAuth token forwarding
    const claudeSpec = buildAcpProviderLaunchSpec({
        provider: "claude",
        role: "explorer",
        model: "claude-sonnet-5-5",
        cwd: REPO_ROOT,
        systemPrompt: "Explorer",
        sessionId: "sess-claude-oauth",
        env: {
            ...process.env,
            CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth-fixture-token"
        }
    });
    assert.equal(claudeSpec.env.CLAUDE_CODE_OAUTH_TOKEN, "claude-oauth-fixture-token");

    const claudePolicy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const candidate of claudePolicy.providerIds()) {
        claudePolicy.setProviderAssignment(candidate, "subagent", {
            priority: candidate === "claude" ? 1 : "disabled",
            model: null
        });
    }
    const claudeCandidateModel = claudePolicy.selectSessionCandidate("smart").model;
    const claudeFamily = /^claude-(opus|sonnet|haiku|fable)-/u.exec(claudeCandidateModel)?.[1];
    assert.ok(claudeFamily);
    // A family alias is insufficient even after an exact request. A version
    // is admitted only with the adapter's fresh native CLI proof.
    for (const scenario of [
        { name: "pinned at launch", initial: claudeCandidateModel, answer: null, sets: 1, accepted: true },
        { name: "unverified family alias", initial: `${claudeFamily}[1m]`, answer: `${claudeFamily}[1m]`, sets: 1, accepted: false },
        { name: "not pinned at launch", initial: "default", answer: claudeCandidateModel, sets: 1, accepted: true },
        { name: "substituted", initial: "default", answer: "default", sets: 1, accepted: false }
    ]) {
        COOLDOWNS.clear("claude");
        let claudeModel = scenario.initial;
        let isVerified = false;
        let promptCount = 0;
        const claudeConfigSets: Array<[string, string]> = [];
        const claudeConfigOptions = () => [
            {
                id: "model",
                name: "Model",
                category: "model",
                type: "select" as const,
                currentValue: claudeModel,
                ...(isVerified && { _meta: { autodev: { appliedModel: claudeModel, source: "cli_get_settings" } } }),
                options: Array.from(new Set(["default", "opus", "sonnet", "haiku", "fable", claudeModel]), (value) => ({ value, name: value }))
            }
        ];
        const claudeManager = new XacpxSessionManager({
            policy: claudePolicy,
            acpTransportFactory: () => ({
                target: new AgentApp({ name: "claude-version-fixture" })
                    .onRequest(AGENT_METHODS.initialize, async () => ({
                        protocolVersion: PROTOCOL_VERSION
                    }))
                    .onRequest(AGENT_METHODS.session_new, async () => ({
                        sessionId: "claude-version-session",
                        configOptions: claudeConfigOptions()
                    }))
                    .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => {
                        assert.deepEqual(params._meta?.autodev, { requireExactModel: true });
                        claudeConfigSets.push([params.configId, String(params.value)]);
                        claudeModel = scenario.answer ?? String(params.value);
                        isVerified = claudeModel === claudeCandidateModel;
                        return { configOptions: claudeConfigOptions() };
                    })
                    .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                        promptCount += 1;
                        await client.notify("session/update", {
                            sessionId: params.sessionId,
                            update: {
                                sessionUpdate: "agent_message_chunk",
                                content: { type: "text", text: "PONG" }
                            }
                        });
                        return { stopReason: "end_turn" as const };
                    }),
                close: async () => {}
            })
        });
        try {
            const turn = claudeManager.executeTurn({
                sessionId: "claude-version-child",
                role: "smart",
                cwd: REPO_ROOT,
                systemPrompt: "Smart",
                promptOrTask: "PONG"
            });
            if (scenario.accepted) assert.equal((await turn).outputText, "PONG", scenario.name);
            else await assert.rejects(turn, /model_not_confirmed/u, scenario.name);
            assert.equal(promptCount, scenario.accepted ? 1 : 0, scenario.name);
            // The exact version is requested, never the alias that names the newest one.
            assert.deepEqual(
                claudeConfigSets,
                Array.from({ length: scenario.sets }, () => ["model", claudeCandidateModel]),
                scenario.name
            );
        } finally {
            await claudeManager.closeAllSessions();
            COOLDOWNS.clear("claude");
        }
    }

    // 3. MiniMax Code advertises provider/model#variant values. Confirm
    // the exact allocated provider and model using the advertised option.
    const minimaxPolicy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const candidate of minimaxPolicy.providerIds()) {
        minimaxPolicy.setProviderAssignment(candidate, "subagent", {
            priority: candidate === "minimax" ? 1 : "disabled",
            model: null
        });
    }
    const minimaxCandidateModel = minimaxPolicy.selectSessionCandidate("smart").model;
    COOLDOWNS.clear("minimax");
    const qualified = (model: string, variant: string) => `minimax/${model}#${variant}`;
    let minimaxModel = qualified("MiniMax-M4", "thinking");
    const minimaxConfigSets: Array<[string, string]> = [];
    const minimaxConfigOptions = () => [
        {
            id: "model",
            name: "Model",
            category: "model",
            type: "select" as const,
            currentValue: minimaxModel,
            options: ["MiniMax-M4", minimaxCandidateModel, "MiniMax-M3"].flatMap((model) => [
                { value: qualified(model, "none-thinking"), name: model },
                { value: qualified(model, "thinking"), name: `${model} (thinking)` }
            ])
        }
    ];
    const minimaxHome = mkdtempSync(path.join(tmpdir(), "autodev-minimax-pin-"));
    const minimaxLedger = new AcpPinLedgerPublisher(acpPinsFile(minimaxHome));
    const minimaxManager = new XacpxSessionManager({
        policy: minimaxPolicy,
        pinLedger: minimaxLedger,
        acpTransportFactory: () => ({
            target: new AgentApp({ name: "minimax-encoded-fixture" })
                .onRequest(AGENT_METHODS.initialize, async () => ({ protocolVersion: PROTOCOL_VERSION }))
                .onRequest(AGENT_METHODS.session_new, async () => ({
                    sessionId: "minimax-encoded-session",
                    configOptions: minimaxConfigOptions()
                }))
                .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => {
                    minimaxConfigSets.push([params.configId, String(params.value)]);
                    if (params.configId === "model") minimaxModel = String(params.value);
                    return { configOptions: minimaxConfigOptions() };
                })
                .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                    await client.notify("session/update", {
                        sessionId: params.sessionId,
                        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PONG" } }
                    });
                    return { stopReason: "end_turn" as const };
                }),
            close: async () => {}
        })
    });
    try {
        const turnResult = await minimaxManager.executeTurn({
            sessionId: "minimax-encoded-child",
            role: "smart",
            cwd: REPO_ROOT,
            systemPrompt: "Smart",
            promptOrTask: "PONG"
        });
        assert.equal(turnResult.outputText, "PONG");
        assert.deepEqual(minimaxConfigSets, [["model", qualified(minimaxCandidateModel, "thinking")]]);
        const pin = minimaxLedger.snapshot().pins.find((entry) => entry.sessionId === "minimax-encoded-child");
        assert.equal(pin?.model, minimaxCandidateModel);
        assert.equal(pin?.servedModel, minimaxCandidateModel);
        const persisted = JSON.parse(readFileSync(acpPinsFile(minimaxHome), "utf8"));
        assert.equal(persisted.pins[0]?.servedModel, minimaxCandidateModel);
    } finally {
        await minimaxManager.closeAllSessions();
        rmSync(minimaxHome, { recursive: true, force: true });
        COOLDOWNS.clear("minimax");
    }
});

test("MiniMax ACP requires model and effort confirmation and reports redacted pre-prompt failures", async (t) => {
    for (const scenario of ["late-effort", "switch-thinking", "missing-model", "missing-effort", "rejected-effort"]) {
        await t.test(scenario, async () => {
            const provider = "minimax";
            const model = "MiniMax-M3.1-Flash";
            const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
            policy.setDiscoveredProviderModels(provider, [{ id: model, displayName: model, routeability: { status: "supported" } }], {
                status: "observed"
            });
            for (const candidate of policy.providerIds()) {
                policy.setProviderAssignment(candidate, "subagent", {
                    priority: candidate === provider ? 1 : "disabled",
                    model: candidate === provider ? model : null,
                    ...(candidate === provider && { reasoningEffort: "high" })
                });
            }
            COOLDOWNS.clear(provider);
            const desired = scenario === "switch-thinking" ? `minimax/${model}#thinking` : `minimax/${model}`;
            const other = scenario === "switch-thinking" ? `minimax/${model}#none-thinking` : "minimax/MiniMax-M4";
            let selected = other;
            let effort = "medium";
            let promptCount = 0;
            let isClosed = false;
            const progress: string[] = [];
            const events: XacpxTurnEvent[] = [];
            const configOptions = () => [
                {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select" as const,
                    currentValue: selected,
                    options: [
                        { value: other, name: "Other" },
                        { value: desired, name: "Allocated" }
                    ]
                },
                ...(selected === desired && scenario !== "missing-effort"
                    ? [
                          {
                              id: "thinkingEffort",
                              name: "Thinking effort",
                              category: "thought_level",
                              type: "select" as const,
                              currentValue: effort,
                              options: [
                                  { value: "medium", name: "Medium" },
                                  { value: "high", name: "High" }
                              ]
                          }
                      ]
                    : [])
            ];
            const manager = new XacpxSessionManager({
                policy,
                eventSink: {
                    emit: (event) => {
                        events.push(event);
                    }
                },
                acpTransportFactory: () => ({
                    target: new AgentApp({ name: "minimax-effort-fixture" })
                        .onRequest(AGENT_METHODS.initialize, async () => ({ protocolVersion: PROTOCOL_VERSION }))
                        .onRequest(AGENT_METHODS.session_new, async () => ({
                            sessionId: "minimax-effort-session",
                            ...(scenario !== "missing-model" && { configOptions: configOptions() })
                        }))
                        .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => {
                            if (params.configId === "model") selected = String(params.value);
                            else if (params.configId === "thinkingEffort") {
                                if (scenario === "rejected-effort") throw new Error("private-provider-token-fixture");
                                effort = String(params.value);
                            }
                            return { configOptions: configOptions() };
                        })
                        .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                            promptCount += 1;
                            assert.equal(selected, desired);
                            assert.equal(effort, "high");
                            await client.notify("session/update", {
                                sessionId: params.sessionId,
                                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PONG" } }
                            });
                            return { stopReason: "end_turn" as const };
                        }),
                    close: async () => {
                        isClosed = true;
                    }
                })
            });
            try {
                const result = manager.executeTurn(
                    {
                        sessionId: `minimax-${scenario}`,
                        role: "worker",
                        cwd: REPO_ROOT,
                        systemPrompt: "Worker",
                        promptOrTask: "PONG"
                    },
                    undefined,
                    undefined,
                    (sample) => {
                        progress.push(sample.summary);
                    }
                );
                if (scenario === "late-effort" || scenario === "switch-thinking") {
                    assert.equal((await result).outputText, "PONG");
                    assert.equal(promptCount, 1);
                } else {
                    const reason =
                        scenario === "missing-model"
                            ? "model_not_offered"
                            : scenario === "missing-effort"
                              ? "effort_not_offered"
                              : "effort_request_rejected";
                    await assert.rejects(result);
                    assert.equal(promptCount, 0);
                    assert.equal(isClosed, true);
                    assert.ok(progress.some((summary) => summary.includes(reason)));
                    const failure = events.find((event) => event.type === "turn_failed");
                    assert.equal(failure?.started, false);
                    assert.match(failure?.detail ?? "", new RegExp(reason));
                    assert.doesNotMatch(JSON.stringify({ progress, events }), /private-provider-token-fixture/u);
                    assert.equal(COOLDOWNS.get(provider, Date.now(), model)?.failureClass, "invalid_model");
                    assert.equal(COOLDOWNS.isCooling(provider, Date.now(), "unrelated-model"), false);
                }
            } finally {
                await manager.closeAllSessions();
                COOLDOWNS.clear(provider);
            }
        });
    }
});

test("a refused configuration request cools only its model, and a lost connection cools the provider", async (t) => {
    const provider = "minimax";
    const refusedModel = "MiniMax-M3";
    const otherModel = "MiniMax-M4";
    const privateDetail = "private-provider-token-fixture";
    for (const { name, answer, failureClass, isProviderCooling } of [
        { name: "invalid params", answer: { code: -32_602, message: privateDetail }, failureClass: "invalid_model", isProviderCooling: false },
        { name: "internal error", answer: { code: -32_603, message: privateDetail }, failureClass: "invalid_model", isProviderCooling: false },
        { name: "adapter-defined error", answer: { code: -32_050, message: privateDetail }, failureClass: "invalid_model", isProviderCooling: false },
        { name: "lost connection", answer: null, failureClass: "unavailable", isProviderCooling: true }
    ]) {
        await t.test(name, async () => {
            const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
            policy.setDiscoveredProviderModels(
                provider,
                [refusedModel, otherModel].map((id) => ({ id, displayName: id, routeability: { status: "supported" as const } })),
                { status: "observed" }
            );
            const assign = (alternative: "claude" | null, model: string) => {
                for (const candidate of policy.providerIds()) {
                    policy.setProviderAssignment(candidate, "subagent", {
                        priority: candidate === provider ? 1 : candidate === alternative ? 2 : "disabled",
                        model: candidate === provider ? model : null
                    });
                }
            };
            assign(null, refusedModel);
            COOLDOWNS.clear(provider);
            COOLDOWNS.clear("claude");
            const failures: Extract<XacpxTurnEvent, { readonly type: "turn_failed" }>[] = [];
            const manager = new XacpxSessionManager({
                policy,
                eventSink: {
                    emit: (event) => {
                        if (event.type === "turn_failed") failures.push(event);
                    }
                },
                acpTransportFactory: () => {
                    const outbound = new TransformStream<AnyMessage, AnyMessage>();
                    const writer = outbound.writable.getWriter();
                    const reply = (id: unknown, body: object) => writer.write({ jsonrpc: "2.0", id, ...body } as AnyMessage);
                    const inbound = new WritableStream<AnyMessage>({
                        write: async (message) => {
                            if (!("method" in message) || !("id" in message)) return;
                            if (message.method === AGENT_METHODS.initialize) {
                                void reply(message.id, { result: { protocolVersion: PROTOCOL_VERSION } });
                            } else if (message.method === AGENT_METHODS.session_new) {
                                const options = [otherModel, refusedModel].map((id) => ({ value: `minimax/${id}`, name: id }));
                                void reply(message.id, {
                                    result: {
                                        sessionId: "refused-configuration",
                                        configOptions: [
                                            {
                                                id: "model",
                                                name: "Model",
                                                category: "model",
                                                type: "select",
                                                currentValue: options[0]!.value,
                                                options
                                            }
                                        ]
                                    }
                                });
                            } else if (answer) {
                                assert.equal(message.method, AGENT_METHODS.session_set_config_option);
                                void reply(message.id, { error: answer });
                            } else {
                                void writer.close();
                            }
                        }
                    });
                    return { target: { readable: outbound.readable, writable: inbound }, close: async () => {} };
                }
            });
            try {
                await assert.rejects(
                    manager.executeTurn({
                        sessionId: "refused-configuration",
                        role: "worker",
                        cwd: REPO_ROOT,
                        systemPrompt: "Worker",
                        promptOrTask: "PONG"
                    })
                );
                assert.equal(failures.length, 1);
                assert.equal(failures[0]?.failureClass, failureClass);
                assert.match(failures[0]?.detail ?? "", /model_request_rejected/u);
                assert.doesNotMatch(JSON.stringify(failures), new RegExp(privateDetail, "u"));
                assert.equal(COOLDOWNS.isCooling(provider, Date.now(), refusedModel), true);
                assert.equal(COOLDOWNS.isCooling(provider, Date.now(), otherModel), isProviderCooling);
                // The next task on another model of the same provider is not sent elsewhere.
                assign("claude", otherModel);
                assert.equal(policy.selectSessionCandidate("worker").provider, isProviderCooling ? "claude" : provider);
            } finally {
                await manager.closeAllSessions();
                COOLDOWNS.clear(provider);
            }
        });
    }
});

test("MiniMax ACP applies an effort to a model that expresses it only through its thinking variants", async (t) => {
    const provider = "minimax";
    const catalogModel = "MiniMax-M3";
    const catalog = JSON.parse(readFileSync(path.join(REPO_ROOT, "config", "catalogs", "minimax-model-catalog.json"), "utf8")) as {
        readonly models: readonly { readonly slug: string; readonly supported_reasoning_levels: readonly { readonly effort: string }[] }[];
    };
    const offered = catalog.models.find((entry) => entry.slug === catalogModel)?.supported_reasoning_levels.map((level) => level.effort) ?? [];
    assert.ok(offered.length > 0);
    assert.ok(!offered.includes("low"));
    // The Router excludes a known incompatible effort before launch. Retain
    // the native rejection proof independently using the same variant shape
    // on a discovered model whose effort capabilities are not catalogued.
    const cases = [
        ...offered.map((effort) => ({ model: catalogModel, effort, expected: "confirmed" })),
        { model: catalogModel, effort: "low", expected: "router" },
        { model: "MiniMax-M3-uncatalogued-fixture", effort: "low", expected: "native" }
    ].flatMap((scenario) => [
        { ...scenario, startsThinking: true },
        { ...scenario, startsThinking: false }
    ]);
    for (const { model, effort, expected, startsThinking } of cases) {
        const thinking = `minimax/${model}#thinking`;
        const nonThinking = `minimax/${model}#none-thinking`;
        const initial = startsThinking ? thinking : nonThinking;
        await t.test(`${effort} from ${initial} (${expected})`, async () => {
            const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
            policy.setDiscoveredProviderModels(provider, [{ id: model, displayName: model, routeability: { status: "supported" } }], {
                status: "observed"
            });
            for (const candidate of policy.providerIds()) {
                policy.setProviderAssignment(candidate, "subagent", {
                    priority: candidate === provider ? 1 : "disabled",
                    model: candidate === provider ? model : null,
                    ...(candidate === provider && { reasoningEffort: effort })
                });
            }
            COOLDOWNS.clear(provider);
            let selected = initial;
            let launches = 0;
            const prompted: string[] = [];
            const progress: string[] = [];
            const configOptions = () => [
                {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select" as const,
                    currentValue: selected,
                    options: [
                        { value: nonThinking, name: model },
                        { value: thinking, name: `${model} (thinking)` }
                    ]
                }
            ];
            const manager = new XacpxSessionManager({
                policy,
                acpTransportFactory: () => {
                    launches += 1;
                    return {
                        target: new AgentApp({ name: "minimax-variant-effort-fixture" })
                            .onRequest(AGENT_METHODS.initialize, async () => ({ protocolVersion: PROTOCOL_VERSION }))
                            .onRequest(AGENT_METHODS.session_new, async () => ({
                                sessionId: "minimax-variant-effort-session",
                                configOptions: configOptions()
                            }))
                            .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => {
                                assert.equal(params.configId, "model");
                                selected = String(params.value);
                                return { configOptions: configOptions() };
                            })
                            .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                                prompted.push(selected);
                                await client.notify("session/update", {
                                    sessionId: params.sessionId,
                                    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PONG" } }
                                });
                                return { stopReason: "end_turn" as const };
                            }),
                        close: async () => {}
                    };
                }
            });
            try {
                const result = manager.executeTurn(
                    { sessionId: "minimax-variant-effort", role: "worker", cwd: REPO_ROOT, systemPrompt: "Worker", promptOrTask: "PONG" },
                    undefined,
                    undefined,
                    (sample) => {
                        progress.push(sample.summary);
                    }
                );
                if (expected === "confirmed") {
                    assert.equal((await result).outputText, "PONG");
                    assert.equal(launches, 1);
                    assert.deepEqual(prompted, [effort === "none" ? nonThinking : thinking]);
                    assert.ok(progress.some((summary) => summary.includes("allocation confirmed: model and reasoning effort")));
                    assert.equal(COOLDOWNS.get(provider, Date.now(), model), null);
                } else if (expected === "router") {
                    await assert.rejects(result, /configured reasoning effort 'low'/u);
                    assert.equal(launches, 0);
                    assert.deepEqual(prompted, []);
                    assert.equal(COOLDOWNS.get(provider, Date.now(), model), null);
                } else {
                    await assert.rejects(result);
                    assert.equal(launches, 1);
                    assert.deepEqual(prompted, []);
                    assert.ok(progress.some((summary) => summary.includes("effort_not_offered")));
                }
            } finally {
                await manager.closeAllSessions();
                COOLDOWNS.clear(provider);
            }
        });
    }
});

test("Lattice ACP confirms the custom provider before submitting a prompt", async () => {
    for (const advertised of [true, false]) {
        const policy = seedTestDiscoveredModels(
            new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: { LATTICE_API_KEY: "fixture" } })
        );
        for (const provider of policy.providerIds()) {
            policy.setProviderAssignment(provider, "subagent", { priority: provider === "lattice" ? 1 : "disabled", model: null });
        }
        COOLDOWNS.clear("lattice");
        const model = policy.selectSessionCandidate("smart").model;
        const wrong = `minimax/${model}`;
        const correct = `custom_provider:lattice/${model}`;
        let selected = wrong;
        let promptCount = 0;
        const configOptions = () => [
            {
                id: "model",
                name: "Model",
                category: "model",
                type: "select" as const,
                currentValue: selected,
                options: [{ value: wrong, name: model }, ...(advertised ? [{ value: correct, name: model }] : [])]
            }
        ];
        const manager = new XacpxSessionManager({
            policy,
            acpTransportFactory: (launch) => {
                assert.equal(launch.provider, "mcode");
                assert.equal(launch.routingProvider, "lattice");
                return {
                    target: new AgentApp({ name: "lattice-provider-fixture" })
                        .onRequest(AGENT_METHODS.initialize, async () => ({ protocolVersion: PROTOCOL_VERSION }))
                        .onRequest(AGENT_METHODS.session_new, async () => ({ sessionId: "lattice-provider-session", configOptions: configOptions() }))
                        .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => {
                            selected = String(params.value);
                            return { configOptions: configOptions() };
                        })
                        .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                            promptCount += 1;
                            await client.notify("session/update", {
                                sessionId: params.sessionId,
                                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PONG" } }
                            });
                            return { stopReason: "end_turn" as const };
                        }),
                    close: async () => {}
                };
            }
        });
        try {
            const turn = manager.executeTurn({
                sessionId: "lattice-provider-child",
                role: "smart",
                cwd: REPO_ROOT,
                systemPrompt: "Smart",
                promptOrTask: "PONG"
            });
            if (advertised) {
                assert.equal((await turn).outputText, "PONG");
                assert.equal(selected, correct);
                assert.equal(promptCount, 1);
            } else {
                await assert.rejects(turn);
                assert.equal(promptCount, 0);
                assert.equal(selected, wrong);
            }
        } finally {
            await manager.closeAllSessions();
            COOLDOWNS.clear("lattice");
        }
    }
});

test("XACPX ACP turns update providerTelemetry, reset failure streaks, and preserve standing auth failures", async () => {
    const targetProvider = "claude";
    const savedState = { ...providerState(targetProvider) };
    COOLDOWNS.clear(targetProvider);
    const policy = seedTestDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} }));
    for (const name of policy.providerIds()) {
        policy.setProviderEnabled(name, name === targetProvider);
    }

    // Seed a transient failure streak and an older failed operator check.
    COOLDOWNS.cooldownProvider(targetProvider, { failureClass: "timeout" });
    assert.equal(COOLDOWNS.failureStreak(targetProvider), 1);
    (COOLDOWNS as unknown as { cooldowns: Map<string, unknown> }).cooldowns.delete(targetProvider);
    providerState(targetProvider).lastCheck = {
        at: new Date(Date.now() - 5000).toISOString(),
        ok: false,
        failureClass: "probe_unavailable",
        detail: "prior check failed"
    };

    let shouldFailAuth = false;
    const manager = new XacpxSessionManager({
        policy,
        eventSink: XACPX_TURN_OBSERVATION,
        acpTransportFactory: (launch) => {
            const config = acpAdapterSessionConfig(launch);
            return {
                target: new AgentApp({ name: "health-test-agent" })
                    .onRequest(AGENT_METHODS.initialize, async () => ({
                        protocolVersion: PROTOCOL_VERSION,
                        agentCapabilities: { loadSession: false }
                    }))
                    .onRequest(AGENT_METHODS.session_new, async () => ({
                        sessionId: "acp-health-1",
                        configOptions: config.options()
                    }))
                    .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
                    .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                        if (shouldFailAuth) throw RequestError.authRequired();
                        await client.notify("session/update", {
                            sessionId: params.sessionId,
                            update: {
                                sessionUpdate: "agent_message_chunk",
                                content: { type: "text", text: "OK" }
                            }
                        });
                        return { stopReason: "end_turn" };
                    }),
                close: async () => {}
            };
        }
    });

    try {
        await manager.executeTurn({
            sessionId: "sess-health-ok",
            role: "worker",
            cwd: REPO_ROOT,
            systemPrompt: "Worker",
            promptOrTask: "ping"
        });
        assert.equal(COOLDOWNS.failureStreak(targetProvider), 0);
        assert.ok(providerState(targetProvider).lastSuccessAt !== null);
        assert.equal(providerState(targetProvider).lastFailure, null);
        assert.equal(getRouterStatus().providers[targetProvider]?.status, "ready");

        // Trigger an ACP auth failure: lastFailure records sign_in_required so the
        // provider remains unavailable even after the 30s config cooldown expires.
        shouldFailAuth = true;
        await assert.rejects(() =>
            manager.executeTurn({
                sessionId: "sess-health-auth",
                role: "worker",
                cwd: REPO_ROOT,
                systemPrompt: "Worker",
                promptOrTask: "ping"
            })
        );
        (COOLDOWNS as unknown as { cooldowns: Map<string, unknown> }).cooldowns.delete(targetProvider);
        assert.equal(providerState(targetProvider).lastFailure?.class, "sign_in_required");
        assert.equal(getRouterStatus().providers[targetProvider]?.status, "sign_in_required");
    } finally {
        await manager.closeAllSessions();
        COOLDOWNS.clear(targetProvider);
        Object.assign(providerState(targetProvider), savedState);
    }
});

/**
A policy that offers only the named providers' models, whose capacity is
granted by the given owner instead of a Router.
*/
function managedPolicy(
    models: Readonly<Record<string, string>>,
    owner: Pick<ManagedTurnAdmission, "acquire" | "bindExecutor" | "release">
): RoutingPolicy {
    const policy = seedTestDiscoveredModels(
        new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, { environment: {} })
    );
    for (const provider of policy.providerIds()) policy.setProviderEnabled(provider, Object.hasOwn(models, provider));
    for (const [index, [provider, model]] of Object.entries(models).entries()) {
        policy.setProviderAssignment(provider, "subagent", { priority: index === 0 ? 1 : 2, model });
        COOLDOWNS.clear(provider);
    }
    policy.setManagedTurnAdmission({
        hasEligibleRoleCapacity: async () => true,
        inspectRoleEligibility: async (role) => ({
            observedAt: new Date().toISOString(),
            ...policy.allocationRoleVerdict(role),
            roleEnabled: true,
            capacityAvailable: true
        }),
        agentOccupancy: () => null,
        reportLifecycle: () => {},
        ...owner
    });
    return policy;
}

test("a turn is admitted once an attempt holds or may hold capacity, never when every attempt was denied it", async () => {
    const denied = (): Promise<ManagedTurnDenial> => Promise.resolve("agent_limit_across_sessions");
    const granted = (): Promise<null> => Promise.resolve(null);
    const lostReply = (): Promise<never> => Promise.reject(new Error('Shared state RPC "reserve_managed_turn" timed out'));
    for (const [label, replies, expected] of [
        ["every provider denied", [denied, denied], 0],
        ["reply lost", [lostReply], 1],
        ["denied, then reply lost", [denied, lostReply], 1],
        ["denied, then granted", [denied, granted], 1]
    ] as const) {
        const remaining = [...replies];
        const policy = managedPolicy(
            { claude: "claude-opus-5-5", codex: "gpt-6-luna" },
            {
                acquire: () => {
                    const reply = remaining.shift();
                    assert.ok(reply, `${label}: no further attempt is expected`);
                    return reply();
                },
                bindExecutor: () => Promise.reject(new Error("no executor starts in this test")),
                release: () => Promise.resolve()
            }
        );
        const manager = new XacpxSessionManager({
            policy,
            acpTransportFactory: () => Promise.reject(new Error("an unbound executor must never launch"))
        });
        let admissions = 0;
        const progress: string[] = [];
        await assert.rejects(
            manager.executeTurn(
                {
                    sessionId: `sess-admission-${label.replaceAll(/\W+/gu, "-")}`,
                    role: "explorer",
                    cwd: REPO_ROOT,
                    systemPrompt: "Explorer prompt",
                    promptOrTask: "work"
                },
                undefined,
                undefined,
                ({ summary }) => {
                    progress.push(summary);
                },
                () => {
                    admissions += 1;
                }
            ),
            label
        );
        assert.equal(remaining.length, 0, `${label}: every reply was used`);
        assert.equal(admissions, expected, label);
        assert.equal(progress.filter((summary) => summary.startsWith("Checking provider admission:")).length, replies.length, label);
        assert.equal(
            progress.filter((summary) => summary.startsWith("Provider admission denied:") && summary.endsWith("(agent_limit_across_sessions)"))
                .length,
            replies.filter((reply) => reply === denied).length,
            label
        );
        assert.equal(
            progress.filter((summary) => summary.startsWith("Provider admission unconfirmed:")).length,
            replies.filter((reply) => reply === lostReply).length,
            label
        );
        assert.equal(
            progress.filter((summary) => summary.startsWith("Turn admitted:")).length,
            replies.filter((reply) => reply === granted).length,
            label
        );
        assert.ok(
            progress.every((summary) => !summary.includes("reserve_managed_turn")),
            "raw infrastructure error text must not be published"
        );
        await manager.closeAllSessions();
    }
});

test("a managed executor bind that fails is a startup failure: no executor launches and the admission settles", async () => {
    const released: boolean[] = [];
    const policy = managedPolicy(
        { claude: "claude-opus-5-5" },
        {
            acquire: async () => null,
            bindExecutor: async () => {
                throw new Error('Shared state RPC "bind_managed_executor" timed out');
            },
            release: async (_id, isSettled) => {
                released.push(isSettled);
            }
        }
    );
    let launches = 0;
    const manager = new XacpxSessionManager({
        policy,
        acpTransportFactory: async () => {
            launches += 1;
            throw new Error("an unbound executor must never launch");
        }
    });
    await assert.rejects(
        manager.executeTurn({
            sessionId: "sess-bind-timeout",
            role: "explorer",
            cwd: REPO_ROOT,
            systemPrompt: "Explorer prompt",
            promptOrTask: "work"
        }),
        (failure: unknown) => {
            assert.equal(delegatedFailureKind(failure), "startup");
            assert.match(String((failure as Error).cause), /bind_managed_executor/u);
            return true;
        }
    );
    assert.equal(launches, 0);
    assert.deepEqual(released, [true], "nothing ran, so the admission is released as settled");
    await manager.closeAllSessions();
});

test("ACP permission policy accepts valid hyphenated/dotted MCP identities and fails closed on malformed or unannounced ones", async () => {
    const permissionOptions = [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" as const },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" as const }
    ];
    const agent = new AgentApp({ name: "mcp-identity-acp-test" }).onRequest(AGENT_METHODS.session_prompt, async ({ client, params }) => {
        const cases: readonly { label: string; title: string; expected: "allow_once" | "reject_once" }[] = [
            { label: "valid hyphenated server + underscore tool", title: "mcp__code-graph__find_symbols", expected: "allow_once" },
            { label: "valid hyphenated server + dotted tool", title: "mcp__cocoindex-code__search.v2", expected: "allow_once" },
            { label: "valid hyphenated server + hyphenated tool", title: "mcp__cocoindex-code__query-docs", expected: "allow_once" },
            { label: "malformed server-only key", title: "mcp__code-graph", expected: "reject_once" },
            { label: "malformed double-underscore tool", title: "mcp__code-graph__find__symbols", expected: "reject_once" },
            { label: "malformed triple-underscore boundary", title: "mcp__code_graph___bad", expected: "reject_once" },
            { label: "malformed uppercase prefix", title: "MCP__code-graph__find_symbols", expected: "reject_once" },
            { label: "malformed whitespace tool", title: "mcp__code-graph__find symbols", expected: "reject_once" }
        ];
        for (const [index, entry] of cases.entries()) {
            const decision = await client.request(CLIENT_METHODS.session_request_permission, {
                sessionId: params.sessionId,
                toolCall: { toolCallId: `tc-mcp-${index}`, title: entry.title },
                options: permissionOptions
            });
            assert.deepEqual(decision, { outcome: { outcome: "selected", optionId: entry.expected } }, entry.label);
        }

        // An announced session/update with an invalid server/tool pair must not register a valid grant.
        await client.notify("session/update", {
            sessionId: params.sessionId,
            update: {
                sessionUpdate: "tool_call",
                toolCallId: "tc-invalid-announced",
                title: "code-graph: bad__tool",
                status: "in_progress",
                _meta: { is_mcp_tool_call: true },
                rawInput: { server: "code-graph", tool: "bad__tool", arguments: {} }
            }
        });
        const invalidAnnouncedDecision = await client.request(CLIENT_METHODS.session_request_permission, {
            sessionId: params.sessionId,
            _meta: { is_mcp_tool_approval: true },
            toolCall: { toolCallId: "tc-invalid-announced", kind: "execute", status: "pending" },
            options: permissionOptions
        });
        assert.deepEqual(invalidAnnouncedDecision, { outcome: { outcome: "selected", optionId: "reject_once" } });

        return { stopReason: "end_turn" };
    });

    const connection = createAcpRoleClient("explorer", "mcp-identity-acp-test").connect(agent);
    try {
        const response = await connection.agent.request(AGENT_METHODS.session_prompt, { sessionId: "session", prompt: [] });
        assert.equal(response.stopReason, "end_turn");
    } finally {
        connection.close();
    }
});
