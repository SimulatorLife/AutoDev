import { MCP_SERVER_AUTODEV, MCP_SERVER_CODE_GRAPH, MCP_SERVER_COMMANDS, MCP_SERVER_DELIVERY, MCP_SERVER_PLAYTEST } from "../shared/tool-names.ts";

/**
Runtime-owned MCP programs launched as separate Node processes. These paths
are relative to the Runtime source directory and are installer closure roots.
*/
export const RUNTIME_MCP_ENTRYPOINTS: ReadonlyMap<string, string> = new Map([
    [MCP_SERVER_AUTODEV, "mcp/autodev-main.ts"],
    [MCP_SERVER_CODE_GRAPH, "mcp/code-graph-main.ts"],
    [MCP_SERVER_COMMANDS, "mcp/commands-main.ts"],
    [MCP_SERVER_DELIVERY, "mcp/delivery-main.ts"],
    [MCP_SERVER_PLAYTEST, "playtesting/mcp-main.ts"]
]);
