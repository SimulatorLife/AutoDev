import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { AGENT_METHODS, AgentApp, CLIENT_METHODS, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
    CallToolResultSchema,
    CancelTaskResultSchema,
    CreateTaskResultSchema,
    GetTaskResultSchema,
    ListTasksResultSchema,
    ToolListChangedNotificationSchema
} from "@modelcontextprotocol/sdk/types.js";
import { compareStrings, isRecord } from "@simulatorlife/autodev-core";

import type { AcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import {
    CHATGPT_SURFACE_NAME,
    chatgptSupergatewayEnvironment,
    DEFAULT_CHATGPT_SESSION_TIMEOUT_MS,
    renderChatgptBackendPoolConfig,
    renderChatgptSupergatewayConfig,
    supergatewayConfigSchema
} from "../src/config/render-chatgpt-supergateway.ts";
import {
    CHATGPT_MCP_POOL_PORT_ENV,
    CHATGPT_MCP_POOL_TOKEN_ENV,
    type GatewayAdmission,
    startChatgptBackendPool
} from "../src/mcp/chatgpt-backend-pool.ts";
import {
    buildOfflineXacpxReadOnlyResponse,
    classifyXacpxStartupFailure,
    isXacpxGenerationLostResponse,
    isXacpxUnavailableResponse,
    isXacpxUnavailableText
} from "../src/mcp/chatgpt-backend-pool-offline-xacpx.ts";
import { externalMcpBackend, observeGoalFilesystemPaths } from "../src/mcp/chatgpt-filesystem-sandbox.ts";
import { GOAL_UI_CLAIM_TOOL, GOAL_UI_HTML, GOAL_UI_MIME, GOAL_UI_STATUS_TOOL, GOAL_UI_TOOL, GOAL_UI_URI } from "../src/mcp/chatgpt-goal-ui.ts";
import { chatgptGoalSetInputSchema, summarizeGoalEvidence } from "../src/mcp/chatgpt-goals.ts";
import { probeSupergateway } from "../src/mcp/chatgpt-supergateway-probe.ts";
import { observeCommandWorkspaceRevision } from "../src/mcp/command-input-revision.ts";
import { CommandScheduler } from "../src/mcp/command-scheduler.ts";
import type { CommandInputCoverage } from "../src/mcp/commands-catalogue.ts";
import { resolveCommandsScope } from "../src/mcp/commands-main.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { WORKSPACE_CONTROL_TOOLS } from "../src/mcp/workspace-control.ts";
import {
    assertTunnelScope,
    type ChatgptTunnelDependencies,
    chatgptTunnelStatus,
    createTunnel,
    ensureChatgptTunnel,
    isChatgptTunnelHealthy,
    isTunnelClientSupported,
    runChatgptTunnelDaemon,
    tunnelClientMcpEnvironment,
    tunnelMetadata,
    validateRuntimeKey
} from "../src/platform/chatgpt-tunnel-install.ts";
import { runMcpGatewayDaemon, superviseChild } from "../src/platform/mcp-gateway-daemon.ts";
import { missingRequiredXacpxTools } from "../src/platform/mcp-gateway-policy-review.ts";
import {
    dependencyEnvironment,
    ensureMcpGateway,
    isMcpGatewayReady,
    isServiceReady,
    MCP_GATEWAY_LABEL,
    type McpGatewayDependencies,
    privateRead,
    privateWrite,
    readMcpGatewayState,
    resolveSupergateway,
    verifyPublishedInventory
} from "../src/platform/mcp-gateway-service.ts";
import { probeNativeTaskListing } from "../src/platform/mcp-gateway-task-listing.ts";
import { withXacpxDiscoveryProbe } from "../src/router/xacpx-discovery.ts";
import { autodevRunDirectory } from "../src/shared/autodev-home.ts";
import { didStopChild } from "../src/shared/bounded-wait.ts";
import { chatgptTunnelMutationSchema } from "../src/shared/core-contract.ts";
import { supergatewaySpawnCommand } from "../src/shared/executable-path.ts";
import { resolveCocoIndexBinary, resolveCommandOnPath } from "../src/shared/executables.ts";
import { roleContract } from "../src/shared/execution-contract.ts";
import { localAdmissionPaths } from "../src/shared/local-admission.ts";
import { resolveManagedToolchain } from "../src/shared/managed-toolchain.ts";
import { observed as observedValue, unavailable as unavailableObservation } from "../src/shared/os-observation.ts";
import { MCP_SERVER_AUTODEV, WORKSPACE_GOAL_TOOL_NAMES } from "../src/shared/tool-names.ts";
import { resolveXacpxOrchestrationSocketPath } from "../src/shared/xacpx-socket-path.ts";
import { openXacpxCoordinatorJournal, XACPX_COORDINATOR_JOURNAL_ENV } from "../src/xacpx/coordinator-journal.ts";
import { startXacpxDiscoveryProbe } from "../src/xacpx/discovery-probe.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { acpAdapterSessionConfig } from "./support/acp-session-config.ts";
import { selectFixtureWorkspace } from "./support/external-workspace-store.ts";
import { createSeededRoutingPolicy } from "./support/xacpx-ipc.ts";

/**
The live AutoDev installation's environment: the test isolation module points
`AUTODEV_HOME` away from it, and these host checks run the CocoIndex Code it
installed.
*/
const liveInstallationEnvironment = { ...process.env, AUTODEV_HOME: path.join(homedir(), ".autodev") };

const repository = fileURLToPath(new URL("../../", import.meta.url));
const gatewayPoolCleanup = new WeakMap<ChildProcess, Promise<void>>();

function createTemporaryRoot(prefix: string): string {
    const temporaryDirectory = mkdtempSync(path.join(tmpdir(), prefix));
    return realpathSync(temporaryDirectory);
}

async function waitForMissingNotification(): Promise<never> {
    await delay(5000);
    throw new Error("Missing tools/list_changed");
}

function readBackendPoolConfig(directory: string) {
    const configPath = path.join(directory, "backend-pool.json");
    const serializedConfig = readFileSync(configPath, "utf8");
    return JSON.parse(serializedConfig);
}

async function allocateLoopbackPort(): Promise<number> {
    const server = createNetServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const { port } = address;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
}

async function closeClient(client: Pick<Client, "close">): Promise<void> {
    try {
        await client.close();
    } catch {
        // The transport may already be closed.
    }
}

async function stopProcess(proc: ChildProcess | undefined): Promise<void> {
    if (!proc) return;
    const exited = await didStopChild(proc, { termGraceMs: 5000, killGraceMs: 1000 });
    assert.ok(exited, "Fixture process did not exit after SIGKILL.");
    await gatewayPoolCleanup.get(proc);
}

const workspaceToolNames = [
    ...WORKSPACE_CONTROL_TOOLS.map((name) => "workspace__" + name),
    ...WORKSPACE_GOAL_TOOL_NAMES.map((name) => "workspace_goals__" + name)
].sort(compareStrings);

/*
The gateway refuses to publish a delegation surface that does not expose the
canonical required inventory, so the fixture offers that inventory rather
than a copy of it that can drift. The Runtime's own policy review reports the
inventory it requires as the tools that are missing from a surface that
offers none.
*/
function requiredXacpxTools(): string[] {
    return missingRequiredXacpxTools(undefined);
}

function fixtureToolNamesForServer(server: string, role: string): string[] {
    switch (server) {
        case "commands": {
            return [...(roleContract(role).mcpTools?.commands ?? [])];
        }
        case "filesystem": {
            return ["read_text_file", "write_file", "edit_file", "list_allowed_directories"];
        }
        case "lsp": {
            return ["lsp_find_symbol", "lsp_workspace_diagnostics"];
        }
        case "xacpx": {
            // The gateway refuses to publish a delegation surface that does not
            // expose the canonical required inventory, so the fixture offers
            // that inventory rather than a copy of it that can drift.
            return [...requiredXacpxTools()];
        }
        case "openaiDeveloperDocs": {
            return ["search_openai_docs", "list_openai_docs"];
        }
        case "context7": {
            return ["resolve-library-id", "query-docs"];
        }
        default: {
            return [];
        }
    }
}

function conversationDigest(conversationId: string): string {
    return createHash("sha256").update(conversationId.trim()).digest("hex").slice(0, 24);
}

function admitExternalConversation(options: {
    readonly home: string;
    readonly codexHome: string;
    readonly workspace: string;
    readonly role: string;
    readonly conversationId: string;
}) {
    ensureLocalAdmission(options.codexHome);
    return selectFixtureWorkspace({
        codexHome: options.codexHome,
        conversationKey: conversationDigest(options.conversationId),
        role: options.role,
        workspace: options.workspace
    });
}

function inConversation(client: Client, conversationId: string) {
    return (
        parameters: Parameters<Client["callTool"]>[0],
        resultSchema?: Parameters<Client["callTool"]>[1],
        options?: Parameters<Client["callTool"]>[2]
    ) =>
        client.callTool(
            {
                ...parameters,
                _meta: {
                    ...(parameters._meta as Record<string, unknown> | undefined),
                    "openai/session": conversationId
                }
            },
            resultSchema,
            options
        );
}

/*
Render a gateway the way the installer does: the Supergateway config and its
sibling backend-pool manifest, which every member routes through.
*/
function renderGatewayConfig(
    directory: string,
    catalogue: Parameters<typeof renderChatgptSupergatewayConfig>[0],
    surfaces: Parameters<typeof renderChatgptSupergatewayConfig>[1],
    workspace: string,
    http: Parameters<typeof renderChatgptSupergatewayConfig>[3],
    confinedBackend?: Parameters<typeof renderChatgptSupergatewayConfig>[4],
    local?: Parameters<typeof renderChatgptSupergatewayConfig>[5]
): string {
    writeFileSync(path.join(directory, "backend-pool.json"), renderChatgptBackendPoolConfig(catalogue, surfaces, workspace, confinedBackend, local), {
        mode: 0o600
    });
    return renderChatgptSupergatewayConfig(catalogue, surfaces, workspace, http, confinedBackend, local);
}

/*
Start Supergateway with its backend pool, as the gateway service does. The
pool runs in-process. Teardown waits for it to close before removing fixture
state; a caller that runs its own pool passes its address in `env`.
*/
async function startSupergatewayServer(
    executable: string,
    config: string,
    cwd: string,
    environment: Record<string, string>,
    port: number,
    options?: {
        readonly xacpxCatalogueSocket?: string;
        readonly admission?: GatewayAdmission;
    }
): Promise<ChildProcess> {
    let logs = "";
    const poolPort = environment[CHATGPT_MCP_POOL_PORT_ENV];
    const pool = poolPort
        ? undefined
        : await startChatgptBackendPool(readBackendPoolConfig(path.dirname(config)), {
              gatewayEnv: environment,
              secretEnv: environment,
              ...(options?.xacpxCatalogueSocket && {
                  xacpxCatalogueSocket: options.xacpxCatalogueSocket
              }),
              ...(options?.admission && { admission: options.admission })
          });
    const launch = supergatewaySpawnCommand(executable, ["--config", config, "--exitWithProcess", String(process.pid)]);
    const child = spawn(launch.command, launch.args, {
        cwd,
        env: pool
            ? {
                  ...environment,
                  [CHATGPT_MCP_POOL_PORT_ENV]: String(pool.port),
                  [CHATGPT_MCP_POOL_TOKEN_ENV]: pool.token
              }
            : environment,
        stdio: ["pipe", "pipe", "pipe"]
    });
    if (pool) {
        const cleanup = (async () => {
            try {
                await once(child, "exit");
            } finally {
                await pool.close();
            }
        })();
        // stopProcess observes cleanup errors, including when the child exits early.
        void cleanup.catch(() => {});
        gatewayPoolCleanup.set(child, cleanup);
    }
    child.stdout?.on("data", (chunk) => {
        logs += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
        logs += String(chunk);
    });
    for (let attempt = 0; attempt < 150; attempt++) {
        if (child.exitCode !== null || child.signalCode !== null) {
            await stopProcess(child);
            throw new Error(`Supergateway exited early: ${logs}`);
        }
        try {
            const response = await fetch(`http://127.0.0.1:${port}/readyz`, {
                signal: AbortSignal.timeout(1000)
            });
            if (response.ok) return child;
        } catch {
            /*
      waiting for Supergateway
      */
        }
        await delay(200);
    }
    await stopProcess(child);
    throw new Error(`Supergateway did not become ready on port ${port}: ${logs}`);
}

test("supported tunnel-client version floor", () => {
    assert.equal(isTunnelClientSupported("tunnel-client version v0.0.21"), true);
    assert.equal(
        isTunnelClientSupported("0.0.21+714f2d67844b660af25754f1d19b0360b346b13b (git sha: 714f2d67844b660af25754f1d19b0360b346b13b)"),
        true
    );
    assert.equal(isTunnelClientSupported("tunnel-client version 0.1.0"), true);
    assert.equal(isTunnelClientSupported("tunnel-client version 0.0.20"), false);
    assert.equal(isTunnelClientSupported("0.0.20+714f2d67844b660af25754f1d19b0360b346b13b"), false);
    assert.equal(isTunnelClientSupported("tunnel-client version 1.0.0"), true);
    assert.equal(isTunnelClientSupported("0.0.21-rc.1"), false);
    assert.equal(isTunnelClientSupported("0.0.22-rc.1"), false);
    // A short version reads as its zero-filled release, as a semver range reads it.
    assert.equal(isTunnelClientSupported("tunnel-client version 1.2"), true);
    assert.equal(isTunnelClientSupported("tunnel-client version 0.0"), false);
    assert.equal(isTunnelClientSupported("unknown"), false);
});

test("shared ChatGPT tool discovery fails when one role omits an approved tool", { timeout: 30_000 }, async () => {
    const root = createTemporaryRoot("autodev-shared-surface-inventory-");
    const backendScript = path.join(root, "backend.mjs");
    writeFileSync(
        backendScript,
        `import { createInterface } from "node:readline";
const mode = process.argv[2];
const lines = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + String.fromCharCode(10));
lines.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    send({ id: request.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "inventory-fixture", version: "1" } } });
  } else if (request.method === "tools/list") {
    const tools = mode === "complete" ? [{ name: "read_text_file", inputSchema: { type: "object", properties: {}, additionalProperties: false } }] : [];
    send({ id: request.id, result: { tools } });
  }
});`
    );
    const environment = {
        HOME: root,
        PATH: process.env.PATH ?? "/usr/bin:/bin"
    };
    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    const client = new Client({ name: "shared-surface-inventory-test", version: "1.0.0" });
    try {
        pool = await startChatgptBackendPool(
            {
                version: 1,
                surface: {
                    primaryRole: "orchestrator",
                    servers: {
                        filesystem: {
                            orchestrator: "orchestrator.filesystem",
                            worker: "worker.filesystem"
                        }
                    }
                },
                servers: {
                    "orchestrator.filesystem": {
                        kind: "stdio",
                        server: "filesystem",
                        command: process.execPath,
                        args: [backendScript, "complete"],
                        cwd: root,
                        tools: ["read_text_file"]
                    },
                    "worker.filesystem": {
                        kind: "stdio",
                        server: "filesystem",
                        command: process.execPath,
                        args: [backendScript, "incomplete"],
                        cwd: root,
                        tools: ["write_file"]
                    }
                }
            },
            { gatewayEnv: environment, secretEnv: environment }
        );
        const endpoint = new URL(`http://127.0.0.1:${pool.port}/mcp/chatgpt.filesystem`);
        const transport = new StreamableHTTPClientTransport(endpoint, {
            requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
        });
        await client.connect(transport);
        await assert.rejects(client.listTools(), /worker role's filesystem tool inventory is incomplete/u);
    } finally {
        await closeClient(client);
        await pool?.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test(
    "pinned Supergateway and actual AutoDev filesystem server enforce external grants over authenticated Streamable HTTP",
    {
        skip: process.env.AUTODEV_TEST_SUPERGATEWAY !== "1",
        timeout: 180_000
    },
    async () => {
        const root = createTemporaryRoot("autodev-supergateway-");
        const codexHome = path.join(root, ".codex");
        const workspace = path.join(root, "workspace");
        const client = new Client({
            name: "autodev-supergateway-test",
            version: "1.0.0"
        });
        const secondClient = new Client({
            name: "autodev-supergateway-test-2",
            version: "1.0.0"
        });
        const environment = chatgptSupergatewayEnvironment(
            {
                home: root,
                codexHome,
                repositoryRoot: repository
            },
            workspace,
            process.execPath,
            process.env.PATH ?? "/usr/bin:/bin",
            { role: "explorer" }
        );
        let gateway: ChildProcess | undefined;
        try {
            mkdirSync(path.join(workspace, ".git"), { recursive: true });
            const secondWorkspace = path.join(root, "second-workspace");
            mkdirSync(path.join(secondWorkspace, ".git"), { recursive: true });
            const secondMarker = path.join(secondWorkspace, "marker.txt");
            writeFileSync(secondMarker, "independent-workspace-value");
            mkdirSync(codexHome, { recursive: true });
            const inside = path.join(workspace, "inside.txt");
            const outside = path.join(root, "outside.txt");
            const secretEnvironment = path.join(workspace, ".env");
            const exampleEnvironment = path.join(workspace, ".env.example");
            writeFileSync(inside, "expected-value");
            writeFileSync(outside, "outside-value");
            writeFileSync(secretEnvironment, "OPENAI_ADMIN_KEY=super-secret-value\n");
            writeFileSync(exampleEnvironment, "OPENAI_ADMIN_KEY=\n");
            symlinkSync(outside, path.join(workspace, "escape.txt"));
            assert.match((await observeGoalFilesystemPaths(workspace, [inside])) ?? "", /^[a-f0-9]{64}$/u);
            assert.match((await observeGoalFilesystemPaths(workspace, [exampleEnvironment])) ?? "", /^[a-f0-9]{64}$/u);
            for (const protectedPath of [outside, "escape.txt", secretEnvironment]) {
                assert.equal(await observeGoalFilesystemPaths(workspace, [protectedPath]), null);
            }
            // Neither external conversation receives an operator-issued binding.
            ensureLocalAdmission(codexHome);
            const executable = resolveSupergateway(path.join(repository, "runtime", "src"));
            const config = path.join(root, "supergateway.json");
            const keyFile = path.join(root, "supergateway.key");
            const localToken = "fixture-supergateway-token";
            privateWrite(keyFile, localToken + "\n");
            const mcpPort = await allocateLoopbackPort();
            const catalogue = {
                filesystem: {
                    command: process.execPath,
                    args: [path.join(repository, "runtime/src/mcp/launcher.ts"), "filesystem"]
                }
            };
            const policy = {
                filesystem: ["read_text_file", "list_allowed_directories"]
            };
            const local = {
                roles: [{ role: "explorer", grants: policy, reviewed: policy }],
                apiKeyFile: localAdmissionPaths(codexHome).keyFile
            };
            writeFileSync(
                config,
                renderGatewayConfig(
                    path.dirname(config),
                    catalogue,
                    [{ role: "explorer", grants: policy, reviewed: policy }],
                    workspace,
                    { port: mcpPort, apiKeyFile: keyFile },
                    (server) =>
                        externalMcpBackend(server, repository, workspace, process.execPath, root, codexHome, { role: "explorer", readOnly: true }),
                    local
                )
            );
            const admission = createGatewayAdmission({
                repositoryRoot: repository,
                node: process.execPath,
                home: root,
                codexHome,
                catalogueWorkspace: workspace,
                runtimeSource: path.join(repository, "runtime", "src")
            });
            gateway = await startSupergatewayServer(executable, config, workspace, environment, mcpPort, { admission });
            const endpoint = new URL(`http://127.0.0.1:${mcpPort}/chatgpt/mcp`);
            const unauth = await fetch(endpoint, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {}
                })
            });
            assert.equal(unauth.status, 401);
            const publishedConfigText = readFileSync(config, "utf8");
            const publishedConfigJson = JSON.parse(publishedConfigText);
            const publishedConfig = supergatewayConfigSchema.parse(publishedConfigJson);
            await verifyPublishedInventory(publishedConfig, localToken);

            const authHeaders = { Authorization: `Bearer ${localToken}` };
            const transportA = new StreamableHTTPClientTransport(endpoint, {
                requestInit: { headers: authHeaders }
            });
            const transportB = new StreamableHTTPClientTransport(endpoint, {
                requestInit: { headers: authHeaders }
            });
            await client.connect(transportA);
            await secondClient.connect(transportB);
            assert.ok(transportA.sessionId);
            assert.ok(transportB.sessionId);
            assert.notEqual(transportA.sessionId, transportB.sessionId);

            const callFirst = inConversation(client, "supergateway-fs-conv");
            const callSecond = inConversation(secondClient, "supergateway-fs-conv");

            const tools = await client.listTools();
            assert.deepEqual(
                tools.tools.map((tool) => tool.name).sort(compareStrings),
                ["filesystem__list_allowed_directories", "filesystem__read_text_file", ...workspaceToolNames].sort(compareStrings)
            );
            assert.ok(
                tools.tools
                    .filter((tool) => tool.name.startsWith("filesystem__"))
                    .every((tool) => tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint === false)
            );
            assert.ok(client.getServerCapabilities()?.resources);
            const goalProbe = tools.tools.find((tool) => tool.name === "workspace__" + GOAL_UI_TOOL);
            assert.deepEqual(goalProbe?._meta?.ui, { resourceUri: GOAL_UI_URI });
            const goalStart = tools.tools.find((tool) => tool.name === "workspace_goals__set_goal");
            assert.deepEqual(goalStart?._meta?.ui, { resourceUri: GOAL_UI_URI });
            const resources = await client.listResources();
            assert.deepEqual(
                resources.resources.map((resource) => resource.uri),
                [GOAL_UI_URI]
            );
            assert.deepEqual((await client.listResourceTemplates()).resourceTemplates, []);
            const uiResource = await client.readResource({ uri: GOAL_UI_URI });
            assert.equal(uiResource.contents.length, 1);
            const [uiContent] = uiResource.contents;
            assert.ok(uiContent && "text" in uiContent);
            assert.equal(uiContent.mimeType, GOAL_UI_MIME);
            assert.equal(uiContent.text, GOAL_UI_HTML);
            assert.deepEqual(uiContent._meta?.ui, {
                csp: { connectDomains: [], resourceDomains: [] }
            });
            await assert.rejects(() => client.readResource({ uri: "file:///etc/passwd" }));
            const unboundProbe = await callFirst({
                name: "workspace__" + GOAL_UI_TOOL,
                arguments: {}
            });
            assert.deepEqual(unboundProbe.structuredContent, { probeReady: true });
            const standaloneCall = inConversation(client, "supergateway-probe-unbound");
            const standalone = await standaloneCall({
                name: "workspace__" + GOAL_UI_TOOL,
                arguments: { mode: "automatic" }
            });
            assert.equal(standalone.isError ?? false, false);
            const standalonePayload = standalone.structuredContent;
            assert.ok(standalonePayload && typeof standalonePayload === "object" && "probePermit" in standalonePayload);
            const standalonePermit = standalonePayload.probePermit;
            assert.ok(typeof standalonePermit === "string");
            const standaloneClaim = {
                name: "workspace__" + GOAL_UI_CLAIM_TOOL,
                arguments: { permit: standalonePermit, widgetResourceUri: GOAL_UI_URI }
            };
            assert.equal((await callFirst(standaloneClaim)).isError, true);
            const claimed = (await standaloneCall(standaloneClaim)).structuredContent;
            assert.ok(isRecord(claimed) && claimed.probeAuthorized === true && typeof claimed.settlementToken === "string");
            const report = {
                name: "workspace__" + GOAL_UI_CLAIM_TOOL,
                arguments: {
                    settlementToken: claimed.settlementToken,
                    outcome: "ambiguous",
                    ambiguity: { reason: "host_reported_failure" }
                }
            };
            assert.equal((await callFirst(report)).isError, true);
            assert.deepEqual((await standaloneCall(report)).structuredContent, { probeOutcomeRecorded: true });
            assert.partialDeepStrictEqual(
                (
                    await standaloneCall({
                        name: "workspace__" + GOAL_UI_STATUS_TOOL,
                        arguments: {}
                    })
                ).structuredContent,
                {
                    widgetResourceUri: GOAL_UI_URI,
                    hostDelivery: "not_observed",
                    widgetBridgeOutcome: "ambiguous",
                    widgetBridgeAmbiguity: { reason: "host_reported_failure" }
                }
            );
            assert.equal((await standaloneCall(standaloneClaim)).isError, true);
            assert.match(
                JSON.stringify(
                    await standaloneCall({
                        name: "workspace__get_workspace",
                        arguments: {}
                    })
                ),
                /unbound/u
            );
            const unboundGoal = await standaloneCall({ name: "workspace_goals__get_goal", arguments: {} });
            assert.notEqual(unboundGoal.isError, true);
            assert.ok(Array.isArray(unboundGoal.content));
            const goalText = unboundGoal.content[0];
            assert.ok(isRecord(goalText) && typeof goalText.text === "string");
            const status = {
                status: "unbound",
                goal: null,
                continuationTransport: "unqualified",
                userConfirmedContinuation: "configured"
            };
            assert.deepEqual(unboundGoal.structuredContent, status);
            assert.deepEqual(JSON.parse(goalText.text), status);
            const staleContinuation = await standaloneCall({
                name: "workspace_goals__get_goal",
                arguments: { dispatchId: "00000000-0000-4000-8000-000000000001" }
            });
            assert.equal(staleContinuation.isError, true);
            assert.match(JSON.stringify(staleContinuation), /no longer matches the current goal checkpoint/u);
            const unbound = await callFirst({
                name: "workspace__get_workspace",
                arguments: {}
            });
            assert.match(JSON.stringify(unbound), /unbound/u);
            const discovery = await callFirst({
                name: "workspace__list_workspaces",
                arguments: {}
            });
            assert.match(JSON.stringify(discovery), /second-workspace/u);
            const selected = await callFirst({
                name: "workspace__set_workspace",
                arguments: { workspace }
            });
            assert.equal(selected.isError ?? false, false);
            const probeResult = await callFirst({
                name: "workspace__" + GOAL_UI_TOOL,
                arguments: {}
            });
            assert.equal(probeResult.isError ?? false, false);
            assert.deepEqual(probeResult.structuredContent, { probeReady: true });
            const claimTool = tools.tools.find((tool) => tool.name === "workspace__" + GOAL_UI_CLAIM_TOOL);
            assert.deepEqual(claimTool?._meta?.ui, { visibility: ["app"] });
            const statusTool = tools.tools.find((tool) => tool.name === "workspace__" + GOAL_UI_STATUS_TOOL);
            assert.deepEqual(statusTool?._meta?.ui, { visibility: ["model"] });
            assert.equal(statusTool?.annotations?.readOnlyHint, true);
            assert.ok(statusTool?.outputSchema);
            const automaticProbe = await callFirst({
                name: "workspace__" + GOAL_UI_TOOL,
                arguments: { mode: "automatic" }
            });
            assert.equal(automaticProbe.isError ?? false, false);
            const payload = automaticProbe.structuredContent;
            assert.ok(payload && typeof payload === "object" && "probePermit" in payload && "probeMode" in payload);
            const permit = payload.probePermit;
            assert.ok(typeof permit === "string");
            assert.equal(payload.probeMode, "automatic");
            assert.equal(
                (
                    await callFirst({
                        name: "workspace__" + GOAL_UI_TOOL,
                        arguments: { mode: "automatic" }
                    })
                ).isError,
                true
            );
            const claim = {
                name: "workspace__" + GOAL_UI_CLAIM_TOOL,
                arguments: { permit, widgetResourceUri: GOAL_UI_URI }
            };
            const independentCall = inConversation(secondClient, "supergateway-fs-independent");
            const independent = await independentCall({
                name: "filesystem__read_text_file",
                arguments: { path: secondMarker }
            });
            assert.match(JSON.stringify(independent), /independent-workspace-value/u);
            assert.equal((await independentCall(claim)).isError, true);
            const claimedInSecond = (await callSecond(claim)).structuredContent;
            assert.ok(isRecord(claimedInSecond) && claimedInSecond.probeAuthorized === true);
            assert.equal(typeof claimedInSecond.settlementToken, "string");
            assert.equal((await callFirst(claim)).isError, true);
            assert.equal(
                (
                    await callFirst({
                        name: "workspace__" + GOAL_UI_CLAIM_TOOL,
                        arguments: { permit: "not-a-permit" }
                    })
                ).isError,
                true
            );
            const crossWorkspace = await callFirst({
                name: "filesystem__read_text_file",
                arguments: { path: secondMarker }
            });
            assert.equal(crossWorkspace.isError, true);
            const [read, readSecond] = await Promise.all([
                callFirst({
                    name: "filesystem__read_text_file",
                    arguments: { path: inside }
                }),
                callSecond({
                    name: "filesystem__read_text_file",
                    arguments: { path: inside }
                })
            ]);
            assert.match(JSON.stringify(read), /expected-value/);
            assert.match(JSON.stringify(readSecond), /expected-value/);
            const readExample = await callFirst({
                name: "filesystem__read_text_file",
                arguments: { path: exampleEnvironment }
            });
            assert.match(JSON.stringify(readExample), /OPENAI_ADMIN_KEY=/);
            for (const target of [outside, path.join(workspace, "escape.txt"), secretEnvironment]) {
                const response = await callFirst({
                    name: "filesystem__read_text_file",
                    arguments: { path: target }
                });
                assert.equal(response.isError, true);
                assert.doesNotMatch(JSON.stringify(response), /outside-value|super-secret-value/);
            }
            await assert.rejects(async () => {
                const result = await callFirst({
                    name: "filesystem__write_file",
                    arguments: { path: inside, content: "modified" }
                });
                if (result.isError) throw new Error("tool denied");
            });
            assert.equal(readFileSync(inside, "utf8"), "expected-value");
            await Promise.all([client.close(), secondClient.close()]);
            // The same exact inventory check used by the installer must succeed.
            await probeSupergateway(executable, config, environment);
        } finally {
            await Promise.allSettled([client.close(), secondClient.close()]);
            await stopProcess(gateway);
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test("dependency setup excludes both OpenAI credentials", () => {
    assert.deepEqual(
        dependencyEnvironment({
            HOME: "/home/test",
            PATH: "/bin",
            OPENAI_ADMIN_KEY: "test",
            AUTODEV_CHATGPT_TUNNEL_API_KEY: "test",
            OPENAI_API_KEY: "test"
        }),
        { HOME: "/home/test", PATH: "/bin" }
    );
});
test("MCP probe executes when started through the installed source symlink", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-probe-link-"));
    try {
        const link = path.join(directory, "probe.ts");
        symlinkSync(path.join(repository, "runtime/src/mcp/chatgpt-supergateway-probe.ts"), link);
        const result = spawnSync(process.execPath, [link], { encoding: "utf8" });
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /Expected Supergateway executable and config/);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("role-aware sandbox admits canonical AutoDev local MCP backends and enforces role read-only vs writable confinement", () => {
    const roFs = externalMcpBackend("filesystem", repository, repository, process.execPath, undefined, undefined, { role: "explorer" });
    assert.equal(roFs.command, "/usr/bin/sandbox-exec");
    assert.ok(roFs.args.includes("--read-only"));
    assert.doesNotMatch(roFs.args[1]!, /\(allow file-write\*/);

    const rwFs = externalMcpBackend("filesystem", repository, repository, process.execPath, undefined, undefined, { role: "orchestrator" });
    assert.equal(rwFs.command, "/usr/bin/sandbox-exec");
    assert.ok(!rwFs.args.includes("--read-only"));
    assert.match(rwFs.args[1]!, /\(allow file-write\*/);

    const lspRo = externalMcpBackend("lsp", repository, repository, process.execPath, undefined, undefined, { role: "explorer" });
    assert.equal(lspRo.command, "/usr/bin/sandbox-exec");
    assert.match(lspRo.args[1]!, /\(allow signal \(target same-sandbox\)\)/);
    assert.doesNotMatch(lspRo.args[1]!, /\(allow ipc-sysv\*\)/);
    // Code tools never read the gateway's bearer key or the tunnel profile.
    const deniedReads = /\(deny file-read\* ([^\n]*)\)/u.exec(lspRo.args[1]!)?.[1] ?? "";
    assert.match(deniedReads, /\/mcp-gateway"\)/u);
    assert.match(deniedReads, /\/chatgpt-tunnel"\)/u);

    const cccBackend = externalMcpBackend("cocoindex-code", repository, repository, process.execPath);
    assert.equal(cccBackend.command, "/usr/bin/sandbox-exec");
    assert.match(cccBackend.args[1]!, /\(allow signal \(target same-sandbox\)\)/);
    assert.match(cccBackend.args[1]!, /\(allow ipc-posix\*\)/);
    assert.match(cccBackend.args[1]!, /\(allow ipc-sysv\*\)/);

    const xacpxBackend = externalMcpBackend("xacpx", repository, repository, process.execPath, undefined, undefined, { role: "orchestrator" });
    assert.equal(xacpxBackend.command, "/usr/bin/sandbox-exec");
    assert.match(xacpxBackend.args[1]!, /\(allow network\* \(remote unix-socket\)\)/);

    for (const canonical of ["filesystem", "code-graph", "playwright", "github"]) {
        const backend = externalMcpBackend(canonical, repository, repository, process.execPath);
        assert.ok(backend.command.length > 0);
    }
    // A Playtesting run's server is bound to that run by the Runtime, never a
    // gateway backend.
    for (const unconfined of ["codex_app", "playtest"])
        assert.throws(() => externalMcpBackend(unconfined, repository, repository, process.execPath), /No externally confined/);
});

test("externalMcpBackend runs backends from the Runtime tree it is given, not the caller's checkout", () => {
    // The installer runs from the editable checkout; the gateway it renders must
    // run the installed tree. A tree is a `src` link to a generation, as
    // installed: backends pin the generation's physical launcher.
    const root = createTemporaryRoot("autodev-runtime-tree-");
    try {
        const generation = path.join(root, ".src-0000000000000000");
        const packageDirectory = path.join(generation, "node_modules", "@modelcontextprotocol", "server-filesystem");
        mkdirSync(path.join(generation, "mcp"), { recursive: true });
        mkdirSync(path.join(packageDirectory, "dist"), { recursive: true });
        writeFileSync(path.join(generation, "mcp", "launcher.ts"), "");
        writeFileSync(path.join(packageDirectory, "package.json"), JSON.stringify({ bin: { "mcp-server-filesystem": "dist/index.js" } }));
        writeFileSync(path.join(packageDirectory, "dist", "index.js"), "");
        const runtimeSource = path.join(root, "src");
        symlinkSync(generation, runtimeSource);

        for (const server of ["commands", "lsp", "xacpx", "github"]) {
            const backend = externalMcpBackend(server, repository, repository, process.execPath, undefined, undefined, { runtimeSource });
            assert.ok(backend.args.includes(path.join(generation, "mcp", "launcher.ts")), server);
            assert.ok(
                backend.args.every((argument) => !argument.startsWith(path.join(repository, "runtime") + path.sep)),
                server
            );
        }
        const filesystem = externalMcpBackend("filesystem", repository, repository, process.execPath, undefined, undefined, { runtimeSource });
        assert.ok(filesystem.args.includes(path.join(packageDirectory, "dist", "index.js")));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("externalMcpBackend resolves wrapper Node shims to the direct Node binary for sandbox-exec", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-node-shim-"));
    try {
        const shim = path.join(root, "node");
        writeFileSync(shim, `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o700 });
        const backend = externalMcpBackend("filesystem", repository, repository, shim);
        assert.equal(backend.command, "/usr/bin/sandbox-exec");
        assert.equal(backend.args[2], realpathSync(process.execPath));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("[host] OS sandbox denies protected file reads and loopback network", { skip: process.platform !== "darwin" }, async () => {
    const { createServer } = await import("node:net");
    const root = createTemporaryRoot("external-mcp-sandbox-");
    const home = path.join(root, "home");
    const codexHome = path.join(root, "codex-home");
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(codexHome, { mode: 0o700 });
    const workspace = path.join(root, "workspace");
    const nested = path.join(workspace, "console");
    mkdirSync(nested, { recursive: true });
    const protectedFile = path.join(root, "private-key");
    writeFileSync(protectedFile, "private", { mode: 0o600 });
    const outsideExample = path.join(root, ".env.example");
    writeFileSync(outsideExample, "outside-example", { mode: 0o600 });
    const inside = path.join(workspace, "inside");
    writeFileSync(inside, "inside");
    const environmentFile = path.join(workspace, ".env");
    writeFileSync(environmentFile, "SECRET=1", { mode: 0o600 });
    const environmentLocal = path.join(nested, ".env.local");
    writeFileSync(environmentLocal, "SECRET=2", { mode: 0o600 });
    const environmentExampleBak = path.join(workspace, ".env.example.bak");
    writeFileSync(environmentExampleBak, "SECRET=3", { mode: 0o600 });
    const environmentSymlink = path.join(workspace, "env-alias.txt");
    symlinkSync(environmentFile, environmentSymlink);
    const environmentExample = path.join(workspace, ".env.example");
    writeFileSync(environmentExample, "EXAMPLE=1");
    const server = createServer();
    try {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const addr = server.address();
        assert.ok(addr && typeof addr !== "string");
        const node = realpathSync(process.execPath);
        // The public backend owns the confinement profile the filesystem MCP
        // server runs under.
        const backend = externalMcpBackend("filesystem", repository, workspace, node, home, codexHome, { readOnly: true });
        assert.equal(backend.command, "/usr/bin/sandbox-exec");
        const profile = backend.args[1];
        assert.ok(profile);
        const result = spawnSync(
            backend.command,
            [
                "-p",
                profile,
                node,
                "-e",
                [
                    'const fs = require("node:fs");',
                    'const net = require("node:net");',
                    'if (fs.readFileSync(process.argv[1], "utf8") !== "inside") process.exit(2);',
                    'if (fs.readFileSync(process.argv[2], "utf8") !== "EXAMPLE=1") process.exit(6);',
                    "for (const blocked of process.argv.slice(3, -1)) {",
                    "  try { fs.readFileSync(blocked); process.exit(3); } catch {}",
                    "}",
                    'const s = net.connect(Number(process.argv.at(-1)), "127.0.0.1");',
                    's.on("connect", () => process.exit(4));',
                    's.on("error", () => process.exit(0));',
                    "setTimeout(() => process.exit(5), 2000);"
                ].join(" "),
                inside,
                environmentExample,
                protectedFile,
                outsideExample,
                environmentFile,
                environmentLocal,
                environmentExampleBak,
                environmentSymlink,
                String(addr.port)
            ],
            { cwd: workspace, encoding: "utf8", timeout: 10_000 }
        );
        assert.equal(result.status, 0, result.stderr);
    } finally {
        server.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("credential validation, private file ownership and symlinks fail closed", () => {
    const root = mkdtempSync(path.join(tmpdir(), "external-mcp-keys-"));
    try {
        for (const key of ["", "sk-admin-test", "key\nsecond", "key with space", "same"])
            assert.throws(() => validateRuntimeKey(key, "same"), /restricted runtime/);
        assert.doesNotThrow(() => validateRuntimeKey("test-runtime-key", "test-admin-key"));
        const keyFile = path.join(root, "key");
        privateWrite(keyFile, "test-runtime-key\n");
        assert.equal(privateRead(keyFile), "test-runtime-key");
        const link = path.join(root, "link");
        symlinkSync(keyFile, link);
        assert.throws(() => privateRead(link), /private regular file/);
        assert.throws(() => privateWrite(link, "new"), /non-private/);
        const dangling = path.join(root, "dangling");
        symlinkSync(path.join(root, "missing"), dangling);
        assert.throws(() => privateWrite(dangling, "new"), /non-private/);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("a service listener must belong to the actual launchd job or its spawned child", async () => {
    const launchd = { print: () => "\tpid = 123\n" };
    const label = "com.codex.fixture";
    let probes = 0;
    const probe = async () => {
        probes++;
        return true;
    };
    const listeners =
        (...pids: number[]) =>
        () =>
            observedValue(pids);
    const parentOf = (parent: number | null) => () => observedValue(parent);
    assert.equal(await isServiceReady(launchd, label, [3311], { listeners: listeners(456), probe, parentPid: parentOf(1) }), false);
    assert.equal(probes, 0);
    assert.equal(await isServiceReady(launchd, label, [3311], { listeners: listeners(123, 456), probe, parentPid: parentOf(null) }), false);
    assert.equal(await isServiceReady(launchd, label, [3311], { listeners: listeners(123), probe, parentPid: parentOf(null) }), true);
    assert.equal(
        await isServiceReady(launchd, label, [3311], {
            listeners: listeners(456),
            probe,
            parentPid: (pid) => observedValue(pid === 456 ? 123 : null)
        }),
        true
    );
    assert.equal(
        await isServiceReady(launchd, label, [3311], { listeners: listeners(123), probe: async () => false, parentPid: parentOf(null) }),
        false
    );
    assert.equal(
        await isServiceReady(launchd, label, [3311, 3312], {
            listeners: (target) => observedValue([target === 3311 ? 456 : 789]),
            probe,
            parentPid: (pid) => observedValue(pid === 456 ? 123 : 1)
        }),
        false
    );
});

test("an unobserved listener set or parent is never a ready service", async () => {
    const launchd = { print: () => "\tpid = 123\n" };
    const probe = async () => true;
    const denied = () => unavailableObservation("access-denied", "denied");
    assert.equal(await isServiceReady(launchd, "l", [3311], { listeners: denied, probe, parentPid: () => observedValue(null) }), false);
    assert.equal(
        await isServiceReady(launchd, "l", [3311], { listeners: () => observedValue([]), probe, parentPid: () => observedValue(null) }),
        false
    );
    assert.equal(await isServiceReady(launchd, "l", [3311], { listeners: () => observedValue([456]), probe, parentPid: denied }), false);
});

test("official CLI argv, scope and sanitized authorization failure", () => {
    const root = mkdtempSync(path.join(tmpdir(), "external-mcp-cli-"));
    try {
        const cli = path.join(root, "tunnel client 'fixture'");
        writeFileSync(
            cli,
            "#!/bin/sh\n" +
                [
                    'test "$1" = admin && test "$2" = --json && test "$3" = tunnels || exit 8',
                    'if [ "$4" = create ]; then',
                    '  test "$OPENAI_ADMIN_KEY" = test-admin && test -z "$CONTROL_PLANE_API_KEY" && test -z "$AUTODEV_CHATGPT_TUNNEL_API_KEY" || exit 9',
                    '  test "$9" = --organization-id && test "${10}" = org_test && test "${11}" = --workspace-id && test "${12}" = ws_test || exit 10',
                    String.raw`  printf '{"id":"tunnel_test"}\n'`,
                    'elif [ "$4" = get ]; then',
                    '  test -z "$OPENAI_ADMIN_KEY" && test -z "$AUTODEV_CHATGPT_TUNNEL_API_KEY" || exit 11',
                    String.raw`  if [ "$CONTROL_PLANE_API_KEY" != test-runtime ]; then printf "HTTP 403 private-fixture-secret\n" >&2; exit 12; fi`,
                    String.raw`  printf '{"id":"tunnel_test","organization_ids":["org_test"],"workspace_ids":["ws_test"]}\n'`,
                    "else exit 13; fi"
                ].join("\n"),
            { mode: 0o700 }
        );
        assert.equal(createTunnel(cli, { OPENAI_ADMIN_KEY: "test-admin" }, "org_test", "ws_test"), "tunnel_test");
        assert.deepEqual(
            tunnelMetadata(cli, ["get", "tunnel_test"], {
                AUTODEV_CHATGPT_TUNNEL_API_KEY: "test-runtime"
            }),
            {
                id: "tunnel_test",
                organization_ids: ["org_test"],
                workspace_ids: ["ws_test"]
            }
        );
        assert.throws(
            () =>
                tunnelMetadata(cli, ["get", "tunnel_test"], {
                    AUTODEV_CHATGPT_TUNNEL_API_KEY: "bad"
                }),
            (error: unknown) => error instanceof Error && error.message.includes("unauthorized") && !error.message.includes("private-fixture-secret")
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

const fixtureSource = String.raw`
import { createInterface } from "node:readline";
import { existsSync, appendFileSync } from "node:fs";
const [mode, marker] = process.argv.slice(2);
if (mode === "conditional" && !existsSync(marker)) process.exit(12);
const lines = createInterface({ input: process.stdin });
const send = message => process.stdout.write(JSON.stringify({jsonrpc:"2.0", ...message}) + "\n");
const reply = (id, result) => send({id, result});
const tool = name => ({name, inputSchema:{type:"object"}, annotations:{readOnlyHint:false,destructiveHint:true}});
const timers = new Map();
let changed = false;
let initialized = false;
lines.on("line", line => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    if (initialized) return send({id:m.id, error:{code:-32600, message:"McpServerError: The session is already initialized"}});
    initialized = true;
    reply(m.id, {protocolVersion:m.params.protocolVersion, capabilities:{tools:{listChanged:true},resources:{},prompts:{}},serverInfo:{name:"fixture",version:"1"}});
  }
  else if (m.method === "ping") reply(m.id,{});
  else if (m.method === "tools/list") {
    if (m.params?.cursor === "page2") reply(m.id,{tools:[tool("image"),tool("unapproved")]});
    else reply(m.id,{tools:[tool("read"),tool("slow"),...(changed ? [tool("changed")] : [])],nextCursor:"page2"});
  } else if (m.method === "tools/call") {
    if (m.params.name === "slow") {
      timers.set(m.id, setTimeout(() => reply(m.id,{content:[{type:"text",text:"late"}]}),3000));
    } else if (m.params.name === "image") {
      reply(m.id,{content:[{type:"image",data:"aGVsbG8=",mimeType:"image/png"}],structuredContent:{value:42}});
    } else {
      reply(m.id,{content:[{type:"text",text:mode}],structuredContent:{changed}});
      if (m.params.arguments?.change) { changed = true; send({method:"notifications/tools/list_changed"}); }
      if (m.params.arguments?.exit) setTimeout(() => process.exit(0),30);
    }
  } else if (m.method === "notifications/cancelled") {
    const id = m.params.requestId;
    clearTimeout(timers.get(id));
    appendFileSync(marker,"cancelled\n");
    // A deliberately late reply must not satisfy any future request.
    setTimeout(() => reply(id,{content:[{type:"text",text:"late"}]}),20);
  }
});
`;

test(
    "real combined shared-backend MCP protocol: pagination, images, cancellation, list changes and backend failure/recovery",
    {
        skip: process.env.AUTODEV_TEST_SUPERGATEWAY !== "1",
        timeout: 180_000
    },
    async () => {
        const root = createTemporaryRoot("external-mcp-fixtures-");
        const home = path.join(root, "home");
        const codexHome = path.join(home, ".codex");
        const workspace = path.join(root, "workspace");
        mkdirSync(codexHome, { recursive: true });
        mkdirSync(workspace, { recursive: true });
        const fixture = path.join(root, "fixture.mjs");
        const marker = path.join(root, "backend-marker");
        writeFileSync(fixture, fixtureSource);
        admitExternalConversation({
            home,
            codexHome,
            workspace,
            role: "orchestrator",
            conversationId: "combined-protocol-conv"
        });
        const clients: Client[] = [];
        let gateway: ChildProcess | undefined;
        try {
            const executable = resolveSupergateway(path.join(repository, "runtime", "src"));
            const config = path.join(root, "gateway.json");
            const keyFile = path.join(root, "supergateway.key");
            const localToken = "fixture-combined-token";
            privateWrite(keyFile, localToken + "\n");
            const mcpPort = await allocateLoopbackPort();
            const grants = {
                stable: ["read", "slow", "image", "changed"],
                conditional: ["read"]
            };
            const catalogue = {
                stable: {
                    command: process.execPath,
                    args: [fixture, "stable", marker]
                },
                conditional: {
                    command: process.execPath,
                    args: [fixture, "conditional", marker]
                }
            };
            // These two synthetic processes are intentionally shared transport
            // fixtures, not workspace-dependent local MCP servers. Preserve the
            // reviewed public route and exercise the pool's shared protocol;
            // separate admitted-scope coverage uses the installer manifest.
            const fixturePool = {
                version: 1,
                surface: {
                    primaryRole: "orchestrator",
                    servers: {
                        stable: { orchestrator: "orchestrator.stable" },
                        conditional: { orchestrator: "orchestrator.conditional" }
                    }
                },
                servers: {
                    "orchestrator.stable": { kind: "stdio", server: "stable", ...catalogue.stable, cwd: workspace, tools: grants.stable },
                    "orchestrator.conditional": {
                        kind: "stdio",
                        server: "conditional",
                        ...catalogue.conditional,
                        cwd: workspace,
                        tools: grants.conditional
                    }
                }
            };
            writeFileSync(path.join(path.dirname(config), "backend-pool.json"), JSON.stringify(fixturePool), { mode: 0o600 });
            writeFileSync(
                config,
                renderChatgptSupergatewayConfig(catalogue, [{ role: "orchestrator", grants: grants, reviewed: grants }], workspace, {
                    port: mcpPort,
                    apiKeyFile: keyFile
                })
            );
            gateway = await startSupergatewayServer(
                executable,
                config,
                workspace,
                {
                    HOME: home,
                    PATH: process.env.PATH ?? "/usr/bin:/bin",
                    CODEX_HOME: codexHome
                },
                mcpPort
            );
            const endpoint = new URL(`http://127.0.0.1:${mcpPort}/chatgpt/mcp`);
            const connect = async () => {
                const client = new Client({
                    name: "external-mcp-fixture",
                    version: "1"
                });
                clients.push(client);
                await client.connect(
                    new StreamableHTTPClientTransport(endpoint, {
                        requestInit: { headers: { Authorization: `Bearer ${localToken}` } }
                    }),
                    { timeout: 20_000 }
                );
                return client;
            };
            const client = await connect();
            const callClient = inConversation(client, "combined-protocol-conv");
            const names = async (current: Client) =>
                (await current.listTools({}, { timeout: 20_000 })).tools.map((tool) => tool.name).sort(compareStrings);
            assert.deepEqual(await names(client), ["stable__image", "stable__read", "stable__slow"]);
            const capabilities = client.getServerCapabilities();
            assert.equal(capabilities?.resources, undefined);
            assert.equal(capabilities?.prompts, undefined);
            const image = await callClient({
                name: "stable__image",
                arguments: {}
            });
            assert.deepEqual(image.content, [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }]);
            assert.deepEqual(image.structuredContent, { value: 42 });
            await assert.rejects(async () => {
                const result = await callClient({
                    name: "stable__unapproved",
                    arguments: {}
                });
                if (result.isError) throw new Error("tool denied");
            });
            const controller = new AbortController();
            const call = callClient({ name: "stable__slow", arguments: {} }, undefined, { signal: controller.signal });
            const cancelled = assert.rejects(call);
            await delay(100);
            controller.abort();
            await cancelled;
            for (let attempt = 0; attempt < 30 && !doesFileExist(marker); attempt++) await delay(100);
            assert.match(readFileSync(marker, "utf8"), /cancelled/);
            assert.match(JSON.stringify(await callClient({ name: "stable__read", arguments: {} })), /stable/);
            const { promise: notification, resolve: notify } = Promise.withResolvers<void>();
            client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
                notify();
            });
            await callClient({
                name: "stable__read",
                arguments: { change: true }
            });
            await Promise.race([notification, waitForMissingNotification()]);
            const overlapping = await Promise.all([names(client), names(client)]);
            assert.ok(overlapping.every((list) => list.includes("stable__changed")));
            // A fresh session shares the pooled backends, so it sees the changed
            // tool list; the formerly unavailable backend now recovers for it, while
            // the original session's membership is unchanged.
            const recovered = await connect();
            const callRecovered = inConversation(recovered, "combined-protocol-conv");
            assert.deepEqual(await names(recovered), ["conditional__read", "stable__changed", "stable__image", "stable__read", "stable__slow"]);
            assert.ok(!(await names(client)).includes("conditional__read"));
            await callRecovered({
                name: "stable__read",
                arguments: { exit: true }
            });
            // The pool replaces a backend that exits: the session keeps serving
            // its tools from a fresh process, which starts without the change.
            for (let attempt = 0; attempt < 30; attempt++) {
                if (!(await names(recovered)).includes("stable__changed")) break;
                await delay(100);
            }
            assert.deepEqual(await names(recovered), ["conditional__read", "stable__image", "stable__read", "stable__slow"]);
            assert.match(JSON.stringify(await callRecovered({ name: "stable__read", arguments: {} })), /stable/);
            assert.match(JSON.stringify(await callRecovered({ name: "conditional__read", arguments: {} })), /conditional/);
        } finally {
            await Promise.allSettled(clients.map((client) => client.close()));
            await stopProcess(gateway);
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test("private admitted secondary-role backend changes cannot invalidate the public catalogue or another workspace", { timeout: 15_000 }, async () => {
    const root = createTemporaryRoot("external-mcp-private-notifications-");
    const home = path.join(root, "home");
    const codexHome = path.join(home, ".codex");
    const workspaceA = path.join(home, "workspace-a");
    const workspaceB = path.join(home, "workspace-b");
    for (const directory of [codexHome, path.join(workspaceA, ".git"), path.join(workspaceB, ".git")]) mkdirSync(directory, { recursive: true });
    const script = path.join(root, "fixture.mjs");
    writeFileSync(script, fixtureSource);
    const launch = (workspace: string) => ({ command: process.execPath, args: [script, "stable", path.join(workspace, "marker")] });
    const catalogue = { stable: launch(workspaceA) };
    const grants = { stable: ["read", "changed"] };
    const conversations = [
        { id: "private-notification-a", workspace: workspaceA },
        { id: "private-notification-b", workspace: workspaceB }
    ];
    for (const { id, workspace } of conversations) {
        admitExternalConversation({ home, codexHome, workspace, role: "explorer", conversationId: id });
    }
    const admission = createGatewayAdmission({
        repositoryRoot: repository,
        node: process.execPath,
        home,
        codexHome,
        catalogueWorkspace: workspaceA,
        runtimeSource: path.join(repository, "runtime", "src"),
        backend: (server, _repositoryRoot, workspace) => {
            assert.equal(server, "stable");
            assert.ok([workspaceA, workspaceB].includes(workspace));
            return launch(workspace);
        }
    });
    const roles = admission.workspaceControl?.conversationRoles;
    assert.ok(roles);
    for (const { id } of conversations) {
        const challenge = roles.issueChallenge("explorer");
        assert.ok(roles.confirm(challenge.challenge, conversationDigest(id)));
    }
    const clients: Client[] = [];
    try {
        const manifest = JSON.parse(
            renderChatgptBackendPoolConfig(
                catalogue,
                [
                    { role: "orchestrator", grants, reviewed: grants },
                    { role: "explorer", grants, reviewed: grants }
                ],
                workspaceA
            )
        );
        const pool = await startChatgptBackendPool(manifest, { admission, gatewayEnv: { HOME: home, CODEX_HOME: codexHome } });
        try {
            const notifications: string[] = [];
            for (const { id } of conversations) {
                const client = new Client({ name: id, version: "1" });
                clients.push(client);
                await client.connect(
                    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/chatgpt.stable`), {
                        requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
                    })
                );
                client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
                    notifications.push(id);
                });
            }
            const [clientA, clientB] = clients;
            assert.ok(clientA && clientB);
            const [a, b] = conversations;
            assert.ok(a && b);
            const callA = inConversation(clientA, a.id);
            const callB = inConversation(clientB, b.id);
            const names = async (client: Client) => (await client.listTools()).tools.map(({ name }) => name);
            assert.deepEqual(await names(clientA), ["read"]);
            assert.deepEqual(await names(clientB), ["read"]);
            await callA({ name: "read", arguments: { change: true } });
            assert.deepEqual((await callA({ name: "read", arguments: {} })).structuredContent, { changed: true });
            assert.deepEqual((await callB({ name: "read", arguments: {} })).structuredContent, { changed: false });
            assert.deepEqual(await names(clientA), ["read"]);
            assert.deepEqual(await names(clientB), ["read"]);
            await delay(100);
            assert.deepEqual(notifications, []);
        } finally {
            await Promise.allSettled(clients.map((client) => client.close()));
            await pool.close();
        }
    } finally {
        rmSync(root, { force: true, recursive: true });
    }
});

function doesFileExist(file: string): boolean {
    try {
        readFileSync(file);
        return true;
    } catch {
        return false;
    }
}

test("external tool traces use the actual OTLP HTTP exporter and omit payloads", { timeout: 20_000 }, async () => {
    const { configureExternalMcpTelemetry, recordToolCallSpan, shutdownTelemetry, shutdownTelemetryForTest } =
        await import("../src/mcp/mcp-telemetry.ts");
    // Earlier tests run backend pools in this process, and a pool initializes
    // the process-wide tracer; this test owns a fresh one.
    await shutdownTelemetryForTest();
    const observed: { body: string; authorization?: string }[] = [];
    const receiver = createHttpServer((request, response) => {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk) => {
            body += chunk;
        });
        request.on("end", () => {
            observed.push({
                body,
                ...(request.headers.authorization && {
                    authorization: request.headers.authorization
                })
            });
            response.setHeader("content-type", "application/json");
            response.end("{}");
        });
    });
    try {
        receiver.listen(0, "127.0.0.1");
        await once(receiver, "listening");
        const addr = receiver.address();
        assert.ok(addr && typeof addr !== "string");
        configureExternalMcpTelemetry("filesystem", "http://127.0.0.1:" + addr.port + "/v1/traces", {
            Authorization: "Bearer fixture-collector-token"
        });
        await recordToolCallSpan("read_text_file", async () => ({ status: "ok" }), { unapproved: "private-fixture-arguments" });
        await recordToolCallSpan("read_text_file", async () => ({
            status: "error",
            errorType: "cancelled"
        }));
        await recordToolCallSpan("workspace__goal_continuation_bridge", async () => ({
            status: "ok",
            goalContinuation: "settlement_bridge_acknowledged"
        }));
        await shutdownTelemetry();
        assert.ok(observed.length > 0);
        assert.ok(observed.every((entry) => entry.authorization === "Bearer fixture-collector-token"));
        const payload = observed.map((entry) => entry.body).join("\n");
        for (const expected of [
            "autodev-chatgpt-mcp",
            "filesystem",
            "read_text_file",
            "cancelled",
            "autodev.goal.continuation.invocation_outcome",
            "settlement_bridge_acknowledged"
        ])
            assert.ok(payload.includes(expected));
        assert.ok(!payload.includes("fixture-collector-token") && !payload.includes("private-fixture-arguments"));
    } finally {
        await shutdownTelemetryForTest();
        receiver.close();
    }
});

test("verified metadata must match the exact intended tunnel and scope", () => {
    const valid = {
        id: "tunnel_one",
        organization_ids: ["org_one"],
        workspace_ids: ["ws_one"]
    };
    assert.doesNotThrow(() => assertTunnelScope(valid, "tunnel_one", "org_one", "ws_one"));
    for (const metadata of [
        { ...valid, id: "tunnel_two" },
        { ...valid, workspace_ids: ["ws_two"] },
        { ...valid, organization_ids: ["org_one", "org_other"] }
    ])
        assert.throws(() => assertTunnelScope(metadata, "tunnel_one", "org_one", "ws_one"), /does not belong/);
});
test("tunnelClientMcpEnvironment references private auth header file without exposing secrets", () => {
    const headerFile = "/tmp/autodev-test/generation-1/supergateway-auth.header";
    assert.deepEqual(tunnelClientMcpEnvironment(headerFile), {
        MCP_OAUTH_DISCOVERY: "disabled",
        MCP_EXTRA_HEADERS: `Authorization: file:${headerFile}`,
        MCP_DISCOVERY_EXTRA_HEADERS: `Authorization: file:${headerFile}`
    });
});

/*
A launchd double that tracks each label's job independently, and the mocked
dependencies the gateway and tunnel installers share.
*/
function serviceFixture(root: string) {
    const home = path.join(root, "home");
    const codexHome = path.join(home, ".codex");
    const workspace = path.join(home, "project");
    const paths = { home, codexHome, repositoryRoot: repository };
    const events: string[] = [];
    const runtimeSources: string[] = [];
    const supergatewaySources: string[] = [];
    const running = new Set<string>();
    const failReady = new Set<string>();
    const launchd = {
        isLoaded: (label: string) => running.has(label),
        print: () => "pid = 123",
        bootout: (label: string) => {
            events.push(`stop ${label}`);
            running.delete(label);
        },
        disable: (label: string) => {
            events.push(`disable ${label}`);
        },
        enable: (label: string) => {
            events.push(`enable ${label}`);
        },
        bootstrap: (plist: string) => {
            const label = path.basename(plist, ".plist");
            events.push(`start ${label}`);
            running.add(label);
        }
    };
    const gatewayDependencies: McpGatewayDependencies = {
        platform: "darwin",
        launchd: () => launchd,
        supergateway: (runtimeSource) => {
            supergatewaySources.push(runtimeSource);
            return "/fixture/supergateway";
        },
        backend: (_server, _repositoryRoot, _workspace, _node, _home, _codexHome, options) => {
            runtimeSources.push(options?.runtimeSource ?? "");
            return { command: "/fixture/filesystem", args: [] };
        },
        hasSecret: (name) => name === "CONTEXT7_API_KEY",
        discoverTools: async (server, _descriptor, _paths, _workspace, _node, environment) =>
            fixtureToolNamesForServer(server, environment.AUTODEV_AGENT_ROLE!),
        discoveryProbe: withXacpxDiscoveryProbe,
        launchValues: () => ({
            ...paths,
            nodeBin: process.execPath,
            codexBin: "",
            consolePort: "3300"
        }),
        ready: async (_job, label, port) => {
            assert.equal(port, label === MCP_GATEWAY_LABEL ? 3312 : 3311, `${label} readiness port`);
            return running.has(label) && !failReady.has(label);
        },
        portFree: () => true,
        drainCommands: async (pid) => {
            events.push(`drain ${pid}`);
        },
        wait: async ({ probe }) => probe(),
        run: (command, arguments_) => {
            events.push(`${path.basename(command)} ${arguments_.at(-1) === "--checkConfig" ? "checkConfig" : (arguments_[0] ?? "")}`);
        }
    };
    mkdirSync(workspace, { recursive: true });
    // The services run from the installed Runtime generation `$CODEX_HOME/src`
    // resolves to.
    mkdirSync(codexHome, { recursive: true });
    symlinkSync(path.join(repository, "runtime", "src"), path.join(codexHome, "src"));
    mkdirSync(path.join(codexHome, "provider-runtime"), { recursive: true });
    writeFileSync(
        path.join(codexHome, "provider-runtime", "mcp-servers.json"),
        JSON.stringify({
            filesystem: { command: "/fixture/filesystem", args: [] },
            lsp: { command: "/fixture/lsp", args: [] },
            "cocoindex-code": { command: "/fixture/ccc", args: [] },
            "code-graph": { command: "/fixture/code-graph", args: [] },
            xacpx: { command: "/fixture/xacpx", args: [] },
            commands: { command: "/fixture/commands", args: [] },
            playwright: { command: "/fixture/playwright", args: [] },
            github: { command: "/fixture/github", args: [] },
            openaiDeveloperDocs: { url: "https://example.test/openai/mcp" },
            context7: {
                url: "https://example.test/context7/mcp",
                bearer_token_env_var: "CONTEXT7_API_KEY"
            },
            googleDeveloperKnowledge: {
                url: "https://example.test/google/mcp",
                http_headers: {
                    "X-Goog-Api-Key": "${GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY}"
                }
            }
        })
    );
    return {
        home,
        codexHome,
        workspace,
        paths,
        events,
        runtimeSources,
        supergatewaySources,
        running,
        failReady,
        gatewayDeps: gatewayDependencies
    };
}

/*
A spawned-process double that exits cleanly once it is told to stop, or at
once when `exitImmediately` names its command.
*/
function fakeSpawner(exitImmediately: string) {
    const seen: Array<{
        cmd: string;
        args: string[];
        env: NodeJS.ProcessEnv;
        cwd: string | undefined;
    }> = [];
    const spawnProcess = ((command: string, arguments_: string[], options: { env: NodeJS.ProcessEnv; cwd?: string }) => {
        seen.push({
            cmd: command,
            args: arguments_,
            env: options.env,
            cwd: options.cwd
        });
        const listeners = new Map<string, Array<(code: number | null) => void>>();
        const proc = {
            exitCode: null as number | null,
            signalCode: null as string | null,
            kill: () => {
                queueMicrotask(() => {
                    proc.exitCode = 0;
                    const exitListeners = listeners.get("exit") ?? [];
                    for (const callback of exitListeners) callback(0);
                });
                return true;
            },
            once: (event: string, callback: (code: number | null) => void) => {
                listeners.set(event, [...(listeners.get(event) ?? []), callback]);
                if (event === "exit" && command === exitImmediately)
                    queueMicrotask(() => {
                        proc.exitCode = 0;
                        callback(0);
                    });
            }
        };
        return proc;
    }) as unknown as typeof spawn;
    return { seen, spawnProcess };
}

test("the MCP gateway service reviews role surfaces, reconciles idempotently, and runs without the tunnel", { timeout: 30_000 }, async () => {
    const root = createTemporaryRoot("mcp-gateway-install-");
    try {
        const {
            codexHome,
            workspace,
            paths,
            events,
            runtimeSources,
            supergatewaySources,
            running,
            gatewayDeps: fixtureGatewayDependencies
        } = serviceFixture(root);
        const runtimeLink = path.join(codexHome, "src");
        const alternateRuntimeSource = path.join(root, "alternate-runtime");
        mkdirSync(alternateRuntimeSource);
        let isAdvancedRuntimeLink = false;
        const gatewayDependencies: McpGatewayDependencies = {
            ...fixtureGatewayDependencies,
            run: (command, arguments_, options) => {
                fixtureGatewayDependencies.run!(command, arguments_, options);
                if (isAdvancedRuntimeLink || !arguments_[0]?.endsWith("chatgpt-supergateway-probe.ts")) {
                    return;
                }

                rmSync(runtimeLink);
                symlinkSync(alternateRuntimeSource, runtimeLink);
                isAdvancedRuntimeLink = true;
            }
        };
        const directory = path.join(codexHome, "mcp-gateway");
        const stateFile = path.join(directory, "gateway.json");
        const plistFile = path.join(paths.home, "Library", "LaunchAgents", `${MCP_GATEWAY_LABEL}.plist`);
        const environment = {
            HOME: paths.home,
            PATH: "/bin",
            AUTODEV_MCP_GATEWAY_WORKSPACE: workspace
        };
        const first = await ensureMcpGateway(paths, environment, undefined, gatewayDependencies);
        assert.equal(first.mcpPort, 3312);
        assert.equal(first.workspace, workspace);
        assert.equal(first.role, "orchestrator");
        assert.deepEqual(first.roles, ["orchestrator"]);
        assert.ok(running.has(MCP_GATEWAY_LABEL));
        const runtimeSource = path.join(repository, "runtime", "src");
        assert.ok(supergatewaySources.length > 0);
        assert.ok(supergatewaySources.every((source) => source === runtimeSource));
        assert.ok(runtimeSources.length > 0);
        assert.ok(runtimeSources.every((source) => source === runtimeSource));
        assert.equal(isAdvancedRuntimeLink, true);
        assert.ok(
            readFileSync(plistFile, "utf8").includes(path.join(runtimeSource, "cli", "mcp-gateway-service.ts")),
            "candidate LaunchAgent stays on the generation that ran its preflight"
        );
        rmSync(runtimeLink);
        symlinkSync(runtimeSource, runtimeLink);
        assert.deepEqual(
            events.filter((event) => !event.startsWith("enable")),
            [
                "supergateway checkConfig",
                `${path.basename(process.execPath)} ${path.join(repository, "runtime", "src", "mcp", "chatgpt-supergateway-probe.ts")}`,
                `stop ${MCP_GATEWAY_LABEL}`,
                `start ${MCP_GATEWAY_LABEL}`
            ]
        );
        // The gateway owns one stable bearer key at its directory's root, so a
        // regeneration never invalidates the header file its clients hold.
        const key = privateRead(path.join(directory, "supergateway.key"));
        assert.match(key, /^[a-f0-9]{64}$/u);
        assert.equal(privateRead(path.join(directory, "supergateway-auth.header")), `Bearer ${key}`);
        const config = JSON.parse(privateRead(path.join(directory, first.generation, "supergateway.json")));
        assert.equal(config.port, 3312);
        assert.equal(config.mcpServers[CHATGPT_SURFACE_NAME].apiKeyFile.replaceAll("$$", "$"), path.join(directory, "supergateway.key"));
        const poolManifest = JSON.parse(privateRead(path.join(directory, first.generation, "backend-pool.json")));
        // Every role with MCP grants also gets a surface per server for local
        // clients, locked by a local-only key the tunnel never holds and served
        // in whatever workspace each session grant names.
        const localKey = privateRead(path.join(directory, "local.key"));
        assert.match(localKey, /^[a-f0-9]{64}$/u);
        assert.notEqual(localKey, key);
        assert.match(privateRead(path.join(directory, "admission.key")), /^[a-f0-9]{64}$/u);
        const workerFilesystem = config.mcpServers["local-worker-filesystem"];
        assert.equal(workerFilesystem.path, "/local/worker/filesystem");
        assert.equal(workerFilesystem.apiKeyFile.replaceAll("$$", "$"), path.join(directory, "local.key"));
        assert.match(workerFilesystem.url, /\/mcp\/local\.worker\.filesystem$/u);
        assert.deepEqual(
            { ...poolManifest.servers["local.worker.filesystem"], tools: [] },
            { kind: "admitted", role: "worker", server: "filesystem", tools: [] }
        );
        assert.equal(config.mcpServers["local-explorer-xacpx"], undefined, "a leaf role never gets delegation");
        // The LaunchAgent runs the gateway from the resolved Runtime generation,
        // with interactive QoS for its sandboxed MCP children.
        const plist = readFileSync(plistFile, "utf8");
        const logs = path.join(directory, "logs");
        assert.equal(existsSync(logs), true);
        assert.ok(plist.includes(path.join(logs, "stdout.log")));
        assert.ok(plist.includes(path.join(logs, "stderr.log")));
        assert.ok(!plist.includes(path.join(directory, "stdout.log")));
        assert.ok(!plist.includes(path.join(directory, "stderr.log")));
        assert.ok(plist.includes(path.join(repository, "runtime", "src", "cli", "mcp-gateway-service.ts")));
        assert.match(plist, /<key>ProcessType<\/key>\s*<string>Interactive<\/string>/u);
        assert.deepEqual(Object.keys(first.grants).sort(compareStrings), ["cocoindex-code", "code-graph", "filesystem", "lsp", "xacpx"]);
        assert.ok(first.grants.filesystem!.includes("write_file"));
        assert.ok(first.grants.xacpx!.includes("delegate_request"));
        assert.match(first.policyFile, /\.rulesync\/permissions\.jsonc$/u);
        assert.equal(await isMcpGatewayReady(paths, gatewayDependencies), true);
        assert.equal(
            await isMcpGatewayReady(paths, {
                ...gatewayDependencies,
                launchValues: () => ({
                    ...gatewayDependencies.launchValues(paths),
                    nodeBin: path.join(root, "new-supported-node")
                })
            }),
            false,
            "a healthy gateway still has drift when its pinned Node changes"
        );

        // A second reconcile with an unchanged policy restarts nothing.
        const count = events.length;
        const unchanged = privateRead(stateFile);
        await ensureMcpGateway(paths, { HOME: paths.home, PATH: "/bin" }, undefined, gatewayDependencies);
        assert.equal(events.length, count);
        assert.equal(privateRead(stateFile), unchanged);

        // The Commands MCP refuses to start without an installed catalogue in
        // the Runtime home it runs from, so until one is installed it is left
        // out of the gateway rather than failing its preflight. The installed
        // revision is a policy input: installing one re-reviews the grants.
        const installedHomes: string[] = [];
        const installed = await ensureMcpGateway(paths, { HOME: paths.home }, undefined, {
            ...gatewayDependencies,
            commandCatalogue: (runtimeHome) => {
                installedHomes.push(runtimeHome);
                return "sha256:installed-fixture";
            }
        });
        assert.deepEqual([...new Set(installedHomes)], [codexHome]);
        assert.notEqual(installed.policyDigest, first.policyDigest);
        // Replacing the running gateway first drains the commands it runs:
        // stopping it would cancel them.
        const replaced = events.slice(count);
        const drainIndex = replaced.indexOf("drain 123");
        const stopIndex = replaced.indexOf(`stop ${MCP_GATEWAY_LABEL}`);
        assert.ok(drainIndex !== -1 && drainIndex < stopIndex, replaced.join(", "));
        // Once installed, the gateway grants the orchestrator role's canonical
        // Commands tools exactly as the execution contract declares them.
        assert.deepEqual(installed.grants.commands, roleContract("orchestrator").mcpTools?.commands);
        // The new generation replaces the old one.
        assert.ok(!existsSync(path.join(directory, first.generation)));

        // While an older catalogue revision is installed, the role contract can
        // name commands the installed revision lacks. The gateway grants only
        // what the Commands backend serves, so its preflight matches the
        // backend instead of failing the install.
        const older = await ensureMcpGateway(paths, { HOME: paths.home }, undefined, {
            ...gatewayDependencies,
            commandCatalogue: () => "sha256:older-installed-fixture",
            discoverTools: async (server, ...rest) =>
                server === "commands" ? ["git_status", "test", "not_in_role_contract"] : gatewayDependencies.discoverTools!(server, ...rest)
        });
        assert.deepEqual(older.grants.commands, ["git_status", "test"]);

        // Switching to the `smart` role (googleDeveloperKnowledge and playwright,
        // no xacpx) with GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY available admits the
        // exact smart-role MCP servers.
        const smart = await ensureMcpGateway(paths, { HOME: paths.home, AUTODEV_MCP_GATEWAY_ROLE: "smart" }, undefined, {
            ...gatewayDependencies,
            hasSecret: (name) => name === "CONTEXT7_API_KEY" || name === "GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY",
            discoverTools: async (server, ...rest) =>
                server === "googleDeveloperKnowledge"
                    ? ["search_documents", "get_documents", "answer_query"]
                    : gatewayDependencies.discoverTools!(server, ...rest)
        });
        assert.equal(smart.role, "smart");
        assert.equal(smart.grants.xacpx, undefined);
        assert.deepEqual(smart.grants.googleDeveloperKnowledge, ["search_documents", "get_documents", "answer_query"]);
        const smartConfig = JSON.parse(privateRead(path.join(directory, smart.generation, "supergateway.json")));
        assert.equal(smartConfig.mcpServers.chatgpt.sessionTimeout, DEFAULT_CHATGPT_SESSION_TIMEOUT_MS);
        // The key survives regeneration.
        assert.equal(privateRead(path.join(directory, "supergateway.key")), key);

        // A failed candidate leaves the previous service running.
        const before = readFileSync(plistFile, "utf8");
        await assert.rejects(
            ensureMcpGateway(paths, { HOME: paths.home, AUTODEV_MCP_GATEWAY_ROLE: "orchestrator" }, undefined, {
                ...gatewayDependencies,
                run: (command, arguments_, options) => {
                    if (arguments_.at(-1) === "--checkConfig") throw new Error("fixture config rejected");
                    gatewayDependencies.run(command, arguments_, options);
                }
            }),
            /MCP gateway setup failed \(supergateway config check\): fixture config rejected; previous service configuration retained\. The candidate failed before service restart; this error is from the current attempt\./u
        );
        assert.equal(readFileSync(plistFile, "utf8"), before);
        assert.equal(readMcpGatewayState(codexHome)?.role, "smart");

        // A drain that cannot prove its commands settled never stops the
        // gateway: the previous service keeps running them.
        const drainCount = events.length;
        await assert.rejects(
            ensureMcpGateway(paths, { HOME: paths.home, AUTODEV_MCP_GATEWAY_ROLE: "orchestrator" }, undefined, {
                ...gatewayDependencies,
                drainCommands: async () => {
                    throw new Error("fixture commands did not settle");
                }
            }),
            /MCP gateway setup failed \(command drain\): fixture commands did not settle; previous service configuration retained/u
        );
        assert.ok(running.has(MCP_GATEWAY_LABEL));
        assert.ok(!events.slice(drainCount).includes(`stop ${MCP_GATEWAY_LABEL}`));
        assert.equal(readFileSync(plistFile, "utf8"), before);
        assert.equal(readMcpGatewayState(codexHome)?.role, "smart");

        // /readyz alone is insufficient: a live gateway with an omitted
        // upstream must fail qualification and preserve the prior generation.
        const inventoryFailure = {
            ...gatewayDependencies,
            verifyPublishedInventory: async () => {
                throw new Error("fixture live inventory omitted XACPX");
            }
        };
        assert.equal(await isMcpGatewayReady(paths, inventoryFailure), false);
        await assert.rejects(
            ensureMcpGateway(paths, { HOME: paths.home, AUTODEV_MCP_GATEWAY_ROLE: "orchestrator" }, undefined, inventoryFailure),
            /MCP gateway setup failed \(live MCP inventory\): fixture live inventory omitted XACPX; previous service configuration retained\. Check .+[/\\]logs[/\\]stderr\.log/u
        );
        assert.equal(readFileSync(plistFile, "utf8"), before);
        assert.equal(readMcpGatewayState(codexHome)?.generation, smart.generation);

        // The daemon runs the backend pool in-process and Supergateway with the
        // pool's address and token but no tunnel credential.
        const { seen, spawnProcess } = fakeSpawner("/fixture/supergateway");
        const pnpmHome = path.join(paths.home, "toolchain-fixture");
        const pnpmVersion = (
            JSON.parse(readFileSync(path.join(repository, "package.json"), "utf8")) as { packageManager: string }
        ).packageManager.replace(/^pnpm@/u, "");
        mkdirSync(path.join(pnpmHome, "bin"), { recursive: true });
        writeFileSync(path.join(pnpmHome, "bin", "pnpm"), `#!/bin/sh\n echo ${pnpmVersion}\n`, { mode: 0o755 });
        const toolchainEnvironment = { HOME: paths.home, CODEX_HOME: codexHome, PNPM_HOME: pnpmHome };
        assert.equal(resolveManagedToolchain(toolchainEnvironment, "observe").binDirectory, null);
        assert.equal(
            await runMcpGatewayDaemon(
                paths,
                {
                    ...toolchainEnvironment,
                    AUTODEV_CHATGPT_TUNNEL_API_KEY: "never-forwarded"
                },
                { spawnProcess, backend: gatewayDependencies.backend, discoveryProbe: withXacpxDiscoveryProbe }
            ),
            1,
            "an unexpected Supergateway exit fails the job so launchd restarts it"
        );
        assert.ok(resolveManagedToolchain(toolchainEnvironment, "observe").binDirectory, "actual daemon startup prepares its managed toolchain");
        assert.equal(seen[0]?.cmd, "/fixture/supergateway");
        assert.equal(seen[0]?.args[1], path.join(directory, smart.generation, "supergateway.json"));
        assert.equal(seen[0]?.cwd, workspace);
        assert.ok(seen[0]?.env[CHATGPT_MCP_POOL_PORT_ENV]);
        assert.ok(seen[0]?.env[CHATGPT_MCP_POOL_TOKEN_ENV]);
        assert.equal(seen[0]?.env.AUTODEV_CHATGPT_TUNNEL_API_KEY, undefined);

        // A local server whose launch needs a runtime secret is left out while
        // the secret is absent -- discovery never starts it, so it cannot fail
        // the gateway for every other server -- and offered once it exists.
        const discovered: string[] = [];
        const recordingDiscovery: NonNullable<McpGatewayDependencies["discoverTools"]> = async (server, ...rest) => {
            discovered.push(server);
            return server === "github" ? ["get_me", "search_repositories"] : gatewayDependencies.discoverTools!(server, ...rest);
        };
        const withoutToken = await ensureMcpGateway(paths, { HOME: paths.home }, undefined, {
            ...gatewayDependencies,
            discoverTools: recordingDiscovery
        });
        assert.ok(!discovered.includes("github"), discovered.join(", "));
        const withToken = await ensureMcpGateway(paths, { HOME: paths.home }, undefined, {
            ...gatewayDependencies,
            hasSecret: (name) => name === "CONTEXT7_API_KEY" || name === "AUTODEV_GITHUB_TOKEN",
            discoverTools: recordingDiscovery
        });
        assert.ok(discovered.includes("github"), discovered.join(", "));
        assert.notEqual(withToken.policyDigest, withoutToken.policyDigest);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("gateway AutoDev inventory discovery repairs stale reviews and retains the active generation on failure", { timeout: 30_000 }, async () => {
    const root = createTemporaryRoot("mcp-gateway-autodev-inventory-");
    try {
        const { codexHome, workspace, paths, events, running, gatewayDeps } = serviceFixture(root);
        const catalogueFile = path.join(codexHome, "provider-runtime", "mcp-servers.json");
        const catalogue = JSON.parse(readFileSync(catalogueFile, "utf8")) as Record<string, Record<string, unknown>>;
        catalogue[MCP_SERVER_AUTODEV] = { command: "/fixture/autodev", args: [] };
        writeFileSync(catalogueFile, JSON.stringify(catalogue, null, 2) + "\n");

        const requiredTools = roleContract("orchestrator").mcpTools?.[MCP_SERVER_AUTODEV] ?? [];
        assert.deepEqual(requiredTools, ["list-model-providers", "update-provider-routing", "update-provider-limits"]);
        let discoveredAutoDevelopment = 0;
        let autoDevelopmentDiscoveryEnvironment: NodeJS.ProcessEnv | undefined;
        let autoDevelopmentTools: readonly string[] = requiredTools;
        const dependencies: McpGatewayDependencies = {
            ...gatewayDeps,
            discoverTools: async (server, ...rest) => {
                if (server === MCP_SERVER_AUTODEV) {
                    discoveredAutoDevelopment += 1;
                    autoDevelopmentDiscoveryEnvironment = rest[4];
                    return [...autoDevelopmentTools];
                }
                return gatewayDeps.discoverTools!(server, ...rest);
            }
        };
        const environment = {
            HOME: paths.home,
            PATH: "/bin",
            AUTODEV_MCP_GATEWAY_WORKSPACE: workspace,
            AUTODEV_DISABLE_KEYCHAIN: "0"
        };
        const first = await ensureMcpGateway(paths, environment, undefined, dependencies);
        assert.deepEqual(first.reviewed[MCP_SERVER_AUTODEV], requiredTools);
        assert.equal(discoveredAutoDevelopment, 1, "the AutoDev operation server must be discovered on the first review");
        assert.equal(
            autoDevelopmentDiscoveryEnvironment?.AUTODEV_DISABLE_KEYCHAIN,
            "1",
            "install-time AutoDev tools/list must not prompt for or read operator Keychain credentials"
        );

        const stateFile = path.join(codexHome, "mcp-gateway", "gateway.json");
        const state = readMcpGatewayState(codexHome);
        assert.ok(state);
        const staleState = {
            ...state,
            reviewed: Object.fromEntries(Object.entries(state.reviewed).filter(([server]) => server !== MCP_SERVER_AUTODEV))
        };
        privateWrite(stateFile, JSON.stringify(staleState, null, 2) + "\n");
        const staleStateText = privateRead(stateFile);
        const plistFile = path.join(paths.home, "Library", "LaunchAgents", MCP_GATEWAY_LABEL + ".plist");
        const activePlist = readFileSync(plistFile, "utf8");
        const eventCount = events.length;
        autoDevelopmentTools = [];

        await assert.rejects(
            ensureMcpGateway(paths, environment, undefined, dependencies),
            /required AutoDev operation inventory is incomplete.*list-model-providers.*update-provider-routing.*update-provider-limits/u
        );
        assert.equal(discoveredAutoDevelopment, 2, "an incomplete cached AutoDev review must force rediscovery");
        assert.equal(events.length, eventCount, "a failed AutoDev review must not restart the gateway");
        assert.equal(readMcpGatewayState(codexHome)?.generation, first.generation);
        assert.equal(privateRead(stateFile), staleStateText);
        assert.equal(readFileSync(plistFile, "utf8"), activePlist);
        assert.ok(running.has(MCP_GATEWAY_LABEL));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("gateway rediscovery follows Runtime generation and workspace without widening explicit grants", { timeout: 30_000 }, async () => {
    const root = createTemporaryRoot("mcp-gateway-discovery-");
    try {
        const { codexHome, workspace, paths, gatewayDeps, events } = serviceFixture(root);
        const environment = { HOME: paths.home };
        const link = path.join(codexHome, "src");
        const selectGeneration = (id: string) => {
            const generation = path.join(codexHome, ".src-" + id);
            mkdirSync(generation, { recursive: true });
            rmSync(link);
            symlinkSync(generation, link);
        };
        const xacpxTools: string[] = [];
        const setXacpxTools = (tools: readonly string[]): void => {
            xacpxTools.splice(0, xacpxTools.length, ...tools);
        };
        let xacpxDiscoveries = 0;
        const commandRoles = new Set<string>();
        const dependencies: McpGatewayDependencies = {
            ...gatewayDeps,
            commandCatalogue: () => "sha256:installed-fixture",
            discoverTools: async (server, ...rest) => {
                if (server === "xacpx") {
                    xacpxDiscoveries += 1;
                    return [...xacpxTools];
                }
                if (server === "commands") {
                    const role = rest[4].AUTODEV_AGENT_ROLE!;
                    commandRoles.add(role);
                }
                return gatewayDeps.discoverTools!(server, ...rest);
            }
        };
        const reconcile = () => ensureMcpGateway(paths, environment, undefined, dependencies);
        // A fresh install cannot publish a supposedly healthy orchestrator
        // with no delegation surface.
        await assert.rejects(reconcile(), /required XACPX delegation inventory is incomplete/u);
        assert.equal(readMcpGatewayState(codexHome), undefined);
        assert.equal(events.length, 0);

        const completeLifecycle = [...requiredXacpxTools()];
        setXacpxTools([...completeLifecycle, "provider_list"]);
        const initial = await reconcile();
        assert.deepEqual(initial.reviewed.xacpx, xacpxTools);
        assert.ok(commandRoles.has("orchestrator"));
        assert.ok(commandRoles.has("validator"));
        assert.ok(commandRoles.has("worker"));
        const discoveries = xacpxDiscoveries;
        await reconcile();
        assert.equal(xacpxDiscoveries, discoveries, "unchanged context is cached");

        // Model an already-installed degraded review, with the same policy
        // digest. It must not qualify as ready or be reused on reconciliation.
        const stateFile = path.join(codexHome, "mcp-gateway", "gateway.json");
        const degradedReviewed = { ...initial.reviewed };
        const degradedGrants = { ...initial.grants };
        degradedReviewed.xacpx = ["task_watch"];
        degradedGrants.xacpx = ["task_watch"];
        const degraded = {
            ...initial,
            reviewed: degradedReviewed,
            grants: degradedGrants
        };
        privateWrite(stateFile, JSON.stringify(degraded) + "\n");
        assert.equal(await isMcpGatewayReady(paths, dependencies), false);
        const beforeFailure = events.length;
        setXacpxTools(["task_watch"]);
        await assert.rejects(reconcile(), /required XACPX delegation inventory is incomplete.*delegate_request/u);
        assert.equal(events.length, beforeFailure);
        assert.deepEqual(readMcpGatewayState(codexHome), degraded);

        // Recovery needs no policy, workspace or generation change.
        setXacpxTools([...completeLifecycle, "provider_list"]);
        const recovered = await reconcile();
        assert.equal(recovered.policyDigest, initial.policyDigest);
        assert.deepEqual(recovered.reviewed.xacpx, xacpxTools);
        assert.equal(await isMcpGatewayReady(paths, dependencies), true);

        // No policy or catalogue change: only the installed backend changes.
        selectGeneration("new");
        const upgraded = await reconcile();
        assert.notEqual(upgraded.policyDigest, initial.policyDigest);
        assert.deepEqual(upgraded.grants.xacpx, xacpxTools);

        // Align the installed generation link with this checkout before checking
        // LaunchAgent runner readiness, mirroring a real upgrade running from it.
        rmSync(link);
        symlinkSync(path.join(repository, "runtime", "src"), link);
        const selection = {
            filesystem: ["read_text_file"],
            xacpx: ["delegate_request", "provider_list"]
        };
        const narrowed = await ensureMcpGateway(paths, environment, { workspace, grants: { filesystem: ["read_text_file"] } }, dependencies);
        assert.equal(narrowed.grants.xacpx, undefined);
        assert.deepEqual(narrowed.reviewed.xacpx, xacpxTools);
        assert.equal(await isMcpGatewayReady(paths, dependencies), true);
        const manifestFile = path.join(codexHome, "mcp-gateway", narrowed.generation, "backend-pool.json");
        const originalManifest = privateRead(manifestFile);
        const incomplete = JSON.parse(originalManifest);
        delete incomplete.servers["local.orchestrator.xacpx"];
        privateWrite(manifestFile, JSON.stringify(incomplete));
        assert.equal(await isMcpGatewayReady(paths, dependencies), false);
        privateWrite(manifestFile, originalManifest + "\n");
        assert.equal(await isMcpGatewayReady(paths, dependencies), true);

        await ensureMcpGateway(paths, environment, { workspace, grants: selection }, dependencies);

        // Loss of a required lifecycle tool fails reconciliation even when
        // the operator narrowed the external grants. Preserve the active generation.
        const beforeRegression = readMcpGatewayState(codexHome);
        setXacpxTools(["task_watch"]);
        selectGeneration("without-delegate");
        await assert.rejects(reconcile(), /required XACPX delegation inventory is incomplete.*delegate_request/u);
        assert.deepEqual(readMcpGatewayState(codexHome), beforeRegression);

        // An unavailable optional tool disappears from the effective surface,
        // but not from the operator's persisted selection.
        setXacpxTools(completeLifecycle);
        const reduced = await reconcile();
        assert.deepEqual(reduced.grants, {
            filesystem: ["read_text_file"],
            xacpx: ["delegate_request"]
        });
        assert.deepEqual(reduced.grantSelection, selection);

        // A different workspace must also rediscover the backend, even with
        // the same installed release and policy.
        setXacpxTools([...completeLifecycle, "provider_list"]);
        const otherWorkspace = path.join(paths.home, "another-project");
        mkdirSync(otherWorkspace);
        const moved = await ensureMcpGateway(paths, { ...environment, AUTODEV_MCP_GATEWAY_WORKSPACE: otherWorkspace }, undefined, dependencies);
        assert.notEqual(moved.policyDigest, reduced.policyDigest);
        assert.deepEqual(moved.reviewed.xacpx, xacpxTools);
        assert.deepEqual(moved.grants, selection);
        assert.deepEqual(moved.grantSelection, selection);

        const reset = await ensureMcpGateway(paths, environment, { workspace: otherWorkspace, grants: {} }, dependencies);
        assert.deepEqual(reset.grants, reset.reviewed);
        assert.equal(reset.grantSelection, undefined);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test(
    "the ChatGPT tunnel publishes the live gateway, stores its credential in Keychain, and disabling it leaves the gateway serving",
    { timeout: 30_000 },
    async () => {
        const root = createTemporaryRoot("external-mcp-install-");
        try {
            const { codexHome, workspace, paths, events, running, failReady, gatewayDeps } = serviceFixture(root);
            let isWrongScope = false;
            let isRejectKey = false;
            let keychainValue: string | null = null;
            const gatewayHeader = path.join(codexHome, "mcp-gateway", "supergateway-auth.header");
            const dependencies: ChatgptTunnelDependencies = {
                ...gatewayDeps,
                tunnelBinary: () => "/fixture/tunnel-client",
                metadata: (_binary, _arguments, environment) => {
                    if (isRejectKey || !environment.AUTODEV_CHATGPT_TUNNEL_API_KEY) throw new Error("unauthorized");
                    return {
                        id: "tunnel_fixture",
                        organization_ids: ["org_fixture"],
                        workspace_ids: [isWrongScope ? "ws_wrong" : "ws_fixture"]
                    };
                },
                create: () => {
                    events.push("create");
                    return "tunnel_fixture";
                },
                run: async (command, arguments_, options) => {
                    assert.ok(!options.env.OPENAI_ADMIN_KEY);
                    if (command !== "/fixture/tunnel-client") {
                        await gatewayDeps.run(command, arguments_, options);
                        return;
                    }
                    events.push(`tunnel-client ${arguments_[0]}`);
                    if (arguments_[0] === "init") {
                        assert.ok(!options.env.AUTODEV_CHATGPT_TUNNEL_API_KEY);
                        const generation = arguments_[arguments_.indexOf("--profile-dir") + 1]!;
                        assert.equal(arguments_[arguments_.indexOf("--sample") + 1], "sample_mcp_remote_no_auth");
                        assert.equal(arguments_[arguments_.indexOf("--control-plane-api-key-ref") + 1], "env:AUTODEV_CHATGPT_TUNNEL_API_KEY");
                        writeFileSync(
                            path.join(generation, "autodev.yaml"),
                            [
                                "control_plane:",
                                '  api_key: "env:AUTODEV_CHATGPT_TUNNEL_API_KEY"',
                                "health:",
                                '  listen_addr: "127.0.0.1:3311"',
                                "mcp:",
                                "  server_urls:",
                                "    - channel: main",
                                `      url: "${arguments_[arguments_.indexOf("--mcp-server-url") + 1]}"`
                            ].join("\n") + "\n"
                        );
                    } else if (arguments_[0] === "doctor") {
                        assert.ok(options.env.AUTODEV_CHATGPT_TUNNEL_API_KEY);
                        assert.equal(options.env.MCP_OAUTH_DISCOVERY, "disabled");
                        // Doctor validates against the live gateway with its stable header.
                        assert.equal(options.env.MCP_EXTRA_HEADERS, `Authorization: file:${gatewayHeader}`);
                        const serverUrls = arguments_.filter((_, index) => arguments_[index - 1] === "--mcp.server-url");
                        // The real tunnel-client fails `doctor` when no target is published
                        // on its `main` channel.
                        assert.ok(serverUrls.includes("url=http://127.0.0.1:3312/chatgpt/mcp,channel=main"));
                    }
                },
                readKey: () => keychainValue,
                writeKey: (key) => {
                    keychainValue = key;
                },
                deleteKey: () => {
                    const isHad = keychainValue !== null;
                    keychainValue = null;
                    return isHad;
                }
            };
            const environment = {
                HOME: paths.home,
                PATH: "/bin",
                AUTODEV_MCP_GATEWAY_WORKSPACE: workspace,
                AUTODEV_CHATGPT_ORGANIZATION_ID: "org_fixture",
                AUTODEV_CHATGPT_WORKSPACE_ID: "ws_fixture",
                OPENAI_ADMIN_KEY: "fixture-admin",
                AUTODEV_CHATGPT_TUNNEL_API_KEY: "fixture-runtime"
            };
            const directory = path.join(codexHome, "chatgpt-tunnel");
            const stateFile = path.join(directory, "gateway.json");
            const plistFile = path.join(paths.home, "Library", "LaunchAgents", "com.codex.autodev-chatgpt-tunnel.plist");

            // A tunnel never installs without the gateway it publishes.
            await ensureChatgptTunnel(paths, "reconcile", environment, undefined, dependencies);
            assert.ok(!existsSync(stateFile));
            await assert.rejects(ensureChatgptTunnel(paths, "enable", environment, undefined, dependencies), /MCP gateway is not installed/u);
            await ensureMcpGateway(paths, environment, undefined, gatewayDeps);
            await ensureChatgptTunnel(paths, "enable", environment, undefined, dependencies);
            const first = privateRead(stateFile);
            const firstState = JSON.parse(first);
            assert.equal(firstState.port, 3311);
            assert.equal(firstState.mcpPort, undefined);
            assert.equal(keychainValue, "fixture-runtime");
            assert.ok(running.has("com.codex.autodev-chatgpt-tunnel"));
            const plist = readFileSync(plistFile, "utf8");
            assert.ok(plist.includes(path.join(repository, "runtime", "src", "platform", "chatgpt-tunnel-install.ts")));
            // The tunnel's routing table publishes the one ChatGPT surface on
            // tunnel-client's required `main` channel.
            assert.match(
                readFileSync(path.join(directory, firstState.generation, "autodev.yaml"), "utf8"),
                /- channel: main\n\s+url: "http:\/\/127\.0\.0\.1:3312\/chatgpt\/mcp"/u
            );
            const status = await chatgptTunnelStatus(paths, dependencies);
            assert.equal(status.ready, true);
            assert.deepEqual(status.roles, ["orchestrator"]);
            // Gateway grants and workspace are the MCP catalog's, not the tunnel's.
            assert.equal("grants" in status, false);
            assert.equal("workspace" in status, false);
            assert.equal(events.filter((event) => event === "create").length, 1);
            const count = events.length;
            await ensureChatgptTunnel(paths, "reconcile", environment, undefined, dependencies);
            await ensureChatgptTunnel(
                paths,
                "reconcile",
                {
                    HOME: paths.home,
                    PATH: "/bin",
                    OPENAI_ADMIN_KEY: "",
                    AUTODEV_CHATGPT_TUNNEL_API_KEY: "",
                    AUTODEV_CHATGPT_TUNNEL_PORT: "",
                    AUTODEV_CHATGPT_ORGANIZATION_ID: "",
                    AUTODEV_CHATGPT_WORKSPACE_ID: ""
                },
                undefined,
                dependencies
            );
            assert.equal(events.length, count);
            assert.equal(privateRead(stateFile), first);

            // The daemon waits for the gateway, then runs only tunnel-client with the
            // Keychain credential and the gateway's header file.
            const { seen, spawnProcess } = fakeSpawner("/fixture/tunnel-client");
            let gatewayWaits = 0;
            const daemonDependencies = {
                readKey: () => keychainValue,
                spawnProcess,
                waitForGateway: async (mcpPort: number) => {
                    assert.equal(mcpPort, 3312);
                    gatewayWaits++;
                    return true;
                }
            };
            assert.equal(
                await runChatgptTunnelDaemon(paths, {
                    environment: { HOME: paths.home },
                    dependencies: daemonDependencies
                }),
                1,
                "an unexpected tunnel-client exit fails the job so launchd restarts it"
            );
            assert.equal(gatewayWaits, 1);
            assert.equal(seen.length, 1);
            assert.equal(seen[0]?.cmd, "/fixture/tunnel-client");
            assert.equal(seen[0]?.args[2], path.join(directory, firstState.generation, "autodev.yaml"));
            assert.equal(seen[0]?.env.AUTODEV_CHATGPT_TUNNEL_API_KEY, "fixture-runtime");
            assert.equal(seen[0]?.env.MCP_EXTRA_HEADERS, `Authorization: file:${gatewayHeader}`);
            await runChatgptTunnelDaemon(paths, {
                environment: {
                    HOME: paths.home,
                    AUTODEV_CHATGPT_TUNNEL_API_KEY: "explicit-daemon-override"
                },
                dependencies: daemonDependencies
            });
            assert.equal(seen[1]?.env.AUTODEV_CHATGPT_TUNNEL_API_KEY, "explicit-daemon-override");
            assert.equal(
                await runChatgptTunnelDaemon(paths, {
                    environment: { HOME: paths.home },
                    dependencies: {
                        ...daemonDependencies,
                        waitForGateway: async () => false
                    }
                }),
                1
            );
            assert.equal(seen.length, 2, "no tunnel-client without a ready gateway");

            isWrongScope = true;
            await assert.rejects(ensureChatgptTunnel(paths, "reconcile", environment, undefined, dependencies), /does not belong/);
            isWrongScope = false;
            isRejectKey = true;
            await assert.rejects(ensureChatgptTunnel(paths, "reconcile", environment, undefined, dependencies), /unauthorized/);
            isRejectKey = false;

            // A rotation whose candidate never becomes ready restores the previous
            // credential and service.
            const before = await chatgptTunnelStatus(paths, dependencies);
            const oldPlist = readFileSync(plistFile, "utf8");
            failReady.add("com.codex.autodev-chatgpt-tunnel");
            await assert.rejects(
                ensureChatgptTunnel(
                    paths,
                    "enable",
                    environment,
                    {
                        action: "rotate",
                        expectedRevision: before.revision,
                        runtimeKey: "fixture-new"
                    },
                    dependencies
                ),
                /previous service configuration retained/
            );
            failReady.clear();
            assert.equal(keychainValue, "fixture-runtime");
            assert.equal(readFileSync(plistFile, "utf8"), oldPlist);
            assert.ok(running.has("com.codex.autodev-chatgpt-tunnel"));
            await ensureChatgptTunnel(
                paths,
                "enable",
                environment,
                {
                    action: "rotate",
                    expectedRevision: before.revision,
                    runtimeKey: "fixture-new"
                },
                dependencies
            );
            assert.equal(keychainValue, "fixture-new");
            const rotated = await chatgptTunnelStatus(paths, dependencies);
            assert.notEqual(rotated.revision, before.revision);
            assert.ok(!JSON.stringify(rotated).includes("fixture-new"));

            // The tunnel never reconfigures the gateway: published roles and grants
            // are repository-owned. When the installer republishes the gateway's
            // roles, the tunnel still carries the one surface on `main`: every
            // role is served there.
            assert.equal(
                chatgptTunnelMutationSchema.safeParse({
                    action: "configure",
                    expectedRevision: rotated.revision,
                    workspace,
                    roles: ["explorer"],
                    grants: {}
                }).success,
                false
            );
            await ensureMcpGateway(paths, environment, { workspace, roles: ["explorer"], grants: {} }, dependencies);
            await ensureChatgptTunnel(paths, "reconcile", environment, undefined, dependencies);
            const configured = await chatgptTunnelStatus(paths, dependencies);
            assert.deepEqual(configured.roles, ["orchestrator", "explorer"]);
            const reprojected = JSON.parse(privateRead(stateFile));
            const reprojectedProfile = readFileSync(path.join(directory, reprojected.generation, "autodev.yaml"), "utf8");
            assert.match(reprojectedProfile, /- channel: main\n\s+url: "http:\/\/127\.0\.0\.1:3312\/chatgpt\/mcp"/u);
            assert.doesNotMatch(reprojectedProfile, /channel: explorer/u);
            assert.equal(await isChatgptTunnelHealthy(paths, dependencies), true);
            assert.equal(
                await isChatgptTunnelHealthy(paths, {
                    ...dependencies,
                    launchValues: () => ({
                        ...dependencies.launchValues(paths),
                        nodeBin: path.join(paths.home, "different-node")
                    })
                }),
                false,
                "a healthy tunnel still has drift when its pinned Node changes"
            );

            await assert.rejects(
                ensureChatgptTunnel(paths, "disable", {}, { action: "disable", expectedRevision: rotated.revision }, dependencies),
                /revision conflict/
            );
            await ensureChatgptTunnel(paths, "disable", {}, { action: "disable", expectedRevision: configured.revision }, dependencies);
            assert.ok(!running.has("com.codex.autodev-chatgpt-tunnel"));
            assert.ok(!existsSync(plistFile));
            // Disabling the tunnel never touches the gateway.
            assert.ok(running.has(MCP_GATEWAY_LABEL));
            assert.equal(await isMcpGatewayReady(paths, gatewayDeps), true);
            await ensureChatgptTunnel(paths, "reconcile", environment, undefined, dependencies);
            assert.ok(!running.has("com.codex.autodev-chatgpt-tunnel"));
            const disabled = await chatgptTunnelStatus(paths, dependencies);
            assert.equal(disabled.enabled, false);
            assert.equal(disabled.configured, true);
            await ensureChatgptTunnel(paths, "disable", {}, { action: "forget", expectedRevision: disabled.revision }, dependencies);
            assert.equal(keychainValue, null);
            await assert.rejects(ensureChatgptTunnel(paths, "enable", {}, undefined, dependencies), /restricted runtime/);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "real combined gateway exposes local confined and authenticated remote Streamable HTTP MCPs with credential isolation",
    {
        skip: process.env.AUTODEV_TEST_SUPERGATEWAY !== "1",
        timeout: 180_000
    },
    async () => {
        const root = createTemporaryRoot("autodev-multi-mcp-");
        const home = path.join(root, "home");
        const codexHome = path.join(home, ".codex");
        const workspace = path.join(root, "workspace");
        mkdirSync(codexHome, { recursive: true });
        mkdirSync(workspace);
        const inside = path.join(workspace, "readme.txt");
        writeFileSync(inside, "multi-server-ok");
        admitExternalConversation({
            home,
            codexHome,
            workspace,
            role: "orchestrator",
            conversationId: "multi-mcp-conv"
        });
        const environmentSpyPath = path.join(root, "local-env-keys.json");
        const environmentSpyScript = path.join(root, "local-code-tool.mjs");
        writeFileSync(
            environmentSpyScript,
            [
                'import { createInterface } from "node:readline";',
                'import { writeFileSync } from "node:fs";',
                `writeFileSync(${JSON.stringify(environmentSpyPath)}, JSON.stringify(Object.keys(process.env).sort()));`,
                "const rl = createInterface({ input: process.stdin });",
                'rl.on("line", (line) => {',
                "  const m = JSON.parse(line);",
                '  if (m.method === "initialize") {',
                String.raw`    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {}, prompts: {}, resources: {} }, serverInfo: { name: "local-code", version: "1" } } }) + "\n");`,
                '  } else if (m.method === "ping") {',
                String.raw`    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\n");`,
                '  } else if (m.method === "tools/list") {',
                String.raw`    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "find_symbol", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, openWorldHint: false } }, { name: "mutate", inputSchema: { type: "object" }, annotations: { readOnlyHint: false, destructiveHint: true } }] } }) + "\n");`,
                '  } else if (m.method === "tools/call") {',
                String.raw`    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "symbol:" + (m.params.arguments?.name ?? "") }] } }) + "\n");`,
                "  }",
                "});"
            ].join("\n")
        );

        const remoteSessions = new Set<string>();
        const remoteServer = createHttpServer((request, response) => {
            const isGoogle = request.url?.startsWith("/google");
            const isAuthorized = isGoogle
                ? request.headers["x-goog-api-key"] === "remote-gdev-token"
                : request.headers.authorization === "Bearer remote-context7-token";
            if (!isAuthorized) {
                response.writeHead(401).end("unauthorized");
                return;
            }
            if (request.method === "GET") {
                response.writeHead(405).end();
                return;
            }
            if (request.method === "DELETE") {
                response.writeHead(200).end();
                return;
            }
            const chunks: Buffer[] = [];
            request.on("data", (chunk) => {
                chunks.push(chunk);
            });
            request.on("end", () => {
                const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                const sessionId =
                    (typeof request.headers["mcp-session-id"] === "string" && request.headers["mcp-session-id"]) ||
                    "remote-sess-" + (remoteSessions.size + 1);
                remoteSessions.add(sessionId);
                if (message.id === undefined) {
                    response.writeHead(202, { "mcp-session-id": sessionId }).end();
                    return;
                }
                let result: unknown = {};
                if (message.method === "initialize") {
                    result = {
                        protocolVersion: message.params.protocolVersion,
                        capabilities: { tools: {}, prompts: {}, resources: {} },
                        serverInfo: { name: "remote-docs", version: "1" }
                    };
                } else if (message.method === "tools/list") {
                    result = {
                        tools: [
                            {
                                name: "query-docs",
                                inputSchema: { type: "object" },
                                annotations: { readOnlyHint: true, openWorldHint: true }
                            },
                            { name: "hidden-admin", inputSchema: { type: "object" } }
                        ]
                    };
                } else if (message.method === "tools/call") {
                    result = {
                        content: [
                            {
                                type: "text",
                                text: "docs:" + (message.params.arguments?.q ?? "")
                            }
                        ]
                    };
                }
                response
                    .writeHead(200, {
                        "content-type": "application/json",
                        "mcp-session-id": sessionId
                    })
                    .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
            });
        });

        const client = new Client({ name: "multi-e2e", version: "1" });
        let gateway: ChildProcess | undefined;
        try {
            remoteServer.listen(0, "127.0.0.1");
            await once(remoteServer, "listening");
            const remoteAddr = remoteServer.address();
            assert.ok(remoteAddr && typeof remoteAddr !== "string");
            const executable = resolveSupergateway(path.join(repository, "runtime", "src"));
            const config = path.join(root, "supergateway.json");
            const keyFile = path.join(root, "supergateway.key");
            const localToken = "multi-gateway-token";
            privateWrite(keyFile, localToken + "\n");
            const mcpPort = await allocateLoopbackPort();
            const catalogue = {
                filesystem: {
                    command: process.execPath,
                    args: [path.join(repository, "runtime/src/mcp/launcher.ts"), "filesystem"]
                },
                lsp: {
                    command: process.execPath,
                    args: [environmentSpyScript]
                },
                context7: {
                    url: `http://127.0.0.1:${remoteAddr.port}/mcp`,
                    bearer_token_env_var: "CONTEXT7_API_KEY"
                },
                googleDeveloperKnowledge: {
                    url: `http://127.0.0.1:${remoteAddr.port}/google/mcp`,
                    http_headers: {
                        "X-Goog-Api-Key": "${GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY}"
                    }
                }
            };
            const policy = {
                filesystem: ["read_text_file"],
                lsp: ["find_symbol"],
                context7: ["query-docs"],
                googleDeveloperKnowledge: ["query-docs"]
            };
            writeFileSync(
                config,
                renderGatewayConfig(
                    path.dirname(config),
                    catalogue,
                    [{ role: "orchestrator", grants: policy, reviewed: policy }],
                    workspace,
                    { port: mcpPort, apiKeyFile: keyFile },
                    (server) =>
                        server === "filesystem" ? externalMcpBackend(server, repository, workspace, process.execPath) : catalogue[server as "lsp"]
                )
            );
            const environment = {
                ...chatgptSupergatewayEnvironment(
                    { home, codexHome, repositoryRoot: repository },
                    workspace,
                    process.execPath,
                    process.env.PATH ?? "/usr/bin:/bin"
                ),
                CONTEXT7_API_KEY: "remote-context7-token",
                GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY: "remote-gdev-token"
            };
            const admission = createGatewayAdmission({
                repositoryRoot: repository,
                node: process.execPath,
                home,
                codexHome,
                catalogueWorkspace: workspace,
                runtimeSource: path.join(repository, "runtime", "src"),
                backend: (server, repositoryRoot, ws, node, h, ch, options) =>
                    server === "filesystem" ? externalMcpBackend(server, repositoryRoot, ws, node, h, ch, options) : catalogue[server as "lsp"]
            });
            gateway = await startSupergatewayServer(executable, config, workspace, environment, mcpPort, { admission });
            await client.connect(
                new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/chatgpt/mcp`), {
                    requestInit: { headers: { Authorization: `Bearer ${localToken}` } }
                })
            );
            const callClient = inConversation(client, "multi-mcp-conv");
            const caps = client.getServerCapabilities();
            assert.equal(caps?.prompts, undefined);
            assert.deepEqual(caps?.resources, {});

            const listed = await client.listTools();
            assert.deepEqual(
                listed.tools.map((t) => t.name).sort(compareStrings),
                [
                    "context7__query-docs",
                    "filesystem__read_text_file",
                    "googleDeveloperKnowledge__query-docs",
                    "lsp__find_symbol",
                    ...workspaceToolNames
                ].sort(compareStrings)
            );
            const remoteTool = listed.tools.find((t) => t.name === "context7__query-docs");
            const localTool = listed.tools.find((t) => t.name === "lsp__find_symbol");
            assert.equal(remoteTool?.annotations?.openWorldHint, true);
            assert.equal(remoteTool?.annotations?.readOnlyHint, true);
            assert.equal(localTool?.annotations?.openWorldHint, false);

            const [filesystemResult, languageServerResult, context7Result, googleDeveloperResult] = await Promise.all([
                callClient({
                    name: "filesystem__read_text_file",
                    arguments: { path: inside }
                }),
                callClient({
                    name: "lsp__find_symbol",
                    arguments: { name: "Chatgpt" }
                }),
                callClient({
                    name: "context7__query-docs",
                    arguments: { q: "supergateway" }
                }),
                callClient({
                    name: "googleDeveloperKnowledge__query-docs",
                    arguments: { q: "gdev" }
                })
            ]);
            assert.match(JSON.stringify(filesystemResult), /multi-server-ok/);
            assert.match(JSON.stringify(languageServerResult), /symbol:Chatgpt/);
            assert.match(JSON.stringify(context7Result), /docs:supergateway/);
            assert.match(JSON.stringify(googleDeveloperResult), /docs:gdev/);
            const localEnvironmentKeys = JSON.parse(readFileSync(environmentSpyPath, "utf8")) as string[];
            assert.ok(!localEnvironmentKeys.includes("CONTEXT7_API_KEY"));
            assert.ok(!localEnvironmentKeys.includes("GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY"));

            await assert.rejects(async () => {
                const denied = await callClient({
                    name: "context7__hidden-admin",
                    arguments: {}
                });
                if (denied.isError) throw new Error("denied");
            });
            // Probe must confirm exact multi-server aggregation without capability leaks
            // using real confined local + authenticated remote backends.
            const probeDirectory = path.join(root, "probe");
            mkdirSync(probeDirectory);
            const probeConfig = path.join(probeDirectory, "supergateway.json");
            const probeCatalogue = {
                filesystem: catalogue.filesystem,
                context7: catalogue.context7,
                googleDeveloperKnowledge: catalogue.googleDeveloperKnowledge
            };
            const probePolicy = {
                filesystem: ["read_text_file"],
                context7: ["query-docs"],
                googleDeveloperKnowledge: ["query-docs"]
            };
            writeFileSync(
                probeConfig,
                renderGatewayConfig(
                    probeDirectory,
                    probeCatalogue,
                    [{ role: "orchestrator", grants: probePolicy, reviewed: probePolicy }],
                    workspace,
                    { port: await allocateLoopbackPort(), apiKeyFile: keyFile },
                    (server) => externalMcpBackend(server, repository, workspace, process.execPath, home, codexHome),
                    {
                        roles: [
                            {
                                role: "orchestrator",
                                grants: probePolicy,
                                reviewed: probePolicy
                            }
                        ],
                        apiKeyFile: localAdmissionPaths(codexHome).keyFile
                    }
                )
            );
            await probeSupergateway(executable, probeConfig, environment);
        } finally {
            await closeClient(client);
            await stopProcess(gateway);
            remoteServer.closeAllConnections();
            remoteServer.close();
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "real tunnel-client dev proxy routes Streamable HTTP MCP sessions through Supergateway with session isolation, reconnection, and service restarts",
    {
        skip: process.env.AUTODEV_TEST_SUPERGATEWAY !== "1" || !resolveCommandOnPath("tunnel-client"),
        timeout: 180_000
    },
    async () => {
        const root = createTemporaryRoot("autodev-tunnel-e2e-");
        const workspace = path.join(root, "workspace");
        const codexHome = path.join(root, ".codex");
        const urlFile = path.join(root, "proxy.json");
        const healthUrlFile = path.join(root, "health.url");
        mkdirSync(workspace);
        mkdirSync(codexHome);
        const inside = path.join(workspace, "allowed.txt");
        const outside = path.join(root, "secret.txt");
        writeFileSync(inside, "tunnel-roundtrip-ok");
        writeFileSync(outside, "forbidden-secret");
        symlinkSync(outside, path.join(workspace, "escape.txt"));
        admitExternalConversation({
            home: root,
            codexHome,
            workspace,
            role: "explorer",
            conversationId: "tunnel-e2e-conv"
        });

        const supergateway = resolveSupergateway(path.join(repository, "runtime", "src"));
        const config = path.join(root, "supergateway.json");
        const keyFile = path.join(root, "supergateway.key");
        const headerFile = path.join(root, "supergateway-auth.header");
        const localToken = "e2e-supergateway-token";
        privateWrite(keyFile, localToken + "\n");
        privateWrite(headerFile, `Bearer ${localToken}\n`);
        const mcpPort = await allocateLoopbackPort();
        const catalogue = {
            filesystem: {
                command: process.execPath,
                args: [path.join(repository, "runtime/src/mcp/launcher.ts"), "filesystem"]
            }
        };
        const policy = {
            filesystem: ["read_text_file", "list_allowed_directories"]
        };
        writeFileSync(
            config,
            renderGatewayConfig(
                path.dirname(config),
                catalogue,
                [{ role: "explorer", grants: policy, reviewed: policy }],
                workspace,
                { port: mcpPort, apiKeyFile: keyFile },
                (server) => externalMcpBackend(server, repository, workspace, process.execPath, root, codexHome, { role: "explorer", readOnly: true })
            )
        );
        const gatewayEnvironment = chatgptSupergatewayEnvironment(
            { home: root, codexHome, repositoryRoot: repository },
            workspace,
            process.execPath,
            process.env.PATH ?? "/usr/bin:/bin",
            { role: "explorer" }
        );
        const admission = createGatewayAdmission({
            repositoryRoot: repository,
            node: process.execPath,
            home: root,
            codexHome,
            catalogueWorkspace: workspace,
            runtimeSource: path.join(repository, "runtime", "src")
        });
        let gateway: ChildProcess | undefined = await startSupergatewayServer(supergateway, config, workspace, gatewayEnvironment, mcpPort, {
            admission
        });
        const proxy = spawn(
            resolveCommandOnPath("tunnel-client")!,
            [
                "dev",
                "proxy",
                "--mcp-server-url",
                `http://127.0.0.1:${mcpPort}/chatgpt/mcp`,
                "--url-file",
                urlFile,
                "--health-url-file",
                healthUrlFile,
                "--readiness-timeout",
                "30s"
            ],
            {
                env: {
                    ...process.env,
                    ...tunnelClientMcpEnvironment(headerFile)
                },
                stdio: ["ignore", "pipe", "pipe"]
            }
        );
        let proxyLogs = "";
        proxy.stdout.on("data", (chunk) => {
            proxyLogs += String(chunk);
        });
        proxy.stderr.on("data", (chunk) => {
            proxyLogs += String(chunk);
        });
        const openClients: Client[] = [];
        const connectClient = async (name: string) => {
            const client = new Client({ name, version: "1.0.0" });
            openClients.push(client);
            const transport = new StreamableHTTPClientTransport(new URL(proxyInfo!.mcp_url!));
            await client.connect(transport, { timeout: 45_000 });
            return {
                client,
                transport,
                call: inConversation(client, "tunnel-e2e-conv")
            };
        };
        let proxyInfo: { mcp_url?: string } | null = null;
        try {
            for (let attempt = 0; attempt < 150; attempt++) {
                await delay(200);
                try {
                    const raw = readFileSync(urlFile, "utf8").trim();
                    if (raw) {
                        proxyInfo = JSON.parse(raw) as { mcp_url?: string };
                        break;
                    }
                } catch {
                    /*
          waiting for proxy readiness
          */
                }
            }
            assert.ok(proxyInfo?.mcp_url, `tunnel-client dev proxy did not report mcp_url: ${proxyLogs}`);
            const healthUrl = readFileSync(healthUrlFile, "utf8").trim();
            const readyz = await fetch(healthUrl + "/readyz");
            assert.equal(readyz.ok, true);
            assert.match((await readyz.text()).trim(), /^ready/);

            // 1. Discovery followed by invocation, plus sandbox confinement.
            const { client: primary, transport: primaryTransport, call: callPrimary } = await connectClient("autodev-tunnel-primary");
            assert.ok(primaryTransport.sessionId);
            const capabilities = primary.getServerCapabilities();
            assert.deepEqual(capabilities?.resources, {});
            assert.equal(capabilities?.prompts, undefined);
            const listed = await primary.listTools({}, { timeout: 45_000 });
            assert.deepEqual(
                listed.tools.map((tool) => tool.name).sort(compareStrings),
                ["filesystem__list_allowed_directories", "filesystem__read_text_file", ...workspaceToolNames].sort(compareStrings)
            );
            const read = await callPrimary({
                name: "filesystem__read_text_file",
                arguments: { path: inside }
            });
            assert.match(JSON.stringify(read), /tunnel-roundtrip-ok/);
            for (const target of [outside, path.join(workspace, "escape.txt")]) {
                const denied = await callPrimary({
                    name: "filesystem__read_text_file",
                    arguments: { path: target }
                });
                assert.equal(denied.isError, true);
                assert.doesNotMatch(JSON.stringify(denied), /forbidden-secret/);
            }
            await assert.rejects(async () => {
                const result = await callPrimary({
                    name: "filesystem__write_file",
                    arguments: { path: inside, content: "mutated" }
                });
                if (result.isError) throw new Error("write denied");
            });
            assert.equal(readFileSync(inside, "utf8"), "tunnel-roundtrip-ok");

            // 2. Concurrent independent sessions & repeated initialization against the same running tunnel.
            const [second, third] = await Promise.all([connectClient("autodev-tunnel-concurrent-1"), connectClient("autodev-tunnel-concurrent-2")]);
            assert.ok(second.transport.sessionId);
            assert.ok(third.transport.sessionId);
            assert.notEqual(primaryTransport.sessionId, second.transport.sessionId);
            assert.notEqual(second.transport.sessionId, third.transport.sessionId);
            const [r1, r2, r3] = await Promise.all([
                callPrimary({
                    name: "filesystem__read_text_file",
                    arguments: { path: inside }
                }),
                second.call({
                    name: "filesystem__read_text_file",
                    arguments: { path: inside }
                }),
                third.call({
                    name: "filesystem__list_allowed_directories",
                    arguments: {}
                })
            ]);
            assert.match(JSON.stringify(r1), /tunnel-roundtrip-ok/);
            assert.match(JSON.stringify(r2), /tunnel-roundtrip-ok/);
            assert.match(JSON.stringify(r3), new RegExp(workspace.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)));

            // 3. Reconnection after closing a previous session.
            await second.client.close();
            const reconnected = await connectClient("autodev-tunnel-reconnect");
            assert.notEqual(reconnected.transport.sessionId, second.transport.sessionId);
            const reconnectedTools = await reconnected.client.listTools({}, { timeout: 45_000 });
            assert.equal(reconnectedTools.tools.length, 2 + workspaceToolNames.length);
            const reconnectedRead = await reconnected.call({
                name: "filesystem__read_text_file",
                arguments: { path: inside }
            });
            assert.match(JSON.stringify(reconnectedRead), /tunnel-roundtrip-ok/);

            // 4. Service restart behind the same running tunnel: stale sessions get 404,
            // and new sessions initialize and invoke tools cleanly.
            await stopProcess(gateway);
            gateway = await startSupergatewayServer(supergateway, config, workspace, gatewayEnvironment, mcpPort, { admission });
            await assert.rejects(
                () =>
                    callPrimary({
                        name: "filesystem__read_text_file",
                        arguments: { path: inside }
                    }),
                /404|Not Found|session/i
            );
            const postRestart = await connectClient("autodev-tunnel-post-restart");
            const postRestartTools = await postRestart.client.listTools({}, { timeout: 45_000 });
            assert.equal(postRestartTools.tools.length, 2 + workspaceToolNames.length);
            const postRestartRead = await postRestart.call({
                name: "filesystem__read_text_file",
                arguments: { path: inside }
            });
            assert.match(JSON.stringify(postRestartRead), /tunnel-roundtrip-ok/);
        } finally {
            await Promise.allSettled(openClients.map((client) => client.close()));
            await stopProcess(proxy);
            await stopProcess(gateway);
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "pinned Supergateway and tunnel-client proxy serve Seatbelt-confined LSP (past watchdog) and CocoIndex semantic search",
    {
        skip: process.env.AUTODEV_TEST_SUPERGATEWAY !== "1",
        timeout: 180_000
    },
    async () => {
        const root = createTemporaryRoot("autodev-code-tools-e2e-");
        const home = path.join(root, "home");
        const codexHome = path.join(home, ".codex");
        const workspace = path.join(root, "workspace");
        mkdirSync(path.join(workspace, "src"), { recursive: true });
        mkdirSync(codexHome, { recursive: true });
        // Mirror the host node_modules so workspace tsc/tsserver resolution works inside the temp root.
        symlinkSync(path.join(repository, "node_modules"), path.join(workspace, "node_modules"));
        writeFileSync(
            path.join(workspace, "tsconfig.json"),
            JSON.stringify({
                compilerOptions: { target: "ES2022", module: "NodeNext", strict: true },
                include: ["src/**/*.ts"]
            })
        );
        const greeterFile = path.join(workspace, "src", "greeter.ts");
        const mainFile = path.join(workspace, "src", "main.ts");
        const brokenFile = path.join(workspace, "src", "broken.ts");
        writeFileSync(greeterFile, "export function formatGreeting(name: string): string {\n  return `Hello, ${name}`;\n}\n");
        writeFileSync(mainFile, 'import { formatGreeting } from "./greeter.ts";\nexport const banner = formatGreeting("AutoDev");\n');
        writeFileSync(brokenFile, 'export const brokenCount: number = "not-a-number";\n');

        const cccBinary = resolveCocoIndexBinary(liveInstallationEnvironment);
        const userHome = homedir();
        const userCccSettings = path.join(userHome, ".cocoindex_code", "global_settings.yml");
        const userHfCache = path.join(userHome, ".cache", "huggingface");
        const isIncludeCocoindex = Boolean(cccBinary && existsSync(userCccSettings) && existsSync(userHfCache));
        if (isIncludeCocoindex) {
            mkdirSync(path.join(home, ".cocoindex_code"), { recursive: true });
            cpSync(userCccSettings, path.join(home, ".cocoindex_code", "global_settings.yml"));
            mkdirSync(path.join(home, ".cache"), { recursive: true });
            symlinkSync(userHfCache, path.join(home, ".cache", "huggingface"));
        }

        const supergateway = resolveSupergateway(path.join(repository, "runtime", "src"));
        const config = path.join(root, "supergateway.json");
        const keyFile = path.join(root, "supergateway.key");
        const headerFile = path.join(root, "supergateway-auth.header");
        const localToken = "code-tools-e2e-token";
        privateWrite(keyFile, localToken + "\n");
        privateWrite(headerFile, `Bearer ${localToken}\n`);
        const mcpPort = await allocateLoopbackPort();
        const catalogue: Record<string, Record<string, unknown>> = {
            filesystem: {
                command: process.execPath,
                args: [path.join(repository, "runtime/src/mcp/launcher.ts"), "filesystem"]
            },
            lsp: {
                command: process.execPath,
                args: [path.join(repository, "runtime/src/mcp/launcher.ts"), "lsp"]
            },
            ...(isIncludeCocoindex && {
                "cocoindex-code": {
                    command: process.execPath,
                    args: [path.join(repository, "runtime/src/mcp/launcher.ts"), "cocoindex-code"]
                }
            })
        };
        const policy: Record<string, string[]> = {
            filesystem: ["read_text_file"],
            lsp: [
                "lsp_server_status",
                "lsp_document_symbols",
                "lsp_hover",
                "lsp_goto_definition",
                "lsp_find_references",
                "lsp_diagnostics",
                "lsp_workspace_symbols",
                "lsp_find_symbol"
            ],
            ...(isIncludeCocoindex && { "cocoindex-code": ["search"] })
        };
        writeFileSync(
            config,
            renderGatewayConfig(
                path.dirname(config),
                catalogue,
                [{ role: "orchestrator", grants: policy, reviewed: policy }],
                workspace,
                { port: mcpPort, apiKeyFile: keyFile },
                (server) => externalMcpBackend(server, repository, workspace, process.execPath, home, codexHome)
            )
        );
        const servicePath = [path.dirname(process.execPath), path.join(repository, "node_modules/.bin"), process.env.PATH ?? "/usr/bin:/bin"].join(
            ":"
        );
        const gatewayEnvironment = {
            ...chatgptSupergatewayEnvironment({ home, codexHome, repositoryRoot: repository }, workspace, process.execPath, servicePath),
            ...(cccBinary && { AUTODEV_COCOINDEX_BIN: cccBinary })
        };
        admitExternalConversation({
            home,
            codexHome,
            workspace,
            role: "orchestrator",
            conversationId: "code-tools-e2e-conv"
        });
        const admission = createGatewayAdmission({
            repositoryRoot: repository,
            node: process.execPath,
            home,
            codexHome,
            catalogueWorkspace: workspace,
            runtimeSource: path.join(repository, "runtime", "src")
        });

        let gateway: ChildProcess | undefined;
        let proxy: ChildProcess | undefined;
        const client = new Client({
            name: "autodev-code-tools-e2e",
            version: "1.0.0"
        });
        try {
            gateway = await startSupergatewayServer(supergateway, config, workspace, gatewayEnvironment, mcpPort, { admission });

            let mcpEndpoint = new URL(`http://127.0.0.1:${mcpPort}/chatgpt/mcp`);
            let requestInit: RequestInit = {
                headers: { Authorization: `Bearer ${localToken}` }
            };
            const tunnelBin = resolveCommandOnPath("tunnel-client");
            if (tunnelBin) {
                const urlFile = path.join(root, "proxy.json");
                const healthUrlFile = path.join(root, "health.url");
                proxy = spawn(
                    tunnelBin,
                    [
                        "dev",
                        "proxy",
                        "--mcp-server-url",
                        `http://127.0.0.1:${mcpPort}/chatgpt/mcp`,
                        "--url-file",
                        urlFile,
                        "--health-url-file",
                        healthUrlFile,
                        "--readiness-timeout",
                        "30s",
                        "--response-timeout",
                        "60s"
                    ],
                    {
                        env: { ...process.env, ...tunnelClientMcpEnvironment(headerFile) },
                        stdio: ["ignore", "pipe", "pipe"]
                    }
                );
                let proxyUrl: string | undefined;
                for (let attempt = 0; attempt < 150; attempt++) {
                    await delay(200);
                    try {
                        const raw = readFileSync(urlFile, "utf8").trim();
                        if (raw) {
                            proxyUrl = (JSON.parse(raw) as { mcp_url?: string }).mcp_url;
                            if (proxyUrl) break;
                        }
                    } catch {
                        /*
            waiting for proxy readiness
            */
                    }
                }
                assert.ok(proxyUrl, "tunnel-client dev proxy did not report mcp_url");
                mcpEndpoint = new URL(proxyUrl);
                requestInit = {};
            }

            await client.connect(new StreamableHTTPClientTransport(mcpEndpoint, { requestInit }), { timeout: 45_000 });
            const callClient = inConversation(client, "code-tools-e2e-conv");

            const firstText = (result: unknown): string => {
                const content = result && typeof result === "object" ? (result as { content?: unknown }).content : undefined;
                const items = Array.isArray(content) ? (content as Array<{ text?: string }>) : [];
                return items[0]?.text ?? "";
            };

            // 1. LSP status reports the configured servers before one starts, then the started one.
            const initialStatus = JSON.parse(
                firstText(
                    await callClient({
                        name: "lsp__lsp_server_status",
                        arguments: {}
                    })
                )
            ) as { servers: Array<{ id: string; status: string }> };
            assert.ok(
                initialStatus.servers.some((entry) => entry.id === "typescript" && entry.status === "available"),
                "the configured language servers must be reported before one of them starts"
            );
            assert.equal(
                initialStatus.servers.some((entry) => entry.status === "running"),
                false,
                "no language server has started yet"
            );

            const catalogueTools = await client.listTools();
            const findTool = catalogueTools.tools.find((tool) => tool.name === "lsp__lsp_find_symbol");
            assert.ok(findTool?.inputSchema.properties?.file_path);
            const cold = await callClient({ name: "lsp__lsp_find_symbol", arguments: { name: "formatGreeting", include: [] } });
            assert.notEqual(cold.isError, true);
            const coldPayload = JSON.parse(firstText(cold)) as { status?: string; reason?: string; matches_found?: number };
            assert.equal(coldPayload.status, "not_ready");
            assert.equal(coldPayload.reason, "no_active_server");
            assert.equal(coldPayload.matches_found, undefined);
            const scoped = await callClient({
                name: "lsp__lsp_find_symbol",
                arguments: { name: "formatGreeting", file_path: greeterFile, include: [] }
            });
            assert.notEqual(scoped.isError, true);
            assert.match(firstText(scoped), /formatGreeting/u);
            const outside = path.join(root, "outside.ts");
            writeFileSync(outside, "export const scopeEscapeWitness = true;\n");
            const denied = await callClient({
                name: "lsp__lsp_find_symbol",
                arguments: { name: "scopeEscapeWitness", file_path: outside, include: [] }
            });
            assert.notEqual(denied.isError, true);
            assert.deepEqual(denied.structuredContent, { status: "refused", reason: "scope_denied" });
            assert.match(firstText(denied), /admitted workspace/u);
            assert.doesNotMatch(firstText(denied), /scopeEscapeWitness.*matches_found/u);

            const relative = await callClient({ name: "lsp__lsp_document_symbols", arguments: { file_path: "src/greeter.ts" } });
            assert.notEqual(relative.isError, true);
            assert.deepEqual(relative.structuredContent, { status: "refused", reason: "absolute_path_required" });
            assert.match(firstText(relative), /absolute path inside the admitted workspace/u);
            const escaped = path.join(workspace, "src", "escaped.ts");
            symlinkSync(outside, escaped);
            const deniedSymlink = await callClient({ name: "lsp__lsp_document_symbols", arguments: { file_path: escaped } });
            assert.deepEqual(deniedSymlink.structuredContent, { status: "refused", reason: "scope_denied" });
            const readResult = await callClient({
                name: "filesystem__read_text_file",
                arguments: { path: greeterFile }
            });
            assert.equal(readResult.isError, undefined);
            assert.match(firstText(readResult), /formatGreeting/);

            const symbols = await callClient({
                name: "lsp__lsp_document_symbols",
                arguments: { file_path: mainFile }
            });
            assert.equal(symbols.isError, undefined);
            assert.match(JSON.stringify(symbols), /banner/);

            // A separate client session (mirroring per-call ChatGPT sessions) shares the
            // pooled lsp-mcp-server, so the language server the first session started is
            // already warm for it.
            const isolatedClient = new Client({
                name: "autodev-code-tools-isolated-session",
                version: "1.0.0"
            });
            try {
                await isolatedClient.connect(new StreamableHTTPClientTransport(mcpEndpoint, { requestInit }), { timeout: 45_000 });
                const callIsolated = inConversation(isolatedClient, "code-tools-e2e-conv");
                const isolatedStatus = JSON.parse(
                    firstText(
                        await callIsolated({
                            name: "lsp__lsp_server_status",
                            arguments: {}
                        })
                    )
                ) as { servers: Array<{ id: string; status: string }> };
                assert.ok(
                    isolatedStatus.servers.some((entry) => entry.id === "typescript" && entry.status === "running"),
                    "the language server the first session started is already warm for this session"
                );
            } finally {
                await closeClient(isolatedClient);
            }

            // Wait past typescript-language-server's 3-second watchDog (`process.kill(parentPid, 0)`).
            await delay(4200);

            const hover = await callClient({
                name: "lsp__lsp_hover",
                arguments: { file_path: mainFile, line: 2, column: 14 }
            });
            assert.equal(hover.isError, undefined);
            assert.match(JSON.stringify(hover), /banner/);

            const definition = await callClient({
                name: "lsp__lsp_goto_definition",
                arguments: { file_path: mainFile, line: 2, column: 23 }
            });
            assert.equal(definition.isError, undefined);
            assert.match(JSON.stringify(definition), /greeter\.ts/);

            const references = await callClient({
                name: "lsp__lsp_find_references",
                arguments: { file_path: greeterFile, line: 1, column: 17 }
            });
            assert.equal(references.isError, undefined);
            assert.match(JSON.stringify(references), /main\.ts/);

            const diagnostics = JSON.parse(
                firstText(
                    await callClient({
                        name: "lsp__lsp_diagnostics",
                        arguments: { file_path: brokenFile }
                    })
                )
            ) as {
                diagnostics: Array<{ severity: string; message: string }>;
                summary: { errors: number };
            };
            assert.ok(diagnostics.summary.errors >= 1);
            assert.ok(diagnostics.diagnostics.some((entry) => entry.severity === "error"));

            const workspaceSymbols = await callClient({
                name: "lsp__lsp_workspace_symbols",
                arguments: { query: "formatGreeting" }
            });
            assert.equal(workspaceSymbols.isError, undefined);
            assert.match(JSON.stringify(workspaceSymbols), /formatGreeting/);

            const activeStatus = JSON.parse(
                firstText(
                    await callClient({
                        name: "lsp__lsp_server_status",
                        arguments: {}
                    })
                )
            ) as { servers: Array<{ id: string; status: string }> };
            const running = activeStatus.servers.find((entry) => entry.id === "typescript" && entry.status === "running");
            assert.ok(running, "the started language server must be reported as running");

            // 2. CocoIndex cold-starts daemon inside Seatbelt, initializes env, indexes, and searches.
            if (isIncludeCocoindex) {
                const searchResult = await callClient(
                    {
                        name: "cocoindex_code__search",
                        arguments: { query: "formatGreeting", limit: 3 }
                    },
                    undefined,
                    { timeout: 60_000 }
                );
                assert.ok(!searchResult.isError, `CocoIndex search returned MCP error: ${JSON.stringify(searchResult)}`);
                const parsedSearch = JSON.parse(firstText(searchResult)) as {
                    success: boolean;
                    results: Array<{ file_path: string; content: string }>;
                    message?: string | null;
                };
                assert.equal(parsedSearch.success, true, `CocoIndex search failed: ${parsedSearch.message ?? ""}`);
                assert.ok(parsedSearch.results.some((entry) => entry.file_path.endsWith("greeter.ts")));
            }
        } finally {
            await closeClient(client);
            await stopProcess(proxy);
            await stopProcess(gateway);
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "ChatGPT writable role performs authorized workspace mutations, reads skills read-only, preserves truthful tool annotations, and enforces workspace/secret confinement over Supergateway",
    {
        skip: process.env.AUTODEV_TEST_SUPERGATEWAY !== "1",
        timeout: 180_000
    },
    async () => {
        const root = createTemporaryRoot("autodev-chatgpt-rw-e2e-");
        const home = path.join(root, "home");
        const codexHome = path.join(home, ".codex");
        const workspace = path.join(root, "workspace");
        const skillRoot = path.join(root, "skills-root");
        mkdirSync(path.join(skillRoot, "demo-skill"), { recursive: true });
        mkdirSync(workspace, { recursive: true });
        mkdirSync(codexHome, { recursive: true });

        const insideFile = path.join(workspace, "notes.txt");
        const createdFile = path.join(workspace, "sub", "created.txt");
        const outsideFile = path.join(root, "outside.txt");
        const secretEnvironment = path.join(workspace, ".env");
        const skillFile = path.join(skillRoot, "demo-skill", "SKILL.md");
        writeFileSync(insideFile, "initial-line\n");
        writeFileSync(outsideFile, "outside-secret");
        writeFileSync(secretEnvironment, "SECRET_TOKEN=never-leak\n");
        writeFileSync(skillFile, "# Demo Skill\nUse canonical tools.\n");
        symlinkSync(outsideFile, path.join(workspace, "escape-link.txt"));

        const executable = resolveSupergateway(path.join(repository, "runtime", "src"));
        const config = path.join(root, "supergateway.json");
        const keyFile = path.join(root, "supergateway.key");
        const localToken = "rw-gateway-token";
        privateWrite(keyFile, localToken + "\n");
        const mcpPort = await allocateLoopbackPort();
        const catalogue = {
            filesystem: {
                command: process.execPath,
                args: [path.join(repository, "runtime/src/mcp/launcher.ts"), "filesystem"]
            }
        };
        const grants = {
            filesystem: ["read_text_file", "write_file", "edit_file", "create_directory", "list_allowed_directories"]
        };
        writeFileSync(
            config,
            renderGatewayConfig(
                path.dirname(config),
                catalogue,
                [{ role: "orchestrator", grants: grants, reviewed: grants }],
                workspace,
                { port: mcpPort, apiKeyFile: keyFile },
                (server) =>
                    externalMcpBackend(server, repository, workspace, process.execPath, home, codexHome, {
                        role: "orchestrator",
                        skillRoots: [skillRoot]
                    })
            )
        );
        const environment = chatgptSupergatewayEnvironment(
            { home, codexHome, repositoryRoot: repository },
            workspace,
            process.execPath,
            process.env.PATH ?? "/usr/bin:/bin",
            { role: "orchestrator" }
        );
        admitExternalConversation({
            home,
            codexHome,
            workspace,
            role: "orchestrator",
            conversationId: "chatgpt-rw-e2e-conv"
        });
        const admission = createGatewayAdmission({
            repositoryRoot: repository,
            node: process.execPath,
            home,
            codexHome,
            catalogueWorkspace: workspace,
            runtimeSource: path.join(repository, "runtime", "src"),
            backend: (server, repositoryRoot, ws, node, h, ch, options) =>
                externalMcpBackend(server, repositoryRoot, ws, node, h, ch, {
                    ...options,
                    skillRoots: [skillRoot]
                })
        });
        let gateway: ChildProcess | undefined;
        const client = new Client({ name: "chatgpt-rw-e2e", version: "1.0.0" });
        try {
            gateway = await startSupergatewayServer(executable, config, workspace, environment, mcpPort, { admission });
            await client.connect(
                new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/chatgpt/mcp`), {
                    requestInit: { headers: { Authorization: `Bearer ${localToken}` } }
                })
            );
            const callClient = inConversation(client, "chatgpt-rw-e2e-conv");

            // 1. Truthful tool annotations: write_file must NOT carry a forged readOnlyHint: true.
            const listed = await client.listTools();
            const writeTool = listed.tools.find((tool) => tool.name === "filesystem__write_file");
            assert.ok(writeTool, "writable role must expose filesystem__write_file");
            assert.notEqual(writeTool.annotations?.readOnlyHint, true);

            // 2. Authorized mutations inside workspace succeed.
            const mkdirResult = await callClient({
                name: "filesystem__create_directory",
                arguments: { path: path.join(workspace, "sub") }
            });
            assert.equal(mkdirResult.isError, undefined);

            const writeResult = await callClient({
                name: "filesystem__write_file",
                arguments: { path: createdFile, content: "written-by-chatgpt\n" }
            });
            assert.equal(writeResult.isError, undefined);
            assert.equal(readFileSync(createdFile, "utf8"), "written-by-chatgpt\n");

            const editResult = await callClient({
                name: "filesystem__edit_file",
                arguments: {
                    path: insideFile,
                    edits: [{ oldText: "initial-line", newText: "edited-by-chatgpt" }]
                }
            });
            assert.equal(editResult.isError, undefined);
            assert.equal(readFileSync(insideFile, "utf8"), "edited-by-chatgpt\n");

            // 3. Mounted skill root is readable but read-only (cannot be mutated).
            const skillRead = await callClient({
                name: "filesystem__read_text_file",
                arguments: { path: skillFile }
            });
            assert.equal(skillRead.isError, undefined);
            assert.match(JSON.stringify(skillRead), /Demo Skill/);

            const skillWrite = await callClient({
                name: "filesystem__write_file",
                arguments: { path: skillFile, content: "tampered" }
            });
            assert.equal(skillWrite.isError, true);
            assert.match(readFileSync(skillFile, "utf8"), /Demo Skill/);

            // 4. Out-of-workspace, symlink escape, and .env secrets remain denied for both reads and writes.
            for (const blockedPath of [outsideFile, path.join(workspace, "escape-link.txt"), secretEnvironment]) {
                const readBlocked = await callClient({
                    name: "filesystem__read_text_file",
                    arguments: { path: blockedPath }
                });
                assert.equal(readBlocked.isError, true);
                assert.doesNotMatch(JSON.stringify(readBlocked), /outside-secret|never-leak/);

                const writeBlocked = await callClient({
                    name: "filesystem__write_file",
                    arguments: { path: blockedPath, content: "pwned" }
                });
                assert.equal(writeBlocked.isError, true);
            }
            assert.equal(readFileSync(outsideFile, "utf8"), "outside-secret");
            assert.equal(readFileSync(secretEnvironment, "utf8"), "SECRET_TOKEN=never-leak\n");
        } finally {
            await closeClient(client);
            await stopProcess(gateway);
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "ChatGPT orchestrator delegates and manages child agents end-to-end through Supergateway + XACPX MCP with role isolation, workspace confinement, and cross-session denial",
    {
        skip: process.env.AUTODEV_TEST_SUPERGATEWAY !== "1",
        timeout: 180_000
    },
    async () => {
        const root = createTemporaryRoot("autodev-chatgpt-xacpx-e2e-");
        const home = path.join(root, "home");
        const codexHome = path.join(home, ".codex");
        const workspace = path.join(root, "workspace");
        const outsideDirectory = path.join(root, "outside");
        mkdirSync(workspace, { recursive: true });
        mkdirSync(outsideDirectory, { recursive: true });
        mkdirSync(path.join(codexHome, "run", "xacpx"), { recursive: true });

        const socketPath = resolveXacpxOrchestrationSocketPath(codexHome, {});
        const recordedLaunches: Array<{
            role: string;
            cwd: string;
            systemPrompt: string;
            systemPromptInjection: AcpProviderLaunchSpec["isolation"]["systemPromptInjection"];
            permissions: Record<string, string>;
        }> = [];

        const createMockAgentForLaunch = (launch: AcpProviderLaunchSpec) => {
            const permissions: Record<string, string> = {};
            recordedLaunches.push({
                role: launch.role,
                cwd: launch.cwd,
                systemPrompt: launch.systemPrompt,
                systemPromptInjection: launch.isolation.systemPromptInjection,
                permissions
            });
            let isCancelled = false;
            const config = acpAdapterSessionConfig(launch);
            return new AgentApp({ name: `mock-${launch.role}` })
                .onRequest(AGENT_METHODS.initialize, async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentCapabilities: { loadSession: false }
                }))
                .onRequest(AGENT_METHODS.session_new, async () => ({
                    sessionId: `acp-${launch.role}-${recordedLaunches.length}`,
                    configOptions: config.options()
                }))
                .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
                .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                    const text = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("");
                    if (text.includes("HOLD_OPEN")) {
                        for (let index = 0; index < 60; index++) {
                            if (isCancelled) break;
                            await delay(50);
                        }
                        return { stopReason: isCancelled ? "cancelled" : "end_turn" };
                    }
                    for (const toolName of ["mcp__filesystem__read_text_file", "mcp__filesystem__write_file", "mcp__playwright__browser_navigate"]) {
                        const resp = await client.request(CLIENT_METHODS.session_request_permission, {
                            sessionId: params.sessionId,
                            toolCall: {
                                toolCallId: `tc-${toolName}`,
                                name: toolName,
                                rawInput: { path: path.join(launch.cwd, "demo.ts") }
                            },
                            options: [
                                { optionId: "allow", name: "Allow", kind: "allow_once" },
                                { optionId: "reject", name: "Reject", kind: "reject_once" }
                            ]
                        });
                        permissions[toolName] = resp.outcome.outcome === "selected" ? resp.outcome.optionId : resp.outcome.outcome;
                    }
                    await client.notify("session/update", {
                        sessionId: params.sessionId,
                        update: {
                            sessionUpdate: "agent_message_chunk",
                            content: {
                                type: "text",
                                text: `role=${launch.role} reply=${text}`
                            }
                        }
                    });
                    return { stopReason: "end_turn" };
                })
                .onNotification(AGENT_METHODS.session_cancel, () => {
                    isCancelled = true;
                })
                .onRequest(AGENT_METHODS.session_close, async () => ({}));
        };

        const manager = new XacpxSessionManager({
            policy: createSeededRoutingPolicy({ HOME: home, CODEX_HOME: codexHome }),
            acpTransportFactory: (launch) => ({
                target: createMockAgentForLaunch(launch)
            })
        });
        let ipcServer: Awaited<ReturnType<typeof startXacpxOrchestrationIpcServer>> | undefined;
        let discovery: Awaited<ReturnType<typeof startXacpxDiscoveryProbe>> | undefined;

        const executable = resolveSupergateway(path.join(repository, "runtime", "src"));
        const keyFileA = path.join(root, "supergateway-a.key");
        const keyFileB = path.join(root, "supergateway-b.key");
        const headerFileA = path.join(root, "supergateway-a.header");
        const tokenA = "xacpx-coord-a-token";
        const tokenB = "xacpx-coord-b-token";
        privateWrite(keyFileA, tokenA + "\n");
        privateWrite(headerFileA, `Bearer ${tokenA}\n`);
        privateWrite(keyFileB, tokenB + "\n");
        const portA = await allocateLoopbackPort();
        const portB = await allocateLoopbackPort();

        const catalogue = {
            filesystem: {
                command: process.execPath,
                args: [path.join(repository, "runtime/src/mcp/launcher.ts"), "filesystem"]
            },
            xacpx: {
                command: process.execPath,
                args: [path.join(repository, "runtime/src/mcp/launcher.ts"), "xacpx"]
            }
        };
        const grants = {
            filesystem: ["read_text_file", "write_file"],
            xacpx: ["delegate_request", "task_get", "task_list", "task_watch", "task_cancel", "agent_list", "agent_send", "agent_message_get"]
        };
        const configA = path.join(root, "supergateway-a.json");
        const configB = path.join(root, "supergateway-b.json");
        const makeConfig = (port: number, keyFile: string) =>
            renderGatewayConfig(
                path.dirname(configA),
                catalogue,
                [{ role: "orchestrator", grants: grants, reviewed: grants }],
                workspace,
                { port, apiKeyFile: keyFile },
                (server) => externalMcpBackend(server, repository, workspace, process.execPath, home, codexHome, { role: "orchestrator" })
            );
        writeFileSync(configA, makeConfig(portA, keyFileA));
        writeFileSync(configB, makeConfig(portB, keyFileB));

        const environmentA = chatgptSupergatewayEnvironment(
            { home, codexHome, repositoryRoot: repository },
            workspace,
            process.execPath,
            process.env.PATH ?? "/usr/bin:/bin",
            {
                role: "orchestrator",
                coordinatorSession: "chatgpt-coord-a",
                xacpxSocketPath: socketPath
            }
        );
        const environmentB = chatgptSupergatewayEnvironment(
            { home, codexHome, repositoryRoot: repository },
            workspace,
            process.execPath,
            process.env.PATH ?? "/usr/bin:/bin",
            {
                role: "orchestrator",
                coordinatorSession: "chatgpt-coord-b",
                xacpxSocketPath: socketPath
            }
        );

        let gatewayA: ChildProcess | undefined;
        let gatewayB: ChildProcess | undefined;
        let proxyA: ChildProcess | undefined;
        const clientA = new Client({ name: "chatgpt-orch-a", version: "1.0.0" });
        const clientB = new Client({ name: "chatgpt-orch-b", version: "1.0.0" });
        admitExternalConversation({
            home,
            codexHome,
            workspace,
            role: "orchestrator",
            conversationId: "conversation-a"
        });
        admitExternalConversation({
            home,
            codexHome,
            workspace,
            role: "orchestrator",
            conversationId: "conversation-b"
        });
        const admission = createGatewayAdmission({
            repositoryRoot: repository,
            node: process.execPath,
            home,
            codexHome,
            catalogueWorkspace: workspace,
            runtimeSource: path.join(repository, "runtime", "src")
        });
        // ChatGPT names the conversation on every tool call; delegation acts for
        // that conversation alone.
        const callA = inConversation(clientA, "conversation-a");
        const callB = inConversation(clientB, "conversation-b");
        try {
            // Cold boot: the real Router does not exist yet. Discovery must
            // still publish the native XACPX registry, without running any task.
            discovery = await startXacpxDiscoveryProbe(workspace, repository);
            assert.equal(existsSync(socketPath), false);
            [gatewayA, gatewayB] = await Promise.all([
                startSupergatewayServer(executable, configA, workspace, environmentA, portA, {
                    xacpxCatalogueSocket: discovery.socketPath,
                    admission
                }),
                startSupergatewayServer(executable, configB, workspace, environmentB, portB, {
                    xacpxCatalogueSocket: discovery.socketPath,
                    admission
                })
            ]);

            // Route coordinator A through real tunnel-client dev proxy when installed.
            let endpointA = new URL(`http://127.0.0.1:${portA}/chatgpt/mcp`);
            let requestInitA: RequestInit = {
                headers: { Authorization: `Bearer ${tokenA}` }
            };
            const tunnelBin = resolveCommandOnPath("tunnel-client");
            if (tunnelBin) {
                const urlFile = path.join(root, "proxy-a.json");
                const healthUrlFile = path.join(root, "health-a.url");
                proxyA = spawn(
                    tunnelBin,
                    [
                        "dev",
                        "proxy",
                        "--mcp-server-url",
                        `http://127.0.0.1:${portA}/chatgpt/mcp`,
                        "--url-file",
                        urlFile,
                        "--health-url-file",
                        healthUrlFile,
                        "--readiness-timeout",
                        "30s"
                    ],
                    {
                        env: { ...process.env, ...tunnelClientMcpEnvironment(headerFileA) },
                        stdio: ["ignore", "pipe", "pipe"]
                    }
                );
                let proxyUrl: string | undefined;
                for (let attempt = 0; attempt < 150; attempt++) {
                    await delay(200);
                    try {
                        const raw = readFileSync(urlFile, "utf8").trim();
                        if (raw) {
                            proxyUrl = (JSON.parse(raw) as { mcp_url?: string }).mcp_url;
                            if (proxyUrl) break;
                        }
                    } catch {
                        /*
            waiting for proxy readiness
            */
                    }
                }
                assert.ok(proxyUrl, "tunnel-client dev proxy did not report mcp_url");
                endpointA = new URL(proxyUrl);
                requestInitA = {};
            }

            await clientA.connect(
                new StreamableHTTPClientTransport(endpointA, {
                    requestInit: requestInitA
                }),
                { timeout: 45_000 }
            );
            await clientB.connect(
                new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${portB}/chatgpt/mcp`), {
                    requestInit: { headers: { Authorization: `Bearer ${tokenB}` } }
                }),
                { timeout: 45_000 }
            );

            const liveConfig = supergatewayConfigSchema.parse(JSON.parse(readFileSync(configA, "utf8")));
            await verifyPublishedInventory(liveConfig, tokenA);
            const missingConfig = structuredClone(liveConfig);
            const orchestrator = missingConfig.mcpServers.chatgpt!;
            assert.ok("mcpServers" in orchestrator);
            orchestrator.mcpServers.xacpx!.tools.push("fixture_missing_tool");
            await assert.rejects(verifyPublishedInventory(missingConfig, tokenA), /missing: xacpx__fixture_missing_tool/u);
            const expectedTools = [
                ...Object.entries(grants).flatMap(([server, names]) => names.map((name) => server + "__" + name)),
                ...workspaceToolNames
            ].sort(compareStrings);
            assert.deepEqual((await clientA.listTools()).tools.map((tool) => tool.name).sort(compareStrings), expectedTools);
            assert.deepEqual((await clientB.listTools()).tools.map((tool) => tool.name).sort(compareStrings), expectedTools);

            // A real call before Router startup must fail rather than fall back
            // to the isolated discovery coordinator (which has no child tasks).
            let didFailBeforeRouter = false;
            try {
                const result = await callA({
                    name: "xacpx__task_list",
                    arguments: {}
                });
                didFailBeforeRouter = result.isError === true;
            } catch {
                didFailBeforeRouter = true;
            }
            assert.equal(didFailBeforeRouter, true);
            assert.equal(recordedLaunches.length, 0);

            // Bring up the real IPC without restarting either gateway. All
            // subsequent calls must use this Router, not the discovery socket.
            ipcServer = await startXacpxOrchestrationIpcServer({
                socketPath,
                manager,
                authorizedWorkspaceRoot: workspace,
                maxConcurrentChildrenPerCoordinator: 2,
                repositoryRoot: repository,
                env: { ...process.env, HOME: home, CODEX_HOME: codexHome }
            });

            // 1. Delegate writable worker and read-only explorer through canonical xacpx MCP.
            const workerDelegate = await callA({
                name: "xacpx__delegate_request",
                arguments: {
                    targetAgent: "worker",
                    role: "worker",
                    workingDirectory: workspace,
                    task: "implement-feature"
                }
            });
            assert.ok(!workerDelegate.isError, `worker delegation failed: ${JSON.stringify(workerDelegate)}`);
            const workerTaskId = (workerDelegate.structuredContent as { taskId?: string } | undefined)?.taskId;
            assert.ok(workerTaskId, "delegate_request must return taskId");

            const workerWatch = await callA({
                name: "xacpx__task_watch",
                arguments: { taskId: workerTaskId, timeoutMs: 10_000 }
            });
            assert.ok(!workerWatch.isError);
            assert.match(JSON.stringify(workerWatch), /completed/);

            const workerGet = await callA({
                name: "xacpx__task_get",
                arguments: { taskId: workerTaskId }
            });
            const workerGetText = JSON.stringify(workerGet);
            assert.match(workerGetText, /role=worker reply=/);
            assert.match(workerGetText, /implement-feature/);

            const explorerDelegate = await callA({
                name: "xacpx__delegate_request",
                arguments: {
                    targetAgent: "explorer",
                    role: "explorer",
                    workingDirectory: workspace,
                    task: "inspect-module"
                }
            });
            assert.ok(!explorerDelegate.isError);
            const explorerTaskId = (explorerDelegate.structuredContent as { taskId?: string } | undefined)?.taskId;
            assert.ok(explorerTaskId);
            await callA({
                name: "xacpx__task_watch",
                arguments: { taskId: explorerTaskId, timeoutMs: 10_000 }
            });

            // Verify delegated role permissions and canonical role prompts!
            const workerLaunch = recordedLaunches.find((l) => l.role === "worker");
            const explorerLaunch = recordedLaunches.find((l) => l.role === "explorer");
            assert.ok(workerLaunch && explorerLaunch);
            assert.equal(workerLaunch.permissions.mcp__filesystem__write_file, "allow");
            assert.equal(workerLaunch.permissions.mcp__playwright__browser_navigate, "reject");
            assert.equal(explorerLaunch.permissions.mcp__filesystem__read_text_file, "allow");
            assert.equal(explorerLaunch.permissions.mcp__filesystem__write_file, "reject");
            assert.equal(explorerLaunch.permissions.mcp__playwright__browser_navigate, "reject");
            assert.ok(workerLaunch.systemPrompt.length > 0);
            assert.ok(explorerLaunch.systemPrompt.length > 0);
            assert.notEqual(workerLaunch.systemPrompt, explorerLaunch.systemPrompt);
            if (workerLaunch.systemPromptInjection === "initial_turn") {
                assert.match(workerGetText, /<system_instructions>/);
            } else {
                assert.doesNotMatch(workerGetText, /<system_instructions>/);
            }

            // 2. Follow-up message to owned pinned child via agent_list + agent_send.
            const agentsA = await callA({
                name: "xacpx__agent_list",
                arguments: {}
            });
            const agentListA = (agentsA.structuredContent as { agents?: Array<{ handle: string; agent: string }> } | undefined)?.agents;
            assert.ok(agentListA && agentListA.length === 2);
            const workerHandle = agentListA.find((a) => a.agent === "worker")!.handle;

            const sendResult = await callA({
                name: "xacpx__agent_send",
                arguments: { to: workerHandle, messageId: "gateway-follow-up", message: "follow-up-step", completion: "result" }
            });
            assert.ok(!sendResult.isError);
            assert.equal((sendResult.structuredContent as { status: string }).status, "queued");
            const followUp = await callA({
                name: "xacpx__agent_message_get",
                arguments: { messageId: "gateway-follow-up", timeoutMs: 5000 }
            });
            assert.ok(!followUp.isError);
            assert.equal((followUp.structuredContent as { message: { status: string } }).message.status, "completed");

            // 3. Role escalation (orchestrator as child) and unknown role are denied.
            const escalate = await callA({
                name: "xacpx__delegate_request",
                arguments: {
                    targetAgent: "orchestrator",
                    role: "orchestrator",
                    workingDirectory: workspace,
                    task: "escalate"
                }
            });
            assert.equal(escalate.isError, true);
            assert.match(JSON.stringify(escalate), /escalation/i);

            const unknownRole = await callA({
                name: "xacpx__delegate_request",
                arguments: {
                    targetAgent: "root-admin",
                    role: "root-admin",
                    workingDirectory: workspace,
                    task: "unknown"
                }
            });
            assert.equal(unknownRole.isError, true);

            // 4. Out-of-workspace delegation is denied.
            const outsideDelegate = await callA({
                name: "xacpx__delegate_request",
                arguments: {
                    targetAgent: "worker",
                    role: "worker",
                    workingDirectory: outsideDirectory,
                    task: "escape-workspace"
                }
            });
            assert.equal(outsideDelegate.isError, true);
            assert.match(JSON.stringify(outsideDelegate), /confinement/i);

            // 5. Cross-session isolation: coordinator B cannot see, cancel, or message coordinator A's children.
            const listB = await callB({
                name: "xacpx__task_list",
                arguments: {}
            });
            assert.deepEqual((listB.structuredContent as { tasks?: unknown[] } | undefined)?.tasks, []);
            const getFromB = await callB({
                name: "xacpx__task_get",
                arguments: { taskId: workerTaskId }
            });
            assert.equal((getFromB.structuredContent as { task?: unknown } | undefined)?.task, null);
            const cancelFromB = await callB({
                name: "xacpx__task_cancel",
                arguments: { taskId: workerTaskId }
            });
            assert.equal(cancelFromB.isError, true);
            const sendFromB = await callB({
                name: "xacpx__agent_send",
                arguments: { to: workerHandle, messageId: "cross-session-message", message: "cross-session-hijack" }
            });
            assert.equal(sendFromB.isError, true);
            const messageFromB = await callB({
                name: "xacpx__agent_message_get",
                arguments: { messageId: "gateway-follow-up" }
            });
            assert.equal((messageFromB.structuredContent as { message: unknown }).message, null);

            // 6. Lifecycle cancellation of an active child task.
            const runningDelegate = await callA({
                name: "xacpx__delegate_request",
                arguments: {
                    targetAgent: "worker",
                    role: "worker",
                    workingDirectory: workspace,
                    task: "HOLD_OPEN"
                }
            });
            assert.ok(!runningDelegate.isError);
            const runningTaskId = (runningDelegate.structuredContent as { taskId?: string } | undefined)?.taskId;
            assert.ok(runningTaskId);
            const cancelled = await callA({
                name: "xacpx__task_cancel",
                arguments: { taskId: runningTaskId }
            });
            assert.ok(!cancelled.isError);
            assert.match(JSON.stringify(cancelled), /cancelled/);
        } finally {
            await Promise.allSettled([clientA.close(), clientB.close()]);
            await stopProcess(proxyA);
            await stopProcess(gatewayA);
            await stopProcess(gatewayB);
            await ipcServer?.close();
            await discovery?.close();
            await manager.closeAllSessions();
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "a conversation-scoped pooled backend gives each ChatGPT conversation its own coordinator and refuses calls without one",
    { timeout: 30_000 },
    async () => {
        const root = createTemporaryRoot("autodev-conversation-pool-");
        const serverScript = path.join(root, "coordinator-fixture.mjs");
        writeFileSync(
            serverScript,
            String.raw`import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
lines.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    send({ id: m.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "coordinator-fixture", version: "1" } } });
  } else if (m.method === "tools/list") {
    send({ id: m.id, result: { tools: [{ name: "whoami", inputSchema: { type: "object" } }] } });
  } else if (m.method === "tools/call") {
    send({ id: m.id, result: { content: [{ type: "text", text: process.env.AUTODEV_XACPX_COORDINATOR_SESSION + "|" + process.argv.slice(2).join(" ") }] } });
  }
});
`,
            { mode: 0o600 }
        );
        const pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "orchestrator.xacpx": {
                        kind: "stdio",
                        server: "xacpx",
                        env: {
                            AUTODEV_AGENT_ROLE: "orchestrator",
                            AUTODEV_XACPX_COORDINATOR_SESSION: "chatgpt:orchestrator:project"
                        },
                        conversationScopedEnv: "AUTODEV_XACPX_COORDINATOR_SESSION",
                        command: process.execPath,
                        args: [serverScript],
                        cwd: root,
                        tools: ["whoami"]
                    }
                }
            },
            {
                gatewayEnv: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
                idleTimeoutMs: 60_000,
                maxConversations: 2
            }
        );
        try {
            const url = `http://127.0.0.1:${pool.port}/mcp/orchestrator.xacpx`;
            const headers = {
                "content-type": "application/json",
                authorization: `Bearer ${pool.token}`
            };
            const post = async (sessionId: string | null, body: unknown) => {
                const response = await fetch(url, {
                    method: "POST",
                    headers: sessionId ? { ...headers, "mcp-session-id": sessionId } : headers,
                    body: JSON.stringify(body)
                });
                return {
                    sessionId: response.headers.get("mcp-session-id"),
                    body: (await response.json()) as {
                        result?: { content: Array<{ text: string }>; tools?: unknown[] };
                        error?: { message: string };
                    }
                };
            };
            // ChatGPT opens a fresh MCP session per tool call; only the
            // conversation identity in the call's metadata ties calls together.
            const call = async (meta: Record<string, unknown> | undefined) => {
                const init = await post(null, {
                    jsonrpc: "2.0",
                    id: 0,
                    method: "initialize",
                    params: { protocolVersion: "2025-03-26", capabilities: {} }
                });
                assert.ok(init.sessionId);
                assert.ok(init.body.result, JSON.stringify(init.body));
                return (
                    await post(init.sessionId, {
                        jsonrpc: "2.0",
                        id: 1,
                        method: "tools/call",
                        params: {
                            name: "whoami",
                            arguments: {},
                            ...(meta && { _meta: meta })
                        }
                    })
                ).body;
            };
            const identity = (body: Awaited<ReturnType<typeof call>>) => {
                const text = body.result?.content[0]?.text;
                const separatorIndex = text?.indexOf("|") ?? -1;
                return text === undefined ? undefined : separatorIndex === -1 ? text : text.slice(0, separatorIndex);
            };

            const a1 = await call({ "openai/session": "conversation-A" });
            const a2 = await call({
                "openai/session": "conversation-A",
                "openai/locale": "en"
            });
            const b = await call({ "openai/session": "conversation-B" });
            assert.ok(identity(a1), JSON.stringify(a1));
            assert.equal(identity(a1), identity(a2));
            assert.notEqual(identity(a1), identity(b));
            for (const body of [a1, b]) {
                assert.match(identity(body)!, /^chatgpt:orchestrator:project:conversation-[0-9a-f]{24}$/u);
                // The raw platform identifier never reaches the backend.
                assert.doesNotMatch(body.result!.content[0]!.text, /conversation-[AB]/u);
            }
            // Discovery never needs a conversation; delegation always does.
            const listed = await post(
                (
                    await post(null, {
                        jsonrpc: "2.0",
                        id: 0,
                        method: "initialize",
                        params: { protocolVersion: "2025-03-26", capabilities: {} }
                    })
                ).sessionId,
                { jsonrpc: "2.0", id: 1, method: "tools/list" }
            );
            assert.equal(listed.body.result?.tools?.length, 1);
            for (const meta of [undefined, {}, { "openai/session": "" }, { "openai/session": 7 }]) {
                const refused = await call(meta);
                assert.equal(refused.result, undefined);
                assert.match(refused.error?.message ?? "", /conversation identity/u);
            }
            assert.equal(pool.stats()["orchestrator.xacpx"]?.conversations, 2);
            // A third conversation evicts the least recently used idle one.
            const c = await call({ "openai/session": "conversation-C" });
            assert.notEqual(identity(c), identity(a1));
            assert.equal(pool.stats()["orchestrator.xacpx"]?.conversations, 2);
        } finally {
            await pool.close();
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "pooled loopback backend host coalesces many one-shot sessions onto one backend process, enforces auth/grants, reaps idle backends, and cleans up process groups",
    { timeout: 30_000 },
    async () => {
        const root = createTemporaryRoot("autodev-backend-pool-");
        const spawnLog = path.join(root, "spawns.log");
        const grandchildPidFile = path.join(root, "grandchild.pid");
        const serverScript = path.join(root, "pooled-fixture.mjs");
        writeFileSync(
            serverScript,
            String.raw`import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(spawnLog)}, process.pid + "\n");
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));
let changed = false;
const lines = createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
lines.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    send({ id: m.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} }, serverInfo: { name: "pooled-fixture", version: "1" } } });
  } else if (m.method === "tools/list") {
    const tools = [{ name: "echo", inputSchema: { type: "object" } }, { name: "hidden", inputSchema: { type: "object" } }];
    if (changed) tools.push({ name: "extra", inputSchema: { type: "object" } });
    send({ id: m.id, result: { tools } });
  } else if (m.method === "tools/call") {
    if (m.params?.arguments?.change) {
      changed = true;
      send({ method: "notifications/tools/list_changed" });
    }
    send({ id: m.id, result: { content: [{ type: "text", text: "ok:" + (m.params?.arguments?.n ?? "") }] } });
  }
});
`,
            { mode: 0o600 }
        );

        const pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "orchestrator.demo": {
                        kind: "stdio",
                        server: "demo",
                        env: {
                            AUTODEV_AGENT_ROLE: "orchestrator",
                            AUTODEV_XACPX_COORDINATOR_SESSION: "chatgpt:orchestrator:project"
                        },
                        command: process.execPath,
                        args: [serverScript],
                        cwd: root,
                        tools: ["echo", "extra"]
                    }
                }
            },
            {
                gatewayEnv: {
                    HOME: root,
                    PATH: process.env.PATH ?? "/usr/bin:/bin"
                },
                idleTimeoutMs: 250
            }
        );

        let grandchildPid = 0;
        try {
            const url = `http://127.0.0.1:${pool.port}/mcp/orchestrator.demo`;
            // Unauthenticated request is rejected with 401.
            const unauth = await fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })
            });
            assert.equal(unauth.status, 401);
            await unauth.text();

            const authHeaders = {
                "content-type": "application/json",
                authorization: `Bearer ${pool.token}`
            };
            const runOneShotSession = async (n: number) => {
                const initResponse = await fetch(url, {
                    method: "POST",
                    headers: authHeaders,
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: 0,
                        method: "initialize",
                        params: { protocolVersion: "2025-03-26", capabilities: {} }
                    })
                });
                assert.equal(initResponse.status, 200);
                const sid = initResponse.headers.get("mcp-session-id");
                assert.ok(sid);
                const initBody = (await initResponse.json()) as {
                    result: { capabilities: Record<string, unknown> };
                };
                assert.equal(initBody.result.capabilities.resources, undefined);
                assert.equal(initBody.result.capabilities.prompts, undefined);

                const listResponse = await fetch(url, {
                    method: "POST",
                    headers: { ...authHeaders, "mcp-session-id": sid },
                    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
                });
                const listBody = (await listResponse.json()) as {
                    result: { tools: Array<{ name: string }> };
                };
                assert.ok(listBody.result.tools.every((t) => t.name !== "hidden"));

                const callResponse = await fetch(url, {
                    method: "POST",
                    headers: { ...authHeaders, "mcp-session-id": sid },
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: 2,
                        method: "tools/call",
                        params: { name: "echo", arguments: { n } }
                    })
                });
                const callBody = (await callResponse.json()) as {
                    result: { content: Array<{ text: string }> };
                };
                assert.equal(callBody.result.content[0]?.text, `ok:${n}`);

                // Denied tool fails closed without touching backend.
                const deniedResponse = await fetch(url, {
                    method: "POST",
                    headers: { ...authHeaders, "mcp-session-id": sid },
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: 3,
                        method: "tools/call",
                        params: { name: "hidden", arguments: {} }
                    })
                });
                const deniedBody = (await deniedResponse.json()) as {
                    error?: { code: number; message: string };
                };
                assert.equal(deniedBody.error?.code, -32_601);
                // Deliberately do NOT send DELETE — mirroring ChatGPT's abandoned one-shot sessions.
            };

            // Burst 15 concurrent one-shot sessions + 5 sequential ones -> must coalesce onto 1 process!
            await Promise.all(Array.from({ length: 15 }, (_, index) => runOneShotSession(index)));
            for (let index = 15; index < 20; index++) {
                await runOneShotSession(index);
            }
            assert.equal(pool.stats()["orchestrator.demo"]?.spawns, 1);
            const spawnedPids = readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean);
            assert.equal(spawnedPids.length, 1);

            // Wait for idle reaping (>250ms): process stops cleanly, yet cached
            // initialize + tools/list still serve without respawning!
            await delay(450);
            assert.equal(pool.stats()["orchestrator.demo"]?.running, false);
            const initCached = await fetch(url, {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 0,
                    method: "initialize",
                    params: { protocolVersion: "2025-03-26", capabilities: {} }
                })
            });
            assert.equal(initCached.status, 200);
            const cachedSid = initCached.headers.get("mcp-session-id")!;
            await initCached.text();
            const listCached = await fetch(url, {
                method: "POST",
                headers: { ...authHeaders, "mcp-session-id": cachedSid },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
            });
            assert.equal(listCached.status, 200);
            await listCached.text();
            assert.equal(pool.stats()["orchestrator.demo"]?.spawns, 1);
            assert.equal(pool.stats()["orchestrator.demo"]?.running, false);

            // Next real tools/call lazily respawns exactly once and records grandchild PID.
            await runOneShotSession(99);
            assert.equal(pool.stats()["orchestrator.demo"]?.spawns, 2);
            grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
            assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0);
            process.kill(grandchildPid, 0);
        } finally {
            await pool.close();
            if (grandchildPid > 0) {
                let isDead = false;
                for (let index = 0; index < 40; index++) {
                    try {
                        process.kill(grandchildPid, 0);
                    } catch {
                        isDead = true;
                        break;
                    }
                    await delay(50);
                }
                if (!isDead) {
                    try {
                        process.kill(grandchildPid, "SIGKILL");
                    } catch {
                        /*
            ignore
            */
                    }
                }
                assert.equal(isDead, true, `Pooled backend grandchild ${grandchildPid} survived pool.close()`);
            }
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "pinned Supergateway with pooled loopback backend serves 15 abandoned one-shot sessions with a single backend spawn",
    {
        skip: process.env.AUTODEV_TEST_SUPERGATEWAY !== "1",
        timeout: 180_000
    },
    async () => {
        const root = createTemporaryRoot("autodev-supergateway-pooled-");
        const home = path.join(root, "home");
        const codexHome = path.join(home, ".codex");
        const workspace = path.join(root, "workspace");
        mkdirSync(codexHome, { recursive: true });
        mkdirSync(workspace);
        const spawnLog = path.join(root, "spawns.log");
        const backendScript = path.join(root, "pooled-mcp.mjs");
        writeFileSync(
            backendScript,
            String.raw`import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(spawnLog)}, process.pid + "\n");
const lines = createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
lines.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    send({ id: m.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "pooled-mcp", version: "1" } } });
  } else if (m.method === "tools/list") {
    send({ id: m.id, result: { tools: [{ name: "ping_tool", inputSchema: { type: "object" } }] } });
  } else if (m.method === "tools/call") {
    send({ id: m.id, result: { content: [{ type: "text", text: "pong:" + (m.params?.arguments?.i ?? "") }] } });
  }
});
`,
            { mode: 0o600 }
        );

        admitExternalConversation({
            home,
            codexHome,
            workspace,
            role: "orchestrator",
            conversationId: "pooled-burst-conv"
        });
        const executable = resolveSupergateway(path.join(repository, "runtime", "src"));
        const configPath = path.join(root, "supergateway.json");
        const poolConfigPath = path.join(root, "backend-pool.json");
        const keyFile = path.join(root, "supergateway.key");
        const localToken = "pooled-supergateway-token";
        privateWrite(keyFile, localToken + "\n");
        const mcpPort = await allocateLoopbackPort();
        const catalogue = {
            demo: { command: process.execPath, args: [backendScript] }
        };
        const grants = { demo: ["ping_tool"] };
        const poolJson = renderChatgptBackendPoolConfig(catalogue, [{ role: "orchestrator", grants: grants, reviewed: grants }], workspace);
        writeFileSync(poolConfigPath, poolJson);
        writeFileSync(
            configPath,
            renderGatewayConfig(path.dirname(configPath), catalogue, [{ role: "orchestrator", grants: grants, reviewed: grants }], workspace, {
                port: mcpPort,
                apiKeyFile: keyFile,
                sessionTimeout: DEFAULT_CHATGPT_SESSION_TIMEOUT_MS
            })
        );
        const baseEnvironment = chatgptSupergatewayEnvironment(
            { home, codexHome, repositoryRoot: repository },
            workspace,
            process.execPath,
            process.env.PATH ?? "/usr/bin:/bin"
        );

        // 1. Installer probe passes end-to-end against real external-admitted + local config.
        const probeDirectory = path.join(root, "probe");
        mkdirSync(probeDirectory);
        const probeConfigPath = path.join(probeDirectory, "supergateway.json");
        const probeCatalogue = {
            filesystem: {
                command: process.execPath,
                args: [path.join(repository, "runtime/src/mcp/launcher.ts"), "filesystem"]
            }
        };
        const probeGrants = { filesystem: ["read_text_file"] };
        writeFileSync(
            probeConfigPath,
            renderGatewayConfig(
                probeDirectory,
                probeCatalogue,
                [{ role: "orchestrator", grants: probeGrants, reviewed: probeGrants }],
                workspace,
                {
                    port: await allocateLoopbackPort(),
                    apiKeyFile: keyFile,
                    sessionTimeout: DEFAULT_CHATGPT_SESSION_TIMEOUT_MS
                },
                (server) => externalMcpBackend(server, repository, workspace, process.execPath, home, codexHome),
                {
                    roles: [{ role: "orchestrator", grants: probeGrants, reviewed: probeGrants }],
                    apiKeyFile: localAdmissionPaths(codexHome).keyFile
                }
            )
        );
        await probeSupergateway(executable, probeConfigPath, baseEnvironment);

        // Clear spawn log after probe to measure steady-state one-shot session bursts.
        writeFileSync(spawnLog, "");
        const admission = createGatewayAdmission({
            repositoryRoot: repository,
            node: process.execPath,
            home,
            codexHome,
            catalogueWorkspace: workspace,
            runtimeSource: path.join(repository, "runtime", "src"),
            backend: () => ({ command: process.execPath, args: [backendScript] })
        });
        const pool = await startChatgptBackendPool(JSON.parse(poolJson), {
            gatewayEnv: baseEnvironment,
            admission
        });
        let gateway: ChildProcess | undefined;
        try {
            gateway = await startSupergatewayServer(
                executable,
                configPath,
                workspace,
                {
                    ...baseEnvironment,
                    [CHATGPT_MCP_POOL_PORT_ENV]: String(pool.port),
                    [CHATGPT_MCP_POOL_TOKEN_ENV]: pool.token
                },
                mcpPort
            );
            const endpoint = new URL(`http://127.0.0.1:${mcpPort}/chatgpt/mcp`);
            const sessionIds = new Set<string>();
            await Promise.all(
                Array.from({ length: 15 }, async (_, index) => {
                    const client = new Client({
                        name: `burst-${index}`,
                        version: "1.0.0"
                    });
                    const transport = new StreamableHTTPClientTransport(endpoint, {
                        requestInit: {
                            headers: { Authorization: `Bearer ${localToken}` }
                        }
                    });
                    await client.connect(transport, { timeout: 20_000 });
                    assert.ok(transport.sessionId);
                    sessionIds.add(transport.sessionId);
                    const listed = await client.listTools();
                    assert.deepEqual(
                        listed.tools.map((t) => t.name),
                        ["demo__ping_tool"]
                    );
                    const result = await inConversation(
                        client,
                        "pooled-burst-conv"
                    )({
                        name: "demo__ping_tool",
                        arguments: { i: index }
                    });
                    assert.match(JSON.stringify(result), new RegExp(`pong:${index}`));
                    // Deliberately abandon without client.close() / DELETE (ChatGPT behavior).
                })
            );
            assert.equal(sessionIds.size, 15);
            const spawns = readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean);
            // External-admitted routes keep discovery (1 catalogue process) separate
            // from workspace execution (1 coalesced workspace process across all 15 sessions).
            assert.equal(spawns.length, 2, `Expected 1 catalogue + 1 coalesced execution backend spawn across 15 sessions, saw ${spawns.length}`);
            assert.equal(pool.stats()["orchestrator.demo"]?.conversations, 1);
        } finally {
            await stopProcess(gateway);
            await pool.close();
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test("XACPX startup diagnostics never return arbitrary backend stderr", () => {
    const secret = "fixture-private-material";
    for (const [stderr, expected] of [
        [
            "No live router worker generation is available for XACPX orchestration.",
            "Router has no live XACPX worker generation. The reported request was rejected before forwarding; other pending operations may be uncertain. Continue independent work or, if a delegated role is required for an open goal, set providerWaitRole with update_goal and wait for authoritative readiness. Never replay uncertain operations."
        ],
        ["xacpx daemon orchestration IPC is unavailable; run xacpx start", "Router XACPX orchestration IPC is unavailable"],
        ["connect EPERM /private/socket", "Router XACPX IPC connection was denied"],
        ['workspace "/private/workspace" is not configured', "XACPX coordinator workspace configuration was rejected"],
        ["ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN", "The XACPX worker did not confirm the coordinator request"],
        [
            "No live router worker generation is available for XACPX orchestration.\nORCHESTRATION_REQUEST_OUTCOME_UNKNOWN",
            "The XACPX worker did not confirm the coordinator request"
        ],
        [
            "ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN\nNo live router worker generation is available for XACPX orchestration.",
            "The XACPX worker did not confirm the coordinator request"
        ],
        ["ORCHESTRATION_SESSION_AFFINITY_UNAVAILABLE", "The Router could not record XACPX coordinator ownership"],
        ["ORCHESTRATION_SESSION_GENERATION_LOST", "The Router worker that owned this XACPX coordinator is gone"],
        ["The Router worker that owned this XACPX coordinator is gone.", "The Router worker that owned this XACPX coordinator is gone"],
        ["The Router could not record the coordinator's session ownership.", "The Router could not record XACPX coordinator ownership"],
        ["unrecognized startup error", "XACPX startup failed before MCP initialization; inspect Router and launcher diagnostics"]
    ] as const) {
        assert.equal(classifyXacpxStartupFailure(stderr + "\n" + secret), expected);
    }
});

test("contradictory XACPX evidence cannot replace uncertainty with offline availability", () => {
    const unavailable = "No live router worker generation is available for XACPX orchestration.";
    const unknown = "ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN";
    assert.equal(isXacpxUnavailableText(unavailable), true);
    assert.equal(isXacpxUnavailableText(`${unavailable}\n${unknown}`), false);
    assert.equal(isXacpxUnavailableResponse({ error: { message: unavailable } }), true);
    for (const content of [
        [unavailable, unknown],
        [unknown, unavailable]
    ]) {
        const response = { result: { isError: true, content: content.map((text) => ({ type: "text", text })) } };
        assert.equal(isXacpxUnavailableResponse(response), false);
    }
});

test("XACPX generation-loss classification yields to explicit unknown-outcome evidence in any order", () => {
    const generationLostMessages = ["ORCHESTRATION_SESSION_GENERATION_LOST", "The Router worker that owned this XACPX coordinator is gone."] as const;
    const unknown = "ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN";

    for (const lost of generationLostMessages) {
        assert.equal(isXacpxGenerationLostResponse({ error: { message: lost } }), true);
        assert.equal(isXacpxGenerationLostResponse({ result: { isError: true, content: [{ type: "text", text: lost }] } }), true);
        // Non-error tool results must not trigger generation-loss recycling.
        assert.equal(isXacpxGenerationLostResponse({ result: { content: [{ type: "text", text: lost }] } }), false);
        assert.equal(isXacpxGenerationLostResponse({ error: { message: `${lost}\n${unknown}` } }), false);
        assert.equal(isXacpxGenerationLostResponse({ error: { message: `${unknown}\n${lost}` } }), false);
        for (const content of [
            [lost, unknown],
            [unknown, lost]
        ]) {
            const response = { result: { isError: true, content: content.map((text) => ({ type: "text", text })) } };
            assert.equal(isXacpxGenerationLostResponse(response), false);
        }
        assert.equal(
            isXacpxGenerationLostResponse({
                error: { message: lost },
                result: { isError: true, content: [{ type: "text", text: unknown }] }
            }),
            false
        );
        assert.equal(
            isXacpxGenerationLostResponse({
                error: { message: unknown },
                result: { isError: true, content: [{ type: "text", text: lost }] }
            }),
            false
        );
    }
});

test("offline XACPX read-only fallback refuses activity-only task_list and mutating tools while serving retained reads", () => {
    const root = createTemporaryRoot("autodev-offline-xacpx-");
    const workspace = path.join(root, "workspace");
    const journalRoot = path.join(root, "journal");
    const coordinatorSession = "coordinator-offline-read-only";
    const unavailableReason = "Router has no live XACPX worker generation.";
    mkdirSync(workspace, { recursive: true });
    try {
        const journal = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, workspace);
        try {
            journal.save({
                version: 1,
                coordinatorSession,
                workspaceRoot: workspace,
                createdAt: "2026-12-27T12:00:00.000Z",
                mayHaveExecuted: true,
                tasks: [
                    {
                        taskId: "task-running",
                        sourceHandle: coordinatorSession,
                        sourceKind: "coordinator",
                        coordinatorSession,
                        workerSession: "child-explorer-1",
                        workspace: "workspace",
                        cwd: workspace,
                        targetAgent: "explorer",
                        role: "explorer",
                        task: "inspect repository",
                        status: "running",
                        summary: "Explorer task running",
                        resultText: "",
                        createdAt: "2026-12-27T12:00:00.000Z",
                        updatedAt: "2026-12-27T12:01:00.000Z",
                        eventSeq: 1,
                        events: [
                            {
                                seq: 1,
                                at: "2026-12-27T12:00:00.000Z",
                                type: "created",
                                status: "running",
                                summary: "Explorer task started"
                            }
                        ]
                    },
                    {
                        taskId: "task-completed",
                        sourceHandle: coordinatorSession,
                        sourceKind: "coordinator",
                        coordinatorSession,
                        workerSession: "child-reviewer-1",
                        workspace: "workspace",
                        cwd: workspace,
                        targetAgent: "reviewer",
                        role: "reviewer",
                        task: "review changes",
                        status: "completed",
                        summary: "Review complete",
                        resultText: "Looks good",
                        createdAt: "2026-12-27T11:50:00.000Z",
                        updatedAt: "2026-12-27T11:55:00.000Z",
                        eventSeq: 1,
                        events: [
                            {
                                seq: 1,
                                at: "2026-12-27T11:55:00.000Z",
                                type: "status_changed",
                                status: "completed",
                                summary: "Review complete"
                            }
                        ]
                    }
                ],
                groups: [],
                peers: []
            });
        } finally {
            journal.close();
        }

        const environment = {
            [XACPX_COORDINATOR_JOURNAL_ENV]: journalRoot,
            AUTODEV_XACPX_COORDINATOR_SESSION: coordinatorSession,
            AUTODEV_XACPX_WORKSPACE: workspace
        };

        assert.equal(buildOfflineXacpxReadOnlyResponse("req-activity", "task_list", { activityOnly: true }, environment, unavailableReason), null);
        for (const mutatingTool of ["task_start", "task_cancel", "peer_delegate", "agent_message_send"]) {
            assert.equal(buildOfflineXacpxReadOnlyResponse(`req-${mutatingTool}`, mutatingTool, {}, environment, unavailableReason), null);
        }

        const listResponse = buildOfflineXacpxReadOnlyResponse("req-list", "task_list", {}, environment, unavailableReason);
        assert.ok(listResponse);
        assert.equal(listResponse.jsonrpc, "2.0");
        assert.equal(listResponse.id, "req-list");
        const listResult = listResponse.result as {
            content: Array<{ type: string; text: string }>;
            structuredContent: {
                source: string;
                liveWorkerUnavailable: boolean;
                reason: string;
                mayHaveExecuted: boolean;
                tasks: Array<{ taskId: string; status: string; liveStatusUnverified?: boolean }>;
            };
        };
        assert.match(listResult.content[0]?.text ?? "", /retained coordinator journal evidence/u);
        assert.equal(listResult.structuredContent.source, "retained_coordinator_journal");
        assert.equal(listResult.structuredContent.liveWorkerUnavailable, true);
        assert.equal(listResult.structuredContent.reason, unavailableReason);
        assert.equal(listResult.structuredContent.mayHaveExecuted, true);
        assert.deepEqual(
            listResult.structuredContent.tasks.map(({ taskId, status, liveStatusUnverified }) => ({ taskId, status, liveStatusUnverified })),
            [
                { taskId: "task-running", status: "running", liveStatusUnverified: true },
                { taskId: "task-completed", status: "completed", liveStatusUnverified: undefined }
            ]
        );

        const getResponse = buildOfflineXacpxReadOnlyResponse("req-get", "task_get", { taskId: "task-running" }, environment, unavailableReason);
        assert.ok(getResponse);
        assert.equal(getResponse.id, "req-get");
        const getResult = getResponse.result as {
            structuredContent: {
                source: string;
                liveWorkerUnavailable: boolean;
                reason: string;
                task: { taskId: string; status: string; liveStatusUnverified?: boolean } | null;
            };
        };
        assert.equal(getResult.structuredContent.source, "retained_coordinator_journal");
        assert.equal(getResult.structuredContent.liveWorkerUnavailable, true);
        assert.equal(getResult.structuredContent.reason, unavailableReason);
        assert.equal(getResult.structuredContent.task?.taskId, "task-running");
        assert.equal(getResult.structuredContent.task?.liveStatusUnverified, true);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("gateway supervisor retains signal handlers through asynchronous cleanup", async () => {
    const existing = new Set(process.listeners("SIGTERM"));
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore"
    });
    const supervised = superviseChild(child, "fixture", async () => {
        entered.resolve();
        await finish.promise;
    });
    try {
        const added = process.listeners("SIGTERM").filter((listener) => !existing.has(listener));
        assert.equal(added.length, 1);
        const stop = added[0]!;
        stop("SIGTERM");
        await entered.promise;
        assert.ok(process.listeners("SIGTERM").includes(stop));
        stop("SIGTERM");
        assert.ok(process.listeners("SIGTERM").includes(stop));
        finish.resolve();
        assert.equal(await supervised, 0);
        assert.deepEqual(new Set(process.listeners("SIGTERM")), existing);
    } finally {
        finish.resolve();
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await supervised;
    }
});

test(
    "combined gateway preserves profile-only command deadlines and routes native tasks to their scoped owner",
    {
        skip: process.env.AUTODEV_TEST_SUPERGATEWAY !== "1" || process.platform !== "darwin",
        timeout: 180_000
    },
    async () => {
        const root = createTemporaryRoot("autodev-gateway-command-deadline-");
        const workspace = path.join(root, "workspace");
        const codexHome = path.join(root, ".codex");
        const home = homedir();
        const clients: Client[] = [];
        let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
        let gateway: ChildProcess | undefined;
        try {
            mkdirSync(workspace);
            mkdirSync(codexHome, { mode: 0o700 });
            // This fixture tests command routing and deadlines, not package-manager
            // bootstrap. A pnpm workspace manifest selects the pnpm-node profile
            // and runs the host's installed pnpm; a `packageManager` pin would make
            // pnpm fetch that exact version instead.
            writeFileSync(path.join(workspace, "pnpm-workspace.yaml"), "packages: []\n");
            writeFileSync(
                path.join(workspace, "package.json"),
                JSON.stringify({
                    name: "command-deadline-fixture",
                    private: true,
                    scripts: { test: "node fixture.mjs" }
                })
            );
            // This command runs from a captured workspace; use a finite delay to
            // keep it busy past the hosted response budget without mutating its inputs mid-run.
            writeFileSync(
                path.join(workspace, "fixture.mjs"),
                [
                    'import { appendFileSync, existsSync } from "node:fs";',
                    'import { setTimeout as delay } from "node:timers/promises";',
                    String.raw`appendFileSync("runs.log", "run\n");`,
                    'if (existsSync(".task-gate")) {',
                    "    await delay(12_000);",
                    "} else {",
                    "    await delay(1500);",
                    "}",
                    'console.log("approved-command-completed");',
                    ""
                ].join("\n")
            );
            execFileSync("/usr/bin/git", ["init", "--quiet"], { cwd: workspace });
            const keyFile = path.join(root, "gateway.key");
            const token = "fixture-command-deadline";
            privateWrite(keyFile, token + "\n");
            const port = await allocateLoopbackPort();
            const config = path.join(root, "supergateway.json");
            const catalogue = {
                commands: {
                    command: process.execPath,
                    args: [path.join(repository, "runtime/src/mcp/launcher.ts"), "commands"]
                }
            };
            const grants = { commands: ["test", "git_status", "git_show"] };
            writeFileSync(
                config,
                renderGatewayConfig(
                    root,
                    catalogue,
                    [{ role: "orchestrator", grants, reviewed: grants }],
                    workspace,
                    { port, apiKeyFile: keyFile },
                    (server, role) => externalMcpBackend(server, repository, workspace, process.execPath, home, codexHome, { role })
                )
            );
            const environment = chatgptSupergatewayEnvironment(
                { home, codexHome, repositoryRoot: repository },
                workspace,
                process.execPath,
                process.env.PATH ?? "/usr/bin:/bin"
            );
            const deadlineBinding = admitExternalConversation({
                home,
                codexHome,
                workspace,
                role: "orchestrator",
                conversationId: "command-deadline-conv"
            });
            admitExternalConversation({
                home,
                codexHome,
                workspace,
                role: "orchestrator",
                conversationId: "unrelated-conversation"
            });
            const admission = createGatewayAdmission({
                repositoryRoot: repository,
                node: process.execPath,
                home,
                codexHome,
                catalogueWorkspace: workspace,
                runtimeSource: path.join(repository, "runtime", "src")
            });
            pool = await startChatgptBackendPool(readBackendPoolConfig(root), {
                gatewayEnv: environment,
                commandsScheduler: new CommandScheduler(),
                admission,
                // A real test invocation lasts longer than this generic RPC deadline.
                toolCallTimeoutMs: 500,
                // Stands in for the hosted tunnel deadline: long enough for the
                // ordinary 1.5-second run on an idle host, short enough to
                // exercise the receipt.
                hostedResponseBudgetMs: 4000
            });
            gateway = await startSupergatewayServer(
                resolveSupergateway(path.join(repository, "runtime", "src")),
                config,
                workspace,
                {
                    ...environment,
                    [CHATGPT_MCP_POOL_PORT_ENV]: String(pool.port),
                    [CHATGPT_MCP_POOL_TOKEN_ENV]: pool.token
                },
                port
            );
            const connect = async () => {
                const client = new Client({ name: "command-deadline", version: "1" });
                clients.push(client);
                await client.connect(
                    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/chatgpt/mcp`), {
                        requestInit: { headers: { Authorization: `Bearer ${token}` } }
                    })
                );
                return client;
            };
            const [primary, inspector] = await Promise.all([connect(), connect()]);
            // The profile command is only listed when the workspace's profile and
            // its executable resolve on this host; say so rather than "Unknown tool".
            assert.ok(
                (await primary.listTools()).tools.some((tool) => tool.name === "commands__test"),
                "the pnpm-node profile's test command is not listed; is pnpm installed in $PNPM_HOME?"
            );
            const callPrimary = inConversation(primary, "command-deadline-conv");
            const callInspector = inConversation(inspector, "command-deadline-conv");
            // The first command response is either its short terminal result or
            // the durable native task receipt. Repeated submission keys recover
            // the retained terminal result when available, otherwise the receipt;
            // native Tasks remain a fallback.
            const testCall = (idempotencyKey: string) => ({ name: "commands__test", arguments: { idempotencyKey } });
            const taskResult = (taskId: string) =>
                primary.request(
                    {
                        method: "tasks/result",
                        params: { taskId, _meta: { "openai/session": "command-deadline-conv" } }
                    },
                    CallToolResultSchema,
                    { timeout: 30_000 }
                );
            const settledRun = async (key: string) => {
                const submission = await callPrimary(testCall(key), undefined, { timeout: 30_000 });
                const metadata = (submission._meta as Record<string, { status?: string; taskId?: string }> | undefined)?.["autodev/hosted-command"];
                const result = submission.structuredContent as { status?: string } | undefined;
                if (metadata?.taskId && (result === undefined || result.status === "running" || result.status === "settled")) {
                    return taskResult(metadata.taskId);
                }
                return submission;
            };
            const start = performance.now();
            const execution = settledRun("first-ungated");
            void execution.catch(() => undefined);
            const status = await callInspector({
                name: "commands__git_status",
                arguments: {}
            });
            assert.equal(status.isError, false, JSON.stringify(status));
            // A hosted command that runs and fails is a delivered, structured
            // outcome rather than an error ChatGPT would raise as an exception.
            const failedShow = await callInspector({ name: "commands__git_show", arguments: { revision: "no-such-revision-xyz" } });
            assert.equal(failedShow.isError ?? false, false, JSON.stringify(failedShow));
            assert.equal((failedShow.structuredContent as { status?: string }).status, "failed", JSON.stringify(failedShow));
            assert.notEqual((failedShow.structuredContent as { exitCode?: number }).exitCode, 0);
            const result = await execution;
            assert.notEqual(result.isError, true, JSON.stringify(result));
            assert.match(JSON.stringify(result), /approved-command-completed/u);
            assert.ok(performance.now() - start >= 1500);
            // The actual mutation guard must settle, not merely allow inspection.
            const followup = await settledRun("second-ungated");
            assert.notEqual(followup.isError, true, JSON.stringify(followup));
            assert.match(JSON.stringify(followup), /approved-command-completed/u);

            // A hosted call outliving its response budget answers with a typed
            // receipt; a repeated submission key recovers that same receipt, a
            // dropped connection loses nothing, and only one run ever starts.
            const goals = admission.workspaceControl!.goals;
            goals.set(
                deadlineBinding,
                chatgptGoalSetInputSchema.parse({
                    title: "Complete after hosted runs",
                    idempotencyKey: "hosted-runs-settle",
                    expectedRevision: 0,
                    acceptanceCriteria: ["Tests pass"]
                })
            );
            const runLog = path.join(workspace, "runs.log");
            const runs = () => readFileSync(runLog, "utf8").split("\n").filter(Boolean).length;
            const hostedGate = path.join(workspace, ".task-gate");
            writeFileSync(hostedGate, "");
            const runsBefore = runs();
            const receiptOf = (receipt: Awaited<ReturnType<typeof callPrimary>>) => {
                const meta = (
                    receipt._meta as Record<string, { status?: string; taskId?: string; phase?: string; deadlineMs?: number }> | undefined
                )?.["autodev/hosted-command"];
                // ChatGPT raises every isError result as an exception, so a run
                // still in progress is a typed `running` result, never an error.
                assert.equal(receipt.isError ?? false, false, JSON.stringify(receipt));
                assert.deepEqual(
                    {
                        commandId: (receipt.structuredContent as { commandId?: string }).commandId,
                        status: (receipt.structuredContent as { status?: string }).status,
                        executionId: (receipt.structuredContent as { executionId?: string }).executionId,
                        progress: (receipt.structuredContent as { progress?: string }).progress,
                        deadlineMs: (receipt.structuredContent as { deadlineMs?: number }).deadlineMs
                    },
                    {
                        commandId: "test",
                        status: "running",
                        executionId: meta?.taskId,
                        progress: meta?.phase,
                        deadlineMs: meta?.deadlineMs
                    }
                );
                assert.equal(meta?.status, "working", JSON.stringify(receipt));
                // Bounded progress: the backend's scheduling phase and the
                // approved deadline that bounds how long the run may continue.
                // This fixture's test command is supplied by the Node profile,
                // not the base catalogue. The gateway must use that exact
                // approved deadline, not its generic request timeout.
                assert.equal(meta?.deadlineMs, 600_000, JSON.stringify(receipt));
                assert.match(
                    meta?.phase ?? "",
                    /^(?:Command executing(?:\.| \([\s\S]+)|Waiting for command admission\.|Verifying command workspace inputs\.)$/u,
                    JSON.stringify(receipt)
                );
                assert.match(JSON.stringify(receipt.content), /approved \d+s deadline/u);
                assert.match(JSON.stringify(receipt.content), /execution_result/u);
                return meta!.taskId!;
            };
            const firstSubmissionStarted = performance.now();
            const firstReceipt = receiptOf(await callPrimary(testCall("gated"), undefined, { timeout: 30_000 }));
            assert.ok(
                performance.now() - firstSubmissionStarted <= 10_000,
                `hosted command receipt exceeded the 10 second target: ${Math.round(performance.now() - firstSubmissionStarted)}ms`
            );
            // The goal checks recorded for that one run.
            const runChecks = () =>
                goals.get(deadlineBinding).goal!.observedChecks.filter((check) => check.name === "test" && check.executionId === firstReceipt);
            const dropping = await connect();
            const dropped = inConversation(dropping, "command-deadline-conv")(testCall("gated"), undefined, {
                timeout: 30_000
            });
            void dropped.catch(() => undefined);
            await delay(300);
            await dropping.close();
            const repeatedSubmission = await callPrimary(testCall("gated"), undefined, { timeout: 30_000 });
            assert.equal(receiptOf(repeatedSubmission), firstReceipt);
            assert.equal(runs(), runsBefore + 1);
            // Every receipt for the run observes one goal check, not one per call.
            const pendingChecks = runChecks();
            assert.deepEqual(
                pendingChecks.map(({ outcome }) => outcome),
                ["pending"],
                JSON.stringify(goals.get(deadlineBinding).goal!.observedChecks)
            );
            const recovered = await taskResult(firstReceipt);
            const repeatedReceipt = await callPrimary(testCall("gated"), undefined, { timeout: 30_000 });
            const repeatedMetadata = (repeatedReceipt._meta as Record<string, { status?: string; taskId?: string }> | undefined)?.[
                "autodev/hosted-command"
            ];
            assert.equal(repeatedMetadata?.status, "settled");
            assert.equal(repeatedMetadata?.taskId, firstReceipt);
            assert.deepEqual(
                {
                    commandId: (repeatedReceipt.structuredContent as { commandId?: string }).commandId,
                    status: (repeatedReceipt.structuredContent as { status?: string }).status,
                    exitCode: (repeatedReceipt.structuredContent as { exitCode?: number | null }).exitCode,
                    stdout: (repeatedReceipt.structuredContent as { stdout?: string }).stdout,
                    stderr: (repeatedReceipt.structuredContent as { stderr?: string }).stderr,
                    outputTruncated: (repeatedReceipt.structuredContent as { outputTruncated?: boolean }).outputTruncated,
                    executionId: (repeatedReceipt.structuredContent as { executionId?: string }).executionId
                },
                {
                    commandId: "test",
                    status: "settled",
                    exitCode: null,
                    stdout: "",
                    stderr: "",
                    outputTruncated: false,
                    executionId: firstReceipt
                },
                "submission recovery reports settlement identity without the terminal command outcome"
            );
            assert.match(JSON.stringify(repeatedReceipt.content), /execution_result/u);
            const repeated = await taskResult(firstReceipt);
            assert.deepEqual(repeated, recovered, "native terminal retrieval must be repeatable");
            assert.notEqual(recovered.isError, true, JSON.stringify(recovered));
            assert.match(JSON.stringify(recovered), /approved-command-completed/u);
            assert.equal(runs(), runsBefore + 1);

            const commandScope = resolveCommandsScope({
                moduleDirectory: path.join(repository, "runtime/src/mcp"),
                env: environment,
                home,
                args: ["--role", "orchestrator", "--workspace", workspace]
            });
            const nativeResultExpiresAt = Date.now() - 1;
            const taskRecordPath = path.join(commandScope.taskDirectory, firstReceipt + ".json");
            const expiredRecord = JSON.parse(readFileSync(taskRecordPath, "utf8")) as Record<string, unknown>;
            const previousResultExpiresAt = expiredRecord.expiresAt;
            assert.equal(typeof previousResultExpiresAt, "number");
            const indexDirectory = path.join(autodevRunDirectory(environment), "hosted-command-index");
            const indexPath = readdirSync(indexDirectory)
                .map((name) => path.join(indexDirectory, name))
                .find((file) => {
                    const entries = JSON.parse(readFileSync(file, "utf8")) as Array<{ taskId?: unknown }>;
                    return entries.some((entry) => entry.taskId === firstReceipt);
                });
            assert.ok(indexPath, "the hosted submission binding is durably indexed");
            const indexEntries = JSON.parse(readFileSync(indexPath, "utf8")) as Array<Record<string, unknown>>;
            const indexEntry = indexEntries.find((entry) => entry.taskId === firstReceipt);
            assert.ok(indexEntry, "the hosted index retains the original task identity");
            // The native owner and the rollback-readable persisted index must
            // agree on the original deadline. Expire both actual persisted
            // fields, not the in-memory normalized nativeResultExpiresAt alias.
            assert.equal(indexEntry.resultExpiresAt, previousResultExpiresAt);
            assert.equal(Object.hasOwn(indexEntry, "nativeResultExpiresAt"), false);
            expiredRecord.expiresAt = nativeResultExpiresAt;
            indexEntry.resultExpiresAt = nativeResultExpiresAt;
            writeFileSync(taskRecordPath, JSON.stringify(expiredRecord), { mode: 0o600 });
            writeFileSync(indexPath, JSON.stringify(indexEntries), { mode: 0o600 });
            const expiredReceipt = await callPrimary(testCall("gated"), undefined, { timeout: 30_000 });
            assert.equal((expiredReceipt.structuredContent as { resultExpired?: boolean }).resultExpired, true, JSON.stringify(expiredReceipt));
            assert.equal((expiredReceipt.structuredContent as { status?: string }).status, "settled", JSON.stringify(expiredReceipt));
            assert.match(JSON.stringify(expiredReceipt.content), /result is no longer available/u);
            assert.doesNotMatch(JSON.stringify(expiredReceipt), /approved-command-completed/u);
            assert.equal(runs(), runsBefore + 1, "an expired hosted result cannot replay the original command");

            const settled = runChecks();
            assert.equal(settled.length, 1, JSON.stringify(settled));
            assert.notEqual(settled[0]!.outcome, "pending");
            assert.equal(settled[0]!.id, pendingChecks[0]!.id);
            assert.equal(settled[0]!.startedAt, pendingChecks[0]!.startedAt);
            assert.equal(
                goals.get(deadlineBinding).goal!.observedChecks.filter((check) => check.name === "test" && check.outcome === "pending").length,
                0
            );

            // Repeating the submission returns its receipt promptly. The original
            // command remains active until an explicitly authenticated tasks/cancel.
            const beforeCancel = runs();
            const activeReceipt = await callPrimary(testCall("cancelled"), undefined, { timeout: 30_000 });
            const activeId = receiptOf(activeReceipt);
            const stillRunning = await callPrimary(testCall("cancelled"), undefined, { timeout: 30_000 });
            assert.equal(receiptOf(stillRunning), activeId);
            assert.equal(runs(), beforeCancel + 1);
            const taskCancellation = await inspector.request(
                { method: "tasks/cancel", params: { taskId: activeId, _meta: { "openai/session": "command-deadline-conv" } } },
                CancelTaskResultSchema,
                { timeout: 30_000 }
            );
            assert.equal(taskCancellation.status, "cancelled");
            const cancelledHosted = await settledRun("cancelled");
            assert.partialDeepStrictEqual(cancelledHosted.structuredContent, { commandId: "test", status: "cancelled", cleanupVerified: true });
            assert.equal(runs(), beforeCancel + 1, "recovering a cancelled submission cannot launch another command");
            const afterCancel = receiptOf(await callPrimary(testCall("after-cancel"), undefined, { timeout: 30_000 }));
            assert.notEqual(afterCancel, activeId, "a new key after cancellation starts a new native task");
            assert.equal(runs(), beforeCancel + 2, "the intentional new submission starts exactly one command");
            const completedAfterCancel = await settledRun("after-cancel");
            assert.match(JSON.stringify(completedAfterCancel), /approved-command-completed/u);
            assert.equal(runs(), beforeCancel + 2, "retrieving the new result does not start another command");
            rmSync(hostedGate);

            // Settled hosted runs -- delivered, and cancelled with nobody left to
            // collect the result -- are not active workspace work, so a goal whose
            // check passed on the current revision completes once every other
            // observed outcome is explained.
            // The check claims the workspace's current inputs. It carries
            // the coverage it was measured under, so completion re-observes
            // exactly those inputs rather than an unrelated set.
            const currentCoverage: CommandInputCoverage = { version: 1, roots: ["."], excluded: [] };
            const currentRevision = await observeCommandWorkspaceRevision(workspace, undefined, true, currentCoverage);
            assert.ok(currentRevision.revision, JSON.stringify(currentRevision));
            goals.recordObservedCheck(deadlineBinding, {
                source: "gateway_command",
                name: "test",
                scope: "paths=tests/current.test.ts",
                outcome: "passed",
                startedAt: new Date().toISOString(),
                inputRevision: currentRevision.revision,
                inputCoverage: currentCoverage
            });
            const evidence = summarizeGoalEvidence(goals.get(deadlineBinding).goal!);
            const current = evidence.passed.find((reference) => reference.scope === "paths=tests/current.test.ts");
            assert.ok(current, JSON.stringify(evidence));
            const completion = await callPrimary({
                name: "workspace_goals__update_goal",
                arguments: {
                    expectedRevision: 1,
                    idempotencyKey: "hosted-runs-complete",
                    status: "completion_requested",
                    evidence: ["Tests passed"],
                    completionReport: {
                        summary: "Tests pass on the current revision",
                        criteria: [
                            { criterion: "Tests pass", status: "met", evidence: "The current revision's test run passed", observations: [current.id] }
                        ],
                        failures: evidence.outstanding.map(({ id }) => ({
                            observation: id,
                            explanation: "A cancelled fixture run, superseded by the passing run."
                        }))
                    }
                }
            });
            assert.partialDeepStrictEqual(completion.structuredContent, { goalStatus: "completed" });
            assert.equal((completion.structuredContent as { completionHeldBy?: string }).completionHeldBy, undefined);
            goals.clear(deadlineBinding, { idempotencyKey: "hosted-runs-clear", expectedRevision: 2 });

            // Exercise native MCP through the same combined surface. Each
            // connection is fresh, just as it can be across hosted requests.
            assert.ok(primary.getServerCapabilities()?.tasks?.list);
            const tools = await primary.listTools();
            assert.equal(tools.tools.find((tool) => tool.name === "commands__test")?.execution?.taskSupport, "optional");
            // Keep the task command busy past receipt delivery with the same
            // finite fixture delay, independent of process startup and CPU load.
            const taskGate = path.join(workspace, ".task-gate");
            writeFileSync(taskGate, "");
            const identity = { "openai/session": "command-deadline-conv" };
            const startTask = (client: Client) =>
                client.request(
                    {
                        method: "tools/call",
                        params: { name: "commands__test", arguments: {}, task: { ttl: 30_000 }, _meta: identity }
                    },
                    CreateTaskResultSchema,
                    { timeout: 20_000 }
                );
            const { task } = await startTask(primary);
            assert.equal(task.status, "working");
            await primary.close();
            await assert.rejects(
                inspector.request({ method: "tasks/list", params: {} }, ListTasksResultSchema),
                /workspace|binding|identity|conversation|admission/iu
            );
            const unboundListing = await probeNativeTaskListing(new URL(`http://127.0.0.1:${String(port)}/chatgpt/mcp`), token, {
                expectUnboundRefusal: true
            });
            assert.equal(unboundListing.status, "unbound-refusal");
            const wrongIdentity = { "openai/session": "unrelated-conversation" };
            await assert.rejects(
                inspector.request({ method: "tasks/get", params: { taskId: task.taskId, _meta: wrongIdentity } }, GetTaskResultSchema),
                /task not found/iu
            );
            const otherTasks = await inspector.request({ method: "tasks/list", params: { _meta: wrongIdentity } }, ListTasksResultSchema);
            assert.deepEqual(otherTasks.tasks, []);
            const reconnected = await connect();
            const observed = await reconnected.request(
                { method: "tasks/get", params: { taskId: task.taskId, _meta: identity } },
                GetTaskResultSchema
            );
            assert.equal(observed.taskId, task.taskId);
            const listed = await inspector.request({ method: "tasks/list", params: { _meta: identity } }, ListTasksResultSchema);
            assert.ok(listed.tasks.some((entry) => entry.taskId === task.taskId));
            const completed = await reconnected.request(
                { method: "tasks/result", params: { taskId: task.taskId, _meta: identity } },
                CallToolResultSchema,
                { timeout: 30_000 }
            );
            assert.equal(completed.structuredContent?.exitCode, 0, JSON.stringify(completed));
            assert.match(JSON.stringify(completed), /approved-command-completed/u);

            const pending = (await startTask(inspector)).task;
            const cancelled = await inspector.request(
                { method: "tasks/cancel", params: { taskId: pending.taskId, _meta: identity } },
                CancelTaskResultSchema
            );
            assert.equal(cancelled.status, "cancelled");
        } finally {
            await Promise.allSettled(clients.map((client) => client.close()));
            await stopProcess(gateway);
            await pool?.close();
            rmSync(root, { recursive: true, force: true });
        }
    }
);
