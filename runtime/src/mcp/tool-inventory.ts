/**
Live, role-scoped MCP tool metadata read through the installed gateway.

The discovery client speaks the SDK protocol to the same per-server surface
local agents use. It never opens a backend directly, invokes a tool, or treats
the RuleSync grant catalog as a live inventory.
*/
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
    compareStrings,
    MCP_TOOL_DESCRIPTION_MAX_CHARS,
    MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE,
    MCP_TOOL_SCHEMA_MAX_BYTES,
    type McpToolInventoryRole,
    type McpToolInventoryTool
} from "@simulatorlife/autodev-core";

import { readLocalAdmission } from "../shared/local-admission.ts";
import { localSurfaceUrl } from "./gateway-admission.ts";
import { SESSION_GRANT_META_KEY } from "./session-grant.ts";
import { closeToolDiscoverySession, listPaginatedMcpTools } from "./tool-discovery.ts";

const DISCOVERY_TIMEOUT_MS = 20_000;

export type McpServerToolDiscoveryResult = Pick<McpToolInventoryRole, "status" | "reason" | "tools">;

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
async function readMcpServerTools(endpoint: URL, key: string, onTool: (tool: Tool) => void, signedGrant?: string): Promise<void> {
    const client = new Client({ name: signedGrant ? "autodev-managed-acp-inventory" : "autodev-console-mcp-inventory", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { Authorization: `Bearer ${key}` } }
    });
    try {
        await client.connect(transport, { timeout: DISCOVERY_TIMEOUT_MS });
        const scopedClient: Pick<Client, "listTools"> = signedGrant
            ? { listTools: (parameters, options) => client.listTools({ ...parameters, _meta: { [SESSION_GRANT_META_KEY]: signedGrant } }, options) }
            : client;
        await listPaginatedMcpTools(scopedClient, onTool, signedGrant ? MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE : undefined);
    } finally {
        await closeToolDiscoverySession(client, transport);
    }
}

/**
The exact names currently authorized by an already verified session grant.
No catalogue fallback, tool execution, or partial result. Metadata schema
limits cannot truncate names: only the bounded names themselves are needed
to replace a stale native tool filter before the session starts.
*/
export async function discoverManagedMcpToolNames(endpoint: URL, key: string, signedGrant: string): Promise<readonly string[]> {
    if (!signedGrant.trim()) throw new Error("Managed MCP tool discovery requires a signed session grant.");
    const names = new Set<string>();
    await readMcpServerTools(
        endpoint,
        key,
        (tool) => {
            const name = tool.name;
            if (names.size >= MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE || !name.trim() || name.length > 256 || names.has(name)) {
                throw new Error("Managed MCP tool inventory is incomplete or invalid");
            }
            names.add(name);
        },
        signedGrant
    );
    if (names.size === 0) throw new Error("Managed MCP tool inventory is empty");
    return [...names].sort(compareStrings);
}

export async function discoverMcpServerTools(codexHome: string, role: string, server: string): Promise<McpServerToolDiscoveryResult> {
    const admission = readLocalAdmission(codexHome);
    const endpoint = localSurfaceUrl(codexHome, role, server);
    if (!admission || !endpoint) {
        return { status: "unavailable", reason: "gateway_unavailable", tools: [] };
    }

    const tools: Tool[] = [];
    let didExceedToolLimit = false;
    try {
        await readMcpServerTools(endpoint, admission.key, (tool) => {
            if (tools.length >= MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE) {
                didExceedToolLimit = true;
                throw new Error("MCP tool inventory limit exceeded");
            }
            tools.push(tool);
        });
        return projectMcpToolInventory(tools);
    } catch {
        const partial = projectMcpToolInventory(tools);
        if (tools.length === 0) {
            return {
                status: "unavailable",
                reason: didExceedToolLimit ? "inventory_limit" : "discovery_failed",
                tools: []
            };
        }
        return {
            status: "partial",
            reason: partial.reason ?? (didExceedToolLimit ? "inventory_limit" : "discovery_failed"),
            tools: partial.tools
        };
    }
}
