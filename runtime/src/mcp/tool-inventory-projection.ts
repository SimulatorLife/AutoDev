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

function projectToolMetadata(
    tool: Tool,
    remainingSchemaBytes: number
): { readonly tool: McpToolInventoryTool; readonly schemaBytesUsed: number; readonly limited: boolean } {
    const description = tool.description ?? null;
    const isDescriptionTruncated = description !== null && description.length > MCP_TOOL_DESCRIPTION_MAX_CHARS;
    const boundedDescription = isDescriptionTruncated ? description.slice(0, MCP_TOOL_DESCRIPTION_MAX_CHARS) : description;
    const bytes = schemaBytes(tool.inputSchema) + schemaBytes(tool.outputSchema);
    const isSchemaTruncated = bytes > remainingSchemaBytes;
    const annotations = safeAnnotations(tool);
    return {
        tool: {
            name: tool.name,
            description: boundedDescription,
            descriptionTruncated: isDescriptionTruncated,
            inputSchema: isSchemaTruncated ? null : tool.inputSchema,
            outputSchema: isSchemaTruncated ? null : (tool.outputSchema ?? null),
            annotations: annotations.annotations,
            annotationsTruncated: annotations.truncated,
            schemaTruncated: isSchemaTruncated
        },
        schemaBytesUsed: isSchemaTruncated ? 0 : bytes,
        limited: isDescriptionTruncated || isSchemaTruncated || annotations.truncated
    };
}

export function projectMcpToolInventory(tools: readonly Tool[]): McpServerToolDiscoveryResult {
    const projected: McpToolInventoryTool[] = [];
    let schemaBytesUsed = 0;
    const bounded = tools.slice(0, MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE);
    let isLimited = bounded.length < tools.length;
    const names = new Set<string>();
    const ambiguous = new Set<string>();
    for (const { name } of bounded) {
        if (names.has(name)) ambiguous.add(name);
        names.add(name);
    }

    for (const tool of bounded) {
        const name = tool.name;
        // Neither occurrence of a duplicated identifier can establish which
        // schema/annotations this server would actually use for the tool.
        if (ambiguous.has(name)) continue;
        if (!name.trim() || name.length > 256) {
            isLimited = true;
            continue;
        }

        const metadata = projectToolMetadata(tool, MCP_TOOL_SCHEMA_MAX_BYTES - schemaBytesUsed);
        schemaBytesUsed += metadata.schemaBytesUsed;
        isLimited ||= metadata.limited;
        projected.push(metadata.tool);
    }

    if (ambiguous.size > 0) {
        return { status: projected.length > 0 ? "partial" : "unavailable", reason: "discovery_failed", tools: projected };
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
