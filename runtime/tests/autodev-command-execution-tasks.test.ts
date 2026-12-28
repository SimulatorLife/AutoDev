import assert from "node:assert/strict";
import pathModule from "node:path";
import test from "node:test";

import type { CallToolResult, Task } from "@modelcontextprotocol/sdk/types.js";
import { Cli, Mcp, Openapi } from "incur";

import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { type CommandsServiceTaskAdapter, type CommandsServiceTaskScopeBinding } from "../src/platform/commands-service-task-adapter.ts";

const REPOSITORY_ROOT = pathModule.resolve(import.meta.dirname, "../..");
const EXECUTION_ID = "0123456789abcdef0123456789abcdef";

const task: Task = {
    taskId: EXECUTION_ID,
    status: "completed",
    ttl: 120_000,
    createdAt: "2026-12-28T00:00:00.000Z",
    lastUpdatedAt: "2026-12-28T00:00:01.000Z"
};

function httpData(body: unknown): unknown {
    assert.ok(body && typeof body === "object" && "data" in body, "the Incur HTTP surface returns canonical data");
    return (body as { readonly data: unknown }).data;
}

test("the root AutoDev CLI exposes owner-scoped execution operations and binds trusted scope", async () => {
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-execution-test"
    };
    const bindings: CommandsServiceTaskScopeBinding[] = [];
    const result: CallToolResult = {
        content: [{ type: "text", text: "command result" }],
        isError: false,
        structuredContent: { status: "succeeded" }
    };
    const adapter: CommandsServiceTaskAdapter = {
        forScope(binding) {
            bindings.push(binding);
            return {
                get: async () => task,
                result: async () => result,
                list: async (cursor) => ({
                    tasks: [task],
                    ...(cursor === undefined && { nextCursor: "next-page" })
                }),
                cancel: async () => ({ ...task, status: "cancelled" })
            };
        }
    };

    const cli = createAutoDevelopmentCli({
        environment,
        operatorActor: "operator:alice",
        commandExecutionTaskAdapter: adapter
    });
    const commandMap = Cli.toCommands.get(cli);
    assert.ok(commandMap, "the AutoDev CLI has one canonical Incur command map");
    const tools = Mcp.collectTools(commandMap, []);
    assert.ok(
        tools.some((tool) => tool.name === "execution_get"),
        "MCP exposes the canonical execution getter"
    );
    assert.ok(
        tools.some((tool) => tool.name === "execution_result"),
        "MCP exposes the canonical result reader"
    );
    assert.ok(
        tools.some((tool) => tool.name === "execution_list"),
        "MCP exposes the canonical task lister"
    );
    assert.ok(
        tools.some((tool) => tool.name === "execution_cancel"),
        "MCP exposes the canonical canceller"
    );

    const specification = Openapi.fromCli(cli);
    const getRoute = Object.keys(specification.paths ?? {}).find((route) => route.includes("execution_get"));
    assert.ok(getRoute, "the shared HTTP/OpenAPI surface publishes execution_get");
    const response = await cli.fetch(new Request("http://autodev.test" + getRoute + "?executionId=" + EXECUTION_ID));
    assert.equal(response.status, 200);
    assert.deepEqual(httpData(await response.json()), task);

    assert.equal(bindings.length, 1);
    assert.equal(bindings[0]?.role, "orchestrator", "Runtime role comes from the admitted operation scope");
    assert.equal(bindings[0]?.workspace, REPOSITORY_ROOT, "workspace comes from the admitted Runtime scope");
    assert.equal(bindings[0]?.actor, "operator:alice", "actor comes from the trusted CLI/API construction context");
});

test("the root CLI forwards MCP owner metadata to the verified transport adapter", async () => {
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-execution-owner-test"
    };
    const bindings: Parameters<NonNullable<CommandsServiceTaskAdapter["forTransportContext"]>>[0][] = [];
    const adapter: CommandsServiceTaskAdapter = {
        forScope() {
            throw new Error("a transport-aware adapter must receive the MCP context");
        },
        forTransportContext(binding) {
            bindings.push(binding);
            return {
                get: async () => task,
                result: async () => ({ content: [{ type: "text", text: "command result" }], isError: false }),
                list: async () => ({ tasks: [task] }),
                cancel: async () => ({ ...task, status: "cancelled" })
            };
        }
    };
    const cli = createAutoDevelopmentCli({
        environment,
        operatorActor: null,
        commandExecutionTaskAdapter: adapter
    });
    const metadata = { "autodev/grant": "signed-local-session-grant" };
    const response = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                "mcp-protocol-version": "2026-07-28",
                "mcp-method": "tools/call",
                "mcp-name": "execution_get"
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: {
                    name: "execution_get",
                    arguments: { executionId: EXECUTION_ID },
                    _meta: {
                        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                        "io.modelcontextprotocol/clientInfo": { name: "autodev-tests", version: "1.0.0" },
                        "io.modelcontextprotocol/clientCapabilities": {},
                        ...metadata
                    }
                }
            })
        })
    );

    assert.equal(response.status, 200);
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0]?.role, "orchestrator");
    assert.equal(bindings[0]?.workspace, REPOSITORY_ROOT);
    assert.equal(bindings[0]?.actor, null, "a verified local grant can provide owner scope without a Control API actor");
    assert.deepEqual(bindings[0]?.metadata, metadata, "only transport metadata reaches the adapter");
});
