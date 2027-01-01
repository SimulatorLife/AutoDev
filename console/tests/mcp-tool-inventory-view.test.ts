import assert from "node:assert/strict";
import test from "node:test";

import type { ControlApiMcpToolInventoryResponse, McpToolInventoryRole, McpToolInventoryTool } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { McpToolInventory } from "../src/features/mcps/McpToolInventoryPanel.ts";
import { accessHint, inventoryTools, isToolSearchMatch } from "../src/features/mcps/tool-inventory.ts";

const TOOL: McpToolInventoryTool = {
    name: "read_file",
    description: "Read one file.",
    descriptionTruncated: false,
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
    outputSchema: null,
    annotations: { readOnlyHint: true },
    annotationsTruncated: false,
    schemaTruncated: false
};

function observed(role: string, tools: readonly McpToolInventoryTool[]): McpToolInventoryRole {
    return { role, status: "observed", reason: null, tools };
}

function renderInventory(roles: readonly McpToolInventoryRole[], coverage: ControlApiMcpToolInventoryResponse["coverage"]): string {
    return renderToStaticMarkup(
        React.createElement(McpToolInventory, {
            inventory: {
                schema: "autodev-control-mcp-tool-inventory-v1",
                server: "filesystem",
                observedAt: "2026-12-11T12:00:00.000Z",
                coverage,
                roles
            }
        })
    );
}

test("roles share a definition only when it is exactly the same", () => {
    // The same schema with its keys in another order is the same definition.
    const reordered = { ...TOOL, inputSchema: { properties: { path: { type: "string" } }, type: "object" } };
    const stricter = { ...TOOL, inputSchema: { type: "object", properties: { path: { type: "string", maxLength: 10 } } } };
    const shortened = { ...TOOL, descriptionTruncated: true };
    const [tool, ...others] = inventoryTools([
        observed("worker", [TOOL]),
        observed("explorer", [reordered]),
        observed("smart", [stricter]),
        observed("default", [shortened])
    ]);
    assert.equal(others.length, 0);
    assert.deepEqual(
        tool?.variants.map((variant) => variant.roles),
        [["worker", "explorer"], ["smart"], ["default"]]
    );
});

test("a missing or false hint never reads as read-only", () => {
    const withHints = (annotations: McpToolInventoryTool["annotations"]): string => accessHint({ ...TOOL, annotations });
    assert.equal(withHints({ readOnlyHint: true }), "Says it only reads");
    assert.equal(withHints({ readOnlyHint: false }), "Says it may change things");
    assert.equal(withHints({ destructiveHint: true }), "Says it may delete or overwrite");
    assert.equal(withHints({ destructiveHint: false }), "Does not say what it changes");
    assert.equal(withHints(null), "Does not say what it changes");
});

test("a tool is found by its name or by any of its descriptions", () => {
    const [tool] = inventoryTools([observed("worker", [TOOL]), observed("smart", [{ ...TOOL, description: "Fetch bytes." }])]);
    assert.ok(tool);
    assert.ok(isToolSearchMatch(tool, " READ_ "));
    assert.ok(isToolSearchMatch(tool, "bytes"));
    assert.ok(!isToolSearchMatch(tool, "rename"));
});

test("each tool is one row, and a tool whose definition differs by role says so", () => {
    const markup = renderInventory(
        [
            observed("worker", [TOOL, { ...TOOL, name: "write_file", annotations: null }]),
            observed("smart", [{ ...TOOL, schemaTruncated: true, inputSchema: null }])
        ],
        "complete"
    );
    assert.equal(markup.match(/data-mcp-live-tool="read_file"/gu)?.length, 1);
    assert.match(markup, /2 definitions that differ by role · Listed for all 2 roles/u);
    assert.match(markup, /Does not say what it changes · Listed for worker</u);
    assert.match(markup, /data-mcp-tool-variant="smart"/u);
    assert.match(markup, /schemas exceeded the safe display limit/u);
    assert.match(markup, /Showing 2 of 2 tools/u);
});

test("a role that was not read, one read in part and one with no tools read differently", () => {
    const markup = renderInventory(
        [
            { role: "worker", status: "unavailable", reason: "gateway_unavailable", tools: [] },
            { role: "smart", status: "partial", reason: "inventory_limit", tools: [TOOL] },
            observed("explorer", [])
        ],
        "partial"
    );
    assert.match(markup, /data-mcp-tool-inventory-role="worker" data-mcp-tool-inventory-status="unavailable"/u);
    assert.match(markup, /gateway surface is unavailable\./u);
    assert.match(markup, /1 tool read\. Some tool metadata exceeded the safe display limit\./u);
    assert.match(markup, /The server returned no tools for this role\./u);
    // Only one role is known to have it, so the row does not claim every role does.
    assert.match(markup, /Listed for smart</u);

    const empty = renderInventory([observed("explorer", [])], "complete");
    assert.doesNotMatch(empty, /Search live tools/u);
    assert.match(renderInventory([], "complete"), /No configured role has access to this MCP server\./u);
});

test("a command quoted in a tool's description is set as code, not shown with its marks", () => {
    const markup = renderInventory([observed("worker", [{ ...TOOL, description: "Runs `pnpm test` once." }])], "complete");
    // Once in the row and once in its details; the hover text keeps the original.
    assert.equal(markup.match(/<code[^>]*>pnpm test<\/code>/gu)?.length, 2);
    assert.doesNotMatch(markup, />[^<]*`/u);
});
