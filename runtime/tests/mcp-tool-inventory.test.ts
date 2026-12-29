import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { MCP_TOOL_DESCRIPTION_MAX_CHARS, MCP_TOOL_SCHEMA_MAX_BYTES } from "@simulatorlife/autodev-core";

import { discoverMcpServerTools } from "../src/mcp/tool-inventory.ts";
import { projectMcpToolInventory } from "../src/mcp/tool-inventory-projection.ts";

function emptyCodexHome(): { readonly codexHome: string; remove(): void } {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-mcp-tools-"));
    return { codexHome: path.join(root, ".codex"), remove: () => rmSync(root, { recursive: true, force: true }) };
}

test("live MCP tool discovery fails closed when the installed gateway has no local admission", async () => {
    const home = emptyCodexHome();
    try {
        assert.deepEqual(await discoverMcpServerTools(home.codexHome, "orchestrator", "lsp"), {
            status: "unavailable",
            reason: "gateway_unavailable",
            tools: []
        });
    } finally {
        home.remove();
    }
});

test("inventory projection preserves native metadata and marks bounded descriptions or schemas partial", () => {
    const nativeTool = {
        name: "read_file",
        description: "Read a file.",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
        annotations: { readOnlyHint: true, destructiveHint: false }
    } satisfies Tool;
    const observed = projectMcpToolInventory([nativeTool]);
    const exactName = projectMcpToolInventory([{ ...nativeTool, name: " read_file " }]);
    assert.equal(observed.status, "observed");
    assert.equal(observed.reason, null);
    assert.equal(exactName.tools[0]?.name, " read_file ");

    const wireNames = ["Get_Item.v2", "bad__tool", "my-server/read tool", "MCP__Raw__Name"];
    const projectedWireNames = projectMcpToolInventory(wireNames.map((name) => ({ ...nativeTool, name })));
    assert.deepEqual(
        projectedWireNames.tools.map((tool) => tool.name),
        wireNames
    );
    assert.deepEqual(observed.tools[0]?.annotations, { readOnlyHint: true, destructiveHint: false });
    assert.deepEqual(observed.tools[0]?.inputSchema, nativeTool.inputSchema);

    const oversizedDescription = projectMcpToolInventory([{ ...nativeTool, description: "d".repeat(MCP_TOOL_DESCRIPTION_MAX_CHARS + 1) }]);
    assert.equal(oversizedDescription.status, "partial");
    assert.equal(oversizedDescription.reason, "inventory_limit");
    assert.equal(oversizedDescription.tools[0]?.description?.length, MCP_TOOL_DESCRIPTION_MAX_CHARS);
    assert.equal(oversizedDescription.tools[0]?.descriptionTruncated, true);

    const oversizedSchema = projectMcpToolInventory([
        { ...nativeTool, inputSchema: { type: "object", description: "s".repeat(MCP_TOOL_SCHEMA_MAX_BYTES) } }
    ]);
    assert.equal(oversizedSchema.status, "partial");
    assert.equal(oversizedSchema.tools[0]?.inputSchema, null);
    assert.equal(oversizedSchema.tools[0]?.schemaTruncated, true);
});

test("duplicate names cannot attest a complete role inventory or select an arbitrary schema", () => {
    const tool: Tool = { name: "ambiguous", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
    const conflicting: Tool = { ...tool, inputSchema: { type: "object", required: ["other"] }, annotations: { destructiveHint: true } };
    const independent: Tool = { name: "independent", inputSchema: { type: "object" } };
    const partial = projectMcpToolInventory([tool, independent, conflicting]);
    assert.equal(partial.status, "partial");
    assert.equal(partial.reason, "discovery_failed");
    assert.deepEqual(
        partial.tools.map(({ name }) => name),
        [independent.name]
    );
    assert.deepEqual(projectMcpToolInventory([tool, conflicting]), { status: "unavailable", reason: "discovery_failed", tools: [] });
    assert.equal(projectMcpToolInventory([tool]).status, "observed");
    assert.equal(projectMcpToolInventory([conflicting]).status, "observed", "a separately scoped source may use the same name");
    assert.equal(projectMcpToolInventory([]).status, "observed", "a genuinely complete empty listing remains observed");
});
