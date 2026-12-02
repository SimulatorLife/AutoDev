import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  chatgptGoalSetInputSchema,
  chatgptGoalUpdateInputSchema,
  createChatgptGoalStore
} from "../src/mcp/chatgpt-goals.ts";
import { tryAcquireRuntimeDirectoryLease } from "../src/shared/runtime-directory-lease.ts";

const CONVERSATION_A = "1234567890abcdef12345678";
const CONVERSATION_B = "abcdef1234567890abcdef12";
const WORKSPACE_A = "/projects/alpha";
const WORKSPACE_B = "/projects/beta";
const BINDING_A = {
  conversationKey: CONVERSATION_A,
  workspace: WORKSPACE_A,
  role: "orchestrator",
  session: "session-alpha"
};
const BINDING_B = {
  ...BINDING_A,
  conversationKey: CONVERSATION_B,
  session: "session-beta"
};

const setInput = chatgptGoalSetInputSchema.parse({
  expectedRevision: 0,
  idempotencyKey: "set-goal-key-000001",
  title: "Implement the API",
  description: "Add the scoped lifecycle",
  progressSummary: "Started",
  progressPercent: 10,
  evidence: ["Unit test plan recorded"]
});

test("durable goal lifecycle is conversation-and-workspace scoped and revision-idempotent", () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-chatgpt-goals-")
  );
  const directory = path.join(root.path, "goals");
  const store = createChatgptGoalStore(directory);
  assert.deepEqual(store.get(BINDING_A), {
    status: "empty",
    revision: 0,
    goal: null
  });

  const set = store.set(BINDING_A, setInput);
  assert.equal(set.status, "set");
  assert.equal(set.revision, 1);
  assert.match(set.goalId ?? "", /^[0-9a-f-]{36}$/u);
  assert.deepEqual(store.set(BINDING_A, setInput), set);
  assert.throws(
    () =>
      store.set(BINDING_A, {
        ...setInput,
        title: "Different request"
      }),
    /idempotency key cannot be reused/u
  );

  const updateInput = chatgptGoalUpdateInputSchema.parse({
    expectedRevision: 1,
    idempotencyKey: "update-goal-key-0001",
    status: "blocked",
    progressPercent: 40,
    progressSummary: "Waiting for approval",
    evidence: ["Approval requested"],
    continuationRequest: "requested"
  });
  const updated = store.update(BINDING_A, updateInput);
  assert.deepEqual(store.update(BINDING_A, updateInput), updated);
  assert.equal(updated.revision, 2);

  const restarted = createChatgptGoalStore(directory);
  const persisted = restarted.get(BINDING_A);
  assert.equal(persisted.status, "set");
  assert.equal(persisted.revision, 2);
  assert.equal(persisted.goal?.status, "blocked");
  assert.equal(persisted.goal?.progressPercent, 40);
  assert.deepEqual(persisted.goal?.evidence, ["Approval requested"]);
  assert.equal(persisted.goal?.continuationRequest, "not_requested");
  assert.deepEqual(persisted.goal?.budget, {
    maxContinuations: 20,
    maxWallTimeMinutes: 120,
    maxNoProgressContinuations: 3
  });

  assert.throws(
    () =>
      restarted.update(BINDING_A, {
        ...updateInput,
        idempotencyKey: "stale-update-key-0001"
      }),
    /revision changed/u
  );
  assert.deepEqual(restarted.get(BINDING_B), {
    status: "empty",
    revision: 0,
    goal: null
  });
  assert.deepEqual(restarted.get({ ...BINDING_A, workspace: WORKSPACE_B }), {
    status: "empty",
    revision: 0,
    goal: null
  });

  for (const binding of [
    { ...BINDING_A, role: "worker" },
    { ...BINDING_A, session: "session-rebound" }
  ]) {
    assert.equal(restarted.get(binding).goal, null);
    assert.throws(
      () => restarted.update(binding, updateInput),
      /revision changed/u
    );
  }
  assert.equal(
    chatgptGoalUpdateInputSchema.safeParse({
      expectedRevision: 2,
      idempotencyKey: "completion-key-00001",
      status: "completed"
    }).success,
    false
  );

  const clearInput = {
    expectedRevision: 2,
    idempotencyKey: "clear-goal-key-000001"
  };
  const cleared = restarted.clear(BINDING_A, clearInput);
  assert.deepEqual(restarted.clear(BINDING_A, clearInput), cleared);
  assert.deepEqual(restarted.get(BINDING_A), {
    status: "empty",
    revision: 3,
    goal: null
  });
  assert.deepEqual(restarted.set(BINDING_A, setInput), set);

  const records = readdirSync(directory).filter((entry) =>
    entry.endsWith(".json")
  );
  assert.equal(records.length, 1);
  const stored = readFileSync(path.join(directory, records[0]!), "utf8");
  assert.equal(stored.includes(CONVERSATION_A), false);
  assert.equal(stored.includes(WORKSPACE_A), false);
  assert.equal(stored.includes("Implement the API"), false);
  assert.equal(stored.includes("Approval requested"), false);
});

test("goal checkpoints, finite budgets and completion requests preserve stop invariants", () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-goal-completion-")
  );
  const store = createChatgptGoalStore(path.join(root.path, "goals"));
  store.set(BINDING_A, chatgptGoalSetInputSchema.parse({
    ...setInput,
    acceptanceCriteria: ["Regression suite passes"],
    remainingWork: ["Run the regression suite"],
    budget: {
      maxContinuations: 6,
      maxWallTimeMinutes: 30,
      maxNoProgressContinuations: 2
    },
    continuationRequest: "requested"
  }));
  const update = (revision: number, key: string, patch: Record<string, unknown>) =>
    store.update(BINDING_A, chatgptGoalUpdateInputSchema.parse({
      expectedRevision: revision,
      idempotencyKey: key,
      ...patch
    }));
  assert.throws(
    () => update(1, "unfinished-goal-0001", { status: "completion_requested" }),
    /remaining work/u
  );
  update(1, "pause-goal-key-0001", { status: "paused" });
  assert.equal(store.get(BINDING_A).goal?.continuationRequest, "not_requested");
  update(2, "paused-request-0001", { continuationRequest: "requested" });
  assert.equal(store.get(BINDING_A).goal?.continuationRequest, "not_requested");
  update(3, "resume-goal-key-0001", { status: "open", continuationRequest: "requested" });
  assert.equal(store.get(BINDING_A).goal?.continuationRequest, "requested");
  update(4, "complete-goal-key-0001", {
    status: "completion_requested",
    evidence: ["Caller reports regression passed"],
    remainingWork: []
  });
  for (const [key, patch] of [
    ["remove-evidence-0001", { evidence: [] }],
    ["remove-criteria-0001", { acceptanceCriteria: [] }],
    ["add-unfinished-0001", { remainingWork: ["Fix a failing check"] }]
  ] as const) {
    assert.throws(() => update(5, key, patch), /Completion/u);
    assert.equal(store.get(BINDING_A).revision, 5);
  }
  const restarted = createChatgptGoalStore(path.join(root.path, "goals"));
  const current = restarted.get(BINDING_A).goal;
  assert.equal(current?.status, "completion_requested");
  assert.equal(current?.continuationRequest, "not_requested");
  assert.deepEqual(current?.budget, {
    maxContinuations: 6,
    maxWallTimeMinutes: 30,
    maxNoProgressContinuations: 2
  });
  assert.deepEqual(current?.acceptanceCriteria, ["Regression suite passes"]);
  assert.deepEqual(current?.remainingWork, []);
  assert.equal(chatgptGoalUpdateInputSchema.safeParse({
    expectedRevision: 5,
    idempotencyKey: "change-budget-0001",
    budget: { maxContinuations: 100 }
  }).success, false);
  assert.equal(chatgptGoalSetInputSchema.safeParse({
    ...setInput,
    budget: { maxContinuations: 101 }
  }).success, false);
});

test("legacy goal records retain idempotency and normalize stopped requests", () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-goal-upgrade-")
  );
  const directory = path.join(root.path, "goals");
  const store = createChatgptGoalStore(directory);
  const original = store.set(BINDING_A, setInput);
  const filename = readdirSync(directory).find((entry) => entry.endsWith(".json"));
  assert.ok(filename);
  const file = path.join(directory, filename);
  const legacy = JSON.parse(readFileSync(file, "utf8"));
  delete legacy.goal.acceptanceCriteria;
  delete legacy.goal.remainingWork;
  delete legacy.goal.budget;
  legacy.goal.status = "blocked";
  legacy.goal.continuationRequest = "requested";
  writeFileSync(file, JSON.stringify(legacy));

  const reopened = createChatgptGoalStore(directory);
  const goal = reopened.get(BINDING_A).goal;
  assert.equal(goal?.status, "blocked");
  assert.equal(goal?.continuationRequest, "not_requested");
  assert.deepEqual(goal?.acceptanceCriteria, []);
  assert.deepEqual(goal?.remainingWork, []);
  assert.deepEqual(goal?.budget, {
    maxContinuations: 20,
    maxWallTimeMinutes: 120,
    maxNoProgressContinuations: 3
  });
  assert.deepEqual(reopened.set(BINDING_A, setInput), original);
  assert.equal(reopened.get(BINDING_A).revision, 1);
});

test("goal writes respect the live lease and recover after a writer exits", () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-goal-lease-")
  );
  const directory = path.join(root.path, "goals");
  mkdirSync(directory, { mode: 0o700 });
  const store = createChatgptGoalStore(directory);
  const descriptor = tryAcquireRuntimeDirectoryLease(directory, "exclusive");
  assert.notEqual(descriptor, null);
  if (descriptor === null) throw new Error("Expected lease");
  try {
    assert.throws(() => store.set(BINDING_A, setInput), /goal store is busy/u);
    assert.equal(store.get(BINDING_A).revision, 0);
  } finally {
    closeSync(descriptor);
  }

  // Exit while holding the kernel lease without running a release callback.
  // No real service processes or operator state are touched.
  const leaseModule = new URL(
    "../src/shared/runtime-directory-lease.ts",
    import.meta.url
  ).href;
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { tryAcquireRuntimeDirectoryLease } from ${JSON.stringify(leaseModule)};
      if (tryAcquireRuntimeDirectoryLease(process.argv[1], "exclusive") === null) process.exit(1);
      process.exit(0);`,
      directory
    ],
    { encoding: "utf8", timeout: 10_000 }
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(store.set(BINDING_A, setInput).revision, 1);
});

test("an unsettled older goal writer sentinel is not silently removed", () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-goal-legacy-lock-")
  );
  const directory = path.join(root.path, "goals");
  mkdirSync(directory, { mode: 0o700 });
  mkdirSync(path.join(directory, ".write.lock"), { mode: 0o700 });
  const store = createChatgptGoalStore(directory);
  assert.throws(
    () => store.set(BINDING_A, setInput),
    /prior goal writer lock is unsettled/u
  );
  assert.equal(store.get(BINDING_A).revision, 0);
  assert.ok(readdirSync(directory).includes(".write.lock"));
});

test("goal inputs reject unbounded progress, evidence, status, and empty updates", () => {
  assert.equal(
    chatgptGoalSetInputSchema.safeParse({
      expectedRevision: 0,
      idempotencyKey: "bounded-test-key-0001",
      title: "A goal",
      progressPercent: 101
    }).success,
    false
  );
  assert.equal(
    chatgptGoalSetInputSchema.safeParse({
      expectedRevision: 0,
      idempotencyKey: "bounded-test-key-0001",
      title: "A goal",
      status: "running"
    }).success,
    false
  );
  assert.equal(
    chatgptGoalSetInputSchema.safeParse({
      expectedRevision: 0,
      idempotencyKey: "bounded-test-key-0001",
      title: "A goal",
      evidence: [
        "evidence",
        "evidence",
        "evidence",
        "evidence",
        "evidence",
        "evidence",
        "evidence",
        "evidence",
        "evidence"
      ]
    }).success,
    false
  );
  assert.equal(
    chatgptGoalUpdateInputSchema.safeParse({
      expectedRevision: 0,
      idempotencyKey: "bounded-test-key-0001"
    }).success,
    false
  );
});
