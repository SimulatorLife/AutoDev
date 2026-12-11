import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { describeMcpBackendStartupFailure } from "../src/mcp/backend-startup-diagnostics.ts";
import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { preflightFailureKind } from "../src/mcp/chatgpt-supergateway-probe.ts";

test("the pooled MCP surface lists each approved tool name once", async () => {
    const temporary = mkdtempSync(path.join(tmpdir(), "autodev-pool-tool-inventory-"));
    const script = path.join(temporary, "backend.mjs");
    writeFileSync(
        script,
        String.raw`import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const reply = (result) => send({ id: request.id, result });
  if (request.method === "initialize") {
    reply({
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "duplicate-tool-fixture", version: "1" }
    });
  } else if (request.method === "tools/list") {
    reply({
      tools: [
        { name: "echo", inputSchema: { type: "object" } },
        { name: "echo", inputSchema: { type: "object" } }
      ]
    });
  }
});
`,
        "utf8"
    );

    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    const client = new Client({ name: "duplicate-tool-fixture", version: "1.0.0" });
    let transport: StreamableHTTPClientTransport | undefined;
    try {
        pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    fixture: {
                        kind: "stdio",
                        server: "fixture",
                        command: process.execPath,
                        args: [script],
                        cwd: temporary,
                        tools: ["echo"]
                    }
                }
            },
            { gatewayEnv: {} }
        );
        transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/fixture`), {
            requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
        });
        await client.connect(transport);
        const listed = await client.listTools();
        assert.deepEqual(
            listed.tools.map((tool) => tool.name),
            ["echo"]
        );
    } finally {
        await Promise.allSettled([client.close(), transport?.close(), pool?.close()]);
        rmSync(temporary, { recursive: true, force: true });
    }
});

test("permission diagnostics identify the denied operation without leaking paths", () => {
    for (const operation of ["chmod", "mkdir", "open"]) {
        assert.equal(
            describeMcpBackendStartupFailure(`EPERM: operation not permitted, ${operation} '/private/secret-value'`),
            `backend-startup=permission-denied; permission-operation=${operation}`
        );
    }
    assert.equal(
        describeMcpBackendStartupFailure("EACCES: permission denied, secret-operation '/private/secret-value'"),
        "backend-startup=permission-denied"
    );
    assert.equal(describeMcpBackendStartupFailure("sandbox_apply: Operation not permitted"), "backend-startup=sandbox-denied");
});

test("backend startup failure reports a fixed classification without exposing child stderr", async () => {
    const temporary = mkdtempSync(path.join(tmpdir(), "autodev-pool-startup-diagnostics-"));
    const script = path.join(temporary, "backend.mjs");
    writeFileSync(script, String.raw`process.stderr.write("Error [ERR_MODULE_NOT_FOUND]: private-token-value\n"); process.exitCode = 1;`);
    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    const client = new Client({ name: "startup-diagnostics-fixture", version: "1.0.0" });
    let transport: StreamableHTTPClientTransport | undefined;
    try {
        pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    fixture: {
                        kind: "stdio",
                        server: "fixture",
                        command: process.execPath,
                        args: [script],
                        cwd: temporary,
                        tools: ["echo"]
                    }
                }
            },
            { gatewayEnv: {} }
        );
        transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/fixture`), {
            requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
        });
        await assert.rejects(client.connect(transport), (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /backend-startup=module-not-found/u);
            assert.doesNotMatch(error.message, /private-token-value/u);
            assert.match(preflightFailureKind(error), /backend-startup=module-not-found/u);
            assert.doesNotMatch(preflightFailureKind(error), /private-token-value/u);
            return true;
        });
    } finally {
        await Promise.allSettled([client.close(), transport?.close(), pool?.close()]);
        rmSync(temporary, { recursive: true, force: true });
    }
});
