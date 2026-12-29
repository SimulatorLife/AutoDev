import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { compareStrings, MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE } from "@simulatorlife/autodev-core";

import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { issueSessionGrant, SESSION_GRANT_META_KEY, verifySessionGrant } from "../src/mcp/session-grant.ts";
import { discoverManagedMcpToolNames, discoverMcpServerTools } from "../src/mcp/tool-inventory.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";
import { temporaryDirectory } from "./support/temporary-directory.ts";

test("managed inventory reads only exact current signed role tools and refuses partial or forged discovery", async (t) => {
    const root = temporaryDirectory(t, "ad-managed-tool-inventory-");
    const codexHome = path.join(root, ".codex");
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    ensureLocalAdmission(codexHome);
    const admission = readLocalAdmission(codexHome);
    assert.ok(admission);
    const claims = { workspace, role: "docs-researcher", session: "docs-inventory-fixture", runtimeSession: true as const };
    const grant = issueSessionGrant(admission.secret, claims);
    const names = ["resolve-library-id", "query-docs"];
    let mode:
        "complete" | "cycle" | "duplicate" | "empty" | "missing" | "limit" | "public_duplicate" | "public_only_duplicate" | "public_duplicate_cycle" =
        "complete";
    let calls = 0;
    let listings = 0;
    let publicListings = 0;
    const fixture = createServer(async (request, response) => {
        if (
            mode === "missing" ||
            request.url !== "/local/docs-researcher/context7/mcp" ||
            request.headers.authorization !== "Bearer " + admission.key
        ) {
            response.writeHead(404).end();
            return;
        }
        const server = new Server({ name: "fixture-role-inventory", version: "1" }, { capabilities: { tools: {} } });
        const tool = (name: string) => ({ name, inputSchema: { type: "object" as const } });
        server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
            if (["public_duplicate", "public_only_duplicate", "public_duplicate_cycle"].includes(mode)) {
                assert.equal(params?._meta?.[SESSION_GRANT_META_KEY], undefined);
                publicListings += 1;
                const original = { ...tool(names[0]!), annotations: { readOnlyHint: true } };
                if (!params?.cursor)
                    return { tools: [original, ...(mode === "public_duplicate" ? [tool(names[1]!)] : [])], nextCursor: "duplicate-next" };
                return {
                    tools: [{ ...original, inputSchema: { type: "object", required: ["different"] }, annotations: { destructiveHint: true } }],
                    ...(mode === "public_duplicate_cycle" && { nextCursor: "duplicate-next" })
                };
            }
            if (mode === "limit") {
                assert.equal(params?._meta?.[SESSION_GRANT_META_KEY], undefined);
                publicListings += 1;
                return {
                    tools: publicListings === 1 ? [tool(names[0]!)] : [],
                    ...(publicListings <= MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE && { nextCursor: "page-" + String(publicListings) })
                };
            }
            const verified = verifySessionGrant(admission.secret, params?._meta?.[SESSION_GRANT_META_KEY]);
            assert.partialDeepStrictEqual(verified, claims);
            listings += 1;
            if (mode === "empty") return { tools: [] };
            if (!params?.cursor) return { tools: [tool(names[0]!)], nextCursor: "next" };
            if (mode === "cycle") return { tools: [tool(names[1]!)], nextCursor: "next" };
            return { tools: [tool(mode === "duplicate" ? names[0]! : names[1]!)] };
        });
        server.setRequestHandler(CallToolRequestSchema, async () => {
            calls += 1;
            return { content: [] };
        });
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        response.on("close", () => void server.close());
        try {
            await server.connect(transport);
            await transport.handleRequest(request, response);
        } catch {
            response.destroy();
        }
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    await using _fixtureLifetime = fixture;
    const address = fixture.address();
    assert.ok(address && typeof address !== "string");
    const endpoint = new URL("http://127.0.0.1:" + address.port + "/local/docs-researcher/context7/mcp");
    assert.deepEqual(await discoverManagedMcpToolNames(endpoint, admission.key, grant), [...names].sort(compareStrings));
    assert.equal(listings, 2);
    await assert.rejects(discoverManagedMcpToolNames(endpoint, admission.key, ""), /signed session grant/u);
    assert.equal(listings, 2);
    for (const refusal of ["cycle", "duplicate", "empty", "missing"] as const) {
        mode = refusal;
        await assert.rejects(discoverManagedMcpToolNames(endpoint, admission.key, grant));
    }
    mode = "complete";
    const beforeForged = listings;
    // The CLI helper must refuse an invalid handoff before opening any role endpoint.
    writeFileSync(path.join(codexHome, "mcp-gateway", "gateway.json"), JSON.stringify({ mcpPort: address.port }), { mode: 0o600 });
    const child = spawn(process.execPath, [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "context7", "--list-managed-tools"], {
        cwd: workspace,
        env: {
            HOME: root,
            CODEX_HOME: codexHome,
            AUTODEV_MCP_GRANT: "invalid-fixture-grant",
            ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot })
        },
        stdio: ["ignore", "pipe", "ignore"]
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
    });
    const [exit] = await once(child, "exit");
    assert.equal(exit, 2);
    assert.equal(output, "");
    assert.equal(listings, beforeForged);

    mode = "public_duplicate";
    const duplicate = await discoverMcpServerTools(codexHome, "docs-researcher", "context7");
    assert.equal(publicListings, 2);
    assert.equal(duplicate.status, "partial");
    assert.equal(duplicate.reason, "discovery_failed");
    assert.deepEqual(
        duplicate.tools.map((tool) => tool.name),
        [names[1]]
    );
    mode = "public_only_duplicate";
    const ambiguous = await discoverMcpServerTools(codexHome, "docs-researcher", "context7");
    assert.equal(publicListings, 4);
    assert.deepEqual(ambiguous, { status: "unavailable", reason: "discovery_failed", tools: [] });
    mode = "public_duplicate_cycle";
    assert.deepEqual(await discoverMcpServerTools(codexHome, "docs-researcher", "context7"), ambiguous);
    assert.equal(publicListings, 6);
    publicListings = 0;
    mode = "limit";
    const partial = await discoverMcpServerTools(codexHome, "docs-researcher", "context7");
    assert.equal(publicListings, MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE);
    assert.equal(partial.status, "partial");
    assert.equal(partial.reason, "inventory_limit");
    assert.deepEqual(
        partial.tools.map((tool) => tool.name),
        [names[0]]
    );
    assert.equal(calls, 0);
});
