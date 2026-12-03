import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";

import {
  createGoalContinuationPermits,
  createGoalProbePermits,
  GOAL_CONTINUE_BRIDGE_TOOL,
  GOAL_UI_CLAIM_TOOL,
  GOAL_UI_HTML
} from "../src/mcp/chatgpt-goal-ui.ts";

function createHostFixture() {
  type Message = Record<string, unknown>;
  let now = 0;
  let timerId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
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
      messages.push(structuredClone(message));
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
    setTimeout(callback: () => void, delay: number) {
      const id = ++timerId;
      timers.set(id, { at: now + delay, callback });
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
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
    advance(ms: number, shouldRunTimers = true) {
      now += ms;
      if (!shouldRunTimers) return;
      for (const [id, timer] of timers) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.callback();
      }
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
    [{ id: 3, error: { code: -32_601, message: "private detail" } }, /Host RPC error \(-32601\)/u],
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
  // A suspended widget may receive the reply before its overdue timer runs.
  late.advance(15_000, false);
  late.receive(authorized);
  assert.match(late.status.textContent, /missing or late/u);
  assert.equal(late.messages.filter((message) => message.method === "ui/message").length, 0);
});

test("missing acknowledgments settle visibly without sending or retrying", () => {
  const missingClaim = createHostFixture();
  missingClaim.receive(toolHost);
  missingClaim.receive(automaticReady);
  missingClaim.advance(14_999);
  assert.match(missingClaim.status.textContent, /Requesting/u);
  missingClaim.advance(1);
  assert.match(missingClaim.status.textContent, /No message sent. No retry/u);
  missingClaim.receive(authorized);
  missingClaim.receive(automaticReady);
  missingClaim.click();
  assert.equal(missingClaim.messages.length, 3);

  for (const automatic of [false, true]) {
    const host = createHostFixture();
    host.receive(automatic ? toolHost : initialized);
    host.receive(automatic ? automaticReady : renderReady);
    if (automatic) {
      host.advance(14_999);
      host.receive(authorized);
    } else {
      host.click();
    }
    host.advance(1);
    assert.match(host.status.textContent, /awaiting host acknowledgment/u);
    host.advance(14_999);
    assert.match(host.status.textContent, /delivery is unknown. No retry/u);
    host.receive({ id: 2, result: {} });
    host.click();
    assert.match(host.status.textContent, /delivery is unknown/u);
    assert.equal(
      host.messages.filter((message) => message.method === "ui/message").length,
      1
    );
    host.receive({ method: "ui/resource-teardown", id: 42 });
    assert.deepEqual(host.messages.at(-1), { jsonrpc: "2.0", id: 42, result: {} });
  }
});

test("settled message acknowledgments are not overwritten by timers or duplicates", () => {
  for (const acknowledged of [true, false]) {
    const host = createHostFixture();
    host.receive(initialized);
    host.receive(renderReady);
    host.click();
    host.receive({ id: 2, result: acknowledged ? {} : { isError: true } });
    const settled = host.status.textContent;
    assert.match(settled, acknowledged ? /acknowledged/u : /No retry/u);
    host.advance(60_000);
    host.receive({ id: 2, result: acknowledged ? { isError: true } : {} });
    assert.equal(host.status.textContent, settled);
  }
  const late = createHostFixture();
  late.receive(initialized);
  late.receive(renderReady);
  late.click();
  late.advance(15_000, false);
  late.receive({ id: 2, result: {} });
  assert.match(late.status.textContent, /delivery is unknown/u);
});

test("a contradictory claim reply never authorizes submission", () => {
  for (const reply of [
    { ...authorized, error: null },
    { ...authorized, result: { ...authorized.result, isError: null } }
  ]) {
    const host = createHostFixture();
    host.receive(toolHost);
    host.receive(automaticReady);
    host.receive(reply);
    host.receive(authorized);
    assert.match(host.status.textContent, /No message sent/u);
    assert.equal(host.messages.length, 3);
  }
});

test("malformed message replies leave delivery unknown and cannot be replayed", () => {
  for (const result of [undefined, null, true, [], { isError: null }]) {
    const host = createHostFixture();
    host.receive(toolHost);
    host.receive(automaticReady);
    host.receive(authorized);
    host.receive({ id: 2, result });
    assert.match(host.status.textContent, /delivery is unknown/u);
    host.receive({ id: 2, result: { isError: false } });
    assert.match(host.status.textContent, /delivery is unknown/u);
    assert.equal(host.messages.length, 4);
  }
});

test("teardown and cancellation preserve whether a message was submitted or acknowledged", () => {
  for (const method of ["ui/resource-teardown", "ui/notifications/tool-cancelled"]) {
    const host = createHostFixture();
    host.receive(toolHost);
    host.receive(automaticReady);
    host.receive(authorized);
    host.receive({ method, id: 42 });
    host.receive({ id: 2, result: {} });
    assert.match(host.status.textContent, /delivery is unknown/u);

    const acknowledged = createHostFixture();
    acknowledged.receive(toolHost);
    acknowledged.receive(automaticReady);
    acknowledged.receive(authorized);
    acknowledged.receive({ id: 2, result: { isError: false } });
    assert.match(acknowledged.status.textContent, /acknowledged/u);
    acknowledged.receive({ method, id: 42 });
    assert.match(acknowledged.status.textContent, /acknowledged/u);
  }
});

test("user-confirmed continuation reports unclear delivery as ambiguous", () => {
  for (const reply of [
    { id: 2, result: [] },
    { method: "ui/resource-teardown", id: 42 }
  ]) {
    const host = createHostFixture();
    host.receive(toolHost);
    host.receive({
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          continuationReady: true,
          dispatchId: "fixture-dispatch",
          continuationPermit: "fixture-permit",
          expectedRevision: 3
        }
      }
    });
    host.click();
    host.receive({
      id: 4,
      result: { structuredContent: { continuationAuthorized: true, prompt: "Continue the goal." } }
    });
    host.receive(reply);
    host.receive({ id: 2, result: {} });
    const toolCalls = host.messages.filter((message) => message.method === "tools/call");
    assert.equal(toolCalls.length, 2);
    assert.partialDeepStrictEqual(toolCalls[1]?.params, {
      name: "workspace__" + GOAL_CONTINUE_BRIDGE_TOOL,
      arguments: {
        action: "settle",
        dispatchId: "fixture-dispatch",
        outcome: "ambiguous"
      }
    });
    assert.match(host.status.textContent, /delivery is unknown/u);
  }
});

test("stale invalidations cannot revoke a newer continuation permit", () => {
  const scope = {
    conversationKey: "1234567890abcdef12345678",
    role: "orchestrator",
    workspace: "/projects/alpha",
    session: "session-alpha"
  };
  const permits = createGoalContinuationPermits();
  const current = permits.issue(scope, "current", 3, "Continue the goal.");
  permits.invalidate(scope, { dispatchId: "old" });
  permits.invalidate(scope, { revision: 2 });
  permits.invalidate({ ...scope, session: "other-session" }, { revision: 3 });
  assert.equal(permits.claim(scope, "current", current, 3)?.authorized, true);

  const next = permits.issue(scope, "next", 4, "Continue the goal.");
  permits.invalidate(scope, { dispatchId: "next" });
  assert.equal(permits.claim(scope, "next", next, 4), null);
});

test("two widget mounts with the same server permit can submit at most one message", () => {
  const scope = {
    conversationKey: "1234567890abcdef12345678",
    role: "orchestrator",
    workspace: null,
    session: null
  };
  const permits = createGoalProbePermits();
  const probePermit = permits.issue(scope, null);

  const submissions = Array.from({ length: 2 }, () => {
    const host = createHostFixture();
    host.receive(toolHost);
    host.receive({
      method: "ui/notifications/tool-result",
      params: { structuredContent: { probeReady: true, probeMode: "automatic", probePermit } }
    });
    const claim = host.messages.find((message) => message.method === "tools/call");
    assert.deepEqual(claim?.params, {
      name: "workspace__" + GOAL_UI_CLAIM_TOOL,
      arguments: { permit: probePermit }
    });
    host.receive({
      ...authorized,
      result: { structuredContent: { probeAuthorized: permits.claim(scope, probePermit, null) } }
    });
    return host.messages.filter((message) => message.method === "ui/message").length;
  });

  assert.deepEqual(submissions, [1, 0]);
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

test("probe receipts distinguish issued, claimed, expired and unobserved without revealing permits", () => {
  let now = 0;
  const permits = createGoalProbePermits(() => now);
  const scope = {
    conversationKey: "1234567890abcdef12345678",
    role: "orchestrator",
    workspace: null,
    session: null
  };
  const status = () => permits.status(scope.conversationKey, scope.role);
  const notObserved = { status: "not_observed", hostDelivery: "not_observed" };
  assert.deepEqual(status(), notObserved);
  const token = permits.issue(scope, null);
  assert.deepEqual(status(), {
    status: "issued",
    issuedAt: new Date(0).toISOString(),
    expiresAt: new Date(60_000).toISOString(),
    claimedAt: null,
    hostDelivery: "not_observed"
  });
  assert.deepEqual(permits.status(scope.conversationKey, "worker"), notObserved);
  assert.deepEqual(permits.status("other-conversation", scope.role), notObserved);
  now = 20_000;
  assert.equal(permits.claim(scope, token, null), true);
  assert.equal(status().status, "claimed");
  assert.equal(status().hostDelivery, "not_observed");
  assert.equal(JSON.stringify(status()).includes(token), false);
  now = 60_000;
  assert.equal(status().status, "claimed");
  assert.equal(permits.claim(scope, token, null), false);
  const next = permits.issue(scope, null);
  now = 120_000;
  assert.equal(status().status, "expired");
  assert.equal(permits.claim(scope, next, null), false);
  assert.deepEqual(createGoalProbePermits(() => now).status(scope.conversationKey, scope.role), notObserved);
  now += 10 * 60_000;
  assert.deepEqual(status(), notObserved);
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
