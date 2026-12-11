import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CONTROL_API_CONTRACT, CONTROL_API_CONTRACT_OPERATION_NAME } from "@simulatorlife/autodev-core";
import { Cli, Openapi, z } from "incur";

import { CONTROL_API_OPERATIONS_PATH, didHandleAutoDevelopmentOperationsRequest } from "../src/control-api/operations.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const RUNTIME_ROOT = fileURLToPath(new URL("..", import.meta.url));
const AUTODEV_MCP_ENTRYPOINT = fileURLToPath(new URL("../src/mcp/autodev-main.ts", import.meta.url));
const SERVICE_TOKEN = "s".repeat(64);
const VIEWER = "operation-transport-viewer";
const OPERATOR = "operation-transport-operator";

type LoopbackDispatcher = (request: IncomingMessage, response: ServerResponse, pathname: string) => Promise<boolean> | boolean;

interface LoopbackServer {
    readonly url: string;
    close(): Promise<void>;
}

async function startLoopbackServer(dispatch: LoopbackDispatcher): Promise<LoopbackServer> {
    const server = createServer((request, response) => {
        const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        void Promise.resolve(dispatch(request, response, pathname))
            .then((handled) => {
                if (!handled && !response.headersSent) {
                    response.writeHead(404);
                    response.end();
                }
            })
            .catch((error: unknown) => {
                response.destroy(error instanceof Error ? error : undefined);
            });
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });

    const address = server.address();
    assert.ok(address && typeof address !== "string");

    return {
        url: `http://127.0.0.1:${(address as AddressInfo).port}`,
        close: () =>
            new Promise<void>((resolve, reject) => {
                server.close((error) => (error ? reject(error) : resolve()));
            })
    };
}

function containsTextContent(content: unknown): boolean {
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

test("authenticated Incur operations traverse the Control API over loopback HTTP and Streamable HTTP MCP", async (t) => {
    const restoreEnvironment = setControlApiEnvironment();
    let server: LoopbackServer;
    try {
        server = await startLoopbackServer((request, response, pathname) =>
            didHandleControlApiRequest(request, response, pathname, { repositoryRoot: REPOSITORY_ROOT })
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
            await client.close().catch(() => undefined);
            await transport.close().catch(() => undefined);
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
    assert.ok(containsTextContent(mcpRead.content));
    const mcpContract = await client.callTool({ name: CONTROL_API_CONTRACT_OPERATION_NAME, arguments: {} });
    assert.notEqual(mcpContract.isError, true, "a real Streamable HTTP MCP client can call the contract operation");
    assert.ok(containsTextContent(mcpContract.content));
});

test("a real HTTP client disconnect reaches an injected Incur operation's request signal", { timeout: 10_000 }, async (t) => {
    const requestStarted = Promise.withResolvers<void>();
    const handlerStopped = Promise.withResolvers<void>();
    let handlerObservedAbort = false;

    const cli = Cli.create("operations").command("wait-for-disconnect", {
        description: "Wait for the inbound HTTP request to be cancelled.",
        options: z.object({}).strict(),
        output: z.object({ aborted: z.boolean() }).strict(),
        mcp: { annotations: { readOnlyHint: true } },
        run: async ({ request }) => {
            assert.ok(request, "Incur gives the canonical handler its inbound Request");
            requestStarted.resolve();
            if (request.signal.aborted) handlerStopped.resolve();
            else request.signal.addEventListener("abort", () => handlerStopped.resolve(), { once: true });
            await handlerStopped.promise;
            handlerObservedAbort = request.signal.aborted;
            return { aborted: handlerObservedAbort };
        }
    });

    const route = `${CONTROL_API_OPERATIONS_PATH}/wait-for-disconnect`;
    const actor = { actor: OPERATOR, role: "operator" as const };
    const server = await startLoopbackServer((request, response, pathname) =>
        didHandleAutoDevelopmentOperationsRequest(request, response, pathname, actor, {
            cli,
            fetch: (forwardedRequest) => cli.fetch(forwardedRequest)
        })
    );
    t.after(() => server.close());

    const openApiPath = Openapi.fromCli(cli).paths?.["/wait-for-disconnect"];
    assert.ok(openApiPath);
    const method = "get" in openApiPath ? "GET" : "POST";
    const controller = new AbortController();
    const pending = fetch(`${server.url}${route}`, {
        method,
        ...(method === "POST" && {
            headers: { "content-type": "application/json" },
            body: "{}"
        }),
        signal: controller.signal
    });
    await requestStarted.promise;
    controller.abort();

    await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === "AbortError");
    await handlerStopped.promise;
    assert.equal(handlerObservedAbort, true);
});

test("the production Incur MCP stdio entrypoint serves the canonical Runtime status operation", async (t) => {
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
        await client.close().catch(() => undefined);
        await transport.close().catch(() => undefined);
        rmSync(home, { recursive: true, force: true });
    });

    await client.connect(transport);
    const tools = await client.listTools();
    assert.ok(tools.tools.some((tool) => tool.name === "get-runtime-status"));
    const result = await client.callTool({ name: "get-runtime-status", arguments: {} });
    assert.notEqual(result.isError, true, "the deployed Incur stdio server executes the canonical operation");
    assert.ok(containsTextContent(result.content));
});
