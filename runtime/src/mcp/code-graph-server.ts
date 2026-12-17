/**
The `code-graph` MCP server: AutoDev's structural code intelligence for one
admitted workspace, answered by the shared CodeGraphService.

It owns what LSP and semantic search do not: transitive callers and callees
and transitive file dependencies (blast radius) over a persistent,
incrementally refreshed graph of the whole workspace. Exact definitions,
references, types and diagnostics stay with LSP; finding code by concept stays
with CocoIndex.
*/
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { CodeGraphTool } from "./code-graph-protocol.ts";
import { CodeGraphCallError, type CodeGraphService } from "./code-graph-service.ts";

const depth = z.number().int().min(1).max(10).optional().describe("Hops to follow transitively (default 1, at most 10).");
const limit = z.number().int().min(1).max(500).optional().describe("Most entries to return.");
const symbol = z
    .string()
    .min(1)
    .describe('The symbol: a handle such as "src/service.ts::start" (from find_symbols), a qualified name, or an exact name.');

const TOOL_DEFINITIONS: Record<CodeGraphTool, { readonly description: string; readonly inputSchema: z.ZodObject }> = {
    graph_status: {
        description:
            "Report this workspace's code graph: state (not_built, indexing, ready, refreshing, failed), indexed file count, parser backend coverage, when it was built and how long that took, build progress, pending changed files and the last failure. Starts the first build when none exists. Use it when another code-graph tool reports indexing or failure.",
        inputSchema: z.object({})
    },
    find_symbols: {
        description:
            "Find symbol definitions by name across the workspace graph and return their handles for find_callers, find_callees and file_dependencies. Name lookup, not concept search: use CocoIndex search for an unknown concept and LSP for exact definitions, hover and references.",
        inputSchema: z.object({
            query: z.string().min(1).describe("A symbol name or name fragment."),
            exported_only: z.boolean().optional().describe("Only exported symbols."),
            limit
        })
    },
    find_callers: {
        description:
            "Who calls this symbol, transitively up to `depth` hops, with call sites. Use for call chains and blast radius; for one exact hop with compiler semantics LSP references remain authoritative. Answers carry a freshness field: `stale` means a refresh is in progress and the answer reflects the previous snapshot.",
        inputSchema: z.object({ symbol, depth, limit })
    },
    find_callees: {
        description: "What this symbol calls, transitively up to `depth` hops, with call sites. Answers carry a freshness field like find_callers.",
        inputSchema: z.object({ symbol, depth, limit })
    },
    file_dependencies: {
        description:
            'A file\'s module dependencies: `direction: "imports"` lists what it imports, `"importers"` lists the files that import it (its blast radius), transitively up to `depth` hops.',
        inputSchema: z.object({
            file: z.string().min(1).describe("A workspace-relative file path."),
            direction: z.enum(["imports", "importers"]).optional().describe('Default "imports".'),
            depth,
            limit
        })
    }
};

function textResult(value: unknown, isError = false): CallToolResult {
    return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], ...(isError && { isError: true }) };
}

/**
Start a `code-graph` server for `workspace` on `transport`, offering only
`tools` (the role's grant).
*/
export async function startCodeGraphServer(
    workspace: string,
    service: CodeGraphService,
    transport: Transport,
    tools: readonly CodeGraphTool[] = Object.keys(TOOL_DEFINITIONS) as CodeGraphTool[]
): Promise<McpServer> {
    const server = new McpServer({ name: "code-graph", version: "1.0.0" }, { capabilities: { tools: {} } });
    for (const name of tools) {
        const definition = TOOL_DEFINITIONS[name];
        server.registerTool(
            name,
            {
                description: definition.description,
                inputSchema: definition.inputSchema,
                annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
            },
            async (arguments_: Record<string, unknown>, extra) => {
                try {
                    return textResult(await service.call(workspace, name, arguments_, extra.signal));
                } catch (error) {
                    if (error instanceof CodeGraphCallError) return textResult(error.message, true);
                    throw error;
                }
            }
        );
    }
    await server.connect(transport);
    return server;
}
