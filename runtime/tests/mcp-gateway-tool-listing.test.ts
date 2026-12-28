import assert from "node:assert/strict";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

import { listPaginatedMcpTools } from "../src/mcp/tool-discovery.ts";
import { missingRequiredXacpxTools } from "../src/platform/mcp-gateway-policy-review.ts";
import { compareGatewayToolInventory, type GatewayXacpxReport, requireGatewayXacpxReady } from "../src/platform/mcp-gateway-task-listing.ts";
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
            2
        ),
        /MCP tool discovery page limit exceeded/u
    );
    assert.equal(requestedPages, 2);
});
