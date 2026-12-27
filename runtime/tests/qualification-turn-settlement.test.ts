import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { closeSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { type ManagedTurnReservation, ManagedTurnReservations } from "@simulatorlife/autodev-core";

import { goalChecks } from "../src/qualification/checks/goals.ts";
import type { QualificationContext } from "../src/qualification/types.ts";
import { inspectSpecializedTurns, SpecializedTurnRecovery, specializedTurnRecoveryDirectory } from "../src/router/specialized-turn-recovery.ts";
import { authorizeManagedTurnReceipt, openManagedTurnReceipt, settleManagedTurnReceipt } from "../src/shared/managed-turn-receipt.ts";

const LIMIT = { perSession: null, acrossSessions: 8 };

function fixture(t: TestContext): { context: QualificationContext; directory: string; capacity: ManagedTurnReservations } {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-qualify-turn-settlement-"));
    const codexHome = path.join(root, "codex");
    const stateFile = path.join(codexHome, "codex-router-state.json");
    const previous = process.env.CODEX_ROUTER_STATE_FILE;
    process.env.CODEX_ROUTER_STATE_FILE = stateFile;
    t.after(() => {
        if (previous === undefined) delete process.env.CODEX_ROUTER_STATE_FILE;
        else process.env.CODEX_ROUTER_STATE_FILE = previous;
        rmSync(root, { recursive: true, force: true });
    });
    return {
        context: {
            codexHome,
            home: root,
            stateHome: path.join(root, "state"),
            repositoryRoot: root,
            environment: { CODEX_ROUTER_STATE_FILE: stateFile },
            platform: process.platform,
            generation: "fixture",
            now: () => new Date()
        },
        directory: specializedTurnRecoveryDirectory(stateFile),
        capacity: new ManagedTurnReservations()
    };
}

function reserve(capacity: ManagedTurnReservations): ManagedTurnReservation {
    const id = randomUUID();
    const turn = { id, owner: "standalone:" + id, provider: "fixture", model: "fixture", subject: id, sessionId: id };
    assert.equal(capacity.acquire(turn, LIMIT), null);
    return turn;
}

async function qualify(context: QualificationContext) {
    const check = goalChecks.find((candidate) => candidate.id === "goals.recovery");
    assert.ok(check);
    return check.run(context);
}

test("qualification does not certify an admitted or registered active supervised turn", async (t) => {
    const { context, directory, capacity } = fixture(t);
    const store = new SpecializedTurnRecovery(directory, capacity);
    try {
        const turn = reserve(capacity);
        const receipt = store.reserve(turn);
        const index = path.join(directory, "reservations.json");
        const before = readFileSync(index);
        assert.equal(inspectSpecializedTurns(directory).reservations[0]?.state, "awaiting_registration");
        const waiting = await qualify(context);
        assert.equal(waiting.status, "blocked");
        assert.match(waiting.detail ?? "", /1 active or awaiting registration/u);
        assert.deepEqual(readFileSync(index), before);
        assert.equal(readFileSync(receipt, "utf8"), "");

        assert.equal(store.authorize(turn.id, turn.owner, process.pid), true);
        assert.equal(inspectSpecializedTurns(directory).reservations[0]?.state, "supervisor_active");
        const registered = await qualify(context);
        assert.equal(registered.status, "blocked");
        assert.match(registered.detail ?? "", /1 active or awaiting registration/u);
    } finally {
        store.close();
    }
});

test("qualification separates active, uncertain, and verified managed-turn settlement", async (t) => {
    const { context, directory, capacity } = fixture(t);
    const store = new SpecializedTurnRecovery(directory, capacity);
    try {
        const turn = reserve(capacity);
        const receipt = store.reserveManaged(turn, process.pid);
        const fd = openManagedTurnReceipt(receipt, turn.id);
        try {
            authorizeManagedTurnReceipt(fd);
            assert.equal(inspectSpecializedTurns(directory).reservations[0]?.state, "worker_active");
            const active = await qualify(context);
            assert.equal(active.status, "blocked");
            assert.match(active.detail ?? "", /1 active or awaiting registration/u);

            settleManagedTurnReceipt(fd, true);
            assert.equal(inspectSpecializedTurns(directory).reservations[0]?.state, "settled_pending_reclaim");
            const index = path.join(directory, "reservations.json");
            const expectedIndex = readFileSync(index);
            const expectedReceipt = readFileSync(receipt);
            const settled = await qualify(context);
            assert.equal(settled.status, "passed");
            assert.match(settled.detail ?? "", /1 verified settled pending reclaim/u);
            assert.match(settled.detail ?? "", /not ordinary ChatGPT-web continuation qualification/u);
            assert.deepEqual(readFileSync(index), expectedIndex);
            assert.deepEqual(readFileSync(receipt), expectedReceipt);
        } finally {
            closeSync(fd);
        }
        const uncertainTurn = reserve(capacity);
        const uncertainReceipt = store.reserveManaged(uncertainTurn, process.pid);
        const uncertainFd = openManagedTurnReceipt(uncertainReceipt, uncertainTurn.id);
        try {
            authorizeManagedTurnReceipt(uncertainFd);
            settleManagedTurnReceipt(uncertainFd, false);
        } finally {
            closeSync(uncertainFd);
        }
        const mixed = await qualify(context);
        assert.equal(mixed.status, "blocked");
        assert.match(mixed.detail ?? "", /1 verified settled pending reclaim.*1 unverified/u);
        assert.match(mixed.remediation ?? "", /never replay/u);
    } finally {
        store.close();
    }
});

test("unreadable turn recovery index is blocked, while genuinely absent evidence is untested", async (t) => {
    const { context, directory, capacity } = fixture(t);
    assert.equal(inspectSpecializedTurns(directory).status, "not_initialized");
    const absent = await qualify(context);
    assert.equal(absent.status, "untested");
    const store = new SpecializedTurnRecovery(directory, capacity);
    try {
        store.reserve(reserve(capacity));
    } finally {
        store.close();
    }
    const index = path.join(directory, "reservations.json");
    writeFileSync(index, "invalid fixture index");
    assert.equal(inspectSpecializedTurns(directory).status, "unreadable");
    const unreadable = await qualify(context);
    assert.equal(unreadable.status, "blocked");
    assert.match(unreadable.detail ?? "", /unreadable/u);
    assert.equal(readFileSync(index, "utf8"), "invalid fixture index");
    assert.match(absent.detail ?? "", /ordinary ChatGPT-web continuation is not qualified/u);
});
