import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";

import { AGENT_METHODS, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isRecord } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { sseBody, type SseEvent, startRecorder } from "../../.rulesync/skills/autodev-request-capture/scripts/responses-recorder.ts";
import { buildAcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { SESSION_GRANT_META_KEY, verifySessionGrant } from "../src/mcp/session-grant.ts";
import { lookupRetainedScopedTaskEvidence } from "../src/router/xacpx-journal.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";
import { createAcpRoleClient } from "../src/xacpx/acp-permissions.ts";
import { lookupScopedCoordinatorTaskEvidence } from "../src/xacpx/coordinator-journal.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { createSeededRoutingPolicy, issueTestDelegationContext, rpcOk } from "./support/xacpx-ipc.ts";

const MODEL = "gpt-5.4";
const ROOT_PROMPT = "Check which delegation tools are available.";
const GATEWAY_PATH = "/local/orchestrator/xacpx/mcp";
const LOCAL_HOST = "127.0.0.1";
const TOOL_NAMESPACE = "mcp__xacpx";
const TOOL_NAME = "delegate_request";
const CALL_ID = "call_delegation_probe";
const DOC_TOOLS = {
    filesystem: "read_text_file",
    context7: "resolve-library-id",
    exa: "web_search_exa",
    googleDeveloperKnowledge: "search_documents",
    openaiDeveloperDocs: "search_openai_docs"
} as const;
// Codex exposes a Python identifier to the model and dispatches the original MCP name.
const DOC_MODEL_TOOLS = { ...DOC_TOOLS, context7: "resolve_library_id" } as const;
const DOC_SERVERS = (Object.keys(DOC_TOOLS) as Array<keyof typeof DOC_TOOLS>).filter((name) => name !== "filesystem");

type Tool = { type?: string; name?: string; namespace?: string; tools?: Tool[]; defer_loading?: boolean };
type CapturedRequest = {
    url: string;
    body: { model?: string; tools?: Tool[]; input?: Array<{ type?: string; tools?: Tool[]; call_id?: string; output?: unknown }> };
};

// The adapter may ask a separate model for a title before the first task turn.
function isScenarioRequest({ url, body }: { url: string | undefined; body: unknown }): boolean {
    return url === "/v1/responses" && isRecord(body) && body.model === MODEL;
}

function toolNames(tools: Tool[]): string[] {
    return tools.flatMap((tool) => [tool.name ?? "", ...toolNames(tool.tools ?? [])]).filter(Boolean);
}

function describeToolCatalogue(tools: Tool[]): unknown[] {
    // Capture only the tool identity and discovery shape; never include
    // instructions, arguments, credentials or full recorded requests.
    return tools.map(({ type, name, namespace, defer_loading, tools: children }) => ({
        type,
        name,
        namespace,
        defer_loading,
        ...(children && { tools: describeToolCatalogue(children) })
    }));
}

function toolCatalogue(request: CapturedRequest): Tool[] {
    return [
        ...(request.body.tools ?? []),
        ...(request.body.input ?? []).filter((item) => item.type === "additional_tools").flatMap((item) => item.tools ?? [])
    ];
}

function completedTurn(id: string, items: readonly Record<string, unknown>[] = []): SseEvent[] {
    const response = { id, model: MODEL };
    return [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        ...items.flatMap((item, output_index) => [
            { type: "response.output_item.added", output_index, item: { ...item, arguments: "", status: "in_progress" } },
            { type: "response.output_item.done", output_index, item: { ...item, status: "completed" } }
        ]),
        { type: "response.completed", response: { ...response, status: "completed", output: items } }
    ];
}

type ScenarioName = "native-v1" | "native-v2" | "managed" | "docs" | "missing-docs";
type ObservedGatewayCall = { server: string; args: unknown; grant: unknown };

interface ScenarioDefinition {
    readonly name: ScenarioName;
    readonly record: string;
    readonly isDocumentation: boolean;
    readonly isManaged: boolean;
    readonly isMissingDocumentation: boolean;
    readonly role: "docs-researcher" | "orchestrator";
    readonly calls: Array<Record<string, unknown>>;
}

interface DelegationFixture {
    readonly home: string;
    readonly codexHome: string;
    readonly workspace: string;
    readonly admission: NonNullable<ReturnType<typeof readLocalAdmission>>;
    readonly delegationArguments: { targetAgent: string; task: string; workingDirectory: string };
    readonly observedCalls: ObservedGatewayCall[];
    readonly signal: AbortSignal;
    readonly setDocumentationServerOmitted: (isOmitted: boolean) => void;
}

function createGatewayServer(
    admission: NonNullable<ReturnType<typeof readLocalAdmission>>,
    observedCalls: ObservedGatewayCall[],
    isDocumentationServerOmitted: () => boolean
) {
    return createServer(async (request, response) => {
        const documentationServer = Object.keys(DOC_TOOLS).find((name) => request.url === "/local/docs-researcher/" + name + "/mcp");
        const serverName = request.url === GATEWAY_PATH ? "xacpx" : documentationServer;
        if (
            !serverName ||
            (serverName === "googleDeveloperKnowledge" && isDocumentationServerOmitted()) ||
            request.headers.authorization !== "Bearer " + admission.key
        ) {
            response.writeHead(404).end();
            return;
        }
        const server = new McpServer({ name: serverName, version: "1.0.0" });
        const toolName = serverName === "xacpx" ? TOOL_NAME : DOC_TOOLS[serverName as keyof typeof DOC_TOOLS];
        const inputSchema: Record<string, z.ZodString> =
            serverName === "xacpx" ? { targetAgent: z.string(), task: z.string(), workingDirectory: z.string() } : { query: z.string() };
        server.registerTool(toolName, { inputSchema }, (arguments_, extra) => {
            const token = extra._meta?.[SESSION_GRANT_META_KEY];
            observedCalls.push({
                server: serverName,
                args: arguments_,
                grant: typeof token === "string" ? verifySessionGrant(admission.secret, token) : null
            });
            return { content: [{ type: "text", text: serverName === "xacpx" ? "delegation fixture" : "documentation fixture: " + serverName }] };
        });
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        response.on("close", () => void server.close());
        try {
            await server.connect(transport);
            await transport.handleRequest(request, response);
        } catch {
            response.destroy();
        }
    });
}

function createScenarioDefinition(
    name: ScenarioName,
    home: string,
    delegationArguments: DelegationFixture["delegationArguments"]
): ScenarioDefinition {
    const isDocumentation = name === "docs" || name === "missing-docs";
    const isManaged = isDocumentation || name === "managed";
    const delegationCall =
        name === "managed"
            ? {
                  id: "fc_delegation_probe",
                  type: "function_call",
                  call_id: CALL_ID,
                  namespace: TOOL_NAMESPACE,
                  name: TOOL_NAME,
                  arguments: JSON.stringify(delegationArguments)
              }
            : undefined;
    const calls = isDocumentation
        ? DOC_SERVERS.map((server, index) => ({
              id: "fc_docs_" + index,
              type: "function_call",
              call_id: "call_docs_" + index,
              namespace: "mcp__" + server,
              name: DOC_MODEL_TOOLS[server],
              arguments: JSON.stringify({ query: "fixture documentation" })
          }))
        : delegationCall
          ? [delegationCall]
          : [];
    return {
        name,
        record: path.join(home, name + ".jsonl"),
        isDocumentation,
        isManaged,
        isMissingDocumentation: name === "missing-docs",
        role: isDocumentation ? "docs-researcher" : "orchestrator",
        calls
    };
}

function writeScenarioConfig(codexHome: string, definition: ScenarioDefinition, recorderPort: number): void {
    const registeredServers = definition.isDocumentation ? DOC_SERVERS : ["xacpx"];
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
            "multi_agent_v2 = " + (definition.name !== "native-v1"),
            "",
            "[model_providers.capture]",
            'name = "capture"',
            'base_url = "http://127.0.0.1:' + recorderPort + '/v1"',
            'wire_api = "responses"',
            "requires_openai_auth = false",
            "request_max_retries = 0",
            "stream_max_retries = 0",
            // Standalone configuration can contain an existing disabled
            // registration. The managed session must replace it with its
            // own signed grant rather than deduplicate by server name.
            ...(definition.isManaged
                ? [
                      ...[...registeredServers, "ungranted-custom"].flatMap((name) => [
                          "",
                          "[mcp_servers." + name + "]",
                          "command = " + JSON.stringify(process.execPath),
                          'args = ["--version"]',
                          "enabled = " + (name === "ungranted-custom"),
                          // Standalone tool choices must not mask the managed
                          // session's signed role inventory either.
                          ...(name === "context7" ? ['enabled_tools = ["stale-root-tool"]'] : []),
                          ...(name === "googleDeveloperKnowledge" ? ['disabled_tools = ["search_documents"]'] : [])
                      ])
                  ]
                : [])
        ].join("\n"),
        { mode: 0o600 }
    );
}

function readRecordedRequests(record: string): CapturedRequest[] {
    const captured = readFileSync(record, "utf8").trim();
    return captured ? captured.split("\n").map((line) => JSON.parse(line) as CapturedRequest) : [];
}

async function runScenarioSession(
    definition: ScenarioDefinition,
    fixture: DelegationFixture,
    registrations: ReturnType<typeof buildAcpProviderLaunchSpec>["acpMcpServers"],
    program: string,
    arguments_: readonly string[],
    environment: NodeJS.ProcessEnv,
    inspectSession?: (session: { sessionId: string; _meta?: Record<string, unknown> | null }) => void
): Promise<string> {
    const child = spawn(program, arguments_, {
        cwd: fixture.workspace,
        env: environment,
        stdio: ["pipe", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-2000);
    });
    const client = createAcpRoleClient(definition.role, "autodev-codex-delegation-test").connect(
        ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>)
    );
    const requestOptions = { cancellationSignal: fixture.signal, stopWaitingOnCancel: true };
    try {
        await client.agent.request(AGENT_METHODS.initialize, { protocolVersion: PROTOCOL_VERSION }, requestOptions);
        if (definition.isMissingDocumentation) {
            await assert.rejects(
                client.agent.request(AGENT_METHODS.session_new, { cwd: fixture.workspace, mcpServers: registrations }, requestOptions),
                (error: unknown) =>
                    error instanceof RequestError &&
                    (error.data as { autodevFailureClass?: string } | undefined)?.autodevFailureClass === "tool_channel_unavailable"
            );
            const requests = readRecordedRequests(definition.record);
            assert.equal(
                requests.some((entry) => entry.url === "/v1/responses"),
                false,
                "no model request after missing required MCP"
            );
            return stderr;
        }
        const session = await client.agent.request(AGENT_METHODS.session_new, { cwd: fixture.workspace, mcpServers: registrations }, requestOptions);
        assert.ok(isRecord(session));
        const sessionId = session.sessionId;
        assert.ok(typeof sessionId === "string");
        if (inspectSession) {
            const meta = session._meta;
            assert.ok(meta === undefined || meta === null || isRecord(meta));
            inspectSession({ sessionId, ...(meta !== undefined && { _meta: meta }) });
            return stderr;
        }
        const result = await client.agent.request(
            AGENT_METHODS.session_prompt,
            { sessionId, prompt: [{ type: "text", text: ROOT_PROMPT }] },
            requestOptions
        );
        assert.ok(result && typeof result === "object" && "stopReason" in result);
        assert.equal(result.stopReason, "end_turn");
    } catch (error) {
        throw new Error(definition.name + " failed: " + stderr, { cause: error });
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
    return stderr;
}

function assertToolResult(responses: CapturedRequest[], callId: string, marker: string): void {
    const toolResult = responses
        .flatMap(({ body }) => body.input ?? [])
        .find(({ type, call_id }) => type === "function_call_output" && call_id === callId);
    assert.ok(JSON.stringify(toolResult?.output ?? null).includes(marker), "missing result for " + callId + " (" + marker + ")");
}

function assertScenarioRequests(
    definition: ScenarioDefinition,
    responses: CapturedRequest[],
    stderr: string,
    observedCalls: ObservedGatewayCall[]
): void {
    const [request] = responses;
    assert.ok(request, definition.name + ": the adapter must make a Responses request for " + MODEL);
    const tools = toolCatalogue(request);
    const names = toolNames(tools);
    assert.equal(names.includes("multi_agent_v1"), definition.name === "native-v1", JSON.stringify(names));
    assert.equal(names.includes("collaboration"), definition.name === "native-v2", JSON.stringify(names));
    assert.equal(names.includes("spawn_agent"), !definition.isManaged, JSON.stringify(names));
    if (definition.isDocumentation) {
        for (const [server, tool] of Object.entries(DOC_MODEL_TOOLS)) {
            assert.ok(
                tools.find(({ name }) => name === "mcp__" + server)?.tools?.some(({ name }) => name === tool),
                definition.name +
                    ": missing mcp__" +
                    server +
                    "." +
                    tool +
                    "; model-facing inventories by request: " +
                    JSON.stringify(responses.map((entry) => describeToolCatalogue(toolCatalogue(entry)))) +
                    "; observed gateway call servers: " +
                    JSON.stringify(observedCalls.map((call) => call.server))
            );
        }
        for (const [index, server] of DOC_SERVERS.entries()) {
            assertToolResult(responses, "call_docs_" + index, "documentation fixture: " + server);
        }
        assert.equal(names.includes("stale-root-tool"), false);
        for (const server of ["commands", "lsp", "xacpx", "ungranted-custom"]) {
            assert.equal(names.includes("mcp__" + server), false, server);
        }
        return;
    }
    assert.equal(names.includes("mcp__ungranted-custom"), false);
    const xacpxNamespace = tools.find(({ name }) => name === TOOL_NAMESPACE);
    assert.ok(
        xacpxNamespace?.tools?.some(({ name }) => name === TOOL_NAME),
        definition.name + ": missing XACPX tool; advertised names: " + JSON.stringify(names) + "; adapter stderr: " + stderr
    );
    if (definition.isManaged) assertToolResult(responses, CALL_ID, "delegation fixture");
}

async function runScenario(name: ScenarioName, fixture: DelegationFixture): Promise<void> {
    const definition = createScenarioDefinition(name, fixture.home, fixture.delegationArguments);
    fixture.setDocumentationServerOmitted(definition.isMissingDocumentation);
    await using recorder = await startRecorder({
        record: definition.record,
        shouldReplay: isScenarioRequest,
        turns: [completedTurn("resp_probe_1", definition.calls), completedTurn("resp_probe_2")]
    });
    const address = recorder.address();
    assert.ok(address && typeof address !== "string");
    writeScenarioConfig(fixture.codexHome, definition, address.port);

    const spec = buildAcpProviderLaunchSpec({
        provider: "codex",
        role: definition.role,
        model: MODEL,
        cwd: fixture.workspace,
        systemPrompt: ROOT_PROMPT,
        sessionId: "probe-" + name,
        env: { HOME: fixture.home, CODEX_HOME: fixture.codexHome, PATH: process.env.PATH }
    });
    const registrations = definition.isDocumentation
        ? [...spec.acpMcpServers]
        : spec.acpMcpServers.filter(({ name: serverName }) => serverName === "xacpx");
    assert.ok(registrations.length > 0);
    // Controls vary only native delegation; retain the managed MCP startup policy.
    const config = JSON.parse(spec.env.CODEX_CONFIG!) as Record<string, unknown>;
    if (!definition.isManaged) {
        delete config.agents;
        delete config.features;
    }
    const environment = {
        ...spec.env,
        CODEX_CONFIG: JSON.stringify(config),
        CODEX_API_KEY: "fixture-key",
        DEFAULT_AUTH_REQUEST: JSON.stringify({ methodId: "api-key" }),
        // Route MCP approvals through createAcpRoleClient instead of a separate model review.
        INITIAL_AGENT_MODE: "workspace-write",
        CODEX_ACP_PROMPT_SUGGESTIONS: "false"
    };
    const stderr = await runScenarioSession(definition, fixture, registrations, spec.program, [...spec.programArgs, ...spec.args], environment);
    if (definition.isMissingDocumentation) return;
    const responses = readRecordedRequests(definition.record).filter(isScenarioRequest);
    assertScenarioRequests(definition, responses, stderr, fixture.observedCalls);
}

function assertObservedGatewayCalls(
    observedCalls: ObservedGatewayCall[],
    delegationArguments: DelegationFixture["delegationArguments"],
    workspace: string
): void {
    assert.equal(observedCalls.length, 1 + DOC_SERVERS.length);
    assert.partialDeepStrictEqual(
        observedCalls.find(({ server }) => server === "xacpx"),
        {
            args: delegationArguments,
            grant: { workspace, role: "orchestrator", session: "probe-managed", runtimeSession: true }
        }
    );
    for (const server of DOC_SERVERS) {
        assert.partialDeepStrictEqual(
            observedCalls.find((call) => call.server === server),
            {
                args: { query: "fixture documentation" },
                grant: { workspace, role: "docs-researcher", session: "probe-docs", runtimeSession: true }
            }
        );
    }
}

test("Codex ACP background requests cannot consume delegation replay turns", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-codex-replay-"));
    const record = path.join(root.path, "requests.jsonl");
    await using recorder = await startRecorder({
        record,
        shouldReplay: isScenarioRequest,
        turns: [completedTurn("resp_first"), completedTurn("resp_second")]
    });
    const address = recorder.address();
    assert.ok(address && typeof address !== "string");
    const post = (model: string, url = "/v1/responses") =>
        fetch("http://" + LOCAL_HOST + ":" + address.port + url, { method: "POST", body: JSON.stringify({ model }) });
    assert.equal((await post("title-model")).status, 400);
    assert.match(await (await post(MODEL)).text(), /resp_first/u);
    assert.equal((await post(MODEL, "/v1/other")).status, 400);
    assert.match(await (await post(MODEL)).text(), /resp_second/u);
    const requests = readRecordedRequests(record);
    assert.equal(requests.length, 4);
    assert.deepEqual(requests.filter(isScenarioRequest), [requests[1], requests[3]]);
});

test("[host] pinned Codex ACP enforces role-scoped native MCP discovery and calls the gateway client", { timeout: 120_000 }, async (t) => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-codex-acp-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    const workspace = path.join(home, "workspace");
    mkdirSync(workspace);
    ensureLocalAdmission(codexHome);
    const admission = readLocalAdmission(codexHome);
    assert.ok(admission);
    const delegationArguments = { targetAgent: "explorer", task: "Return the fixture result.", workingDirectory: workspace };
    const observedCalls: ObservedGatewayCall[] = [];
    let isDocumentationServerOmitted = false;
    const gateway = createGatewayServer(admission, observedCalls, () => isDocumentationServerOmitted);
    gateway.listen(0, LOCAL_HOST);
    await once(gateway, "listening");
    await using _gatewayLifetime = gateway;
    const gatewayAddress = gateway.address();
    assert.ok(gatewayAddress && typeof gatewayAddress !== "string");
    writeFileSync(path.join(codexHome, "mcp-gateway", "gateway.json"), JSON.stringify({ mcpPort: gatewayAddress.port }), { mode: 0o600 });

    const fixture: DelegationFixture = {
        home,
        codexHome,
        workspace,
        admission,
        delegationArguments,
        observedCalls,
        signal: t.signal,
        setDocumentationServerOmitted: (isOmitted) => {
            isDocumentationServerOmitted = isOmitted;
        }
    };
    for (const scenario of ["native-v1", "native-v2", "managed", "docs", "missing-docs"] as const) {
        await runScenario(scenario, fixture);
    }
    assertObservedGatewayCalls(observedCalls, delegationArguments, workspace);
});

type OriginCase = "reported" | "not-materialized" | "missing-home" | "relative-home" | "foreign-path" | "foreign-cwd" | "unmanaged";

/**
Drive the actual pinned adapter and native app-server. The small transport
recorder replaces only the app-server's typed initialize/thread-start fields,
so tests can distinguish native response evidence from inherited environment.
No prompt is sent and its configured provider endpoint is loopback.
*/
function writeOriginRecordingServer(wrapper: string, binary: string, recording: string, originCase: OriginCase, reportedHome: string) {
    writeFileSync(
        wrapper,
        String.raw`#!${process.execPath}
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { appendFileSync } = require("node:fs");
const path = require("node:path");
const binary = ${JSON.stringify(binary)};
const recording = ${JSON.stringify(recording)};
const originCase = ${JSON.stringify(originCase)};
const reportedHome = ${JSON.stringify(reportedHome)};
const record = (value) => appendFileSync(recording, JSON.stringify(value) + "\n");
record({ type: "environment", home: process.env.HOME ?? null, codexHome: process.env.CODEX_HOME ?? null, userProfile: process.env.USERPROFILE ?? null });
const child = spawn(binary, process.argv.slice(2), { env: process.env, stdio: ["pipe", "pipe", "inherit"] });
const requests = new Map();
createInterface({ input: process.stdin }).on("line", (line) => {
    try {
        const message = JSON.parse(line);
        if (message.id !== undefined && typeof message.method === "string") requests.set(message.id, message.method);
        if (message.method === "turn/start") record({ type: "unexpected-prompt" });
    } catch {}
    child.stdin.write(line + "\n");
}).on("close", () => child.stdin.end());
createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { process.stdout.write(line + "\n"); return; }
    const isResponse = "result" in message || "error" in message;
    const method = isResponse ? requests.get(message.id) : undefined;
    if (isResponse) requests.delete(message.id);
    if (method === "initialize" && message.result) {
        record({ type: "native-home", value: message.result.codexHome ?? null });
        if (originCase === "missing-home") delete message.result.codexHome;
        else if (originCase === "relative-home") message.result.codexHome = "relative-home";
        else message.result.codexHome = reportedHome;
    }
    if (method === "thread/start" && message.result?.thread) {
        const thread = message.result.thread;
        const rolloutPath = path.join(reportedHome, "sessions", "rollout-fixture-" + thread.id + ".jsonl");
        thread.path = originCase === "not-materialized" ? null : originCase === "foreign-path" ? path.join(path.dirname(reportedHome), "foreign", path.basename(rolloutPath)) : rolloutPath;
        if (originCase === "foreign-cwd") thread.cwd = path.join(path.dirname(reportedHome), "foreign");
        record({ type: "native-thread", id: thread.id, cwd: thread.cwd, path: thread.path });
    }
    process.stdout.write(JSON.stringify(message) + "\n");
});
child.on("error", () => process.exit(1));
child.on("close", (code) => process.exit(code ?? 1));
process.on("SIGTERM", () => child.kill("SIGTERM"));
`,
        { mode: 0o700 }
    );
}

test("[host] pinned Codex ACP emits only managed native-origin evidence from actual app-server responses", { timeout: 120_000 }, async (t) => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-codex-origin-"));
    const home = realpathSync(root.path);
    const nativeHome = path.join(home, ".codex");
    const codexHome = path.join(home, "runtime-only");
    const reportedHome = path.join(home, "native-reported");
    const workspace = path.join(home, "workspace");
    for (const directory of [nativeHome, codexHome, reportedHome, workspace]) mkdirSync(directory, { mode: 0o700 });
    ensureLocalAdmission(codexHome);
    const admission = readLocalAdmission(codexHome);
    assert.ok(admission);
    const observedCalls: ObservedGatewayCall[] = [];
    const gateway = createGatewayServer(admission, observedCalls, () => false);
    gateway.listen(0, LOCAL_HOST);
    await once(gateway, "listening");
    await using _gatewayLifetime = gateway;
    const address = gateway.address();
    assert.ok(address && typeof address !== "string");
    writeFileSync(path.join(codexHome, "mcp-gateway", "gateway.json"), JSON.stringify({ mcpPort: address.port }), { mode: 0o600 });

    const delegationArguments = { targetAgent: "explorer", task: "Must not execute.", workingDirectory: workspace };
    const fixture: DelegationFixture = {
        home,
        codexHome,
        workspace,
        admission,
        delegationArguments,
        observedCalls,
        signal: t.signal,
        setDocumentationServerOmitted: () => {}
    };
    const definition = createScenarioDefinition("managed", home, delegationArguments);
    await using recorder = await startRecorder({
        record: definition.record,
        shouldReplay: isScenarioRequest,
        turns: [completedTurn("resp_origin_unexpected")]
    });
    const recorderAddress = recorder.address();
    assert.ok(recorderAddress && typeof recorderAddress !== "string");
    writeScenarioConfig(nativeHome, definition, recorderAddress.port);

    for (const originCase of ["reported", "not-materialized", "missing-home", "relative-home", "foreign-path", "foreign-cwd", "unmanaged"] as const) {
        await t.test(originCase, async () => {
            if (originCase === "unmanaged")
                writeScenarioConfig(nativeHome, createScenarioDefinition("native-v1", home, delegationArguments), recorderAddress.port);
            const spec = buildAcpProviderLaunchSpec({
                provider: "codex",
                role: "orchestrator",
                model: MODEL,
                cwd: workspace,
                systemPrompt: ROOT_PROMPT,
                sessionId: "origin-" + originCase,
                env: { HOME: home, CODEX_HOME: codexHome, PATH: process.env.PATH }
            });
            const nativeBinary = spec.env.CODEX_PATH;
            assert.ok(nativeBinary);
            assert.equal(spec.env.CODEX_HOME, undefined, "Runtime-only home must not be injected into the native executor");
            const registrations = spec.acpMcpServers.filter(({ name }) => name === "xacpx");
            const wrapper = path.join(home, "native-recorder-" + originCase);
            const recording = wrapper + ".jsonl";
            writeOriginRecordingServer(wrapper, nativeBinary, recording, originCase, reportedHome);
            const environment = {
                ...spec.env,
                CODEX_PATH: wrapper,
                CODEX_API_KEY: "fixture-key",
                DEFAULT_AUTH_REQUEST: JSON.stringify({ methodId: "api-key" }),
                INITIAL_AGENT_MODE: "workspace-write",
                CODEX_ACP_PROMPT_SUGGESTIONS: "false",
                ...(originCase === "unmanaged" && { DISABLE_MCP_CONFIG_FILTERING: "false" })
            };
            await runScenarioSession(
                definition,
                fixture,
                originCase === "unmanaged" ? [] : registrations,
                spec.program,
                [...spec.programArgs, ...spec.args],
                environment,
                (session) => {
                    const origin = session._meta?.["autodev/native-codex-origin"];
                    if (originCase === "reported" || originCase === "not-materialized") {
                        assert.deepEqual(origin, {
                            version: 1,
                            source: "codex-thread-start",
                            nativeThreadId: session.sessionId,
                            cwd: workspace,
                            codexHome: reportedHome,
                            rolloutPath:
                                originCase === "not-materialized"
                                    ? null
                                    : path.join(reportedHome, "sessions", "rollout-fixture-" + session.sessionId + ".jsonl")
                        });
                    } else assert.equal(origin, undefined);
                }
            );
            const observations = readFileSync(recording, "utf8")
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line) as Record<string, unknown>);
            assert.ok(observations.some((entry) => entry.type === "native-home" && entry.value === nativeHome));
            assert.ok(observations.some((entry) => entry.type === "native-thread"));
            assert.deepEqual(
                observations.find((entry) => entry.type === "environment"),
                { type: "environment", home, codexHome: null, userProfile: null }
            );
            assert.equal(
                observations.some((entry) => entry.type === "unexpected-prompt"),
                false
            );
        });
    }
    assert.equal(observedCalls.length, 0);
});

/**
A controlled loopback Responses turn with explicit usage and a delayed
assistant stream. No account keys or real provider endpoints are used.
*/
function nativeReceiptSuccess(id: string): SseEvent[] {
    const response = { id, model: MODEL };
    const message = {
        id: "msg-" + id,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "fixture completion", annotations: [] }]
    };
    return [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
        {
            type: "response.content_part.added",
            output_index: 0,
            item_id: message.id,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] }
        },
        { type: "response.output_text.delta", output_index: 0, item_id: message.id, content_index: 0, delta: "fixture completion" },
        { type: "response.output_text.done", output_index: 0, item_id: message.id, content_index: 0, text: "fixture completion" },
        { type: "response.content_part.done", output_index: 0, item_id: message.id, content_index: 0, part: message.content[0]! },
        { type: "response.output_item.done", output_index: 0, item: message },
        {
            type: "response.completed",
            response: {
                ...response,
                status: "completed",
                output: [message],
                usage: {
                    input_tokens: 10,
                    input_tokens_details: { cached_tokens: 2 },
                    output_tokens: 3,
                    output_tokens_details: { reasoning_tokens: 0 },
                    total_tokens: 13
                }
            }
        }
    ];
}

test("[host] actual signed Codex manager records only fresh closed ephemeral native task evidence", { timeout: 180_000 }, async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-codex-mgr-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    const workspace = path.join(home, "workspace");
    const socketPath = path.join(home, "ipc.sock");
    const journalRoot = path.join(home, "journal");
    mkdirSync(workspace, { mode: 0o700 });
    ensureLocalAdmission(codexHome);
    const admission = readLocalAdmission(codexHome);
    assert.ok(admission);
    const admissionSecret = admission.secret;
    const gatewayCalls: ObservedGatewayCall[] = [];
    const gateway = createGatewayServer(admission, gatewayCalls, () => false);
    gateway.listen(0, LOCAL_HOST);
    await once(gateway, "listening");
    await using _gatewayLifetime = gateway;
    const gatewayAddress = gateway.address();
    assert.ok(gatewayAddress && typeof gatewayAddress !== "string");
    writeFileSync(path.join(codexHome, "mcp-gateway", "gateway.json"), JSON.stringify({ mcpPort: gatewayAddress.port }), { mode: 0o600 });

    let nextResponse = 0;
    let shouldFailTask = false;
    const provider = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        let body: unknown;
        try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        } catch {
            body = null;
        }
        if (shouldFailTask || !isScenarioRequest({ url: request.url, body })) {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: { message: "fixture refusal", type: "invalid_request_error", code: "fixture_refusal" } }));
            return;
        }
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const events = nativeReceiptSuccess("resp-fixture-" + ++nextResponse);
        for (const event of events) {
            if (response.destroyed) return;
            response.write(sseBody([event]));
            // Source timestamps at the turn start/end boundaries must not be
            // collapsed by an instantaneous synthetic provider response.
            await new Promise<void>((resolve) => setTimeout(resolve, 25));
        }
        response.end();
    });
    provider.listen(0, LOCAL_HOST);
    await once(provider, "listening");
    await using _providerLifetime = provider;
    const providerAddress = provider.address();
    assert.ok(providerAddress && typeof providerAddress !== "string");
    writeScenarioConfig(
        codexHome,
        createScenarioDefinition("docs", home, { targetAgent: "explorer", task: "fixture", workingDirectory: workspace }),
        providerAddress.port
    );

    // Route only to the real pinned Codex adapter. The custom native model
    // provider points at our loopback endpoint and requires no OpenAI auth.
    // Never supply real credentials or a scripted AcpTransportFactory.
    const environment = { HOME: home, CODEX_HOME: codexHome, PATH: process.env.PATH };
    const policy = createSeededRoutingPolicy(environment);
    policy.setDiscoveredProviderModels("codex", [{ id: MODEL, displayName: MODEL, routeability: { status: "supported" } }], { status: "observed" });
    const manager = new XacpxSessionManager({ policy });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: workspace,
        repositoryRoot: realpathSync(new URL("../../", import.meta.url)),
        coordinatorJournalDirectory: journalRoot,
        env: environment,
        executionContextSecret: () => admissionSecret
    });
    const conversationDigest = "a".repeat(64);
    async function register(coordinatorSession: string) {
        const admittedAt = new Date().toISOString();
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession, workspace });
        return { coordinatorSession, workspace, conversationDigest, admittedAt };
    }
    async function delegate(coordinatorSession: string, isParallel: boolean) {
        const created = await rpcOk<{ taskId: string; workerSession: string }>(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "docs-researcher",
            cwd: workspace,
            task: "Return the fixture completion. No tools.",
            parallel: isParallel,
            routingConstraint: { provider: "codex", model: MODEL },
            executionContext: issueTestDelegationContext(coordinatorSession, workspace, {
                secret: admissionSecret,
                conversation: conversationDigest
            })
        });
        const deadline = Date.now() + 60_000;
        for (;;) {
            const watched = await rpcOk<{ status: string; task?: { status: string } }>(socketPath, "task.watch", {
                coordinatorSession,
                taskId: created.taskId,
                mode: "until_attention_or_terminal",
                timeoutMs: 5000
            });
            if (watched.status === "terminal") return { ...created, task: watched.task! };
            assert.ok(Date.now() < deadline, "fixture delegated turn never settled");
        }
    }

    try {
        const fresh = await register("native-fresh");
        const first = await delegate(fresh.coordinatorSession, true);
        assert.equal(first.task.status, "completed");
        assert.equal(
            await rpcOk(socketPath, "task.list", {
                coordinatorSession: fresh.coordinatorSession,
                filter: { coordinatorSession: fresh.coordinatorSession, activityOnly: true, workspace }
            }),
            "idle"
        );
        assert.equal(manager.getPinnedSession(first.workerSession), null);
        const receipt = lookupScopedCoordinatorTaskEvidence(journalRoot, fresh, first.taskId, true).nativeOrigin;
        assert.ok(receipt, "actual successful fresh task must emit a clean origin receipt");
        assert.equal(receipt.nativeRoot, codexHome);
        assert.equal(receipt.cwd, workspace);
        const raw = await rpcOk(socketPath, "task.get", { coordinatorSession: fresh.coordinatorSession, taskId: first.taskId });
        assert.doesNotMatch(JSON.stringify(raw), /nativeRoot|nativeThreadId|rolloutPath|autodev\/native-codex-origin/u);
        const publicResult = lookupRetainedScopedTaskEvidence(journalRoot, fresh, first.taskId, codexHome);
        assert.equal(publicResult.status, "resolved");
        if (publicResult.status === "resolved") {
            assert.equal(publicResult.diagnostics?.coverage, "observed", "actual native transcript must qualify without synthesized rows");
            assert.equal(publicResult.diagnostics?.metrics?.usage.totalTokens, 13);
        }
        assert.doesNotMatch(JSON.stringify(publicResult), /nativeRoot|nativeThreadId|rolloutPath|fixture completion/u);

        const persistent = await register("native-persistent");
        const second = await delegate(persistent.coordinatorSession, false);
        assert.equal(second.task.status, "completed");
        const third = await delegate(persistent.coordinatorSession, false);
        assert.equal(third.task.status, "completed");
        assert.equal(second.workerSession, third.workerSession, "fixture must exercise actual reused worker");
        await rpcOk(socketPath, "coordinator.close", { coordinatorSession: persistent.coordinatorSession });
        assert.equal(lookupScopedCoordinatorTaskEvidence(journalRoot, persistent, second.taskId, true).nativeOrigin, null);
        assert.equal(lookupScopedCoordinatorTaskEvidence(journalRoot, persistent, third.taskId, true).nativeOrigin, null);

        const failed = await register("native-failed");
        shouldFailTask = true;
        const fourth = await delegate(failed.coordinatorSession, true);
        assert.equal(fourth.task.status, "failed");
        assert.equal(lookupScopedCoordinatorTaskEvidence(journalRoot, failed, fourth.taskId, true).nativeOrigin, null);
        assert.equal(gatewayCalls.length, 0, "fixture only discovers fake tools; it makes no gateway tool calls");
        assert.ok(nextResponse >= 3, "the three successful turns were served only by our loopback provider");
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
    }
});
