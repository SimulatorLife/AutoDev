import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempDisposableSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { SESSION_GRANT_META_KEY, verifySessionGrant } from "../src/mcp/session-grant.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";

type Scenario = "notified-switch" | "notified-switch-back" | "unnotified-switch" | "same-path-replacement" | "same-root-reaffirmed";

for (const scenario of [
    "notified-switch",
    "notified-switch-back",
    "unnotified-switch",
    "same-path-replacement",
    "same-root-reaffirmed"
] as const satisfies readonly Scenario[]) {
    test(`gateway expiry retry retains the exact originally admitted scope: ${scenario}`, { timeout: 15_000 }, async () => {
        using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-gateway-renewal-scope-"));
        const home = realpathSync(root.path);
        const codexHome = path.join(home, ".codex");
        const first = path.join(home, "first-project");
        const second = path.join(home, "second-project");
        mkdirSync(first);
        mkdirSync(second);
        ensureLocalAdmission(codexHome);
        const secret = readLocalAdmission(codexHome)!.secret;
        let selection = first;
        const heldResponse = Promise.withResolvers<ServerResponse>();
        const attempts: string[] = [];
        const executed: string[] = [];
        let initializationCount = 0;
        const server = createServer((request, response) => {
            if (request.method !== "POST") {
                response.writeHead(request.method === "DELETE" ? 204 : 405).end();
                return;
            }
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => {
                chunks.push(chunk);
            });
            request.on("end", () => {
                const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                const reply = (result: unknown, session = String(request.headers["mcp-session-id"])) =>
                    response
                        .writeHead(200, { "content-type": "application/json", "mcp-session-id": session })
                        .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
                if (message.method === "initialize") {
                    initializationCount += 1;
                    reply(
                        {
                            protocolVersion: message.params.protocolVersion,
                            capabilities: { tools: {} },
                            serverInfo: { name: "fixture", version: "1" }
                        },
                        `session-${initializationCount}`
                    );
                    return;
                }
                if (message.id === undefined) {
                    response.writeHead(202).end();
                    return;
                }
                const claims = verifySessionGrant(secret, message.params?._meta?.[SESSION_GRANT_META_KEY]);
                if (message.method === "tools/call" && message.params.name === "expire_scope") {
                    attempts.push(claims?.workspace ?? "unbound");
                    if (attempts.length === 1) {
                        heldResponse.resolve(response);
                        return;
                    }
                    executed.push(claims?.workspace ?? "unbound");
                }
                reply({ content: [{ type: "text", text: claims?.workspace ?? "unbound" }] });
            });
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        writeFileSync(path.join(codexHome, "mcp-gateway", "gateway.json"), JSON.stringify({ mcpPort: address.port }), { mode: 0o600 });
        const client = new Client(
            { name: "fixture", version: "1" },
            { capabilities: { roots: { listChanged: scenario === "notified-switch" || scenario === "notified-switch-back" } } }
        );
        client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [{ uri: pathToFileURL(selection).href }] }));
        try {
            await client.connect(
                new StdioClientTransport({
                    command: process.execPath,
                    args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "commands"],
                    cwd: first,
                    env: { HOME: home, CODEX_HOME: codexHome, AUTODEV_HOME: path.join(home, ".autodev") },
                    stderr: "pipe"
                }),
                { timeout: 10_000 }
            );
            const call = client.callTool({ name: "expire_scope", arguments: {} });
            // Capture both branches so a fast scoped refusal cannot become an
            // unhandled rejection before the fixture releases the response.
            const outcome = (async () => {
                try {
                    return { result: await call };
                } catch (error) {
                    return { error };
                }
            })();
            const refusal = await heldResponse.promise;
            assert.deepEqual(attempts, [first]);
            if (["notified-switch", "notified-switch-back", "unnotified-switch"].includes(scenario)) {
                selection = second;
                if (scenario !== "unnotified-switch") await client.sendRootsListChanged();
                const subsequent = await client.callTool({ name: "ping_workspace", arguments: {} });
                assert.match(JSON.stringify(subsequent), /second-project/u);
                if (scenario === "notified-switch-back") {
                    selection = first;
                    await client.sendRootsListChanged();
                    const back = await client.callTool({ name: "ping_workspace", arguments: {} });
                    assert.match(JSON.stringify(back), /first-project/u);
                }
            } else if (scenario === "same-path-replacement") {
                renameSync(first, path.join(home, "old-first-project"));
                mkdirSync(first);
            }
            refusal.writeHead(404).end("fixture session expired");
            const settled = await outcome;
            if (scenario === "same-root-reaffirmed") {
                assert.ok("result" in settled);
                assert.match(JSON.stringify(settled.result), /first-project/u);
                assert.deepEqual(attempts, [first, first]);
                assert.deepEqual(executed, [first]);
                assert.equal(initializationCount, 2);
            } else {
                assert.ok("error" in settled, "a refused request cannot execute in a changed scope");
                assert.match(String(settled.error), /workspace changed|Roots changed|scope changed/u);
                assert.deepEqual(attempts, [first]);
                assert.deepEqual(executed, []);
            }
        } finally {
            try {
                await client.close();
            } catch {
                // Fixture cleanup.
            }
            const closed = new Promise<void>((resolve) => server.close(() => resolve()));
            server.closeAllConnections();
            await closed;
        }
    });
}
