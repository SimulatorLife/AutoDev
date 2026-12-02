import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

/**
Read the complete MCP inventory, rejecting cyclic pagination rather than
silently treating a partial listing as the backend's authorized surface.
*/
export async function listPaginatedMcpTools(
  client: Pick<Client, "listTools">,
  onTool: (tool: Tool) => void
): Promise<void> {
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const page = await client.listTools(cursor ? { cursor } : {}, {
      timeout: 20_000
    });
    for (const tool of page.tools) onTool(tool);
    cursor = page.nextCursor;
    if (cursor && seenCursors.has(cursor))
      throw new Error("Repeated MCP tool discovery cursor");
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
}

export interface LiveToolListing {
  readonly status: "ok" | "initialize-failed" | "listing-failed";
  readonly tools: readonly string[];
}

/**
Query a live external role surface without invoking any tools.
*/
export async function probeLiveToolListing(
  endpoint: URL,
  key: string
): Promise<LiveToolListing> {
  const client = new Client({
    name: "autodev-tool-listing-check",
    version: "1.0.0"
  });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${key}` } }
  });
  const tools: string[] = [];
  try {
    try {
      await client.connect(transport, { timeout: 20_000 });
    } catch {
      return { status: "initialize-failed", tools };
    }
    try {
      await listPaginatedMcpTools(client, (tool) => tools.push(tool.name));
      return { status: "ok", tools };
    } catch {
      return { status: "listing-failed", tools };
    }
  } finally {
    await closeToolDiscoverySession(client, transport);
  }
}

/**
Bound session termination and always dispose of both transports.
*/
export async function closeToolDiscoverySession(
  client: Client,
  transport: StreamableHTTPClientTransport
): Promise<void> {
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
