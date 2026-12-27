import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

/**
Read the complete MCP inventory, rejecting cyclic pagination rather than
silently treating a partial listing as the backend's authorized surface.
*/
export async function listPaginatedMcpTools(client: Pick<Client, "listTools">, onTool: (tool: Tool) => void, maximumPages = Infinity): Promise<void> {
    await listMcpToolPage(client, undefined, new Set<string>(), onTool, maximumPages);
}

/**
Each page is requested with the cursor the previous page returned, so the
pages are fetched one after another rather than concurrently.
*/
async function listMcpToolPage(
    client: Pick<Client, "listTools">,
    cursor: string | undefined,
    seenCursors: Set<string>,
    onTool: (tool: Tool) => void,
    remainingPages: number
): Promise<void> {
    if (remainingPages <= 0) throw new Error("MCP tool discovery page limit exceeded");
    const page = await client.listTools(cursor ? { cursor } : {}, {
        timeout: 20_000
    });
    for (const tool of page.tools) onTool(tool);
    const nextCursor = page.nextCursor;
    if (!nextCursor) return;
    if (seenCursors.has(nextCursor)) throw new Error("Repeated MCP tool discovery cursor");
    seenCursors.add(nextCursor);
    await listMcpToolPage(client, nextCursor, seenCursors, onTool, remainingPages - 1);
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
