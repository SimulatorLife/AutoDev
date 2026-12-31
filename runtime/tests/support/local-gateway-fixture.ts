/**
An installed gateway stand-in: the real admission files, and one HTTP listener
that serves the named role surfaces to callers holding the local key.
*/
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { ensureLocalAdmission } from "../../src/mcp/gateway-admission.ts";
import { SESSION_GRANT_META_KEY, verifySessionGrant } from "../../src/mcp/session-grant.ts";
import { mcpGatewayDirectory, readLocalAdmission } from "../../src/shared/local-admission.ts";

export function createWorkspaceCatalogFixture(directory: string, workspaces: readonly Record<string, unknown>[]) {
    const root = realpathSync(directory);
    const repository = path.join(root, "autodev-repo");
    const home = path.join(root, "home");
    const codexHome = path.join(home, ".codex");
    mkdirSync(path.join(repository, "config"), { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(path.join(repository, "config", "workspaces.json"), JSON.stringify({ schema: "autodev-workspaces-v1", workspaces }, null, 2));
    return { root, repository, home, codexHome };
}

export interface GatewayFixtureCall {
    readonly role: string;
    readonly server: string;
    readonly tool: string;
    readonly workspace: string | null;
    readonly arguments: Readonly<Record<string, unknown>>;
}

/**
Install the admission files, listen, and answer each surface's one tool.
A server in `refuses` turns the caller's credentials away.
A surface absent from `tools` answers 404, as an unpublished one does.
*/
export async function startLocalGatewayFixture(
    codexHome: string,
    tools: Readonly<Record<string, string>>,
    answer: (call: GatewayFixtureCall) => CallToolResult,
    { refuses = [], inputSchema = z.looseObject({}) }: { readonly refuses?: readonly string[]; readonly inputSchema?: z.ZodObject } = {}
): Promise<{ readonly calls: readonly GatewayFixtureCall[]; close(): Promise<void> }> {
    ensureLocalAdmission(codexHome);
    const admission = readLocalAdmission(codexHome);
    if (!admission) throw new Error("The gateway fixture has no admission.");
    const calls: GatewayFixtureCall[] = [];
    const listener = createServer(async (request, response) => {
        const [, role = "", server = ""] = /^\/local\/([^/]+)\/([^/]+)\/mcp$/u.exec(request.url ?? "") ?? [];
        const tool = tools[server];
        if (!tool || refuses.includes(server) || request.headers.authorization !== `Bearer ${admission.key}`) {
            response.writeHead(tool ? 401 : 404).end();
            return;
        }
        const mcp = new McpServer({ name: server, version: "1.0.0" }, { capabilities: { tools: {} } });
        mcp.registerTool(tool, { description: "Fixture tool", inputSchema }, (arguments_, extra) => {
            const claims = verifySessionGrant(admission.secret, String(extra._meta?.[SESSION_GRANT_META_KEY]));
            const call = { role: claims?.role ?? role, server, tool, workspace: claims?.workspace ?? null, arguments: arguments_ };
            calls.push(call);
            return answer(call);
        });
        const transport = new StreamableHTTPServerTransport({});
        await mcp.connect(transport);
        await transport.handleRequest(request, response);
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const { port } = listener.address() as AddressInfo;
    writeFileSync(path.join(mcpGatewayDirectory(codexHome), "gateway.json"), JSON.stringify({ mcpPort: port }), { mode: 0o600 });
    return {
        calls,
        close: async () => {
            listener.closeAllConnections();
            await new Promise<void>((resolve) => listener.close(() => resolve()));
        }
    };
}
