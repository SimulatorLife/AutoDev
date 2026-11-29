import assert from "node:assert/strict";
import test from "node:test";

import { listPaginatedMcpTools } from "../src/mcp/tool-discovery.ts";
import { REQUIRED_XACPX_TOOLS } from "../src/platform/mcp-gateway-policy-review.ts";
import { compareGatewayToolInventory } from "../src/platform/mcp-gateway-task-listing.ts";

const role = "orchestrator";
const filesystem = "filesystem__read_text_file";
const tools = [filesystem, ...REQUIRED_XACPX_TOOLS.map((tool) => "xacpx__" + tool)];
const servers = ["filesystem", "xacpx"];

test("live inventory distinguishes stale gateway grants from unavailable delegation", () => {
  const healthy = compareGatewayToolInventory(role, servers, tools, tools);
  assert.equal(healthy.status, "ok");
  assert.deepEqual(healthy.missingDelegationTools, []);
  const stale = compareGatewayToolInventory(role, servers, tools, [filesystem]);
  assert.equal(stale.status, "inventory-mismatch");
  assert.deepEqual(stale.missingTools, tools.slice(1).sort());
  assert.deepEqual(stale.unpublishedContractServers, ["xacpx"]);
  const narrowed = compareGatewayToolInventory(role, servers, [filesystem], [filesystem]);
  assert.equal(narrowed.status, "delegation-unavailable");
  assert.deepEqual(narrowed.missingTools, []);
  assert.deepEqual(narrowed.missingDelegationTools, REQUIRED_XACPX_TOOLS);
  const incomplete = compareGatewayToolInventory(role, [...servers, "lsp"], tools, tools);
  assert.equal(incomplete.status, "contract-incomplete");
  assert.deepEqual(incomplete.unpublishedContractServers, ["lsp"]);
  const unexpected = compareGatewayToolInventory(role, servers, tools, [...tools, "unknown__tool"]);
  assert.equal(unexpected.status, "inventory-mismatch");
  assert.deepEqual(unexpected.unexpectedTools, ["unknown__tool"]);
  assert.equal(compareGatewayToolInventory(role, servers, tools, [], "initialize-failed").status, "initialize-failed");
  assert.equal(compareGatewayToolInventory("explorer", ["filesystem"], [filesystem], [filesystem]).status, "ok");
});

test("MCP discovery follows every page and fails on repeated cursors", async () => {
  const fixtureTool = (name: string) => ({ name, inputSchema: { type: "object" as const } });
  const names: string[] = [];
  await listPaginatedMcpTools({
    listTools: async (params) => params?.cursor
      ? { tools: [fixtureTool("second")] }
      : { tools: [fixtureTool("first")], nextCursor: "next" }
  }, (tool) => names.push(tool.name));
  assert.deepEqual(names, ["first", "second"]);
  await assert.rejects(
    listPaginatedMcpTools({
      listTools: async () => ({ tools: [fixtureTool("partial")], nextCursor: "repeat" })
    }, () => {}),
    /Repeated MCP tool discovery cursor/u
  );
});
