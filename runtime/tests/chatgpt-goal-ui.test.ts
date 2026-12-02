import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";

import {
  createGoalProbePermits,
  GOAL_UI_CLAIM_TOOL,
  GOAL_UI_HTML
} from "../src/mcp/chatgpt-goal-ui.ts";

function createHostFixture() {
  type Message = Record<string, unknown>;
  let now = 0;
  const script = /<script>([\s\S]*?)<\/script>/u.exec(GOAL_UI_HTML)?.[1];
  assert.ok(script);
  const messages: Message[] = [];
  const status = { textContent: "" };
  let clickHandler: ((event: { isTrusted: boolean }) => void) | undefined;
  let messageHandler:
    ((event: { source: unknown; data: Message }) => void) | undefined;
  const button = {
    disabled: true,
    addEventListener(
      name: string,
      handler: (event: { isTrusted: boolean }) => void
    ) {
      assert.equal(name, "click");
      clickHandler = handler;
    }
  };
  const parent = {
    postMessage(message: Message, targetOrigin: string) {
      assert.equal(targetOrigin, "*");
      messages.push(JSON.parse(JSON.stringify(message)) as Message);
    }
  };
  const window = {
    addEventListener(
      name: string,
      handler: (event: { source: unknown; data: Message }) => void
    ) {
      assert.equal(name, "message");
      messageHandler = handler;
    }
  };
  runInNewContext(script, {
    parent,
    window,
    Date: { now: () => now },
    document: {
      getElementById(id: string) {
        return id === "send" ? button : status;
      }
    }
  });
  return {
    button,
    status,
    messages,
    advance(ms: number) {
      now += ms;
    },
    receive(data: Message, source: unknown = parent) {
      assert.ok(messageHandler);
      messageHandler({ source, data: { jsonrpc: "2.0", ...data } });
    },
    click(isTrusted = true) {
      assert.ok(clickHandler);
      clickHandler({ isTrusted });
    }
  };
}

const initialized = { id: 1, result: { protocolVersion: "2026-01-26" } };
const renderReady = {
  method: "ui/notifications/tool-result",
  params: { structuredContent: { probeReady: true } }
};

test("goal probe sends exactly one harmless host request after a trusted click", () => {
  const host = createHostFixture();
  assert.equal(host.messages.length, 1);
  assert.equal(host.messages[0]?.method, "ui/initialize");
  host.receive(initialized, {});
  host.receive(renderReady);
  host.click();
  assert.equal(host.button.disabled, true);
  assert.equal(host.messages.length, 1);

  host.receive(initialized);
  assert.equal(host.messages[1]?.method, "ui/notifications/initialized");
  assert.equal(host.button.disabled, true);
  host.receive(renderReady);
  assert.equal(host.button.disabled, false);
  host.click(false);
  assert.equal(host.messages.length, 2);

  host.click();
  host.click();
  assert.equal(host.button.disabled, true);
  assert.deepEqual(host.messages[2], {
    jsonrpc: "2.0",
    id: 2,
    method: "ui/message",
    params: {
      role: "user",
      content: [
        {
          type: "text",
          text: "AutoDev MCP Apps transport probe. Reply exactly AUTODEV_GOAL_PROBE_OK. Do not call tools or change any files."
        }
      ]
    }
  });
  assert.equal(host.messages.length, 3);
  host.receive({ id: 2, result: {} });
  assert.match(host.status.textContent, /acknowledged/u);
  host.receive(renderReady);
  host.click();
  assert.equal(host.messages.length, 3);
});

test("goal probe fails closed on failed authorization, host rejection, and teardown", () => {
  const host = createHostFixture();
  host.receive(initialized);
  host.receive({
    ...renderReady,
    params: { isError: true, structuredContent: { probeReady: true } }
  });
  host.click();
  assert.equal(host.button.disabled, true);
  assert.equal(host.messages.length, 2);
  host.receive(renderReady);
  host.click();
  host.receive({ id: 2, result: { isError: true } });
  assert.match(host.status.textContent, /No retry/u);
  host.click();
  assert.equal(host.messages.length, 3);

  const cancelled = createHostFixture();
  cancelled.receive(initialized);
  cancelled.receive(renderReady);
  cancelled.receive({ method: "ui/resource-teardown", id: 42 });
  cancelled.click();
  assert.equal(cancelled.button.disabled, true);
  assert.deepEqual(cancelled.messages[2], {
    jsonrpc: "2.0",
    id: 42,
    result: {}
  });
  assert.equal(cancelled.messages.length, 3);

  const unsupported = createHostFixture();
  unsupported.receive({ id: 1, result: { protocolVersion: "unknown" } });
  unsupported.receive(initialized);
  unsupported.receive(renderReady);
  unsupported.click();
  assert.equal(unsupported.button.disabled, true);
  assert.equal(unsupported.messages.length, 1);
  assert.match(unsupported.status.textContent, /not qualified/u);
});

const automaticReady = {
  method: "ui/notifications/tool-result",
  params: {
    structuredContent: {
      probeReady: true,
      probeMode: "automatic",
      probePermit: "fixture-permit"
    }
  }
};
const toolHost = {
  id: 1,
  result: {
    protocolVersion: "2026-01-26",
    hostCapabilities: { serverTools: {} }
  }
};
const authorized = {
  id: 3,
  result: { structuredContent: { probeAuthorized: true } }
};

test("no-click probe requests a single permit before its one fixed follow-up", () => {
  const host = createHostFixture();
  host.receive(toolHost);
  host.receive(automaticReady);
  host.receive(automaticReady);
  host.click();
  assert.equal(host.messages.length, 3);
  assert.deepEqual(host.messages[2], {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "workspace__" + GOAL_UI_CLAIM_TOOL,
      arguments: { permit: "fixture-permit" }
    }
  });
  host.receive(authorized, {});
  assert.equal(host.messages.length, 3);
  host.receive(authorized);
  host.receive(authorized);
  host.receive(automaticReady);
  host.click();
  assert.equal(host.messages.length, 4);
  assert.deepEqual(host.messages[3], {
    jsonrpc: "2.0",
    id: 2,
    method: "ui/message",
    params: {
      role: "user",
      content: [
        {
          type: "text",
          text: "AutoDev MCP Apps no-click transport probe. Reply exactly AUTODEV_GOAL_AUTO_PROBE_OK. Do not call tools or change any files."
        }
      ]
    }
  });
});

test("no-click probe stops on missing capability, denial, timeout or teardown", () => {
  const unsupported = createHostFixture();
  unsupported.receive(initialized);
  unsupported.receive(automaticReady);
  unsupported.receive(authorized);
  unsupported.click();
  assert.equal(unsupported.messages.length, 2);
  for (const reason of ["denial", "timeout", "teardown"] as const) {
    const host = createHostFixture();
    host.receive(toolHost);
    host.receive(automaticReady);
    if (reason === "denial") {
      host.receive({ id: 3, result: { isError: true } });
    } else if (reason === "timeout") {
      host.advance(15_000);
    } else {
      host.receive({ method: "ui/resource-teardown", id: 42 });
    }
    host.receive(authorized);
    host.receive(automaticReady);
    host.click();
    assert.equal(
      host.messages.filter((message) => message.method === "ui/message").length,
      0
    );
    assert.equal(host.button.disabled, true);
  }
});

test("claim failures report distinct safe diagnostic categories without sending", () => {
  const cases = [
    [{ id: 3, error: { code: -32601, message: "private detail" } }, /Host RPC error \(-32601\)/u],
    [{ id: 3, result: { isError: true, content: [{ type: "text", text: "A platform conversation identity is required." }] } }, /Gateway did not receive conversation identity/u],
    [{ id: 3, result: { isError: true, content: [{ type: "text", text: "Diagnostic permit is unavailable, expired, or already consumed." }] } }, /Gateway rejected the permit or its binding/u],
    [{ id: 3, result: { isError: true, content: [{ type: "text", text: "private detail" }] } }, /unclassified error/u],
    [{ id: 3, result: {} }, /missing the required authorization result/u]
  ] as const;
  for (const [reply, expected] of cases) {
    const host = createHostFixture();
    host.receive(toolHost);
    host.receive(automaticReady);
    host.receive(reply);
    assert.match(host.status.textContent, expected);
    assert.match(host.status.textContent, /No message sent\. No retry\./u);
    assert.doesNotMatch(host.status.textContent, /private detail/u);
    host.receive(authorized);
    assert.equal(host.messages.filter((message) => message.method === "ui/message").length, 0);
  }
  const late = createHostFixture();
  late.receive(toolHost);
  late.receive(automaticReady);
  late.advance(15_000);
  late.receive(authorized);
  assert.match(late.status.textContent, /after the deadline/u);
  assert.equal(late.messages.filter((message) => message.method === "ui/message").length, 0);
});

test("unbound diagnostic permits never confer workspace access or survive binding changes", () => {
  const scope = {
    conversationKey: "1234567890abcdef12345678",
    role: "orchestrator",
    workspace: null,
    session: null
  };
  const bound = {
    ...scope,
    workspace: "/projects/alpha",
    session: "session-alpha"
  };
  const permits = createGoalProbePermits();
  const permit = permits.issue(scope, null);
  assert.equal(permits.claim(bound, permit, 0), false);
  assert.equal(permits.claim({ ...scope, role: "worker" }, permit, null), false);
  assert.equal(permits.claim(scope, permit, 0), false);
  assert.equal(permits.claim(scope, permit, null), true);
  assert.equal(permits.claim(scope, permit, null), false);
  assert.throws(() => permits.issue(bound, 0), /recent probe/u);
  const boundPermits = createGoalProbePermits();
  const boundPermit = boundPermits.issue(bound, 0);
  assert.equal(boundPermits.claim(scope, boundPermit, null), false);
});

test("diagnostic permits are bounded, binding-specific, single-use and generation-scoped", () => {
  let now = 0;
  const permits = createGoalProbePermits(() => now);
  const scope = {
    conversationKey: "1234567890abcdef12345678",
    role: "orchestrator",
    workspace: "/projects/alpha",
    session: "session-alpha"
  };
  const permit = permits.issue(scope, 0);
  for (const other of [
    { ...scope, role: "worker" },
    { ...scope, session: "session-beta" },
    { ...scope, workspace: "/projects/beta" },
    { ...scope, conversationKey: "abcdef1234567890abcdef12" }
  ])
    assert.equal(permits.claim(other, permit, 0), false);
  assert.equal(
    createGoalProbePermits(() => now).claim(scope, permit, 0),
    false
  );
  assert.throws(() => permits.issue(scope, 0), /recent probe/u);
  assert.equal(permits.claim(scope, permit, 1), false);
  assert.equal(permits.claim(scope, permit, 0), true);
  assert.equal(permits.claim(scope, permit, 0), false);
  assert.throws(() => permits.issue(scope, 0), /recent probe/u);
  now = 60_000;
  const next = permits.issue(scope, 0);
  assert.notEqual(next, permit);
  assert.equal(permits.claim(scope, permit, 0), false);
  now += 60_000;
  assert.equal(permits.claim(scope, next, 0), false);
  for (let index = 0; index < 256; index++) {
    permits.issue(
      { ...scope, conversationKey: index.toString(16).padStart(24, "0") },
      0
    );
  }
  assert.throws(() => permits.issue(scope, 0), /permit limit/u);
});
