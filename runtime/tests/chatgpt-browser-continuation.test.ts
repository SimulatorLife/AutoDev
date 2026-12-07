import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    BROWSER_DELIVERY_WINDOW_MS,
    BROWSER_TAB_CLOSED_REASON,
    browserEnrollmentPrompt,
    createBrowserContinuationCoordinator,
    enrollFocusedChatgptTab
} from "../src/mcp/chatgpt-browser-continuation.ts";
import {
    BROWSER_ENROLLMENT_CHALLENGE_TTL_MS,
    type BrowserEnrollmentStore,
    createBrowserEnrollmentStore
} from "../src/mcp/chatgpt-browser-enrollments.ts";
import {
    CHATGPT_TAB_GONE,
    CHATGPT_TURN_STABLE_MS,
    type ChatgptBrowserTabDriver,
    type ChatgptBrowserTabTarget,
    chatgptHumanActivity,
    type ChatgptTurnState,
    classifyChatgptTurn
} from "../src/mcp/chatgpt-browser-turns.ts";
import { type ChatgptGoalScope, chatgptGoalSetInputSchema, createChatgptGoalStore, withGoalStoreWriteLock } from "../src/mcp/chatgpt-goals.ts";
import type { WorkspaceScopeActivity } from "../src/mcp/workspace-control.ts";

const BROWSER_A = "6b119978-6f5c-83e8-950b-a11aa23bc2a2";
const BROWSER_B = "6b117da3-0000-83e8-950b-a11aa23bc2a2";
const SCOPE_A: ChatgptGoalScope = {
    conversationKey: "1234567890abcdef12345678",
    role: "orchestrator",
    workspace: "/projects/alpha",
    session: "session-alpha"
};
const SCOPE_B: ChatgptGoalScope = {
    conversationKey: "abcdef1234567890abcdef12",
    role: "orchestrator",
    workspace: "/projects/beta",
    session: "session-beta"
};
const JOURNAL = "00000000-0000-4000-8000-0000000000a1";
const T0 = Date.parse("2026-12-03T18:00:00.000Z");

function turnState(
    overrides: Partial<Omit<ChatgptTurnState, "journal">> & {
        readonly journal?: Partial<ChatgptTurnState["journal"]>;
    } = {}
): ChatgptTurnState {
    const { journal, ...rest } = overrides;
    return {
        host: "chatgpt.com",
        conversationId: BROWSER_A,
        unitCount: 4,
        userUnitCount: 2,
        assistantUnitCount: 2,
        lastRole: "assistant",
        lastAssistantFinal: true,
        lastUserPromptId: "prompt-1",
        composerReady: true,
        composerHasDraft: false,
        generating: false,
        observedAt: T0,
        ...rest,
        journal: {
            instanceId: JOURNAL,
            installedAt: T0 - 60_000,
            generating: false,
            generationStartedAt: T0 - 20_000,
            generationEndedAt: T0 - 10_000,
            generations: 1,
            lastMutationAt: T0 - 10_000,
            stopActivatedAt: null,
            humanSubmitAt: null,
            humanInputAt: null,
            automatedInput: false,
            ...journal
        }
    };
}

test("only an observed, final, settled turn in the enrolled conversation is complete", () => {
    const expectations: Array<[ChatgptTurnState, string]> = [
        [turnState(), "completed"],
        [turnState({ generating: true }), "generating"],
        [turnState({ journal: { generating: true } }), "generating"],
        [turnState({ journal: { lastMutationAt: T0 - CHATGPT_TURN_STABLE_MS + 1 } }), "inactive"],
        [turnState({ journal: { generationEndedAt: T0 - 100, lastMutationAt: T0 - 50_000 } }), "inactive"],
        [turnState({ conversationId: BROWSER_B }), "unknown"],
        [turnState({ conversationId: null }), "unknown"],
        [turnState({ host: "example.com" }), "unknown"],
        [turnState({ composerReady: false }), "unknown"],
        // A reload starts a new journal: its last turn's outcome is unknown.
        [turnState({ journal: { generations: 0, generationStartedAt: null, generationEndedAt: null } }), "unknown"],
        [turnState({ journal: { stopActivatedAt: T0 - 15_000 } }), "cancelled"],
        [turnState({ journal: { stopActivatedAt: T0 - 25_000 } }), "completed"],
        // ChatGPT hides its stop control while a multi-tool turn waits on a tool.
        [turnState({ lastRole: "user", lastAssistantFinal: false }), "unknown"],
        [turnState({ lastAssistantFinal: false }), "unknown"]
    ];
    for (const [state, lifecycle] of expectations) {
        assert.equal(classifyChatgptTurn(state, BROWSER_A, T0).lifecycle, lifecycle, JSON.stringify(state));
    }
    assert.equal(classifyChatgptTurn(turnState(), BROWSER_A, T0).turnKey, `${JOURNAL}:1:prompt-1`);
    assert.equal(classifyChatgptTurn(turnState({ generating: true }), BROWSER_A, T0).turnKey, null);
});

test("a draft or recent composer input is human activity; old input is not", () => {
    assert.match(chatgptHumanActivity(turnState({ composerHasDraft: true }), T0) ?? "", /draft/u);
    assert.match(chatgptHumanActivity(turnState({ journal: { humanInputAt: T0 - 1000 } }), T0) ?? "", /input/u);
    assert.equal(chatgptHumanActivity(turnState({ journal: { humanInputAt: T0 - 60_000 } }), T0), null);
    assert.equal(chatgptHumanActivity(turnState(), T0), null);
});

test("version-one enrollment records migrate their verified page identity and require re-enrollment when it is missing", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tab-enroll-v1-"));
    const store = createBrowserEnrollmentStore(root.path);
    const identity = { conversationKey: SCOPE_A.conversationKey, role: "orchestrator", conversationIdentity: "conv-raw-a" };
    const valid = store.begin({
        browserConversationId: BROWSER_A,
        openCliSession: "autodev-goal-000000000010",
        contextId: null,
        pageId: "PAGE-V1",
        now: T0
    });
    const verified = store.confirm(valid.challenge, { ...identity, now: T0 + 1000 });
    assert.ok(verified);
    const revoked = store.begin({
        browserConversationId: BROWSER_B,
        openCliSession: "autodev-goal-000000000011",
        contextId: null,
        pageId: "PAGE-REVOKED",
        now: T0
    });
    const revokedRecord = store.revoke(revoked.enrollment.id, "Operator revoked this enrollment.", T0 + 2000);
    assert.ok(revokedRecord);
    const missing = store.begin({
        browserConversationId: "6b117da3-0001-83e8-950b-a11aa23bc2a2",
        openCliSession: "autodev-goal-000000000012",
        contextId: null,
        pageId: "PAGE-LOST",
        now: T0
    });
    const missingIdentity = store.confirm(missing.challenge, {
        ...identity,
        conversationKey: SCOPE_B.conversationKey,
        conversationIdentity: "conv-raw-b",
        now: T0 + 1000
    });
    assert.ok(missingIdentity);

    const toLegacyRecord = (entry: NonNullable<typeof verified>, shouldIncludeTabPage = true) => {
        const { pageId, ...historical } = entry;
        return { ...historical, ...(shouldIncludeTabPage && { tabPage: pageId }) };
    };
    const legacyRecords = [toLegacyRecord(verified), toLegacyRecord(revokedRecord), toLegacyRecord(missingIdentity, false)];
    const file = path.join(root.path, "browser-tabs.json");
    writeFileSync(file, JSON.stringify({ version: 1, enrollments: legacyRecords }), { mode: 0o600 });

    const migrated = store.list();
    const migratedVerified = migrated.find((entry) => entry.id === verified.id);
    const migratedRevoked = migrated.find((entry) => entry.id === revokedRecord.id);
    const migratedMissing = migrated.find((entry) => entry.id === missingIdentity.id);
    assert.equal(migratedVerified?.status, "verified");
    assert.equal(migratedVerified?.pageId, "PAGE-V1");
    assert.equal(migratedRevoked?.status, "revoked");
    assert.equal(migratedRevoked?.pageId, "PAGE-REVOKED");
    assert.equal(migratedMissing?.status, "revoked");
    assert.equal(migratedMissing?.pageId, null);
    assert.equal(migratedMissing?.conversationIdentity, "conv-raw-b");
    assert.match(migratedMissing?.revokedReason ?? "", /re-enrollment is required/u);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).version, 2);

    const migratedBytes = readFileSync(file);
    const restarted = createBrowserEnrollmentStore(root.path).list();
    assert.deepEqual(restarted, migrated);
    assert.deepEqual(readFileSync(file), migratedBytes);
});

test("enrollment migration waits for the shared writer lease and preserves corrupt records", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tab-enroll-lock-"));
    const file = path.join(root.path, "browser-tabs.json");
    writeFileSync(file, JSON.stringify({ version: 1, enrollments: [] }), { mode: 0o600 });
    const store = createBrowserEnrollmentStore(root.path);

    withGoalStoreWriteLock(root.path, () => {
        assert.throws(() => store.list(), /goal store is busy/u);
        assert.equal(JSON.parse(readFileSync(file, "utf8")).version, 1);
    });
    assert.deepEqual(store.list(), []);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).version, 2);

    const corrupt = "{ invalid json";
    writeFileSync(file, corrupt, { mode: 0o600 });
    assert.throws(() => store.list(), /contains invalid JSON.*file was left unchanged/u);
    assert.equal(readFileSync(file, "utf8"), corrupt);
});

test("an enrollment is verified only by its own unexpired challenge, once", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tab-enroll-"));
    const store = createBrowserEnrollmentStore(root.path);
    const identity = { conversationKey: SCOPE_A.conversationKey, role: "orchestrator", conversationIdentity: "conv-raw-a" };
    const first = store.begin({
        browserConversationId: BROWSER_A,
        openCliSession: "autodev-goal-000000000001",
        contextId: null,
        pageId: "PAGE-ENROLL",
        now: T0
    });
    assert.equal(store.confirm("x".repeat(32), { ...identity, now: T0 }), null);
    assert.equal(store.confirm(first.challenge.slice(1) + "A", { ...identity, now: T0 }), null);
    const verified = store.confirm(first.challenge, { ...identity, now: T0 + 1000 });
    assert.equal(verified?.status, "verified");
    assert.equal(verified?.pageId, "PAGE-ENROLL");
    assert.equal(store.confirm(first.challenge, { ...identity, now: T0 + 2000 }), null);
    assert.equal(store.verifiedFor(SCOPE_A.conversationKey, "orchestrator")?.id, first.enrollment.id);
    assert.equal(store.verifiedFor(SCOPE_A.conversationKey, "reviewer"), null);
    assert.equal(store.verifiedFor(SCOPE_B.conversationKey, "orchestrator"), null);

    // Expired challenges revoke their enrollment.
    const late = store.begin({
        browserConversationId: BROWSER_B,
        openCliSession: "autodev-goal-000000000002",
        contextId: null,
        pageId: "PAGE-ENROLL",
        now: T0
    });
    assert.equal(
        store.confirm(late.challenge, {
            ...identity,
            conversationKey: SCOPE_B.conversationKey,
            now: T0 + BROWSER_ENROLLMENT_CHALLENGE_TTL_MS
        }),
        null
    );
    assert.equal(store.list().find((entry) => entry.id === late.enrollment.id)?.status, "revoked");

    // Re-enrolling the same browser conversation (another tab) replaces it.
    const again = store.begin({
        browserConversationId: BROWSER_A,
        openCliSession: "autodev-goal-000000000003",
        contextId: null,
        pageId: "PAGE-ENROLL",
        now: T0
    });
    assert.equal(store.list().find((entry) => entry.id === first.enrollment.id)?.status, "revoked");
    assert.equal(store.verifiedFor(SCOPE_A.conversationKey, "orchestrator"), null);
    assert.equal(store.confirm(again.challenge, { ...identity, now: T0 })?.openCliSession, "autodev-goal-000000000003");

    // Raw identity and secrets never reach the operator view.
    const serialized = JSON.stringify(store.list().map((entry) => ({ ...entry, conversationIdentity: undefined, challengeDigest: undefined })));
    assert.doesNotMatch(serialized, /conv-raw-a/u);
});

interface FakeTab {
    state: ChatgptTurnState;
    readonly sent: string[];
    sendResult: boolean | "throw" | "tab_gone";
    observeFails: boolean;
    /**
  The operator closed the tab: pinned commands fail and the bridge no longer
  lists its page.
  */
    closed: boolean;
    /**
  What the page shows after a successful send.
  */
    afterSend?: (text: string) => void;
}

function fakeDriver(tabs: Map<string, FakeTab>): ChatgptBrowserTabDriver {
    const tab = (target: ChatgptBrowserTabTarget) => {
        const entry = tabs.get(target.openCliSession);
        if (!entry) throw new Error("No such bound tab");
        return entry;
    };
    return {
        async observe(target) {
            const entry = tab(target);
            if (entry.observeFails) throw new Error("bridge disconnected");
            if (entry.closed) return CHATGPT_TAB_GONE;
            return entry.state;
        },
        async send(target, text) {
            const entry = tab(target);
            if (entry.closed || entry.sendResult === "tab_gone") return CHATGPT_TAB_GONE;
            if (entry.sendResult === "throw") throw new Error("bridge reset");
            if (!entry.sendResult) return false;
            entry.sent.push(text);
            entry.afterSend?.(text);
            return true;
        },
        async bindFocusedTab(openCliSession) {
            const entry = tabs.values().next().value!;
            tabs.set(openCliSession, entry);
            return { url: `https://chatgpt.com/c/${entry.state.conversationId ?? ""}`, pageId: `PAGE-${openCliSession}` };
        },
        async unbind() {}
    };
}

function setGoal(goals: ReturnType<typeof createChatgptGoalStore>, scope: ChatgptGoalScope, maxContinuations = 3) {
    goals.set(
        scope,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: `browser-goal-${scope.session}`.padEnd(19, "0"),
            title: "Browser continuation",
            acceptanceCriteria: ["Done"],
            remainingWork: ["Step 1", "Step 2"],
            budget: { maxContinuations, maxWallTimeMinutes: 60, maxNoProgressContinuations: 5 }
        })
    );
}

function verify(store: BrowserEnrollmentStore, browserConversationId: string, scope: ChatgptGoalScope, session: string) {
    const { challenge } = store.begin({ browserConversationId, openCliSession: session, contextId: null, pageId: `PAGE-${session}` });
    const verified = store.confirm(challenge, {
        conversationKey: scope.conversationKey,
        role: scope.role,
        conversationIdentity: `raw-${scope.session}`
    });
    assert.ok(verified);
    return verified;
}

function harness() {
    const root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-browser-goal-"));
    const goals = createChatgptGoalStore(root.path);
    const enrollments = createBrowserEnrollmentStore(root.path);
    const tabs = new Map<string, FakeTab>();
    const clock = { now: Date.now() };
    const scopes = new Map([
        [SCOPE_A.conversationKey, SCOPE_A],
        [SCOPE_B.conversationKey, SCOPE_B]
    ]);
    const bindings = new Set([SCOPE_A.conversationKey, SCOPE_B.conversationKey]);
    const metadata: unknown[] = [];
    const decisions: string[] = [];
    let activity: WorkspaceScopeActivity = { busy: false };
    const queuedActivity: WorkspaceScopeActivity[] = [];
    const coordinator = () =>
        createBrowserContinuationCoordinator({
            goals,
            enrollments,
            driver: fakeDriver(tabs),
            resolveScope: (key) => (bindings.has(key) ? (scopes.get(key) ?? null) : null),
            inspectActivity: (_scope, meta) => {
                metadata.push(meta);
                return queuedActivity.shift() ?? activity;
            },
            conversationMetadata: (identity) => ({ "openai/session": identity }),
            record: (event) => {
                decisions.push(event.decision);
            },
            now: () => clock.now
        });
    const addTab = (session: string, browserConversationId: string): FakeTab => {
        const entry: FakeTab = {
            state: turnState({
                conversationId: browserConversationId,
                observedAt: clock.now,
                journal: { generationStartedAt: clock.now - 20_000, generationEndedAt: clock.now - 10_000, lastMutationAt: clock.now - 10_000 }
            }),
            sent: [],
            sendResult: true,
            observeFails: false,
            closed: false
        };
        tabs.set(session, entry);
        return entry;
    };
    /**
  The page after ChatGPT accepted `prompt` and finished its next turn.
  */
    const completeTurn = (entry: FakeTab, prompt: string) => {
        const generations = entry.state.journal.generations + 1;
        entry.state = turnState({
            conversationId: entry.state.conversationId,
            lastUserPromptId: prompt,
            observedAt: clock.now,
            journal: {
                instanceId: entry.state.journal.instanceId,
                generations,
                generationStartedAt: clock.now - 20_000,
                generationEndedAt: clock.now - 10_000,
                lastMutationAt: clock.now - 10_000
            }
        });
    };
    return {
        root,
        goals,
        enrollments,
        tabs,
        clock,
        bindings,
        metadata,
        decisions,
        coordinator,
        addTab,
        completeTurn,
        queuedActivity,
        setActivity: (next: WorkspaceScopeActivity) => {
            activity = next;
        }
    };
}

test("a completed turn receives exactly one continuation, delivery is observed and budgets are charged once", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A, 2);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const coordinator = h.coordinator();

    await coordinator.tick();
    assert.equal(tab.sent.length, 1);
    const attempt = h.goals.get(SCOPE_A).goal?.inFlightDispatch;
    assert.equal(attempt?.status, "claimed");
    assert.equal(attempt?.mode, "automatic");
    assert.ok(tab.sent[0]!.includes(attempt.dispatchId));
    assert.deepEqual(h.metadata, [{ "openai/session": "raw-session-alpha" }, { "openai/session": "raw-session-alpha" }]);

    // The page has not yet accepted the prompt: no resend, no settlement.
    await coordinator.tick();
    assert.equal(tab.sent.length, 1);
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.status, "claimed");

    tab.state = { ...tab.state, lastUserPromptId: "prompt-2", generating: true, journal: { ...tab.state.journal, generating: true } };
    h.clock.now += 3000;
    await coordinator.tick();
    const settled = h.goals.get(SCOPE_A).goal;
    assert.equal(settled?.inFlightDispatch, null);
    assert.partialDeepStrictEqual(settled?.recentDispatches.at(-1), {
        status: "acknowledged",
        deliveryEvidence: "observed_turn",
        mode: "automatic"
    });
    assert.equal(settled?.observedUsage.continuationsDispatched, 1);

    // Still generating, then the same completed turn: nothing new is sent.
    await coordinator.tick();
    assert.equal(tab.sent.length, 1);

    h.completeTurn(tab, "prompt-2");
    await coordinator.tick();
    assert.equal(tab.sent.length, 2);
    h.completeTurn(tab, "prompt-3");
    await coordinator.tick();
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 2);

    // The budget is exhausted: the goal pauses and nothing more is sent.
    h.completeTurn(tab, "prompt-3");
    await coordinator.tick();
    assert.equal(tab.sent.length, 2);
    assert.partialDeepStrictEqual(h.goals.get(SCOPE_A).goal, {
        status: "paused",
        stopReason: { code: "budget_continuations_exhausted" }
    });
});

test("human drafts, active work and unavailable bindings hold the continuation without spending budget", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const coordinator = h.coordinator();
    const before = h.goals.get(SCOPE_A);

    tab.state = { ...tab.state, composerHasDraft: true };
    await coordinator.tick();
    tab.state = { ...tab.state, composerHasDraft: false, journal: { ...tab.state.journal, humanInputAt: h.clock.now - 500 } };
    await coordinator.tick();
    tab.state = { ...tab.state, journal: { ...tab.state.journal, humanInputAt: null } };
    h.setActivity({ busy: true, summary: "Commands is still running" });
    await coordinator.tick();
    h.setActivity({ busy: true, requiresHumanInput: true, summary: "Approval pending" });
    await coordinator.tick();
    h.setActivity({ busy: false });
    h.bindings.delete(SCOPE_A.conversationKey);
    await coordinator.tick();
    tab.observeFails = true;
    h.bindings.add(SCOPE_A.conversationKey);
    await coordinator.tick();

    assert.deepEqual(tab.sent, []);
    assert.deepEqual(h.goals.get(SCOPE_A), before);
    assert.deepEqual(h.decisions, ["human_activity", "human_activity", "work_active", "work_active", "binding_unavailable", "observation_failed"]);
});

test("a settled native turn resumes after its delegated work finishes, including a coordinator restart", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const initial = h.goals.get(SCOPE_A);
    h.setActivity({ busy: true, summary: "Delegated task running" });
    await h.coordinator().tick();
    assert.equal(tab.sent.length, 0);
    assert.equal(h.enrollments.list()[0]?.observation?.decision, "work_active");
    assert.equal(h.enrollments.list()[0]?.lastContinuedTurnKey, null);
    assert.deepEqual(h.goals.get(SCOPE_A), initial);

    // Recreate the coordinator from the same durable store. No model tool
    // request, new user turn, or new readiness key is required.
    const restarted = h.coordinator();
    await restarted.tick();
    assert.equal(tab.sent.length, 0);
    h.setActivity({ busy: false });
    h.clock.now += 2000;
    tab.state = { ...tab.state, observedAt: h.clock.now };
    await restarted.tick();
    assert.equal(tab.sent.length, 1);
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.mode, "automatic");
    await restarted.tick();
    assert.equal(tab.sent.length, 1);
    h.completeTurn(tab, "prompt-2");
    await restarted.tick();
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 1);
});

test("work admitted during reservation defers the same turn until it settles", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    h.queuedActivity.push({ busy: false }, { busy: true, summary: "Delegated task admitted during reservation" });
    h.setActivity({ busy: true });
    const coordinator = h.coordinator();
    await coordinator.tick();
    assert.equal(tab.sent.length, 0);
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch, null);
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 0);
    assert.equal(h.enrollments.list()[0]?.lastContinuedTurnKey, null);
    await coordinator.tick();
    assert.equal(tab.sent.length, 0);

    h.setActivity({ busy: false });
    await coordinator.tick();
    assert.equal(tab.sent.length, 1);
    await coordinator.tick();
    assert.equal(tab.sent.length, 1);
});

test("a stopped turn pauses the goal once; a turn without a final response only waits", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const coordinator = h.coordinator();
    const before = h.goals.get(SCOPE_A);
    // A tool wait between steps of one turn: no final assistant response yet.
    tab.state = { ...tab.state, lastRole: "user", lastAssistantFinal: false };
    await coordinator.tick();
    assert.deepEqual(tab.sent, []);
    assert.deepEqual(h.goals.get(SCOPE_A), before);
    assert.equal(h.decisions.at(-1), "lifecycle_wait");

    tab.state = { ...tab.state, journal: { ...tab.state.journal, stopActivatedAt: Date.now() - 15_000 } };
    await coordinator.tick();
    assert.deepEqual(tab.sent, []);
    const stopped = h.goals.get(SCOPE_A);
    assert.partialDeepStrictEqual(stopped.goal, { status: "paused", stopReason: { code: "browser_turn_cancelled" } });
    await coordinator.tick();
    assert.deepEqual(h.goals.get(SCOPE_A), stopped);
});

test("an unobserved submission becomes ambiguous, is never resent and blocks further continuation", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const coordinator = h.coordinator();
    await coordinator.tick();
    assert.equal(tab.sent.length, 1);
    h.clock.now += BROWSER_DELIVERY_WINDOW_MS;
    await coordinator.tick();
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.status, "ambiguous");
    h.completeTurn(tab, "prompt-1");
    await coordinator.tick();
    assert.equal(tab.sent.length, 1);
    assert.equal(h.decisions.at(-1), "dispatch_refused");
});

test("a closed tab revokes its enrollment once; an unreachable bridge does not", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    const { id } = verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    tab.state = turnState({ composerHasDraft: true, observedAt: h.clock.now });
    const coordinator = h.coordinator();

    tab.observeFails = true;
    await coordinator.tick();
    assert.equal(h.enrollments.list().find((entry) => entry.id === id)?.status, "verified");

    tab.observeFails = false;
    tab.closed = true;
    await coordinator.tick();
    await coordinator.tick();
    const revoked = h.enrollments.list().find((entry) => entry.id === id);
    assert.partialDeepStrictEqual(revoked, {
        status: "revoked",
        revokedReason: BROWSER_TAB_CLOSED_REASON,
        observation: { decision: "tab_closed", lifecycle: null, reason: BROWSER_TAB_CLOSED_REASON }
    });
    assert.deepEqual(h.decisions, ["observation_failed", "tab_closed"]);
    assert.partialDeepStrictEqual(h.goals.get(SCOPE_A).goal, {
        status: "blocked",
        stopReason: { code: "transport_unavailable" }
    });
    assert.deepEqual(tab.sent, []);
});

test("a tab closed before delivery was observed settles its dispatch ambiguous, then revokes", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    const { id } = verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const coordinator = h.coordinator();
    await coordinator.tick();
    assert.equal(tab.sent.length, 1);

    tab.closed = true;
    h.clock.now += 2000;
    await coordinator.tick();
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.status, "ambiguous");
    assert.partialDeepStrictEqual(
        h.enrollments.list().find((entry) => entry.id === id),
        {
            status: "revoked",
            inFlight: null,
            revokedReason: BROWSER_TAB_CLOSED_REASON
        }
    );
    assert.deepEqual(h.decisions.slice(-2), ["delivery_ambiguous", "tab_closed"]);
});

test("a tab gone result during send settles the dispatch before revoking", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    const { id } = verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    tab.sendResult = "tab_gone";

    await h.coordinator().tick();

    assert.deepEqual(tab.sent, []);
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.status, "ambiguous");
    assert.partialDeepStrictEqual(
        h.enrollments.list().find((entry) => entry.id === id),
        {
            status: "revoked",
            inFlight: null,
            revokedReason: BROWSER_TAB_CLOSED_REASON,
            observation: { decision: "tab_closed", reason: BROWSER_TAB_CLOSED_REASON }
        }
    );
});

test("a submission the composer refused is released without charging the budget", async () => {
    for (const sendResult of [false, "throw"] as const) {
        const h = harness();
        using _root = h.root;
        setGoal(h.goals, SCOPE_A);
        const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
        tab.sendResult = sendResult;
        verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
        const coordinator = h.coordinator();
        await coordinator.tick();
        await coordinator.tick();
        const goal = h.goals.get(SCOPE_A).goal;
        if (sendResult === false) {
            // A definite refusal is released at once.
            assert.equal(goal?.inFlightDispatch, null);
            assert.equal(goal?.recentDispatches.at(-1)?.status, "denied");
            assert.equal(goal?.observedUsage.continuationsDispatched, 0);
            assert.partialDeepStrictEqual(goal, {
                status: "blocked",
                stopReason: { code: "transport_unavailable" }
            });
        } else {
            // An exception leaves the outcome unknown until the window passes.
            assert.equal(goal?.inFlightDispatch?.status, "claimed");
            h.clock.now += BROWSER_DELIVERY_WINDOW_MS;
            await coordinator.tick();
            assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.status, "ambiguous");
        }
    }
});

test("a restarted coordinator settles the persisted submission without resending", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    await h.coordinator().tick();
    assert.equal(tab.sent.length, 1);
    assert.ok(h.enrollments.list()[0]?.inFlight?.settlementToken);

    // The page reloaded (new journal) and shows the accepted prompt.
    tab.state = turnState({
        lastUserPromptId: "prompt-2",
        observedAt: h.clock.now,
        journal: { instanceId: "00000000-0000-4000-8000-0000000000b2", generations: 0, generationStartedAt: null, generationEndedAt: null }
    });
    const restarted = h.coordinator();
    await restarted.tick();
    assert.equal(tab.sent.length, 1);
    assert.partialDeepStrictEqual(h.goals.get(SCOPE_A).goal?.recentDispatches.at(-1), {
        status: "acknowledged",
        deliveryEvidence: "observed_turn"
    });
    // After a reload the last turn's outcome is unknown: no continuation until
    // a new turn is observed.
    h.clock.now += 10_000;
    tab.state = { ...tab.state, observedAt: h.clock.now };
    await restarted.tick();
    assert.equal(tab.sent.length, 1);
    assert.equal(h.decisions.at(-1), "lifecycle_wait");
});

test("readiness lost between observation and typing releases the claim unsent", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    let observations = 0;
    const original = tab.state;
    Object.defineProperty(tab, "state", {
        get: () => (++observations > 1 ? { ...original, composerHasDraft: true } : original),
        set: () => {}
    });
    await h.coordinator().tick();
    assert.deepEqual(tab.sent, []);
    const goal = h.goals.get(SCOPE_A).goal;
    assert.equal(goal?.inFlightDispatch, null);
    assert.equal(goal?.recentDispatches.at(-1)?.status, "cancelled");
    assert.equal(h.enrollments.list()[0]?.inFlight, null);
});

test("concurrent goals in two enrolled tabs each continue only in their own conversation", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    setGoal(h.goals, SCOPE_B);
    const tabA = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    const tabB = h.addTab("autodev-goal-00000000000b", BROWSER_B);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    verify(h.enrollments, BROWSER_B, SCOPE_B, "autodev-goal-00000000000b");
    // A tab that navigated to the other conversation is never driven.
    tabB.state = { ...tabB.state, conversationId: BROWSER_A };
    await h.coordinator().tick();
    assert.equal(tabA.sent.length, 1);
    assert.equal(tabB.sent.length, 0);
    assert.ok(tabA.sent[0]!.includes(h.goals.get(SCOPE_A).goal!.inFlightDispatch!.dispatchId));
    assert.equal(h.goals.get(SCOPE_B).goal?.inFlightDispatch, null);
});

test("enrollment submits the challenge only into a saved, idle conversation", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tab-enroll-cli-"));
    const enrollments = createBrowserEnrollmentStore(root.path);
    const tab: FakeTab = { state: turnState(), sent: [], sendResult: true, observeFails: false, closed: false };
    const tabs = new Map([["focused", tab]]);
    const { enrollment, submitted } = await enrollFocusedChatgptTab({ enrollments, driver: fakeDriver(tabs) });
    assert.equal(submitted, true);
    assert.equal(enrollment.status, "challenging");
    assert.equal(enrollment.pageId, "PAGE-autodev-goal-" + enrollment.openCliSession.slice(-12));
    assert.equal(enrollment.browserConversationId, BROWSER_A);
    const challenge = /"enrollmentChallenge":"([A-Za-z0-9_-]{32})"/u.exec(tab.sent[0] ?? "")?.[1];
    assert.ok(challenge);
    assert.equal(tab.sent[0], browserEnrollmentPrompt(challenge));

    for (const state of [turnState({ conversationId: null }), turnState({ generating: true }), turnState({ composerHasDraft: true })]) {
        tabs.clear();
        tabs.set("focused", { ...tab, state, sent: [] });
        await assert.rejects(enrollFocusedChatgptTab({ enrollments, driver: fakeDriver(tabs) }));
    }
});
