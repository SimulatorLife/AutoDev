import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { chatgptGoalProgressEvaluationSchema, compareStrings } from "@simulatorlife/autodev-core";
import { tryAcquireDirectoryLease } from "@simulatorlife/autodev-data/files";

import {
    chatgptGoalClearToolInputSchema,
    chatgptGoalSetInputSchema,
    chatgptGoalStartToolInputSchema,
    chatgptGoalUpdateToolInputSchema,
    checkInputCoverageKey,
    computeGoalRemainingBudget,
    createChatgptGoalStore,
    goalBindingDigests,
    goalChecksRequiringRevision,
    goalRevisionObservationSnapshot,
    summarizeGoalEvidence
} from "../src/mcp/chatgpt-goals.ts";
import { commandInputProofKey } from "../src/mcp/commands-catalogue.ts";

/**
The goal update the `update_goal` tool accepts: validated the way the public
tool validates it, and stripped of the raw command the store itself never sees.
*/
const goalUpdateInput = (input: Record<string, unknown>) => {
    const { rawCommand: _rawCommand, ...update } = chatgptGoalUpdateToolInputSchema.parse(input);
    return update;
};

/**
The coverage a check without an explicit narrower one is measured under: the
whole workspace with nothing excluded.
*/
const DEFAULT_COVERAGE = { version: 1 as const, roots: ["."], excluded: [] };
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
/**
A completion report that assesses each criterion as met, citing the given
gateway observations for every criterion.
*/
function completionReport(
    criteria: readonly string[],
    extra: { readonly observations?: readonly string[]; readonly failures?: readonly { observation: string; explanation: string }[] } = {}
) {
    return {
        summary: "Goal complete",
        criteria: criteria.map((criterion) => ({
            criterion,
            status: "met" as const,
            evidence: `Confirmed: ${criterion}`,
            ...(extra.observations && { observations: [...extra.observations] })
        })),
        failures: [...(extra.failures ?? [])],
        limitations: []
    };
}

test("long multiline goal commands are admitted and retain their objective after restart", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-long-"));
    const objective = "Detailed objective\n\n" + "- Requirement with evidence.\n".repeat(180) + "Final acceptance.";
    const rawCommand = `/goal ${objective}`;
    assert.ok(rawCommand.length > 4889);
    const input = chatgptGoalStartToolInputSchema.parse({ ...setInput, rawCommand });
    const store = createChatgptGoalStore(root.path);
    store.set(BINDING_A, input);
    const storedGoal = store.get(BINDING_A).goal;
    assert.ok(storedGoal);
    assert.match(storedGoal.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu);
    const restoredGoal = createChatgptGoalStore(root.path).get(BINDING_A).goal;
    assert.equal(restoredGoal?.id, storedGoal.id);
    assert.equal(restoredGoal?.objective, objective);

    // The tool accepts a /goal command of up to sixteen kibibytes and refuses one byte more.
    const boundary = "/goal ".padEnd(16 * 1024, "x");
    assert.ok(chatgptGoalStartToolInputSchema.safeParse({ ...setInput, rawCommand: boundary }).success);
    assert.equal(chatgptGoalStartToolInputSchema.safeParse({ ...setInput, rawCommand: boundary + "x" }).success, false);
});

test("durable continuation permits are binding-scoped, invalidation-safe and single-use across store instances", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-continuation-permit-"));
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

    const prompt = "Continue the goal.";
    const token = store.continuationPermits.issue(BINDING_A, attempt.dispatchId, revision, prompt, now);
    const reopened = createChatgptGoalStore(root.path);
    assert.equal(reopened.continuationPermits.hasUnclaimed(BINDING_A, attempt.dispatchId, revision, now), true);

    reopened.continuationPermits.invalidate(BINDING_A, { dispatchId: "00000000-0000-4000-8000-000000000000" });
    reopened.continuationPermits.invalidate(BINDING_A, { revision: revision - 1 });
    reopened.continuationPermits.invalidate({ ...BINDING_A, session: "other-session" }, { revision });
    assert.equal(reopened.continuationPermits.hasUnclaimed(BINDING_A, attempt.dispatchId, revision, now), true);

    assert.equal(reopened.continuationPermits.claim(BINDING_B, attempt.dispatchId, token, revision, now), null);
    assert.equal(reopened.continuationPermits.claim(BINDING_A, attempt.dispatchId, token, revision + 1, now), null);
    assert.equal(reopened.continuationPermits.claim(BINDING_A, "00000000-0000-4000-8000-000000000000", token, revision, now), null);
    assert.equal(reopened.continuationPermits.claim(BINDING_A, attempt.dispatchId, "wrong-token", revision, now), null);

    const claims = await Promise.all([
        Promise.try(() => store.continuationPermits.claim(BINDING_A, attempt.dispatchId, token, revision, now)),
        Promise.try(() => reopened.continuationPermits.claim(BINDING_A, attempt.dispatchId, token, revision, now))
    ]);
    assert.deepEqual(
        claims.filter((claim) => claim !== null),
        [{ prompt }]
    );
    assert.equal(store.continuationPermits.hasUnclaimed(BINDING_A, attempt.dispatchId, revision, now), false);
});

test("durable continuation permits are claimable while they are live", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-continuation-live-"));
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
    const token = store.continuationPermits.issue(BINDING_A, attempt.dispatchId, revision, "Continue the goal.", now);
    // The permit lives for fifteen minutes: a claim inside that window returns
    // the prompt, and a claim after it is refused.
    assert.equal(
        createChatgptGoalStore(root.path).continuationPermits.claim(BINDING_A, attempt.dispatchId, token, revision, now + 60_000)?.prompt,
        "Continue the goal."
    );
});

test("durable continuation permits expire at their stored TTL", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-continuation-expiry-"));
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
    const token = store.continuationPermits.issue(BINDING_A, attempt.dispatchId, revision, "Continue the goal.", now);
    assert.equal(
        createChatgptGoalStore(root.path).continuationPermits.claim(BINDING_A, attempt.dispatchId, token, revision, now + 16 * 60_000),
        null
    );
});

test("the continuation permit index follows the permits the records hold", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-permit-index-"));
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

    const indexFile = path.join(root.path, "continuation-permits.json");
    const { conversation } = goalBindingDigests(BINDING_A);
    const readIndex = () =>
        JSON.parse(readFileSync(indexFile, "utf8")) as {
            version: number;
            permits: Array<{ conversation: string; expiresAt: number }>;
        };

    // A conversation that holds no permit holds no index entry.
    assert.deepEqual(readIndex().permits, []);

    store.continuationPermits.issue(BINDING_A, attempt.dispatchId, revision, "Continue the goal.", now);
    assert.deepEqual(
        readIndex().permits.map((permit) => permit.conversation),
        [conversation]
    );

    // A store that lost its index indexes the records that hold a permit again.
    rmSync(indexFile);
    const rebuilt = createChatgptGoalStore(root.path);
    assert.equal(rebuilt.continuationPermits.hasCapacity(BINDING_B, now), true);
    assert.deepEqual(
        readIndex().permits.map((permit) => permit.conversation),
        [conversation]
    );

    // Invalidating the permit releases the slot it held.
    rebuilt.continuationPermits.invalidate(BINDING_A, { dispatchId: attempt.dispatchId });
    assert.deepEqual(readIndex().permits, []);
});

test("probe receipts and continuation permits verify tokens through shared SHA-256 matching", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-digest-match-"));
    const store = createChatgptGoalStore(root.path);
    const { revision } = store.set(BINDING_A, setInput);
    const now = Date.now();

    const receiptId = "00000000-0000-4000-8000-000000000001";
    const probeScope = { ...BINDING_A, role: "coordinator" } as const;
    store.probeReceipts.issue(BINDING_A.conversationKey, "coordinator", receiptId, now);
    const reportToken = store.probeReceipts.claim(probeScope, receiptId, revision, "ui://autodev/goal", now);
    assert.ok(reportToken);
    assert.equal(store.probeReceipts.report(probeScope, "wrong-report-token", revision, "acknowledged", now), false);
    assert.equal(store.probeReceipts.report(probeScope, reportToken, revision + 1, "acknowledged", now), false);
    assert.equal(store.probeReceipts.report(probeScope, reportToken, revision, "acknowledged", now), true);

    const attempt = store.beginContinuationDispatch(BINDING_A, {
        expectedRevision: revision,
        mode: "user_confirmed",
        transportState: "user_confirmed_only",
        now
    });
    assert.ok(attempt.dispatched);
    const token = store.continuationPermits.issue(BINDING_A, attempt.dispatchId, revision, "Continue the goal.", now);
    const { conversation } = goalBindingDigests(BINDING_A);
    const goalFile = path.join(root.path, `${conversation}.json`);
    const persisted = JSON.parse(readFileSync(goalFile, "utf8")) as {
        continuationPermit?: { tokenDigest: string };
    };
    persisted.continuationPermit!.tokenDigest = "0".repeat(64);
    writeFileSync(goalFile, JSON.stringify(persisted), "utf8");

    assert.equal(createChatgptGoalStore(root.path).continuationPermits.claim(BINDING_A, attempt.dispatchId, token, revision, now), null);
});

test("a required delegated role waits durably for authoritative readiness without charging continuation iterations", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-provider-wait-"));
    const store = createChatgptGoalStore(root.path);
    store.set(BINDING_A, setInput);
    const goal = store.get(BINDING_A).goal!;
    const { revision } = store.update(BINDING_A, {
        expectedRevision: 1,
        idempotencyKey: "provider-wait-0001",
        providerWaitRole: "worker"
    });
    const now = Date.now();
    const context = { expectedRevision: revision, mode: "user_confirmed", transportState: "user_confirmed_only" } as const;
    const observe = (state: "waiting" | "available" | "unobservable", at: number, expectedRevision = revision) =>
        createChatgptGoalStore(root.path).recordProviderWaitObservation(BINDING_A, {
            expectedGoalId: goal.id,
            expectedRevision,
            role: "worker",
            state,
            now: at
        });
    assert.partialDeepStrictEqual(store.beginContinuationDispatch(BINDING_A, { ...context, now }), {
        dispatched: false,
        stopped: false,
        waitReason: "provider_resource_wait"
    });
    assert.equal(observe("waiting", now), true);
    const restarted = createChatgptGoalStore(root.path);
    assert.partialDeepStrictEqual(restarted.get(BINDING_A).goal?.providerWait, {
        role: "worker",
        state: "waiting",
        nextCheckAt: new Date(now + 30_000).toISOString()
    });
    assert.equal(observe("unobservable", now + 30_000), true);
    assert.partialDeepStrictEqual(restarted.beginContinuationDispatch(BINDING_A, { ...context, now: now + 30_000 }), {
        dispatched: false,
        waitReason: "provider_resource_wait"
    });
    assert.equal(observe("available", now + 60_000, 1), false);
    assert.equal(observe("available", now + 60_000), true);
    assert.equal(observe("waiting", now + 59_000), false, "older observation must not overwrite a newer verdict");
    assert.equal(observe("waiting", now + 60_000), false, "equal-time competing observation is not new evidence");
    assert.partialDeepStrictEqual(restarted.beginContinuationDispatch(BINDING_A, { ...context, now: now + 80_000 }), {
        dispatched: false,
        waitReason: "provider_resource_wait"
    });
    assert.equal(observe("available", now + 80_000), true);
    const attempt = restarted.beginContinuationDispatch(BINDING_A, { ...context, now: now + 80_000 });
    assert.ok(attempt.dispatched);
    // A resource that disappears between reservation and claim cannot authorize a turn.
    assert.equal(observe("waiting", now + 81_000), true);
    assert.equal(
        restarted.settleContinuationDispatch(BINDING_A, {
            dispatchId: attempt.dispatchId,
            outcome: "claimed",
            now: now + 81_000
        }).settlementToken,
        undefined
    );
    assert.equal(restarted.get(BINDING_A).goal?.observedUsage.continuationsDispatched, 0);
    assert.equal(observe("available", now + 120_000), true);
    const next = restarted.beginContinuationDispatch(BINDING_A, { ...context, now: now + 120_000 });
    assert.ok(next.dispatched);
    const claim = restarted.settleContinuationDispatch(BINDING_A, {
        dispatchId: next.dispatchId,
        outcome: "claimed",
        now: now + 120_000
    });
    assert.ok(claim.settlementToken);
    assert.equal(
        restarted.settleContinuationDispatch(BINDING_A, {
            dispatchId: next.dispatchId,
            outcome: "acknowledged",
            settlementToken: claim.settlementToken,
            now: now + 121_000
        }).settled,
        true
    );
    assert.equal(restarted.get(BINDING_A).goal?.providerWait, null);
    assert.equal(restarted.get(BINDING_A).goal?.observedUsage.continuationsDispatched, 1);
});

test("provider waits respect pause, resumed revision, explicit steering and cancellation", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-provider-wait-steering-"));
    const store = createChatgptGoalStore(root.path);
    store.set(BINDING_A, setInput);
    const goal = store.get(BINDING_A).goal!;
    const wait = store.update(BINDING_A, {
        expectedRevision: 1,
        idempotencyKey: "provider-wait-steering-1",
        providerWaitRole: "validator"
    });
    const observation = {
        expectedGoalId: goal.id,
        expectedRevision: wait.revision,
        role: "validator",
        state: "available" as const
    };
    assert.equal(store.recordProviderWaitObservation(BINDING_A, observation), true);
    const paused = store.update(BINDING_A, {
        expectedRevision: wait.revision,
        idempotencyKey: "provider-wait-steering-2",
        status: "paused"
    });
    assert.equal(store.recordProviderWaitObservation(BINDING_A, { ...observation, expectedRevision: paused.revision }), false);
    assert.equal(store.get(BINDING_A).goal?.status, "paused");
    const resumed = store.update(
        BINDING_A,
        {
            expectedRevision: paused.revision,
            idempotencyKey: "provider-wait-steering-3",
            status: "open"
        },
        { hasActiveWork: false }
    );
    assert.partialDeepStrictEqual(store.get(BINDING_A).goal?.providerWait, { state: "pending", lastCheckedAt: null });
    assert.equal(store.recordProviderWaitObservation(BINDING_A, observation), false);
    const steered = store.update(BINDING_A, {
        expectedRevision: resumed.revision,
        idempotencyKey: "provider-wait-steering-4",
        humanSteering: true,
        progressSummary: "Continue with independent work"
    });
    assert.equal(store.get(BINDING_A).goal?.providerWait, null);
    const required = store.update(BINDING_A, {
        expectedRevision: steered.revision,
        idempotencyKey: "provider-wait-steering-5",
        providerWaitRole: "worker"
    });
    store.update(BINDING_A, {
        expectedRevision: required.revision,
        idempotencyKey: "provider-wait-steering-6",
        status: "cancelled"
    });
    assert.equal(store.get(BINDING_A).goal?.providerWait, null);
    assert.equal(store.get(BINDING_A).goal?.observedUsage.continuationsDispatched, 0);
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
        goalUpdateInput({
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
    // The acknowledged continuation is liveness evidence even though no
    // browser coordinator ever tracked this goal's liveness.
    const liveness = store.get(BINDING_A).goal?.liveness;
    assert.ok(liveness);
    assert.equal(liveness.pendingTurnKey, null);
    assert.equal(liveness.lastSettlementAt, store.get(BINDING_A).goal?.observedUsage.lastDispatchAt);
    assert.match(liveness.lastSettlementSummary ?? "", new RegExp(`Continuation ${second.dispatchId} acknowledged`, "u"));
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

    const file = path.join(root.path, `${goalBindingDigests(BINDING_A).conversation}.json`);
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

test("repeated observed failures never stop a goal: it stays open and keeps continuing", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-repeated-failures-"));
    const store = createChatgptGoalStore(root.path);
    const { revision, goalId } = store.set(BINDING_A, chatgptGoalSetInputSchema.parse(setInput));
    assert.ok(goalId);
    const createdAt = Date.parse(store.get(BINDING_A).goal!.createdAt);
    for (let index = 1; index <= 6; index += 1) {
        assert.equal(
            store.recordObservedCheck(BINDING_A, {
                source: "gateway_command",
                name: "test",
                outcome: "failed",
                startedAt: new Date(createdAt + index * 10).toISOString(),
                observedAt: new Date(createdAt + index * 10 + 1).toISOString(),
                expectedGoalId: goalId
            }),
            true
        );
    }
    const restarted = createChatgptGoalStore(root.path);
    const current = restarted.get(BINDING_A);
    // Recording observations is not a goal revision, and no failure count
    // turns into a stop: the model investigates and remediates instead.
    assert.equal(current.revision, revision);
    assert.equal(current.goal?.status, "open");
    assert.equal(current.goal?.stopReason, null);
    assert.equal(current.goal?.observedChecks.length, 6);
    const evidence = summarizeGoalEvidence(current.goal!);
    assert.deepEqual(
        evidence.outstanding.map(({ name, outcome }) => [name, outcome]),
        [["test", "failed"]]
    );
    assert.ok(
        restarted.beginContinuationDispatch(BINDING_A, {
            expectedRevision: revision,
            mode: "user_confirmed",
            transportState: "user_confirmed_only"
        }).dispatched
    );
});

test("recoverable caller stops stay open and can reach verified completion after restart", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-recovery-"));
    const store = createChatgptGoalStore(root.path);
    const { goalId } = store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            ...setInput,
            acceptanceCriteria: ["Implement and verify"],
            remainingWork: ["Resolve validation"]
        })
    );
    assert.ok(goalId);
    const created = Date.parse(store.get(BINDING_A).goal!.createdAt);
    const at = (offset: number) => new Date(created + offset).toISOString();
    const inputRevision = "a".repeat(64);
    const check = (name: string, outcome: "passed" | "failed", offset: number) =>
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name,
            outcome,
            startedAt: at(offset),
            observedAt: at(offset + 1),
            inputRevision,
            inputCoverage: DEFAULT_COVERAGE,
            expectedGoalId: goalId
        });
    check("typecheck", "passed", 10);
    check("test", "failed", 20);
    store.recordWorkspaceMutation(BINDING_A, { expectedGoalId: goalId, observedAt: at(30) });
    const attemptedStop = goalUpdateInput({
        expectedRevision: 1,
        idempotencyKey: "recoverable-stop-0001",
        status: "blocked",
        stopCode: "external_blocker",
        stopMessage: "Unrelated test failure and concurrent edits",
        progressPercent: 100
    });
    const rejected = store.update(BINDING_A, attemptedStop);
    assert.equal(rejected.goalStatus, "open");
    assert.match(rejected.recoveryRequired ?? "", /investigate failures/u);
    assert.deepEqual(store.update(BINDING_A, attemptedStop), rejected);
    const restarted = createChatgptGoalStore(root.path);
    const recovered = restarted.get(BINDING_A);
    assert.equal(recovered.goal?.status, "open");
    assert.equal(recovered.goal?.stopReason, null);
    assert.equal(recovered.goal?.progressPercent, 99);
    assert.equal(recovered.goal?.continuationRequest, "requested");
    assert.deepEqual(recovered.goal?.remainingWork, ["Resolve validation"]);
    const dispatch = restarted.beginContinuationDispatch(BINDING_A, {
        expectedRevision: rejected.revision,
        mode: "user_confirmed",
        transportState: "user_confirmed_only"
    });
    assert.ok(dispatch.dispatched);
    const claim = restarted.settleContinuationDispatch(BINDING_A, { dispatchId: dispatch.dispatchId, outcome: "claimed" });
    assert.ok(claim.settlementToken);
    assert.ok(
        restarted.settleContinuationDispatch(BINDING_A, {
            dispatchId: dispatch.dispatchId,
            outcome: "acknowledged",
            settlementToken: claim.settlementToken
        }).settled
    );
    check("typecheck", "passed", 40);
    check("test", "passed", 50);
    const passed = summarizeGoalEvidence(restarted.get(BINDING_A).goal!).passed.map(({ id }) => id);
    assert.equal(passed.length, 2);
    const completed = restarted.update(
        BINDING_A,
        goalUpdateInput({
            expectedRevision: dispatch.revision,
            idempotencyKey: "recovered-completion-0001",
            status: "completion_requested",
            remainingWork: [],
            evidence: ["Corrected failure and reran checks"],
            completionReport: completionReport(["Implement and verify"], { observations: passed })
        }),
        { hasActiveWork: false, inputRevisions: { [checkInputCoverageKey(DEFAULT_COVERAGE)]: inputRevision } }
    );
    assert.equal(completed.goalStatus, "completed");
    assert.partialDeepStrictEqual(restarted.get(BINDING_A).goal?.completion, {
        criteria: [{ criterion: "Implement and verify", origin: "agent", basis: "observed" }],
        failures: []
    });
    assert.equal(restarted.get(BINDING_A).goal?.progressPercent, 100);
    assert.equal(restarted.get(BINDING_A).goal?.stopReason?.code, "completed_verified");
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

test("an open goal that ran out of time says so on a read, before anything tries to continue it", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-idle-expiry-"));
    const store = createChatgptGoalStore(root.path);
    const { revision } = store.set(BINDING_A, chatgptGoalSetInputSchema.parse({ ...setInput, budget: { maxWallTimeMinutes: 1 } }));
    // A restart does not stop the clock, and neither does the absence of any turn.
    const read = createChatgptGoalStore(root.path).get(BINDING_A);
    assert.ok(read.goal);
    const expiry = Date.parse(read.goal.createdAt) + 60_000;
    assert.equal(computeGoalRemainingBudget(read.goal, expiry - 1).exhausted, null);

    const { exhausted, activeElapsedMs, wallTimeMinutesRemaining } = computeGoalRemainingBudget(read.goal, expiry);
    assert.deepEqual([activeElapsedMs, wallTimeMinutesRemaining], [60_000, 0]);
    assert.ok(exhausted);
    assert.match(exhausted.recovery, /clear this goal and start a new one/u);
    assert.equal(store.get(BINDING_A).goal?.status, "open", "a read records no stop");
    assert.equal(store.get(BINDING_A).goal?.observedUsage.activeElapsedMs, 0, "only a stop or a continuation banks the time");

    // The scheduler stops it for the same reason the read gave, and the paused goal still names the way out.
    const stopped = store.beginContinuationDispatch(BINDING_A, {
        expectedRevision: revision,
        mode: "user_confirmed",
        transportState: "user_confirmed_only",
        now: expiry
    });
    assert.ok(!stopped.dispatched);
    assert.partialDeepStrictEqual(stopped.stopReason, { code: exhausted.code, message: exhausted.message });
    const paused = store.get(BINDING_A).goal;
    assert.ok(paused);
    assert.equal(paused.status, "paused");
    assert.deepEqual(computeGoalRemainingBudget(paused, expiry + 86_400_000).exhausted, exhausted);
    assert.equal(computeGoalRemainingBudget(paused, expiry + 86_400_000).activeElapsedMs, 60_000, "a paused goal spends no time");
    assert.equal(computeGoalRemainingBudget({ ...paused, status: "completed" }, expiry).exhausted, null);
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
                completionReport: completionReport(["Tests pass"])
            },
            { hasActiveWork: true, activeWorkSummary: "A delegated task is still running.", now: expiry + 1 }
        );
    // A budget-stopped goal may request completion without resuming; a hold
    // leaves it in its stopped state rather than reopening it.
    assert.partialDeepStrictEqual(completion(current.revision), {
        goalStatus: "paused",
        completionHeldBy: "A delegated task is still running."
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

test("a held completion can reserve a remediation turn within the original wall-time budget", () => {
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
                budget: { maxWallTimeMinutes: 1 }
            })
        );
        const started = Date.parse(store.get(binding).goal!.createdAt);
        store.recordObservedCheck(binding, {
            source: "gateway_command",
            name: "test",
            outcome: "pending",
            startedAt: new Date(started + 500).toISOString(),
            observedAt: new Date(started + 600).toISOString()
        });
        // A held completion leaves the goal open to keep working.
        const completion = store.update(
            binding,
            {
                expectedRevision: revision,
                idempotencyKey: "check-pending-before-remediation",
                status: "completion_requested",
                completionReport: completionReport(["Tests pass"])
            },
            { now: started + 1000, hasActiveWork: false }
        );
        assert.equal(completion.goalStatus, "open");
        assert.match(completion.completionHeldBy ?? "", /Observed checks have not settled/u);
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
        assert.equal(store.get(binding).goal?.status, "open");
        const reservation = store.beginContinuationDispatch(binding, context);
        assert.ok(reservation.dispatched);
        // The goal never left `open`, so reserving the turn changes no revision.
        assert.equal(reservation.revision, completion.revision);
        assert.equal(reservation.remainingBudget.activeElapsedMs, elapsed);
        assert.partialDeepStrictEqual(store.get(binding), {
            revision: reservation.revision,
            goal: { status: "open", inFlightDispatch: { dispatchId: reservation.dispatchId } }
        });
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
                acceptanceCriteria: ["Tests pass"]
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
                    status: "completion_requested",
                    completionReport: completionReport(["Tests pass"])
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
        assert.equal(verifying.goalStatus, "open");
        assert.match(verifying.completionHeldBy ?? "", /continuation dispatch .* still in flight/u);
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
        assert.equal(settled.goal?.status, wasDenied ? "blocked" : "open");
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
    const evaluation = store.get(BINDING_A).goal?.progressEvaluations.at(-1);
    assert.ok(evaluation);
    assert.equal(chatgptGoalProgressEvaluationSchema.safeParse(evaluation).success, true);
});

test("unverified or unattributed validation cannot earn progress credit", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-unverified-progress-"));
    const store = createChatgptGoalStore(root.path);
    const { goalId } = store.set(BINDING_A, setInput);
    assert.ok(goalId);
    const check = { source: "gateway_command", name: "test", outcome: "passed" } as const;
    assert.equal(store.recordObservedCheck(BINDING_A, { ...check, expectedGoalId: goalId }), true);
    assert.equal(
        store.recordObservedCheck(BINDING_A, { ...check, name: "lint", inputRevision: "a".repeat(64), inputCoverage: DEFAULT_COVERAGE }),
        true
    );
    assert.deepEqual(store.get(BINDING_A).goal?.validationProgressChecks, []);
    assert.equal(
        store.recordObservedCheck(BINDING_A, {
            ...check,
            expectedGoalId: goalId,
            inputRevision: "a".repeat(64),
            inputCoverage: DEFAULT_COVERAGE
        }),
        true
    );
    assert.equal(store.get(BINDING_A).goal?.validationProgressChecks.length, 1);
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
        observedAt: at(4),
        expectedGoalId: goalId,
        inputRevision: "a".repeat(64),
        inputCoverage: DEFAULT_COVERAGE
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
    assert.equal(restarted.recordWorkspaceMutation(BINDING_A, { observedAt: at(8), ...write }), false);
    assert.equal(restarted.get(BINDING_A).goal?.lastWorkspaceMutationAt, at(1));
    assert.equal(restarted.get(BINDING_A).goal?.observedChecks.find((entry) => entry.name === "test")?.stale, false);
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
    // One distinct check newly passing counts once, however often it reruns.
    assert.equal(current?.validationProgressChecks.length, 1);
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

test("a held completion request preserves the no-progress count", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-remediation-budget-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    const { revision } = store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            ...setInput,
            acceptanceCriteria: ["The test passes"],
            evidence: ["The test was run"],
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
    const counts = { consecutiveNoProgress: 1 };
    assert.partialDeepStrictEqual(store.get(BINDING_A).goal?.observedUsage, counts);
    const [failure] = summarizeGoalEvidence(store.get(BINDING_A).goal!).outstanding;
    assert.ok(failure);
    const requested = store.update(
        BINDING_A,
        {
            expectedRevision: revision,
            idempotencyKey: "remediation-budget-request",
            status: "completion_requested",
            completionReport: completionReport(["The test passes"], {
                failures: [{ observation: failure.id, explanation: "Superseded by a later fix still being validated." }]
            })
        },
        { hasActiveWork: true, activeWorkSummary: "Validation is still running." }
    );
    assert.equal(requested.goalStatus, "open");
    assert.partialDeepStrictEqual(store.get(BINDING_A).goal?.observedUsage, counts);
    assert.partialDeepStrictEqual(store.beginContinuationDispatch(BINDING_A, { ...context, expectedRevision: requested.revision }), {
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

    const updateInput = goalUpdateInput({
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
        chatgptGoalUpdateToolInputSchema.safeParse({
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

    // The store holds one record per conversation and the indexes it keeps beside
    // them. The rebound conversation's record replaced the one it was rebound away
    // from, and no file in the store holds the other conversation's data.
    const files = readdirSync(directory).sort(compareStrings);
    assert.deepEqual(
        files,
        [
            "continuation-permits.json",
            `${goalBindingDigests(reboundBinding).conversation}.json`,
            `${goalBindingDigests(BINDING_B).conversation}.json`
        ].sort(compareStrings)
    );
    for (const file of files) {
        const stored = readFileSync(path.join(directory, file), "utf8");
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
            goalUpdateInput({
                expectedRevision: revision,
                idempotencyKey: key,
                ...patch
            }),
            { hasActiveWork: false }
        );
    const report = completionReport(["Regression suite passes"]);
    assert.throws(() => update(1, "unfinished-goal-0001", { status: "completion_requested", completionReport: report }), /remaining work/u);
    update(1, "pause-goal-key-0001", { status: "paused", rawCommand: "/goal pause" });
    assert.equal(store.get(BINDING_A).goal?.continuationRequest, "not_requested");
    update(2, "paused-request-0001", { continuationRequest: "requested" });
    assert.equal(store.get(BINDING_A).goal?.continuationRequest, "not_requested");
    update(3, "resume-goal-key-0001", { status: "open", continuationRequest: "requested" });
    assert.equal(store.get(BINDING_A).goal?.continuationRequest, "requested");
    update(4, "complete-goal-key-0001", {
        status: "completion_requested",
        evidence: ["Caller reports regression passed"],
        remainingWork: [],
        completionReport: report
    });
    for (const [key, patch] of [
        ["remove-evidence-0001", { evidence: [] }],
        ["remove-criteria-0001", { acceptanceCriteria: [] }],
        ["add-unfinished-0001", { remainingWork: ["Fix a failing check"] }]
    ] as const) {
        assert.throws(() => update(5, key, patch), /completed goal must be cleared/u);
        assert.equal(store.get(BINDING_A).revision, 5);
    }
    const restarted = createChatgptGoalStore(path.join(root.path, "goals"));
    const current = restarted.get(BINDING_A).goal;
    assert.equal(current?.status, "completed");
    // With no gateway observation behind it, the criterion is recorded as asserted.
    assert.partialDeepStrictEqual(current?.completion?.criteria, [{ criterion: "Regression suite passes", basis: "asserted" }]);
    assert.equal(current?.continuationRequest, "not_requested");
    assert.deepEqual(current?.budget, {
        maxContinuations: 6,
        maxWallTimeMinutes: 30,
        maxNoProgressContinuations: 2
    });
    assert.deepEqual(current?.acceptanceCriteria, ["Regression suite passes"]);
    assert.deepEqual(current?.remainingWork, []);
    assert.equal(
        chatgptGoalUpdateToolInputSchema.safeParse({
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
    const file = path.join(directory, `${goalBindingDigests(BINDING_A).conversation}.json`);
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
    const descriptor = tryAcquireDirectoryLease(directory, "exclusive");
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
    const leaseModule = import.meta.resolve("@simulatorlife/autodev-data/files");
    const child = spawnSync(
        process.execPath,
        [
            "--input-type=module",
            "-e",
            `import { tryAcquireDirectoryLease } from ${JSON.stringify(leaseModule)};
      if (tryAcquireDirectoryLease(process.argv[1], "exclusive") === null) process.exit(1);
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
        chatgptGoalUpdateToolInputSchema.safeParse({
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
        acceptanceCriteria: ["Tests pass"]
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
                status: "completion_requested",
                completionReport: completionReport(["Tests pass"])
            },
            { hasActiveWork: false }
        );
    // A Commands run another gateway admitted holds completion open.
    const pending = complete(revision);
    assert.equal(pending.goalStatus, "open");
    assert.match(pending.completionHeldBy ?? "", /workspace command/u);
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
    assert.partialDeepStrictEqual(restarted.get(BINDING_A).goal?.observedChecks, [{ name: "test", stale: true }]);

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
                    goalUpdateInput({
                        expectedRevision: 1,
                        idempotencyKey: `blocked-v1-upd-${other.role}-${other.session}`,
                        status: "paused",
                        rawCommand: "/goal pause"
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
                goalUpdateInput({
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
    // The losing writer left no record of its own: the store holds the winner's
    // record and the indexes it keeps beside it.
    assert.deepEqual(
        readdirSync(directory).sort(compareStrings),
        ["continuation-permits.json", `${goalBindingDigests(winnerBinding).conversation}.json`].sort(compareStrings)
    );
});

test("the goal tools accept only exact user commands and refuse quoted or generated prompts", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-command-"));
    const store = createChatgptGoalStore(root.path);

    // /goal <objective> registers the goal and keeps its objective.
    const registered = store.set(
        BINDING_A,
        chatgptGoalStartToolInputSchema.parse({ ...setInput, rawCommand: "/goal Implement retry backoff with tests" })
    );
    assert.equal(registered.status, "set");
    assert.equal(store.get(BINDING_A).goal?.objective, "Implement retry backoff with tests");

    // /goal pause and /goal resume drive the goal status.
    const paused = store.update(
        BINDING_A,
        goalUpdateInput({
            expectedRevision: registered.revision,
            idempotencyKey: "goal-command-pause-0001",
            status: "paused",
            rawCommand: "/goal pause"
        })
    );
    assert.equal(store.get(BINDING_A).goal?.status, "paused");
    const resumed = store.update(
        BINDING_A,
        goalUpdateInput({
            expectedRevision: paused.revision,
            idempotencyKey: "goal-command-resume-0001",
            status: "open",
            rawCommand: "/goal resume"
        })
    );
    assert.equal(store.get(BINDING_A).goal?.status, "open");

    // /goal clear removes the goal.
    const cleared = store.clear(
        BINDING_A,
        chatgptGoalClearToolInputSchema.parse({
            expectedRevision: resumed.revision,
            idempotencyKey: "goal-command-clear-0001",
            rawCommand: "/goal clear"
        })
    );
    assert.equal(cleared.status, "cleared");

    // /goal on its own asks for the status; it never registers a goal.
    assert.equal(chatgptGoalStartToolInputSchema.safeParse({ ...setInput, rawCommand: "/goal" }).success, false);
    assert.equal(chatgptGoalStartToolInputSchema.safeParse({ ...setInput, rawCommand: "/goal   " }).success, false);

    for (const nonCommand of [
        "",
        "  /goal indented",
        "> /goal quoted example",
        '"/goal quoted"',
        "`/goal inline code`",
        "Please run /goal fix bug",
        "/goals list",
        "[AutoDev goal continuation] /goal fake",
        "/goal bad\0byte"
    ]) {
        assert.equal(chatgptGoalStartToolInputSchema.safeParse({ ...setInput, rawCommand: nonCommand }).success, false, nonCommand);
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
    assert.partialDeepStrictEqual(store.get(BINDING_A).goal?.observedChecks.at(-1), {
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
    const fresh = verifiedGoal.observedChecks.at(-1);
    assert.partialDeepStrictEqual(fresh, { name: "test", stale: false });
    assert.ok(fresh);
    const file = path.join(root.path, "goals", `${goalBindingDigests(BINDING_A).conversation}.json`);
    const record = JSON.parse(readFileSync(file, "utf8")) as { goal: Record<string, unknown> };
    const observedChecks = [
        { ...fresh, name: "typecheck", startedAt: undefined },
        { ...fresh, name: "validator:completed-task", source: "gateway_xacpx_validator" }
    ];
    writeFileSync(file, JSON.stringify({ ...record, goal: { ...record.goal, observedChecks } }));
    const [visible] = store.listOperatorGoals([{ ...BINDING_A, workspaceLabel: "Alpha" }]);
    assert.ok(visible);
    assert.partialDeepStrictEqual(visible.goal.observedChecks, [
        { name: "typecheck", stale: true },
        { name: "validator:completed-task", stale: false }
    ]);
    // A pass with no recorded start is stale and can never back a criterion;
    // a validator pass, whose inputs the gateway did not measure, is labelled
    // unverified rather than fresh.
    assert.deepEqual(
        visible.evidence.passed.map(({ name, freshness }) => [name, freshness]),
        [
            ["typecheck", "stale"],
            ["validator:completed-task", "unverified"]
        ]
    );
});

test("an outstanding validator failure is explained, never concealed, when the goal completes", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-validator-explained-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "validator-explained-setup",
            title: "Repair validation",
            acceptanceCriteria: ["The parser change is covered by tests"]
        })
    );
    const initial = store.get(BINDING_A).goal!;
    const at = (offset: number) => new Date(Date.parse(initial.createdAt) + offset).toISOString();
    const inputRevision = "b".repeat(64);
    store.recordObservedCheck(BINDING_A, {
        source: "gateway_xacpx_validator",
        name: "validator:failed-task",
        startedAt: at(1),
        observedAt: at(5),
        outcome: "failed"
    });
    store.recordObservedCheck(BINDING_A, {
        source: "gateway_command",
        name: "test",
        scope: "paths=core/tests/parser.test.ts",
        startedAt: at(6),
        observedAt: at(8),
        outcome: "passed",
        inputRevision,
        inputCoverage: DEFAULT_COVERAGE
    });
    const evidence = summarizeGoalEvidence(store.get(BINDING_A).goal!);
    const [failure] = evidence.outstanding;
    const [pass] = evidence.passed;
    assert.ok(failure && pass);
    assert.deepEqual([failure.name, failure.outcome], ["validator:failed-task", "failed"]);
    assert.deepEqual([pass.name, pass.scope, pass.freshness], ["test", "paths=core/tests/parser.test.ts", "fresh"]);
    const options = { hasActiveWork: false, inputRevisions: { [checkInputCoverageKey(DEFAULT_COVERAGE)]: inputRevision } } as const;
    const request = (idempotencyKey: string, report: ReturnType<typeof completionReport>) =>
        store.update(
            BINDING_A,
            goalUpdateInput({ expectedRevision: 1, idempotencyKey, status: "completion_requested", completionReport: report }),
            options
        );

    // An unexplained failure blocks completion with the observation named.
    assert.throws(
        () => request("validator-unexplained", completionReport(["The parser change is covered by tests"], { observations: [pass.id] })),
        /Explain every outstanding observed failure.*validator:failed-task failed/u
    );
    // The scoped pass backs the criterion; the failure is explained, and both
    // are kept in the completion record.
    const completed = request(
        "validator-explained",
        completionReport(["The parser change is covered by tests"], {
            observations: [pass.id],
            failures: [{ observation: failure.id, explanation: "The validator reviewed an earlier draft that the scoped test now covers." }]
        })
    );
    assert.equal(completed.goalStatus, "completed");
    const goal = store.get(BINDING_A).goal!;
    assert.partialDeepStrictEqual(goal.completion, {
        criteria: [{ basis: "observed", observations: [{ id: pass.id, scope: "paths=core/tests/parser.test.ts" }] }],
        failures: [{ observation: { id: failure.id, outcome: "failed" } }]
    });
    assert.match(goal.stopReason?.message ?? "", /1 observed failures explained/u);
});

test("completion is model-directed: asserted criteria complete docs-only goals, observed failures never fabricate passes", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-model-directed-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "model-directed-set-01",
            rawCommand: "/goal Document the retry policy",
            title: "Document the retry policy",
            acceptanceCriteria: ["The retry policy is documented"],
            userRequirements: ["Link the policy from the README"],
            remainingWork: ["Write the section"]
        })
    );
    // Every refused request leaves the goal at revision 1.
    const complete = (idempotencyKey: string, report: unknown) =>
        store.update(
            BINDING_A,
            goalUpdateInput({
                expectedRevision: 1,
                idempotencyKey,
                status: "completion_requested",
                completionReport: report,
                remainingWork: []
            }),
            { hasActiveWork: false }
        );
    // The report must assess exactly the recorded criteria and requirements.
    assert.throws(
        () => complete("model-directed-partial", completionReport(["The retry policy is documented"])),
        /assess exactly the recorded acceptance criteria and user requirements/u
    );
    // A requirement the user stated cannot be waived.
    const waived = completionReport(["The retry policy is documented", "Link the policy from the README"]);
    assert.throws(
        () =>
            complete("model-directed-waived", {
                ...waived,
                criteria: waived.criteria.map((entry) => (entry.criterion.startsWith("Link") ? { ...entry, status: "not_applicable" } : entry))
            }),
        /cannot be waived/u
    );
    // ...nor removed or reworded.
    assert.throws(
        () =>
            store.update(
                BINDING_A,
                goalUpdateInput({
                    expectedRevision: 1,
                    idempotencyKey: "model-directed-reword",
                    userRequirements: ["Link it somewhere"]
                })
            ),
        /must be retained/u
    );
    // A failing observation cannot be cited as backing a criterion.
    store.recordObservedCheck(BINDING_A, { source: "gateway_command", name: "lint", outcome: "failed", startedAt: new Date().toISOString() });
    const [lint] = summarizeGoalEvidence(store.get(BINDING_A).goal!).outstanding;
    assert.ok(lint);
    assert.throws(
        () =>
            complete(
                "model-directed-cite-failure",
                completionReport(["The retry policy is documented", "Link the policy from the README"], {
                    observations: [lint.id],
                    failures: [{ observation: lint.id, explanation: "Pre-existing lint debt in an untouched package." }]
                })
            ),
        /cites observation .* which is failed/u
    );
    // With no tests, lint or builds required, an asserted, explained report completes.
    const done = complete(
        "model-directed-done",
        completionReport(["The retry policy is documented", "Link the policy from the README"], {
            failures: [{ observation: lint.id, explanation: "Pre-existing lint debt in an untouched package." }]
        })
    );
    assert.equal(done.goalStatus, "completed");
    const goal = store.get(BINDING_A).goal!;
    assert.partialDeepStrictEqual(goal.completion?.criteria, [
        { criterion: "Link the policy from the README", origin: "user", basis: "asserted" },
        { criterion: "The retry policy is documented", origin: "agent", basis: "asserted" }
    ]);
    assert.equal(goal.progressPercent, 100);
    assert.equal(goal.stopReason?.code, "completed_verified");
});

test("goal coverage keys are independent of declaration order but preserve coverage", () => {
    const left = {
        version: 1 as const,
        roots: ["."],
        excluded: [
            { path: "tmp", kind: "directory" as const },
            { path: ".pnpm-store", kind: "isolated" as const }
        ]
    };
    assert.equal(checkInputCoverageKey(left), checkInputCoverageKey({ ...left, excluded: [...left.excluded].reverse() }));
    assert.notEqual(
        checkInputCoverageKey(left),
        checkInputCoverageKey({ ...left, excluded: [{ path: "tmp", kind: "isolated" as const }, left.excluded[1]!] })
    );
    assert.notEqual(checkInputCoverageKey(left), checkInputCoverageKey({ ...left, excluded: [left.excluded[0]!] }));
    assert.notEqual(checkInputCoverageKey(left), checkInputCoverageKey({ ...left, roots: ["core"] }));
    assert.equal(checkInputCoverageKey(undefined), "");
});

test("completion observes only the latest eligible run of each check and scope", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-current-checks-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    store.set(BINDING_A, setInput);
    const created = Date.parse(store.get(BINDING_A).goal!.createdAt);
    const at = (offset: number) => new Date(created + offset).toISOString();
    const revision = "a".repeat(64);
    const record = (name: string, offset: number, outcome: "passed" | "failed", scope?: string) =>
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name,
            ...(scope !== undefined && { scope }),
            startedAt: at(offset),
            observedAt: at(offset + 1),
            outcome,
            ...(outcome === "passed" && {
                inputRevision: revision,
                inputCoverage: {
                    version: 1,
                    roots: ["."],
                    excluded: [{ path: `output-${offset}`, kind: "directory" }]
                }
            })
        });
    record("test", 10, "passed", "paths=a.test.ts");
    record("test", 20, "failed", "paths=a.test.ts");
    record("test", 30, "passed", "paths=b.test.ts");
    record("test", 40, "passed", "paths=b.test.ts");
    record("lint", 50, "passed");
    const goal = store.get(BINDING_A).goal!;
    assert.deepEqual(
        goalChecksRequiringRevision(goal).map(({ name, scope, inputCoverage }) => [name, scope, inputCoverage?.excluded[0]?.path]),
        [
            ["test", "paths=b.test.ts", "output-40"],
            ["lint", undefined, "output-50"]
        ]
    );
    const evidence = summarizeGoalEvidence(goal);
    assert.equal(evidence.outstanding.length, 1);
    assert.equal(evidence.outstanding[0]?.scope, "paths=a.test.ts");
    assert.equal(goal.observedChecks.length, 5);
});

test("goal completion refuses revision observations collected before a concurrent check or mutation", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-revision-snapshot-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    const criteria = ["Verify the input"];
    store.set(BINDING_A, chatgptGoalSetInputSchema.parse({ ...setInput, acceptanceCriteria: criteria }));
    const initial = store.get(BINDING_A).goal!;
    const at = (offset: number) => new Date(Date.parse(initial.createdAt) + offset).toISOString();
    const revision = "a".repeat(64);
    const record = (name: string, offset: number) =>
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name,
            outcome: "passed",
            inputRevision: revision,
            startedAt: at(offset),
            observedAt: at(offset + 1)
        });
    record("test", 10);
    const before = store.get(BINDING_A).goal!;
    const oldSnapshot = goalRevisionObservationSnapshot(before);
    const testId = before.observedChecks[0]!.id;
    const request = (key: string, snapshot: string) =>
        store.update(
            BINDING_A,
            goalUpdateInput({
                expectedRevision: 1,
                idempotencyKey: key,
                status: "completion_requested",
                completionReport: completionReport(criteria, { observations: [testId] })
            }),
            {
                hasActiveWork: false,
                inputRevisions: { [checkInputCoverageKey(DEFAULT_COVERAGE)]: revision },
                inputRevisionSnapshot: snapshot
            }
        );
    record("lint", 20);
    assert.throws(() => request("snapshot-concurrent-check", oldSnapshot), /evidence changed during input observation/u);
    const next = store.get(BINDING_A).goal!;
    assert.equal(next.status, "open");
    const newSnapshot = goalRevisionObservationSnapshot(next);
    store.recordWorkspaceMutation(BINDING_A, { observedAt: at(30) });
    assert.throws(() => request("snapshot-concurrent-mutation", newSnapshot), /evidence changed during input observation/u);
    assert.equal(store.get(BINDING_A).goal?.status, "open");
});

test("a previously verified pass survives a mutation only after matching fenced reobservation", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-reobserve-"));
    const directory = path.join(root.path, "goals");
    const store = createChatgptGoalStore(directory, { listBindings: () => [BINDING_A] });
    const criteria = ["Verify the inputs"];
    store.set(BINDING_A, chatgptGoalSetInputSchema.parse({ ...setInput, acceptanceCriteria: criteria }));
    const initial = store.get(BINDING_A).goal!;
    const at = (offset: number) => new Date(Date.parse(initial.createdAt) + offset).toISOString();
    const revision = "a".repeat(64);
    const coverage = { version: 1 as const, roots: ["."], excluded: [{ path: "tmp", kind: "directory" as const }] };
    for (const [index, name] of ["test", "lint"].entries()) {
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name,
            outcome: "passed",
            inputRevision: revision,
            inputCoverage: name === "test" ? coverage : DEFAULT_COVERAGE,
            startedAt: at(index * 10 + 1),
            observedAt: at(index * 10 + 2)
        });
    }
    assert.equal(store.recordWorkspaceMutation(BINDING_A, { observedAt: at(30) }), true);
    store.recordObservedCheck(BINDING_A, {
        source: "gateway_command",
        name: "typecheck",
        outcome: "passed",
        inputRevision: revision,
        startedAt: at(25),
        observedAt: at(40)
    });
    const restarted = createChatgptGoalStore(directory, { listBindings: () => [BINDING_A] });
    const before = restarted.get(BINDING_A).goal!;
    assert.deepEqual(
        goalChecksRequiringRevision(before).map(({ name }) => name),
        ["test", "lint"]
    );
    assert.ok(before.observedChecks.every(({ stale }) => stale));
    const testCheck = before.observedChecks.find(({ name }) => name === "test")!;
    const request = (expectedRevision: number, idempotencyKey: string, options: Parameters<typeof restarted.update>[2]) =>
        restarted.update(
            BINDING_A,
            goalUpdateInput({
                expectedRevision,
                idempotencyKey,
                status: "completion_requested",
                completionReport: completionReport(criteria)
            }),
            { hasActiveWork: true, ...options }
        );
    const unobserved = request(1, "reobserve-missing-proof", {
        inputRevisionSnapshot: goalRevisionObservationSnapshot(before),
        inputRevisions: { [checkInputCoverageKey(coverage)]: null, [checkInputCoverageKey(DEFAULT_COVERAGE)]: null }
    });
    const waiting = restarted.get(BINDING_A).goal!;
    assert.equal(waiting.observedChecks.find(({ name }) => name === "test")?.stale, true);
    assert.equal(goalChecksRequiringRevision(waiting).length, 2);
    const held = request(unobserved.revision, "reobserve-proved-coverage", {
        inputRevisionSnapshot: goalRevisionObservationSnapshot(waiting),
        inputRevisions: { [checkInputCoverageKey(coverage)]: revision, [checkInputCoverageKey(DEFAULT_COVERAGE)]: "b".repeat(64) }
    });
    const after = restarted.get(BINDING_A).goal!;
    assert.equal(held.goalStatus, "open");
    assert.deepEqual(
        after.observedChecks.map(({ name, stale, reobservationRequired }) => [name, stale, reobservationRequired]),
        [
            ["test", false, undefined],
            ["lint", true, undefined],
            ["typecheck", true, undefined]
        ]
    );
    assert.deepEqual(
        goalChecksRequiringRevision(after).map(({ id }) => id),
        [testCheck.id]
    );
    const completed = restarted.update(
        BINDING_A,
        goalUpdateInput({
            expectedRevision: held.revision,
            idempotencyKey: "reobserve-final-proof",
            status: "completion_requested",
            completionReport: completionReport(criteria, { observations: [testCheck.id] })
        }),
        {
            hasActiveWork: false,
            inputRevisionSnapshot: goalRevisionObservationSnapshot(after),
            inputRevisions: { [checkInputCoverageKey(coverage)]: revision }
        }
    );
    assert.equal(completed.goalStatus, "completed");
    assert.equal(restarted.get(BINDING_A).goal?.completion?.criteria[0]?.basis, "observed");
});

test("capacity-limited completion retains measured unaffected checks without certifying unmeasured coverage", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-partial-capacity-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    const criteria = ["Verify the inputs"];
    store.set(BINDING_A, chatgptGoalSetInputSchema.parse({ ...setInput, acceptanceCriteria: criteria }));
    const initial = store.get(BINDING_A).goal!;
    const at = (offset: number) => new Date(Date.parse(initial.createdAt) + offset).toISOString();
    const revision = "a".repeat(64);
    const names = ["test", "lint", "typecheck"];
    for (const [index, name] of names.entries()) {
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name,
            outcome: "passed",
            inputRevision: revision,
            inputCoverage: {
                version: 1,
                roots: ["."],
                excluded: [{ path: `output-${name}`, kind: "directory" }]
            },
            startedAt: at(index * 10 + 1),
            observedAt: at(index * 10 + 2)
        });
    }
    const before = store.get(BINDING_A).goal!;
    const [testCheck, lintCheck] = before.observedChecks;
    assert.ok(testCheck && lintCheck);
    const options = {
        hasActiveWork: true,
        inputRevisionSnapshot: goalRevisionObservationSnapshot(before),
        inputRevisionFailure: "observation_capacity" as const,
        inputRevisions: {
            [checkInputCoverageKey(testCheck.inputCoverage)]: revision,
            [checkInputCoverageKey(lintCheck.inputCoverage)]: "b".repeat(64)
        }
    };
    const held = store.update(
        BINDING_A,
        goalUpdateInput({
            expectedRevision: 1,
            idempotencyKey: "partial-capacity-held",
            status: "completion_requested",
            completionReport: completionReport(criteria, { observations: [testCheck.id] })
        }),
        options
    );
    assert.equal(held.goalStatus, "open");
    assert.equal(held.inputRevisionFailure, "observation_capacity");
    assert.deepEqual(
        store.get(BINDING_A).goal?.observedChecks.map(({ name, stale }) => [name, stale]),
        [
            ["test", false],
            ["lint", true],
            ["typecheck", false]
        ]
    );
});

test("completion waits for settled work and current evidence, then records the gateway's observations", () => {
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
            remainingWork: ["Run checks"]
        })
    );
    const criteria = ["Typecheck and tests pass"];
    const request = (
        expectedRevision: number,
        idempotencyKey: string,
        report: ReturnType<typeof completionReport>,
        options: Record<string, unknown>
    ) =>
        store.update(
            BINDING_A,
            goalUpdateInput({
                expectedRevision,
                idempotencyKey,
                status: "completion_requested",
                remainingWork: [],
                completionReport: report
            }),
            { hasActiveWork: false, ...options }
        );
    const opened = Date.parse(store.get(BINDING_A).goal!.createdAt);
    const at = (offset: number) => new Date(opened + offset).toISOString();
    const inputRevision = "a".repeat(64);
    const pass = (name: string, offset: number) =>
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name,
            outcome: "passed",
            startedAt: at(offset),
            observedAt: at(offset + 1),
            inputRevision,
            inputCoverage: DEFAULT_COVERAGE
        });
    pass("typecheck", 10);
    pass("test", 20);
    // A workspace edit makes the earlier passes stale: they cannot be cited.
    assert.equal(store.recordWorkspaceMutation(BINDING_A, { observedAt: at(30) }), true);
    const stale = summarizeGoalEvidence(store.get(BINDING_A).goal!).passed.map(({ id }) => id);
    assert.throws(
        () => request(1, "verify-stale-cite-01", completionReport(criteria, { observations: stale }), {}),
        /which is stale; rerun the check/u
    );

    pass("typecheck", 40);
    pass("test", 50);
    const fresh = summarizeGoalEvidence(store.get(BINDING_A).goal!).passed.map(({ id }) => id);
    const report = completionReport(criteria, { observations: fresh });
    // Active work holds a valid request open and says why.
    const whileBusy = request(1, "verify-while-busy-01", report, {
        hasActiveWork: true,
        activeWorkSummary: "Commands is still running or queued for this workspace."
    });
    assert.equal(whileBusy.goalStatus, "open");
    assert.equal(whileBusy.completionHeldBy, "Commands is still running or queued for this workspace.");
    assert.equal(whileBusy.evidence?.passed.length, 2);

    const withoutCapacity = request(whileBusy.revision, "verify-after-capacity-check", report, { inputRevisionFailure: "observation_capacity" });
    assert.equal(withoutCapacity.goalStatus, "open");
    assert.equal(withoutCapacity.inputRevisionFailure, "observation_capacity");

    // A cited pass whose inputs changed since it ran is refused.
    assert.throws(
        () =>
            request(withoutCapacity.revision, "verify-changed-inputs", report, {
                inputRevisions: { [checkInputCoverageKey(DEFAULT_COVERAGE)]: "c".repeat(64) }
            }),
        /which is stale/u
    );

    const finalized = request(withoutCapacity.revision, "verify-final-0000001", report, {
        inputRevisions: { [checkInputCoverageKey(DEFAULT_COVERAGE)]: inputRevision }
    });
    assert.equal(finalized.goalStatus, "completed");
    assert.equal(finalized.completionHeldBy, undefined);
    const done = store.get(BINDING_A).goal;
    assert.equal(done?.status, "completed");
    assert.equal(done?.stopReason?.code, "completed_verified");
    assert.deepEqual(
        done?.completion?.observations.passed.map(({ name, freshness }) => [name, freshness]),
        [
            ["typecheck", "fresh"],
            ["test", "fresh"]
        ]
    );
    assert.throws(
        () =>
            store.update(
                BINDING_A,
                goalUpdateInput({
                    expectedRevision: finalized.revision,
                    idempotencyKey: "after-complete-00001",
                    progressPercent: 100
                })
            ),
        /completed goal must be cleared/u
    );
});

test("verified settlement preserves only matching coverage and digest across restart and late receipts", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-coverage-fence-"));
    const store = createChatgptGoalStore(root.path);
    const { goalId } = store.set(BINDING_A, setInput);
    assert.ok(goalId);
    const opened = Date.parse(store.get(BINDING_A).goal!.createdAt);
    const at = (offset: number) => new Date(opened + offset).toISOString();
    const coverage = { ...DEFAULT_COVERAGE, excluded: [{ path: "tmp", kind: "directory" as const }] };
    const revision = "a".repeat(64);
    const proofKey = commandInputProofKey(coverage, revision);
    const record = (name: string, started: number, inputCoverage = coverage, inputRevision = revision) =>
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name,
            outcome: "passed",
            startedAt: at(started),
            observedAt: at(100),
            expectedGoalId: goalId,
            inputCoverage,
            inputRevision
        });
    assert.equal(record("same", 5), true);
    assert.equal(record("different-coverage", 5, DEFAULT_COVERAGE), true);
    assert.equal(record("different-revision", 5, coverage, "b".repeat(64)), true);
    assert.equal(store.recordWorkspaceMutation(BINDING_A, { observedAt: at(20), expectedGoalId: goalId, unchangedInputProofKey: proofKey }), true);
    const restarted = createChatgptGoalStore(root.path);
    const stale = (name: string) => restarted.get(BINDING_A).goal?.observedChecks.find((check) => check.name === name)?.stale;
    assert.equal(stale("same"), false);
    assert.equal(stale("different-coverage"), true);
    assert.equal(stale("different-revision"), true);

    // An older unknown mutation cannot overwrite the later preservation
    // fence, but it does invalidate a matching check that predated it.
    assert.equal(restarted.recordWorkspaceMutation(BINDING_A, { observedAt: at(4), expectedGoalId: goalId }), true);
    assert.equal(stale("same"), false);
    assert.equal(record("late-matching", 10), true);
    assert.equal(record("late-older", 3), true);
    assert.equal(record("late-different", 10, DEFAULT_COVERAGE), true);
    assert.equal(stale("late-matching"), false);
    assert.equal(stale("late-older"), true);
    assert.equal(stale("late-different"), true);

    // Another coverage's mutation fence cannot preserve the first proof.
    const otherProof = commandInputProofKey(DEFAULT_COVERAGE, revision);
    assert.equal(
        restarted.recordWorkspaceMutation(BINDING_A, { observedAt: at(30), expectedGoalId: goalId, unchangedInputProofKey: otherProof }),
        true
    );
    assert.equal(stale("same"), true);
    assert.equal(record("new-other", 25, DEFAULT_COVERAGE), true);
    assert.equal(stale("new-other"), false);
    assert.equal(restarted.recordWorkspaceMutation(BINDING_A, { observedAt: at(30), expectedGoalId: goalId }), true);
    assert.equal(stale("new-other"), true, "an equally timed unknown mutation must win");
});

test("durable command settlement preserves exact-root evidence but overlapping roots and recovery remain conservative", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-shared-coverage-fence-"));
    const nested = { ...BINDING_B, workspace: path.join(BINDING_A.workspace, "nested") };
    const options = { listBindings: () => [BINDING_A, nested] };
    const store = createChatgptGoalStore(root.path, options);
    const coverage = { ...DEFAULT_COVERAGE, excluded: [{ path: "tmp", kind: "directory" as const }] };
    const revision = "c".repeat(64);
    const proofKey = commandInputProofKey(coverage, revision);
    for (const binding of [BINDING_A, nested]) {
        const { goalId } = store.set(binding, setInput);
        assert.ok(goalId);
        const createdAt = store.get(binding).goal!.createdAt;
        assert.equal(
            store.recordObservedCheck(binding, {
                source: "gateway_command",
                name: "test",
                outcome: "passed",
                expectedGoalId: goalId,
                startedAt: createdAt,
                observedAt: createdAt,
                inputRevision: revision,
                inputCoverage: coverage
            }),
            true
        );
    }
    const settle = store.beginWorkspaceCommand(BINDING_A.workspace);
    settle({ mayHaveChanged: true, cleanupVerified: true, unchangedInputProofKey: proofKey });
    const restarted = createChatgptGoalStore(root.path, options);
    assert.deepEqual(restarted.pendingWorkspaceCommands(BINDING_A.workspace), []);
    assert.equal(restarted.get(BINDING_A).goal?.observedChecks[0]?.stale, false);
    assert.equal(restarted.get(nested).goal?.observedChecks[0]?.stale, true);
    restarted.beginWorkspaceCommand(BINDING_A.workspace);
    const pending = restarted.pendingWorkspaceCommands(BINDING_A.workspace);
    assert.equal(pending.length, 1);
    restarted.recoverWorkspaceCommands(pending);
    assert.equal(createChatgptGoalStore(root.path, options).get(BINDING_A).goal?.observedChecks[0]?.stale, true);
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
    assert.partialDeepStrictEqual(goal.observedChecks, [
        { name: "typecheck", stale: true, invalidatedAt: at(4) },
        { name: "test", stale: false }
    ]);
    assert.equal(record("lint", 4, 7), true);
    assert.equal(store.get(BINDING_A).goal?.observedChecks.find((check) => check.name === "lint")?.stale, true);
});

test("retrieving an older Commands result leaves a newer failure in effect", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-result-order-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            ...setInput,
            acceptanceCriteria: ["Tests pass"]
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
        goal.observedChecks.map((check) => check.outcome),
        ["passed", "failed"]
    );
    assert.deepEqual(
        summarizeGoalEvidence(goal).outstanding.map(({ name, outcome }) => [name, outcome]),
        [["test", "failed"]]
    );
    assert.deepEqual(summarizeGoalEvidence(goal).passed, []);
});

test("evidence keeps pending runs separate from outstanding results that need an explanation", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-check-lifecycle-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    store.set(BINDING_A, chatgptGoalSetInputSchema.parse({ ...setInput, acceptanceCriteria: ["The change is validated"] }));
    const opened = Date.parse(store.get(BINDING_A).goal!.createdAt);
    const at = (offset: number) => new Date(opened + offset).toISOString();
    const record = (
        name: string,
        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked",
        startedAt: number,
        observedAt: number,
        scope?: string
    ) =>
        store.recordObservedCheck(BINDING_A, {
            source: "gateway_command",
            name,
            outcome,
            startedAt: at(startedAt),
            observedAt: at(observedAt),
            ...(scope && { scope })
        });

    assert.equal(record("test", "failed", 1, 2), true);
    assert.equal(record("typecheck", "pending", 3, 4), true);
    assert.equal(record("lint", "interrupted", 5, 6), true);
    assert.equal(record("build", "unavailable", 7, 8), true);
    assert.equal(record("knip", "unknown", 9, 10), true);
    assert.equal(record("duplicates", "blocked", 11, 12), true);
    // A scoped run is a distinct check: it neither hides nor replaces the
    // whole-suite failure.
    assert.equal(record("test", "passed", 13, 14, "workspaces=core"), true);

    const evidence = summarizeGoalEvidence(store.get(BINDING_A).goal!);
    assert.deepEqual(
        evidence.outstanding.map(({ name, outcome }) => [name, outcome]),
        [
            ["test", "failed"],
            ["lint", "interrupted"],
            ["build", "unavailable"],
            ["knip", "unknown"],
            ["duplicates", "blocked"]
        ]
    );
    assert.deepEqual(
        evidence.pending.map(({ name }) => name),
        ["typecheck"]
    );
    assert.deepEqual(
        evidence.passed.map(({ name, scope }) => [name, scope]),
        [["test", "workspaces=core"]]
    );

    const explainedOutstanding = evidence.outstanding.map(({ id }) => ({ observation: id, explanation: "Unrelated to this change." }));
    const held = store.update(
        BINDING_A,
        goalUpdateInput({
            expectedRevision: 1,
            idempotencyKey: "lifecycle-pending-hold",
            status: "completion_requested",
            completionReport: completionReport(["The change is validated"], { failures: explainedOutstanding })
        }),
        { hasActiveWork: false }
    );
    assert.equal(held.goalStatus, "open");
    assert.match(held.completionHeldBy ?? "", /Observed checks have not settled/u);
});

test("the agent refines acceptance criteria while user requirements persist across restarts", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-requirements-"));
    const directory = path.join(root.path, "goals");
    const store = createChatgptGoalStore(directory);
    store.set(
        BINDING_A,
        chatgptGoalSetInputSchema.parse({
            ...setInput,
            acceptanceCriteria: ["Tests pass"],
            userRequirements: ["Keep the public API unchanged"]
        })
    );
    const patch = (expectedRevision: number, idempotencyKey: string, values: Record<string, unknown>) =>
        goalUpdateInput({ expectedRevision, idempotencyKey, ...values });
    // There is no fixed validation plan to declare.
    for (const legacy of [{ requiredChecks: ["test"] }, { status: "completion_requested" }]) {
        assert.equal(
            chatgptGoalUpdateToolInputSchema.safeParse({ expectedRevision: 1, idempotencyKey: "legacy-plan-0001", ...legacy }).success,
            false
        );
    }
    assert.equal(chatgptGoalSetInputSchema.safeParse({ ...setInput, requiredChecks: ["test"] }).success, false);

    // Criteria are the agent's to refine as the work clarifies them.
    const refined = store.update(
        BINDING_A,
        patch(1, "refine-criteria-01", { acceptanceCriteria: ["The parser handles empty input", "Docs describe the change"] })
    );
    assert.equal(refined.status, "updated");
    // User requirements may grow, never shrink.
    store.update(BINDING_A, patch(2, "add-requirement-01", { userRequirements: ["Keep the public API unchanged", "Note it in the changelog"] }));
    assert.throws(
        () => store.update(BINDING_A, patch(3, "drop-requirement-01", { userRequirements: ["Note it in the changelog"] })),
        /must be retained/u
    );

    const reopened = createChatgptGoalStore(directory).get(BINDING_A).goal!;
    assert.deepEqual(reopened.acceptanceCriteria, ["The parser handles empty input", "Docs describe the change"]);
    assert.deepEqual(reopened.userRequirements, ["Keep the public API unchanged", "Note it in the changelog"]);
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
    assert.match(first.prompt, /"dispatchId":"[0-9a-f-]{36}"/u);
    // A continuation prompt is never a user command: the goal store refuses it.
    assert.throws(() => store.set(BINDING_A, { ...setInput, rawCommand: first.prompt }), /requires a \/goal <objective> command/u);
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
        goalUpdateInput({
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
        goalUpdateInput({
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
                goalUpdateInput({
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
    const runChecks = (executionId: string) => store.get(BINDING_A).goal!.observedChecks.filter((check) => check.executionId === executionId);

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
    // Repeated result retrieval records the failure once.
    assert.equal(runChecks("run-a").length, 1);

    // A genuinely distinct run stays independently observable.
    assert.equal(observe("run-b", "pending", 800), true);
    assert.equal(observe("run-b", "pending", 900), true);
    assert.equal(runChecks("run-b").length, 1);
    assert.equal(store.get(BINDING_A).goal!.observedChecks.filter((check) => check.name === "test").length, 2);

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
            .goal!.observedChecks.filter((check) => check.executionId === "run-b")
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
    assert.deepEqual(store.get(BINDING_A).goal!.observedChecks, []);
    assert.ok(replacement.revision > revision);
});

test("persisted workspace-only revisions retain outcomes without claiming comparable input coverage after restart", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-coverage-migration-"));
    const store = createChatgptGoalStore(root.path);
    const { revision } = store.set(BINDING_A, setInput);
    const original = store.get(BINDING_A).goal!;
    const observedAt = new Date(Date.parse(original.createdAt) + 2).toISOString();
    store.recordObservedCheck(BINDING_A, {
        source: "gateway_command",
        name: "test",
        outcome: "passed",
        startedAt: new Date(Date.parse(original.createdAt) + 1).toISOString(),
        observedAt
    });
    const file = path.join(root.path, `${goalBindingDigests(BINDING_A).conversation}.json`);
    const persisted = JSON.parse(readFileSync(file, "utf8")) as {
        goal: Record<string, unknown> & { observedChecks: Record<string, unknown>[] };
        receipts: { response: Record<string, unknown> }[];
    };
    Object.assign(persisted.goal.observedChecks[0]!, {
        workspaceRevision: "a".repeat(64),
        workspaceExclusions: [{ path: "tmp", kind: "directory" }],
        reobservationRequired: true
    });
    persisted.goal.workspaceRevisionFailure = "entry_limit";
    writeFileSync(file, JSON.stringify(persisted));

    const restarted = createChatgptGoalStore(root.path);
    const recovered = restarted.get(BINDING_A).goal!;
    assert.equal(recovered.id, original.id);
    assert.equal(recovered.inputRevisionFailure, undefined);
    assert.partialDeepStrictEqual(recovered.observedChecks, [{ outcome: "passed", stale: true, invalidatedAt: observedAt }]);
    assert.equal(recovered.observedChecks[0]?.inputRevision, undefined);
    assert.equal(recovered.observedChecks[0]?.reobservationRequired, undefined);
    assert.deepEqual(goalChecksRequiringRevision(recovered), []);
    assert.equal(summarizeGoalEvidence(recovered).passed[0]?.freshness, "stale");

    restarted.update(BINDING_A, {
        expectedRevision: revision,
        idempotencyKey: "coverage-migration-0001",
        progressSummary: "Rechecking against current input coverage"
    });
    const rewritten = readFileSync(file, "utf8");
    for (const field of ["workspaceRevision", "workspaceExclusions", "workspaceRevisionFailure"]) {
        assert.equal(rewritten.includes(field), false, field);
    }
});

test("records written under the fixed verification plan migrate into the model-directed form", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-migration-"));
    const store = createChatgptGoalStore(root.path);
    const set = { ...setInput, acceptanceCriteria: ["Typecheck passes"] };
    const { revision } = store.set(BINDING_A, set);
    const opened = Date.parse(store.get(BINDING_A).goal!.createdAt);
    store.recordObservedCheck(BINDING_A, {
        source: "gateway_command",
        name: "test",
        outcome: "failed",
        startedAt: new Date(opened + 1).toISOString(),
        observedAt: new Date(opened + 2).toISOString()
    });
    const file = path.join(root.path, `${goalBindingDigests(BINDING_A).conversation}.json`);
    const current = JSON.parse(readFileSync(file, "utf8")) as {
        goal: Record<string, unknown> & { observedUsage: Record<string, unknown>; checkpoints: Record<string, unknown>[] };
        receipts: { response: Record<string, unknown> }[];
    };
    const { observedChecks, checkpoints, ...goal } = current.goal;
    const legacy = {
        ...current,
        goal: {
            ...goal,
            status: "completion_requested",
            requiredChecks: ["typecheck", "test"],
            verifiedChecks: observedChecks,
            verificationPlanChangedAt: null,
            validationProgressChecks: ["typecheck"],
            observedUsage: { ...goal.observedUsage, consecutiveFailures: 1 },
            stopReason: { code: "repeated_failures", message: "Stopped after repeated failures.", recordedAt: new Date(opened + 3).toISOString() },
            checkpoints: checkpoints.map(({ passedCheckCount, ...checkpoint }) => ({
                ...checkpoint,
                status: "completion_requested",
                verifiedCheckCount: passedCheckCount
            }))
        },
        receipts: current.receipts.map((receipt) => ({
            ...receipt,
            response: { ...receipt.response, verificationStatus: "unverified", missingChecks: ["typecheck", "test"] }
        }))
    };
    writeFileSync(file, JSON.stringify(legacy));

    const migrated = createChatgptGoalStore(root.path).get(BINDING_A);
    assert.equal(migrated.revision, revision);
    // Required checks become criteria the agent can refine; observations,
    // including the failure, are kept; a pending completion request reopens.
    assert.deepEqual(migrated.goal?.acceptanceCriteria, ["Typecheck passes", "The typecheck check passes", "The test check passes"]);
    assert.deepEqual(migrated.goal?.userRequirements, []);
    assert.equal(migrated.goal?.status, "open");
    assert.partialDeepStrictEqual(migrated.goal?.observedChecks, [{ name: "test", outcome: "failed" }]);
    assert.equal(migrated.goal?.stopReason?.code, "external_blocker");
    assert.equal(migrated.goal?.completion, null);
    assert.equal(migrated.goal?.validationProgressChecks.length, 1);
    assert.match(migrated.goal!.validationProgressChecks[0]!, /^[0-9a-f]{16}$/u);
    assert.partialDeepStrictEqual(migrated.goal?.checkpoints, [{ status: "open", passedCheckCount: 0 }]);
    assert.equal(Object.hasOwn(migrated.goal!.observedUsage, "consecutiveFailures"), false);
    // A retried mutation replays its migrated receipt.
    const replay = createChatgptGoalStore(root.path).set(BINDING_A, set);
    assert.equal(replay.revision, revision);
    assert.equal(Object.hasOwn(replay, "verificationStatus"), false);
    assert.equal(Object.hasOwn(replay, "missingChecks"), false);
    // The migrated record is written back in the current form on its next change.
    createChatgptGoalStore(root.path).update(
        BINDING_A,
        goalUpdateInput({ expectedRevision: revision, idempotencyKey: "post-migration-0001", progressSummary: "Migrated" })
    );
    const rewritten = readFileSync(file, "utf8");
    for (const legacyField of [
        "requiredChecks",
        "verifiedChecks",
        "verificationPlanChangedAt",
        "consecutiveFailures",
        "verificationStatus",
        "completion_requested"
    ]) {
        assert.equal(rewritten.includes(legacyField), false, legacyField);
    }
});
