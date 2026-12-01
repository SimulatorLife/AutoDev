import assert from "node:assert/strict";
import test from "node:test";

import {
  CommandProcessLedger,
  CommandProcessTree,
  parseCommandProcessSnapshot,
  type ProcessRecord
} from "../src/mcp/command-process-tree.ts";

const BROKER = "10 1 10 S broker-start";
const ROOT = "20 10 20 S root-start";

function snapshot(...rows: string[]) {
  return parseCommandProcessSnapshot([BROKER, ...rows].join("\n"), 10);
}

test("a malformed or incomplete process snapshot cannot prove cleanup", () => {
  assert.throws(() => snapshot("invalid row"), /Invalid host process snapshot/u);
  assert.throws(() => snapshot(ROOT, ROOT), /Invalid host process snapshot/u);
  assert.throws(
    () => parseCommandProcessSnapshot(ROOT, 10),
    /Host process snapshot is unavailable/u
  );
});

test("zombie ancestry and reparented descendants remain discoverable without signaling zombies", () => {
  const ledger = new CommandProcessLedger();
  const first = ledger.observe(
    snapshot(ROOT, "21 20 21 Z zombie-start", "22 21 22 S child-start"),
    20,
    10,
    false
  );
  assert.deepEqual(first.map((node) => node.pid), [20, 22]);
  assert.equal(first[1]?.depth, 2);
  const later = ledger.observe(
    snapshot("22 1 22 S child-start", "23 22 23 S grandchild-start"),
    20,
    10,
    true
  );
  assert.deepEqual(later.map((node) => node.pid), [22, 23]);
});

test("an anchored independent root group recovers previously unobserved orphans", () => {
  const ledger = new CommandProcessLedger();
  ledger.observe(snapshot(ROOT, "21 20 20 S child-start"), 20, 10, false);
  const later = ledger.observe(
    snapshot(
      "21 1 20 S child-start",
      "22 1 20 S orphan-start",
      "23 22 23 S detached-start",
      "99 1 99 S unrelated-start"
    ),
    20,
    10,
    true
  );
  assert.deepEqual(later.map((node) => node.pid), [21, 22, 23]);
});

test("a disappeared group or reused PID cannot establish new ownership", () => {
  const ledger = new CommandProcessLedger();
  ledger.observe(snapshot(ROOT, "21 20 20 S child-start"), 20, 10, false);
  assert.deepEqual(ledger.observe(snapshot(), 20, 10, true), []);
  assert.deepEqual(
    ledger.observe(
      snapshot("20 1 20 S unrelated-root", "21 20 20 S reused-pid"),
      20,
      10,
      true
    ),
    []
  );
  const reused = new CommandProcessLedger();
  reused.observe(snapshot(ROOT, "21 20 21 S child-start"), 20, 10, false);
  assert.deepEqual(
    reused.observe(snapshot("21 1 21 S reused-pid"), 20, 10, true),
    []
  );
});

function cleanupFixture() {
  const root = process.pid + 100;
  const child = root + 1;
  const unrelated = root + 2;
  const record = (parent: number, group: number, started: string): ProcessRecord => ({
    parent, group, started, state: "S"
  });
  const processes = new Map([
    [process.pid, record(1, process.pid, "broker")],
    [root, record(process.pid, root, "root")],
    [child, record(root, child, "child")],
    [unrelated, record(1, unrelated, "unrelated")]
  ]);
  const signals: [number, NodeJS.Signals][] = [];
  let time = 0;
  let snapshots = 0;
  let onPause = () => { time += 6_000; };
  let onSnapshot = () => {};
  const tree = new CommandProcessTree(root, {
    snapshot: async () => {
      snapshots++;
      onSnapshot();
      return new Map(processes);
    },
    signal: (pid, signal) => {
      signals.push([pid, signal]);
      if (signal === "SIGKILL") processes.delete(pid);
    },
    now: () => time,
    pause: async () => { onPause(); }
  });
  return {
    tree, root, child, unrelated, processes, signals,
    snapshots: () => snapshots,
    setPause: (callback: () => void) => { onPause = callback; },
    setSnapshot: (callback: () => void) => { onSnapshot = callback; },
    exhaustBudget: () => { time += 6_000; },
    record
  };
}

test("cleanup budget exhaustion still terminates freshly verified frozen descendants", async () => {
  const fixture = cleanupFixture();
  await assert.rejects(fixture.tree.terminate(), /observation budget/u);
  assert.deepEqual(fixture.signals, [
    [fixture.root, "SIGSTOP"],
    [fixture.child, "SIGSTOP"],
    [fixture.child, "SIGKILL"],
    [fixture.root, "SIGKILL"]
  ]);
  assert.equal(fixture.processes.has(fixture.root), false);
  assert.equal(fixture.processes.has(fixture.child), false);
  assert.equal(fixture.processes.has(fixture.unrelated), true);
  assert.equal(fixture.snapshots(), 3);
});

test("emergency cleanup never signals a reused frozen PID", async () => {
  const fixture = cleanupFixture();
  fixture.setPause(() => {
    fixture.processes.delete(fixture.root);
    fixture.processes.set(
      fixture.child, fixture.record(1, fixture.child, "replacement")
    );
    fixture.tree.markRootExited();
    fixture.exhaustBudget();
  });
  await assert.rejects(fixture.tree.terminate(), /observation budget/u);
  assert.deepEqual(fixture.signals, [
    [fixture.root, "SIGSTOP"],
    [fixture.child, "SIGSTOP"]
  ]);
  assert.equal(fixture.processes.get(fixture.child)?.started, "replacement");
});

test("a failed emergency snapshot retains uncertainty without signaling stale PIDs", async () => {
  const fixture = cleanupFixture();
  fixture.setSnapshot(() => {
    if (fixture.snapshots() > 1) throw new Error("host observation unavailable");
  });
  await assert.rejects(fixture.tree.terminate(), /observation budget/u);
  assert.deepEqual(fixture.signals, [
    [fixture.root, "SIGSTOP"],
    [fixture.child, "SIGSTOP"]
  ]);
  assert.equal(fixture.snapshots(), 2);
});


test("cleanup verifies a slow-to-exit process beyond the initial freeze rounds", async () => {
  const root = process.pid + 100;
  const unrelated = root + 1;
  const processes = new Map<number, ProcessRecord>([
    [process.pid, { parent: 1, group: process.pid, state: "S", started: "broker" }],
    [root, { parent: process.pid, group: root, state: "S", started: "root" }],
    [unrelated, { parent: 1, group: unrelated, state: "S", started: "unrelated" }]
  ]);
  let time = 0;
  let killAt: number | undefined;
  const tree = new CommandProcessTree(root, {
    snapshot: async () => new Map(processes),
    signal: (pid, signal) => {
      assert.equal(pid, root);
      if (signal === "SIGKILL") killAt ??= time;
    },
    now: () => time,
    pause: async (milliseconds) => {
      time += milliseconds;
      if (killAt !== undefined && time - killAt >= 500) processes.delete(root);
    }
  });
  await tree.terminate();
  assert.equal(tree.hasObservedRoot, true);
  assert.equal(processes.has(root), false);
  assert.equal(processes.has(unrelated), true);
  assert.ok(time >= 500 && time < 5_000);
});

test("in-flight snapshot preserves root ownership evidence after child exit", async () => {
  const root = process.pid + 100;
  const pending = Promise.withResolvers<Map<number, ProcessRecord>>();
  const tree = new CommandProcessTree(root, {
    snapshot: () => pending.promise,
    signal: () => assert.fail("observation must not signal"),
    now: () => 0,
    pause: async () => {}
  });
  const observing = tree.observe();
  tree.markRootExited();
  pending.resolve(new Map([
    [process.pid, { parent: 1, group: process.pid, state: "S", started: "broker" }],
    [root, { parent: process.pid, group: root, state: "Z", started: "root" }]
  ]));
  assert.deepEqual(await observing, []);
  assert.equal(tree.hasObservedRoot, true);
});
