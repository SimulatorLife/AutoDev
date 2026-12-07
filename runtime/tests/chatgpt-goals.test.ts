import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    chatgptGoalSetInputSchema,
    chatgptGoalStartToolInputSchema,
    chatgptGoalUpdateInputSchema,
    CONTINUATION_PROMPT_PREFIX,
    createChatgptGoalStore,
    evaluateGoalVerification,
    goalBindingDigests,
    MAX_GOAL_COMMAND_LENGTH,
    parseChatgptGoalCommand,
    workspaceExclusionKey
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

test("long multiline goal commands are admitted and retain their objective after restart", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-long-"));
    const objective = "Detailed objective\n\n" + "- Requirement with evidence.\n".repeat(180) + "Final acceptance.";
    const rawCommand = `/goal ${objective}`;
    assert.ok(rawCommand.length > 4889);
    assert.deepEqual(parseChatgptGoalCommand(rawCommand), { kind: "start", objective });
    const input = chatgptGoalStartToolInputSchema.parse({ ...setInput, rawCommand });
    const store = createChatgptGoalStore(root.path);
    store.set(BINDING_A, input);
    assert.equal(createChatgptGoalStore(root.path).get(BINDING_A).goal?.objective, objective);

    const boundary = "/goal ".padEnd(MAX_GOAL_COMMAND_LENGTH, "x");
    assert.equal(parseChatgptGoalCommand(boundary).kind, "start");
    assert.ok(chatgptGoalStartToolInputSchema.safeParse({ ...setInput, rawCommand: boundary }).success);
    assert.deepEqual(parseChatgptGoalCommand(boundary + "x"), { kind: "none" });
    assert.equal(chatgptGoalStartToolInputSchema.safeParse({ ...setInput, rawCommand: boundary + "x" }).success, false);
});

test("definite continuation rejection survives restart and preserves earlier stops", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-rejected-"));
    for (const [status, stopCode] of [
        ["open", "transport_unavailable"],
        ["paused", "user_paused"],
        ["cancelled", "user_cancelled"]
    ] as const) {
        const directory = path.join(root.path, status);
        const store = createChatgptGoalStore(directory);
        const { revision } = store.set(BINDING_A, setInput);
        const context = {
            expectedRevision: revision,
            mode: "user_confirmed",
            transportState: "user_confirmed_only"
        } as const;
        const reservation = store.beginContinuationDispatch(BINDING_A, context);
        assert.ok(reservation.dispatched);
        const { dispatchId } = reservation;
        const reason = "Host refused the continuation.";
        const denial = { dispatchId, outcome: "denied", reason } as const;
        assert.partialDeepStrictEqual(store.settleContinuationDispatch(BINDING_A, denial), {
            settled: false,
            status: "pending"
        });
        const claim = store.settleContinuationDispatch(BINDING_A, { dispatchId, outcome: "claimed" });
        assert.ok(claim.settlementToken);
        if (status !== "open") {
            store.update(BINDING_A, {
                expectedRevision: revision,
                idempotencyKey: "stop-before-host-rejection",
                status
            });
        }
        const report = { ...denial, settlementToken: claim.settlementToken };
        const rejected = store.settleContinuationDispatch(BINDING_A, report);
        assert.deepEqual(rejected, { settled: true, status: "denied" });

        const restarted = createChatgptGoalStore(directory);
        assert.deepEqual(restarted.settleContinuationDispatch(BINDING_A, report), rejected);
        const saved = restarted.get(BINDING_A);
        assert.partialDeepStrictEqual(saved, {
            revision: revision + 1,
            goal: {
                status: status === "open" ? "blocked" : status,
                stopReason: { code: stopCode },
                inFlightDispatch: null,
                recentDispatches: [{ dispatchId, status: "denied", reason }],
                observedUsage: { continuationsDispatched: 0 }
            }
        });
        assert.partialDeepStrictEqual(
            restarted.beginContinuationDispatch(BINDING_A, {
                ...context,
                expectedRevision: saved.revision
            }),
            { dispatched: false, stopped: true, stopReason: { code: stopCode } }
        );
    }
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
    const settle = (outcome: "ambiguous" | "acknowledged", settlementToken?: string) =>
        store.settleContinuationDispatch(BINDING_A, {
            dispatchId: attempt.dispatchId,
            outcome,
            ...(settlementToken && { settlementToken })
        });

    assert.deepEqual(settle("acknowledged"), { settled: false, status: "pending" });
    const claim = store.settleContinuationDispatch(BINDING_A, { dispatchId: attempt.dispatchId, outcome: "claimed" });
    assert.ok(claim.settlementToken);
    assert.equal(settle("ambiguous", claim.settlementToken).settled, true);
    assert.deepEqual(settle("acknowledged", claim.settlementToken), { settled: false, status: "ambiguous" });

    const restarted = createChatgptGoalStore(directory);
    assert.partialDeepStrictEqual(restarted.beginContinuationDispatch(BINDING_A, context), {
        dispatched: false,
        requiresReconciliation: true
    });
    const beforeProgress = restarted.get(BINDING_A).goal;
    assert.equal(beforeProgress?.stopReason?.code, "transport_ambiguous");
    const progress = restarted.update(
        BINDING_A,
        chatgptGoalUpdateInputSchema.parse({
            expectedRevision: goal.revision,
            idempotencyKey: "ambiguous-progress-01",
            progressSummary: "Investigated the interrupted follow-up"
        })
    );
    const [entry] = restarted.listOperatorGoals();
    assert.ok(entry);
    assert.deepEqual(entry.goal.stopReason, beforeProgress?.stopReason);
    assert.deepEqual(entry.goal.inFlightDispatch, beforeProgress?.inFlightDispatch);
    const reconciled = restarted.applyOperatorAction({
        action: "reconcile_ambiguous",
        recordKey: entry.recordKey,
        expectedRevision: progress.revision,
        dispatchId: attempt.dispatchId,
        outcome: "cancelled"
    });
    assert.equal(reconciled.revision, progress.revision + 1);
    assert.equal(restarted.get(BINDING_A).goal?.inFlightDispatch, null);
    assert.equal(restarted.get(BINDING_A).goal?.stopReason, null);
    assert.equal(restarted.get(BINDING_A).goal?.recentDispatches.at(-1)?.status, "cancelled");

    const next = restarted.beginContinuationDispatch(BINDING_A, {
        ...context,
        expectedRevision: reconciled.revision
    });
    assert.equal(next.dispatched, true);
    if (!next.dispatched) return;
    const nextClaim = restarted.settleContinuationDispatch(BINDING_A, {
        dispatchId: next.dispatchId,
        outcome: "claimed"
    });
    assert.ok(nextClaim.settlementToken);
    const paused = restarted.applyOperatorAction({
        action: "pause",
        recordKey: entry.recordKey,
        expectedRevision: reconciled.revision
    });
    assert.equal(restarted.get(BINDING_A).goal?.inFlightDispatch?.status, "claimed");
    assert.throws(
        () =>
            restarted.applyOperatorAction({
                action: "resume",
                recordKey: entry.recordKey,
                expectedRevision: paused.revision
            }),
        /claimed continuation to settle/u
    );
    assert.throws(
        () =>
            restarted.update(BINDING_A, {
                expectedRevision: paused.revision,
                idempotencyKey: "resume-while-claimed",
                status: "open"
            }),
        /claimed continuation to settle/u
    );
    assert.throws(
        () =>
            restarted.applyOperatorAction({
                action: "clear",
                recordKey: entry.recordKey,
                expectedRevision: paused.revision
            }),
        /Reconcile the continuation dispatch/u
    );
    assert.throws(
        () =>
            restarted.clear(BINDING_A, {
                expectedRevision: paused.revision,
                idempotencyKey: "ambiguous-clear-0001"
            }),
        /Reconcile the continuation dispatch/u
    );
    const afterPause = createChatgptGoalStore(directory);
    assert.deepEqual(
        afterPause.settleContinuationDispatch(BINDING_A, {
            dispatchId: next.dispatchId,
            outcome: "acknowledged",
            settlementToken: nextClaim.settlementToken
        }),
        { settled: true, status: "acknowledged" }
    );
    assert.partialDeepStrictEqual(afterPause.get(BINDING_A).goal, {
        status: "paused",
        stopReason: { code: "operator_paused" },
        inFlightDispatch: null,
        observedUsage: { continuationsDispatched: 1 }
    });
});

test("continuation budget holds uncertain attempts and charges accepted turns once", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-turn-accounting-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    const { revision } = store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            ...setInput,
            budget: { maxContinuations: 1 }
        })
    );
    const context = {
        expectedRevision: revision,
        mode: "user_confirmed",
        transportState: "user_confirmed_only"
    } as const;
    const first = store.beginContinuationDispatch(BINDING_A, context);
    assert.ok(first.dispatched);
    assert.equal(first.remainingBudget.continuationsRemaining, 0);
    assert.equal(store.get(BINDING_A).goal?.observedUsage.continuationsDispatched, 0);
    assert.equal(
        store.settleContinuationDispatch(BINDING_A, {
            dispatchId: first.dispatchId,
            outcome: "cancelled"
        }).settled,
        true
    );

    const second = store.beginContinuationDispatch(BINDING_A, context);
    assert.ok(second.dispatched);
    assert.partialDeepStrictEqual(
        store.beginContinuationDispatch(BINDING_A, {
            ...context,
            unclaimableDispatchId: first.dispatchId
        }),
        { dispatched: false, waitReason: "dispatch_in_flight" }
    );
    const claim = store.settleContinuationDispatch(BINDING_A, {
        dispatchId: second.dispatchId,
        outcome: "claimed"
    });
    assert.ok(claim.settlementToken);
    assert.partialDeepStrictEqual(
        store.beginContinuationDispatch(BINDING_A, {
            ...context,
            unclaimableDispatchId: second.dispatchId
        }),
        { dispatched: false, waitReason: "dispatch_in_flight" }
    );
    assert.equal(
        store.settleContinuationDispatch(BINDING_A, {
            dispatchId: second.dispatchId,
            outcome: "ambiguous",
            settlementToken: claim.settlementToken
        }).settled,
        true
    );
    assert.equal(store.get(BINDING_A).goal?.observedUsage.continuationsDispatched, 0);
    assert.partialDeepStrictEqual(store.beginContinuationDispatch(BINDING_A, context), {
        dispatched: false,
        requiresReconciliation: true,
        remainingBudget: { continuationsRemaining: 0 }
    });

    const [record] = store.listOperatorGoals();
    assert.ok(record);
    const reconciled = store.applyOperatorAction({
        action: "reconcile_ambiguous",
        recordKey: record.recordKey,
        expectedRevision: revision,
        dispatchId: second.dispatchId,
        outcome: "acknowledged"
    });
    assert.equal(store.get(BINDING_A).goal?.observedUsage.continuationsDispatched, 1);
    assert.equal(
        store.settleContinuationDispatch(BINDING_A, {
            dispatchId: second.dispatchId,
            outcome: "acknowledged"
        }).settled,
        false
    );
    assert.partialDeepStrictEqual(
        store.beginContinuationDispatch(BINDING_A, {
            ...context,
            expectedRevision: reconciled.revision
        }),
        { dispatched: false, stopped: true, stopReason: { code: "budget_continuations_exhausted" } }
    );
});

test("an authenticated settlement reply can be replayed after restart and progress updates", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-settlement-replay-"));
    const store = createChatgptGoalStore(root.path);
    const { revision } = store.set(BINDING_A, setInput);
    const now = Date.now();
    const attempt = store.beginContinuationDispatch(BINDING_A, {
        expectedRevision: revision,
        mode: "user_confirmed",
        transportState: "user_confirmed_only",
        now
    });
    assert.ok(attempt.dispatched);
    const { dispatchId } = attempt;
    const claim = store.settleContinuationDispatch(BINDING_A, { dispatchId, outcome: "claimed", now });
    assert.ok(claim.settlementToken);
    const report = {
        dispatchId,
        outcome: "acknowledged",
        settlementToken: claim.settlementToken,
        reason: "Host accepted the follow-up",
        now: now + 1
    } as const;
    const first = store.settleContinuationDispatch(BINDING_A, report);
    assert.deepEqual(first, { settled: true, status: "acknowledged" });
    const update = store.update(
        BINDING_A,
        {
            expectedRevision: revision,
            idempotencyKey: "progress-after-settlement",
            progressSummary: "Further validation"
        },
        { now: now + 2 }
    );

    const restarted = createChatgptGoalStore(root.path);
    const changedBinding = { ...BINDING_A, session: "another-workspace-session" };
    const retryAt = now + 5 * 60_000;
    assert.deepEqual(restarted.settleContinuationDispatch(BINDING_A, { ...report, now: retryAt }), first);
    assert.equal(restarted.settleContinuationDispatch(changedBinding, { ...report, now: retryAt }).settled, false);
    assert.equal(
        restarted.settleContinuationDispatch(BINDING_A, {
            ...report,
            settlementToken: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            now: retryAt
        }).settled,
        false
    );
    assert.equal(
        restarted.settleContinuationDispatch(BINDING_A, {
            ...report,
            reason: "Altered report",
            now: retryAt
        }).settled,
        false
    );
    assert.partialDeepStrictEqual(restarted.get(BINDING_A), {
        revision: update.revision,
        goal: { observedUsage: { continuationsDispatched: 1 }, recentDispatches: [{ dispatchId, status: "acknowledged" }] }
    });
    assert.equal(
        restarted.settleContinuationDispatch(BINDING_A, {
            ...report,
            now: now + 24 * 60 * 60_000 + 1
        }).settled,
        false
    );

    restarted.clear(BINDING_A, { expectedRevision: update.revision, idempotencyKey: "clear-after-bridge-replay" });
    restarted.set(BINDING_A, { ...setInput, expectedRevision: update.revision + 1, idempotencyKey: "different-goal-after-replay" });
    assert.equal(restarted.settleContinuationDispatch(BINDING_A, { ...report, now: retryAt }).settled, false);
});

test("settling a previously charged reservation does not consume a second turn", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-prepaid-attempt-"));
    const store = createChatgptGoalStore(root.path);
    const { revision } = store.set(BINDING_A, setInput);
    const attempt = store.beginContinuationDispatch(BINDING_A, {
        expectedRevision: revision,
        mode: "user_confirmed",
        transportState: "user_confirmed_only"
    });
    assert.ok(attempt.dispatched);

    const file = path.join(
        root.path,
        readdirSync(root.path).find((name) => name.endsWith(".json"))!
    );
    const legacy = JSON.parse(readFileSync(file, "utf8"));
    delete legacy.goal.inFlightDispatch.progressFingerprint;
    legacy.goal.observedUsage.continuationsDispatched = 1;
    writeFileSync(file, JSON.stringify(legacy));

    const restarted = createChatgptGoalStore(root.path);
    const claim = restarted.settleContinuationDispatch(BINDING_A, {
        dispatchId: attempt.dispatchId,
        outcome: "claimed"
    });
    assert.ok(claim.settlementToken);
    assert.equal(
        restarted.settleContinuationDispatch(BINDING_A, {
            dispatchId: attempt.dispatchId,
            outcome: "acknowledged",
            settlementToken: claim.settlementToken
        }).settled,
        true
    );
    assert.equal(restarted.get(BINDING_A).goal?.observedUsage.continuationsDispatched, 1);
});

test("restart releases a persisted unclaimed dispatch from an earlier revision", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-superseded-permit-"));
    const store = createChatgptGoalStore(root.path);
    const { revision } = store.set(BINDING_A, setInput);
    const now = Date.now();
    const context = { mode: "user_confirmed", transportState: "user_confirmed_only", now } as const;
    const attempt = store.beginContinuationDispatch(BINDING_A, { ...context, expectedRevision: revision });
    assert.ok(attempt.dispatched);

    const [entry] = store.listOperatorGoals();
    assert.ok(entry);
    const file = path.join(root.path, entry.recordKey + ".json");
    const previous = JSON.parse(readFileSync(file, "utf8"));
    // The previous runtime could persist a progress change with the old reservation.
    previous.revision = revision + 1;
    writeFileSync(file, JSON.stringify(previous));

    const restarted = createChatgptGoalStore(root.path);
    assert.deepEqual(
        restarted.settleContinuationDispatch(BINDING_A, {
            dispatchId: attempt.dispatchId,
            outcome: "claimed",
            now
        }),
        { settled: false, status: "cancelled" }
    );
    assert.partialDeepStrictEqual(restarted.get(BINDING_A).goal, {
        inFlightDispatch: null,
        recentDispatches: [{ dispatchId: attempt.dispatchId, status: "cancelled" }],
        observedUsage: { continuationsDispatched: 0 }
    });
    const next = restarted.beginContinuationDispatch(BINDING_A, {
        ...context,
        expectedRevision: revision + 1
    });
    assert.ok(next.dispatched);
    assert.notEqual(next.dispatchId, attempt.dispatchId);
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
    const claim = store.settleContinuationDispatch(BINDING_A, {
        dispatchId,
        outcome: "claimed",
        now: now + 1
    });
    assert.ok(claim.settlementToken);

    const restarted = createChatgptGoalStore(directory);
    const beforeExpiry = now + 60_000;
    assert.partialDeepStrictEqual(
        restarted.beginContinuationDispatch(BINDING_A, {
            ...context,
            now: beforeExpiry
        }),
        { dispatched: false, waitReason: "dispatch_in_flight" }
    );
    const expiry = beforeExpiry + 1;
    assert.deepEqual(
        restarted.settleContinuationDispatch(BINDING_A, {
            dispatchId,
            outcome: "acknowledged",
            settlementToken: claim.settlementToken,
            now: expiry
        }),
        { settled: false, status: "ambiguous" }
    );
    const [entry] = restarted.listOperatorGoals([], expiry);
    assert.ok(entry);
    assert.partialDeepStrictEqual(entry.goal.inFlightDispatch, { dispatchId, status: "ambiguous" });
    assert.equal(entry.goal.stopReason?.code, "transport_ambiguous");
    assert.equal(entry.goal.observedUsage.continuationsDispatched, 0);
    assert.throws(
        () =>
            restarted.applyOperatorAction(
                {
                    action: "clear",
                    expectedRevision: revision,
                    recordKey: entry.recordKey
                },
                expiry
            ),
        /Reconcile the continuation dispatch/u
    );

    const reconciled = restarted.applyOperatorAction(
        {
            action: "reconcile_ambiguous",
            expectedRevision: revision,
            recordKey: entry.recordKey,
            dispatchId,
            outcome: "cancelled"
        },
        expiry
    );
    assert.equal(reconciled.revision, revision + 1);
    assert.equal(restarted.get(BINDING_A).goal?.inFlightDispatch, null);
});

test("a reported provider blocker cancels an unclaimed continuation", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-provider-blocked-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    const { revision } = store.set(BINDING_A, chatgptGoalSetInputSchema.parse(setInput));
    const context = {
        expectedRevision: revision,
        mode: "user_confirmed",
        transportState: "user_confirmed_only"
    } as const;
    const attempt = store.beginContinuationDispatch(BINDING_A, context);
    assert.ok(attempt.dispatched);
    assert.partialDeepStrictEqual(
        store.beginContinuationDispatch(BINDING_A, {
            ...context,
            providerBlockedReason: "Rate limited"
        }),
        {
            dispatched: false,
            stopped: true,
            stopReason: {
                code: "provider_quota_or_rate_limit",
                message: "Reported provider blocker: Rate limited"
            }
        }
    );
    assert.equal(store.get(BINDING_A).goal?.status, "blocked");
    assert.equal(store.get(BINDING_A).goal?.inFlightDispatch, null);
    assert.equal(
        store.settleContinuationDispatch(BINDING_A, {
            dispatchId: attempt.dispatchId,
            outcome: "claimed"
        }).settled,
        false
    );
});

test("fresh repeated failures persist a blocker and fence reserved dispatches", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-repeated-failures-"));
    for (const priorDispatchStatus of ["pending", "claimed"] as const) {
        const directory = path.join(root.path, priorDispatchStatus);
        const store = createChatgptGoalStore(directory);
        const { revision } = store.set(BINDING_A, chatgptGoalSetInputSchema.parse(setInput));
        const goal = store.get(BINDING_A).goal;
        assert.ok(goal);
        const createdAt = Date.parse(goal.createdAt);
        const context = {
            expectedRevision: revision,
            mode: "user_confirmed",
            transportState: "user_confirmed_only"
        } as const;
        const attempt = store.beginContinuationDispatch(BINDING_A, context);
        assert.ok(attempt.dispatched);
        if (priorDispatchStatus === "claimed") {
            assert.equal(
                store.settleContinuationDispatch(BINDING_A, {
                    dispatchId: attempt.dispatchId,
                    outcome: "claimed"
                }).settled,
                true
            );
        }
        const failure = (offset: number) =>
            ({
                source: "gateway_command",
                name: "test",
                outcome: "failed",
                observedAt: new Date(createdAt + offset).toISOString()
            }) as const;
        assert.equal(store.recordObservedCheck(BINDING_A, failure(1)), true);
        assert.equal(store.recordObservedCheck(BINDING_A, failure(1)), false);
        assert.equal(store.recordObservedCheck(BINDING_A, { ...failure(2), stale: true }), true);
        assert.equal(store.recordObservedCheck(BINDING_A, failure(3)), true);
        assert.equal(
            store.recordObservedCheck(BINDING_A, {
                ...failure(2),
                outcome: "passed"
            }),
            true
        );
        assert.equal(store.get(BINDING_A).goal?.observedUsage.consecutiveFailures, 2);
        assert.equal(store.get(BINDING_A).goal?.status, "open");
        assert.equal(store.recordObservedCheck(BINDING_A, failure(4)), true);

        const restarted = createChatgptGoalStore(directory);
        const blocked = restarted.get(BINDING_A);
        assert.equal(blocked.revision, revision + 1);
        assert.equal(blocked.goal?.status, "blocked");
        assert.equal(blocked.goal?.stopReason?.code, "repeated_failures");
        assert.equal(blocked.goal?.observedUsage.consecutiveFailures, 3);
        assert.deepEqual(blocked.goal?.remainingWork, goal.remainingWork);
        assert.equal(blocked.goal?.checkpoints.at(-1)?.revision, blocked.revision);
        assert.equal(blocked.goal?.inFlightDispatch?.status ?? null, priorDispatchStatus === "claimed" ? "claimed" : null);
        assert.equal(
            restarted.settleContinuationDispatch(BINDING_A, {
                dispatchId: attempt.dispatchId,
                outcome: "claimed"
            }).settled,
            false
        );
        assert.partialDeepStrictEqual(
            restarted.beginContinuationDispatch(BINDING_A, {
                ...context,
                expectedRevision: blocked.revision
            }),
            { dispatched: false, stopped: true }
        );

        restarted.update(
            BINDING_A,
            chatgptGoalUpdateInputSchema.parse({
                expectedRevision: blocked.revision,
                idempotencyKey: "blocked-progress-001",
                progressSummary: "Documented the failed validation"
            })
        );
        const afterProgress = createChatgptGoalStore(directory).get(BINDING_A).goal;
        assert.deepEqual(afterProgress?.stopReason, blocked.goal?.stopReason);
        assert.deepEqual(afterProgress?.observedUsage, blocked.goal?.observedUsage);
        assert.equal(afterProgress?.progressSummary, "Documented the failed validation");
        if (priorDispatchStatus !== "claimed") continue;
        const claimedAt = afterProgress?.inFlightDispatch?.claimedAt;
        assert.ok(claimedAt);
        const afterTimeout = Date.parse(claimedAt) + 60_001;
        const [timedOut] = restarted.listOperatorGoals([], afterTimeout);
        assert.partialDeepStrictEqual(timedOut?.goal, {
            status: "blocked",
            stopReason: { code: "repeated_failures" },
            inFlightDispatch: { status: "ambiguous" }
        });
    }
});

test("recoverable caller stops stay open and can reach verified completion after restart", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-recovery-"));
    const store = createChatgptGoalStore(root.path);
    const { goalId } = store.set(BINDING_A, chatgptGoalSetInputSchema.parse({
        ...setInput,
        acceptanceCriteria: ["Implement and verify"],
        requiredChecks: ["test", "typecheck"],
        remainingWork: ["Resolve validation"]
    }));
    assert.ok(goalId);
    const created = Date.parse(store.get(BINDING_A).goal!.createdAt);
    const at = (offset: number) => new Date(created + offset).toISOString();
    const workspaceRevision = "a".repeat(64);
    const check = (name: string, outcome: "passed" | "failed", offset: number) =>
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command", name, outcome, startedAt: at(offset), observedAt: at(offset + 1),
            workspaceRevision, expectedGoalId: goalId
        });
    check("typecheck", "passed", 10);
    check("test", "failed", 20);
    store.recordWorkspaceMutation(BINDING_A, { expectedGoalId: goalId, observedAt: at(30) });
    const attemptedStop = chatgptGoalUpdateInputSchema.parse({
        expectedRevision: 1, idempotencyKey: "recoverable-stop-0001", status: "blocked", stopCode: "external_blocker",
        stopMessage: "Unrelated test failure and concurrent edits", progressPercent: 100
    });
    const rejected = store.update(BINDING_A, attemptedStop);
    assert.equal(rejected.goalStatus, "open");
    assert.match(rejected.recoveryRequired ?? "", /rerun stale or failed/u);
    assert.deepEqual(store.update(BINDING_A, attemptedStop), rejected);
    const restarted = createChatgptGoalStore(root.path);
    const recovered = restarted.get(BINDING_A);
    assert.equal(recovered.goal?.status, "open");
    assert.equal(recovered.goal?.stopReason, null);
    assert.equal(recovered.goal?.progressPercent, 99);
    assert.equal(recovered.goal?.continuationRequest, "requested");
    assert.deepEqual(recovered.goal?.remainingWork, ["Resolve validation"]);
    const dispatch = restarted.beginContinuationDispatch(BINDING_A, {
        expectedRevision: rejected.revision, mode: "user_confirmed", transportState: "user_confirmed_only"
    });
    assert.ok(dispatch.dispatched);
    const claim = restarted.settleContinuationDispatch(BINDING_A, { dispatchId: dispatch.dispatchId, outcome: "claimed" });
    assert.ok(claim.settlementToken);
    assert.ok(restarted.settleContinuationDispatch(BINDING_A, {
        dispatchId: dispatch.dispatchId, outcome: "acknowledged", settlementToken: claim.settlementToken
    }).settled);
    check("typecheck", "passed", 40);
    check("test", "passed", 50);
    const completed = restarted.update(BINDING_A, chatgptGoalUpdateInputSchema.parse({
        expectedRevision: dispatch.revision, idempotencyKey: "recovered-completion-0001", status: "completion_requested",
        remainingWork: [], evidence: ["Corrected failure and reran checks"]
    }), { hasActiveWork: false, workspaceRevisions: { [workspaceExclusionKey(undefined)]: workspaceRevision } });
    assert.equal(completed.goalStatus, "completed");
    assert.equal(restarted.get(BINDING_A).goal?.progressPercent, 100);
    assert.equal(restarted.get(BINDING_A).goal?.stopReason?.code, "completed_verified");
});

test("goal-owned corrective edits reset the failure streak, not duplicate or unrelated mutations", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-remediation-"));
    const store = createChatgptGoalStore(root.path);
    const { goalId } = store.set(BINDING_A, setInput);
    assert.ok(goalId);
    const created = Date.parse(store.get(BINDING_A).goal!.createdAt);
    const at = (offset: number) => new Date(created + offset).toISOString();
    const fail = (offset: number) => store.recordObservedCheck(BINDING_A, {
        source: "gateway_command", name: "test", outcome: "failed", observedAt: at(offset)
    });
    const signature = "a".repeat(64);
    fail(10);
    fail(20);
    store.recordWorkspaceMutation(BINDING_A, { observedAt: at(21) });
    assert.equal(store.get(BINDING_A).goal?.observedUsage.consecutiveFailures, 2);
    store.recordWorkspaceMutation(BINDING_A, { expectedGoalId: goalId, observedAt: at(22), observedProgress: signature });
    assert.equal(store.get(BINDING_A).goal?.observedUsage.consecutiveFailures, 0);
    fail(30);
    store.recordWorkspaceMutation(BINDING_A, { expectedGoalId: goalId, observedAt: at(31), observedProgress: signature });
    assert.equal(store.get(BINDING_A).goal?.observedUsage.consecutiveFailures, 1);
    fail(40);
    fail(50);
    assert.equal(store.get(BINDING_A).goal?.status, "blocked");
    assert.equal(store.get(BINDING_A).goal?.stopReason?.code, "repeated_failures");
});

test("a widget claim cannot submit after the goal's active wall-time budget", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-wall-budget-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    const { revision } = store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            ...setInput,
            budget: { maxWallTimeMinutes: 1 }
        })
    );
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
    assert.deepEqual(
        store.settleContinuationDispatch(BINDING_A, {
            dispatchId: attempt.dispatchId,
            outcome: "claimed",
            now: expiry
        }),
        { settled: false, status: "cancelled" }
    );
    assert.equal(store.get(BINDING_A).goal?.status, "paused");
    assert.equal(store.get(BINDING_A).goal?.stopReason?.code, "budget_wall_time_exhausted");
});

test("the wall-time deadline cancels a reservation on a repeated continuation request", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-expired-reservation-"));
    const store = createChatgptGoalStore(root.path);
    const { revision } = store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            ...setInput,
            budget: { maxWallTimeMinutes: 1 }
        })
    );
    const goal = store.get(BINDING_A).goal;
    assert.ok(goal);
    const expiry = Date.parse(goal.createdAt) + 60_000;
    const context = { expectedRevision: revision, mode: "user_confirmed", transportState: "user_confirmed_only" } as const;
    const attempt = store.beginContinuationDispatch(BINDING_A, { ...context, now: expiry - 1 });
    assert.ok(attempt.dispatched);

    const stopped = store.beginContinuationDispatch(BINDING_A, { ...context, now: expiry });
    assert.partialDeepStrictEqual(stopped, {
        dispatched: false,
        stopped: true,
        stopReason: { code: "budget_wall_time_exhausted" }
    });
    const restarted = createChatgptGoalStore(root.path);
    const current = restarted.get(BINDING_A);
    assert.equal(current.revision, revision + 1);
    assert.equal(current.goal?.status, "paused");
    assert.equal(current.goal?.inFlightDispatch, null);
    assert.equal(current.goal?.observedUsage.continuationsDispatched, 0);
    assert.partialDeepStrictEqual(current.goal?.recentDispatches.at(-1), {
        status: "cancelled",
        dispatchId: attempt.dispatchId
    });

    const completion = (expectedRevision: number) =>
        restarted.update(
            BINDING_A,
            {
                expectedRevision,
                idempotencyKey: `wall-time-completion-${expectedRevision}`,
                status: "completion_requested",
                acceptanceCriteria: ["Tests pass"],
                requiredChecks: ["test"]
            },
            { hasActiveWork: false, now: expiry + 1 }
        );
    assert.partialDeepStrictEqual(completion(current.revision), {
        goalStatus: "paused",
        missingChecks: ["test"]
    });
    const manualPause = restarted.update(
        BINDING_A,
        {
            expectedRevision: current.revision + 1,
            idempotencyKey: "explicit-pause-after-budget",
            status: "paused",
            humanSteering: true
        },
        { now: expiry + 2 }
    );
    assert.equal(restarted.get(BINDING_A).goal?.stopReason?.code, "user_paused");
    assert.throws(() => completion(manualPause.revision), /Resume the paused or blocked goal/u);
});

test("the wall-time deadline preserves a claim until it settles or times out", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-deadline-settlement-"));
    for (const outcome of ["acknowledged", "ambiguous", "timed_out"] as const) {
        const directory = path.join(root.path, outcome);
        const store = createChatgptGoalStore(directory);
        const { revision } = store.set(
            BINDING_A,
            chatgptGoalSetInputSchema.parse({
                ...setInput,
                budget: { maxWallTimeMinutes: 1 }
            })
        );
        const goal = store.get(BINDING_A).goal;
        assert.ok(goal);
        const expiry = Date.parse(goal.createdAt) + 60_000;
        const context = { expectedRevision: revision, mode: "user_confirmed", transportState: "user_confirmed_only" } as const;
        const attempt = store.beginContinuationDispatch(BINDING_A, { ...context, now: expiry - 2 });
        assert.ok(attempt.dispatched);
        const { dispatchId } = attempt;
        const claim = store.settleContinuationDispatch(BINDING_A, { outcome: "claimed", dispatchId, now: expiry - 1 });
        assert.ok(claim.settlementToken);

        const restarted = createChatgptGoalStore(directory);
        assert.partialDeepStrictEqual(restarted.beginContinuationDispatch(BINDING_A, { ...context, now: expiry }), {
            dispatched: false,
            waitReason: "dispatch_in_flight"
        });
        const settlement = outcome === "timed_out" ? { outcome: "acknowledged" as const, now: expiry + 60_000 } : { outcome, now: expiry + 1 };
        const result = restarted.settleContinuationDispatch(BINDING_A, {
            dispatchId,
            settlementToken: claim.settlementToken,
            ...settlement
        });
        const isTimedOut = outcome === "timed_out";
        const wasAcknowledged = outcome === "acknowledged";
        assert.deepEqual(result, {
            settled: !isTimedOut,
            status: wasAcknowledged ? "acknowledged" : "ambiguous"
        });
        const stopped = createChatgptGoalStore(directory).get(BINDING_A);
        assert.equal(stopped.revision, revision + 1);
        assert.equal(stopped.goal?.status, "paused");
        assert.equal(stopped.goal?.stopReason?.code, "budget_wall_time_exhausted");
        assert.equal(stopped.goal?.observedUsage.continuationsDispatched, Number(wasAcknowledged));
        assert.equal(stopped.goal?.inFlightDispatch?.status ?? null, wasAcknowledged ? null : "ambiguous");
        assert.deepEqual(
            restarted.settleContinuationDispatch(BINDING_A, {
                dispatchId,
                settlementToken: claim.settlementToken,
                ...settlement
            }),
            result
        );
    }
});

test("incomplete verification can reserve a remediation turn within the original wall-time budget", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-verification-remediation-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    for (const [binding, elapsed, canContinue] of [
        [BINDING_A, 10_000, true],
        [BINDING_B, 60_000, false]
    ] as const) {
        const { revision } = store.set(
            binding,
            chatgptGoalSetInputSchema.parse({
                ...setInput,
                acceptanceCriteria: ["Tests pass"],
                requiredChecks: ["test"],
                budget: { maxWallTimeMinutes: 1 }
            })
        );
        const started = Date.parse(store.get(binding).goal!.createdAt);
        const completion = store.update(
            binding,
            {
                expectedRevision: revision,
                idempotencyKey: "check-missing-before-remediation",
                status: "completion_requested"
            },
            { now: started + 1000, hasActiveWork: false }
        );
        assert.partialDeepStrictEqual(completion, {
            goalStatus: "completion_requested",
            missingChecks: ["test"]
        });
        const context = {
            expectedRevision: completion.revision,
            mode: "user_confirmed",
            transportState: "user_confirmed_only",
            now: started + elapsed
        } as const;
        if (!canContinue) {
            assert.partialDeepStrictEqual(store.beginContinuationDispatch(binding, context), {
                dispatched: false,
                stopped: true,
                stopReason: { code: "budget_wall_time_exhausted" },
                remainingBudget: { activeElapsedMs: elapsed, wallTimeMinutesRemaining: 0 }
            });
            assert.equal(store.get(binding).goal?.status, "paused");
            continue;
        }
        assert.partialDeepStrictEqual(
            store.beginContinuationDispatch(binding, {
                ...context,
                hasActiveWork: true
            }),
            { dispatched: false, waitReason: "active_work_in_progress" }
        );
        assert.partialDeepStrictEqual(
            store.beginContinuationDispatch(binding, {
                ...context,
                mode: "automatic"
            }),
            { dispatched: false, stopReason: { code: "transport_unavailable" } }
        );
        assert.equal(store.get(binding).goal?.status, "completion_requested");
        const reservation = store.beginContinuationDispatch(binding, context);
        assert.ok(reservation.dispatched);
        assert.equal(reservation.revision, completion.revision + 1);
        assert.equal(reservation.remainingBudget.activeElapsedMs, elapsed);
        assert.partialDeepStrictEqual(store.get(binding), {
            revision: reservation.revision,
            goal: { status: "open", inFlightDispatch: { dispatchId: reservation.dispatchId } }
        });
        assert.throws(() => store.beginContinuationDispatch(binding, context), /Goal revision changed/u);
        assert.partialDeepStrictEqual(
            store.beginContinuationDispatch(binding, {
                ...context,
                expectedRevision: reservation.revision
            }),
            { dispatched: false, waitReason: "dispatch_in_flight" }
        );
    }
});

test("verified completion revokes an unclaimed dispatch and waits for an authorized claim", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-complete-dispatch-"));
    for (const dispatchState of ["pending", "acknowledged", "denied"] as const) {
        const store = createChatgptGoalStore(path.join(root.path, dispatchState));
        const { revision } = store.set(
            BINDING_A,
            chatgptGoalSetInputSchema.parse({
                ...setInput,
                acceptanceCriteria: ["Tests pass"],
                requiredChecks: ["test"]
            })
        );
        assert.equal(
            store.recordObservedCheck(BINDING_A, {
                source: "gateway_command",
                name: "test",
                outcome: "passed"
            }),
            true
        );
        const result = store.beginContinuationDispatch(BINDING_A, {
            expectedRevision: revision,
            mode: "user_confirmed",
            transportState: "user_confirmed_only"
        });
        assert.ok(result.dispatched);
        const { dispatchId } = result;
        const complete = (expectedRevision: number) =>
            store.update(
                BINDING_A,
                {
                    expectedRevision,
                    idempotencyKey: `verified-completion-${expectedRevision}`,
                    status: "completion_requested"
                },
                { hasActiveWork: false }
            );
        if (dispatchState === "pending") {
            assert.partialDeepStrictEqual(complete(revision), { goalStatus: "completed" });
            assert.partialDeepStrictEqual(store.get(BINDING_A).goal, {
                inFlightDispatch: null,
                recentDispatches: [{ dispatchId, status: "cancelled" }],
                observedUsage: { continuationsDispatched: 0 }
            });
            continue;
        }

        const claim = store.settleContinuationDispatch(BINDING_A, { dispatchId, outcome: "claimed" });
        assert.ok(claim.settlementToken);
        const verifying = complete(revision);
        assert.partialDeepStrictEqual(verifying, { goalStatus: "completion_requested", verificationStatus: "verified" });
        assert.partialDeepStrictEqual(
            store.beginContinuationDispatch(BINDING_A, {
                expectedRevision: verifying.revision,
                mode: "user_confirmed",
                transportState: "user_confirmed_only"
            }),
            { dispatched: false }
        );
        assert.partialDeepStrictEqual(store.get(BINDING_A).goal?.inFlightDispatch, { dispatchId, status: "claimed" });
        assert.deepEqual(
            store.settleContinuationDispatch(BINDING_A, {
                dispatchId,
                outcome: dispatchState,
                settlementToken: claim.settlementToken
            }),
            { settled: true, status: dispatchState }
        );

        const settled = store.get(BINDING_A);
        const wasDenied = dispatchState === "denied";
        assert.equal(settled.goal?.status, wasDenied ? "blocked" : "completion_requested");
        assert.partialDeepStrictEqual(complete(settled.revision), { goalStatus: "completed" });
        assert.partialDeepStrictEqual(store.get(BINDING_A).goal, {
            inFlightDispatch: null,
            recentDispatches: [{ dispatchId, status: dispatchState }],
            observedUsage: { continuationsDispatched: wasDenied ? 0 : 1 }
        });
    }
});

test("no-progress budget compares checkpoints against the last dispatch", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-progress-baseline-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    const { revision, goalId } = store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            ...setInput,
            remainingWork: ["Implement", "Verify"],
            budget: { maxNoProgressContinuations: 1 }
        })
    );
    const context = {
        mode: "user_confirmed",
        transportState: "user_confirmed_only"
    } as const;
    const first = store.beginContinuationDispatch(BINDING_A, { ...context, expectedRevision: revision });
    assert.ok(first.dispatched);
    const firstClaim = store.settleContinuationDispatch(BINDING_A, {
        dispatchId: first.dispatchId,
        outcome: "claimed"
    });
    assert.ok(firstClaim.settlementToken);
    assert.equal(
        store.settleContinuationDispatch(BINDING_A, {
            dispatchId: first.dispatchId,
            outcome: "acknowledged",
            settlementToken: firstClaim.settlementToken
        }).settled,
        true
    );
    assert.ok(goalId);
    assert.equal(
        store.recordWorkspaceMutation(BINDING_A, {
            observedProgress: "1".repeat(64),
            expectedGoalId: goalId
        }),
        true
    );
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
    const secondClaim = store.settleContinuationDispatch(BINDING_A, {
        dispatchId: second.dispatchId,
        outcome: "claimed"
    });
    assert.ok(secondClaim.settlementToken);
    assert.equal(
        store.settleContinuationDispatch(BINDING_A, {
            dispatchId: second.dispatchId,
            outcome: "acknowledged",
            settlementToken: secondClaim.settlementToken
        }).settled,
        true
    );
    assert.partialDeepStrictEqual(store.beginContinuationDispatch(BINDING_A, { ...context, expectedRevision: updated.revision }), {
        dispatched: false,
        stopped: true,
        stopReason: { code: "budget_no_progress_exhausted" }
    });
});

test("copied reports, repeat writes, and repeated validation cannot replenish no-progress runway", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-observed-progress-"));
    const directory = path.join(root.path, "goals");
    const store = createChatgptGoalStore(directory);
    const { revision, goalId } = store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            ...setInput,
            budget: { maxNoProgressContinuations: 1 }
        })
    );
    assert.ok(goalId);
    const created = Date.parse(store.get(BINDING_A).goal!.createdAt);
    const at = (offset: number) => new Date(created + offset).toISOString();
    const write = { observedProgress: "1".repeat(64), expectedGoalId: goalId };
    store.recordWorkspaceMutation(BINDING_A, { observedAt: at(1), ...write });
    const check = {
        source: "gateway_command",
        name: "test",
        outcome: "passed",
        startedAt: at(3),
        observedAt: at(4)
    } as const;
    const context = { mode: "user_confirmed", transportState: "user_confirmed_only" } as const;
    const first = store.beginContinuationDispatch(BINDING_A, {
        ...context,
        expectedRevision: revision,
        now: created + 2
    });
    assert.ok(first.dispatched);
    assert.equal(store.recordObservedCheck(BINDING_A, check), true);
    const firstClaim = store.settleContinuationDispatch(BINDING_A, {
        dispatchId: first.dispatchId,
        outcome: "claimed",
        now: created + 5
    });
    assert.ok(firstClaim.settlementToken);
    assert.equal(
        store.settleContinuationDispatch(BINDING_A, {
            dispatchId: first.dispatchId,
            outcome: "acknowledged",
            settlementToken: firstClaim.settlementToken,
            now: created + 6
        }).settled,
        true
    );

    const restarted = createChatgptGoalStore(directory);
    const updated = restarted.update(
        BINDING_A,
        {
            expectedRevision: revision,
            idempotencyKey: "reported-progress-only",
            progressPercent: 99,
            progressSummary: "Changed the report",
            evidence: ["A new self-reported claim"],
            remainingWork: ["A reworded next step"]
        },
        { now: created + 7 }
    );
    assert.equal(restarted.recordWorkspaceMutation(BINDING_A, { observedAt: at(8), ...write }), true);
    assert.equal(
        restarted.recordObservedCheck(BINDING_A, {
            ...check,
            startedAt: at(9),
            observedAt: at(10)
        }),
        true
    );
    const current = restarted.get(BINDING_A).goal;
    assert.equal(current?.observedUsage.lastDispatchProgress, 2);
    assert.equal(current?.workspaceProgressOperations.length, 1);
    assert.deepEqual(current?.validationProgressChecks, ["test"]);
    assert.partialDeepStrictEqual(
        restarted.beginContinuationDispatch(BINDING_A, {
            ...context,
            expectedRevision: updated.revision,
            now: created + 11,
            hasActiveWork: true
        }),
        { dispatched: false, stopped: false, waitReason: "active_work_in_progress" }
    );
    assert.partialDeepStrictEqual(
        restarted.beginContinuationDispatch(BINDING_A, {
            ...context,
            expectedRevision: updated.revision,
            now: created + 12
        }),
        {
            dispatched: false,
            stopped: true,
            stopReason: { code: "budget_no_progress_exhausted" }
        }
    );
});

test("pending-completion remediation preserves no-progress and failure counts", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-remediation-budget-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    const { revision } = store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            ...setInput,
            acceptanceCriteria: ["The test passes"],
            evidence: ["The test was run"],
            requiredChecks: ["test"],
            budget: { maxNoProgressContinuations: 2 }
        })
    );
    store.recordObservedCheck(BINDING_A, {
        source: "gateway_command",
        name: "test",
        outcome: "failed"
    });
    const context = { mode: "user_confirmed", transportState: "user_confirmed_only" } as const;
    for (let count = 0; count < 2; count++) {
        const dispatch = store.beginContinuationDispatch(BINDING_A, { ...context, expectedRevision: revision });
        assert.ok(dispatch.dispatched);
        const claim = store.settleContinuationDispatch(BINDING_A, {
            dispatchId: dispatch.dispatchId,
            outcome: "claimed"
        });
        assert.ok(claim.settlementToken);
        assert.equal(
            store.settleContinuationDispatch(BINDING_A, {
                dispatchId: dispatch.dispatchId,
                outcome: "acknowledged",
                settlementToken: claim.settlementToken
            }).settled,
            true
        );
    }
    const counts = { consecutiveNoProgress: 1, consecutiveFailures: 1 };
    assert.partialDeepStrictEqual(store.get(BINDING_A).goal?.observedUsage, counts);
    const requested = store.update(
        BINDING_A,
        {
            expectedRevision: revision,
            idempotencyKey: "remediation-budget-request",
            status: "completion_requested"
        },
        { hasActiveWork: false }
    );
    assert.equal(requested.goalStatus, "completion_requested");
    const reopened = store.update(BINDING_A, {
        expectedRevision: requested.revision,
        idempotencyKey: "remediation-budget-reopen",
        status: "open",
        humanSteering: true
    });
    assert.partialDeepStrictEqual(store.get(BINDING_A).goal?.observedUsage, counts);
    assert.partialDeepStrictEqual(store.beginContinuationDispatch(BINDING_A, { ...context, expectedRevision: reopened.revision }), {
        dispatched: false,
        stopped: true,
        stopReason: { code: "budget_no_progress_exhausted" }
    });
});

test("durable goal lifecycle is conversation-and-workspace scoped and revision-idempotent", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-chatgpt-goals-"));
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
        stopCode: "human_input_or_approval_required",
        blockerEvidence: {
            kind: "human_approval",
            attemptedRecovery: "Checked available permissions",
            requiredAction: "Operator must approve the requested operation"
        },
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
            assert.match(error.message, /different role, workspace, or session binding/u);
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
    assert.throws(() => restarted.set(reboundBinding, setInput), /revision changed; expected 3/u);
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
    assert.equal(afterReboundRestart.get(reboundBinding).goal?.title, "Second workspace objective");
    assert.throws(() => afterReboundRestart.get(BINDING_A), /different role, workspace, or session binding/u);
    assert.throws(
        () =>
            afterReboundRestart.clear(BINDING_A, {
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
    assert.equal(afterReboundRestart.get(BINDING_B).goal?.title, "Independent conversation B goal");
    assert.deepEqual(afterReboundRestart.get(BINDING_A), {
        status: "empty",
        revision: 5,
        goal: null
    });

    const records = readdirSync(directory).filter((entry) => entry.endsWith(".json"));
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
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-completion-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            ...setInput,
            acceptanceCriteria: ["Regression suite passes"],
            remainingWork: ["Run the regression suite"],
            budget: {
                maxContinuations: 6,
                maxWallTimeMinutes: 30,
                maxNoProgressContinuations: 2
            },
            continuationRequest: "requested"
        })
    );
    const update = (revision: number, key: string, patch: Record<string, unknown>) =>
        store.update(
            BINDING_A,
            chatgptGoalUpdateInputSchema.parse({
                expectedRevision: revision,
                idempotencyKey: key,
                ...patch
            })
        );
    assert.throws(() => update(1, "unfinished-goal-0001", { status: "completion_requested" }), /remaining work/u);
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
    assert.equal(
        chatgptGoalUpdateInputSchema.safeParse({
            expectedRevision: 5,
            idempotencyKey: "change-budget-0001",
            budget: { maxContinuations: 100 }
        }).success,
        false
    );
    assert.equal(
        chatgptGoalSetInputSchema.safeParse({
            ...setInput,
            budget: { maxContinuations: 101 }
        }).success,
        false
    );
});

test("legacy goal records retain idempotency and normalize stopped requests", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-upgrade-"));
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
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-lease-"));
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
    const leaseModule = new URL("../src/shared/runtime-directory-lease.ts", import.meta.url).href;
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
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-legacy-lock-"));
    const directory = path.join(root.path, "goals");
    mkdirSync(directory, { mode: 0o700 });
    mkdirSync(path.join(directory, ".write.lock"), { mode: 0o700 });
    const store = createChatgptGoalStore(directory);
    assert.throws(() => store.set(BINDING_A, setInput), /prior goal writer lock is unsettled/u);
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
            evidence: ["evidence", "evidence", "evidence", "evidence", "evidence", "evidence", "evidence", "evidence", "evidence"]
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

const SORT_KEY = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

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
    return sha256(canonicalJson([binding.conversationKey, binding.role, path.resolve(binding.workspace), binding.session]));
}

function writePrivateV1Record(directory: string, binding: typeof BINDING_A, record: Record<string, unknown>): string {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const digest = v1ScopeDigest(binding);
    const file = path.join(directory, `${digest}.json`);
    writeFileSync(file, JSON.stringify({ version: 1, scopeDigest: digest, ...record }), { mode: 0o600 });
    return file;
}

test("goal state transitions recheck overlapping Commands admitted by another gateway", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-command-fence-"));
    const independent = { ...BINDING_B, workspace: WORKSPACE_B };
    const options = { listBindings: () => [BINDING_A, independent] };
    const store = createChatgptGoalStore(root.path, options);
    const concurrent = createChatgptGoalStore(root.path, options);
    const { revision } = store.set(BINDING_A, {
        ...setInput,
        acceptanceCriteria: ["Tests pass"],
        requiredChecks: ["test"]
    });
    store.set(independent, setInput);
    assert.equal(
        store.recordObservedCheck(BINDING_A, {
            name: "test",
            source: "gateway_command",
            outcome: "passed"
        }),
        true
    );
    const context = {
        expectedRevision: revision,
        mode: "user_confirmed",
        transportState: "user_confirmed_only"
    } as const;
    const reserve = () => store.beginContinuationDispatch(BINDING_A, context);
    const claim = (dispatchId: string) =>
        store.settleContinuationDispatch(BINDING_A, {
            dispatchId,
            outcome: "claimed"
        });
    const settle = concurrent.beginWorkspaceCommand(path.join(BINDING_A.workspace, "subproject"));
    assert.partialDeepStrictEqual(reserve(), {
        dispatched: false,
        waitReason: "active_work_in_progress"
    });
    assert.throws(
        () =>
            store.clear(BINDING_A, {
                expectedRevision: revision,
                idempotencyKey: "clear-during-pending-command"
            }),
        /Commands.*still active/u
    );
    const unrelated = concurrent.beginWorkspaceCommand(WORKSPACE_B);
    const check = { mayHaveChanged: false, cleanupVerified: true };
    settle(check);
    const reserved = reserve();
    assert.ok(reserved.dispatched);
    const lateCommand = concurrent.beginWorkspaceCommand(BINDING_A.workspace);
    assert.deepEqual(claim(reserved.dispatchId), { settled: false, status: "cancelled" });
    assert.partialDeepStrictEqual(store.get(BINDING_A).goal, {
        inFlightDispatch: null,
        observedUsage: { continuationsDispatched: 0 }
    });
    const complete = (expectedRevision: number) =>
        store.update(
            BINDING_A,
            {
                expectedRevision,
                idempotencyKey: `complete-after-command-${expectedRevision}`,
                status: "completion_requested"
            },
            { hasActiveWork: false }
        );
    const pending = complete(revision);
    assert.partialDeepStrictEqual(pending, {
        goalStatus: "completion_requested",
        verificationStatus: "verified"
    });
    lateCommand(check);
    assert.partialDeepStrictEqual(complete(pending.revision), { goalStatus: "completed" });

    const paused = store.update(independent, {
        expectedRevision: 1,
        idempotencyKey: "pause-during-pending-command",
        status: "paused"
    });
    const resume = () =>
        store.update(independent, {
            expectedRevision: paused.revision,
            idempotencyKey: "resume-after-pending-command",
            status: "open"
        });
    assert.throws(resume, /Commands.*still active/u);
    unrelated(check);
    assert.equal(resume().revision, paused.revision + 1);
});

test("a damaged current goal record cannot block an independent conversation", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-record-isolation-"));
    const independent = { ...BINDING_B, workspace: WORKSPACE_B };
    const store = createChatgptGoalStore(root.path, { listBindings: () => [BINDING_A, independent] });
    store.set(BINDING_A, setInput);
    store.set(independent, setInput);
    assert.equal(
        store.recordObservedCheck(BINDING_A, {
            name: "test",
            source: "gateway_command",
            outcome: "passed"
        }),
        true
    );
    const { conversation } = goalBindingDigests(independent);
    const damaged = path.join(root.path, `${conversation}.json`);
    writeFileSync(damaged, `{"version":2,"conversationDigest":"${conversation}",`);

    assert.equal(store.get(BINDING_A).goal?.title, setInput.title);
    assert.equal(store.hasActiveGoalForWorkspace(BINDING_A.workspace), true);
    assert.equal(
        store.update(BINDING_A, {
            expectedRevision: 1,
            idempotencyKey: "independent-update",
            progressSummary: "Updated independently."
        }).revision,
        2
    );
    assert.throws(() => store.get(independent), /scoped goal record is invalid/u);
    assert.throws(() => store.hasActiveGoalForWorkspace(independent.workspace), /scoped goal record is invalid/u);
    assert.throws(() => store.listOperatorGoals(), /scoped goal record is invalid/u);

    const settle = store.beginWorkspaceCommand(BINDING_A.workspace);
    settle({ mayHaveChanged: true, cleanupVerified: true });
    const restarted = createChatgptGoalStore(root.path);
    assert.deepEqual(restarted.pendingWorkspaceCommands(BINDING_A.workspace), []);
    assert.partialDeepStrictEqual(restarted.get(BINDING_A).goal?.verifiedChecks, [{ name: "test", stale: true }]);

    writeFileSync(damaged, '{"version":1,');
    assert.throws(() => store.get(BINDING_A), /scoped goal record is invalid/u);
});

test("workspace invalidation compaction preserves the evidence fence for an orphaned active goal", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-invalidation-compaction-"));
    const independent = { ...BINDING_B, workspace: WORKSPACE_B };
    let bindings = [BINDING_A, independent];
    const store = createChatgptGoalStore(root.path, { listBindings: () => bindings });
    const { goalId } = store.set(BINDING_A, setInput);
    const { goalId: orphanId } = store.set(independent, setInput);
    assert.ok(goalId && orphanId);
    store.recordSharedWorkspaceMutation(independent.workspace);
    bindings = [BINDING_A];

    const file = path.join(root.path, "workspace-invalidations.json");
    const previous: Record<string, string> = JSON.parse(readFileSync(file, "utf8"));
    assert.ok(previous[orphanId]);
    for (let index = 0; index < 1024; index++) {
        const syntheticGoalId = "00000000-0000-4000-8000-" + index.toString(16).padStart(12, "0");
        previous[syntheticGoalId] = previous[orphanId];
    }
    writeFileSync(file, JSON.stringify(previous));

    store.recordSharedWorkspaceMutation(BINDING_A.workspace);
    const persisted = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(persisted).sort(SORT_KEY), [goalId, orphanId].sort(SORT_KEY));
    assert.equal(persisted[orphanId], previous[orphanId]);
});

test("unbound registration checks the conversation revision without exposing an active goal", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-unbound-registration-"));
    const store = createChatgptGoalStore(root.path);
    store.assertUnboundRegistration(CONVERSATION_A, 0);
    const { revision } = store.set(BINDING_A, setInput);
    assert.throws(
        () => store.assertUnboundRegistration(CONVERSATION_A, revision),
        (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /different role, workspace, or session binding/u);
            assert.equal(error.message.includes(setInput.title), false);
            return true;
        }
    );
    store.assertUnboundRegistration(CONVERSATION_B, 0);
    const cleared = store.clear(BINDING_A, { expectedRevision: revision, idempotencyKey: "unbound-registration-clear" });
    assert.throws(() => store.assertUnboundRegistration(CONVERSATION_A, 0), /revision changed/u);
    store.assertUnboundRegistration(CONVERSATION_A, cleared.revision);
});

test("active v1 records fail closed for non-owners until cleared by original owner", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-v1-active-"));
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

    assert.throws(() => store.assertUnboundRegistration(CONVERSATION_B, 0), /legacy v1 goal record cannot be attributed/u);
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
                assert.match(error.message, /legacy v1 goal record cannot be attributed/u);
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
    assert.throws(() => restarted.get({ ...BINDING_A, role: "worker" }), /different role, workspace, or session binding/u);
});

test("cleared v1 tombstones preserve owner receipts and do not block other bindings", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-v1-tombstone-"));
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
                requestDigest: sha256(canonicalJson({ operation: "clear", input: clearInput })),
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
    assert.throws(() => store.get(BINDING_A), /different role, workspace, or session binding/u);
});

test("multiple active v1 records can each be drained by their original owner", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-v1-multi-"));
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
    assert.throws(() => store.get(BINDING_A), /legacy v1 goal record cannot be attributed/u);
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
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-race-"));
    const directory = path.join(root.path, "goals");
    mkdirSync(directory, { mode: 0o700 });
    const goalsModule = new URL("../src/mcp/chatgpt-goals.ts", import.meta.url).href;
    const bindingWorker = {
        ...BINDING_A,
        role: "worker",
        session: "session-worker"
    };

    const runWriter = (binding: typeof BINDING_A, key: string, title: string) =>
        new Promise<{ readonly ok: boolean; readonly output: string }>((resolve, reject) => {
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
        });

    const [first, second] = await Promise.all([
        runWriter(BINDING_A, "race-orchestrator-01", "Orchestrator race goal"),
        runWriter(bindingWorker, "race-worker-00000001", "Worker race goal")
    ]);

    assert.equal(Number(first.ok) + Number(second.ok), 1);
    const loser = first.ok ? second : first;
    assert.match(loser.output, /(goal store is busy|different role, workspace, or session binding)/u);

    const store = createChatgptGoalStore(directory);
    const winnerBinding = first.ok ? BINDING_A : bindingWorker;
    const loserBinding = first.ok ? bindingWorker : BINDING_A;
    assert.equal(store.get(winnerBinding).status, "set");
    assert.equal(store.get(winnerBinding).revision, 1);
    assert.throws(() => store.get(loserBinding), /different role, workspace, or session binding/u);
    assert.equal(readdirSync(directory).filter((entry) => entry.endsWith(".json")).length, 1);
});

test("parseChatgptGoalCommand recognizes exact user commands and rejects quoted or generated prompts", () => {
    assert.deepEqual(parseChatgptGoalCommand("/goal"), { kind: "status" });
    assert.deepEqual(parseChatgptGoalCommand("/goal   "), { kind: "status" });
    assert.deepEqual(parseChatgptGoalCommand("/goal pause"), { kind: "pause" });
    assert.deepEqual(parseChatgptGoalCommand("/goal resume"), { kind: "resume" });
    assert.deepEqual(parseChatgptGoalCommand("/goal clear"), { kind: "clear" });
    assert.deepEqual(parseChatgptGoalCommand("/goal Implement retry backoff with tests"), {
        kind: "start",
        objective: "Implement retry backoff with tests"
    });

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

test("goal evidence cannot cross a replacement goal or a workspace mutation", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-evidence-fence-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    const first = store.set(BINDING_A, setInput);
    const cleared = store.clear(BINDING_A, {
        expectedRevision: first.revision,
        idempotencyKey: "goal-evidence-clear-0001"
    });
    const second = store.set(BINDING_A, {
        ...setInput,
        expectedRevision: cleared.revision,
        idempotencyKey: "goal-evidence-new-000001"
    });
    const goal = store.get(BINDING_A).goal;
    assert.ok(goal);
    assert.ok(first.goalId);
    assert.ok(second.goalId);

    const createdAt = Date.parse(goal.createdAt);
    const at = (offset: number) => new Date(createdAt + offset).toISOString();
    const observation = {
        source: "gateway_command",
        name: "test",
        outcome: "passed",
        startedAt: at(1),
        observedAt: at(3)
    } as const;
    assert.equal(
        store.recordObservedCheck(BINDING_A, {
            ...observation,
            expectedGoalId: first.goalId
        }),
        false
    );
    assert.equal(
        store.recordObservedCheck(BINDING_A, {
            ...observation,
            expectedGoalId: second.goalId,
            startedAt: at(-1)
        }),
        false
    );
    assert.equal(store.recordWorkspaceMutation(BINDING_A, { observedAt: at(2) }), true);
    assert.equal(
        store.recordObservedCheck(BINDING_A, {
            ...observation,
            expectedGoalId: second.goalId
        }),
        true
    );
    assert.partialDeepStrictEqual(store.get(BINDING_A).goal?.verifiedChecks.at(-1), {
        name: "test",
        stale: true
    });
    assert.equal(
        store.recordObservedCheck(BINDING_A, {
            ...observation,
            expectedGoalId: second.goalId,
            startedAt: at(4),
            observedAt: at(5)
        }),
        true
    );
    const verifiedGoal = store.get(BINDING_A).goal;
    assert.ok(verifiedGoal);
    const fresh = verifiedGoal.verifiedChecks.at(-1);
    assert.partialDeepStrictEqual(fresh, { name: "test", stale: false });
    assert.ok(fresh);
    const file = path.join(root.path, "goals", `${goalBindingDigests(BINDING_A).conversation}.json`);
    const record = JSON.parse(readFileSync(file, "utf8")) as { goal: Record<string, unknown> };
    const verifiedChecks = [
        { ...fresh, name: "typecheck", startedAt: undefined },
        { ...fresh, name: "validator:completed-task", source: "gateway_xacpx_validator" }
    ];
    writeFileSync(file, JSON.stringify({ ...record, goal: { ...record.goal, verifiedChecks } }));
    const [visible] = store.listOperatorGoals([{ ...BINDING_A, workspaceLabel: "Alpha" }]);
    assert.ok(visible);
    assert.partialDeepStrictEqual(visible.goal.verifiedChecks, [
        { name: "typecheck", stale: true },
        { name: "validator:completed-task", stale: true }
    ]);
    assert.deepEqual(visible.verification.passedChecks, []);
    assert.deepEqual(visible.verification.staleChecks, ["typecheck", "validator:completed-task"]);
});

test("fresh declared checks reconcile a retained validator failure", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-validator-rerun-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "validator-rerun-setup",
            title: "Repair validation",
            acceptanceCriteria: ["Typecheck and tests pass"],
            requiredChecks: ["typecheck", "test"]
        })
    );
    const initial = store.get(BINDING_A).goal!;
    const at = (offset: number) => new Date(Date.parse(initial.createdAt) + offset).toISOString();
    store.recordObservedCheck(BINDING_A, {
        source: "gateway_xacpx_validator",
        name: "validator:failed-task",
        startedAt: at(1),
        observedAt: at(5),
        outcome: "failed"
    });
    const pass = (name: string, started: number, completed: number) =>
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name,
            startedAt: at(started),
            observedAt: at(completed),
            outcome: "passed"
        });
    pass("test", 3, 8);
    pass("typecheck", 6, 9);
    assert.equal(evaluateGoalVerification(store.get(BINDING_A).goal!).status, "failed");
    for (let offset = 10; offset < 45; offset++) pass("lint", offset, offset);
    assert.deepEqual(evaluateGoalVerification(store.get(BINDING_A).goal!).failedChecks, ["validator:failed-task"]);

    pass("test", 5, 46);
    pass("typecheck", 46, 47);
    assert.equal(evaluateGoalVerification(store.get(BINDING_A).goal!).status, "failed");
    pass("test", 47, 48);
    const goal = store.get(BINDING_A).goal!;
    const verification = evaluateGoalVerification(goal);
    assert.equal(verification.status, "verified");
    assert.deepEqual(verification.remediatedValidatorFailures, ["validator:failed-task"]);
    assert.deepEqual(verification.passedChecks, ["lint", "test", "typecheck"]);
    assert.equal(evaluateGoalVerification({ ...goal, requiredChecks: [] }).status, "failed");
    assert.equal(goal.verifiedChecks.find((check) => check.name === "validator:failed-task")?.outcome, "failed");

    const completed = store.update(
        BINDING_A,
        chatgptGoalUpdateInputSchema.parse({
            expectedRevision: 1,
            idempotencyKey: "validator-rerun-complete",
            status: "completion_requested",
            evidence: ["Re-ran the declared checks"]
        }),
        { hasActiveWork: false }
    );
    assert.equal(completed.goalStatus, "completed");
    assert.deepEqual(completed.remediatedValidatorFailures, ["validator:failed-task"]);
});

test("gateway-observed verification promotes completion only when fresh checks pass without active work", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-verification-"));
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
    assert.equal(evaluateGoalVerification(store.get(BINDING_A).goal!).status, "stale");

    // Fresh passes for both required checks while work is still active must not finalize.
    const workspaceRevision = "a".repeat(64);
    store.recordObservedCheck(BINDING_A, {
        source: "gateway_command",
        name: "typecheck",
        outcome: "passed",
        workspaceRevision
    });
    store.recordObservedCheck(BINDING_A, {
        source: "gateway_command",
        name: "test",
        outcome: "passed",
        workspaceRevision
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
        { hasActiveWork: true, activeWorkSummary: "Commands is still running or queued for this workspace." }
    );
    assert.equal(whileBusy.goalStatus, "completion_requested");
    assert.equal(whileBusy.verificationStatus, "verified");
    // A held completion says why, instead of silently staying requested.
    assert.equal(whileBusy.completionHeldBy, "Commands is still running or queued for this workspace.");

    const withoutCapacity = store.update(
        BINDING_A,
        chatgptGoalUpdateInputSchema.parse({
            expectedRevision: 4,
            idempotencyKey: "verify-after-capacity-check",
            status: "completion_requested"
        }),
        { hasActiveWork: false, workspaceRevisionFailure: "observation_capacity" }
    );
    assert.equal(withoutCapacity.goalStatus, "completion_requested");
    assert.equal(withoutCapacity.verificationStatus, "unverified");
    assert.equal(withoutCapacity.workspaceRevisionFailure, "observation_capacity");
    assert.deepEqual(evaluateGoalVerification(store.get(BINDING_A).goal!).passedChecks, ["test", "typecheck"]);

    // Once idle, fresh passed checks promote to completed with verified stopReason.
    const finalized = store.update(
        BINDING_A,
        chatgptGoalUpdateInputSchema.parse({
            expectedRevision: 5,
            idempotencyKey: "verify-final-0000001",
            status: "completion_requested",
            remainingWork: [],
            evidence: ["All checks passed and settled"]
        }),
        { hasActiveWork: false, workspaceRevisions: { [workspaceExclusionKey(undefined)]: workspaceRevision } }
    );
    assert.equal(finalized.goalStatus, "completed");
    assert.equal(finalized.verificationStatus, "verified");
    assert.equal(finalized.completionHeldBy, undefined);
    const done = store.get(BINDING_A).goal;
    assert.equal(done?.status, "completed");
    assert.equal(done?.stopReason?.code, "completed_verified");
    assert.throws(
        () =>
            store.update(
                BINDING_A,
                chatgptGoalUpdateInputSchema.parse({
                    expectedRevision: 6,
                    idempotencyKey: "after-complete-00001",
                    progressPercent: 100
                })
            ),
        /completed goal must be cleared/u
    );
});

test("a late mutation receipt only invalidates checks that had already started", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-order-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    const { goalId } = store.set(BINDING_A, chatgptGoalSetInputSchema.parse(setInput));
    assert.ok(goalId);
    const opened = Date.parse(store.get(BINDING_A).goal!.createdAt);
    const at = (offset: number) => new Date(opened + offset).toISOString();
    const record = (name: string, started: number, settled: number) =>
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name,
            outcome: "passed",
            startedAt: at(started),
            observedAt: at(settled)
        });
    assert.equal(record("typecheck", 1, 2), true);
    assert.equal(record("test", 5, 6), true);
    assert.equal(store.recordWorkspaceMutation(BINDING_A, { observedAt: at(4), expectedGoalId: goalId }), true);
    assert.equal(store.recordWorkspaceMutation(BINDING_A, { observedAt: at(3), expectedGoalId: goalId }), true);
    const goal = store.get(BINDING_A).goal!;
    assert.equal(goal.lastWorkspaceMutationAt, at(4));
    assert.partialDeepStrictEqual(goal.verifiedChecks, [
        { name: "typecheck", stale: true, invalidatedAt: at(4) },
        { name: "test", stale: false }
    ]);
    assert.equal(record("lint", 4, 7), true);
    assert.equal(store.get(BINDING_A).goal?.verifiedChecks.find((check) => check.name === "lint")?.stale, true);
});

test("retrieving an older Commands result leaves a newer failure in effect", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-result-order-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            ...setInput,
            acceptanceCriteria: ["Tests pass"],
            requiredChecks: ["test"]
        })
    );
    const opened = Date.parse(store.get(BINDING_A).goal!.createdAt);
    const at = (offset: number) => new Date(opened + offset).toISOString();
    const record = (outcome: "passed" | "failed", started: number, retrieved: number) =>
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name: "test",
            outcome,
            startedAt: at(started),
            observedAt: at(retrieved)
        });
    assert.equal(record("failed", 2, 3), true);
    assert.equal(record("passed", 1, 4), true);
    const goal = store.get(BINDING_A).goal!;
    assert.deepEqual(
        goal.verifiedChecks.map((check) => check.outcome),
        ["passed", "failed"]
    );
    assert.deepEqual(evaluateGoalVerification(goal).failedChecks, ["test"]);
    assert.equal(goal.observedUsage.consecutiveFailures, 1);
});

test("verification keeps pending and unverified lifecycle outcomes separate from failures", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-check-lifecycle-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            ...setInput,
            acceptanceCriteria: ["All required checks pass"],
            requiredChecks: ["test", "typecheck", "lint", "build", "knip", "knip_production", "duplicates"]
        })
    );
    const opened = Date.parse(store.get(BINDING_A).goal!.createdAt);
    const at = (offset: number) => new Date(opened + offset).toISOString();
    const record = (
        name: string,
        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked",
        startedAt: number,
        observedAt: number
    ) =>
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name,
            outcome,
            startedAt: at(startedAt),
            observedAt: at(observedAt)
        });

    assert.equal(record("test", "failed", 1, 2), true);
    assert.equal(record("typecheck", "pending", 3, 4), true);
    assert.equal(record("lint", "interrupted", 5, 6), true);
    assert.equal(record("build", "unavailable", 7, 8), true);
    assert.equal(record("knip", "unknown", 9, 10), true);
    assert.equal(record("knip_production", "blocked", 11, 12), true);

    const goal = store.get(BINDING_A).goal!;
    const verification = evaluateGoalVerification(goal);
    assert.deepEqual(verification.failedChecks, ["test"]);
    assert.deepEqual(verification.pendingChecks, ["typecheck"]);
    assert.deepEqual(verification.interruptedChecks, ["lint"]);
    assert.deepEqual(verification.unavailableChecks, ["build"]);
    assert.deepEqual(verification.unknownChecks, ["knip"]);
    assert.deepEqual(verification.blockedChecks, ["knip_production"]);
    assert.equal(verification.status, "failed");
    assert.equal(goal.observedUsage.consecutiveFailures, 1);

    assert.equal(record("test", "passed", 13, 14), true);
    assert.equal(store.get(BINDING_A).goal?.observedUsage.consecutiveFailures, 0);
});

test("goal completion retains recorded requirements and fences evidence when they expand", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-requirements-"));
    const directory = path.join(root.path, "goals");
    const store = createChatgptGoalStore(directory);
    store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            ...setInput,
            acceptanceCriteria: ["Tests pass"],
            evidence: ["Validation results"]
        })
    );
    const opened = Date.parse(store.get(BINDING_A).goal!.createdAt);
    const at = (offset: number) => new Date(opened + offset).toISOString();
    const recordPass = (name: string, start: number, end: number) =>
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name,
            outcome: "passed",
            startedAt: at(start),
            observedAt: at(end)
        });
    const patch = (expectedRevision: number, idempotencyKey: string, values: Record<string, unknown>) =>
        chatgptGoalUpdateInputSchema.parse({ expectedRevision, idempotencyKey, ...values });

    assert.equal(recordPass("test", 1, 2), true);
    const incidental = store.update(
        BINDING_A,
        patch(1, "incidental-pass-1", {
            status: "completion_requested"
        }),
        { now: opened + 3, hasActiveWork: false }
    );
    assert.equal(incidental.goalStatus, "completion_requested");
    assert.equal(incidental.verificationStatus, "unverified");
    assert.equal(
        chatgptGoalUpdateInputSchema.safeParse({
            expectedRevision: 2,
            idempotencyKey: "unsupported-verify",
            requiredChecks: ["pretend_pass"]
        }).success,
        false
    );

    const expanded = store.update(
        BINDING_A,
        patch(2, "expand-requirements", {
            acceptanceCriteria: ["Tests pass", "Typechecks pass"],
            requiredChecks: ["test", "typecheck"]
        }),
        { now: opened + 5, hasActiveWork: false }
    );
    assert.equal(expanded.goalStatus, "completion_requested");
    assert.deepEqual(expanded.staleChecks, ["test"]);
    assert.equal(recordPass("test", 4, 6), true);
    assert.equal(recordPass("typecheck", 6, 7), true);

    const reopened = createChatgptGoalStore(directory);
    for (const [key, values] of [
        ["omit-stale-test-01", { requiredChecks: ["typecheck"] }],
        ["rewrite-criteria-01", { acceptanceCriteria: ["Typechecks pass"] }]
    ] as const) {
        assert.throws(
            () =>
                reopened.update(BINDING_A, patch(3, key, values), {
                    now: opened + 8,
                    hasActiveWork: false
                }),
            /requirements already recorded/u
        );
    }
    assert.equal(reopened.get(BINDING_A).revision, 3);
    assert.equal(evaluateGoalVerification(reopened.get(BINDING_A).goal!).status, "stale");
    assert.equal(recordPass("test", 8, 9), true);

    const complete = reopened.update(
        BINDING_A,
        patch(3, "all-declared-checks-pass", {
            status: "completion_requested"
        }),
        { now: opened + 10, hasActiveWork: false }
    );
    assert.equal(complete.goalStatus, "completed");
    assert.deepEqual(evaluateGoalVerification(reopened.get(BINDING_A).goal!).passedChecks, ["test", "typecheck"]);
});

test("continuation dispatch enforces budgets, single-flight, human precedence, active work, and ambiguous reconciliation", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-budgets-"));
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

    // A transport label alone never authorizes automatic dispatch: it needs fresh
    // per-turn readiness from a verified enrolled tab, on a qualified transport.
    const beforeAutomatic = store.get(BINDING_A);
    const readiness = { enrollmentId: "00000000-0000-4000-8000-0000000000e1", turnKey: "journal:1:prompt", observedAt: baseNow };
    for (const [transportState, automaticReadiness, pattern] of [
        ["unqualified", undefined, /verified enrolled ChatGPT tab and an observed, settled turn/u],
        ["unavailable", undefined, /verified enrolled ChatGPT tab/u],
        ["user_confirmed_only", undefined, /verified enrolled ChatGPT tab/u],
        ["qualified", undefined, /verified enrolled ChatGPT tab/u],
        ["user_confirmed_only", readiness, /verified enrolled ChatGPT tab/u],
        ["qualified", { ...readiness, observedAt: baseNow - 16_000 }, /readiness is stale/u],
        ["qualified", { ...readiness, observedAt: baseNow + 1000 }, /readiness is stale/u]
    ] as const) {
        const autoDenied = store.beginContinuationDispatch(BINDING_A, {
            mode: "automatic",
            expectedRevision: 1,
            transportState,
            ...(automaticReadiness && { automaticReadiness }),
            now: baseNow
        });
        assert.partialDeepStrictEqual(autoDenied, {
            dispatched: false,
            stopped: false,
            revision: 1,
            stopReason: { code: "transport_unavailable" },
            remainingBudget: { continuationsRemaining: 2 }
        });
        assert.equal(autoDenied.dispatched, false);
        assert.match(autoDenied.message, pattern);
        assert.deepEqual(store.get(BINDING_A), beforeAutomatic);
    }
    // Fresh readiness still defers to active work like any other reservation.
    assert.partialDeepStrictEqual(
        store.beginContinuationDispatch(BINDING_A, {
            mode: "automatic",
            expectedRevision: 1,
            transportState: "qualified",
            automaticReadiness: readiness,
            hasActiveWork: true,
            now: baseNow
        }),
        { dispatched: false, waitReason: "active_work_in_progress" }
    );
    assert.deepEqual(store.get(BINDING_A), beforeAutomatic);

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
    const firstClaim = store.settleContinuationDispatch(BINDING_A, {
        dispatchId: first.dispatchId,
        outcome: "claimed",
        now: baseNow + 3000
    });
    assert.ok(firstClaim.settlementToken);
    assert.equal(
        store.settleContinuationDispatch(BINDING_A, {
            dispatchId: first.dispatchId,
            outcome: "ambiguous",
            reason: "Acknowledgment timed out",
            settlementToken: firstClaim.settlementToken,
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
    assert.equal(store.get(BINDING_A).goal?.stopReason, null);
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

    // Steering cancelled an unclaimed reservation, leaving one turn available.
    const replacement = store.beginContinuationDispatch(BINDING_A, {
        mode: "user_confirmed",
        expectedRevision: 3,
        transportState: "user_confirmed_only",
        now: baseNow + 36_000
    });
    assert.ok(replacement.dispatched);
    const replacementClaim = store.settleContinuationDispatch(BINDING_A, {
        dispatchId: replacement.dispatchId,
        outcome: "claimed",
        now: baseNow + 37_000
    });
    assert.ok(replacementClaim.settlementToken);
    assert.equal(
        store.settleContinuationDispatch(BINDING_A, {
            dispatchId: replacement.dispatchId,
            outcome: "acknowledged",
            settlementToken: replacementClaim.settlementToken,
            now: baseNow + 38_000
        }).settled,
        true
    );

    // Both accepted turns consume the budget and further requests pause the goal.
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
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-operator-"));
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
    const matched = store.listOperatorGoals([{ ...BINDING_A, workspaceLabel: "alpha" }]);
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
            expectedRevision: 4,
            reason: "Confirmed all work in the old binding settled."
        }).status,
        "cleared"
    );
    assert.equal(store.listOperatorGoals([]).length, 0);
    assert.partialDeepStrictEqual(store.getLastOperatorClear(recordKey), {
        source: "operator_attestation",
        revision: 5,
        reason: "Confirmed all work in the old binding settled.",
        goal: { status: "cancelled" }
    });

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
            expectedRevision: 1,
            reason: "Confirmed the legacy coordinator has no work in flight."
        }).status,
        "cleared"
    );
    assert.equal(store.listOperatorGoals([]).length, 0);
    assert.partialDeepStrictEqual(store.getLastOperatorClear(v1Key), {
        source: "operator_attestation",
        revision: 2,
        goal: { title: "Orphaned v1 goal" }
    });
});

test("every observation of one command run updates a single goal check", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-run-"));
    const store = createChatgptGoalStore(root.path);
    store.set(BINDING_A, setInput);
    const goal = store.get(BINDING_A).goal!;
    const createdAt = Date.parse(goal.createdAt);
    const at = (offset: number) => new Date(createdAt + offset).toISOString();
    const observe = (executionId: string, outcome: "pending" | "passed" | "failed" | "blocked" | "unknown", offset: number) =>
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name: "test",
            outcome,
            executionId,
            expectedGoalId: goal.id,
            startedAt: at(1),
            observedAt: at(offset)
        });
    const runChecks = (executionId: string) => store.get(BINDING_A).goal!.verifiedChecks.filter((check) => check.executionId === executionId);

    // Hosted receipts and rejoins of one run, as a retried or coalesced caller
    // would see them: one pending check, refreshed in place.
    assert.equal(observe("run-a", "pending", 100), true);
    const [first] = runChecks("run-a");
    assert.equal(observe("run-a", "pending", 205), true);
    assert.equal(observe("run-a", "pending", 310), true);
    assert.deepEqual(
        runChecks("run-a").map(({ id, outcome, observedAt, startedAt }) => ({ id, outcome, observedAt, startedAt })),
        [{ id: first!.id, outcome: "pending", observedAt: at(310), startedAt: at(1) }]
    );

    // An unverified settlement gives way to the verified result; the result
    // settles the same check, keeps the run's start and is then final.
    assert.equal(observe("run-a", "blocked", 400), true);
    assert.equal(observe("run-a", "failed", 429), true);
    assert.equal(observe("run-a", "failed", 500), false);
    assert.equal(observe("run-a", "pending", 600), false);
    assert.equal(observe("run-a", "unknown", 700), false);
    // A delayed snapshot can never replace a result either.
    assert.deepEqual(
        runChecks("run-a").map(({ id, outcome, startedAt }) => ({ id, outcome, startedAt })),
        [{ id: first!.id, outcome: "failed", startedAt: at(1) }]
    );
    // Repeated result retrieval does not count the failure twice.
    assert.equal(store.get(BINDING_A).goal!.observedUsage.consecutiveFailures, 1);

    // A genuinely distinct run stays independently observable.
    assert.equal(observe("run-b", "pending", 800), true);
    assert.equal(observe("run-b", "pending", 900), true);
    assert.equal(runChecks("run-b").length, 1);
    assert.equal(store.get(BINDING_A).goal!.verifiedChecks.filter((check) => check.name === "test").length, 2);

    // The identity survives a restart, so a rejoin after one still settles
    // the same check rather than adding another.
    const restarted = createChatgptGoalStore(root.path);
    assert.equal(
        restarted.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name: "test",
            outcome: "passed",
            executionId: "run-b",
            expectedGoalId: goal.id,
            startedAt: at(1),
            observedAt: at(1000)
        }),
        true
    );
    assert.deepEqual(
        restarted
            .get(BINDING_A)
            .goal!.verifiedChecks.filter((check) => check.executionId === "run-b")
            .map(({ outcome }) => outcome),
        ["passed"]
    );
    // A malformed identity is refused rather than recorded unattributed.
    assert.equal(
        restarted.recordObservedCheck(BINDING_A, { source: "gateway_command", name: "test", outcome: "pending", executionId: "bad id\n" }),
        false
    );
});

test("a run started before a replacement goal is never attributed to it", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-run-replace-"));
    const store = createChatgptGoalStore(root.path);
    const { revision } = store.set(BINDING_A, setInput);
    const original = store.get(BINDING_A).goal!;
    const runStart = new Date(Date.parse(original.createdAt) + 1).toISOString();
    assert.equal(
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name: "test",
            outcome: "pending",
            executionId: "run-old",
            expectedGoalId: original.id,
            startedAt: runStart
        }),
        true
    );
    store.clear(BINDING_A, { idempotencyKey: "clear-goal-key-0001", expectedRevision: revision });
    const replacement = store.set(BINDING_A, { ...setInput, idempotencyKey: "set-goal-key-000002", expectedRevision: revision + 1 });
    const current = store.get(BINDING_A).goal!;
    assert.notEqual(current.id, original.id);
    // The old run's result names the goal current at delivery, but its start
    // predates that goal, so the evidence is not reassigned.
    assert.equal(
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name: "test",
            outcome: "passed",
            executionId: "run-old",
            expectedGoalId: current.id,
            startedAt: runStart
        }),
        false
    );
    assert.deepEqual(store.get(BINDING_A).goal!.verifiedChecks, []);
    assert.ok(replacement.revision > revision);
});

test("goal update surfaces unavailableChecks and pendingChecks, and focused tests never satisfy full-suite test", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-focused-checks-"));
    const store = createChatgptGoalStore(root.path);
    const { revision } = store.set(BINDING_A, {
        ...setInput,
        acceptanceCriteria: ["Typecheck and tests pass"],
        requiredChecks: ["typecheck", "test"]
    });
    // Passing focused test commands are NOT full-suite `test` checks.
    assert.equal(
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name: "test_file",
            outcome: "passed"
        }),
        true
    );
    assert.equal(
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name: "typecheck",
            outcome: "unavailable"
        }),
        true
    );
    assert.equal(
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name: "test",
            outcome: "pending"
        }),
        true
    );
    const updated = store.update(
        BINDING_A,
        {
            expectedRevision: revision,
            idempotencyKey: "goal-update-checks-visibility",
            evidence: ["Ran focused test_file"],
            status: "completion_requested"
        },
        { hasActiveWork: false }
    );
    assert.equal(updated.status, "updated");
    assert.equal(store.get(BINDING_A).goal?.status, "completion_requested");
    assert.deepEqual(updated.unavailableChecks, ["typecheck"]);
    assert.deepEqual(updated.pendingChecks, ["test"]);
    assert.deepEqual(updated.missingChecks, []);
});
