import assert from "node:assert/strict";
import { test } from "node:test";

import { type ManagedTurnReservation, ManagedTurnReservations, type ObservedTurn, ObservedTurns } from "../src/routing/admission.ts";

const active: ObservedTurn = {
    subject: "native-session",
    provider: "codex",
    isActive: true,
    observedAt: 100,
    expiresAt: 150
};

test("a stop wins an indistinguishable same-time start regardless of delivery order", () => {
    const stopped = { ...active, isActive: false, expiresAt: 160 };
    for (const reports of [
        [active, stopped],
        [stopped, active]
    ]) {
        const observed = new ObservedTurns();
        for (const report of reports) observed.report([report], 110);
        observed.report([{ ...active, expiresAt: 200 }], 120);
        assert.deepEqual(observed.active(130), []);
        // Keep the stop's ordering evidence, but never count it as active.
        assert.deepEqual(observed.active(170), []);
        observed.report([{ ...active, expiresAt: 220 }], 180);
        assert.deepEqual(observed.active(190), []);
        // A positively newer event still opens a new turn.
        const next = { ...active, observedAt: 190, expiresAt: 250 };
        observed.report([next], 190);
        observed.report([stopped], 190);
        assert.deepEqual(observed.active(195), [next]);
    }
});

test("a same-event heartbeat extends liveness without allowing a shorter delayed report to regress it", () => {
    const observed = new ObservedTurns();
    const heartbeat = { ...active, expiresAt: 200 };
    observed.report([active], 100);
    observed.report([heartbeat], 130);
    observed.report([active], 140);
    assert.deepEqual(observed.active(175), [heartbeat]);
    assert.deepEqual(observed.active(200), []);
});

test("newer expired evidence keeps older live reports superseded without fabricating active liveness", () => {
    const observed = new ObservedTurns();
    const heartbeat = { ...active, expiresAt: 220 };
    observed.report([heartbeat], 130);
    observed.report([{ ...active, observedAt: 120, expiresAt: 140 }], 150);
    assert.deepEqual(observed.active(160), []);
    observed.report([heartbeat], 170);
    assert.deepEqual(observed.active(180), []);
    assert.deepEqual(observed.active(220), []);
});

test("reporting alone reclaims expired subjects without evicting a still-live turn", () => {
    const observed = new ObservedTurns();
    const long = { ...active, subject: "long-running", expiresAt: 100_000 };
    observed.report([long], 100);
    for (let index = 1; index <= 1200; index++) {
        const now = 100 + index * 10;
        observed.report([{ ...active, subject: String(index), observedAt: now, expiresAt: now + 10 }], now);
    }
    // Assert the retention property before an admission read can reclaim stale entries.
    const retained: unknown = Reflect.get(observed, "turns");
    assert.ok(retained instanceof Map);
    assert.deepEqual(retained.keys().toArray(), ["long-running", "1200"]);
    assert.deepEqual(observed.active(12_110), [long]);
});

test("a session is covered only by a managed turn of its own provider, and is counted once however often it is reported", () => {
    const capacity = new ManagedTurnReservations(() => ({ active: [active, { ...active }], isComplete: true }));
    const turn = (subject: string, provider: string): ManagedTurnReservation => ({
        id: subject + provider,
        owner: "worker",
        subject,
        sessionId: "coordinator",
        provider,
        model: "fixture"
    });
    assert.equal(capacity.acquire(turn(active.subject, "claude"), { perSession: null, acrossSessions: 1 }), null);
    assert.equal(capacity.denial(turn("new", "codex"), { perSession: null, acrossSessions: 1 }), "agent_limit_across_sessions");
    assert.equal(capacity.denial(turn("new", "codex"), { perSession: null, acrossSessions: 2 }), null);
    assert.deepEqual(
        capacity.occupancy().running.map(({ provider }) => provider),
        ["codex"],
        "reserved but unstarted Claude is not active"
    );
    assert.equal(capacity.reportLifecycle(turn(active.subject, "claude").id, "foreign", "started"), false);
    assert.equal(capacity.reportLifecycle(turn(active.subject, "claude").id, "worker", "started"), true);
    assert.deepEqual(
        capacity.occupancy().running.map(({ subject, provider }) => [subject, provider]),
        [
            [active.subject, "claude"],
            [active.subject, "codex"]
        ]
    );
    assert.equal(capacity.reportLifecycle(turn(active.subject, "claude").id, "worker", "stopped"), true);
    assert.equal(
        capacity.reportLifecycle(turn(active.subject, "claude").id, "worker", "started"),
        false,
        "a late start does not reopen settled activity"
    );
    assert.deepEqual(
        capacity.occupancy().running.map(({ provider }) => provider),
        ["codex"]
    );
});

test("incomplete native evidence fences only finite additions that could exceed their cap", () => {
    let isComplete = false;
    let native: readonly ObservedTurn[] = [];
    let knownInactive: readonly ObservedTurn[] = [];
    const capacity = new ManagedTurnReservations(() => ({ active: native, knownInactive, isComplete }));
    const turn = (subject: string): ManagedTurnReservation => ({
        id: subject,
        owner: "worker",
        provider: "codex",
        model: "fixture",
        subject,
        sessionId: "root"
    });
    const across = { acrossSessions: 4, perSession: null };
    assert.equal(capacity.occupancy().isComplete, false);
    assert.equal(capacity.acquire(turn("new"), across), "agent_occupancy_unavailable");
    assert.equal(capacity.size, 0);
    assert.equal(capacity.acquire(turn("new"), { acrossSessions: null, perSession: null }), null);
    assert.equal(capacity.denial(turn("new"), across), "session_turn_in_progress");
    assert.equal(capacity.release("new", "worker"), true);
    // Only the group's own native root could be an extra per-session agent.
    assert.equal(capacity.denial(turn("child"), { acrossSessions: null, perSession: 2 }), null);
    assert.equal(capacity.denial(turn("child"), { acrossSessions: null, perSession: 1 }), "agent_occupancy_unavailable");
    knownInactive = [{ ...active, provider: "claude", isActive: false, subject: "root" }];
    assert.equal(capacity.denial(turn("child"), { acrossSessions: null, perSession: 1 }), "agent_occupancy_unavailable");
    knownInactive = [{ ...active, isActive: false, subject: "root" }]; // fresh stop for that provider and root
    assert.equal(capacity.denial(turn("child"), { acrossSessions: null, perSession: 1 }), null);
    knownInactive = [];
    assert.equal(capacity.denial(turn("root"), { acrossSessions: null, perSession: 1 }), null);
    assert.equal(capacity.acquire(turn("root"), undefined), null, "durable recovery is not a new finite-cap request");
    assert.equal(
        capacity.denial(turn("child"), { acrossSessions: null, perSession: 2 }),
        null,
        "an already managed root covers its unseen native duplicate"
    );
    assert.equal(capacity.release("root", "worker"), true);
    native = [{ ...active, subject: "root" }];
    assert.equal(capacity.denial(turn("child"), { acrossSessions: null, perSession: 1 }), "agent_limit_per_session");
    // The same provider+subject already occupies a slot, not an addition.
    assert.equal(capacity.acquire(turn("root"), across), null);
    assert.equal(capacity.occupancy().running.length, 1);
    assert.equal(capacity.release("root", "worker"), true);
    isComplete = true;
    assert.equal(capacity.occupancy().isComplete, true);
    assert.equal(capacity.acquire(turn("new"), across), null);
});
