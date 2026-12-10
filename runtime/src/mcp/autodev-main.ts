import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { isEntryPoint } from "../shared/entry-point.ts";
import { errorMessage } from "../shared/error-message.ts";
import { createAutoDevelopmentMcpServer } from "./autodev-server.ts";

async function runAutoDevelopmentMain(): Promise<void> {
    const server = createAutoDevelopmentMcpServer();
    try {
        await server.connect(new StdioServerTransport());
    } catch (error) {
        process.stderr.write("autodev mcp: " + errorMessage(error) + "\n");
        process.exitCode = 2;
        return;
    }
    let isClosing = false;
    const shutdown = async (): Promise<void> => {
        if (isClosing) return;
        isClosing = true;
        try {
            await server.close();
        } catch (error) {
            process.stderr.write("autodev mcp: shutdown failed: " + errorMessage(error) + "\n");
            process.exitCode = 2;
        }
    };
    process.stdin.once("end", shutdown);
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
}

if (isEntryPoint(import.meta.url)) {
    void runAutoDevelopmentMain();
}
