import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { GatewayCallObservations } from "../src/mcp/gateway-observations.ts";
import { createRemoteMcpTransport, remoteTransportErrorMessage } from "../src/mcp/remote-transport.ts";
import { issueSessionGrant, newGrantSession, SESSION_GRANT_META_KEY } from "../src/mcp/session-grant.ts";

const SECRET = "synthetic-private-credential-fixture";
const ADMISSION_SECRET = "synthetic-gateway-admission-secret";
const RPC_ERROR = -32_042;

test("remote transport diagnostics never expose raw URLs or exception contents", () => {
    for (const url of [
        `invalid endpoint ${SECRET}`,
        `https://user:${SECRET}@example.invalid/mcp`,
        `file:///tmp/${SECRET}`,
        `https://example.invalid/mcp#${SECRET}`
    ]) {
        assert.throws(
            () => createRemoteMcpTransport({ url }, "fixture", {}),
            (error: unknown) => error instanceof Error && error.message === "Invalid remote MCP endpoint." && error.cause === undefined
        );
    }
    assert.equal(remoteTransportErrorMessage(new StreamableHTTPError(503, SECRET)), "Remote MCP request failed (HTTP 503).");
    for (const error of [new StreamableHTTPError(200, SECRET), new Error(SECRET), { code: 401, message: SECRET }, SECRET]) {
        assert.equal(remoteTransportErrorMessage(error), "Remote MCP request failed.");
    }
});

async function remoteFixture() {
    const server = createServer((request, response) => {
        if (request.headers.authorization !== `Bearer ${SECRET}`) {
            response.writeHead(401).end("fixture credential missing");
            return;
        }
        if (request.method === "GET") {
            response.writeHead(405).end();
            return;
        }
        if (request.method === "DELETE") {
            response.writeHead(200).end();
            return;
        }
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
        });
        request.on("end", () => {
            const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (message.id === undefined) {
                response.writeHead(202).end();
                return;
            }
            const reply = (fields: Record<string, unknown>) => {
                response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...fields }));
            };
            if (message.method === "initialize") {
                reply({
                    result: {
                        protocolVersion: message.params.protocolVersion,
                        capabilities: { tools: {} },
                        serverInfo: { name: "remote-fixture", version: "1" }
                    }
                });
            } else if (message.method === "tools/list") {
                reply({
                    result: {
                        tools: [{ name: "fixture", inputSchema: { type: "object" } }]
                    }
                });
            } else if (message.method === "tools/call") {
                switch (message.params.arguments?.mode) {
                    case "http": {
                        response.writeHead(503).end(`upstream diagnostic echoed ${SECRET}`);
                        break;
                    }
                    case "rpc": {
                        reply({
                            error: {
                                code: RPC_ERROR,
                                message: `upstream diagnostic echoed ${SECRET}`,
                                data: { private: SECRET }
                            }
                        });
                        break;
                    }
                    case "tool-error": {
                        reply({
                            result: {
                                isError: true,
                                content: [{ type: "text", text: "legitimate tool-level diagnostic" }]
                            }
                        });
                        break;
                    }
                    default: {
                        reply({
                            result: {
                                content: [{ type: "text", text: "ordinary tool result" }]
                            }
                        });
                    }
                }
            } else {
                reply({ result: {} });
            }
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return {
        url: `http://127.0.0.1:${address.port}/mcp`,
        close: async () => {
            const closed = new Promise<void>((resolve) => server.close(() => resolve()));
            server.closeAllConnections();
            await closed;
        }
    };
}

async function assertRemoteBehavior(client: Client, grant: string): Promise<void> {
    assert.deepEqual(
        (await client.listTools()).tools.map((tool) => tool.name),
        ["fixture"]
    );
    const call = (mode: string) => client.callTool({ name: "fixture", arguments: { mode }, _meta: { [SESSION_GRANT_META_KEY]: grant } });
    await assert.rejects(
        call("http"),
        (error: unknown) =>
            error instanceof McpError &&
            error.message.includes("Remote MCP request failed (HTTP 503).") &&
            !JSON.stringify(error).includes(SECRET) &&
            !String(error).includes(SECRET)
    );
    await assert.rejects(
        call("rpc"),
        (error: unknown) =>
            error instanceof McpError &&
            error.code === RPC_ERROR &&
            error.message.includes("Remote MCP server returned a JSON-RPC error.") &&
            error.data === undefined &&
            !JSON.stringify(error).includes(SECRET)
    );
    const toolError = await call("tool-error");
    assert.equal(toolError.isError, true);
    assert.match(JSON.stringify(toolError), /legitimate tool-level diagnostic/u);
    assert.match(JSON.stringify(await call("success")), /ordinary tool result/u);
}

test("the warm MCP pool redacts upstream HTTP and JSON-RPC diagnostics", { timeout: 30_000 }, async () => {
    const fixture = await remoteFixture();
    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    const client = new Client({ name: "remote-error-pool-test", version: "1" });
    try {
        pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "local.orchestrator.fixture": {
                        kind: "remote",
                        role: "orchestrator",
                        server: "fixture",
                        url: fixture.url,
                        bearer_token_env_var: "FIXTURE_TOKEN",
                        tools: ["fixture"]
                    }
                }
            },
            {
                gatewayEnv: {},
                secretEnv: { FIXTURE_TOKEN: SECRET },
                admission: {
                    secret: ADMISSION_SECRET,
                    catalogueWorkspace: process.cwd(),
                    workspaceKey: () => null,
                    provision: () => {
                        throw new Error("a remote backend provisions no workspace");
                    }
                }
            }
        );
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/local.orchestrator.fixture`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            })
        );
        const grant = issueSessionGrant(ADMISSION_SECRET, {
            workspace: process.cwd(),
            role: "orchestrator",
            session: newGrantSession()
        });
        await assertRemoteBehavior(client, grant);
    } finally {
        try {
            await client.close();
        } catch {
            // The connection never opened, so there is nothing to close.
        }
        await pool?.close();
        await fixture.close();
    }
});

test("a remote backend refuses a call that does not carry its role's grant", { timeout: 30_000 }, async () => {
    const fixture = await remoteFixture();
    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    const client = new Client({ name: "remote-authorization-test", version: "1" });
    try {
        pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "local.orchestrator.fixture": {
                        kind: "remote",
                        role: "orchestrator",
                        server: "fixture",
                        url: fixture.url,
                        bearer_token_env_var: "FIXTURE_TOKEN",
                        tools: ["fixture"]
                    }
                }
            },
            {
                gatewayEnv: {},
                secretEnv: { FIXTURE_TOKEN: SECRET },
                admission: {
                    secret: ADMISSION_SECRET,
                    catalogueWorkspace: process.cwd(),
                    workspaceKey: () => null,
                    provision: () => {
                        throw new Error("a remote backend provisions no workspace");
                    }
                }
            }
        );
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/local.orchestrator.fixture`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            })
        );
        const call = (grant: string | undefined) =>
            client.callTool({
                name: "fixture",
                arguments: { mode: "success" },
                ...(grant !== undefined && { _meta: { [SESSION_GRANT_META_KEY]: grant } })
            });
        // The caller's authority is its own grant, so a call without one never
        // reaches the backend.
        await assert.rejects(
            call(undefined),
            (error: unknown) =>
                error instanceof McpError && error.message.includes("needs a valid AutoDev session grant") && !error.message.includes(SECRET)
        );
        // A grant for another role is a different authority than the one the
        // backend is published for.
        const otherRole = issueSessionGrant(ADMISSION_SECRET, {
            workspace: process.cwd(),
            role: "explorer",
            session: newGrantSession()
        });
        await assert.rejects(
            call(otherRole),
            (error: unknown) =>
                error instanceof McpError && error.message.includes("is for the explorer role, not orchestrator") && !error.message.includes(SECRET)
        );
        // The role's own grant is the only one that reaches the backend.
        const grant = issueSessionGrant(ADMISSION_SECRET, {
            workspace: process.cwd(),
            role: "orchestrator",
            session: newGrantSession()
        });
        assert.match(JSON.stringify(await call(grant)), /ordinary tool result/u);
    } finally {
        try {
            await client.close();
        } catch {
            // The connection never opened, so there is nothing to close.
        }
        await pool?.close();
        await fixture.close();
    }
});

test("a published remote backend refuses a call with no conversation binding", { timeout: 30_000 }, async () => {
    const fixture = await remoteFixture();
    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    const client = new Client({ name: "remote-conversation-authorization-test", version: "1" });
    try {
        pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "orchestrator.fixture": {
                        kind: "remote",
                        role: "orchestrator",
                        server: "fixture",
                        url: fixture.url,
                        bearer_token_env_var: "FIXTURE_TOKEN",
                        tools: ["fixture"]
                    }
                }
            },
            {
                gatewayEnv: {},
                secretEnv: { FIXTURE_TOKEN: SECRET },
                admission: {
                    secret: ADMISSION_SECRET,
                    catalogueWorkspace: process.cwd(),
                    workspaceKey: () => null,
                    provision: () => {
                        throw new Error("a remote backend provisions no workspace");
                    },
                    resolveExternal: () => null
                }
            }
        );
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.fixture`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            })
        );
        // A published surface has no session grant: its authority is the
        // conversation's own binding to a workspace.
        await assert.rejects(
            client.callTool({ name: "fixture", arguments: { mode: "success" } }),
            (error: unknown) =>
                error instanceof McpError && error.message.includes("requires a platform conversation identity") && !error.message.includes(SECRET)
        );
        await assert.rejects(
            client.callTool({
                name: "fixture",
                arguments: { mode: "success" },
                _meta: { "openai/session": "conversation-fixture-identity" }
            }),
            (error: unknown) =>
                error instanceof McpError && error.message.includes("is not authorized for a workspace") && !error.message.includes(SECRET)
        );
    } finally {
        try {
            await client.close();
        } catch {
            // The connection never opened, so there is nothing to close.
        }
        await pool?.close();
        await fixture.close();
    }
});

test("the gateway's ledger attributes a remote call to the backend's role", { timeout: 30_000 }, async () => {
    const fixture = await remoteFixture();
    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    const client = new Client({ name: "remote-role-attribution-test", version: "1" });
    const observations = new GatewayCallObservations();
    try {
        pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "local.orchestrator.fixture": {
                        kind: "remote",
                        role: "orchestrator",
                        server: "fixture",
                        url: fixture.url,
                        bearer_token_env_var: "FIXTURE_TOKEN",
                        tools: ["fixture"]
                    }
                }
            },
            {
                gatewayEnv: {},
                secretEnv: { FIXTURE_TOKEN: SECRET },
                observations,
                admission: {
                    secret: ADMISSION_SECRET,
                    catalogueWorkspace: process.cwd(),
                    workspaceKey: () => null,
                    provision: () => {
                        throw new Error("a remote backend provisions no workspace");
                    }
                }
            }
        );
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/local.orchestrator.fixture`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            })
        );
        const grant = issueSessionGrant(ADMISSION_SECRET, {
            workspace: process.cwd(),
            role: "orchestrator",
            session: newGrantSession()
        });
        assert.match(
            JSON.stringify(
                await client.callTool({
                    name: "fixture",
                    arguments: { mode: "success" },
                    _meta: { [SESSION_GRANT_META_KEY]: grant }
                })
            ),
            /ordinary tool result/u
        );
        // The caller's grant was verified against the backend's role before the
        // request reached the vendor, so the gateway's own ledger names that
        // role for the call instead of leaving the attribution empty.
        const server = observations.snapshot().servers.find((entry) => entry.name === "fixture");
        assert.ok(server, "the remote call is not in the gateway's ledger");
        assert.deepEqual(
            server.roles.map((entry) => entry.role),
            ["orchestrator"]
        );
        assert.equal(server.calls, 1);
        assert.equal(server.failures, 0);
    } finally {
        try {
            await client.close();
        } catch {
            // The connection never opened, so there is nothing to close.
        }
        await pool?.close();
        await fixture.close();
    }
});

test("a remote backend's missing credential is named by the server, not the pool route", { timeout: 30_000 }, async () => {
    const fixture = await remoteFixture();
    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    try {
        pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "local.orchestrator.fixture": {
                        kind: "remote",
                        role: "orchestrator",
                        server: "fixture",
                        url: fixture.url,
                        bearer_token_env_var: "FIXTURE_ABSENT_TOKEN",
                        tools: ["fixture"]
                    }
                }
            },
            {
                gatewayEnv: {},
                secretEnv: {},
                admission: {
                    secret: ADMISSION_SECRET,
                    catalogueWorkspace: process.cwd(),
                    workspaceKey: () => null,
                    provision: () => {
                        throw new Error("a remote backend provisions no workspace");
                    }
                }
            }
        );
        // The pool answers over its own HTTP surface, so the refusal is read
        // from the response the client receives.
        const surface = `http://127.0.0.1:${pool.port}/mcp/local.orchestrator.fixture`;
        const post = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
            fetch(surface, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                    authorization: `Bearer ${pool?.token ?? ""}`,
                    ...headers
                },
                body: JSON.stringify(body)
            });
        const initialize = await post({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "credential-label-test", version: "1" } }
        });
        // The backend is opened during the handshake, so the credential is
        // missing when the client first reaches the server.
        const body = await initialize.text();
        // The operator declared a server called "fixture"; the pool's route key
        // is a gateway internal and must not be what they are told.
        assert.match(body, /Missing credential for remote MCP server fixture: FIXTURE_ABSENT_TOKEN/u);
        assert.doesNotMatch(body, /local\.orchestrator/u);
    } finally {
        await pool?.close();
        await fixture.close();
    }
});
