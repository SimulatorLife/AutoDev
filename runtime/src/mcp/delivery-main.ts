/**
The `delivery` MCP server's stdio entry point. It serves the launcher's working
directory, which is the admitted workspace.
*/
import { realpathSync } from "node:fs";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigRepository } from "@simulatorlife/autodev-data";

import { isEntryPoint } from "../shared/entry-point.ts";
import { errorMessage } from "../shared/error-message.ts";
import { resolveRuntimeSourceRoot } from "../shared/runtime-source-root.ts";
import { createDeliveryServer } from "./delivery-server.ts";

if (isEntryPoint(import.meta.url)) {
    try {
        const server = createDeliveryServer({
            workspace: realpathSync(process.cwd()),
            configRepository: new ConfigRepository(resolveRuntimeSourceRoot(import.meta.dirname), { environment: process.env }),
            environment: process.env
        });
        await server.connect(new StdioServerTransport());
    } catch (error) {
        process.stderr.write(`delivery mcp: ${errorMessage(error)}\n`);
        process.exitCode = 2;
    }
}
