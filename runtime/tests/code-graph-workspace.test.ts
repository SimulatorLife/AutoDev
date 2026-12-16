import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { issueSessionGrant, newGrantSession, SESSION_GRANT_META_KEY } from "../src/mcp/session-grant.ts";
import {
    codeGraphWorkspaceEnvironment,
    codeGraphWorkspaceName,
    didVerifyCodeGraphWorkspaceListing,
    scopedCodeGraphArguments,
    verifyCodeGraphWorkspaceStats
} from "../src/shared/code-graph-workspace.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";

test("CGC namespace is canonical, workspace-specific and overrides inherited selection", () => {
    const root = realpathSync(createShortTemporaryDirectory("adcs-", DAEMON_SOCKET_RESERVED_BYTES));
    try {
        const a = path.join(root, "a");
        const b = path.join(root, "b");
        const alias = path.join(root, "alias");
        mkdirSync(a);
        mkdirSync(b);
        symlinkSync(a, alias);
        const graph = codeGraphWorkspaceName(a);
        assert.equal(codeGraphWorkspaceName(alias), graph);
        assert.notEqual(codeGraphWorkspaceName(b), graph);
        assert.deepEqual(
            codeGraphWorkspaceEnvironment(alias, {
                DEFAULT_DATABASE: "neo4j",
                FALKORDB_GRAPH_NAME: "shared",
                CGC_IGNORE_PROJECT_ENV: "0",
                AUTODEV_CGC_MANAGED: "0",
                CGC_RUNTIME_DB_TYPE: "neo4j",
                ENABLE_AUTO_WATCH: "true",
                SCIP_INDEXER: "true",
                KEEP: "yes"
            }),
            {
                DEFAULT_DATABASE: "falkordb",
                FALKORDB_GRAPH_NAME: graph,
                CGC_IGNORE_PROJECT_ENV: "1",
                AUTODEV_CGC_MANAGED: "1",
                CGC_RUNTIME_DB_TYPE: "falkordb",
                ENABLE_AUTO_WATCH: "false",
                SCIP_INDEXER: "false",
                KEEP: "yes"
            }
        );
        assert.deepEqual(scopedCodeGraphArguments(a, "list_indexed_repositories", {}), {
            graph_name: graph
        });
        for (const tool of ["find_code", "get_repository_stats", "analyze_code_relationships"]) {
            assert.deepEqual(scopedCodeGraphArguments(a, tool, { repo_path: alias }), {
                repo_path: a,
                graph_name: graph
            });
            assert.throws(() => scopedCodeGraphArguments(a, tool, { repo_path: b }), /outside/);
            assert.throws(() => scopedCodeGraphArguments(a, tool, { graph_name: "shared" }), /outside/);
        }
        assert.throws(
            () =>
                scopedCodeGraphArguments(a, "list_indexed_repositories", {
                    graph_name: "shared"
                }),
            /outside/
        );
        assert.throws(() => scopedCodeGraphArguments(a, "query", {}), /no workspace scope/);

        const listing = (...paths: string[]) => ({
            success: true,
            repositories: paths.map((repository) => ({ path: repository }))
        });
        const result = (...paths: string[]) => ({
            content: [{ type: "text", text: JSON.stringify(listing(...paths)) }]
        });
        assert.equal(didVerifyCodeGraphWorkspaceListing(a, result(a)), true);
        assert.equal(didVerifyCodeGraphWorkspaceListing(a, result()), false);
        assert.equal(didVerifyCodeGraphWorkspaceListing(a, { structuredContent: listing(a) }), true);
        assert.throws(() => didVerifyCodeGraphWorkspaceListing(a, result(a, b)), /could not be verified/);
        assert.throws(() => didVerifyCodeGraphWorkspaceListing(a, result(b)), /could not be verified/);
        assert.throws(
            () =>
                didVerifyCodeGraphWorkspaceListing(a, {
                    content: [{ type: "text", text: "broken" }]
                }),
            /could not be verified/
        );
        assert.throws(() => didVerifyCodeGraphWorkspaceListing(a, { ...result(a), isError: true }), /could not be verified/);
        const stats = (repository: string, files: number) => ({
            content: [
                {
                    type: "text",
                    text: JSON.stringify({ success: true, repository, stats: { files } })
                }
            ]
        });
        assert.doesNotThrow(() => verifyCodeGraphWorkspaceStats(a, stats(a, 1), 1));
        assert.throws(() => verifyCodeGraphWorkspaceStats(a, stats(a, 1), 2), /file coverage differs/u);
        assert.throws(() => verifyCodeGraphWorkspaceStats(a, stats(a, 0)), /no indexed files/u);
        assert.throws(() => verifyCodeGraphWorkspaceStats(a, stats(b, 1)), /could not be verified/u);
        assert.throws(() => verifyCodeGraphWorkspaceStats(a, stats(a, -1)), /could not be verified/u);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("gateway schedules only authorized graph calls using the admitted workspace", async (t) => {
    const root = realpathSync(createShortTemporaryDirectory("adcg-", DAEMON_SOCKET_RESERVED_BYTES));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const fixed = path.join(root, "fixed");
    const admitted = path.join(root, "admitted");
    mkdirSync(fixed);
    mkdirSync(admitted);
    const script = path.join(root, "backend.mjs");
    writeFileSync(
        script,
        String.raw`import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const result = request.method === "initialize"
    ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: "cgc-fixture", version: "1" } }
    : request.method === "tools/list"
      ? { tools: ["list_indexed_repositories", "get_repository_stats", "find_code"].map(name => ({ name, inputSchema: { type: "object" } })) }
      : { content: [{ type: "text", text: JSON.stringify(request.params.name === "list_indexed_repositories"
        ? { success: true, repositories: [{ path: process.cwd() }] }
        : request.params.name === "get_repository_stats"
          ? { success: true, repository: process.cwd(), stats: { files: Number(readFileSync("files", "utf8")) } }
          : { success: true, results: { total_matches: 1 } }) }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
});
`
    );
    const scheduled: string[] = [];
    const secret = "fixture-admission-secret";
    const tools = ["list_indexed_repositories", "get_repository_stats", "find_code"];
    writeFileSync(path.join(fixed, "files"), "0");
    writeFileSync(path.join(admitted, "files"), "1");
    let isReady = false;
    let activeReadLeases = 0;
    const provision = (server: string, _role: string, workspace: string) => ({
        server,
        command: process.execPath,
        args: [script],
        cwd: workspace
    });
    const workspaceKey = (workspace: string): string | null => {
        if (workspace === fixed) return "fixed";
        if (workspace === admitted) return "admitted";
        return null;
    };
    const pool = await startChatgptBackendPool(
        {
            version: 1,
            servers: {
                fixed: {
                    kind: "stdio",
                    tools,
                    ...provision("codegraphcontext", "explorer", fixed)
                },
                admitted: {
                    kind: "admitted",
                    tools,
                    server: "codegraphcontext",
                    role: "explorer"
                }
            }
        },
        {
            gatewayEnv: {},
            ensureCodeGraphWorkspace: async (workspace) => {
                scheduled.push(workspace);
            },
            acquireCodeGraphReadLease: async () => {
                if (!isReady) throw new Error("indexing is pending");
                activeReadLeases += 1;
                return {
                    summary: { files: 1 },
                    async verifyCurrent() {},
                    release() {
                        activeReadLeases -= 1;
                    }
                };
            },
            admission: { secret, catalogueWorkspace: fixed, workspaceKey, provision }
        }
    );
    t.after(() => pool.close());
    const connect = async (route: string) => {
        const client = new Client({ name: "cgc-test", version: "1" });
        t.after(() => client.close());
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/${route}`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            })
        );
        await client.listTools();
        return client;
    };
    const fixedClient = await connect("fixed");
    const localClient = await connect("admitted");
    assert.deepEqual(scheduled, [], "discovery is not an indexing grant");
    const list = { name: "list_indexed_repositories", arguments: {} };
    await assert.rejects(localClient.callTool(list), /session grant/);
    const grant = issueSessionGrant(secret, {
        workspace: admitted,
        role: "explorer",
        session: newGrantSession()
    });
    const localList = { ...list, _meta: { [SESSION_GRANT_META_KEY]: grant } };
    await assert.rejects(
        localClient.callTool({
            ...localList,
            arguments: { graph_name: "foreign" }
        }),
        /outside the admitted workspace/
    );
    assert.deepEqual(scheduled, []);
    await assert.rejects(fixedClient.callTool(list), /indexing is pending/u);
    assert.equal(activeReadLeases, 0);
    isReady = true;
    writeFileSync(path.join(fixed, "files"), "1");
    await fixedClient.callTool(list);
    await localClient.callTool(localList);
    assert.deepEqual(scheduled, [fixed], "ready graph queries do not schedule workers");
    const find = { name: "find_code", arguments: { query: "knownSymbol" } };
    writeFileSync(path.join(fixed, "files"), "0");
    await assert.rejects(fixedClient.callTool(list), /no indexed files/u);
    await assert.rejects(fixedClient.callTool(find), /no indexed files/u);
    await assert.rejects(fixedClient.callTool({ name: "get_repository_stats", arguments: {} }), /no indexed files/u);
    assert.equal(activeReadLeases, 0);
    writeFileSync(path.join(fixed, "files"), "2");
    await assert.rejects(fixedClient.callTool(list), /file coverage differs/u);
    await assert.rejects(fixedClient.callTool(find), /file coverage differs/u);
    await assert.rejects(fixedClient.callTool({ name: "get_repository_stats", arguments: {} }), /file coverage differs/u);
    writeFileSync(path.join(fixed, "files"), "1");
    const found = await fixedClient.callTool(find);
    assert.match(JSON.stringify(found), /total_matches/);
    assert.equal(scheduled.length, 7, "only pending or unhealthy calls schedule recovery");
    assert.ok(
        scheduled.every((workspace) => workspace === fixed),
        "recovery remains workspace-confined"
    );
    assert.equal(activeReadLeases, 0);
});
