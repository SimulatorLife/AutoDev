import assert from "node:assert/strict";
import test from "node:test";

import { CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID, controlApiMcpToolInventoryResponseSchema } from "../src/control-api/mcp-tool-inventory.ts";

const response = {
    schema: CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID,
    server: "lsp",
    observedAt: "2026-12-11T12:00:00.000Z",
    coverage: "complete",
    roles: [
        {
            role: "explorer",
            status: "observed",
            reason: null,
            tools: [
                {
                    name: "lsp_hover",
                    description: "Inspect a symbol at a source position.",
                    descriptionTruncated: false,
                    inputSchema: { type: "object", properties: { line: { type: "integer" } } },
                    outputSchema: { type: "object", properties: { contents: { type: "string" } } },
                    annotations: { readOnlyHint: true },
                    annotationsTruncated: false,
                    schemaTruncated: false
                }
            ]
        }
    ]
};

test("MCP tool inventory contract carries live tool metadata per authorized role", () => {
    assert.deepEqual(controlApiMcpToolInventoryResponseSchema.parse(response), response);
});

test("MCP tool inventory contract keeps unavailable and partial discovery explicit", () => {
    const unavailable = {
        ...response,
        observedAt: null,
        coverage: "unavailable",
        roles: [{ role: "explorer", status: "unavailable", reason: "gateway_unavailable", tools: [] }]
    };
    assert.equal(controlApiMcpToolInventoryResponseSchema.parse(unavailable).coverage, "unavailable");

    const partial = {
        ...response,
        coverage: "partial",
        roles: [...response.roles, { role: "reviewer", status: "partial", reason: "discovery_failed", tools: [] }]
    };
    assert.equal(controlApiMcpToolInventoryResponseSchema.parse(partial).roles[1]?.status, "partial");
});

test("MCP tool inventory contract rejects untrusted fields and inconsistent discovery states", () => {
    assert.equal(
        controlApiMcpToolInventoryResponseSchema.safeParse({
            ...response,
            roles: [{ ...response.roles[0]!, tools: [{ ...response.roles[0]!.tools[0]!, credential: "secret" }] }]
        }).success,
        false
    );
    assert.equal(
        controlApiMcpToolInventoryResponseSchema.safeParse({
            ...response,
            observedAt: null,
            coverage: "complete",
            roles: [{ role: "explorer", status: "unavailable", reason: "discovery_failed", tools: [] }]
        }).success,
        false
    );
    assert.equal(
        controlApiMcpToolInventoryResponseSchema.safeParse({
            ...response,
            roles: [{ ...response.roles[0]!, status: "partial", reason: null }]
        }).success,
        false
    );
});

test("the inventory contract refuses duplicate tool names within one role, not across independent roles", () => {
    const role = response.roles[0]!;
    assert.equal(
        controlApiMcpToolInventoryResponseSchema.safeParse({ ...response, roles: [{ ...role, tools: [...role.tools, ...role.tools] }] }).success,
        false
    );
    assert.equal(controlApiMcpToolInventoryResponseSchema.safeParse({ ...response, roles: [role, { ...role, role: "worker" }] }).success, true);
});
