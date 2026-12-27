import assert from "node:assert/strict";
import { once } from "node:events";
import { closeSync, mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readObservedProjectCatalog } from "@simulatorlife/autodev-data";
import { tryAcquireDirectoryLease } from "@simulatorlife/autodev-data/files";

import { ensureLocalAdmission, issueLaunchGrant } from "../src/mcp/gateway-admission.ts";
import { MCP_ATTRIBUTION_CONTEXT_ENV, MCP_GRANT_ENV } from "../src/mcp/gateway-client.ts";
import { MCP_ATTRIBUTION_CONTEXT_META_KEY, SESSION_GRANT_META_KEY, verifySessionGrant } from "../src/mcp/session-grant.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";

const ROOT_TEST_PATH_COLLATOR = new Intl.Collator();

test(
    "gateway adapter releases its HTTP session on stdin EOF and hides transport error bodies",
    {
        timeout: 15_000
    },
    async () => {
        using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-gateway-client-"));
        const home = realpathSync(root.path);
        const codexHome = path.join(home, ".codex");
        const workspace = path.join(home, "project");
        mkdirSync(workspace);
        ensureLocalAdmission(codexHome);
        const clientEnvironment = { HOME: home, CODEX_HOME: codexHome, AUTODEV_HOME: path.join(home, ".autodev") };
        const issued = issueLaunchGrant({
            env: clientEnvironment,
            launchDirectory: workspace,
            role: "orchestrator",
            session: "sess-gateway-client",
            provider: "minimax",
            model: "MiniMax-M3"
        });
        assert.ok(issued.attributionContext);
        const sentinel = "synthetic-private-upstream-error";
        const protocolVersions: Array<string | string[] | undefined> = [];
        let deleted = 0;
        let isAdmitted = false;
        let receivedAttributionContext: unknown;
        const server = createServer((request, response) => {
            if (request.method === "DELETE") {
                if (request.headers["mcp-session-id"] === "fixture-session") deleted += 1;
                response.writeHead(204).end();
                return;
            }
            if (request.method === "GET") {
                response.writeHead(405).end();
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
                const reply = (result: unknown) => {
                    response
                        .writeHead(200, {
                            "content-type": "application/json",
                            "mcp-session-id": "fixture-session"
                        })
                        .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
                };
                if (message.method === "initialize") {
                    reply({
                        protocolVersion: message.params.protocolVersion,
                        capabilities: { tools: {} },
                        serverInfo: { name: "gateway-fixture", version: "1" }
                    });
                } else if (message.method === "tools/call") {
                    protocolVersions.push(request.headers["mcp-protocol-version"]);
                    isAdmitted = typeof message.params._meta?.[SESSION_GRANT_META_KEY] === "string";
                    receivedAttributionContext = message.params._meta?.[MCP_ATTRIBUTION_CONTEXT_META_KEY];
                    if (message.params.arguments?.fail) {
                        response.writeHead(503).end(sentinel);
                    } else {
                        // Tool output is not an initialization response.
                        reply({
                            content: [{ type: "text", text: "fixture" }],
                            protocolVersion: "not-a-negotiated-version"
                        });
                    }
                } else {
                    reply({ tools: [] });
                }
            });
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        writeFileSync(path.join(codexHome, "mcp-gateway", "gateway.json"), JSON.stringify({ mcpPort: address.port }), { mode: 0o600 });
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "commands"],
            cwd: workspace,
            env: {
                ...clientEnvironment,
                [MCP_GRANT_ENV]: issued.grant,
                [MCP_ATTRIBUTION_CONTEXT_ENV]: issued.attributionContext
            },
            stderr: "pipe"
        });
        let stderr = "";
        transport.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString();
        });
        const client = new Client({ name: "gateway-adapter-test", version: "1" });
        try {
            // The adapter is a node process that loads the MCP SDK, so its
            // handshake can outlast the SDK's default budget on a loaded
            // machine. The assertion below is the contract, not the budget.
            await client.connect(transport, { timeout: 10_000 });
            const call = (shouldFail: boolean) => client.callTool({ name: "fixture", arguments: { fail: shouldFail } });
            assert.match(JSON.stringify(await call(false)), /fixture/u);
            await assert.rejects(
                call(true),
                (error: unknown) => error instanceof Error && error.message.includes("HTTP 503") && !error.message.includes(sentinel)
            );
            assert.ok(isAdmitted);
            assert.equal(receivedAttributionContext, issued.attributionContext);
            assert.equal(protocolVersions.length, 2);
            assert.ok(protocolVersions[0]);
            assert.equal(protocolVersions[0], protocolVersions[1]);
            await client.close();
            assert.equal(deleted, 1);
            assert.doesNotMatch(stderr, new RegExp(sentinel, "u"));
        } finally {
            try {
                await client.close();
            } catch {
                // A client that never connected has nothing to close.
            }
            const closed = new Promise<void>((resolve) => server.close(() => resolve()));
            server.closeAllConnections();
            await closed;
        }
    }
);

test("gateway adapter renews an expired gateway session without the client reconnecting", { timeout: 15_000 }, async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-gateway-client-renew-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    const workspace = path.join(home, "project");
    mkdirSync(workspace);
    ensureLocalAdmission(codexHome);
    // The fixture gateway forgets every session when it restarts, as the
    // real one does, and answers an unknown session with 404.
    let generation = 1;
    const sessions = new Set<string>();
    const initializations: Array<{ session: string; params: unknown }> = [];
    const initializedNotifications: string[] = [];
    const calls: Array<{ session: string; name: string }> = [];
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
            if (message.method === "initialize") {
                const session = `generation-${generation}-session-${initializations.length}`;
                sessions.add(session);
                initializations.push({ session, params: message.params });
                response
                    .writeHead(200, {
                        "content-type": "application/json",
                        "mcp-session-id": session
                    })
                    .end(
                        JSON.stringify({
                            jsonrpc: "2.0",
                            id: message.id,
                            result: {
                                protocolVersion: message.params.protocolVersion,
                                capabilities: { tools: {} },
                                serverInfo: { name: "gateway-fixture", version: "1" }
                            }
                        })
                    );
                return;
            }
            const header = request.headers["mcp-session-id"];
            if (typeof header !== "string" || !sessions.has(header)) {
                response.writeHead(404, { "content-type": "application/json" }).end(
                    JSON.stringify({
                        jsonrpc: "2.0",
                        error: { code: -32_001, message: "Session not found" },
                        id: null
                    })
                );
                return;
            }
            if (message.id === undefined) {
                if (message.method === "notifications/initialized") {
                    initializedNotifications.push(header);
                }
                response.writeHead(202).end();
                return;
            }
            calls.push({ session: header, name: message.params?.name });
            response
                .writeHead(200, {
                    "content-type": "application/json",
                    "mcp-session-id": header
                })
                .end(
                    JSON.stringify({
                        jsonrpc: "2.0",
                        id: message.id,
                        result: { content: [{ type: "text", text: message.params.name }] }
                    })
                );
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    writeFileSync(path.join(codexHome, "mcp-gateway", "gateway.json"), JSON.stringify({ mcpPort: address.port }), { mode: 0o600 });
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "commands"],
        cwd: workspace,
        env: {
            HOME: home,
            CODEX_HOME: codexHome,
            AUTODEV_HOME: path.join(home, ".autodev")
        },
        stderr: "pipe"
    });
    const client = new Client({ name: "gateway-renewal-test", version: "1" });
    try {
        await client.connect(transport, { timeout: 10_000 });
        const call = (name: string) => client.callTool({ name, arguments: {} });
        assert.match(JSON.stringify(await call("before")), /before/u);

        // The gateway restarts: the client's session is gone.
        generation = 2;
        sessions.clear();
        const after = await Promise.all([call("after-a"), call("after-b")]);
        assert.match(JSON.stringify(after), /after-a[\s\S]*after-b/u);
        assert.match(JSON.stringify(await call("later")), /later/u);

        // Concurrent refusals renewed the session once, with the client's own
        // initialization, and each refused call ran once on the new session.
        assert.equal(initializations.length, 2);
        assert.deepEqual(initializations[1]!.params, initializations[0]!.params);
        const renewed = initializations[1]!.session;
        assert.deepEqual(initializedNotifications, [initializations[0]!.session, renewed]);
        assert.equal(calls.length, 4);
        assert.deepEqual(new Set(calls.map((entry) => entry.name)), new Set(["before", "after-a", "after-b", "later"]));
        assert.ok(calls.filter((entry) => entry.name !== "before").every((entry) => entry.session === renewed));
    } finally {
        await client.close();
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        server.closeAllConnections();
        await closed;
    }
});

test("the adapter fails closed when the gateway is unreachable, and reaches no backend", { timeout: 20_000 }, async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-gateway-client-outage-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    const workspace = path.join(home, "project");
    mkdirSync(workspace);
    ensureLocalAdmission(codexHome);
    // A port nothing listens on: the gateway is down. The adapter has no other
    // upstream, so the client must be refused rather than served.
    const closed = createServer();
    closed.listen(0, "127.0.0.1");
    await once(closed, "listening");
    const address = closed.address();
    assert.ok(address && typeof address !== "string");
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    writeFileSync(path.join(codexHome, "mcp-gateway", "gateway.json"), JSON.stringify({ mcpPort: address.port }), { mode: 0o600 });
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "commands"],
        cwd: workspace,
        env: {
            HOME: home,
            CODEX_HOME: codexHome,
            AUTODEV_HOME: path.join(home, ".autodev")
        },
        stderr: "pipe"
    });
    let stderr = "";
    transport.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
    });
    const client = new Client({ name: "gateway-outage-test", version: "1" });
    try {
        // The client is refused: no tools are served from anywhere else.
        await assert.rejects(client.connect(transport, { timeout: 15_000 }));
        await assert.rejects(client.listTools());
        assert.match(stderr, /autodev mcp gateway:/u);
    } finally {
        try {
            await client.close();
        } catch {
            // The connection never opened, so there is nothing to close.
        }
    }
});

test("the gateway adapter names the server and role the gateway does not publish", { timeout: 15_000 }, async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-gateway-client-unpublished-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    const workspace = path.join(home, "project");
    mkdirSync(workspace);
    ensureLocalAdmission(codexHome);
    // The gateway publishes one surface per role and server, and only for the
    // servers that role's contract grants. A surface that does not exist is
    // answered with 404.
    const server = createServer((request, response) => {
        if (request.method !== "POST") {
            response.writeHead(request.method === "DELETE" ? 204 : 405).end();
            return;
        }
        response.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    writeFileSync(path.join(codexHome, "mcp-gateway", "gateway.json"), JSON.stringify({ mcpPort: address.port }), { mode: 0o600 });
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "context7"],
        cwd: workspace,
        env: {
            HOME: home,
            CODEX_HOME: codexHome,
            AUTODEV_HOME: path.join(home, ".autodev"),
            AUTODEV_AGENT_ROLE: "orchestrator"
        },
        stderr: "pipe"
    });
    const client = new Client({ name: "gateway-unpublished-test", version: "1" });
    let stderr = "";
    transport.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
    });
    try {
        await assert.rejects(
            client.connect(transport, { timeout: 10_000 }),
            (error: unknown) =>
                error instanceof Error &&
                error.message.includes("'context7'") &&
                error.message.includes("'orchestrator'") &&
                error.message.includes("does not publish")
        );
        // The client's own log carries the same reason, not only the status.
        assert.match(stderr, /does not publish 'context7' for role 'orchestrator'/u);
        // An unpublished surface is not only a contract fact: a server the role
        // does hold is also unpublished when the gateway cannot serve it, so the
        // message names both and points at the check that distinguishes them.
        assert.match(stderr, /pnpm run install:autodev --check/u);
    } finally {
        try {
            await client.close();
        } catch {
            // The connection never opened, so there is nothing to close.
        }
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        server.closeAllConnections();
        await closed;
    }
});

test("gateway adapter prefers MCP Roots over launch cwd, serves rootless discovery, and refuses unbound calls", { timeout: 15_000 }, async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-gateway-client-roots-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    const projectA = path.join(home, "project-a");
    const projectB = path.join(home, "project-b");
    const projectC = path.join(home, "project-c");
    const projectD = path.join(home, "project-d");
    const projectE = path.join(home, "project-e");
    const projectF = path.join(home, "project-f");
    mkdirSync(projectA);
    mkdirSync(projectB);
    mkdirSync(projectC);
    mkdirSync(projectD);
    mkdirSync(projectE);
    mkdirSync(projectF);
    mkdirSync(path.join(home, ".autodev", "config"), { recursive: true, mode: 0o700 });
    ensureLocalAdmission(codexHome);
    const secret = readLocalAdmission(codexHome)!.secret;

    const observedCalls: Array<{ workspace: string; session: string; name: string }> = [];
    const observedListings: string[] = [];
    const heldObservation = Promise.withResolvers<() => void>();
    const server = createServer((request, response) => {
        if (request.method === "DELETE") {
            response.writeHead(204).end();
            return;
        }
        if (request.method !== "POST") {
            response.writeHead(405).end();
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
            const reply = (result: unknown) => {
                response
                    .writeHead(200, {
                        "content-type": "application/json",
                        "mcp-session-id": "roots-fixture-session"
                    })
                    .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
            };
            if (message.method === "initialize") {
                reply({
                    protocolVersion: message.params.protocolVersion,
                    capabilities: { tools: {} },
                    serverInfo: { name: "gateway-fixture", version: "1" }
                });
            } else if (message.method === "tools/list") {
                const claims = verifySessionGrant(secret, message.params?._meta?.[SESSION_GRANT_META_KEY]);
                if (claims) observedListings.push(claims.workspace);
                reply({
                    tools: [{ name: "ping_workspace", description: "fixture", inputSchema: { type: "object" } }]
                });
            } else if (message.method === "tools/call") {
                const claims = verifySessionGrant(secret, message.params._meta?.[SESSION_GRANT_META_KEY]);
                assert.ok(claims, "upstream only sees valid verified session grants");
                observedCalls.push({
                    workspace: claims.workspace,
                    session: claims.session,
                    name: message.params.name
                });
                if (message.params.name === "hold_scope") {
                    heldObservation.resolve(() => {
                        reply({ content: [{ type: "text", text: claims.workspace }] });
                    });
                    return;
                }
                reply({ content: [{ type: "text", text: claims.workspace }] });
            } else {
                reply({});
            }
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    writeFileSync(path.join(codexHome, "mcp-gateway", "gateway.json"), JSON.stringify({ mcpPort: address.port }), { mode: 0o600 });

    const baseEnvironment = {
        HOME: home,
        CODEX_HOME: codexHome,
        AUTODEV_HOME: path.join(home, ".autodev")
    };

    const waitForObservedProject = async (checkoutRoot: string): Promise<void> => {
        for (let attempt = 0; attempt < 40; attempt += 1) {
            if (readObservedProjectCatalog({ environment: baseEnvironment, home }).projects.some((project) => project.checkoutRoot === checkoutRoot))
                return;
            await delay(25);
        }
        assert.fail("The admitted local selection was not durably observed.");
    };

    try {
        // 1. A rootless client launched in `/` (like a macOS GUI app) connects
        //    and lists tools cleanly, while scoped calls are refused locally.
        const rootlessTransport = new StdioClientTransport({
            command: process.execPath,
            args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "autodev"],
            cwd: "/",
            env: baseEnvironment,
            stderr: "pipe"
        });
        const rootlessClient = new Client({ name: "gui-no-roots", version: "1" });
        try {
            await rootlessClient.connect(rootlessTransport, { timeout: 10_000 });
            const listed = await rootlessClient.listTools();
            assert.deepEqual(
                listed.tools.map((tool) => tool.name),
                ["ping_workspace"]
            );
            await assert.rejects(
                rootlessClient.callTool({ name: "ping_workspace", arguments: {} }),
                /AutoDev MCP is unavailable here: The home directory and its ancestors are never a workspace/u
            );
            assert.equal(observedCalls.length, 0);
        } finally {
            try {
                await rootlessClient.close();
            } catch {
                // Best effort cleanup.
            }
        }

        // 2. A client launched in projectB prefers its selected Roots projectA,
        //    caches across calls, and rebinds on roots/list_changed.
        let currentRoots = [{ uri: pathToFileURL(home).href }, { uri: pathToFileURL(projectA).href }];
        let rootsListRequests = 0;
        let isRootsUnavailable = false;
        const rootsTransport = new StdioClientTransport({
            command: process.execPath,
            args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "autodev"],
            cwd: projectB,
            env: baseEnvironment,
            stderr: "pipe"
        });
        const rootsClient = new Client({ name: "gui-with-roots", version: "1" }, { capabilities: { roots: { listChanged: true } } });
        rootsClient.setRequestHandler(ListRootsRequestSchema, () => {
            rootsListRequests += 1;
            if (isRootsUnavailable) throw new Error("roots unavailable");
            return { roots: currentRoots };
        });
        try {
            await rootsClient.connect(rootsTransport, { timeout: 10_000 });
            assert.equal(rootsListRequests, 0, "initialization does not query roots before a scoped request");
            assert.equal((await rootsClient.listTools()).tools.length, 1);
            assert.equal(rootsListRequests, 1, "the first scoped listing resolves the selected Roots workspace");
            assert.equal(observedListings[0], projectA, "selected Roots scope workspace-specific tool discovery");
            await waitForObservedProject(projectA);
            const selectedCatalog = readObservedProjectCatalog({ environment: baseEnvironment, home });
            assert.equal(selectedCatalog.status, "valid");
            assert.deepEqual(
                selectedCatalog.projects.map((project) => project.checkoutRoot),
                [projectA]
            );

            // The selected Roots workspace takes precedence over the admissible launch directory.
            const first = await rootsClient.callTool({ name: "ping_workspace", arguments: {} });
            assert.match(JSON.stringify(first), new RegExp(projectA.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`), "u"));
            assert.equal(rootsListRequests, 1);

            // Second call reuses the cached grant & session.
            await rootsClient.callTool({ name: "ping_workspace", arguments: {} });
            assert.equal(rootsListRequests, 1);
            assert.equal(observedCalls[0]!.session, observedCalls[1]!.session);

            // Switching roots mints a fresh session grant for `projectB`.
            currentRoots = [{ uri: pathToFileURL(projectB).href }];
            await rootsClient.sendRootsListChanged();
            const switched = await rootsClient.callTool({ name: "ping_workspace", arguments: {} });
            assert.match(JSON.stringify(switched), new RegExp(projectB.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`), "u"));
            assert.equal(rootsListRequests, 2);
            assert.equal(observedCalls[2]!.workspace, projectB);
            assert.notEqual(observedCalls[2]!.session, observedCalls[0]!.session);
            await waitForObservedProject(projectB);
            const enrolledRoots = readObservedProjectCatalog({ environment: baseEnvironment, home });
            assert.equal(enrolledRoots.status, "valid");
            assert.deepEqual(
                enrolledRoots.projects.map((project) => project.checkoutRoot).sort(ROOT_TEST_PATH_COLLATOR.compare),
                [projectA, projectB].sort(ROOT_TEST_PATH_COLLATOR.compare)
            );

            // A Roots reply made stale by a list change is retried before enrollment.
            let releaseStaleRootsReply: (() => void) | undefined;
            const staleRequestStarted = Promise.withResolvers<void>();
            const staleRootsRequestStarted = staleRequestStarted.promise;
            const notifyStaleRootsRequestStarted = staleRequestStarted.resolve;
            let isNextRootsReplyHeld = false;
            rootsClient.setRequestHandler(ListRootsRequestSchema, async () => {
                rootsListRequests += 1;
                const responseRoots = currentRoots;
                if (isNextRootsReplyHeld) {
                    isNextRootsReplyHeld = false;
                    notifyStaleRootsRequestStarted?.();
                    const staleRootsReply = Promise.withResolvers<void>();
                    releaseStaleRootsReply = staleRootsReply.resolve;
                    await staleRootsReply.promise;
                }
                if (isRootsUnavailable) throw new Error("roots unavailable");
                return { roots: responseRoots };
            });
            currentRoots = [{ uri: pathToFileURL(projectC).href }];
            await rootsClient.sendRootsListChanged();
            isNextRootsReplyHeld = true;
            const staleRootsCall = rootsClient.callTool({ name: "ping_workspace", arguments: {} });
            await staleRootsRequestStarted;
            currentRoots = [{ uri: pathToFileURL(projectB).href }];
            await rootsClient.sendRootsListChanged();
            releaseStaleRootsReply?.();
            await staleRootsCall;
            assert.equal(rootsListRequests, 4, "the in-flight stale roots response is retried once");
            assert.equal(observedCalls.at(-1)?.workspace, projectB);
            const refreshedCatalog = readObservedProjectCatalog({ environment: baseEnvironment, home });
            assert.equal(refreshedCatalog.status, "valid");
            assert.deepEqual(
                refreshedCatalog.projects.map((project) => project.checkoutRoot).sort(ROOT_TEST_PATH_COLLATOR.compare),
                [projectA, projectB].sort(ROOT_TEST_PATH_COLLATOR.compare),
                "the stale project root is not enrolled"
            );

            // Clearing to only `$HOME` refuses scoped calls again.
            currentRoots = [{ uri: pathToFileURL(home).href }];
            await rootsClient.sendRootsListChanged();
            await assert.rejects(
                rootsClient.callTool({ name: "ping_workspace", arguments: {} }),
                /AutoDev MCP is unavailable here: The home directory and its ancestors are never a workspace/u
            );
            assert.equal(observedCalls.length, 4);

            // Once a Roots binding has existed, an empty refresh must not
            // silently switch to the otherwise admissible projectB cwd.
            currentRoots = [];
            await rootsClient.sendRootsListChanged();
            await assert.rejects(rootsClient.callTool({ name: "ping_workspace", arguments: {} }));
            assert.equal(observedCalls.length, 4);

            // A failed refresh after binding must also keep the workspace unbound.
            isRootsUnavailable = true;
            await rootsClient.sendRootsListChanged();
            await assert.rejects(rootsClient.callTool({ name: "ping_workspace", arguments: {} }));
            assert.equal(observedCalls.length, 4);
        } finally {
            try {
                await rootsClient.close();
            } catch {
                // Best effort cleanup.
            }
        }

        // 3. A nonempty Roots response containing only `$HOME` refuses even
        //    when the process launch directory itself is admissible.
        const homeRootsTransport = new StdioClientTransport({
            command: process.execPath,
            args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "autodev"],
            cwd: projectB,
            env: baseEnvironment,
            stderr: "pipe"
        });
        const homeRootsClient = new Client({ name: "gui-home-roots", version: "1" }, { capabilities: { roots: { listChanged: true } } });
        homeRootsClient.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [{ uri: pathToFileURL(home).href }] }));
        try {
            await homeRootsClient.connect(homeRootsTransport, { timeout: 10_000 });
            await assert.rejects(
                homeRootsClient.callTool({ name: "ping_workspace", arguments: {} }),
                /AutoDev MCP is unavailable here: The home directory and its ancestors are never a workspace/u
            );
            assert.equal(observedCalls.length, 4, "a refused selected root never falls back to the launch directory");
        } finally {
            try {
                await homeRootsClient.close();
            } catch {
                // Best effort cleanup.
            }
        }

        // 4. Empty Roots with Roots support does not enroll or use the launch
        //    directory as a substitute for the client's project selection.
        const emptyRootsTransport = new StdioClientTransport({
            command: process.execPath,
            args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "autodev"],
            cwd: projectD,
            env: baseEnvironment,
            stderr: "pipe"
        });
        const emptyRootsClient = new Client({ name: "gui-empty-roots", version: "1" }, { capabilities: { roots: { listChanged: true } } });
        emptyRootsClient.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [] }));
        try {
            await emptyRootsClient.connect(emptyRootsTransport, { timeout: 10_000 });
            const observedCallCount = observedCalls.length;
            await assert.rejects(emptyRootsClient.callTool({ name: "ping_workspace", arguments: {} }));
            assert.equal(observedCalls.length, observedCallCount);
            const launchCatalog = readObservedProjectCatalog({ environment: baseEnvironment, home });
            assert.equal(launchCatalog.status, "valid");
            if (launchCatalog.status === "valid") {
                assert.equal(
                    launchCatalog.projects.some((project) => project.checkoutRoot === projectD),
                    false
                );
            }
        } finally {
            try {
                await emptyRootsClient.close();
            } catch {
                // Best effort cleanup.
            }
        }

        // 5. A failed Roots request also refuses the launch directory.
        const unavailableRootsTransport = new StdioClientTransport({
            command: process.execPath,
            args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "autodev"],
            cwd: projectD,
            env: baseEnvironment,
            stderr: "pipe"
        });
        const unavailableRootsClient = new Client(
            { name: "gui-unavailable-roots", version: "1" },
            { capabilities: { roots: { listChanged: true } } }
        );
        unavailableRootsClient.setRequestHandler(ListRootsRequestSchema, () => Promise.reject(new Error("roots unavailable")));
        try {
            await unavailableRootsClient.connect(unavailableRootsTransport, { timeout: 10_000 });
            const observedCallCount = observedCalls.length;
            await assert.rejects(unavailableRootsClient.callTool({ name: "ping_workspace", arguments: {} }));
            assert.equal(observedCalls.length, observedCallCount);
            const unavailableCatalog = readObservedProjectCatalog({ environment: baseEnvironment, home });
            assert.equal(unavailableCatalog.status, "valid");
            if (unavailableCatalog.status === "valid") {
                assert.equal(
                    unavailableCatalog.projects.some((project) => project.checkoutRoot === projectD),
                    false
                );
            }
        } finally {
            try {
                await unavailableRootsClient.close();
            } catch {
                // Best effort cleanup.
            }
        }

        // 6. Without Roots support, the admitted unoverridden launch directory
        //    supplies the local project selection.
        const unsupportedRootsTransport = new StdioClientTransport({
            command: process.execPath,
            args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "autodev"],
            cwd: projectC,
            env: baseEnvironment,
            stderr: "pipe"
        });
        const unsupportedRootsClient = new Client({ name: "gui-without-roots", version: "1" });
        try {
            await unsupportedRootsClient.connect(unsupportedRootsTransport, { timeout: 10_000 });
            await unsupportedRootsClient.listTools();
            await unsupportedRootsClient.callTool({ name: "ping_workspace", arguments: {} });
            assert.equal(observedCalls.at(-1)?.workspace, projectC);
            await waitForObservedProject(projectC);
            const fallbackCatalog = readObservedProjectCatalog({ environment: baseEnvironment, home });
            assert.equal(fallbackCatalog.status, "valid");
            if (fallbackCatalog.status === "valid") {
                assert.equal(fallbackCatalog.projects.filter((project) => project.checkoutRoot === projectC).length, 1);
            }
        } finally {
            try {
                await unsupportedRootsClient.close();
            } catch {
                // Best effort cleanup.
            }
        }

        // Multiple distinct admissible projects do not prove a selected
        // observation. Ordinary first-admitted scope is unchanged.
        const ambiguousClient = new Client({ name: "gui-ambiguous-roots", version: "1" }, { capabilities: { roots: { listChanged: true } } });
        let ambiguousRoots = [projectD, projectA];
        ambiguousClient.setRequestHandler(ListRootsRequestSchema, () => ({
            roots: ambiguousRoots.map((directory) => ({ uri: pathToFileURL(directory).href }))
        }));
        try {
            await ambiguousClient.connect(
                new StdioClientTransport({
                    command: process.execPath,
                    args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "autodev"],
                    cwd: projectB,
                    env: baseEnvironment,
                    stderr: "pipe"
                }),
                { timeout: 10_000 }
            );
            await ambiguousClient.callTool({ name: "ping_workspace", arguments: {} });
            assert.equal(observedCalls.at(-1)?.workspace, projectD);
            await delay(75);
            assert.equal(
                readObservedProjectCatalog({ environment: baseEnvironment, home }).projects.some((project) => project.checkoutRoot === projectD),
                false
            );
            ambiguousRoots = [projectD];
            await ambiguousClient.sendRootsListChanged();
            await ambiguousClient.callTool({ name: "ping_workspace", arguments: {} });
            await waitForObservedProject(projectD);
        } finally {
            try {
                await ambiguousClient.close();
            } catch {
                // Best effort cleanup.
            }
        }

        // Observation is not a side effect of minting the local grant.
        const heldClient = new Client({ name: "gui-held-forward", version: "1" });
        try {
            await heldClient.connect(
                new StdioClientTransport({
                    command: process.execPath,
                    args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "autodev"],
                    cwd: projectE,
                    env: baseEnvironment,
                    stderr: "pipe"
                }),
                { timeout: 10_000 }
            );
            const call = heldClient.callTool({ name: "hold_scope", arguments: {} });
            const result = (async () => {
                try {
                    return { result: await call };
                } catch (error) {
                    return { error };
                }
            })();
            const release = await heldObservation.promise;
            try {
                assert.equal(
                    readObservedProjectCatalog({ environment: baseEnvironment, home }).projects.some((project) => project.checkoutRoot === projectE),
                    false
                );
            } finally {
                release();
            }
            assert.ok("result" in (await result));
            await waitForObservedProject(projectE);
        } finally {
            try {
                await heldClient.close();
            } catch {
                // Best effort cleanup.
            }
        }

        // A managed/explicit role environment is not ordinary local selection
        // evidence even if its role legitimately holds the requested tools.
        const managedClient = new Client({ name: "managed-role", version: "1" });
        try {
            await managedClient.connect(
                new StdioClientTransport({
                    command: process.execPath,
                    args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "autodev"],
                    cwd: projectF,
                    env: { ...baseEnvironment, AUTODEV_AGENT_ROLE: "orchestrator" },
                    stderr: "pipe"
                }),
                { timeout: 10_000 }
            );
            await managedClient.callTool({ name: "ping_workspace", arguments: {} });
            assert.equal(observedCalls.at(-1)?.workspace, projectF);
            await delay(75);
            assert.equal(
                readObservedProjectCatalog({ environment: baseEnvironment, home }).projects.some((project) => project.checkoutRoot === projectF),
                false
            );
        } finally {
            try {
                await managedClient.close();
            } catch {
                // Best effort cleanup.
            }
        }

        const projectG = path.join(home, "project-g");
        const projectH = path.join(home, "project-h");
        mkdirSync(projectG);
        mkdirSync(projectH);
        const catalog = readObservedProjectCatalog({ environment: baseEnvironment, home });
        assert.equal(catalog.status, "valid");
        const busyRootsClient = new Client({ name: "gui-busy-catalog", version: "1" }, { capabilities: { roots: { listChanged: true } } });
        let busyRoot = projectF;
        busyRootsClient.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [{ uri: pathToFileURL(busyRoot).href }] }));
        const busyRootsTransport = new StdioClientTransport({
            command: process.execPath,
            args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "autodev"],
            cwd: projectB,
            env: baseEnvironment,
            stderr: "pipe"
        });
        let lease: number | null = null;
        let waitForBusy = Promise.withResolvers<void>();
        let busyStderr = "";
        busyRootsTransport.stderr?.on("data", (chunk: Buffer) => {
            busyStderr = (busyStderr + chunk.toString("utf8")).slice(-4096);
            if (!busyStderr.includes("local project observation is waiting")) {
                return;
            }

            busyStderr = "";
            waitForBusy.resolve();
        });
        const awaitBusy = async (): Promise<void> => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    waitForBusy.promise,
                    new Promise<never>((_resolve, reject) => {
                        timer = setTimeout(() => reject(new Error("Expected a bounded, confirmed catalog-busy retry.")), 1500);
                    })
                ]);
            } finally {
                if (timer !== undefined) clearTimeout(timer);
            }
        };
        try {
            await busyRootsClient.connect(busyRootsTransport, { timeout: 10_000 });
            lease = tryAcquireDirectoryLease(catalog.directory, "exclusive");
            assert.notEqual(lease, null);
            const callCount = observedCalls.length;
            await busyRootsClient.callTool({ name: "ping_workspace", arguments: {} });
            await awaitBusy();
            assert.equal(observedCalls.length, callCount + 1);
            assert.equal(
                readObservedProjectCatalog({ environment: baseEnvironment, home }).projects.some((project) => project.checkoutRoot === projectF),
                false
            );
            closeSync(lease!);
            lease = null;
            await waitForObservedProject(projectF);
            assert.equal(observedCalls.length, callCount + 1, "observation retry does not repeat the tool call");

            busyRoot = projectG;
            await busyRootsClient.sendRootsListChanged();
            lease = tryAcquireDirectoryLease(catalog.directory, "exclusive");
            assert.notEqual(lease, null);
            waitForBusy = Promise.withResolvers<void>();
            await busyRootsClient.callTool({ name: "ping_workspace", arguments: {} });
            await awaitBusy();
            busyRoot = projectH;
            await busyRootsClient.sendRootsListChanged();
            await busyRootsClient.callTool({ name: "ping_workspace", arguments: {} });
            closeSync(lease!);
            lease = null;
            await waitForObservedProject(projectH);
            await delay(400);
            assert.equal(observedCalls.length, callCount + 3);
            assert.equal(
                readObservedProjectCatalog({ environment: baseEnvironment, home }).projects.some((project) => project.checkoutRoot === projectG),
                false
            );
        } finally {
            if (lease !== null) closeSync(lease);
            await busyRootsClient.close();
        }

        // 7. Explicit AUTODEV_MCP_WORKSPACE pointing at `$HOME` still fails fast.
        const badEnvironmentTransport = new StdioClientTransport({
            command: process.execPath,
            args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "autodev"],
            cwd: projectA,
            env: { ...baseEnvironment, AUTODEV_MCP_WORKSPACE: home },
            stderr: "pipe"
        });
        const badEnvironmentClient = new Client({ name: "explicit-bad-workspace", version: "1" });
        try {
            await assert.rejects(badEnvironmentClient.connect(badEnvironmentTransport, { timeout: 10_000 }));
        } finally {
            try {
                await badEnvironmentClient.close();
            } catch {
                // Best effort cleanup.
            }
        }
    } finally {
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        server.closeAllConnections();
        await closed;
    }
});
