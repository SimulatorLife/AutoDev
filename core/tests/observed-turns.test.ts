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
    const capacity = new ManagedTurnReservations(() => [active, { ...active }]);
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
        capacity.occupancy().running.map(({ subject, provider }) => [subject, provider]),
        [
            [active.subject, "claude"],
            [active.subject, "codex"]
        ]
    );
});
