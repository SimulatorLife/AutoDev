import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, linkSync, mkdtempSync, openSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { type ManagedTurnReservation, ManagedTurnReservations } from "@simulatorlife/autodev-core";

import type { OpencliExecutionLookupResult } from "../src/providers/opencli-role.ts";
import { inspectSpecializedTurns, SpecializedTurnRecovery } from "../src/router/specialized-turn-recovery.ts";
import { authorizeManagedTurnReceipt, openManagedTurnReceipt, settleManagedTurnReceipt } from "../src/shared/managed-turn-receipt.ts";
import { writeAndSyncPrivateRecord } from "../src/shared/private-record.ts";
import { ACP_EXECUTOR_SETTLED } from "../src/xacpx/executor-supervisor.ts";

const LIMIT = { perSession: null, acrossSessions: 1 };

function reservation(): ManagedTurnReservation {
    const id = randomUUID();
    return { id, owner: "standalone:" + id, provider: "fixture", model: "fixture", subject: id, sessionId: id };
}

/**
An ACP turn whose supervisor ran, tried to clean up and could not prove it.
*/
function failedAcpTurn(store: SpecializedTurnRecovery, capacity: ManagedTurnReservations, pid: number) {
    const turn = { ...reservation(), sessionId: "coordinator" };
    assert.equal(capacity.acquire(turn, { perSession: null, acrossSessions: 2 }), null);
    const fd = openManagedTurnReceipt(store.reserveManaged(turn, 123, "acp"), turn.id);
    authorizeManagedTurnReceipt(fd);
    const executor = store.bindExecutor(turn.id, turn.owner);
    assert.equal(store.registerExecutor(turn.id, turn.owner, pid), true);
    writeFileSync(executor.receiptPath, "failed=observation_failed\n");
    settleManagedTurnReceipt(fd, false);
    closeSync(fd);
    return { turn, executor };
}

test("registered specialized turns retain capacity on disconnect and restart until the supervisor settles and exits", (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-specialized-recovery-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    let isAlive = true;
    let isObservable = true;
    const observation = {
        readStart: () => {
            if (!isObservable) throw new Error("process observation failed");
            return isAlive ? "start" : null;
        },
        isAlive: () => !isObservable || isAlive
    };
    let capacity = new ManagedTurnReservations();
    let store = new SpecializedTurnRecovery(directory, capacity, observation);
    t.after(() => store.close());
    const turn = reservation();
    assert.equal(capacity.acquire(turn, LIMIT), null);
    const receipt = store.reserve(turn);
    assert.equal(inspectSpecializedTurns(directory).reservations[0]?.state, "awaiting_registration");
    assert.equal(store.authorize(turn.id, "foreign", 123), false);
    assert.equal(store.authorize(turn.id, turn.owner, 123), true);
    assert.equal(store.authorize(turn.id, turn.owner, 123), false);
    assert.equal(store.acceptsStartedEvidence(turn.id, "foreign"), false);
    isObservable = false;
    assert.equal(store.acceptsStartedEvidence(turn.id, turn.owner), true);
    assert.equal(capacity.reportLifecycle(turn.id, turn.owner, "started"), true);
    assert.equal(store.startedState(turn.id), "unknown");
    assert.equal(store.unsettledIds().has(turn.id), false, "unobservable owner still blocks replacement");
    assert.equal(capacity.denial(reservation(), LIMIT), "agent_limit_across_sessions");
    const unknown = capacity.occupancy((id) => store.startedState(id));
    assert.deepEqual(unknown.running, []);
    assert.equal(unknown.isComplete, false);
    isObservable = true;
    assert.equal(capacity.occupancy((id) => store.startedState(id)).running.length, 1);
    assert.equal(store.release(turn.id, turn.owner), false);
    store.reconcile(() => false);
    assert.equal(capacity.denial(reservation(), LIMIT), "agent_limit_across_sessions");

    assert.throws(() => new SpecializedTurnRecovery(directory, new ManagedTurnReservations(), observation), /already has an owner/u);
    store.close();
    capacity = new ManagedTurnReservations();
    store = new SpecializedTurnRecovery(directory, capacity, observation);
    assert.equal(capacity.denial(reservation(), LIMIT), "agent_limit_across_sessions");
    const fd = openSync(receipt, "a");
    try {
        writeAndSyncPrivateRecord(fd, ACP_EXECUTOR_SETTLED);
    } finally {
        closeSync(fd);
    }
    store.reconcile(() => false);
    assert.equal(capacity.denial(reservation(), LIMIT), "agent_limit_across_sessions", "receipt alone cannot release a live supervisor");
    isAlive = false;
    store.reconcile(() => false);
    assert.equal(capacity.denial(reservation(), LIMIT), null);
    assert.equal(store.owns(turn.id), false);
});

test("never-authorized specialized reservations can be recovered without a supervisor receipt", (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-specialized-recovery-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    let capacity = new ManagedTurnReservations();
    let store = new SpecializedTurnRecovery(directory, capacity);
    t.after(() => store.close());
    const turn = reservation();
    assert.equal(capacity.acquire(turn, LIMIT), null);
    store.reserve(turn);
    store.reconcile(() => true);
    assert.equal(capacity.denial(reservation(), LIMIT), "agent_limit_across_sessions");
    store.close();
    capacity = new ManagedTurnReservations();
    store = new SpecializedTurnRecovery(directory, capacity);
    assert.equal(store.owns(turn.id), false);
    assert.equal(capacity.denial(reservation(), LIMIT), null);
});

test("missing, failed, or replaced receipts never certify an authorized specialized turn", (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-specialized-recovery-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const capacity = new ManagedTurnReservations();
    const store = new SpecializedTurnRecovery(directory, capacity, { readStart: () => "start", isAlive: () => false });
    t.after(() => store.close());
    const turn = reservation();
    assert.equal(capacity.acquire(turn, LIMIT), null);
    const receipt = store.reserve(turn);
    assert.equal(store.authorize(turn.id, turn.owner, 123), true);
    writeFileSync(receipt, "failed=termination_failed\n");
    assert.equal(inspectSpecializedTurns(directory).reservations[0]?.state, "unverified");
    store.reconcile(() => false);
    assert.equal(capacity.denial(reservation(), LIMIT), "agent_limit_across_sessions");
    const original = openSync(receipt, "r");
    try {
        rmSync(receipt);
        store.reconcile(() => false);
        assert.equal(capacity.denial(reservation(), LIMIT), "agent_limit_across_sessions");
        writeFileSync(receipt, ACP_EXECUTOR_SETTLED, { mode: 0o600 });
        store.reconcile(() => false);
        assert.equal(capacity.denial(reservation(), LIMIT), "agent_limit_across_sessions");
    } finally {
        closeSync(original);
    }
});

test("an unreadable specialized recovery index cannot silently reset capacity", (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-specialized-recovery-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const capacity = new ManagedTurnReservations();
    const store = new SpecializedTurnRecovery(directory, capacity);
    t.after(() => store.close());
    const turn = reservation();
    assert.equal(capacity.acquire(turn, LIMIT), null);
    store.reserve(turn);
    rmSync(path.join(directory, "reservations.json"));
    assert.deepEqual(inspectSpecializedTurns(directory), { status: "unreadable", reservations: [] });
    store.close();
    assert.throws(() => new SpecializedTurnRecovery(directory, new ManagedTurnReservations()), /recovery index is missing/u);
});

test("managed turn ownership survives ingress replacement and lost settlement reply", (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-managed-recovery-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    let isAlive = true;
    const observation = { readStart: () => "start", isAlive: () => isAlive };
    let capacity = new ManagedTurnReservations();
    let store = new SpecializedTurnRecovery(directory, capacity, observation);
    t.after(() => store.close());
    const turn = reservation();
    assert.equal(capacity.acquire(turn, LIMIT), null);
    const file = store.reserveManaged(turn, process.pid);
    const fd = openManagedTurnReceipt(file, turn.id);
    try {
        authorizeManagedTurnReceipt(fd);
        assert.equal(store.release(turn.id, turn.owner), false);
        store.reconcile(() => false);
        store.close();
        capacity = new ManagedTurnReservations();
        store = new SpecializedTurnRecovery(directory, capacity, observation);
        assert.equal(capacity.denial(reservation(), LIMIT), "agent_limit_across_sessions");
        assert.equal(store.release(turn.id, "foreign"), false);
        settleManagedTurnReceipt(fd, true);
        // No release RPC: reconciliation reads the original receipt.
        store.reconcile(() => true);
        assert.equal(capacity.denial(reservation(), LIMIT), null);
        assert.equal(store.owns(turn.id), false);
        isAlive = false;
    } finally {
        closeSync(fd);
    }
});

test("managed turn crash before dispatch is reclaimable but authorized unknown and quarantined turns are not", (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-managed-recovery-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    let isAlive = true;
    const observation = { readStart: () => "start", isAlive: () => isAlive };
    let capacity = new ManagedTurnReservations();
    let store = new SpecializedTurnRecovery(directory, capacity, observation);
    t.after(() => store.close());
    const before = reservation();
    assert.equal(capacity.acquire(before, LIMIT), null);
    store.reserveManaged(before, 123);
    store.reconcile(() => false);
    assert.equal(store.owns(before.id), true);
    isAlive = false;
    store.reconcile(() => false);
    assert.equal(store.owns(before.id), false);

    for (const quarantine of [false, true]) {
        const turn = reservation();
        assert.equal(capacity.acquire(turn, undefined), null);
        const file = store.reserveManaged(turn, 123);
        const fd = openManagedTurnReceipt(file, turn.id);
        try {
            authorizeManagedTurnReceipt(fd);
            if (quarantine) settleManagedTurnReceipt(fd, false);
        } finally {
            closeSync(fd);
        }
        assert.equal(store.release(turn.id, turn.owner), false);
        store.reconcile(() => false);
        assert.equal(store.owns(turn.id), true);
    }
    store.close();
    capacity = new ManagedTurnReservations();
    store = new SpecializedTurnRecovery(directory, capacity, observation);
    assert.equal(capacity.denial(reservation(), LIMIT), "agent_limit_across_sessions");
    assert.equal(inspectSpecializedTurns(directory).reservations.length, 2);
    assert.equal(store.unsettledIds().size, 2, "turns whose owner is gone survive another replacement just as they survived this one");
    // The same worker process again: only the turn it has given up on is final.
    isAlive = true;
    assert.equal(store.unsettledIds().size, 1, "a turn its live worker may still settle belongs to this ingress");
});

test("orphaned OpenCLI capacity reconciles from exact durable authority evidence after ingress restart", async (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-managed-opencli-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    let isAlive = true;
    const observation = { readStart: () => "start", isAlive: () => isAlive };
    let capacity = new ManagedTurnReservations();
    let store = new SpecializedTurnRecovery(directory, capacity, observation);
    t.after(() => store.close());
    const turn = { ...reservation(), provider: "opencli-chatgpt", model: "opencli-chatgpt-balanced" };
    assert.equal(capacity.acquire(turn, LIMIT), null);
    const file = store.reserveManaged(turn, 123, "opencli");
    const fd = openManagedTurnReceipt(file, turn.id);
    try {
        authorizeManagedTurnReceipt(fd);
    } finally {
        closeSync(fd);
    }
    const date = new Date().toISOString();
    const proof = {
        executionId: turn.id,
        role: "worker",
        provider: turn.provider,
        model: turn.model,
        conversationId: null,
        state: "cancelled" as const,
        settled: true,
        settlementReason: "cancelled" as const,
        result: null,
        error: null,
        createdAt: date,
        updatedAt: date,
        settledAt: date
    };
    let queries = 0;
    await store.reconcileOpencli(async () => {
        queries += 1;
        return { status: "found", durable: true, execution: proof };
    });
    assert.equal(queries, 0, "a live authorized worker is not an orphan");
    isAlive = false;
    store.close();
    capacity = new ManagedTurnReservations();
    store = new SpecializedTurnRecovery(directory, capacity, observation);
    const rejected: OpencliExecutionLookupResult[] = [
        { status: "not_found", durable: true },
        { status: "unavailable", message: "unavailable" },
        { status: "found", durable: false, execution: proof },
        { status: "found", durable: true, execution: { ...proof, executionId: randomUUID() } },
        { status: "found", durable: true, execution: { ...proof, provider: "opencli-gemini" } },
        { status: "found", durable: true, execution: { ...proof, model: "other" } },
        { status: "found", durable: true, execution: { ...proof, settled: false } },
        { status: "found", durable: true, execution: { ...proof, settledAt: null } },
        { status: "found", durable: true, execution: { ...proof, state: "running" } }
    ];
    for (const result of rejected) {
        await store.reconcileOpencli(async (id) => {
            assert.equal(id, turn.id);
            return result;
        });
        assert.equal(store.owns(turn.id), true);
    }
    await store.reconcileOpencli(async (id) => {
        assert.equal(id, turn.id);
        return { status: "found", durable: true, execution: proof };
    });
    assert.equal(store.owns(turn.id), false);
    assert.equal(capacity.denial({ ...reservation(), provider: turn.provider }, LIMIT), null);
});

test("OpenCLI reconciliation can settle an explicitly uncertain turn of a surviving worker", async (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-managed-opencli-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const capacity = new ManagedTurnReservations();
    const store = new SpecializedTurnRecovery(directory, capacity, { readStart: () => "start", isAlive: () => true });
    t.after(() => store.close());
    const turn = { ...reservation(), provider: "opencli-chatgpt", model: "opencli-chatgpt-balanced" };
    assert.equal(capacity.acquire(turn, LIMIT), null);
    const fd = openManagedTurnReceipt(store.reserveManaged(turn, 123, "opencli"), turn.id);
    try {
        authorizeManagedTurnReceipt(fd);
        settleManagedTurnReceipt(fd, false);
    } finally {
        closeSync(fd);
    }
    const date = new Date().toISOString();
    await store.reconcileOpencli(async (id) => ({
        status: "found",
        durable: true,
        execution: {
            executionId: id,
            role: "worker",
            provider: turn.provider,
            model: turn.model,
            conversationId: null,
            state: "failed",
            settled: true,
            settlementReason: "provider_failed",
            result: null,
            error: null,
            createdAt: date,
            updatedAt: date,
            settledAt: date
        }
    }));
    assert.equal(store.owns(turn.id), false);
});

test("managed ACP turns reuse parked executor lifetime evidence and reclaim only after supervisor settlement and exit", (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-managed-acp-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const live = new Set([123, 456]);
    const observation = { readStart: () => "start", isAlive: (pid: number) => live.has(pid) };
    let capacity = new ManagedTurnReservations();
    let store = new SpecializedTurnRecovery(directory, capacity, observation);
    t.after(() => store.close());
    const first = reservation();
    assert.equal(capacity.acquire(first, LIMIT), null);
    const firstFd = openManagedTurnReceipt(store.reserveManaged(first, 123, "acp"), first.id);
    authorizeManagedTurnReceipt(firstFd);
    assert.throws(() => store.bindExecutor(first.id, "foreign"), /Invalid managed executor binding/u);
    const executor = store.bindExecutor(first.id, first.owner);
    assert.equal(executor.id, first.id);
    assert.equal(store.registerExecutor(first.id, "foreign", 456), false);
    assert.equal(store.registerExecutor(first.id, first.owner, 456), true);
    assert.equal(store.registerExecutor(first.id, first.owner, 456), false);
    settleManagedTurnReceipt(firstFd, true);
    closeSync(firstFd);
    assert.equal(store.release(first.id, first.owner), true);
    store.reconcile(() => true);
    assert.equal(capacity.denial(reservation(), LIMIT), null, "parked executor is not an active turn");
    assert.ok(existsSync(executor.receiptPath));

    const second = { ...first, id: randomUUID() };
    assert.equal(capacity.acquire(second, LIMIT), null);
    const secondFd = openManagedTurnReceipt(store.reserveManaged(second, 123, "acp"), second.id);
    authorizeManagedTurnReceipt(secondFd);
    assert.deepEqual(store.bindExecutor(second.id, second.owner, executor.id), executor);
    closeSync(secondFd);
    live.delete(123);
    store.close();
    capacity = new ManagedTurnReservations();
    store = new SpecializedTurnRecovery(directory, capacity, observation);
    assert.equal(capacity.denial(reservation(), LIMIT), "agent_limit_across_sessions");
    assert.equal(inspectSpecializedTurns(directory).reservations[0]?.supervisorPid, 456);
    const fd = openSync(executor.receiptPath, "a");
    try {
        writeAndSyncPrivateRecord(fd, ACP_EXECUTOR_SETTLED);
    } finally {
        closeSync(fd);
    }
    store.reconcile(() => false);
    assert.equal(store.owns(second.id), true, "receipt cannot reclaim a still-running supervisor");
    live.delete(456);
    store.reconcile(() => false);
    assert.equal(capacity.denial(reservation(), LIMIT), null);
    assert.equal(store.owns(second.id), false);
    assert.equal(existsSync(executor.receiptPath), false);
});

test("ACP pre-binding and pre-registration worker crashes never launch; missing or replaced registered proof retains capacity", (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-managed-acp-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const live = new Set([123, 456]);
    const capacity = new ManagedTurnReservations();
    const store = new SpecializedTurnRecovery(directory, capacity, { readStart: () => "start", isAlive: (pid) => live.has(pid) });
    t.after(() => store.close());
    const reserve = () => {
        live.add(123);
        const turn = reservation();
        assert.equal(capacity.acquire(turn, undefined), null);
        const fd = openManagedTurnReceipt(store.reserveManaged(turn, 123, "acp"), turn.id);
        authorizeManagedTurnReceipt(fd);
        closeSync(fd);
        return turn;
    };
    const unbound = reserve();
    live.delete(123);
    store.reconcile(() => false);
    assert.equal(store.owns(unbound.id), false);
    const unregistered = reserve();
    store.bindExecutor(unregistered.id, unregistered.owner);
    live.delete(123);
    store.reconcile(() => false);
    assert.equal(store.owns(unregistered.id), false);
    const registered = reserve();
    const executor = store.bindExecutor(registered.id, registered.owner);
    assert.equal(store.registerExecutor(registered.id, registered.owner, 456), true);
    live.clear();
    store.reconcile(() => false);
    assert.equal(store.owns(registered.id), true);
    const original = openSync(executor.receiptPath, "r");
    try {
        rmSync(executor.receiptPath);
        writeFileSync(executor.receiptPath, ACP_EXECUTOR_SETTLED, { mode: 0o600 });
        store.reconcile(() => false);
        assert.equal(store.owns(registered.id), true);
    } finally {
        closeSync(original);
    }
});

test("operator reconciliation covers one exact failed ACP executor, not every turn of its coordinator", (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-managed-acp-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const live = new Set([123, 456, 457]);
    const attestations = new Map<string, number>();
    const capacity = new ManagedTurnReservations();
    const store = new SpecializedTurnRecovery(
        directory,
        capacity,
        { readStart: () => "start", isAlive: (pid) => live.has(pid) },
        (query) => attestations.get(JSON.stringify(query)) ?? null
    );
    t.after(() => store.close());
    const coordinator = "coordinator";
    const failure = "failed=observation_failed";
    const a = failedAcpTurn(store, capacity, 456);
    const b = failedAcpTurn(store, capacity, 457);
    const query = {
        coordinatorSession: coordinator,
        executorId: a.executor.id,
        workerSession: a.turn.subject,
        provider: a.turn.provider,
        model: a.turn.model,
        receiptDigest: createHash("sha256").update(failure).digest("hex")
    };
    const isHeld = (id: string) => {
        store.reconcile(() => false);
        return store.owns(id);
    };
    const attest = (at: number, overrides = {}) => {
        attestations.clear();
        attestations.set(JSON.stringify({ ...query, ...overrides }), at);
    };
    live.delete(123);
    attest(Date.now() + 1000);
    assert.equal(isHeld(a.turn.id), true, "a running supervisor outranks an attestation");
    live.delete(456);
    live.delete(457);
    attest(Date.now() - 60_000);
    assert.equal(isHeld(a.turn.id), true, "an earlier attestation does not cover this registration");
    attest(Date.now() + 1000, { coordinatorSession: "another-coordinator" });
    assert.equal(isHeld(a.turn.id), true);
    attest(Date.now() + 1000, { workerSession: b.turn.subject });
    assert.equal(isHeld(a.turn.id), true);
    writeFileSync(a.executor.receiptPath, "");
    attest(Date.now() + 1000, { receiptDigest: createHash("sha256").update("").digest("hex") });
    assert.equal(isHeld(a.turn.id), true, "empty receipt is not matching failure evidence");
    writeFileSync(a.executor.receiptPath, "malformed");
    attest(Date.now() + 1000, { receiptDigest: createHash("sha256").update("malformed").digest("hex") });
    assert.equal(isHeld(a.turn.id), true, "malformed receipt is not matching failure evidence");
    writeFileSync(a.executor.receiptPath, failure + "\n");
    attest(Date.now() + 1000);
    const registration = path.join(directory, "executors", a.executor.id + ".json");
    const future = new Date(Date.now() + 2000);
    utimesSync(registration, future, future);
    assert.equal(isHeld(a.turn.id), true, "registration after attestation is not covered");
    attest(Date.now() + 3000);
    assert.equal(isHeld(a.turn.id), false);
    assert.equal(isHeld(b.turn.id), true);
    assert.match(inspectSpecializedTurns(directory).reservations[0]?.recommendedAction ?? "", /autodev xacpx inspect-turn/u);
});

test("an operator settles exactly one inspected turn, and only while its evidence still stands", (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-settle-turn-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const live = new Set([123, 456]);
    let checkpointDigest = "1".repeat(64);
    const open = (reservations: ManagedTurnReservations) =>
        new SpecializedTurnRecovery(
            directory,
            reservations,
            { readStart: (pid) => `start-${String(pid)}`, isAlive: (pid, start) => live.has(pid) && start === `start-${String(pid)}` },
            () => null,
            (session) => (session === "coordinator" ? { workspace: "/work", checkpointDigest } : null)
        );
    let capacity = new ManagedTurnReservations();
    let store = open(capacity);
    t.after(() => store.close());
    const a = failedAcpTurn(store, capacity, 456);
    const b = failedAcpTurn(store, capacity, 457);
    const inspect = (id = a.turn.id) => {
        const inspection = store.inspectTurn(id);
        assert.ok(inspection);
        return inspection;
    };
    const settle = (evidenceDigest: string, reservationId = a.turn.id) =>
        store.settleTurn({ reservationId, evidenceDigest, evidence: "no process of this turn is left" });

    const running = inspect();
    assert.deepEqual(running.executor?.supervisor, { pid: 456, start: "start-456", isAlive: true });
    assert.match(running.blockers.join(" "), /supervisor is still running/u);
    assert.throws(() => settle(running.evidenceDigest), /supervisor is still running/u);

    live.delete(456);
    const ready = inspect();
    assert.deepEqual(ready.blockers, []);
    assert.deepEqual(ready.coordinator, { workspace: "/work", checkpointDigest });
    assert.equal(ready.executor?.failure, "observation_failed");
    assert.match(ready.recommendedAction, new RegExp(`settle-turn ${a.turn.id} ${ready.evidenceDigest}`, "u"));
    store.reconcile(() => false);
    assert.equal(store.owns(a.turn.id), true, "a supervisor that is gone settles nothing by itself");

    assert.throws(() => settle(running.evidenceDigest), /evidence changed/u, "the process identity is part of the evidence");
    assert.throws(() => settle(inspect(b.turn.id).evidenceDigest), /evidence changed/u, "a sibling's evidence does not cover this turn");
    checkpointDigest = "2".repeat(64);
    assert.throws(() => settle(ready.evidenceDigest), /evidence changed/u, "the coordinator moved on");
    checkpointDigest = "1".repeat(64);
    writeFileSync(a.executor.receiptPath, "failed=termination_failed\n");
    assert.throws(() => settle(ready.evidenceDigest), /evidence changed/u, "the receipt changed");
    writeFileSync(a.executor.receiptPath, "malformed");
    assert.throws(() => settle(inspect().evidenceDigest), /no readable failed-cleanup receipt/u);
    writeFileSync(a.executor.receiptPath, "failed=observation_failed\n");
    const registration = path.join(directory, "executors", a.executor.id + ".json");
    const registered = readFileSync(registration, "utf8");
    writeFileSync(registration, registered.replace("start-456", "start-of-another-process"));
    assert.throws(() => settle(ready.evidenceDigest), /evidence changed/u, "the registration changed");
    writeFileSync(registration, registered);
    assert.equal(store.owns(a.turn.id), true);
    assert.equal(existsSync(path.join(directory, "attestations", a.turn.id + ".json")), false, "a refusal records nothing");

    // A stop between recording the statement and releasing the slot.
    const index = path.join(directory, "reservations.json");
    const secondName = path.join(directory, "second-name");
    linkSync(index, secondName);
    assert.throws(() => settle(ready.evidenceDigest), /non-private/u);
    assert.equal(store.owns(a.turn.id), true);
    rmSync(secondName);
    store.close();
    checkpointDigest = "3".repeat(64);
    capacity = new ManagedTurnReservations();
    store = open(capacity);
    assert.equal(store.owns(a.turn.id), true, "a recorded statement covers only the evidence it named");
    checkpointDigest = "1".repeat(64);
    store.reconcile(() => false);
    assert.equal(store.owns(a.turn.id), false);
    assert.equal(store.owns(b.turn.id), true, "the coordinator's other turn keeps its slot");
    assert.equal(capacity.denial(reservation(), { perSession: null, acrossSessions: 2 }), null);
    settle(ready.evidenceDigest);
    assert.throws(() => settle("f".repeat(64)), /No such retained turn/u);
    assert.equal(store.inspectTurn(a.turn.id), null);
    settle(inspect(b.turn.id).evidenceDigest, b.turn.id);
    assert.equal(store.owns(b.turn.id), false);
});

test("an operator cannot settle a turn that nothing identifies", (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-settle-turn-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const capacity = new ManagedTurnReservations();
    const store = new SpecializedTurnRecovery(directory, capacity, { readStart: () => "start", isAlive: () => false });
    t.after(() => store.close());
    const admit = (transport: "acp" | "opencli") => {
        const turn = reservation();
        const fd = openManagedTurnReceipt(store.reserveManaged(turn, 123, transport), turn.id);
        authorizeManagedTurnReceipt(fd);
        closeSync(fd);
        return turn;
    };
    const unlinked = admit("acp");
    const unregistered = admit("acp");
    store.bindExecutor(unregistered.id, unregistered.owner);
    const browser = admit("opencli");
    const blockers = new Map([
        [unlinked.id, /No executor record matches/u],
        [unregistered.id, /No supervisor registered/u],
        [browser.id, /No executor record matches/u]
    ]);
    for (const [reservationId, reason] of blockers) {
        const inspection = store.inspectTurn(reservationId);
        assert.match(inspection?.blockers.join(" ") ?? "", reason);
        assert.equal(inspection?.coordinator, null);
        assert.throws(
            () => store.settleTurn({ reservationId, evidenceDigest: inspection?.evidenceDigest ?? "", evidence: "checked" }),
            /cannot be settled/u
        );
        assert.equal(store.owns(reservationId), true);
    }
});
