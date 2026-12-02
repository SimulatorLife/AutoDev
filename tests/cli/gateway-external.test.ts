import assert from "node:assert/strict";
import test from "node:test";

import { ConfigError } from "@simulatorlife/autodev-runtime/config";

import { dispatchGatewayCommand } from "../../runtime/src/cli/gateway.ts";

const DIGEST = "0123456789abcdef01234567";

const stubBackend = {
  checkTasks: async () => [],
  checkTools: async () => [],
  checkXacpx: async () => [],
  externalList: () => ({
    revision: "a".repeat(64),
    bindings: [],
    pending: []
  }),
  externalAdmit: (options: {
    conversationKey: string;
    role: string;
    workspace: string;
    rebind: boolean;
  }) => ({
    revision: "b".repeat(64),
    rebound: options.rebind,
    binding: {
      bindingId: "00000000-0000-4000-8000-000000000001",
      conversationKey: options.conversationKey,
      role: options.role,
      workspace: options.workspace,
      workspaceLabel: "proj",
      session: "session_12345678",
      admittedAt: "2026-12-01T00:00:00.000Z",
      expiresAt: "2026-12-01T12:00:00.000Z",
      admittedBy: "cli"
    }
  }),
  externalRevoke: () => ({
    revision: "c".repeat(64),
    revoked: true
  })
};

test("gateway external CLI rejects missing/unsupported subcommands and invalid flags", () => {
  assert.throws(
    () => dispatchGatewayCommand("external", [], stubBackend),
    /requires one of: list, admit, or revoke/u
  );
  assert.throws(
    () => dispatchGatewayCommand("external", ["unknown"], stubBackend),
    /unsupported gateway external subcommand/iu
  );
  assert.throws(
    () => dispatchGatewayCommand("external", ["list", "extra"], stubBackend),
    ConfigError
  );
  assert.throws(
    () =>
      dispatchGatewayCommand(
        "external",
        ["admit", "--conversation", DIGEST, "--role", "orchestrator"],
        stubBackend
      ),
    ConfigError
  );
  assert.throws(
    () =>
      dispatchGatewayCommand(
        "external",
        ["admit", "--conversation", DIGEST, "--workspace", "/tmp/p"],
        stubBackend
      ),
    ConfigError
  );
  assert.throws(
    () =>
      dispatchGatewayCommand(
        "external",
        [
          "admit",
          "--conversation",
          DIGEST,
          "--role",
          "orchestrator",
          "--workspace"
        ],
        stubBackend
      ),
    ConfigError
  );
  assert.throws(
    () =>
      dispatchGatewayCommand(
        "external",
        [
          "admit",
          "--conversation",
          DIGEST,
          "--role",
          "orchestrator",
          "--workspace",
          "/tmp/p",
          "--unknown"
        ],
        stubBackend
      ),
    ConfigError
  );
  assert.throws(
    () =>
      dispatchGatewayCommand(
        "external",
        [
          "revoke",
          "--conversation",
          DIGEST,
          "--role",
          "orchestrator",
          "--rebind"
        ],
        stubBackend
      ),
    ConfigError
  );
  assert.throws(
    () =>
      dispatchGatewayCommand(
        "external",
        [
          "revoke",
          "--conversation",
          DIGEST,
          "--role",
          "orchestrator",
          "--workspace",
          "/tmp/p"
        ],
        stubBackend
      ),
    ConfigError
  );
});

test("gateway external CLI admits without --rebind by default", async () => {
  let seenRebind: boolean | undefined;
  const code = await dispatchGatewayCommand(
    "external",
    [
      "admit",
      "--conversation",
      DIGEST,
      "--role",
      "orchestrator",
      "--workspace",
      "/tmp/proj"
    ],
    {
      ...stubBackend,
      externalAdmit: (options) => {
        seenRebind = options.rebind;
        return stubBackend.externalAdmit(options);
      }
    }
  );
  assert.equal(code, 0);
  assert.equal(seenRebind, false);
});
