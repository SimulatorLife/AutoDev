import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { issueSessionGrant, newGrantSession, SESSION_GRANT_META_KEY } from "../src/mcp/session-grant.ts";

import {
  codeGraphWorkspaceEnvironment,
  codeGraphWorkspaceName,
  scopedCodeGraphArguments,
  verifyCodeGraphWorkspaceListing
} from "../src/shared/code-graph-workspace.ts";

test("CGC namespace is canonical, workspace-specific and overrides inherited selection", () => {
  const root = realpathSync(mkdtempSync("/tmp/autodev-cgc-scope-"));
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
    assert.deepEqual(codeGraphWorkspaceEnvironment(alias, {
      DEFAULT_DATABASE: "neo4j",
      FALKORDB_GRAPH_NAME: "shared",
      CGC_IGNORE_PROJECT_ENV: "0",
      KEEP: "yes"
    }), {
      DEFAULT_DATABASE: "falkordb",
      FALKORDB_GRAPH_NAME: graph,
      CGC_IGNORE_PROJECT_ENV: "1",
      KEEP: "yes"
    });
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
    assert.throws(() => scopedCodeGraphArguments(a, "list_indexed_repositories", { graph_name: "shared" }), /outside/);
    assert.throws(() => scopedCodeGraphArguments(a, "query", {}), /no workspace scope/);

    const listing = (...paths: string[]) => ({
      success: true,
      repositories: paths.map((repo) => ({ path: repo }))
    });
    const result = (...paths: string[]) => ({
      content: [{ type: "text", text: JSON.stringify(listing(...paths)) }]
    });
    assert.equal(verifyCodeGraphWorkspaceListing(a, result(a)), true);
    assert.equal(verifyCodeGraphWorkspaceListing(a, result()), false);
    assert.equal(verifyCodeGraphWorkspaceListing(a, { structuredContent: listing(a) }), true);
    assert.throws(() => verifyCodeGraphWorkspaceListing(a, result(a, b)), /could not be verified/);
    assert.throws(() => verifyCodeGraphWorkspaceListing(a, result(b)), /could not be verified/);
    assert.throws(() => verifyCodeGraphWorkspaceListing(a, { content: [{ type: "text", text: "broken" }] }), /could not be verified/);
    assert.throws(() => verifyCodeGraphWorkspaceListing(a, { ...result(a), isError: true }), /could not be verified/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gateway schedules only authorized graph calls using the admitted workspace", async (t) => {
  const root = realpathSync(mkdtempSync("/tmp/autodev-cgc-gateway-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixed = path.join(root, "fixed");
  const admitted = path.join(root, "admitted");
  mkdirSync(fixed);
  mkdirSync(admitted);
  const script = path.join(root, "backend.mjs");
  writeFileSync(script, `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const result = request.method === "initialize"
    ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: "cgc-fixture", version: "1" } }
    : request.method === "tools/list"
      ? { tools: [{ name: "list_indexed_repositories", inputSchema: { type: "object" } }] }
      : { content: [{ type: "text", text: JSON.stringify({ success: true, repositories: [] }) }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});
`);
  const scheduled: string[] = [];
  const secret = "fixture-admission-secret";
  const tools = ["list_indexed_repositories", "find_code"];
  const provision = (server: string, _role: string, workspace: string) => ({
    server,
    command: process.execPath,
    args: [script],
    cwd: workspace
  });
  const pool = await startChatgptBackendPool({
    version: 1,
    servers: {
      fixed: { kind: "stdio", tools, ...provision("codegraphcontext", "explorer", fixed) },
      admitted: { kind: "admitted", tools, server: "codegraphcontext", role: "explorer" }
    }
  }, {
    gatewayEnv: {},
    ensureCodeGraphWorkspace: (workspace) => {
      scheduled.push(workspace);
    },
    admission: { secret, catalogueWorkspace: fixed, provision }
  });
  t.after(() => pool.close());
  const connect = async (route: string) => {
    const client = new Client({ name: "cgc-test", version: "1" });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${pool.port}/mcp/${route}`),
      { requestInit: { headers: { Authorization: `Bearer ${pool.token}` } } }
    ));
    await client.listTools();
    return client;
  };
  const fixedClient = await connect("fixed");
  const localClient = await connect("admitted");
  assert.deepEqual(scheduled, [], "discovery is not an indexing grant");
  const list = { name: "list_indexed_repositories", arguments: {} };
  await assert.rejects(localClient.callTool(list), /session grant/);
  const grant = issueSessionGrant(secret, { workspace: admitted, role: "explorer", session: newGrantSession() });
  const localList = { ...list, _meta: { [SESSION_GRANT_META_KEY]: grant } };
  await assert.rejects(localClient.callTool({
    ...localList,
    arguments: { graph_name: "foreign" }
  }), /outside the admitted workspace/);
  assert.deepEqual(scheduled, []);
  await fixedClient.callTool(list);
  await localClient.callTool(localList);
  assert.deepEqual(scheduled, [fixed, admitted]);
});
