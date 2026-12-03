import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempDisposableSync,
  realpathSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { compareStrings, isRecord } from "@simulatorlife/autodev-core";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import {
  GOAL_UI_CLAIM_TOOL,
  GOAL_UI_HTML,
  GOAL_UI_MIME,
  GOAL_UI_STATUS_TOOL,
  GOAL_UI_TOOL,
  GOAL_UI_URI
} from "../src/mcp/chatgpt-goal-ui.ts";
import { createExternalProjectPolicy } from "../src/mcp/external-project-policy.ts";
import {
  admitExternalWorkspace,
  resolveSelectedExternalWorkspace,
  revokeExternalWorkspace,
  selectExternalWorkspace
} from "../src/mcp/external-workspace-admission.ts";
import {
  createGatewayAdmission,
  ensureLocalAdmission,
  readLocalAdmission
} from "../src/mcp/gateway-admission.ts";
import { SESSION_GRANT_TTL_MS } from "../src/mcp/session-grant.ts";
import {
  createWorkspaceControlServer,
  nominatedWorkspacePaths,
  WORKSPACE_CONTROL_TOOLS
} from "../src/mcp/workspace-control.ts";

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
  const policy = createExternalProjectPolicy({
    home,
    codexHome,
    repositoryRoot: projectA
  });
  return { home, codexHome, projectA, projectB, outside, policy };
}

test("standing project policy discovers unregistered workspaces without granting container or redirected paths", () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-self-service-")
  );
  const f = fixture(root.path);
  assert.deepEqual(
    f.policy
      .list()
      .map((entry) => entry.name)
      .sort(compareStrings),
    ["AutoDev", "RacingGame"]
  );
  assert.equal(f.policy.resolve("racinggame"), f.projectB);
  assert.equal(
    f.policy.resolve(path.join(f.projectB, "new.txt"), true),
    f.projectB
  );
  for (const denied of [
    f.home,
    f.codexHome,
    f.outside,
    path.dirname(f.projectB),
    "/"
  ]) {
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
  assert.deepEqual(
    nominatedWorkspacePaths("filesystem", "read_text_file", {
      path: "/project/file"
    }),
    ["/project/file"]
  );
  assert.deepEqual(
    nominatedWorkspacePaths("filesystem", "read_text_file", {
      path: "relative"
    }),
    []
  );
  assert.deepEqual(
    nominatedWorkspacePaths("filesystem", "read_multiple_files", {
      paths: ["/a", "relative"]
    }),
    []
  );
  assert.deepEqual(
    nominatedWorkspacePaths("commands", "git_status", { path: "/project" }),
    []
  );
  assert.deepEqual(
    nominatedWorkspacePaths("xacpx", "delegate_request", { task: "/project" }),
    []
  );
  assert.deepEqual(
    nominatedWorkspacePaths("xacpx", "delegate_request", {
      workingDirectory: "/project"
    }),
    ["/project"]
  );
});

test("self-service assignments are idempotent, renewal preserves scope, switching requires explicit settlement and revocation persists", () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-self-service-")
  );
  const f = fixture(root.path);
  const keys = readLocalAdmission(f.codexHome);
  assert.ok(keys);
  const now = Date.now();
  const first = selectExternalWorkspace(f, {
    conversationKey: A,
    role: ROLE,
    nomination: "AutoDev",
    now
  });
  const second = selectExternalWorkspace(f, {
    conversationKey: B,
    role: ROLE,
    nomination: "RacingGame",
    now
  });
  assert.notEqual(first.session, second.session);
  assert.deepEqual(
    selectExternalWorkspace(f, {
      conversationKey: A,
      role: ROLE,
      nomination: f.projectA,
      now
    }),
    first
  );
  assert.throws(
    () =>
      selectExternalWorkspace(f, {
        conversationKey: A,
        role: ROLE,
        nomination: f.projectB,
        now
      }),
    /already bound/u
  );
  assert.throws(
    () =>
      selectExternalWorkspace(f, {
        conversationKey: A,
        role: ROLE,
        nomination: f.projectB,
        change: true,
        now
      }),
    /active or unsettled/u
  );
  const renewed = resolveSelectedExternalWorkspace(f, keys.secret, {
    conversationKey: A,
    role: ROLE,
    now: now + SESSION_GRANT_TTL_MS + 1
  });
  assert.equal(renewed?.session, first.session);
  assert.equal(renewed?.workspace, f.projectA);
  const changed = selectExternalWorkspace(f, {
    conversationKey: A,
    role: ROLE,
    nomination: f.projectB,
    change: true,
    canChange: () => true,
    now: now + SESSION_GRANT_TTL_MS + 2
  });
  assert.notEqual(changed.session, first.session);
  assert.notEqual(changed.session, second.session);
  revokeExternalWorkspace({
    codexHome: f.codexHome,
    conversationKey: A,
    role: ROLE,
    now: now + SESSION_GRANT_TTL_MS + 3
  });
  assert.equal(
    resolveSelectedExternalWorkspace(f, keys.secret, {
      conversationKey: A,
      role: ROLE,
      now: now + SESSION_GRANT_TTL_MS + 4
    }),
    null
  );
  assert.throws(
    () =>
      selectExternalWorkspace(f, {
        conversationKey: A,
        role: ROLE,
        nomination: f.projectA,
        now: now + SESSION_GRANT_TTL_MS + 5
      }),
    /revoked/u
  );
  const override = admitExternalWorkspace({
    codexHome: f.codexHome,
    env: { HOME: f.home, CODEX_HOME: f.codexHome },
    conversationKey: A,
    role: ROLE,
    workspace: f.projectA,
    admittedBy: "operator",
    now: now + SESSION_GRANT_TTL_MS + 6
  });
  assert.equal(
    resolveSelectedExternalWorkspace(f, keys.secret, {
      conversationKey: A,
      role: ROLE,
      now: now + SESSION_GRANT_TTL_MS + 7
    })?.session,
    override.binding.session
  );
});

test("workspace switching fences every goal operation until settlement", async () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-goal-switch-fence-")
  );
  const f = fixture(root.path);
  const admission = createGatewayAdmission({
    repositoryRoot: f.projectA,
    home: f.home,
    codexHome: f.codexHome,
    node: process.execPath,
    catalogueWorkspace: f.projectA,
    runtimeSource: path.resolve(import.meta.dirname, "../src")
  });
  const control = admission.workspaceControl;
  assert.ok(control);
  control.select(A, ROLE, f.projectA, false);
  let isChanging = false;
  const server = createWorkspaceControlServer({
    role: ROLE,
    control,
    tools: [...WORKSPACE_CONTROL_TOOLS],
    conversationKey: () => A,
    isWorkspaceChanging(key, role) {
      return key === A && role === ROLE && isChanging;
    },
    changeWorkspace: async () => assert.fail("unexpected switch")
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "goal-fence-test", version: "1.0.0" });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const call = (name: string, arguments_: Record<string, unknown>) =>
      client.callTool({ name, arguments: arguments_ });
    const initial = {
      title: "Goal fence test",
      expectedRevision: 0,
      idempotencyKey: "goal-fence-set-0001"
    };
    assert.equal((await call("set_goal", initial)).isError ?? false, false);
    isChanging = true;
    for (const [name, arguments_] of [
      ["get_goal", {}],
      ["set_goal", initial],
      [
        "update_goal",
        {
          expectedRevision: 1,
          idempotencyKey: "goal-fence-update-0001",
          status: "paused"
        }
      ],
      [
        "clear_goal",
        {
          expectedRevision: 1,
          idempotencyKey: "goal-fence-clear-0001"
        }
      ]
    ] as const) {
      const response = await call(name, arguments_);
      assert.equal(response.isError, true);
      assert.match(
        JSON.stringify(response),
        /workspace change is in progress/u
      );
    }
    isChanging = false;
    const binding = control.get(A, ROLE);
    assert.ok(binding);
    const current = control.goals.get({
      conversationKey: A,
      role: ROLE,
      workspace: binding.workspace,
      session: binding.session
    });
    assert.equal(current.revision, 1);
    assert.equal(current.goal?.status, "open");
    assert.equal(
      (
        await call("clear_goal", {
          expectedRevision: 1,
          idempotencyKey: "goal-fence-clear-0001"
        })
      ).isError ?? false,
      false
    );
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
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
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-self-service-pool-")
  );
  const f = fixture(root.path);
  writeFileSync(path.join(f.projectA, "marker.txt"), "alpha");
  writeFileSync(path.join(f.projectB, "marker.txt"), "beta");
  const pool = await startChatgptBackendPool(
    {
      version: 1,
      servers: {
        "orchestrator.workspace": {
          kind: "workspace-control",
          server: "workspace",
          role: ROLE,
          tools: [...WORKSPACE_CONTROL_TOOLS]
        },
        "orchestrator.filesystem": {
          kind: "external-admitted",
          server: "filesystem",
          role: ROLE,
          tools: ["read_text_file", "list_allowed_directories"]
        }
      }
    },
    {
      gatewayEnv: { HOME: f.home, CODEX_HOME: f.codexHome },
      admission: createGatewayAdmission({
        repositoryRoot: f.projectA,
        home: f.home,
        codexHome: f.codexHome,
        node: process.execPath,
        catalogueWorkspace: f.projectA,
        runtimeSource: path.resolve(import.meta.dirname, "../src"),
        backend: () => ({ command: process.execPath, args: ["-e", BACKEND] })
      })
    }
  );
  const clients: Client[] = [];
  async function connect(route: string) {
    const client = new Client({ name: "workspace-test", version: "1.0.0" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.${route}`),
        {
          requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
        }
      )
    );
    return client;
  }
  const meta = (conversation: string) => ({ "openai/session": conversation });
  const content = (value: unknown) => JSON.stringify(value);
  const goalPayload = (value: unknown): Record<string, unknown> => {
    const envelope = JSON.parse(content(value)) as {
      content?: Array<{ type: string; text?: string }>;
    };
    const text = envelope.content?.find((item) => item.type === "text")?.text;
    assert.ok(text);
    return JSON.parse(text) as Record<string, unknown>;
  };
  try {
    const workspace = await connect("workspace");
    const files = await connect("filesystem");
    const rawA = "conversation-alpha";
    const rawB = "conversation-beta";
    const callWorkspace = (
      name: string,
      arguments_: Record<string, unknown>,
      conversation: string
    ) =>
      workspace.callTool({
        name,
        arguments: arguments_,
        _meta: meta(conversation)
      });
    assert.deepEqual(
      (await workspace.listTools()).tools.map((tool) => tool.name).sort(compareStrings),
      [...WORKSPACE_CONTROL_TOOLS].sort(compareStrings)
    );
    assert.match(
      content(
        await workspace.callTool({
          name: "get_workspace",
          arguments: {},
          _meta: meta(rawA)
        })
      ),
      /unbound/u
    );
    assert.match(
      content(
        await workspace.callTool({
          name: "list_workspaces",
          arguments: {},
          _meta: meta(rawA)
        })
      ),
      /RacingGame/u
    );
    await assert.rejects(
      () =>
        files.callTool({
          name: "list_allowed_directories",
          arguments: {},
          _meta: meta(rawA)
        }),
      /not authorized/u
    );
    assert.deepEqual(workspace.getServerCapabilities()?.resources, {});
    assert.equal(files.getServerCapabilities()?.resources, undefined);
    const descriptor = (await workspace.listTools()).tools.find(
      (tool) => tool.name === GOAL_UI_TOOL
    );
    assert.deepEqual(descriptor?._meta?.ui, { resourceUri: GOAL_UI_URI });
    const statusDescriptor = (await workspace.listTools()).tools.find(
      (tool) => tool.name === GOAL_UI_STATUS_TOOL
    );
    assert.deepEqual(statusDescriptor?._meta?.ui, { visibility: ["model"] });
    assert.equal(statusDescriptor?.annotations?.readOnlyHint, true);
    assert.ok(statusDescriptor?.outputSchema);
    assert.deepEqual(
      (await workspace.listResources()).resources.map(
        (resource) => resource.uri
      ),
      [GOAL_UI_URI]
    );
    assert.deepEqual(
      (await workspace.listResourceTemplates()).resourceTemplates,
      []
    );
    const resource = await workspace.readResource({ uri: GOAL_UI_URI });
    assert.equal(resource.contents.length, 1);
    const [uiContent] = resource.contents;
    assert.ok(uiContent && "text" in uiContent);
    assert.equal(uiContent.mimeType, GOAL_UI_MIME);
    assert.equal(uiContent.text, GOAL_UI_HTML);
    await assert.rejects(() =>
      workspace.readResource({ uri: "file:///etc/passwd" })
    );
    await assert.rejects(() =>
      workspace.readResource({ uri: GOAL_UI_URI + "?other=1" })
    );
    await assert.rejects(() => files.readResource({ uri: GOAL_UI_URI }));
    const unboundProbe = await callWorkspace(GOAL_UI_TOOL, {}, rawA);
    assert.deepEqual(unboundProbe.structuredContent, { probeReady: true });

    // A fresh conversation can qualify transport without selecting a project.
    const diagnosticConversation = "conversation-diagnostic";
    const standalone = await callWorkspace(
      GOAL_UI_TOOL, { mode: "automatic" }, diagnosticConversation
    );
    assert.equal(standalone.isError ?? false, false);
    const standaloneContent = standalone.structuredContent;
    assert.ok(isRecord(standaloneContent));
    const standalonePermit = standaloneContent.probePermit;
    assert.ok(typeof standalonePermit === "string");
    const beforeClaim = await callWorkspace(GOAL_UI_STATUS_TOOL, {}, diagnosticConversation);
    assert.ok(isRecord(beforeClaim.structuredContent));
    assert.equal(beforeClaim.structuredContent.status, "issued");
    assert.equal(beforeClaim.structuredContent.hostDelivery, "not_observed");
    assert.deepEqual(
      (await callWorkspace(GOAL_UI_STATUS_TOOL, {}, rawA)).structuredContent,
      { status: "not_observed", hostDelivery: "not_observed" }
    );
    assert.equal(
      (await workspace.callTool({ name: GOAL_UI_STATUS_TOOL, arguments: {} })).isError,
      true
    );
    assert.equal(
      (await callWorkspace(GOAL_UI_CLAIM_TOOL, { permit: standalonePermit }, rawA)).isError,
      true
    );
    assert.deepEqual(
      (await callWorkspace(GOAL_UI_CLAIM_TOOL, { permit: standalonePermit }, diagnosticConversation)).structuredContent,
      { probeAuthorized: true }
    );
    const afterClaim = await callWorkspace(GOAL_UI_STATUS_TOOL, {}, diagnosticConversation);
    assert.ok(isRecord(afterClaim.structuredContent));
    assert.equal(afterClaim.structuredContent.status, "claimed");
    assert.equal(afterClaim.structuredContent.hostDelivery, "not_observed");
    assert.equal(JSON.stringify(afterClaim).includes(standalonePermit), false);
    assert.equal(
      (await callWorkspace(GOAL_UI_CLAIM_TOOL, { permit: standalonePermit }, diagnosticConversation)).isError,
      true
    );
    assert.match(
      content(await callWorkspace("get_workspace", {}, diagnosticConversation)),
      /unbound/u
    );
    assert.equal(
      (await callWorkspace("get_goal", {}, diagnosticConversation)).isError,
      true
    );
    await assert.rejects(
      () =>
        files.callTool({
          name: "read_text_file",
          arguments: { path: "marker.txt" },
          _meta: meta(diagnosticConversation)
        }),
      /not authorized/u
    );
    const unboundGoal = await callWorkspace("get_goal", {}, rawA);
    assert.equal(unboundGoal.isError, true);
    assert.match(
      content(
        await workspace.callTool({
          name: "set_workspace",
          arguments: { workspace: "AutoDev" },
          _meta: meta(rawA)
        })
      ),
      /assigned/u
    );
    const probe = await callWorkspace(GOAL_UI_TOOL, {}, rawA);
    assert.equal(probe.isError ?? false, false);
    assert.deepEqual(probe.structuredContent, { probeReady: true });
    assert.equal(
      (await workspace.callTool({ name: GOAL_UI_TOOL, arguments: {} })).isError,
      true
    );
    const automaticProbe = await callWorkspace(
      GOAL_UI_TOOL,
      { mode: "automatic" },
      rawA
    );
    assert.equal(automaticProbe.isError ?? false, false);
    // The SDK types a tool result's structured content as an object with no
    // known keys, so the permit is read through the key the tool publishes.
    const automaticContent = automaticProbe.structuredContent;
    const permit = isRecord(automaticContent)
      ? automaticContent.probePermit
      : undefined;
    assert.equal(typeof permit, "string");
    assert.equal(
      (
        await workspace.callTool({
          name: GOAL_UI_CLAIM_TOOL,
          arguments: { permit }
        })
      ).isError,
      true
    );
    const initialGoal = await callWorkspace("get_goal", {}, rawA);
    assert.deepEqual(goalPayload(initialGoal), {
      status: "empty",
      revision: 0,
      goal: null,
      continuationTransport: "unqualified"
    });
    const setGoal = {
      expectedRevision: 0,
      idempotencyKey: "set-goal-key-000001",
      title: "Fix the scoped API",
      progressPercent: 15,
      evidence: ["Authenticated workspace assigned"]
    };
    const firstSet = await callWorkspace("set_goal", setGoal, rawA);
    const retriedSet = await callWorkspace("set_goal", setGoal, rawA);
    assert.equal(firstSet.isError ?? false, false);
    assert.equal(content(retriedSet), content(firstSet));
    assert.equal(goalPayload(firstSet).revision, 1);
    assert.equal(
      (await callWorkspace(GOAL_UI_CLAIM_TOOL, { permit }, rawA)).isError,
      true
    );
    assert.equal(
      (await callWorkspace(GOAL_UI_TOOL, { mode: "automatic" }, rawA)).isError,
      true
    );
    const updateGoal = {
      expectedRevision: 1,
      idempotencyKey: "update-goal-key-0001",
      status: "blocked",
      progressPercent: 45,
      progressSummary: "Waiting on review",
      evidence: ["Review requested"],
      continuationRequest: "requested"
    };
    const firstUpdate = await callWorkspace("update_goal", updateGoal, rawA);
    assert.equal(goalPayload(firstUpdate).revision, 2);
    const retriedUpdate = await callWorkspace("update_goal", updateGoal, rawA);
    assert.equal(content(retriedUpdate), content(firstUpdate));
    const updatedGoal = await workspace.callTool({
      name: "get_goal",
      arguments: {},
      _meta: meta(rawA)
    });
    const updatedPayload = goalPayload(updatedGoal);
    assert.equal(updatedPayload.status, "set");
    const updatedFields = updatedPayload.goal as Record<string, unknown>;
    assert.equal(updatedFields.status, "blocked");
    assert.equal(updatedFields.continuationRequest, "not_requested");
    assert.deepEqual(updatedFields.evidence, ["Review requested"]);
    const staleGoalUpdate = await callWorkspace(
      "update_goal",
      {
        ...updateGoal,
        idempotencyKey: "stale-goal-key-0001",
        expectedRevision: 1
      },
      rawA
    );
    assert.equal(staleGoalUpdate.isError, true);
    const [alpha, beta] = await Promise.all([
      files.callTool({
        name: "read_text_file",
        arguments: { path: path.join(f.projectA, "marker.txt") },
        _meta: meta(rawA)
      }),
      files.callTool({
        name: "read_text_file",
        arguments: { path: path.join(f.projectB, "marker.txt") },
        _meta: meta(rawB)
      })
    ]);
    assert.match(content(alpha), /alpha/u);
    assert.match(content(beta), /beta/u);
    assert.match(
      content(
        await workspace.callTool({
          name: "get_workspace",
          arguments: {},
          _meta: meta(rawB)
        })
      ),
      /RacingGame/u
    );
    const otherScopeGoal = await callWorkspace("get_goal", {}, rawB);
    assert.deepEqual(goalPayload(otherScopeGoal), {
      status: "empty",
      revision: 0,
      goal: null,
      continuationTransport: "unqualified"
    });
    // An existing goal must not disappear into an abandoned binding.
    const refusedGoalSwitch = await callWorkspace(
      "change_workspace",
      {
        workspace: "RacingGame"
      },
      rawA
    );
    assert.equal(refusedGoalSwitch.isError, true);
    assert.match(
      content(refusedGoalSwitch),
      /Clear the current goal before changing workspace/u
    );
    assert.equal(
      goalPayload(await callWorkspace("get_goal", {}, rawA)).revision,
      2
    );
    const sameWorkspace = await callWorkspace(
      "change_workspace",
      {
        workspace: f.projectA
      },
      rawA
    );
    assert.equal(sameWorkspace.isError ?? false, false);
    assert.equal(
      goalPayload(await callWorkspace("get_goal", {}, rawA)).revision,
      2
    );

    const clearGoal = {
      expectedRevision: 2,
      idempotencyKey: "clear-goal-key-000001"
    };
    const firstClear = await callWorkspace("clear_goal", clearGoal, rawA);
    assert.equal(goalPayload(firstClear).revision, 3);
    const retriedClear = await callWorkspace("clear_goal", clearGoal, rawA);
    assert.equal(content(retriedClear), content(firstClear));
    const clearedGoal = await callWorkspace("get_goal", {}, rawA);
    assert.deepEqual(goalPayload(clearedGoal), {
      status: "empty",
      revision: 3,
      goal: null,
      continuationTransport: "unqualified"
    });
    const cross = await files.callTool({
      name: "read_text_file",
      arguments: { path: path.join(f.projectB, "marker.txt") },
      _meta: meta(rawA)
    });
    assert.equal(cross.isError, true);
    const denied = await workspace.callTool({
      name: "set_workspace",
      arguments: { workspace: "RacingGame" },
      _meta: meta(rawA)
    });
    assert.equal(denied.isError, true);
    const switched = await workspace.callTool({
      name: "change_workspace",
      arguments: { workspace: "RacingGame" },
      _meta: meta(rawA)
    });
    assert.equal(switched.isError ?? false, false);
    assert.match(
      content(
        await files.callTool({
          name: "read_text_file",
          arguments: { path: path.join(f.projectB, "marker.txt") },
          _meta: meta(rawA)
        })
      ),
      /beta/u
    );
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
    await pool.close();
  }
});
