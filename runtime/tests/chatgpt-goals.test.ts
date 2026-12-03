import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
  CONTINUATION_PROMPT_PREFIX,
  createChatgptGoalStore,
  evaluateGoalVerification,
  parseChatgptGoalCommand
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

test("ambiguous continuation requires operator reconciliation after restart", () => {
  using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-settlement-"));
  const directory = path.join(root.path, "goals");
  const store = createChatgptGoalStore(directory);
  const goal = store.set(BINDING_A, setInput);
  const context = {
    expectedRevision: goal.revision,
    mode: "user_confirmed",
    transportState: "user_confirmed_only"
  } as const;
  const attempt = store.beginContinuationDispatch(BINDING_A, context);
  assert.equal(attempt.dispatched, true);
  if (!attempt.dispatched) return;
  const settle = (outcome: "claimed" | "ambiguous" | "acknowledged") =>
    store.settleContinuationDispatch(BINDING_A, { dispatchId: attempt.dispatchId, outcome });

  assert.deepEqual(settle("acknowledged"), { settled: false, status: "pending" });
  assert.equal(settle("claimed").settled, true);
  assert.equal(settle("ambiguous").settled, true);
  assert.deepEqual(settle("acknowledged"), { settled: false, status: "ambiguous" });

  const restarted = createChatgptGoalStore(directory);
  assert.partialDeepStrictEqual(restarted.beginContinuationDispatch(BINDING_A, context), {
    dispatched: false,
    requiresReconciliation: true
  });
  const [entry] = restarted.listOperatorGoals();
  assert.ok(entry);
  const reconciled = restarted.applyOperatorAction({
    action: "reconcile_ambiguous",
    recordKey: entry.recordKey,
    expectedRevision: goal.revision,
    dispatchId: attempt.dispatchId,
    outcome: "cancelled"
  });
  assert.equal(reconciled.revision, goal.revision + 1);
  assert.equal(restarted.get(BINDING_A).goal?.inFlightDispatch, null);
  assert.equal(restarted.get(BINDING_A).goal?.recentDispatches.at(-1)?.status, "cancelled");

  const next = restarted.beginContinuationDispatch(BINDING_A, {
    ...context,
    expectedRevision: reconciled.revision
  });
  assert.equal(next.dispatched, true);
  if (!next.dispatched) return;
  assert.equal(
    restarted.settleContinuationDispatch(BINDING_A, {
      dispatchId: next.dispatchId,
      outcome: "claimed"
    }).settled,
    true
  );
  const paused = restarted.applyOperatorAction({
    action: "pause",
    recordKey: entry.recordKey,
    expectedRevision: reconciled.revision
  });
  assert.equal(restarted.get(BINDING_A).goal?.inFlightDispatch?.status, "ambiguous");
  assert.throws(
    () => restarted.applyOperatorAction({
      action: "clear",
      recordKey: entry.recordKey,
      expectedRevision: paused.revision
    }),
    /Reconcile the continuation dispatch/u
  );
  assert.throws(
    () => restarted.clear(BINDING_A, {
      expectedRevision: paused.revision,
      idempotencyKey: "ambiguous-clear-0001"
    }),
    /Reconcile the continuation dispatch/u
  );
});

test("restart recovery fences an expired unclaimed dispatch and records its cancellation", () => {
  using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-expired-permit-"));
  const directory = path.join(root.path, "goals");
  const store = createChatgptGoalStore(directory);
  const now = Date.now();
  const { revision } = store.set(BINDING_A, setInput);
  const context = {
    expectedRevision: revision,
    mode: "user_confirmed",
    transportState: "user_confirmed_only",
    now
  } as const;
  const first = store.beginContinuationDispatch(BINDING_A, context);
  assert.ok(first.dispatched);
  const restarted = createChatgptGoalStore(directory);
  const expiry = now + 15 * 60_000;
  assert.deepEqual(
    restarted.settleContinuationDispatch(BINDING_A, {
      dispatchId: first.dispatchId,
      outcome: "claimed",
      now: expiry
    }),
    { settled: false, status: "cancelled" }
  );
  const expired = restarted.get(BINDING_A).goal;
  assert.equal(expired?.inFlightDispatch, null);
  assert.partialDeepStrictEqual(expired?.recentDispatches.at(-1), {
    dispatchId: first.dispatchId,
    status: "cancelled"
  });

  const replacement = restarted.beginContinuationDispatch(BINDING_A, {
    ...context,
    now: expiry
  });
  assert.ok(replacement.dispatched);
  assert.notEqual(replacement.dispatchId, first.dispatchId);
});

test("restart recovery exposes a lost claimed dispatch for operator reconciliation", () => {
  using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-expired-claim-"));
  const directory = path.join(root.path, "goals");
  const store = createChatgptGoalStore(directory);
  const now = Date.now();
  const { revision } = store.set(BINDING_A, setInput);
  const context = {
    expectedRevision: revision,
    mode: "user_confirmed",
    transportState: "user_confirmed_only",
    now
  } as const;
  const attempt = store.beginContinuationDispatch(BINDING_A, context);
  assert.ok(attempt.dispatched);
  const dispatchId = attempt.dispatchId;
  assert.equal(store.settleContinuationDispatch(BINDING_A, {
    dispatchId,
    outcome: "claimed",
    now: now + 1
  }).settled, true);

  const restarted = createChatgptGoalStore(directory);
  const beforeExpiry = now + 60_000;
  assert.partialDeepStrictEqual(restarted.beginContinuationDispatch(BINDING_A, {
    ...context,
    now: beforeExpiry
  }), { dispatched: false, waitReason: "dispatch_in_flight" });
  const expiry = beforeExpiry + 1;
  const [entry] = restarted.listOperatorGoals([], expiry);
  assert.ok(entry);
  assert.partialDeepStrictEqual(entry.goal.inFlightDispatch, { dispatchId, status: "ambiguous" });
  assert.equal(entry.goal.stopReason?.code, "transport_ambiguous");
  assert.throws(() => restarted.applyOperatorAction({
    action: "clear",
    expectedRevision: revision,
    recordKey: entry.recordKey
  }, expiry), /Reconcile the continuation dispatch/u);

  const reconciled = restarted.applyOperatorAction({
    action: "reconcile_ambiguous",
    expectedRevision: revision,
    recordKey: entry.recordKey,
    dispatchId,
    outcome: "cancelled"
  }, expiry);
  assert.equal(reconciled.revision, revision + 1);
  assert.equal(restarted.get(BINDING_A).goal?.inFlightDispatch, null);
});

test("a widget claim cannot submit after the goal's active wall-time budget", () => {
  using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-wall-budget-"));
  const store = createChatgptGoalStore(path.join(root.path, "goals"));
  const { revision } = store.set(BINDING_A, chatgptGoalSetInputSchema.parse({
    ...setInput,
    budget: { maxWallTimeMinutes: 1 }
  }));
  const goal = store.get(BINDING_A).goal;
  assert.ok(goal);
  const expiry = Date.parse(goal.createdAt) + 60_000;
  const attempt = store.beginContinuationDispatch(BINDING_A, {
    expectedRevision: revision,
    mode: "user_confirmed",
    transportState: "user_confirmed_only",
    now: expiry - 1
  });
  assert.ok(attempt.dispatched);
  assert.deepEqual(store.settleContinuationDispatch(BINDING_A, {
    dispatchId: attempt.dispatchId,
    outcome: "claimed",
    now: expiry
  }), { settled: false, status: "cancelled" });
  assert.equal(store.get(BINDING_A).goal?.status, "paused");
  assert.equal(store.get(BINDING_A).goal?.stopReason?.code, "budget_wall_time_exhausted");
});

test("no-progress budget compares checkpoints against the last dispatch", () => {
  using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-progress-baseline-"));
  const store = createChatgptGoalStore(path.join(root.path, "goals"));
  const { revision } = store.set(BINDING_A, chatgptGoalSetInputSchema.parse({
    ...setInput,
    remainingWork: ["Implement", "Verify"],
    budget: { maxNoProgressContinuations: 1 }
  }));
  const context = {
    mode: "user_confirmed",
    transportState: "user_confirmed_only"
  } as const;
  const first = store.beginContinuationDispatch(BINDING_A, { ...context, expectedRevision: revision });
  assert.ok(first.dispatched);
  assert.equal(store.settleContinuationDispatch(BINDING_A, {
    dispatchId: first.dispatchId,
    outcome: "claimed"
  }).settled, true);
  assert.equal(store.settleContinuationDispatch(BINDING_A, {
    dispatchId: first.dispatchId,
    outcome: "acknowledged"
  }).settled, true);
  const updated = store.update(BINDING_A, {
    expectedRevision: revision,
    idempotencyKey: "first-progress-update",
    remainingWork: ["Verify"]
  });
  const second = store.beginContinuationDispatch(BINDING_A, {
    ...context,
    expectedRevision: updated.revision
  });
  assert.ok(second.dispatched);
  assert.equal(store.settleContinuationDispatch(BINDING_A, {
    dispatchId: second.dispatchId,
    outcome: "claimed"
  }).settled, true);
  assert.equal(store.settleContinuationDispatch(BINDING_A, {
    dispatchId: second.dispatchId,
    outcome: "acknowledged"
  }).settled, true);
  assert.partialDeepStrictEqual(
    store.beginContinuationDispatch(BINDING_A, { ...context, expectedRevision: updated.revision }),
    { dispatched: false, stopped: true, stopReason: { code: "budget_no_progress_exhausted" } }
  );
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

  const sensitiveFragments = [
    "Implement the API",
    "Add the scoped lifecycle",
    "Waiting for approval",
    "Approval requested",
    set.goalId ?? "",
    WORKSPACE_A,
    "session-alpha",
    CONVERSATION_A
  ];
  const assertNoCrossBindingDisclosure = (operation: () => unknown) => {
    assert.throws(operation, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /different role, workspace, or session binding/u
      );
      for (const fragment of sensitiveFragments) {
        assert.equal(error.message.includes(fragment), false);
      }
      return true;
    });
  };

  for (const binding of [
    { ...BINDING_A, workspace: WORKSPACE_B },
    { ...BINDING_A, role: "worker" },
    { ...BINDING_A, session: "session-rebound" },
    {
      conversationKey: CONVERSATION_A,
      role: "worker",
      workspace: WORKSPACE_B,
      session: "session-other"
    }
  ]) {
    assertNoCrossBindingDisclosure(() => restarted.get(binding));
    assertNoCrossBindingDisclosure(() => restarted.set(binding, setInput));
    assertNoCrossBindingDisclosure(() =>
      restarted.set(binding, {
        ...setInput,
        expectedRevision: 0,
        idempotencyKey: `other-set-${binding.role}-${binding.session}`
      })
    );
    assertNoCrossBindingDisclosure(() => restarted.update(binding, updateInput));
    assertNoCrossBindingDisclosure(() =>
      restarted.clear(binding, {
        expectedRevision: 2,
        idempotencyKey: `other-clear-${binding.role}-${binding.session}`
      })
    );
  }
  assert.equal(restarted.get(BINDING_A).revision, 2);
  assert.equal(restarted.get(BINDING_A).goal?.status, "blocked");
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

  // After clearing, another binding in the same conversation sees the cleared
  // revision, cannot replay the prior binding's receipt, and can own a new goal.
  const reboundBinding = {
    conversationKey: CONVERSATION_A,
    role: "worker",
    workspace: WORKSPACE_B,
    session: "session-rebound"
  };
  assert.deepEqual(restarted.get(reboundBinding), {
    status: "empty",
    revision: 3,
    goal: null
  });
  assert.throws(
    () => restarted.set(reboundBinding, setInput),
    /revision changed; expected 3/u
  );
  const reboundSet = restarted.set(
    reboundBinding,
    chatgptGoalSetInputSchema.parse({
      expectedRevision: 3,
      idempotencyKey: "rebound-set-key-0001",
      title: "Second workspace objective",
      evidence: ["Workspace switched"]
    })
  );
  assert.equal(reboundSet.status, "set");
  assert.equal(reboundSet.revision, 4);
  const afterReboundRestart = createChatgptGoalStore(directory);
  assert.equal(
    afterReboundRestart.get(reboundBinding).goal?.title,
    "Second workspace objective"
  );
  assert.throws(
    () => afterReboundRestart.get(BINDING_A),
    /different role, workspace, or session binding/u
  );
  assert.throws(
    () => afterReboundRestart.clear(BINDING_A, {
      expectedRevision: 4,
      idempotencyKey: "stale-owner-clear-01"
    }),
    /different role, workspace, or session binding/u
  );
  afterReboundRestart.clear(reboundBinding, {
    expectedRevision: 4,
    idempotencyKey: "rebound-clear-key-01"
  });

  // Independent conversation remains unaffected and can hold its own active goal.
  const setB = afterReboundRestart.set(
    BINDING_B,
    chatgptGoalSetInputSchema.parse({
      expectedRevision: 0,
      idempotencyKey: "conv-b-set-key-00001",
      title: "Independent conversation B goal"
    })
  );
  assert.equal(setB.revision, 1);
  assert.equal(
    afterReboundRestart.get(BINDING_B).goal?.title,
    "Independent conversation B goal"
  );
  assert.deepEqual(afterReboundRestart.get(BINDING_A), {
    status: "empty",
    revision: 5,
    goal: null
  });

  const records = readdirSync(directory).filter((entry) =>
    entry.endsWith(".json")
  );
  assert.equal(records.length, 2);
  for (const recordFile of records) {
    const stored = readFileSync(path.join(directory, recordFile), "utf8");
    assert.equal(stored.includes(CONVERSATION_A), false);
    assert.equal(stored.includes(WORKSPACE_A), false);
    assert.equal(stored.includes("Implement the API"), false);
    assert.equal(stored.includes("Approval requested"), false);
  }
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

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

const SORT_KEY = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort(SORT_KEY)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function v1ScopeDigest(binding: typeof BINDING_A): string {
  return sha256(
    canonicalJson([
      binding.conversationKey,
      binding.role,
      path.resolve(binding.workspace),
      binding.session
    ])
  );
}

function writePrivateV1Record(
  directory: string,
  binding: typeof BINDING_A,
  record: Record<string, unknown>
): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const digest = v1ScopeDigest(binding);
  const file = path.join(directory, `${digest}.json`);
  writeFileSync(
    file,
    JSON.stringify({ version: 1, scopeDigest: digest, ...record }),
    { mode: 0o600 }
  );
  return file;
}

test("active v1 records fail closed for non-owners until cleared by original owner", () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-goal-v1-active-")
  );
  const directory = path.join(root.path, "goals");
  const goalId = "11111111-1111-4111-8111-111111111111";
  const now = Date.now();
  const timestamp = new Date(now).toISOString();
  writePrivateV1Record(directory, BINDING_A, {
    revision: 1,
    goal: {
      id: goalId,
      title: "Secret v1 objective",
      description: "Legacy active work",
      status: "blocked",
      progressPercent: 25,
      progressSummary: "Waiting",
      evidence: ["Confidential v1 evidence"],
      continuationRequest: "requested",
      createdAt: timestamp,
      updatedAt: timestamp
    },
    receipts: [
      {
        idempotencyDigest: sha256(setInput.idempotencyKey),
        requestDigest: sha256(canonicalJson({ operation: "set", input: setInput })),
        response: { status: "set", revision: 1, goalId },
        expiresAt: now + 60_000
      }
    ]
  });

  const store = createChatgptGoalStore(directory);

  // Neither another binding in the same conversation nor another conversation
  // can read, mutate, or create a goal while an unattributable v1 goal is active.
  for (const other of [
    { ...BINDING_A, role: "worker" },
    { ...BINDING_A, workspace: WORKSPACE_B },
    { ...BINDING_A, session: "session-other" },
    BINDING_B
  ]) {
    for (const op of [
      () => store.get(other),
      () =>
        store.set(other, {
          ...setInput,
          idempotencyKey: `blocked-v1-set-${other.role}-${other.session}`
        }),
      () =>
        store.update(
          other,
          chatgptGoalUpdateInputSchema.parse({
            expectedRevision: 1,
            idempotencyKey: `blocked-v1-upd-${other.role}-${other.session}`,
            status: "paused"
          })
        ),
      () =>
        store.clear(other, {
          expectedRevision: 1,
          idempotencyKey: `blocked-v1-clr-${other.role}-${other.session}`
        })
    ]) {
      assert.throws(op, (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(
          error.message,
          /legacy v1 goal record cannot be attributed/u
        );
        assert.equal(error.message.includes("Secret v1 objective"), false);
        assert.equal(error.message.includes("Confidential v1 evidence"), false);
        assert.equal(error.message.includes(goalId), false);
        return true;
      });
    }
  }

  // Original owner can inspect, replay its committed receipt, and clear the v1 record,
  // but must clear before mutating or starting a new conversation-scoped goal.
  const owned = store.get(BINDING_A);
  assert.equal(owned.status, "set");
  assert.equal(owned.revision, 1);
  assert.equal(owned.goal?.title, "Secret v1 objective");
  assert.equal(owned.goal?.continuationRequest, "not_requested");
  assert.deepEqual(store.set(BINDING_A, setInput), {
    status: "set",
    revision: 1,
    goalId
  });
  assert.throws(
    () =>
      store.update(
        BINDING_A,
        chatgptGoalUpdateInputSchema.parse({
          expectedRevision: 1,
          idempotencyKey: "v1-owner-update-0001",
          progressPercent: 50
        })
      ),
    /legacy v1 goal record is active.*clear it/u
  );

  const clearInput = {
    expectedRevision: 1,
    idempotencyKey: "v1-owner-clear-00001"
  };
  const cleared = store.clear(BINDING_A, clearInput);
  assert.deepEqual(cleared, { status: "cleared", revision: 2, goalId });
  assert.deepEqual(store.clear(BINDING_A, clearInput), cleared);
  assert.deepEqual(store.set(BINDING_A, setInput), {
    status: "set",
    revision: 1,
    goalId
  });
  assert.deepEqual(store.get(BINDING_A), {
    status: "empty",
    revision: 2,
    goal: null
  });
  assert.throws(
    () =>
      store.set(BINDING_A, {
        ...setInput,
        expectedRevision: 0,
        idempotencyKey: "stale-after-v1-clear"
      }),
    /revision changed; expected 2/u
  );

  // Once cleared into a v1 tombstone, other conversations and bindings are unblocked.
  const restarted = createChatgptGoalStore(directory);
  assert.deepEqual(restarted.get(BINDING_B), {
    status: "empty",
    revision: 0,
    goal: null
  });
  assert.equal(
    restarted.set(
      BINDING_B,
      chatgptGoalSetInputSchema.parse({
        expectedRevision: 0,
        idempotencyKey: "conv-b-after-v1-0001",
        title: "Conversation B unblocked"
      })
    ).revision,
    1
  );
  const upgradedA = restarted.set(
    BINDING_A,
    chatgptGoalSetInputSchema.parse({
      expectedRevision: 2,
      idempotencyKey: "conv-a-upgraded-0001",
      title: "Conversation A v2 goal"
    })
  );
  assert.equal(upgradedA.revision, 3);
  assert.deepEqual(restarted.set(BINDING_A, setInput), {
    status: "set",
    revision: 1,
    goalId
  });
  assert.throws(
    () => restarted.get({ ...BINDING_A, role: "worker" }),
    /different role, workspace, or session binding/u
  );
});

test("cleared v1 tombstones preserve owner receipts and do not block other bindings", () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-goal-v1-tombstone-")
  );
  const directory = path.join(root.path, "goals");
  const goalId = "22222222-2222-4222-8222-222222222222";
  const now = Date.now();
  const clearInput = {
    expectedRevision: 1,
    idempotencyKey: "v1-tombstone-clear-1"
  };
  writePrivateV1Record(directory, BINDING_A, {
    revision: 2,
    goal: null,
    receipts: [
      {
        idempotencyDigest: sha256(clearInput.idempotencyKey),
        requestDigest: sha256(
          canonicalJson({ operation: "clear", input: clearInput })
        ),
        response: { status: "cleared", revision: 2, goalId },
        expiresAt: now + 60_000
      }
    ]
  });

  const store = createChatgptGoalStore(directory);
  assert.deepEqual(store.get(BINDING_A), {
    status: "empty",
    revision: 2,
    goal: null
  });
  assert.deepEqual(store.clear(BINDING_A, clearInput), {
    status: "cleared",
    revision: 2,
    goalId
  });
  assert.deepEqual(store.get(BINDING_B), {
    status: "empty",
    revision: 0,
    goal: null
  });

  // Another binding in the same conversation can create a v2 goal and exclude BINDING_A.
  const workerBinding = { ...BINDING_A, role: "worker" };
  assert.equal(
    store.set(
      workerBinding,
      chatgptGoalSetInputSchema.parse({
        expectedRevision: 0,
        idempotencyKey: "worker-v2-goal-00001",
        title: "Worker v2 goal"
      })
    ).revision,
    1
  );
  assert.throws(
    () => store.get(BINDING_A),
    /different role, workspace, or session binding/u
  );
});

test("multiple active v1 records can each be drained by their original owner", () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-goal-v1-multi-")
  );
  const directory = path.join(root.path, "goals");
  const timestamp = new Date().toISOString();
  writePrivateV1Record(directory, BINDING_A, {
    revision: 1,
    goal: {
      id: "33333333-3333-4333-8333-333333333333",
      title: "Owner A legacy goal",
      description: "",
      status: "open",
      progressPercent: 10,
      progressSummary: "",
      evidence: [],
      continuationRequest: "not_requested",
      createdAt: timestamp,
      updatedAt: timestamp
    },
    receipts: []
  });
  writePrivateV1Record(directory, BINDING_B, {
    revision: 1,
    goal: {
      id: "44444444-4444-4444-8444-444444444444",
      title: "Owner B legacy goal",
      description: "",
      status: "open",
      progressPercent: 20,
      progressSummary: "",
      evidence: [],
      continuationRequest: "not_requested",
      createdAt: timestamp,
      updatedAt: timestamp
    },
    receipts: []
  });

  const store = createChatgptGoalStore(directory);
  assert.equal(store.get(BINDING_A).goal?.title, "Owner A legacy goal");
  assert.equal(store.get(BINDING_B).goal?.title, "Owner B legacy goal");
  assert.equal(
    store.clear(BINDING_A, {
      expectedRevision: 1,
      idempotencyKey: "drain-v1-owner-a-001"
    }).status,
    "cleared"
  );
  // BINDING_B is still active, so BINDING_A remains blocked from starting new v2 work.
  assert.throws(
    () => store.get(BINDING_A),
    /legacy v1 goal record cannot be attributed/u
  );
  assert.equal(
    store.clear(BINDING_B, {
      expectedRevision: 1,
      idempotencyKey: "drain-v1-owner-b-001"
    }).status,
    "cleared"
  );
  // Both active v1 records are now cleared tombstones; normal v2 operation resumes.
  assert.deepEqual(store.get(BINDING_A), {
    status: "empty",
    revision: 2,
    goal: null
  });
  assert.deepEqual(store.get(BINDING_B), {
    status: "empty",
    revision: 2,
    goal: null
  });
});

test("simultaneous writers across bindings of one conversation admit at most one active goal", async () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-goal-race-")
  );
  const directory = path.join(root.path, "goals");
  mkdirSync(directory, { mode: 0o700 });
  const goalsModule = new URL("../src/mcp/chatgpt-goals.ts", import.meta.url)
    .href;
  const bindingWorker = {
    ...BINDING_A,
    role: "worker",
    session: "session-worker"
  };

  const runWriter = (binding: typeof BINDING_A, key: string, title: string) =>
    new Promise<{ readonly ok: boolean; readonly output: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import { chatgptGoalSetInputSchema, createChatgptGoalStore } from ${JSON.stringify(goalsModule)};
            const store = createChatgptGoalStore(process.argv[1]);
            const binding = JSON.parse(process.argv[2]);
            try {
              const result = store.set(binding, chatgptGoalSetInputSchema.parse({
                expectedRevision: 0,
                idempotencyKey: process.argv[3],
                title: process.argv[4]
              }));
              process.stdout.write(JSON.stringify(result));
            } catch (error) {
              process.stderr.write(error instanceof Error ? error.message : String(error));
              process.exit(2);
            }`,
            directory,
            JSON.stringify(binding),
            key,
            title
          ],
          { stdio: ["ignore", "pipe", "pipe"] }
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.on("error", reject);
        child.on("close", (code) => {
          resolve({ ok: code === 0, output: code === 0 ? stdout : stderr });
        });
      }
    );

  const [first, second] = await Promise.all([
    runWriter(BINDING_A, "race-orchestrator-01", "Orchestrator race goal"),
    runWriter(bindingWorker, "race-worker-00000001", "Worker race goal")
  ]);

  assert.equal(Number(first.ok) + Number(second.ok), 1);
  const loser = first.ok ? second : first;
  assert.match(
    loser.output,
    /(goal store is busy|different role, workspace, or session binding)/u
  );

  const store = createChatgptGoalStore(directory);
  const winnerBinding = first.ok ? BINDING_A : bindingWorker;
  const loserBinding = first.ok ? bindingWorker : BINDING_A;
  assert.equal(store.get(winnerBinding).status, "set");
  assert.equal(store.get(winnerBinding).revision, 1);
  assert.throws(
    () => store.get(loserBinding),
    /different role, workspace, or session binding/u
  );
  assert.equal(
    readdirSync(directory).filter((entry) => entry.endsWith(".json")).length,
    1
  );
});

test("parseChatgptGoalCommand recognizes exact user commands and rejects quoted or generated prompts", () => {
  assert.deepEqual(parseChatgptGoalCommand("/goal"), { kind: "status" });
  assert.deepEqual(parseChatgptGoalCommand("/goal   "), { kind: "status" });
  assert.deepEqual(parseChatgptGoalCommand("/goal pause"), { kind: "pause" });
  assert.deepEqual(parseChatgptGoalCommand("/goal resume"), { kind: "resume" });
  assert.deepEqual(parseChatgptGoalCommand("/goal clear"), { kind: "clear" });
  assert.deepEqual(
    parseChatgptGoalCommand("/goal Implement retry backoff with tests"),
    { kind: "start", objective: "Implement retry backoff with tests" }
  );

  for (const nonCommand of [
    "",
    "  /goal indented",
    "> /goal quoted example",
    '"/goal quoted"',
    "`/goal inline code`",
    "Please run /goal fix bug",
    "/goals list",
    `${CONTINUATION_PROMPT_PREFIX} /goal fake`,
    "/goal bad\0byte"
  ]) {
    assert.deepEqual(parseChatgptGoalCommand(nonCommand), { kind: "none" });
  }
});

test("gateway-observed verification promotes completion only when fresh checks pass without active work", () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-goal-verification-")
  );
  const store = createChatgptGoalStore(path.join(root.path, "goals"));
  store.set(
    BINDING_A,
    chatgptGoalSetInputSchema.parse({
      expectedRevision: 0,
      idempotencyKey: "verify-set-key-00001",
      rawCommand: "/goal Harden goal verification",
      title: "Harden goal verification",
      acceptanceCriteria: ["Typecheck and tests pass"],
      remainingWork: ["Run checks"],
      requiredChecks: ["typecheck", "test"]
    })
  );

  // Caller-reported evidence alone cannot mark the goal completed.
  const unverified = store.update(
    BINDING_A,
    chatgptGoalUpdateInputSchema.parse({
      expectedRevision: 1,
      idempotencyKey: "verify-unverified-01",
      status: "completion_requested",
      remainingWork: [],
      evidence: ["Assistant says everything passed"]
    })
  );
  assert.equal(unverified.goalStatus, "completion_requested");
  assert.equal(unverified.verificationStatus, "unverified");
  assert.deepEqual(unverified.missingChecks, ["test", "typecheck"]);

  // Passing typecheck + failing test keeps verification failed.
  assert.equal(
    store.recordObservedCheck(BINDING_A, {
      source: "gateway_command",
      name: "typecheck",
      outcome: "passed"
    }),
    true
  );
  assert.equal(
    store.recordObservedCheck(BINDING_A, {
      source: "gateway_command",
      name: "test",
      outcome: "failed"
    }),
    true
  );
  const failed = store.update(
    BINDING_A,
    chatgptGoalUpdateInputSchema.parse({
      expectedRevision: 2,
      idempotencyKey: "verify-failed-000001",
      status: "completion_requested",
      remainingWork: [],
      evidence: ["Ran checks"]
    })
  );
  assert.equal(failed.goalStatus, "completion_requested");
  assert.equal(failed.verificationStatus, "failed");
  assert.deepEqual(failed.failedChecks, ["test"]);

  // Workspace edit invalidates earlier passing checks as stale.
  assert.equal(store.recordWorkspaceMutation(BINDING_A), true);
  assert.equal(
    evaluateGoalVerification(store.get(BINDING_A).goal!).status,
    "stale"
  );

  // Fresh passes for both required checks while work is still active must not finalize.
  store.recordObservedCheck(BINDING_A, {
    source: "gateway_command",
    name: "typecheck",
    outcome: "passed"
  });
  store.recordObservedCheck(BINDING_A, {
    source: "gateway_command",
    name: "test",
    outcome: "passed"
  });
  const whileBusy = store.update(
    BINDING_A,
    chatgptGoalUpdateInputSchema.parse({
      expectedRevision: 3,
      idempotencyKey: "verify-while-busy-01",
      status: "completion_requested",
      remainingWork: [],
      evidence: ["Re-ran typecheck and test"]
    }),
    { hasActiveWork: true }
  );
  assert.equal(whileBusy.goalStatus, "completion_requested");
  assert.equal(whileBusy.verificationStatus, "verified");

  // Once idle, fresh passed checks promote to completed with verified stopReason.
  const finalized = store.update(
    BINDING_A,
    chatgptGoalUpdateInputSchema.parse({
      expectedRevision: 4,
      idempotencyKey: "verify-final-0000001",
      status: "completion_requested",
      remainingWork: [],
      evidence: ["All checks passed and settled"]
    }),
    { hasActiveWork: false }
  );
  assert.equal(finalized.goalStatus, "completed");
  assert.equal(finalized.verificationStatus, "verified");
  const done = store.get(BINDING_A).goal;
  assert.equal(done?.status, "completed");
  assert.equal(done?.stopReason?.code, "completed_verified");
  assert.throws(
    () =>
      store.update(
        BINDING_A,
        chatgptGoalUpdateInputSchema.parse({
          expectedRevision: 5,
          idempotencyKey: "after-complete-00001",
          progressPercent: 100
        })
      ),
    /completed goal must be cleared/u
  );
});

test("continuation dispatch enforces budgets, single-flight, human precedence, active work, and ambiguous reconciliation", () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-goal-budgets-")
  );
  const store = createChatgptGoalStore(path.join(root.path, "goals"));
  const baseNow = Date.parse("2026-12-02T20:00:00.000Z");

  store.set(
    BINDING_A,
    chatgptGoalSetInputSchema.parse({
      expectedRevision: 0,
      idempotencyKey: "budget-set-key-00001",
      title: "Multi-turn work",
      acceptanceCriteria: ["Done"],
      remainingWork: ["Step 1", "Step 2"],
      budget: {
        maxContinuations: 2,
        maxWallTimeMinutes: 30,
        maxNoProgressContinuations: 2
      }
    })
  );

  // Automatic unattended dispatch is refused while native turn readiness is unqualified.
  const autoDenied = store.beginContinuationDispatch(BINDING_A, {
    mode: "automatic",
    expectedRevision: 1,
    transportState: "user_confirmed_only",
    now: baseNow
  });
  assert.equal(autoDenied.dispatched, false);
  assert.equal(autoDenied.stopReason?.code, "transport_unavailable");

  // Active work defers continuation without stopping the goal.
  const deferred = store.beginContinuationDispatch(BINDING_A, {
    mode: "user_confirmed",
    expectedRevision: 1,
    transportState: "user_confirmed_only",
    hasActiveWork: true,
    activeWorkSummary: "commands__test running",
    now: baseNow
  });
  assert.equal(deferred.dispatched, false);
  assert.equal(deferred.stopped, false);
  assert.equal(deferred.waitReason, "active_work_in_progress");

  // First user-confirmed dispatch succeeds; single-flight blocks duplicates.
  const first = store.beginContinuationDispatch(BINDING_A, {
    mode: "user_confirmed",
    expectedRevision: 1,
    transportState: "user_confirmed_only",
    now: baseNow + 1000
  });
  assert.equal(first.dispatched, true);
  assert.ok(first.prompt.startsWith(CONTINUATION_PROMPT_PREFIX));
  assert.deepEqual(parseChatgptGoalCommand(first.prompt), { kind: "none" });
  const duplicate = store.beginContinuationDispatch(BINDING_A, {
    mode: "user_confirmed",
    expectedRevision: 1,
    transportState: "user_confirmed_only",
    now: baseNow + 2000
  });
  assert.equal(duplicate.dispatched, false);
  assert.equal(duplicate.waitReason, "dispatch_in_flight");

  // Claim + ambiguous timeout blocks blind retry until reconciled!
  assert.equal(
    store.settleContinuationDispatch(BINDING_A, {
      dispatchId: first.dispatchId,
      outcome: "claimed",
      now: baseNow + 3000
    }).settled,
    true
  );
  assert.equal(
    store.settleContinuationDispatch(BINDING_A, {
      dispatchId: first.dispatchId,
      outcome: "ambiguous",
      reason: "Acknowledgment timed out",
      now: baseNow + 18_000
    }).settled,
    true
  );
  const blockedByAmbiguous = store.beginContinuationDispatch(BINDING_A, {
    mode: "user_confirmed",
    expectedRevision: 1,
    transportState: "user_confirmed_only",
    now: baseNow + 20_000
  });
  assert.equal(blockedByAmbiguous.dispatched, false);
  assert.equal(blockedByAmbiguous.requiresReconciliation, true);

  // Reconciling via update_goal unblocks and records progress; second dispatch succeeds.
  store.update(
    BINDING_A,
    chatgptGoalUpdateInputSchema.parse({
      expectedRevision: 1,
      idempotencyKey: "reconcile-ambiguous-1",
      reconcileDispatchId: first.dispatchId,
      reconcileOutcome: "acknowledged",
      progressPercent: 50,
      remainingWork: ["Step 2"]
    }),
    { now: baseNow + 25_000 }
  );
  const second = store.beginContinuationDispatch(BINDING_A, {
    mode: "user_confirmed",
    expectedRevision: 2,
    transportState: "user_confirmed_only",
    now: baseNow + 30_000
  });
  assert.equal(second.dispatched, true);
  assert.equal(second.remainingBudget.continuationsRemaining, 0);

  // Explicit human steering preempts pending dispatch cleanly.
  store.update(
    BINDING_A,
    chatgptGoalUpdateInputSchema.parse({
      expectedRevision: 2,
      idempotencyKey: "human-steering-key-01",
      humanSteering: true,
      progressSummary: "User refined scope"
    }),
    { now: baseNow + 35_000 }
  );
  assert.equal(store.get(BINDING_A).goal?.inFlightDispatch, null);

  // Third dispatch exhausts maxContinuations (2) and pauses the goal durably.
  const exhausted = store.beginContinuationDispatch(BINDING_A, {
    mode: "user_confirmed",
    expectedRevision: 3,
    transportState: "user_confirmed_only",
    now: baseNow + 40_000
  });
  assert.equal(exhausted.dispatched, false);
  assert.equal(exhausted.stopped, true);
  assert.equal(exhausted.stopReason?.code, "budget_continuations_exhausted");
  assert.equal(store.get(BINDING_A).goal?.status, "paused");

  // Cannot bypass exhausted turn budget by resuming.
  assert.throws(
    () =>
      store.update(
        BINDING_A,
        chatgptGoalUpdateInputSchema.parse({
          expectedRevision: 4,
          idempotencyKey: "bypass-budget-resume1",
          status: "open"
        }),
        { now: baseNow + 45_000 }
      ),
    /budget is exhausted/u
  );
});

test("operator inspection and recovery handles active v2, orphaned v2, and orphaned legacy v1 goals", () => {
  using root = mkdtempDisposableSync(
    path.join(tmpdir(), "autodev-goal-operator-")
  );
  const directory = path.join(root.path, "goals");
  const store = createChatgptGoalStore(directory);

  store.set(
    BINDING_A,
    chatgptGoalSetInputSchema.parse({
      expectedRevision: 0,
      idempotencyKey: "operator-set-v2-0001",
      title: "Operator managed goal",
      acceptanceCriteria: ["Passes"],
      remainingWork: ["Work"]
    })
  );
  // Active binding matches v2 goal (not orphaned).
  const matched = store.listOperatorGoals([
    { ...BINDING_A, workspaceLabel: "alpha" }
  ]);
  assert.equal(matched.length, 1);
  assert.equal(matched[0]!.orphaned, false);
  assert.equal(matched[0]!.conversationKey, CONVERSATION_A);
  assert.equal(matched[0]!.workspace, WORKSPACE_A);

  // Without a matching binding, v2 goal is flagged orphaned.
  const orphaned = store.listOperatorGoals([]);
  assert.equal(orphaned[0]!.orphaned, true);

  // Operator pause -> resume -> cancel -> clear with revision fencing.
  const recordKey = matched[0]!.recordKey;
  assert.equal(
    store.applyOperatorAction({
      action: "pause",
      recordKey,
      expectedRevision: 1,
      reason: "Maintenance pause"
    }).status,
    "paused"
  );
  assert.throws(
    () =>
      store.applyOperatorAction({
        action: "resume",
        recordKey,
        expectedRevision: 1
      }),
    /revision changed/u
  );
  assert.equal(
    store.applyOperatorAction({
      action: "resume",
      recordKey,
      expectedRevision: 2
    }).status,
    "open"
  );
  assert.equal(
    store.applyOperatorAction({
      action: "cancel",
      recordKey,
      expectedRevision: 3
    }).status,
    "cancelled"
  );
  assert.equal(
    store.applyOperatorAction({
      action: "clear",
      recordKey,
      expectedRevision: 4
    }).status,
    "cleared"
  );
  assert.equal(store.listOperatorGoals([]).length, 0);

  // Orphaned legacy v1 record can be discovered and cleared by operator.
  const v1Key = createHash("sha256").update("legacy-v1-scope").digest("hex");
  const timestamp = new Date().toISOString();
  writeFileSync(
    path.join(directory, `${v1Key}.json`),
    JSON.stringify({
      version: 1,
      scopeDigest: v1Key,
      revision: 1,
      goal: {
        id: "55555555-5555-4555-8555-555555555555",
        title: "Orphaned v1 goal",
        description: "",
        status: "open",
        progressPercent: 10,
        progressSummary: "",
        evidence: [],
        continuationRequest: "not_requested",
        createdAt: timestamp,
        updatedAt: timestamp
      },
      receipts: []
    }),
    { mode: 0o600 }
  );
  const listedV1 = store.listOperatorGoals([]);
  assert.equal(listedV1.length, 1);
  assert.equal(listedV1[0]!.recordVersion, 1);
  assert.equal(listedV1[0]!.orphaned, true);
  assert.throws(
    () =>
      store.applyOperatorAction({
        action: "pause",
        recordKey: v1Key,
        expectedRevision: 1
      }),
    /only support operator clear/u
  );
  assert.equal(
    store.applyOperatorAction({
      action: "clear",
      recordKey: v1Key,
      expectedRevision: 1
    }).status,
    "cleared"
  );
  assert.equal(store.listOperatorGoals([]).length, 0);
});
