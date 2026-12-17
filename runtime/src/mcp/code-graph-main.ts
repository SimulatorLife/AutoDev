/**
The `code-graph` MCP server's stdio entry point, for clients that launch AutoDev
servers directly rather than through the shared gateway. It serves the
launcher's working directory -- the admitted workspace -- with a service of
its own; the gateway instead serves every role from one shared service.
*/
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { isEntryPoint } from "../shared/entry-point.ts";
import { errorMessage } from "../shared/error-message.ts";
import { startCodeGraphServer } from "./code-graph-server.ts";
import { CodeGraphService } from "./code-graph-service.ts";

async function runCodeGraphMain(): Promise<void> {
    const service = new CodeGraphService();
    try {
        const server = await startCodeGraphServer(process.cwd(), service, new StdioServerTransport());
        // The SDK's stdio transport does not close on stdin EOF by itself, and
        // the engine worker keeps the process alive: stop both when the client
        // goes away, which also releases the workspace cache lease.
        let isShuttingDown = false;
        const shutdown = (): void => {
            // Closing the server fires its onclose again.
            if (isShuttingDown) return;
            isShuttingDown = true;
            process.stdin.off("end", shutdown);
            process.off("SIGINT", shutdown);
            process.off("SIGTERM", shutdown);
            void Promise.allSettled([server.close(), service.close()]);
        };
        // eslint-disable-next-line unicorn/prefer-add-event-listener -- MCP SDK Server exposes an onclose callback property, not EventTarget.
        server.server.onclose = shutdown;
        process.stdin.once("end", shutdown);
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
        if (process.stdin.readableEnded) shutdown();
    } catch (error) {
        process.stderr.write(`code-graph mcp: ${errorMessage(error)}\n`);
        process.exitCode = 2;
        await service.close();
    }
}

if (isEntryPoint(import.meta.url)) {
    void runCodeGraphMain();
}
