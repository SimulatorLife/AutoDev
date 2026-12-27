import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { type AcpPinRecord, chatgptGoalConversationDigest, compareStrings } from "@simulatorlife/autodev-core";

import { resolveLineageSeeds } from "../../src/diagnostics/session-lineage.ts";
import { buildSessionDiagnosticsReport } from "../../src/diagnostics/session-report.ts";
import { createCoordinatorEvidenceReader, readLinkedChatgptGoals, readObservedChatgptTurns } from "../../src/diagnostics/xacpx-evidence.ts";

const CONVERSATION_DIGEST = "a".repeat(24);
const NATIVE_SESSION_ID = `native:chatgpt:${CONVERSATION_DIGEST}`;
const GOAL_CONVERSATION_DIGEST = chatgptGoalConversationDigest(CONVERSATION_DIGEST);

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

test("linked goal liveness reports suspended pending continuation without private details or invented attempts", () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-linked-goal-liveness-"));
    try {
        const directory = createGoalDirectory(home);
        const liveness = {
            waitReason: "transport_suspended",
            nextRecoveryAction: "re_enroll_saved_conversation",
            pendingSince: "2026-12-09T17:32:19.049Z",
            lastObservedAt: "2026-12-24T16:02:36.488Z",
            lastSettlementAt: null,
            overdue: false
        };
        const goal = {
            id: "01900000-0000-7000-8000-000000000009",
            status: "open",
            recentDispatches: [],
            inFlightDispatch: null,
            liveness: {
                ...liveness,
                pendingTurnKey: "private-turn-key",
                pendingEnrollmentId: "private-enrollment-id",
                prerequisiteIds: ["private-command-id"],
                waitDetail: "private wait explanation",
                lastSettlementSummary: "private settlement explanation"
            }
        };
        writeGoal(directory, goal);
        const observed = readLinkedChatgptGoals(home, NATIVE_SESSION_ID).goals[0];
        assert.ok(observed);
        assert.deepEqual(observed.liveness, liveness);
        assert.equal(observed.latestAttemptObserved, true);
        assert.equal(observed.latestAttempt, null);
        assert.doesNotMatch(JSON.stringify(observed), /private/u);
        writeGoal(directory, { ...goal, liveness: { ...goal.liveness, waitReason: "not a bounded machine code" } });
        assert.equal(readLinkedChatgptGoals(home, NATIVE_SESSION_ID).goals[0]?.liveness, null);
        writeGoal(directory, { ...goal, liveness: null });
        assert.equal(readLinkedChatgptGoals(home, NATIVE_SESSION_ID).goals[0]?.liveness, null);
        assert.equal(readLinkedChatgptGoals(home, "native:chatgpt:bbbbbbbbbbbbbbbbbbbbbbbb").goals.length, 0);
        const rawHash = createHash("sha256").update(CONVERSATION_DIGEST, "utf8").digest("hex");
        writeFileSync(path.join(directory, `${rawHash}.json`), JSON.stringify({ conversationDigest: rawHash, goal }), { mode: 0o600 });
        assert.equal(readLinkedChatgptGoals(home, NATIVE_SESSION_ID).goals.length, 1, "A bare digest never names the canonical goal identity");
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("provenance-only goal lineage matches canonical conversation and rejects bare or foreign hashes", () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-goal-provenance-only-"));
    try {
        const timestamp = "2026-12-10T12:00:00.000Z";
        const writeCheckpoint = (name: string, conversation: string) => {
            const directory = path.join(home, "run", "xacpx-coordinators", name);
            mkdirSync(directory, { recursive: true, mode: 0o700 });
            writeFileSync(
                path.join(directory, "checkpoint.json"),
                JSON.stringify({
                    version: 1,
                    coordinatorSession: `fixture-coordinator-${name}`,
                    workspaceRoot: "/fixture",
                    tasks: [
                        {
                            taskId: `task-${name}`,
                            role: "worker",
                            status: "completed",
                            createdAt: timestamp,
                            updatedAt: timestamp,
                            provenance: { conversation, goal: null }
                        }
                    ],
                    peers: [
                        {
                            requestId: `peer-${name}`,
                            status: "completed",
                            originator: { alias: "a" },
                            target: { alias: "b" },
                            createdAt: timestamp,
                            updatedAt: timestamp,
                            provenance: { conversation, goal: null }
                        }
                    ]
                }),
                { mode: 0o600 }
            );
        };
        writeCheckpoint("canonical", chatgptGoalConversationDigest(CONVERSATION_DIGEST));
        writeCheckpoint("bare", createHash("sha256").update(CONVERSATION_DIGEST, "utf8").digest("hex"));
        writeCheckpoint("foreign", chatgptGoalConversationDigest("b".repeat(24)));
        const evidence = createCoordinatorEvidenceReader(home).forSession(new Set(), NATIVE_SESSION_ID, new Set());
        assert.deepEqual(
            evidence.delegatedTasks.map((task) => task.taskId),
            ["task-canonical"]
        );
        assert.deepEqual(
            evidence.peerRequests.map((peer) => peer.requestId),
            ["peer-canonical"]
        );
        assert.equal(evidence.delegatedTasks[0]?.goalId, null);
        assert.equal(evidence.delegatedTasks[0]?.provenanceRecorded, true);
        assert.equal(evidence.peerRequests[0]?.goalId, null);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("provenance-only record ownership never opens foreign siblings or their ACP pins", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-goal-shared-coordinator-"));
    try {
        const timestamp = "2026-12-10T12:00:00.000Z";
        const coordinator = "fixture-shared-coordinator";
        const owner = chatgptGoalConversationDigest(CONVERSATION_DIGEST);
        const foreign = chatgptGoalConversationDigest("b".repeat(24));
        const task = (name: string, session: string | null, conversation?: string) => ({
            taskId: `task-${name}`,
            role: "worker",
            status: "completed",
            workerSession: session,
            createdAt: timestamp,
            updatedAt: timestamp,
            ...(conversation && { provenance: { conversation, goal: null } })
        });
        const peer = (name: string, session: string, conversation?: string) => ({
            requestId: `peer-${name}`,
            status: "completed",
            targetTransportSession: session,
            originator: { alias: "a" },
            target: { alias: "b" },
            createdAt: timestamp,
            updatedAt: timestamp,
            ...(conversation && { provenance: { conversation, goal: null } })
        });
        const checkpoint = (name: string, coordinatorSession: string, tasks: readonly unknown[], peers: readonly unknown[] = []) => {
            const directory = path.join(home, "run", "xacpx-coordinators", name);
            mkdirSync(directory, { recursive: true, mode: 0o700 });
            writeFileSync(
                path.join(directory, "checkpoint.json"),
                JSON.stringify({ version: 1, coordinatorSession, workspaceRoot: "/fixture", tasks, peers }),
                { mode: 0o600 }
            );
        };
        checkpoint(
            "a-shared",
            coordinator,
            [
                task("owned", "child-owned", owner),
                task("foreign", "child-foreign", foreign),
                task("foreign-reused", "child-owned", foreign),
                task("legacy", "child-legacy"),
                task("observed", "child-observed")
            ],
            [
                peer("owned", "child-peer-owned", owner),
                peer("foreign", "child-peer-foreign", foreign),
                peer("foreign-reused", "child-peer-owned", foreign)
            ]
        );
        checkpoint("b-nested", "local:worker:fixture:child-owned", [
            task("nested", "child-nested"),
            task("foreign-owned-parent", "child-foreign-owned-parent", foreign)
        ]);
        checkpoint("c-foreign", "local:worker:fixture:child-foreign", [task("foreign-nested", "child-foreign-nested")]);
        const evidence = createCoordinatorEvidenceReader(home);
        const observedIds = new Set(["task-observed", "task-foreign", "peer-foreign"]);
        const scoped = evidence.forSession(new Set(), NATIVE_SESSION_ID, observedIds);
        assert.deepEqual(scoped.delegatedTasks.map((t) => t.taskId).sort(compareStrings), ["task-nested", "task-observed", "task-owned"]);
        assert.deepEqual(
            scoped.peerRequests.map((p) => p.requestId),
            ["peer-owned"]
        );
        assert.deepEqual([...scoped.discoveredChildSessionIds].sort(compareStrings), [
            "child-nested",
            "child-observed",
            "child-owned",
            "child-peer-owned"
        ]);
        const pins: AcpPinRecord[] = ["child-owned", "child-foreign", "child-legacy", "child-observed", "child-peer-owned", "child-peer-foreign"].map(
            (sessionId) => ({
                sessionId,
                parentSessionId: coordinator,
                acpSessionId: null,
                role: "worker",
                provider: "fixture",
                model: "fixture",
                reasoningEffort: null,
                transport: "acp",
                cwd: "/fixture",
                createdAt: timestamp,
                updatedAt: timestamp,
                closedAt: timestamp
            })
        );
        const lineage = resolveLineageSeeds(evidence, NATIVE_SESSION_ID, pins, [], observedIds);
        assert.equal(lineage.initialSeeds.has(coordinator), false, "a provenance-only match cannot seed all coordinator pins");
        assert.deepEqual(lineage.initialPins.map((p) => p.sessionId).sort(compareStrings), ["child-observed", "child-owned", "child-peer-owned"]);
        // Full native session diagnostics consume the same scoped lineage: no
        // sibling pins may re-enter through a second, broader report join.
        const pinsFile = path.join(home, "run", "acp-pins.json");
        writeFileSync(pinsFile, JSON.stringify({ schema: "autodev-acp-pins-v1", pid: 1, updatedAt: timestamp, pins }), { mode: 0o600 });
        const routerLog = path.join(home, "router.log");
        writeFileSync(
            routerLog,
            JSON.stringify({
                schema: "autodev-router-event-v1",
                phase: "native_session",
                origin: "native_session",
                timestamp,
                thread: NATIVE_SESSION_ID,
                clientSurface: "chatgpt",
                outcome: "tool_stop",
                model: null,
                workspace: "fixture"
            }) + "\n"
        );
        const report = await buildSessionDiagnosticsReport({
            id: NATIVE_SESSION_ID,
            codexHome: home,
            routerLog,
            offline: true,
            includeEfficiency: false,
            includeEvents: false,
            includeItems: false,
            eventsLimit: 10,
            eventsOffset: 0,
            itemsLimit: 10,
            itemsOffset: 0
        });
        assert.deepEqual(report.delegatedTasks?.map((entry) => entry.taskId).sort(compareStrings), ["task-nested", "task-owned"]);
        assert.deepEqual(
            report.peerRequests?.map((entry) => entry.requestId),
            ["peer-owned"]
        );
        assert.deepEqual(report.acpPins?.map((pin) => pin.sessionId).sort(compareStrings), ["child-owned", "child-peer-owned"]);
        const nativeRoot = evidence.forSession(new Set([coordinator]), NATIVE_SESSION_ID, observedIds);
        assert.deepEqual(nativeRoot.delegatedTasks.map((t) => t.taskId).sort(compareStrings), [
            "task-legacy",
            "task-nested",
            "task-observed",
            "task-owned"
        ]);
        assert.deepEqual(
            nativeRoot.peerRequests.map((p) => p.requestId),
            ["peer-owned"]
        );
        const explicitRoot = evidence.forSession(new Set([coordinator]), null, new Set());
        assert.deepEqual(explicitRoot.delegatedTasks.map((t) => t.taskId).sort(compareStrings), [
            "task-foreign",
            "task-foreign-nested",
            "task-foreign-owned-parent",
            "task-foreign-reused",
            "task-legacy",
            "task-nested",
            "task-observed",
            "task-owned"
        ]);
        assert.deepEqual(explicitRoot.peerRequests.map((p) => p.requestId).sort(compareStrings), [
            "peer-foreign",
            "peer-foreign-reused",
            "peer-owned"
        ]);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});
