import assert from "node:assert/strict";
import test from "node:test";

import { ConfigError } from "@simulatorlife/autodev-runtime/config";

import { dispatchGatewayCommand } from "../../runtime/src/cli/gateway.ts";

const ENROLLMENT = "00000000-0000-4000-8000-0000000000e1";
const TAB = {
  enrollmentId: ENROLLMENT,
  status: "revoked" as const,
  browserConversationId: "6b119978-6f5c-83e8-950b-a11aa23bc2a2",
  conversationKey: null,
  role: null,
  createdAt: "2026-12-03T00:00:00.000Z",
  verifiedAt: null,
  revokedAt: "2026-12-03T00:01:00.000Z",
  revokedReason: "Revoked by operator.",
  inFlightDispatchId: null,
  lastDecision: null
};

function backend(overrides: Record<string, unknown> = {}) {
  return {
    checkTasks: async () => [],
    checkTools: async () => [],
    checkXacpx: async () => [],
    goalTabsList: () => [TAB],
    goalTabsEnroll: async () => ({ enrollment: { ...TAB, status: "challenging" as const }, submitted: true }),
    goalTabsRevoke: () => TAB,
    ...overrides
  };
}

test("gateway goal-tabs CLI validates its subcommands and flags", async () => {
  await assert.rejects(dispatchGatewayCommand("goal-tabs", [], backend()), /requires one of: list, enroll, or revoke/u);
  await assert.rejects(dispatchGatewayCommand("goal-tabs", ["list", "extra"], backend()), ConfigError);
  await assert.rejects(dispatchGatewayCommand("goal-tabs", ["enroll", "extra"], backend()), ConfigError);
  await assert.rejects(dispatchGatewayCommand("goal-tabs", ["revoke"], backend()), /--enrollment/u);
  await assert.rejects(dispatchGatewayCommand("goal-tabs", ["revoke", "--enrollment"], backend()), ConfigError);
  await assert.rejects(dispatchGatewayCommand("goal-tabs", ["revoke", "--tab", ENROLLMENT], backend()), ConfigError);
});

test("gateway goal-tabs CLI reports enrollment, revocation and failures through its exit code", async () => {
  assert.equal(await dispatchGatewayCommand("goal-tabs", ["list"], backend()), 0);
  assert.equal(await dispatchGatewayCommand("goal-tabs", ["enroll"], backend()), 0);
  assert.equal(await dispatchGatewayCommand("goal-tabs", ["enroll"], backend({
    goalTabsEnroll: async () => ({ enrollment: TAB, submitted: false })
  })), 1);
  let seen: [string, string] | undefined;
  assert.equal(await dispatchGatewayCommand("goal-tabs", ["revoke", "--enrollment", ENROLLMENT, "--reason", "Tab closed."], backend({
    goalTabsRevoke: (id: string, reason: string) => {
      seen = [id, reason];
      return TAB;
    }
  })), 0);
  assert.deepEqual(seen, [ENROLLMENT, "Tab closed."]);
  assert.equal(await dispatchGatewayCommand("goal-tabs", ["revoke", "--enrollment", ENROLLMENT], backend({
    goalTabsRevoke: () => null
  })), 1);
});
