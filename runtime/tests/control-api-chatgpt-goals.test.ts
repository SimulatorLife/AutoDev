import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CHATGPT_GOALS_CONTROL_PATH,
  CHATGPT_GOALS_SCHEMA_ID,
  LOCAL_CONTROL_API_ACTOR
} from "@simulatorlife/autodev-core";

import { handleControlApiRequest } from "../src/control-api/request-handler.ts";
import {
  chatgptGoalSetInputSchema,
  createChatgptGoalStore
} from "../src/mcp/chatgpt-goals.ts";
import { mcpGatewayDirectory } from "../src/mcp/gateway-admission.ts";

async function withControlServer(
  codexHome: string,
  token: string,
  run: (baseUrl: string) => Promise<void>
): Promise<void> {
  const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
  process.env.AUTODEV_CONTROL_API_TOKEN = token;
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    void (async () => {
      const handled = await handleControlApiRequest(
        request,
        response,
        url.pathname,
        { codexHome }
      );
      if (!handled) {
        response.writeHead(404).end();
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${String(address.port)}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousToken === undefined) {
      delete process.env.AUTODEV_CONTROL_API_TOKEN;
    } else {
      process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
    }
  }
}

test("Control API /control/mcp-gateway/goals enforces auth, lists goals, and performs revision-fenced operator actions", async () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-control-goals-")
  );
  const codexHome = path.join(root.path, ".codex");
  const goalsDirectory = path.join(mcpGatewayDirectory(codexHome), "goals");
  const store = createChatgptGoalStore(goalsDirectory);
  const scope = {
    conversationKey: "0123456789abcdef01234567",
    role: "orchestrator",
    workspace: "/Users/operator/Projects/AutoDev",
    session: "session-control-01"
  };
  store.set(
    scope,
    chatgptGoalSetInputSchema.parse({
      expectedRevision: 0,
      idempotencyKey: "control-api-goal-set1",
      title: "Control API goal",
      acceptanceCriteria: ["Passes"],
      remainingWork: ["Step 1"]
    })
  );

  const token = "test-control-api-token-goals";
  const headers = {
    authorization: `Bearer ${token}`,
    "x-autodev-actor": LOCAL_CONTROL_API_ACTOR,
    "content-type": "application/json"
  };

  await withControlServer(codexHome, token, async (baseUrl) => {
    const endpoint = `${baseUrl}${CHATGPT_GOALS_CONTROL_PATH}`;

    // Unauthenticated rejected.
    const unauth = await fetch(endpoint);
    assert.equal(unauth.status, 401);

    // Unsupported method returns 405 with Allow: GET, POST.
    const del = await fetch(endpoint, { method: "DELETE", headers });
    assert.equal(del.status, 405);
    assert.equal(del.headers.get("allow"), "GET, POST");

    // GET returns active goal.
    const initialResp = await fetch(endpoint, { headers });
    assert.equal(initialResp.status, 200);
    const initial = (await initialResp.json()) as {
      schema: string;
      automaticContinuationTransport: string;
      goals: Array<{
        recordKey: string;
        revision: number;
        status: string;
        title: string;
      }>;
    };
    assert.equal(initial.schema, CHATGPT_GOALS_SCHEMA_ID);
    assert.equal(initial.automaticContinuationTransport, "unqualified");
    assert.equal(initial.goals.length, 1);
    const recordKey = initial.goals[0]!.recordKey;
    assert.equal(initial.goals[0]!.title, "Control API goal");

    // POST pause succeeds and advances revision.
    const pausedResp = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "pause",
        recordKey,
        expectedRevision: 1,
        reason: "Operator check"
      })
    });
    assert.equal(pausedResp.status, 200);
    const paused = (await pausedResp.json()) as typeof initial;
    assert.equal(paused.goals[0]!.status, "paused");
    assert.equal(paused.goals[0]!.revision, 2);

    // Stale revision fails with 409 conflict.
    const conflict = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "resume",
        recordKey,
        expectedRevision: 1
      })
    });
    assert.equal(conflict.status, 409);

    // Clear removes active goal.
    const clearedResp = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "clear",
        recordKey,
        expectedRevision: 2
      })
    });
    assert.equal(clearedResp.status, 200);
    const cleared = (await clearedResp.json()) as typeof initial;
    assert.equal(cleared.goals.length, 0);
  });
});
