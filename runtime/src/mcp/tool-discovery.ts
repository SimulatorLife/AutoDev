import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

/**
Read the complete MCP inventory, rejecting cyclic pagination rather than
silently treating a partial listing as the backend's authorized surface.
*/
export async function listPaginatedMcpTools(client: Pick<Client, "listTools">, onTool: (tool: Tool) => void): Promise<void> {
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    do {
        const page = await client.listTools(cursor ? { cursor } : {}, {
            timeout: 20_000
        });
        for (const tool of page.tools) onTool(tool);
        cursor = page.nextCursor;
        if (cursor && seenCursors.has(cursor)) throw new Error("Repeated MCP tool discovery cursor");
        if (cursor) seenCursors.add(cursor);
    } while (cursor);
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
        await transport.terminateSession().catch(() => {});
    } finally {
        clearTimeout(deadline);
        await Promise.allSettled([client.close(), transport.close()]);
    }
}
