/**
Live, role-scoped MCP tool metadata read through the installed gateway.

The discovery client speaks the SDK protocol to the same per-server surface
local agents use. It never opens a backend directly, invokes a tool, or treats
the RuleSync grant catalog as a live inventory.
*/
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { compareStrings, MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE, type McpToolInventoryRole } from "@simulatorlife/autodev-core";

import { readLocalAdmission } from "../shared/local-admission.ts";
import { localSurfaceUrl } from "./gateway-admission.ts";
import { SESSION_GRANT_META_KEY } from "./session-grant.ts";
import { closeToolDiscoverySession, listPaginatedMcpTools, McpToolDiscoveryLimitError } from "./tool-discovery.ts";
import { projectMcpToolInventory } from "./tool-inventory-projection.ts";

const DISCOVERY_TIMEOUT_MS = 20_000;

export type McpServerToolDiscoveryResult = Pick<McpToolInventoryRole, "status" | "reason" | "tools">;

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
        await listPaginatedMcpTools(scopedClient, onTool);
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
    } catch (error) {
        const partial = projectMcpToolInventory(tools);
        const isLimited = didExceedToolLimit || error instanceof McpToolDiscoveryLimitError;
        if (tools.length === 0) {
            return {
                status: "unavailable",
                reason: isLimited ? "inventory_limit" : "discovery_failed",
                tools: []
            };
        }
        return {
            status: "partial",
            reason: partial.reason ?? (isLimited ? "inventory_limit" : "discovery_failed"),
            tools: partial.tools
        };
    }
}
