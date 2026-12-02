import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { GOAL_UI_HTML } from "../src/mcp/chatgpt-goal-ui.ts";

type Message = Record<string, unknown>;

function createHostFixture() {
  const script = /<script>([\s\S]*?)<\/script>/u.exec(GOAL_UI_HTML)?.[1];
  assert.ok(script);
  const messages: Message[] = [];
  const status = { textContent: "" };
  let clickHandler: ((event: { isTrusted: boolean }) => void) | undefined;
  let messageHandler:
    | ((event: { source: unknown; data: Message }) => void)
    | undefined;
  const button = {
    disabled: true,
    addEventListener(name: string, handler: (event: { isTrusted: boolean }) => void) {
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
    addEventListener(name: string, handler: (event: { source: unknown; data: Message }) => void) {
      assert.equal(name, "message");
      messageHandler = handler;
    }
  };
  runInNewContext(script, {
    parent,
    window,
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
      content: [{
        type: "text",
        text: "AutoDev MCP Apps transport probe. Reply exactly AUTODEV_GOAL_PROBE_OK. Do not call tools or change any files."
      }]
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
  assert.deepEqual(cancelled.messages[2], { jsonrpc: "2.0", id: 42, result: {} });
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
