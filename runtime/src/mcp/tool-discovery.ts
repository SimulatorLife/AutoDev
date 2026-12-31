import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE } from "@simulatorlife/autodev-core";

import { SESSION_GRANT_META_KEY } from "./session-grant.ts";

const TOOL_DISCOVERY_TIMEOUT_MS = 20_000;

export class McpToolDiscoveryLimitError extends Error {}

interface ToolDiscoveryBudget {
    readonly maximumPages?: number;
    readonly timeoutMs?: number;
}

/**
Read the complete MCP inventory, rejecting cyclic or over-cap pagination.
All serial pages consume one monotonic deadline rather than getting a fresh
request timeout on each page; a partial listing is never a complete surface.
*/
export async function listPaginatedMcpTools(
    client: Pick<Client, "listTools">,
    onTool: (tool: Tool) => void,
    { maximumPages = MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE, timeoutMs = TOOL_DISCOVERY_TIMEOUT_MS }: ToolDiscoveryBudget = {}
): Promise<void> {
    if (!Number.isSafeInteger(maximumPages) || maximumPages < 1 || maximumPages > MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE) {
        throw new RangeError("MCP tool discovery page budget is out of bounds");
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > TOOL_DISCOVERY_TIMEOUT_MS) {
        throw new RangeError("MCP tool discovery timeout budget is out of bounds");
    }

    await listMcpToolPage(client, onTool, undefined, maximumPages, {
        deadline: performance.now() + timeoutMs,
        signal: AbortSignal.timeout(timeoutMs),
        seenCursors: new Set<string>()
    });
}

interface ToolDiscoveryWindow {
    readonly deadline: number;
    readonly signal: AbortSignal;
    readonly seenCursors: Set<string>;
}

function remainingDiscoveryTime({ deadline, signal }: ToolDiscoveryWindow): number {
    signal.throwIfAborted();
    const remainingMs = Math.ceil(deadline - performance.now());
    if (remainingMs <= 0) throw new Error("MCP tool discovery deadline exceeded");
    return remainingMs;
}

/**
A page is admitted only while the same discovery window remains open, and
subsequent pages use the cursor the preceding page returned.
*/
async function listMcpToolPage(
    client: Pick<Client, "listTools">,
    onTool: (tool: Tool) => void,
    cursor: string | undefined,
    remainingPages: number,
    window: ToolDiscoveryWindow
): Promise<void> {
    if (remainingPages <= 0) throw new McpToolDiscoveryLimitError("MCP tool discovery page limit exceeded");
    const page = await client.listTools(cursor ? { cursor } : {}, { signal: window.signal, timeout: remainingDiscoveryTime(window) });
    remainingDiscoveryTime(window);
    for (const tool of page.tools) onTool(tool);
    remainingDiscoveryTime(window);
    if (!page.nextCursor) return;
    if (window.seenCursors.has(page.nextCursor)) throw new Error("Repeated MCP tool discovery cursor");
    window.seenCursors.add(page.nextCursor);
    await listMcpToolPage(client, onTool, page.nextCursor, remainingPages - 1, window);
}

/**
List tools as the caller a signed grant names, as its tool calls do.
*/
export function grantedToolLister(client: Pick<Client, "listTools">, signedGrant: string): Pick<Client, "listTools"> {
    return { listTools: (parameters, options) => client.listTools({ ...parameters, _meta: { [SESSION_GRANT_META_KEY]: signedGrant } }, options) };
}

/**
Bound session termination and always dispose of both transports.
*/
export async function closeToolDiscoverySession(client: Client, transport: StreamableHTTPClientTransport): Promise<void> {
    const deadline = setTimeout(() => {
        void transport.close().catch(() => {});
    }, 1000);
    deadline.unref();
    try {
        await transport.terminateSession();
    } catch {
        // The session is already gone; termination is best-effort.
    } finally {
        clearTimeout(deadline);
        await Promise.allSettled([client.close(), transport.close()]);
    }
}
