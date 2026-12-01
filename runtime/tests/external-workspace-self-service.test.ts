import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { createExternalProjectPolicy } from "../src/mcp/external-project-policy.ts";
import {
  admitExternalWorkspace,
  resolveSelectedExternalWorkspace,
  revokeExternalWorkspace,
  selectExternalWorkspace
} from "../src/mcp/external-workspace-admission.ts";
import { createGatewayAdmission, ensureLocalAdmission, readLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { SESSION_GRANT_TTL_MS } from "../src/mcp/session-grant.ts";
import { nominatedWorkspacePaths, WORKSPACE_CONTROL_TOOLS } from "../src/mcp/workspace-control.ts";

const A = "1234567890abcdef12345678";
const B = "abcdef1234567890abcdef12";
const ROLE = "orchestrator";

function fixture(directory: string) {
  const home = realpathSync(directory);
  const codexHome = path.join(home, ".codex");
  const projectA = path.join(home, "AutoDev");
  const projectB = path.join(home, "Desktop", "RacingGame");
  const outside = path.join(home, "Library", "Secrets");
  for (const project of [projectA, projectB, outside]) {
    mkdirSync(path.join(project, ".git"), { recursive: true });
  }
  ensureLocalAdmission(codexHome);
  const policy = createExternalProjectPolicy({ home, codexHome, repositoryRoot: projectA });
  return { home, codexHome, projectA, projectB, outside, policy };
}

test("standing project policy discovers unregistered workspaces without granting container or redirected paths", () => {
  using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-self-service-"));
  const f = fixture(root.path);
  assert.deepEqual(f.policy.list().map((entry) => entry.name).sort(), ["AutoDev", "RacingGame"]);
  assert.equal(f.policy.resolve("racinggame"), f.projectB);
  assert.equal(f.policy.resolve(path.join(f.projectB, "new.txt"), true), f.projectB);
  for (const denied of [f.home, f.codexHome, f.outside, path.dirname(f.projectB), "/"]) {
    assert.throws(() => f.policy.resolve(denied));
  }
  const alias = path.join(f.home, "Alias");
  symlinkSync(f.outside, alias, "dir");
  assert.throws(() => f.policy.resolve(alias));
  assert.throws(() => f.policy.resolve(path.join(alias, "new.txt"), true));
  const duplicate = path.join(f.home, "Projects", "RacingGame");
  mkdirSync(path.join(duplicate, ".git"), { recursive: true });
  assert.throws(() => f.policy.resolve("RacingGame"), /ambiguous/u);
  assert.equal(f.policy.resolve(f.projectB), f.projectB);
});

test("only known workspace-bearing schemas can nominate a first assignment", () => {
  assert.deepEqual(nominatedWorkspacePaths("filesystem", "read_text_file", { path: "/project/file" }), ["/project/file"]);
  assert.deepEqual(nominatedWorkspacePaths("filesystem", "read_text_file", { path: "relative" }), []);
  assert.deepEqual(nominatedWorkspacePaths("filesystem", "read_multiple_files", { paths: ["/a", "relative"] }), []);
  assert.deepEqual(nominatedWorkspacePaths("commands", "git_status", { path: "/project" }), []);
  assert.deepEqual(nominatedWorkspacePaths("xacpx", "delegate_request", { task: "/project" }), []);
  assert.deepEqual(nominatedWorkspacePaths("xacpx", "delegate_request", { workingDirectory: "/project" }), ["/project"]);
});

test("self-service assignments are idempotent, renewal preserves scope, switching requires explicit settlement and revocation persists", () => {
  using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-self-service-"));
  const f = fixture(root.path);
  const keys = readLocalAdmission(f.codexHome);
  assert.ok(keys);
  const now = Date.now();
  const first = selectExternalWorkspace(f, { conversationKey: A, role: ROLE, nomination: "AutoDev", now });
  const second = selectExternalWorkspace(f, { conversationKey: B, role: ROLE, nomination: "RacingGame", now });
  assert.notEqual(first.session, second.session);
  assert.deepEqual(selectExternalWorkspace(f, { conversationKey: A, role: ROLE, nomination: f.projectA, now }), first);
  assert.throws(() => selectExternalWorkspace(f, { conversationKey: A, role: ROLE, nomination: f.projectB, now }), /already bound/u);
  assert.throws(() => selectExternalWorkspace(f, { conversationKey: A, role: ROLE, nomination: f.projectB, change: true, now }), /active or unsettled/u);
  const renewed = resolveSelectedExternalWorkspace(f, keys.secret, {
    conversationKey: A, role: ROLE, now: now + SESSION_GRANT_TTL_MS + 1
  });
  assert.equal(renewed?.session, first.session);
  assert.equal(renewed?.workspace, f.projectA);
  const changed = selectExternalWorkspace(f, {
    conversationKey: A, role: ROLE, nomination: f.projectB, change: true,
    canChange: () => true, now: now + SESSION_GRANT_TTL_MS + 2
  });
  assert.notEqual(changed.session, first.session);
  assert.notEqual(changed.session, second.session);
  revokeExternalWorkspace({ codexHome: f.codexHome, conversationKey: A, role: ROLE, now: now + SESSION_GRANT_TTL_MS + 3 });
  assert.equal(resolveSelectedExternalWorkspace(f, keys.secret, { conversationKey: A, role: ROLE, now: now + SESSION_GRANT_TTL_MS + 4 }), null);
  assert.throws(() => selectExternalWorkspace(f, { conversationKey: A, role: ROLE, nomination: f.projectA, now: now + SESSION_GRANT_TTL_MS + 5 }), /revoked/u);
  const override = admitExternalWorkspace({
    codexHome: f.codexHome, env: { HOME: f.home, CODEX_HOME: f.codexHome },
    conversationKey: A, role: ROLE, workspace: f.projectA, admittedBy: "operator",
    now: now + SESSION_GRANT_TTL_MS + 6
  });
  assert.equal(resolveSelectedExternalWorkspace(f, keys.secret, { conversationKey: A, role: ROLE, now: now + SESSION_GRANT_TTL_MS + 7 })?.session, override.binding.session);
});

const BACKEND = `
const readline = require("node:readline");
const fs = require("node:fs");
const path = require("node:path");
const send = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result})+"\\n");
readline.createInterface({input:process.stdin}).on("line", line => {
  const req = JSON.parse(line);
  if (req.method === "initialize") send(req.id,{protocolVersion:req.params.protocolVersion,serverInfo:{name:"fixture",version:"1"},capabilities:{tools:{}}});
  if (req.method === "tools/list") send(req.id,{tools:[{name:"read_text_file",inputSchema:{type:"object",properties:{path:{type:"string"}},required:["path"]}},{name:"list_allowed_directories",inputSchema:{type:"object"}}]});
  if (req.method === "tools/call") {
    const target = req.params.arguments?.path;
    let text = process.cwd();
    let isError = false;
    if (req.params.name === "read_text_file") {
      const relative = path.relative(process.cwd(),target);
      if (relative === ".." || relative.startsWith(".."+path.sep) || path.isAbsolute(relative)) {
        isError = true; text = "outside workspace";
      } else { text = fs.readFileSync(target,"utf8"); }
    }
    send(req.id,{isError,content:[{type:"text",text}]});
  }
});
`;

test("real SDK clients use unbound workspace tools and two isolated lazily provisioned backend scopes", async () => {
  using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-self-service-pool-"));
  const f = fixture(root.path);
  writeFileSync(path.join(f.projectA, "marker.txt"), "alpha");
  writeFileSync(path.join(f.projectB, "marker.txt"), "beta");
  const pool = await startChatgptBackendPool({
    version: 1,
    servers: {
      "orchestrator.workspace": { kind: "workspace-control", server: "workspace", role: ROLE, tools: [...WORKSPACE_CONTROL_TOOLS] },
      "orchestrator.filesystem": { kind: "external-admitted", server: "filesystem", role: ROLE, tools: ["read_text_file", "list_allowed_directories"] }
    }
  }, {
    gatewayEnv: { HOME: f.home, CODEX_HOME: f.codexHome },
    admission: createGatewayAdmission({
      repositoryRoot: f.projectA, home: f.home, codexHome: f.codexHome,
      node: process.execPath, catalogueWorkspace: f.projectA,
      runtimeSource: path.resolve(import.meta.dirname, "../src"),
      backend: () => ({ command: process.execPath, args: ["-e", BACKEND] })
    })
  });
  const clients: Client[] = [];
  async function connect(route: string) {
    const client = new Client({ name: "workspace-test", version: "1.0.0" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.${route}`), {
      requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
    }));
    return client;
  }
  const meta = (conversation: string) => ({ "openai/session": conversation });
  const content = (value: unknown) => JSON.stringify(value);
  try {
    const workspace = await connect("workspace");
    const files = await connect("filesystem");
    const rawA = "conversation-alpha";
    const rawB = "conversation-beta";
    assert.deepEqual((await workspace.listTools()).tools.map((tool) => tool.name).sort(), [...WORKSPACE_CONTROL_TOOLS].sort());
    assert.match(content(await workspace.callTool({ name: "get_workspace", arguments: {}, _meta: meta(rawA) })), /unbound/u);
    assert.match(content(await workspace.callTool({ name: "list_workspaces", arguments: {}, _meta: meta(rawA) })), /RacingGame/u);
    await assert.rejects(() => files.callTool({ name: "list_allowed_directories", arguments: {}, _meta: meta(rawA) }), /not authorized/u);
    assert.match(content(await workspace.callTool({ name: "set_workspace", arguments: { workspace: "AutoDev" }, _meta: meta(rawA) })), /assigned/u);
    const [alpha, beta] = await Promise.all([
      files.callTool({ name: "read_text_file", arguments: { path: path.join(f.projectA, "marker.txt") }, _meta: meta(rawA) }),
      files.callTool({ name: "read_text_file", arguments: { path: path.join(f.projectB, "marker.txt") }, _meta: meta(rawB) })
    ]);
    assert.match(content(alpha), /alpha/u);
    assert.match(content(beta), /beta/u);
    assert.match(content(await workspace.callTool({ name: "get_workspace", arguments: {}, _meta: meta(rawB) })), /RacingGame/u);
    const cross = await files.callTool({ name: "read_text_file", arguments: { path: path.join(f.projectB, "marker.txt") }, _meta: meta(rawA) });
    assert.equal(cross.isError, true);
    const denied = await workspace.callTool({ name: "set_workspace", arguments: { workspace: "RacingGame" }, _meta: meta(rawA) });
    assert.equal(denied.isError, true);
    const switched = await workspace.callTool({ name: "change_workspace", arguments: { workspace: "RacingGame" }, _meta: meta(rawA) });
    assert.equal(switched.isError ?? false, false);
    assert.match(content(await files.callTool({ name: "read_text_file", arguments: { path: path.join(f.projectB, "marker.txt") }, _meta: meta(rawA) })), /beta/u);
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
    await pool.close();
  }
});
