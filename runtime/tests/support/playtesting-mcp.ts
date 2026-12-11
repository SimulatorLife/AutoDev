/**
In-process MCP server harness for Playtesting operation tests.

Production stdio serving uses Incur's public CLI serve method. The test SDK
constructor needs the MCP module namespace so Incur can convert output schemas;
resolve that dependency relative to Incur and build the server from the same
canonical command definitions.
*/
import { createRequire } from "node:module";

import { Cli, Mcp } from "incur";

import { createPlaytestingOperationsCli, type PlaytestMcpOptions } from "../../src/playtesting/mcp.ts";
import { RUNTIME_VERSION, type PlaytestRunControl } from "../../src/playtesting/run-control.ts";

const requireFromIncur = createRequire(import.meta.resolve("incur"));
const mcpServerModule: Parameters<typeof Mcp.createServer>[0] = requireFromIncur("@modelcontextprotocol/server");

export type PlaytestMcpServer = ReturnType<typeof Mcp.createServer> & {
    readonly playtestRunControl: PlaytestRunControl | null;
};

export function createPlaytestMcpServer(options: PlaytestMcpOptions): PlaytestMcpServer {
    const cli = createPlaytestingOperationsCli(options);
    const commands = Cli.toCommands.get(cli);
    if (!commands) {
        throw new Error("The Playtesting Incur command registry was not initialized.");
    }

    const server = Mcp.createServer(mcpServerModule, "playtest", RUNTIME_VERSION, commands, {
        tools: { discovery: "direct" }
    });
    return Object.assign(server, { playtestRunControl: options.playtestRunControl });
}
