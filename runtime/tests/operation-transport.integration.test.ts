import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import {
    CONTROL_API_AGENTS_OPERATION_NAME,
    CONTROL_API_CONTRACT,
    CONTROL_API_CONTRACT_OPERATION_NAME,
    CONTROL_API_OPERATIONS_PATH
} from "@simulatorlife/autodev-core";
import { Cli, Openapi, z } from "incur";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import type { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { installControlApiSources, removeControlApiSources } from "../src/router/control-api-sources.ts";
import { getRouterStatus } from "../src/router/http.ts";
import { routerRuntimeStatusSchema } from "../src/router/status.ts";
import { getFinishedSpans, resetTelemetryExporter, setTelemetryExporter } from "../src/router/telemetry.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const RUNTIME_ROOT = fileURLToPath(new URL("..", import.meta.url));
const AUTODEV_MCP_ENTRYPOINT = fileURLToPath(new URL("../src/mcp/autodev-main.ts", import.meta.url));
const SERVICE_TOKEN = "s".repeat(64);
const VIEWER = "operation-transport-viewer";
const OPERATOR = "operation-transport-operator";
const operationSpanExporter = new InMemorySpanExporter();
setTelemetryExporter(operationSpanExporter);
test.beforeEach(() => resetTelemetryExporter());

type LoopbackDispatchOutcome = "handled" | "unhandled";

type LoopbackDispatcher = (
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string
) => Promise<LoopbackDispatchOutcome> | LoopbackDispatchOutcome;

interface LoopbackServer {
    readonly url: string;
    close(shouldDestroyConnections?: boolean): Promise<void>;
}

async function closeQuietly(close: () => Promise<void>): Promise<void> {
    try {
        await close();
    } catch {
        // A transport that already closed must not fail the assertions the test made about the stream.
    }
}

async function startLoopbackServer(handleDispatch: LoopbackDispatcher): Promise<LoopbackServer> {
    const server = createServer((request, response) => {
        const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        void (async () => {
            try {
                const outcome = await handleDispatch(request, response, pathname);
                if (outcome === "unhandled" && !response.headersSent) {
                    response.writeHead(404);
                    response.end();
                }
            } catch (error: unknown) {
                response.destroy(error instanceof Error ? error : undefined);
            }
        })();
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });

    const address = server.address();
    assert.ok(address && typeof address !== "string");

    return {
        url: `http://127.0.0.1:${(address as AddressInfo).port}`,
        close: (shouldDestroyConnections = false) =>
            new Promise<void>((resolve, reject) => {
                server.close((error) => (error ? reject(error) : resolve()));
                if (shouldDestroyConnections) server.closeAllConnections();
            })
    };
}

function hasTextContent(content: unknown): boolean {
    return (
        Array.isArray(content) &&
        content.some((block: unknown) => {
            if (typeof block !== "object" || block === null) return false;
            const record = block as { readonly type?: unknown; readonly text?: unknown };
            return record.type === "text" && typeof record.text === "string";
        })
    );
}

function setControlApiEnvironment(): () => void {
    const values = {
        AUTODEV_CONTROL_API_TOKEN: SERVICE_TOKEN,
        AUTODEV_CONTROL_VIEWERS: VIEWER,
        AUTODEV_CONTROL_OPERATORS: OPERATOR
    } as const;
    const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));

    for (const [key, value] of Object.entries(values)) process.env[key] = value;

    return () => {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    };
}

test("worker-owned router status reaches authenticated HTTP and MCP without dialing its unassigned bind port", async (t) => {
    const restoreEnvironment = setControlApiEnvironment();
    const previousPort = process.env.CODEX_MODEL_ROUTER_PORT;
    process.env.CODEX_MODEL_ROUTER_PORT = "0";
    installControlApiSources({ modelDiscovery: null, modelDiscoveryRefresh: null, cliVersions: null, quotaReport: null });
    t.after(() => {
        removeControlApiSources();
        if (previousPort === undefined) delete process.env.CODEX_MODEL_ROUTER_PORT;
        else process.env.CODEX_MODEL_ROUTER_PORT = previousPort;
        restoreEnvironment();
    });
    const server = await startLoopbackServer(async (request, response, pathname) =>
        (await didHandleControlApiRequest(request, response, pathname, { repositoryRoot: REPOSITORY_ROOT })) ? "handled" : "unhandled"
    );
    const headers = { authorization: `Bearer ${SERVICE_TOKEN}`, "x-autodev-actor": VIEWER };
    const transport = new StreamableHTTPClientTransport(new URL(`${server.url}${CONTROL_API_OPERATIONS_PATH}/mcp`), {
        requestInit: { headers }
    });
    const client = new Client({ name: "worker-router-status-read", version: "1.0.0" });
    t.after(async () => {
        await closeQuietly(() => client.close());
        await closeQuietly(() => transport.close());
        await server.close(true);
    });
    const route = `${server.url}${CONTROL_API_OPERATIONS_PATH}/get-router-status`;
    assert.equal((await fetch(route, { headers: { "x-autodev-actor": VIEWER } })).status, 401);
    const raw = getRouterStatus();
    const read = await fetch(route, { headers });
    const body = (await read.json()) as { data?: unknown };
    assert.equal(read.status, 200, JSON.stringify(body));
    const observed = routerRuntimeStatusSchema.parse(body.data);
    assert.equal(observed.schema, raw.schema);
    assert.equal(observed.routerInstanceId, raw.routerInstanceId);
    assert.equal(observed.concurrency?.lastDenial, raw.concurrency.lastDenial);
    assert.equal(Object.hasOwn(observed, "usage"), false);
    assert.equal(Object.hasOwn(observed, "recentEvents"), false);

    await client.connect(transport);
    assert.ok((await client.listTools()).tools.some((tool) => tool.name === "get-router-status"));
    const mcp = await client.callTool({ name: "get-router-status", arguments: {} });
    assert.notEqual(mcp.isError, true);
    assert.ok(hasTextContent(mcp.content));
    const text = (mcp.content as { type: string; text: string }[]).find((item) => item.type === "text")?.text;
    assert.ok(text);
    const mcpData = routerRuntimeStatusSchema.parse(JSON.parse(text));
    assert.equal(mcpData.routerInstanceId, raw.routerInstanceId);
    assert.equal(Object.hasOwn(mcpData, "liveFeed"), false);

    // Once the worker has released ownership the same operation refuses to
    // invent a status, even on an already connected authorized client.
    removeControlApiSources();
    const unavailable = await fetch(route, { headers });
    assert.equal(unavailable.status, 500);
    const failureBody = (await unavailable.json()) as { error?: { message?: string } };
    assert.match(failureBody.error?.message ?? "", /no in-process source/u);
    const failed = await client.callTool({ name: "get-router-status", arguments: {} });
    assert.equal(failed.isError, true);
    assert.match(JSON.stringify(failed.content), /no in-process source/u);
});

test("authenticated Incur operations traverse the Control API over loopback HTTP and Streamable HTTP MCP", async (t) => {
    const restoreEnvironment = setControlApiEnvironment();
    let server: LoopbackServer;
    try {
        server = await startLoopbackServer(async (request, response, pathname) =>
            (await didHandleControlApiRequest(request, response, pathname, { repositoryRoot: REPOSITORY_ROOT })) ? "handled" : "unhandled"
        );
    } catch (error) {
        restoreEnvironment();
        throw error;
    }

    const client = new Client({ name: "operation-transport-http-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${server.url}${CONTROL_API_OPERATIONS_PATH}/mcp`), {
        requestInit: {
            headers: {
                authorization: `Bearer ${SERVICE_TOKEN}`,
                "x-autodev-actor": VIEWER
            }
        }
    });
    t.after(async () => {
        try {
            await closeQuietly(() => client.close());
            await closeQuietly(() => transport.close());
        } finally {
            try {
                await server.close();
            } finally {
                restoreEnvironment();
            }
        }
    });

    const operationPath = `${server.url}${CONTROL_API_OPERATIONS_PATH}/get-runtime-status`;
    const unauthenticated = await fetch(operationPath, {
        headers: { "x-autodev-actor": VIEWER }
    });
    assert.equal(unauthenticated.status, 401);

    const headers = {
        authorization: `Bearer ${SERVICE_TOKEN}`,
        "x-autodev-actor": VIEWER
    };
    const read = await fetch(operationPath, { headers });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get("cache-control"), "no-store");
    const readBody = (await read.json()) as { data?: { schema?: unknown } };
    assert.equal(typeof readBody.data?.schema, "string", "the canonical Runtime status operation executed");
    const httpOperationSpan = getFinishedSpans().find(
        (span) =>
            span.name === "autodev.control.operation" &&
            span.attributes["autodev.control.operation"] === "get-runtime-status" &&
            span.attributes["autodev.control.transport"] === "http"
    );
    assert.ok(httpOperationSpan, "authenticated HTTP operation calls produce a safe operation span");
    assert.equal(httpOperationSpan.status.code, 1, "successful HTTP operation spans are marked successful");

    const contractOperationPath = `${server.url}${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_CONTRACT_OPERATION_NAME}`;
    const contractRead = await fetch(contractOperationPath, { headers });
    assert.equal(contractRead.status, 200, "viewers can read the contract operation through the authenticated gateway");
    const contractReadBody = (await contractRead.json()) as { data?: unknown };
    assert.deepEqual(contractReadBody.data, {
        schema: CONTROL_API_CONTRACT.schema,
        version: CONTROL_API_CONTRACT.version
    });

    const mutation = await fetch(`${server.url}${CONTROL_API_OPERATIONS_PATH}/update-provider-routing`, {
        method: "PATCH",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ provider: "codex", enabled: false })
    });
    assert.equal(mutation.status, 403, "a viewer cannot invoke an operator-only Incur mutation");
    const mutationBody = (await mutation.json()) as { error?: { code?: unknown } };
    assert.equal(mutationBody.error?.code, "autodev_control_api_forbidden");

    await client.connect(transport);
    const tools = await client.listTools();
    assert.ok(tools.tools.some((tool) => tool.name === "get-runtime-status"));
    assert.ok(tools.tools.some((tool) => tool.name === CONTROL_API_CONTRACT_OPERATION_NAME));
    const mcpRead = await client.callTool({ name: "get-runtime-status", arguments: {} });
    assert.notEqual(mcpRead.isError, true, "a real Streamable HTTP MCP client can call the same canonical operation");
    assert.ok(hasTextContent(mcpRead.content));
    const mcpContract = await client.callTool({ name: CONTROL_API_CONTRACT_OPERATION_NAME, arguments: {} });
    assert.notEqual(mcpContract.isError, true, "a real Streamable HTTP MCP client can call the contract operation");
    assert.ok(hasTextContent(mcpContract.content));
    const mcpOperationSpans = getFinishedSpans().filter(
        (span) => span.name === "autodev.control.operation" && span.attributes["autodev.control.transport"] === "mcp"
    );
    assert.ok(
        mcpOperationSpans.some((span) => span.attributes["autodev.control.operation"] === "get-runtime-status"),
        "the same canonical Runtime operation emits a span through Streamable HTTP MCP"
    );
    assert.ok(
        mcpOperationSpans.some((span) => span.attributes["autodev.control.operation"] === CONTROL_API_CONTRACT_OPERATION_NAME),
        "canonical contract operation telemetry is attributed by operation name"
    );
});

test("Streamable HTTP MCP keeps operator-only execution behind the authenticated gateway", { timeout: 10_000 }, async (t) => {
    const restoreEnvironment = setControlApiEnvironment();
    let mutationCalls = 0;
    const cli = Cli.create("operation-transport-mcp-policy-test", {
        mcp: { tools: { discovery: "direct" } }
    }).command("restricted-mutation", {
        description: "A test mutation guarded by the authenticated Control API.",
        options: z.object({ value: z.string().min(1) }).strict(),
        output: z.object({ value: z.string() }).strict(),
        mcp: { annotations: { readOnlyHint: false } },
        run: ({ options }) => {
            mutationCalls += 1;
            return { value: options.value };
        }
    });

    let server: LoopbackServer;
    try {
        server = await startLoopbackServer(async (request, response, pathname) =>
            (await didHandleControlApiRequest(request, response, pathname, {
                repositoryRoot: REPOSITORY_ROOT,
                // This synthetic command isolates gateway policy from the production operation inventory.
                operationsCliFactory: () => cli as unknown as ReturnType<typeof createAutoDevelopmentCli>
            }))
                ? "handled"
                : "unhandled"
        );
    } catch (error) {
        restoreEnvironment();
        throw error;
    }

    const operatorClient = new Client({ name: "operation-transport-mcp-operator-test", version: "1.0.0" });
    const operatorTransport = new StreamableHTTPClientTransport(new URL(`${server.url}${CONTROL_API_OPERATIONS_PATH}/mcp`), {
        requestInit: {
            headers: {
                authorization: `Bearer ${SERVICE_TOKEN}`,
                "x-autodev-actor": OPERATOR
            }
        }
    });
    const viewerClient = new Client({ name: "operation-transport-mcp-viewer-test", version: "1.0.0" });
    const viewerTransport = new StreamableHTTPClientTransport(new URL(`${server.url}${CONTROL_API_OPERATIONS_PATH}/mcp`), {
        requestInit: {
            headers: {
                authorization: `Bearer ${SERVICE_TOKEN}`,
                "x-autodev-actor": VIEWER
            }
        }
    });
    t.after(async () => {
        try {
            await closeQuietly(() => operatorClient.close());
            await closeQuietly(() => operatorTransport.close());
            await closeQuietly(() => viewerClient.close());
            await closeQuietly(() => viewerTransport.close());
        } finally {
            try {
                await server.close();
            } finally {
                restoreEnvironment();
            }
        }
    });

    await operatorClient.connect(operatorTransport);
    const operatorTools = await operatorClient.listTools();
    assert.ok(operatorTools.tools.some((tool) => tool.name === "restricted-mutation"));
    const operatorCall = await operatorClient.callTool({
        name: "restricted-mutation",
        arguments: { value: "accepted" }
    });
    assert.notEqual(operatorCall.isError, true, "an operator can execute the operation through Streamable HTTP MCP");
    assert.equal(mutationCalls, 1);

    const viewerHeaders = {
        authorization: `Bearer ${SERVICE_TOKEN}`,
        "x-autodev-actor": VIEWER,
        "content-type": "application/json"
    };
    const viewerHttpMutation = await fetch(`${server.url}${CONTROL_API_OPERATIONS_PATH}/restricted-mutation`, {
        method: "POST",
        headers: viewerHeaders,
        body: JSON.stringify({ value: "blocked over HTTP" })
    });
    assert.equal(viewerHttpMutation.status, 403, "the same operation is denied over authenticated HTTP");
    assert.equal(mutationCalls, 1, "HTTP denial happens before the operation handler runs");

    await viewerClient.connect(viewerTransport);
    const viewerTools = await viewerClient.listTools();
    assert.ok(viewerTools.tools.some((tool) => tool.name === "restricted-mutation"));
    try {
        const viewerCall = await viewerClient.callTool({
            name: "restricted-mutation",
            arguments: { value: "blocked over MCP" }
        });
        assert.equal(viewerCall.isError, true, "an MCP viewer sees the operation denial as a tool error");
    } catch (error) {
        assert.ok(error instanceof Error);
        assert.match(error.message, /autodev_control_api_forbidden/u, "the authenticated MCP gateway reports the viewer denial");
    }
    assert.equal(mutationCalls, 1, "MCP denial happens before the operation handler runs");
});

test("didHandleControlApiRequest authenticates before injecting a test Incur stream and cancels it on disconnect", { timeout: 10_000 }, async (t) => {
    const restoreEnvironment = setControlApiEnvironment();
    const requestStarted = Promise.withResolvers<void>();
    const handlerAbortObserved = Promise.withResolvers<void>();
    const streamCancelled = Promise.withResolvers<void>();
    const responseClosed = Promise.withResolvers<{ readonly destroyed: boolean; readonly writableEnded: boolean }>();
    const controller = new AbortController();
    let isHandlerSignalAborted = false;
    let operationsFactoryCalls = 0;

    const cli = Cli.create("operations").command("stream-until-disconnect", {
        description: "Stream until the authenticated HTTP client disconnects.",
        options: z.object({}).strict(),
        output: z.object({ sequence: z.number().int().nonnegative() }).strict(),
        mcp: { annotations: { readOnlyHint: false } },
        run: async function* ({ request }) {
            assert.ok(request, "the Incur handler receives its inbound HTTP request");
            const markAbort = () => {
                isHandlerSignalAborted = request.signal.aborted;
                handlerAbortObserved.resolve();
            };
            if (request.signal.aborted) markAbort();
            else request.signal.addEventListener("abort", markAbort, { once: true });

            try {
                requestStarted.resolve();
                let sequence = 0;
                while (true) {
                    yield { sequence };
                    sequence += 1;
                    await new Promise<void>((resolve) => setTimeout(resolve, 10));
                }
            } finally {
                streamCancelled.resolve();
            }
        }
    });

    let server: LoopbackServer;
    try {
        server = await startLoopbackServer(async (request, response, pathname) => {
            if (request.headers.authorization === "Bearer " + SERVICE_TOKEN) {
                response.once("close", () => responseClosed.resolve({ destroyed: response.destroyed, writableEnded: response.writableEnded }));
            }
            const handled = await didHandleControlApiRequest(request, response, pathname, {
                repositoryRoot: REPOSITORY_ROOT,
                operationsCliFactory: (_environment, actor) => {
                    operationsFactoryCalls += 1;
                    assert.equal(actor.actor, OPERATOR);
                    assert.equal(actor.role, "operator");
                    return cli;
                }
            });
            return handled ? "handled" : "unhandled";
        });
    } catch (error: unknown) {
        restoreEnvironment();
        throw error;
    }
    t.after(async () => {
        controller.abort();
        try {
            await server.close(true);
        } finally {
            restoreEnvironment();
        }
    });

    const openApiPath = Openapi.fromCli(cli).paths?.["/stream-until-disconnect"];
    assert.ok(openApiPath && "post" in openApiPath);
    const operationPath = server.url + CONTROL_API_OPERATIONS_PATH + "/stream-until-disconnect";
    const unauthenticated = await fetch(operationPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
    });
    assert.equal(unauthenticated.status, 401);
    assert.equal(operationsFactoryCalls, 0, "authentication rejects the request before creating its operation CLI");

    const response = await fetch(operationPath, {
        method: "POST",
        headers: {
            authorization: "Bearer " + SERVICE_TOKEN,
            "x-autodev-actor": OPERATOR,
            "content-type": "application/json"
        },
        body: "{}",
        signal: controller.signal
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/x-ndjson");
    assert.equal(operationsFactoryCalls, 1, "the authenticated request receives exactly one injected CLI");

    const reader = response.body?.getReader();
    assert.ok(reader, "the canonical Incur operation returns a stream");
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);
    assert.match(new TextDecoder().decode(firstChunk.value), /"type":"chunk"/u);
    await requestStarted.promise;

    controller.abort();
    await assert.rejects(reader.read(), (error: unknown) => error instanceof Error && error.name === "AbortError");
    const cleanup = await Promise.all([handlerAbortObserved.promise, streamCancelled.promise, responseClosed.promise]);

    assert.equal(isHandlerSignalAborted, true, "the authenticated dispatcher forwards client cancellation to request.signal");
    assert.deepEqual(cleanup[2], { destroyed: true, writableEnded: false }, "the gateway destroys the disconnected response");
});

test("the authenticated HTTP gateway streams each Incur record and closes after completion", { timeout: 10_000 }, async (t) => {
    const restoreEnvironment = setControlApiEnvironment();
    const allowSecondChunk = Promise.withResolvers<void>();
    let hasStreamFinished = false;
    const cli = Cli.create("operations").command("finite-stream", {
        description: "Stream two records and finish.",
        options: z.object({}).strict(),
        output: z.object({ sequence: z.number().int().nonnegative() }).strict(),
        mcp: { annotations: { readOnlyHint: false } },
        run: async function* () {
            yield { sequence: 0 };
            await allowSecondChunk.promise;
            yield { sequence: 1 };
            hasStreamFinished = true;
        }
    });

    let server: LoopbackServer;
    try {
        server = await startLoopbackServer(async (request, response, pathname) =>
            (await didHandleControlApiRequest(request, response, pathname, {
                repositoryRoot: REPOSITORY_ROOT,
                operationsCliFactory: () => cli
            }))
                ? "handled"
                : "unhandled"
        );
    } catch (error) {
        allowSecondChunk.resolve();
        restoreEnvironment();
        throw error;
    }

    t.after(async () => {
        allowSecondChunk.resolve();
        try {
            await server.close(true);
        } finally {
            restoreEnvironment();
        }
    });

    const response = await fetch(server.url + CONTROL_API_OPERATIONS_PATH + "/finite-stream", {
        method: "POST",
        headers: {
            authorization: "Bearer " + SERVICE_TOKEN,
            "x-autodev-actor": OPERATOR,
            "content-type": "application/json"
        },
        body: "{}"
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/x-ndjson");
    const reader = response.body?.getReader();
    assert.ok(reader, "the gateway exposes the operation as a readable network stream");

    let buffered = "";
    const decoder = new TextDecoder();
    const readRecord = async (): Promise<{ readonly type?: unknown; readonly data?: unknown; readonly ok?: unknown } | null> => {
        while (true) {
            const newline = buffered.indexOf("\n");
            if (newline !== -1) {
                const line = buffered.slice(0, newline).trim();
                buffered = buffered.slice(newline + 1);
                if (line.length === 0) continue;
                return JSON.parse(line) as { readonly type?: unknown; readonly data?: unknown; readonly ok?: unknown };
            }

            const next = await reader.read();
            if (next.done) {
                buffered += decoder.decode();
                if (buffered.trim().length === 0) return null;
                const finalLine = buffered.trim();
                buffered = "";
                return JSON.parse(finalLine) as { readonly type?: unknown; readonly data?: unknown; readonly ok?: unknown };
            }
            buffered += decoder.decode(next.value, { stream: true });
        }
    };

    const first = await readRecord();
    assert.equal(first?.type, "chunk");
    assert.deepEqual(first?.data, { sequence: 0 });
    assert.equal(hasStreamFinished, false, "the first record arrives while the operation is still producing its response");

    allowSecondChunk.resolve();
    const second = await readRecord();
    assert.equal(second?.type, "chunk");
    assert.deepEqual(second?.data, { sequence: 1 });

    const terminal = await readRecord();
    assert.equal(terminal?.type, "done");
    assert.equal(terminal?.ok, true);
    assert.equal(await readRecord(), null, "the response reaches EOF after its terminal record");
    assert.equal(hasStreamFinished, true);
});

test("the production Incur MCP stdio entrypoint serves a canonical operation", async (t) => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-operation-stdio-"));
    const codexHome = path.join(home, ".codex");
    mkdirSync(codexHome, { recursive: true });

    const environment = {
        PATH: process.env.PATH ?? "",
        HOME: home,
        CODEX_HOME: codexHome,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "operation-transport-stdio"
    };
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [AUTODEV_MCP_ENTRYPOINT],
        cwd: RUNTIME_ROOT,
        env: environment
    });
    const client = new Client({ name: "operation-transport-stdio-test", version: "1.0.0" });

    t.after(async () => {
        await closeQuietly(() => client.close());
        await closeQuietly(() => transport.close());
        rmSync(home, { recursive: true, force: true });
    });

    await client.connect(transport);
    const tools = await client.listTools();
    assert.ok(tools.tools.some((tool) => tool.name === CONTROL_API_AGENTS_OPERATION_NAME));
    const result = await client.callTool({ name: CONTROL_API_AGENTS_OPERATION_NAME, arguments: {} });
    assert.notEqual(result.isError, true, "the deployed Incur stdio server executes the canonical operation");
    assert.ok(hasTextContent(result.content));
});
