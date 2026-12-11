import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { readLinkedChatgptGoals, readObservedChatgptTurns } from "../../src/diagnostics/xacpx-evidence.ts";

const CONVERSATION_DIGEST = "a".repeat(24);
const NATIVE_SESSION_ID = `native:chatgpt:${CONVERSATION_DIGEST}`;
const GOAL_CONVERSATION_DIGEST = createHash("sha256").update(CONVERSATION_DIGEST, "utf8").digest("hex");

function createGoalDirectory(home: string): string {
    const directory = path.join(home, "mcp-gateway", "goals");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    return directory;
}

function writeGoal(directory: string, goal: unknown): void {
    const key = createHash("sha256").update("goal-record", "utf8").digest("hex");
    const file = path.join(directory, `${key}.json`);
    writeFileSync(file, JSON.stringify({ conversationDigest: GOAL_CONVERSATION_DIGEST, goal }), { mode: 0o600 });
    chmodSync(file, 0o600);
}

test("linked goal reads distinguish an unavailable store from an observed empty store", () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-linked-goal-"));
    try {
        assert.deepEqual(readLinkedChatgptGoals(home, NATIVE_SESSION_ID), { status: "unavailable", goals: [] });
        createGoalDirectory(home);
        assert.deepEqual(readLinkedChatgptGoals(home, NATIVE_SESSION_ID), { status: "observed", goals: [] });
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("native turn evidence distinguishes unavailable, observed empty and missing durations", () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-native-turns-"));
    try {
        const directory = createGoalDirectory(home);
        assert.deepEqual(readObservedChatgptTurns(home, NATIVE_SESSION_ID), { status: "unavailable", turns: [] });

        const historyFile = path.join(directory, "browser-turn-history.json");
        const writeHistory = (turns: readonly unknown[]) => {
            writeFileSync(historyFile, JSON.stringify({ version: 1, turns }), { mode: 0o600 });
            chmodSync(historyFile, 0o600);
        };
        writeHistory([]);
        assert.deepEqual(readObservedChatgptTurns(home, NATIVE_SESSION_ID), { status: "observed", turns: [] });

        const shared = {
            conversationKey: CONVERSATION_DIGEST,
            outcome: "completed",
            observedAt: "2026-12-10T12:00:00.000Z"
        };
        writeHistory([
            {
                ...shared,
                turnKey: "turn-missing-duration",
                startedAt: "2026-12-10T11:59:00.000Z",
                endedAt: "2026-12-10T12:00:00.000Z"
            },
            {
                ...shared,
                turnKey: "turn-measured-zero",
                startedAt: "2026-12-10T12:00:00.000Z",
                endedAt: "2026-12-10T12:00:00.000Z",
                durationMs: 0
            }
        ]);
        const observed = readObservedChatgptTurns(home, NATIVE_SESSION_ID);
        assert.equal(observed.status, "observed");
        assert.equal(observed.turns[0]?.durationMs, null);
        assert.equal(observed.turns[1]?.durationMs, 0);

        writeHistory([{ ...shared, turnKey: "malformed", startedAt: "bad" }]);
        const partial = readObservedChatgptTurns(home, NATIVE_SESSION_ID);
        assert.equal(partial.status, "partial");
        assert.equal(partial.turns.length, 0);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("linked goal projection leaves absent summary values unavailable instead of reporting zero", () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-linked-goal-"));
    try {
        const directory = createGoalDirectory(home);
        writeGoal(directory, {
            id: "01900000-0000-7000-8000-000000000001",
            status: "open",
            title: "Private objective text",
            progressPercent: null,
            observedUsage: {},
            stopReason: null,
            createdAt: "not-a-time",
            updatedAt: "2026-12-10T12:00:00.000Z"
        });
        const result = readLinkedChatgptGoals(home, NATIVE_SESSION_ID);
        assert.equal(result.status, "observed");
        assert.equal(result.goals.length, 1);
        const linkedGoal = result.goals[0];
        assert.ok(linkedGoal);
        assert.equal(Object.hasOwn(linkedGoal, "title"), false);
        assert.equal(linkedGoal.progressPercent, null);
        assert.equal(linkedGoal.budget.continuationsDispatched, null);
        assert.equal(linkedGoal.budget.maxContinuations, null);
        assert.equal(linkedGoal.budget.activeElapsedMs, null);
        assert.equal(linkedGoal.latestAttemptObserved, null);
        assert.equal(linkedGoal.latestAttempt, null);
        assert.equal(linkedGoal.verificationChecks, null);
        assert.equal(linkedGoal.createdAt, null);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("linked goal projection reports budget consumption, the latest settlement and check outcomes", () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-linked-goal-"));
    try {
        const directory = createGoalDirectory(home);
        writeGoal(directory, {
            id: "01900000-0000-7000-8000-000000000002",
            status: "open",
            title: "Private objective text",
            progressPercent: 40,
            createdAt: "2026-12-10T11:00:00.000Z",
            updatedAt: "2026-12-10T12:05:00.000Z",
            budget: { maxContinuations: 8, maxWallTimeMinutes: 30, maxNoProgressContinuations: 3 },
            observedUsage: {
                continuationsDispatched: 2,
                consecutiveNoProgress: 1,
                activeElapsedMs: 60_000,
                lastResumedAt: "2026-12-10T12:00:00.000Z"
            },
            recentDispatches: [
                {
                    dispatchId: "01900000-0000-7000-8000-000000000003",
                    revision: 4,
                    mode: "automatic",
                    status: "acknowledged",
                    requestedAt: "2026-12-10T12:01:00.000Z",
                    claimedAt: "2026-12-10T12:01:05.000Z",
                    settledAt: "2026-12-10T12:01:15.000Z",
                    deliveryEvidence: "observed_turn",
                    reason: "sensitive internal detail"
                }
            ],
            inFlightDispatch: null,
            observedChecks: [
                { outcome: "passed", stale: false },
                { outcome: "failed", stale: true }
            ],
            stopReason: null
        });
        const now = Date.parse("2026-12-10T12:05:00.000Z");
        const result = readLinkedChatgptGoals(home, NATIVE_SESSION_ID, now);
        const linkedGoal = result.goals[0];
        assert.ok(linkedGoal);
        assert.deepEqual(linkedGoal.budget, {
            continuationsDispatched: 2,
            maxContinuations: 8,
            activeElapsedMs: 6 * 60_000,
            maxWallTimeMinutes: 30,
            consecutiveNoProgress: 1,
            maxNoProgressContinuations: 3
        });
        assert.equal(linkedGoal.latestAttemptObserved, true);
        assert.deepEqual(linkedGoal.latestAttempt, {
            status: "acknowledged",
            mode: "automatic",
            requestedAt: "2026-12-10T12:01:00.000Z",
            claimedAt: "2026-12-10T12:01:05.000Z",
            settledAt: "2026-12-10T12:01:15.000Z",
            deliveryEvidence: "observed_turn"
        });
        assert.deepEqual(linkedGoal.verificationChecks, {
            total: 2,
            passed: 1,
            failed: 1,
            pending: 0,
            interrupted: 0,
            unavailable: 0,
            unknown: 0,
            blocked: 0,
            stale: 1
        });
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("unreadable linked goal records mark the bounded goal scan partial", () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-linked-goal-"));
    try {
        const directory = createGoalDirectory(home);
        const key = createHash("sha256").update("broken-goal-record", "utf8").digest("hex");
        const file = path.join(directory, `${key}.json`);
        writeFileSync(file, "{", { mode: 0o600 });
        chmodSync(file, 0o600);
        assert.deepEqual(readLinkedChatgptGoals(home, NATIVE_SESSION_ID), { status: "partial", goals: [] });
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});
