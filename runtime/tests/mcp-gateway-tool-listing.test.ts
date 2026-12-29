import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { ErrorCode, LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { compareStrings, isRecord, MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE } from "@simulatorlife/autodev-core";

import { EXTERNAL_ADMISSION_REFUSAL_CODE, EXTERNAL_CONVERSATION_IDENTITY_REQUIRED } from "../src/mcp/session-grant.ts";
import { listPaginatedMcpTools } from "../src/mcp/tool-discovery.ts";
import { missingRequiredXacpxTools } from "../src/platform/mcp-gateway-policy-review.ts";
import {
    compareGatewayToolInventory,
    type GatewayXacpxReport,
    probeNativeTaskListing,
    requireGatewayXacpxReady,
    summarizeGatewayTaskListing
} from "../src/platform/mcp-gateway-task-listing.ts";
import { resolveXacpxOrchestrationSocketPath } from "../src/shared/xacpx-socket-path.ts";

const role = "orchestrator";
const filesystem = "filesystem__read_text_file";
const requiredXacpxTools = missingRequiredXacpxTools(undefined);
const tools = [filesystem, ...requiredXacpxTools.map((tool) => "xacpx__" + tool)];
const servers = ["filesystem", "xacpx"];

test("live inventory distinguishes stale gateway grants from unavailable delegation", () => {
    assert.ok(requiredXacpxTools.length > 0);
    const healthy = compareGatewayToolInventory(role, servers, tools, tools);
    assert.equal(healthy.status, "ok");
    assert.deepEqual(healthy.missingDelegationTools, []);
    const stale = compareGatewayToolInventory(role, servers, tools, [filesystem]);
    assert.equal(stale.status, "inventory-mismatch");
    assert.deepEqual(stale.missingTools, tools.slice(1).sort(compareStrings));
    assert.deepEqual(stale.unpublishedContractServers, ["xacpx"]);
    const narrowed = compareGatewayToolInventory(role, servers, [filesystem], [filesystem]);
    assert.equal(narrowed.status, "delegation-unavailable");
    assert.deepEqual(narrowed.missingTools, []);
    assert.deepEqual(narrowed.missingDelegationTools, requiredXacpxTools);
    const incomplete = compareGatewayToolInventory(role, [...servers, "lsp"], tools, tools);
    assert.equal(incomplete.status, "contract-incomplete");
    assert.deepEqual(incomplete.unpublishedContractServers, ["lsp"]);
    const unexpected = compareGatewayToolInventory(role, servers, tools, [...tools, "unknown__tool"]);
    assert.equal(unexpected.status, "inventory-mismatch");
    assert.deepEqual(unexpected.unexpectedTools, ["unknown__tool"]);
    assert.equal(compareGatewayToolInventory(role, servers, tools, [], "initialize-failed").status, "initialize-failed");
    assert.equal(compareGatewayToolInventory("explorer", ["filesystem"], [filesystem], [filesystem]).status, "ok");
});

test("Router and gateway share the same deterministic public socket resolution", () => {
    const home = "/private/autodev-fixture";
    assert.equal(resolveXacpxOrchestrationSocketPath(home, {}), resolveXacpxOrchestrationSocketPath(undefined, { CODEX_HOME: home }));
    const longHome = home + "/" + "long-directory".repeat(10);
    const socket = resolveXacpxOrchestrationSocketPath(longHome, {});
    assert.match(socket, /^\/tmp\/autodev-xacpx-[a-f0-9]{16}\.sock$/u);
    assert.equal(socket, resolveXacpxOrchestrationSocketPath(undefined, { CODEX_HOME: longHome }));
    assert.notEqual(socket, resolveXacpxOrchestrationSocketPath(longHome + "2", {}));
    assert.equal(
        resolveXacpxOrchestrationSocketPath(home, {
            XACPX_ORCHESTRATION_SOCKET: "/tmp/isolated-probe.sock"
        }),
        "/tmp/isolated-probe.sock"
    );
});

test("installation requires successful live XACPX admission, not only a reviewed catalogue", async () => {
    const roles = (status: GatewayXacpxReport["status"]): GatewayXacpxReport[] => [{ role: "orchestrator", status }];
    await requireGatewayXacpxReady("/private/fixture", "/private/home", async (codexHome, home) => {
        assert.equal(codexHome, "/private/fixture");
        assert.equal(home, "/private/home");
        return roles("ok");
    });
    for (const status of [
        "router-ipc-unavailable",
        "scoped-call-failed",
        "admission-failed",
        "initialize-failed",
        "unexpected-task-list",
        "incomplete-tool-surface",
        "routing-constraint-contract-mismatch",
        "eligibility-capability-unavailable",
        "invalid-eligibility-verdict",
        "peer-capability-unavailable",
        "unexpected-peer-list"
    ] as const) {
        await assert.rejects(
            requireGatewayXacpxReady("/private/fixture", "/private/home", async () => roles(status)),
            new RegExp("Live XACPX admission failed.*" + status, "u")
        );
    }
    await assert.rejects(
        requireGatewayXacpxReady("/private/fixture", "/private/home", async () => []),
        /no role reports/u
    );
});

test("MCP discovery follows every page and fails on repeated cursors", async () => {
    const fixtureTool = (name: string) => ({
        name,
        inputSchema: { type: "object" as const }
    });
    const names: string[] = [];
    await listPaginatedMcpTools(
        {
            listTools: async (parameters) =>
                parameters?.cursor ? { tools: [fixtureTool("second")] } : { tools: [fixtureTool("first")], nextCursor: "next" }
        },
        (tool) => {
            names.push(tool.name);
        }
    );
    assert.deepEqual(names, ["first", "second"]);
    await assert.rejects(
        listPaginatedMcpTools(
            {
                listTools: async () => ({
                    tools: [fixtureTool("partial")],
                    nextCursor: "repeat"
                })
            },
            () => {}
        ),
        /Repeated MCP tool discovery cursor/u
    );
    let requestedPages = 0;
    await assert.rejects(
        listPaginatedMcpTools(
            {
                listTools: async () => ({ tools: [], nextCursor: "page-" + String(++requestedPages) })
            },
            () => {},
            { maximumPages: 2 }
        ),
        /MCP tool discovery page limit exceeded/u
    );
    assert.equal(requestedPages, 2);
});

test("default MCP discovery refuses a finite over-cap chain of unique empty pages", async () => {
    let requestedPages = 0;
    await assert.rejects(
        listPaginatedMcpTools(
            {
                listTools: async () => {
                    requestedPages += 1;
                    return requestedPages <= MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE
                        ? { tools: [], nextCursor: "page-" + String(requestedPages) }
                        : { tools: [] };
                }
            },
            () => {}
        ),
        /MCP tool discovery page limit exceeded/u
    );
    assert.equal(requestedPages, MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE);
});

test("MCP discovery shares one deadline and aborts a delayed page without following its cursor", async () => {
    const observed: string[] = [];
    const signals: AbortSignal[] = [];
    const timeouts: number[] = [];
    let requests = 0;
    await assert.rejects(
        listPaginatedMcpTools(
            {
                listTools: async (_parameters, options) => {
                    requests += 1;
                    assert.ok(options?.signal && options.timeout !== undefined);
                    signals.push(options.signal);
                    timeouts.push(options.timeout);
                    if (requests === 1) return { tools: [{ name: "first", inputSchema: { type: "object" } }], nextCursor: "next" };
                    await delay(1000, undefined, { signal: options.signal });
                    return { tools: [{ name: "late", inputSchema: { type: "object" } }], nextCursor: "never" };
                }
            },
            (tool) => {
                observed.push(tool.name);
            },
            { timeoutMs: 100 }
        )
    );
    assert.equal(requests, 2);
    assert.deepEqual(observed, ["first"]);
    assert.equal(signals[0], signals[1]);
    assert.ok(signals[0]?.aborted);
    assert.ok(timeouts[1]! <= timeouts[0]! && timeouts[0]! <= 100);
});

test("MCP discovery accepts the exact page bound and refuses invalid policy budgets before reading", async () => {
    let requests = 0;
    const client = {
        listTools: async () => ({ tools: [], ...(++requests === 1 && { nextCursor: "last" }) })
    };
    await listPaginatedMcpTools(client, () => {}, { maximumPages: 2 });
    assert.equal(requests, 2);
    for (const budget of [
        { maximumPages: 0 },
        { maximumPages: Infinity },
        { maximumPages: MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE + 1 },
        { timeoutMs: 0 },
        { timeoutMs: Infinity },
        { timeoutMs: 20_001 }
    ])
        await assert.rejects(
            listPaginatedMcpTools(client, () => {}, budget),
            RangeError
        );
    assert.equal(requests, 2);
});

test("unbound hosted refusal requires the exact canonical code and message, not arbitrary MCP errors", async () => {
    let reply: Record<string, unknown> = {};
    const methods: string[] = [];
    const server = createServer(async (request, response) => {
        if (request.method !== "POST") {
            response.writeHead(405).end();
            return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const rpc: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        assert.ok(isRecord(rpc) && typeof rpc.method === "string");
        methods.push(rpc.method);
        if (rpc.method === "notifications/initialized") {
            response.writeHead(202).end();
            return;
        }
        assert.ok(rpc.method === "initialize" || rpc.method === "tasks/list");
        const payload =
            rpc.method === "initialize"
                ? {
                      result: {
                          protocolVersion: LATEST_PROTOCOL_VERSION,
                          capabilities: { tasks: { list: {} } },
                          serverInfo: { name: "fixture", version: "1" }
                      }
                  }
                : reply;
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...payload }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    await using _serverLifetime = server;
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const endpoint = new URL("http://127.0.0.1:" + String(address.port) + "/mcp");
    const exact = { code: EXTERNAL_ADMISSION_REFUSAL_CODE, message: EXTERNAL_CONVERSATION_IDENTITY_REQUIRED };
    for (const [payload, expected] of [
        [{ error: exact }, "unbound-refusal"],
        [{ error: { ...exact, code: ErrorCode.InternalError } }, "listing-failed"],
        [{ error: { ...exact, message: "Unrelated admission error" } }, "listing-failed"],
        [{ error: { ...exact, message: "Prefix " + exact.message } }, "listing-failed"],
        [{ error: { code: ErrorCode.InvalidParams, message: "Invalid request" } }, "listing-failed"],
        [{ error: { code: ErrorCode.MethodNotFound, message: "Method not found" } }, "method-not-found"],
        [{ result: { tasks: [] } }, "unexpected-tasks"]
    ] as const) {
        reply = payload;
        const report = await probeNativeTaskListing(endpoint, "fixture-key", { expectUnboundRefusal: true });
        assert.equal(report.status, expected);
    }
    reply = { error: exact };
    assert.equal((await probeNativeTaskListing(endpoint, "fixture-key")).status, "listing-failed");
    assert.equal(methods.filter((method) => method === "tasks/list").length, 8);
    assert.equal(methods.includes("tools/call"), false);
});

test("task listing summary never conflates admitted listings and hosted unbound refusals", () => {
    const positive = { role: "local", surface: "local-commands", status: "ok" } as const;
    const negative = { role: "hosted", surface: "combined", status: "unbound-refusal" } as const;
    const wrongBound = { ...positive, status: "unbound-refusal" } as const;
    const wrongUnbound = { ...negative, status: "ok" } as const;
    const unsupported = { ...negative, status: "not-advertised" } as const;
    const failure = { ...negative, status: "listing-failed" } as const;
    assert.deepEqual(summarizeGatewayTaskListing([negative]), {
        observedBound: 0,
        observedUnbound: 1,
        notAdvertised: 0,
        failures: []
    });
    assert.deepEqual(summarizeGatewayTaskListing([positive, negative, wrongBound, wrongUnbound, unsupported, failure]), {
        observedBound: 1,
        observedUnbound: 1,
        notAdvertised: 1,
        failures: [wrongBound, wrongUnbound, failure]
    });
});
