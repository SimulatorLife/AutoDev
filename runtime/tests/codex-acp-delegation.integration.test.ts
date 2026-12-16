import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";

import { AGENT_METHODS, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

import { type SseEvent, startRecorder } from "../../.rulesync/skills/autodev-request-capture/scripts/responses-recorder.ts";
import { buildAcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { SESSION_GRANT_META_KEY, verifySessionGrant } from "../src/mcp/session-grant.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";
import { createAcpRoleClient } from "../src/xacpx/acp-permissions.ts";

const MODEL = "gpt-5.4";
const ROOT_PROMPT = "Check which delegation tools are available.";
const GATEWAY_PATH = "/local/orchestrator/xacpx/mcp";
const LOCAL_HOST = "127.0.0.1";
const TOOL_NAMESPACE = "mcp__xacpx";
const TOOL_NAME = "delegate_request";
const CALL_ID = "call_delegation_probe";

type Tool = { name?: string; tools?: Tool[] };
type CapturedRequest = {
    url: string;
    body: { tools?: Tool[]; input?: Array<{ type?: string; tools?: Tool[]; call_id?: string; output?: unknown }> };
};

function toolNames(tools: Tool[]): string[] {
    return tools.flatMap((tool) => [tool.name ?? "", ...toolNames(tool.tools ?? [])]).filter(Boolean);
}

function toolCatalogue(request: CapturedRequest): Tool[] {
    return [
        ...(request.body.tools ?? []),
        ...(request.body.input ?? []).filter((item) => item.type === "additional_tools").flatMap((item) => item.tools ?? [])
    ];
}

function completedTurn(id: string, item?: Record<string, unknown>): SseEvent[] {
    const response = { id, model: MODEL };
    return [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        ...(item
            ? [
                  { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
                  { type: "response.output_item.done", output_index: 0, item: { ...item, status: "completed" } }
              ]
            : []),
        { type: "response.completed", response: { ...response, status: "completed", output: item ? [item] : [] } }
    ];
}

test("[host] pinned Codex ACP hides native delegation from Responses and calls XACPX through the gateway client", { timeout: 30_000 }, async (t) => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-codex-acp-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    const workspace = path.join(home, "workspace");
    mkdirSync(workspace);
    ensureLocalAdmission(codexHome);
    const admission = readLocalAdmission(codexHome);
    assert.ok(admission);
    const delegationArguments = { targetAgent: "explorer", task: "Return the fixture result.", workingDirectory: workspace };
    const observedCalls: Array<{ args: unknown; grant: unknown }> = [];

    // The fixture replaces the gateway service. AutoDev's production gateway client,
    // authentication header and signed role grant still travel over loopback.
    const gateway = createServer(async (request, response) => {
        if (request.url !== GATEWAY_PATH || request.headers.authorization !== "Bearer " + admission.key) {
            response.writeHead(404).end();
            return;
        }
        const server = new McpServer({ name: "xacpx", version: "1.0.0" });
        server.registerTool(
            TOOL_NAME,
            { inputSchema: { targetAgent: z.string(), task: z.string(), workingDirectory: z.string() } },
            (arguments_, extra) => {
                const token = extra._meta?.[SESSION_GRANT_META_KEY];
                observedCalls.push({ args: arguments_, grant: typeof token === "string" ? verifySessionGrant(admission.secret, token) : null });
                return { content: [{ type: "text", text: "delegation fixture" }] };
            }
        );
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        response.on("close", () => void server.close());
        try {
            await server.connect(transport);
            await transport.handleRequest(request, response);
        } catch {
            response.destroy();
        }
    });
    gateway.listen(0, LOCAL_HOST);
    await once(gateway, "listening");
    await using _gatewayLifetime = gateway;
    const gatewayAddress = gateway.address();
    assert.ok(gatewayAddress && typeof gatewayAddress !== "string");
    writeFileSync(path.join(codexHome, "mcp-gateway", "gateway.json"), JSON.stringify({ mcpPort: gatewayAddress.port }), { mode: 0o600 });

    for (const scenario of ["native-v1", "native-v2", "managed"] as const) {
        const record = path.join(home, scenario + ".jsonl");
        const isManaged = scenario === "managed";
        const delegationCall = isManaged
            ? {
                  id: "fc_delegation_probe",
                  type: "function_call",
                  call_id: CALL_ID,
                  namespace: TOOL_NAMESPACE,
                  name: TOOL_NAME,
                  arguments: JSON.stringify(delegationArguments)
              }
            : undefined;
        await using recorder = await startRecorder({
            record,
            turns: [completedTurn("resp_probe_1", delegationCall), completedTurn("resp_probe_2")]
        });
        const address = recorder.address();
        assert.ok(address && typeof address !== "string");
        writeFileSync(
            path.join(codexHome, "config.toml"),
            [
                'model_provider = "capture"',
                "analytics.enabled = false",
                "",
                "[agents]",
                "enabled = true",
                "",
                "[features]",
                "multi_agent_v2 = " + (scenario !== "native-v1"),
                "",
                "[model_providers.capture]",
                'name = "capture"',
                'base_url = "http://127.0.0.1:' + address.port + '/v1"',
                'wire_api = "responses"',
                "requires_openai_auth = false",
                "request_max_retries = 0",
                "stream_max_retries = 0",
                // Standalone configuration can contain an existing disabled
                // registration. The managed session must replace it with its
                // own signed grant rather than deduplicate by server name.
                ...(isManaged ? ["", "[mcp_servers.xacpx]", `command = ${JSON.stringify(process.execPath)}`, "enabled = false"] : [])
            ].join("\n")
        );

        const spec = buildAcpProviderLaunchSpec({
            provider: "codex",
            role: "orchestrator",
            model: MODEL,
            cwd: workspace,
            systemPrompt: ROOT_PROMPT,
            sessionId: "probe-" + scenario,
            env: { HOME: home, CODEX_HOME: codexHome, PATH: process.env.PATH }
        });
        const xacpx = spec.acpMcpServers.find(({ name }) => name === "xacpx");
        assert.ok(xacpx);
        // Controls vary only native delegation; retain the managed MCP startup policy.
        const config = JSON.parse(spec.env.CODEX_CONFIG!) as Record<string, unknown>;
        if (!isManaged) {
            delete config.agents;
            delete config.features;
        }
        const environment = { ...spec.env, CODEX_CONFIG: JSON.stringify(config) };
        const child = spawn(spec.program, [...spec.programArgs, ...spec.args], {
            cwd: workspace,
            env: {
                ...environment,
                CODEX_API_KEY: "fixture-key",
                DEFAULT_AUTH_REQUEST: JSON.stringify({ methodId: "api-key" }),
                // Use the ACP permission callback for the fixture tool instead of needing a model-backed guardian response.
                INITIAL_AGENT_MODE: "workspace-write"
            },
            stdio: ["pipe", "pipe", "pipe"]
        });
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            stderr = (stderr + chunk).slice(-2000);
        });
        const client = createAcpRoleClient("orchestrator", "autodev-codex-delegation-test").connect(
            ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>)
        );
        const requestOptions = { cancellationSignal: t.signal, stopWaitingOnCancel: true };
        try {
            await client.agent.request(AGENT_METHODS.initialize, { protocolVersion: PROTOCOL_VERSION }, requestOptions);
            const { sessionId } = await client.agent.request(AGENT_METHODS.session_new, { cwd: workspace, mcpServers: [xacpx] }, requestOptions);
            const result = await client.agent.request(
                AGENT_METHODS.session_prompt,
                { sessionId, prompt: [{ type: "text", text: ROOT_PROMPT }] },
                requestOptions
            );
            assert.equal(result.stopReason, "end_turn");
        } catch (error) {
            throw new Error(scenario + " failed: " + stderr, { cause: error });
        } finally {
            if (child.exitCode === null && child.signalCode === null) {
                const exit = once(child, "close");
                child.stdin.end();
                const stop = setTimeout(() => child.kill(), 2000);
                try {
                    await exit;
                } finally {
                    clearTimeout(stop);
                }
            }
        }

        const requests = readFileSync(record, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as CapturedRequest);
        const responses = requests.filter((entry) => entry.url === "/v1/responses");
        const [request] = responses;
        assert.ok(request, "the adapter must make a Responses request");
        const tools = toolCatalogue(request);
        const names = toolNames(tools);
        const xacpxNamespace = tools.find(({ name }) => name === TOOL_NAMESPACE);
        assert.ok(
            xacpxNamespace?.tools?.some(({ name }) => name === TOOL_NAME),
            `${scenario}: missing XACPX tool; advertised names: ${JSON.stringify(names)}; adapter stderr: ${stderr}`
        );
        assert.equal(names.includes("multi_agent_v1"), scenario === "native-v1", JSON.stringify(names));
        assert.equal(names.includes("collaboration"), scenario === "native-v2", JSON.stringify(names));
        assert.equal(names.includes("spawn_agent"), !isManaged, JSON.stringify(names));
        if (!isManaged) continue;
        const toolResult = responses
            .flatMap(({ body }) => body.input ?? [])
            .find(({ type, call_id }) => type === "function_call_output" && call_id === CALL_ID);
        assert.match(JSON.stringify(toolResult?.output ?? null), /delegation fixture/u);
    }
    assert.equal(observedCalls.length, 1);
    assert.partialDeepStrictEqual(observedCalls[0], {
        args: delegationArguments,
        grant: { workspace, role: "orchestrator", session: "probe-managed", runtimeSession: true }
    });
});
