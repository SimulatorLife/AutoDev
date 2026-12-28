/**
The bounded projection of a live MCP tool list.

The discovery that reads a role's tools lives in `tool-inventory.ts`; this
module owns the bounded form the inventory publishes: every description,
schema and annotation is clamped, and a list that had to be clamped says so.
*/
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
    MCP_TOOL_DESCRIPTION_MAX_CHARS,
    MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE,
    MCP_TOOL_SCHEMA_MAX_BYTES,
    type McpToolInventoryRole,
    type McpToolInventoryTool
} from "@simulatorlife/autodev-core";

type McpServerToolDiscoveryResult = Pick<McpToolInventoryRole, "status" | "reason" | "tools">;

function safeAnnotations(tool: Tool): {
    readonly annotations: McpToolInventoryTool["annotations"];
    readonly truncated: boolean;
} {
    const annotations = tool.annotations;
    if (!annotations) return { annotations: null, truncated: false };
    const rawTitle = typeof annotations.title === "string" ? annotations.title : undefined;
    const isTruncated = rawTitle !== undefined && rawTitle.length > MCP_TOOL_DESCRIPTION_MAX_CHARS;
    const title = isTruncated ? rawTitle.slice(0, MCP_TOOL_DESCRIPTION_MAX_CHARS) : rawTitle;
    return {
        annotations: {
            ...(title !== undefined && { title }),
            ...(typeof annotations.readOnlyHint === "boolean" && { readOnlyHint: annotations.readOnlyHint }),
            ...(typeof annotations.destructiveHint === "boolean" && { destructiveHint: annotations.destructiveHint }),
            ...(typeof annotations.idempotentHint === "boolean" && { idempotentHint: annotations.idempotentHint }),
            ...(typeof annotations.openWorldHint === "boolean" && { openWorldHint: annotations.openWorldHint })
        },
        truncated: isTruncated
    };
}

function schemaBytes(schema: Record<string, unknown> | undefined): number {
    return schema === undefined ? 0 : Buffer.byteLength(JSON.stringify(schema), "utf8");
}

export function projectMcpToolInventory(tools: readonly Tool[]): McpServerToolDiscoveryResult {
    const projected: McpToolInventoryTool[] = [];
    let schemaBytesUsed = 0;
    let isLimited = false;

    for (const tool of tools) {
        if (projected.length >= MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE) {
            isLimited = true;
            break;
        }
        const name = tool.name;
        if (!name.trim() || name.length > 256) {
            isLimited = true;
            continue;
        }

        const description = tool.description ?? null;
        const isDescriptionTruncated = description !== null && description.length > MCP_TOOL_DESCRIPTION_MAX_CHARS;
        const boundedDescription = isDescriptionTruncated ? description.slice(0, MCP_TOOL_DESCRIPTION_MAX_CHARS) : description;
        if (isDescriptionTruncated) isLimited = true;
        const inputBytes = schemaBytes(tool.inputSchema);
        const outputBytes = schemaBytes(tool.outputSchema);
        const isSchemaTruncated = schemaBytesUsed + inputBytes + outputBytes > MCP_TOOL_SCHEMA_MAX_BYTES;
        const annotations = safeAnnotations(tool);
        if (isSchemaTruncated || annotations.truncated) isLimited = true;
        if (!isSchemaTruncated) schemaBytesUsed += inputBytes + outputBytes;

        projected.push({
            name,
            description: boundedDescription,
            descriptionTruncated: isDescriptionTruncated,
            inputSchema: isSchemaTruncated ? null : tool.inputSchema,
            outputSchema: isSchemaTruncated ? null : (tool.outputSchema ?? null),
            annotations: annotations.annotations,
            annotationsTruncated: annotations.truncated,
            schemaTruncated: isSchemaTruncated
        });
    }

    return {
        status: isLimited ? "partial" : "observed",
        reason: isLimited ? "inventory_limit" : null,
        tools: projected
    };
}

/**
Read the role endpoint's current tool pages through its own admission.
*/
