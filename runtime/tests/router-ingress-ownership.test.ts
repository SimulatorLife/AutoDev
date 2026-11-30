import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  ensureIngressControlSecret,
  ingressControlSocketPath,
  ingressSocketDirectory,
  readIngressControlSecret
} from "../src/platform/install-state.ts";
import { waitForProbe } from "../src/platform/wait-for-probe.ts";
import { queryIngressStatus } from "../src/shared/router-ingress-client.ts";

const ingressEntry = fileURLToPath(
  new URL("../src/router/ingress-main.ts", import.meta.url)
);

function ingressEnvironment(home: string) {
  return {
    HOME: home,
    CODEX_HOME: home,
    CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
    CODEX_MODEL_ROUTER_PORT: "0",
    AUTODEV_ROUTER_RELEASES_DIRECTORY: home,
    AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET: ingressControlSocketPath(home),
    AUTODEV_XACPX_ORCHESTRATION_SOCKET: path.join(home, "xacpx.sock")
  };
}

async function stopIngress(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill(signal);
  const force = setTimeout(() => child.kill("SIGKILL"), 3000);
  try {
    await exited;
  } finally {
    clearTimeout(force);
  }
}

test(
  "live secret rotation preserves socket ownership and survives an ingress crash",
  { timeout: 30_000 },
  async (t) => {
    const home = await mkdtemp("/tmp/adi-owner-");
    t.after(() => rm(home, { recursive: true, force: true }));
    const initial = await ensureIngressControlSecret(home);
    const environment = ingressEnvironment(home);
    const controlSocket = environment.AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET;
    const sockets = [
      controlSocket,
      path.join(ingressSocketDirectory(home), "shared-state.sock"),
      environment.AUTODEV_XACPX_ORCHESTRATION_SOCKET
    ];
    const start = () =>
      spawn(process.execPath, [ingressEntry], {
        env: environment,
        stdio: "ignore"
      });
    const observe = (controlToken: string) =>
      waitForProbe(
        {
          sleep: delay,
          probe: async () =>
            (await queryIngressStatus(controlSocket, controlToken, 1000)) !== null
        },
        7500
      );

    const owner = start();
    try {
      assert.ok(await observe(initial.token), "the ingress acquired its control socket");
      const original = await Promise.all(sockets.map((socket) => stat(socket)));
      const contender = spawnSync(process.execPath, [ingressEntry], {
        env: environment,
        encoding: "utf8",
        timeout: 4000
      });
      const occupied = await Promise.all(sockets.map((socket) => stat(socket)));
      assert.deepEqual(
        occupied.map(({ ino }) => ino),
        original.map(({ ino }) => ino),
        "the rejected process leaves all live socket identities intact"
      );
      assert.ifError(contender.error);
      assert.equal(contender.status, 1, contender.stderr);
      assert.match(contender.stderr, /socket already has an owner/u);
      assert.ok(await queryIngressStatus(controlSocket, initial.token));

      const rotated = await ensureIngressControlSecret(home, { rotate: true });
      assert.equal(rotated.rotated, true);
      assert.notEqual(rotated.token, initial.token);
      assert.equal(await queryIngressStatus(controlSocket, initial.token), null);
      assert.ok(await queryIngressStatus(controlSocket, rotated.token));
      assert.deepEqual(
        (await Promise.all(sockets.map((socket) => stat(socket)))).map(({ ino }) => ino),
        original.map(({ ino }) => ino),
        "rotation leaves the serving ingress and its sockets in place"
      );

      await stopIngress(owner, "SIGKILL");
      for (const socket of sockets) {
        assert.ok((await stat(socket)).isSocket(), "forced exit leaves a socket");
      }

      const replacement = start();
      try {
        assert.ok(await observe(rotated.token), "the replacement accepts the persisted token");
        assert.equal(await queryIngressStatus(controlSocket, initial.token), null);
        for (const socket of sockets) {
          assert.ok((await stat(socket)).isSocket());
        }
      } finally {
        await stopIngress(replacement, "SIGTERM");
      }
      for (const socket of sockets) {
        await assert.rejects(stat(socket), { code: "ENOENT" });
      }
    } finally {
      await stopIngress(owner, "SIGTERM");
    }
  }
);

test("a busy external XACPX socket is preserved when ingress startup rolls back", async (t) => {
  const home = await mkdtemp("/tmp/adi-owner-");
  t.after(() => rm(home, { recursive: true, force: true }));
  await ensureIngressControlSecret(home);
  const environment = ingressEnvironment(home);
  const xacpxSocket = environment.AUTODEV_XACPX_ORCHESTRATION_SOCKET;
  const external = createServer();
  external.listen(xacpxSocket);
  await once(external, "listening");
  try {
    const original = await stat(xacpxSocket);
    const failed = spawnSync(process.execPath, [ingressEntry], {
      env: environment,
      encoding: "utf8",
      timeout: 4000
    });
    assert.ifError(failed.error);
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /socket already has a listener/u);
    assert.equal((await stat(xacpxSocket)).ino, original.ino);
    await assert.rejects(stat(environment.AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET), {
      code: "ENOENT"
    });
    const sharedStateSocket = path.join(ingressSocketDirectory(home), "shared-state.sock");
    await assert.rejects(stat(sharedStateSocket), {
      code: "ENOENT"
    });
  } finally {
    external.close();
    await once(external, "close");
  }
});

test("offline rotation refuses to replace the secret of a listener without the socket lock", async (t) => {
  const home = await mkdtemp("/tmp/adi-owner-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const initial = await ensureIngressControlSecret(home);
  const socket = ingressControlSocketPath(home);
  const external = createServer((connection) => connection.end());
  external.listen(socket);
  await once(external, "listening");
  try {
    await assert.rejects(
      ensureIngressControlSecret(home, { rotate: true }),
      /socket already has a listener/u
    );
    assert.equal(readIngressControlSecret(home), initial.token);
    assert.ok((await stat(socket)).isSocket());
  } finally {
    external.close();
    await once(external, "close");
  }
});
