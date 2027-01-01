import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { createBrowserContinuationCoordinator, enrollChatgptConversation } from "../src/mcp/chatgpt-browser-continuation.ts";
import {
    type BrowserEnrollmentStore,
    createBrowserEnrollmentStore,
    didAcknowledgeBrowserContinuation
} from "../src/mcp/chatgpt-browser-enrollments.ts";
import {
    type ChatgptBrowserTabDriver,
    chatgptHumanActivity,
    type ChatgptTabGoneResult,
    type ChatgptTurnState,
    classifyChatgptPendingTurnResume,
    classifyChatgptTurn,
    createOpenCliChatgptTabDriver
} from "../src/mcp/chatgpt-browser-turns.ts";
import {
    type ChatgptGoalScope,
    chatgptGoalSetInputSchema,
    CONTINUATION_SETTLEMENT_WINDOW_MS,
    createChatgptGoalStore,
    withGoalStoreWriteLock
} from "../src/mcp/chatgpt-goals.ts";
import type { WorkspaceScopeActivity } from "../src/mcp/workspace-control.ts";
import { MOUNTED_GET_GOAL_TOOL } from "../src/shared/tool-names.ts";

const BROWSER_A = "6b119978-6f5c-83e8-950b-a11aa23bc2a2";
const BROWSER_B = "6b117da3-0000-83e8-950b-a11aa23bc2a2";
/**
The result the browser bridge reports for a page that is gone.
*/
const TAB_GONE: ChatgptTabGoneResult = { kind: "tab_gone" };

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

/**
The OpenCLI adapter owns the browser submission path. Its OpenCLI modules are
stubbed in a child process so the shipped driver can be driven end to end: the
conversation fence and the submission-authority recheck are properties of the
driver, not of the browser bridge.
*/
interface OpenCliSubmissionDrive {
    readonly evaluations: readonly string[];
    readonly nativeClickHidden: boolean;
    readonly refused: string | null;
    readonly response?: boolean;
}

function driveOpenCliSubmission(
    mode: "revoked" | "revoked-once" | "receipt" | "foreign-receipt" | "not-sent" = "revoked"
): OpenCliSubmissionDrive {
    const script = `
const { mock } = await import("node:test");
const evaluations = [];
let authorized = true;
const mode = ${JSON.stringify(mode)};
let nativeClickHidden = null;
class FakePage {
    constructor(session, context, contextId) {
        this.session = session;
        this.contextId = contextId;
    }
    setActivePage(pageId) {
        this.pageId = pageId;
    }
    async tabs() {
        return [{ page: this.pageId }];
    }
    evaluateOnce(code) {
        evaluations.push(code);
        return true;
    }
    evaluate() {
        throw new Error("the retried evaluate must not be used");
    }
    nativeClick() {
        throw new Error("native click must not be used");
    }
}
const conversationId = "6b119978-6f5c-83e8-950b-a11aa23bc2a2";
const observedAt = Date.parse("2026-12-07T12:00:00.000Z");
const state = {
    host: "chatgpt.com",
    conversationId,
    unitCount: 4,
    userUnitCount: 2,
    assistantUnitCount: 2,
    lastRole: "assistant",
    lastAssistantFinal: true,
    lastUserPromptId: "prompt-1",
    composerReady: true,
    composerHasDraft: false,
    generating: false,
    observedAt,
    journal: {
        instanceId: "11111111-1111-4111-8111-111111111111",
        installedAt: observedAt - 60000,
        generating: false,
        generationStartedAt: observedAt - 20000,
        generationEndedAt: observedAt - 10000,
        generations: 1,
        lastMutationAt: observedAt - 10000,
        stopActivatedAt: null,
        humanSubmitAt: null,
        humanInputAt: null,
        automatedInput: false
    }
};
mock.module("@jackwener/opencli/browser/page", { exports: { Page: FakePage } });
mock.module("@jackwener/opencli/chatgpt", {
    exports: {
        CHATGPT_STABLE_SECONDS: 6,
        async getChatGPTTurnState() {
            return state;
        },
        async setChatGPTAutomatedInput() {
            return true;
        },
        async sendChatGPTMessage(page) {
            nativeClickHidden = page.nativeClick === undefined;
            if (mode === "not-sent") return false;
            const evaluate = mode === "revoked-once" ? page.evaluateOnce : page.evaluate;
            await evaluate("(() => { mutations.push('send'); return true; })()");
            if (mode === "receipt" || mode === "foreign-receipt") {
                const id = mode === "receipt" ? conversationId : "00000000-0000-4000-8000-000000000000";
                return { conversationId: id, conversationUrl: "https://chatgpt.com/c/" + id };
            }
            authorized = false;
            await evaluate("(() => { mutations.push('send'); return true; })()");
            return { conversationId, conversationUrl: "https://chatgpt.com/c/" + conversationId };
        }
    }
});
mock.module("@jackwener/opencli/browser/daemon-client", {
    exports: {
        daemon: {
            async getDaemonHealth() {
                return { state: "ready" };
            },
            async sendCommand() {
                return {};
            },
            async sendCommandFull() {
                return {};
            }
        }
    }
});
const { createOpenCliChatgptTabDriver } = await import(process.argv.at(-1));
const driver = createOpenCliChatgptTabDriver();
const target = { openCliSession: "autodev-goal-000000000001", contextId: "fixture-profile", pageId: "PAGE-A" };
let refused = null;
let response;
try {
    response = await driver.send(target, "Continue the goal.", conversationId, () => authorized);
} catch (error) {
    refused = error instanceof Error ? error.message : String(error);
}
process.stdout.write(JSON.stringify({ evaluations, nativeClickHidden, refused, response }));
`;
    const driverUrl = new URL("../src/mcp/chatgpt-browser-turns.ts", import.meta.url).href;
    const result = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "--eval", script, driverUrl], {
        cwd: path.resolve(import.meta.dirname, ".."),
        encoding: "utf8",
        timeout: 30_000
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as OpenCliSubmissionDrive;
}

test("each browser evaluation rechecks submission authority and never retries a revoked claim", () => {
    const drive = driveOpenCliSubmission();
    assert.equal(drive.evaluations.length, 1, "a revoked claim is never evaluated again");
    assert.match(drive.refused ?? "", /authorization changed/u);
    assert.equal(drive.nativeClickHidden, true, "the submission never reaches the native click path");
});

test("OpenCLI one-shot evaluation itself cannot bypass the claim and conversation fences", () => {
    const drive = driveOpenCliSubmission("revoked-once");
    assert.equal(drive.evaluations.length, 1);
    assert.match(drive.refused ?? "", /authorization changed/u);
    const [code] = drive.evaluations;
    assert.ok(code);
    const mutations: string[] = [];
    assert.throws(
        () => runInNewContext(code, { location: new URL(`https://chatgpt.com/c/${BROWSER_B}`), mutations }),
        /no longer shows the authorized/u
    );
    assert.deepEqual(mutations, []);
});

test("OpenCLI submission receipts become exact acknowledgments, never truthy objects or false refusals", () => {
    const acknowledged = driveOpenCliSubmission("receipt");
    assert.equal(acknowledged.response, true);
    assert.equal(acknowledged.refused, null);
    assert.equal(acknowledged.evaluations.length, 1);
    const foreign = driveOpenCliSubmission("foreign-receipt");
    assert.match(foreign.refused ?? "", /delivery remains uncertain/u);
    assert.equal(foreign.response, undefined);
    assert.equal(foreign.evaluations.length, 1);
    const notSent = driveOpenCliSubmission("not-sent");
    assert.equal(notSent.response, false);
    assert.equal(notSent.refused, null);
    assert.equal(notSent.evaluations.length, 0);
});

test("legacy unpinned browser lease cannot be observed, submitted to or released through a default profile", async () => {
    const driver = createOpenCliChatgptTabDriver();
    const target = { openCliSession: "autodev-goal-000000000001", contextId: null, pageId: "PAGE-A" };
    const result = await driver.observe(target);
    assert.ok("kind" in result && result.kind === "profile_unverified");
    assert.match(result.reason, /no verified browser profile/u);
    assert.deepEqual(await driver.send(target, "test", BROWSER_A), result);
    await assert.rejects(driver.unbind(target), /without its verified profile/u);
});

test("composer evaluation fences a navigation to a different conversation before any mutation", () => {
    const [code] = driveOpenCliSubmission().evaluations;
    assert.ok(code, "the driver evaluates the composer mutation");
    const mutations: string[] = [];
    for (const url of [
        `https://chatgpt.com/c/${BROWSER_B}`,
        `https://example.com/c/${BROWSER_A}`,
        "https://chatgpt.com/",
        `https://chatgpt.com/c/${BROWSER_A}/other`
    ]) {
        assert.throws(() => runInNewContext(code, { location: new URL(url), mutations }), /no longer shows the authorized/);
    }
    assert.deepEqual(mutations, []);
    assert.equal(runInNewContext(code, { location: new URL(`https://chatgpt.com/c/${BROWSER_A}`), mutations }), true);
    assert.equal(runInNewContext(code, { location: new URL(`https://chatgpt.com/g/g-p-project/c/${BROWSER_A}`), mutations }), true);
    assert.deepEqual(mutations, ["send", "send"]);
});

test("only an observed, final, settled turn in the enrolled conversation is complete", () => {
    const expectations: Array<[ChatgptTurnState, string]> = [
        [turnState(), "completed"],
        [turnState({ generating: true }), "generating"],
        [turnState({ journal: { generating: true } }), "generating"],
        // The page changed a moment ago, so its turn has not settled yet.
        [turnState({ journal: { lastMutationAt: T0 - 1 } }), "inactive"],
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

test("a reloaded page resumes a pending turn only when it shows that exact prompt", () => {
    const reloaded = (lastUserPromptId: string | null) =>
        turnState({ lastUserPromptId, journal: { generations: 0, generationStartedAt: null, generationEndedAt: null } });
    const resume = (state: ChatgptTurnState, key: string) => classifyChatgptPendingTurnResume(state, BROWSER_A, key, T0);
    const key = `${JOURNAL}:1:prompt-1`;
    assert.deepEqual([resume(reloaded("prompt-1"), key).lifecycle, resume(reloaded("prompt-1"), key).turnKey], ["completed", key]);
    // A different prompt (a human message or the recovery challenge's own turn), a
    // missing page identity and an unknown pending identity all fail closed.
    assert.equal(resume(reloaded("prompt-2"), key).lifecycle, "unknown");
    assert.equal(resume(reloaded(null), key).lifecycle, "unknown");
    assert.equal(resume(reloaded("prompt-1"), `${JOURNAL}:1:-`).lifecycle, "unknown");
    assert.equal(resume(reloaded("prompt-1"), "malformed").lifecycle, "unknown");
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
    assert.ok(late.enrollment.challengeExpiresAt, "an issued challenge carries its own deadline");
    assert.equal(
        store.confirm(late.challenge, {
            ...identity,
            conversationKey: SCOPE_B.conversationKey,
            now: Date.parse(late.enrollment.challengeExpiresAt)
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
    assert.throws(
        () =>
            store.confirm(again.challenge, {
                ...identity,
                conversationKey: SCOPE_B.conversationKey,
                conversationIdentity: "foreign",
                now: T0
            }),
        /not the one that requested/u
    );
    const migrated = store.begin({
        browserConversationId: BROWSER_A,
        openCliSession: "autodev-goal-000000000004",
        contextId: "new-profile",
        pageId: "PAGE-MIGRATED",
        now: T0
    });
    assert.equal(store.confirm(migrated.challenge, { ...identity, now: T0 })?.contextId, "new-profile");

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
  Simulated transient bridge/handle unavailability (does not prove tab closed).
  */
    unavailable?: { readonly kind: "bridge_unavailable" | "tab_missing" | "observation_error"; readonly reason: string } | null;
    /**
  Optional replacement tab returned when `rebindConversation` matches this
  conversation ID (simulating browser restart / reopened tab).
  */
    reboundTab?: { readonly pageId: string; readonly tab: FakeTab } | null;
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
    const tab = (target: Parameters<ChatgptBrowserTabDriver["observe"]>[0]) => {
        const entry = tabs.get(target.openCliSession);
        if (!entry) throw new Error("No such bound tab");
        return entry;
    };
    return {
        async observe(target) {
            const entry = tab(target);
            if (entry.observeFails) throw new Error("bridge disconnected");
            if (entry.unavailable) return entry.unavailable;
            if (entry.closed) return TAB_GONE;
            return entry.state;
        },
        async send(target, text) {
            const entry = tab(target);
            if (entry.closed || entry.sendResult === "tab_gone") return TAB_GONE;
            if (entry.unavailable) return entry.unavailable;
            if (entry.sendResult === "throw") throw new Error("bridge reset");
            if (!entry.sendResult) return false;
            entry.sent.push(text);
            entry.afterSend?.(text);
            return true;
        },

        async rebindConversation(openCliSession, expectedBrowserConversationId) {
            const source = tabs.values().find((entry) => entry.reboundTab?.tab.state.conversationId === expectedBrowserConversationId);
            if (source?.reboundTab) {
                tabs.set(openCliSession, source.reboundTab.tab);
                return {
                    url: `https://chatgpt.com/c/${expectedBrowserConversationId}`,
                    pageId: source.reboundTab.pageId,
                    state: source.reboundTab.tab.state
                };
            }
            return null;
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
    const { challenge } = store.begin({ browserConversationId, openCliSession: session, contextId: "test-profile", pageId: `PAGE-${session}` });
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
    const coordinator = (
        extra: Partial<
            Pick<
                Parameters<typeof createBrowserContinuationCoordinator>[0],
                "recoveryWindowMs" | "overdueContinuationMs" | "driver" | "inspectActivity"
            >
        > = {}
    ) =>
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
            ...extra,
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
    const acknowledge = (scope: ChatgptGoalScope, dispatchId = goals.get(scope).goal?.inFlightDispatch?.dispatchId) => {
        assert.ok(dispatchId);
        return didAcknowledgeBrowserContinuation(enrollments, goals, scope, dispatchId, clock.now);
    };
    const completeTurn = (entry: FakeTab, prompt: string) => {
        const scope = entry.state.conversationId === BROWSER_A ? SCOPE_A : SCOPE_B;
        if (goals.get(scope).goal?.inFlightDispatch?.status === "claimed" && prompt !== entry.state.lastUserPromptId) {
            assert.equal(acknowledge(scope), true);
        }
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
        scopes,
        metadata,
        decisions,
        coordinator,
        addTab,
        completeTurn,
        acknowledge,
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
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.status, "claimed");
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 0);
    assert.equal(h.acknowledge(SCOPE_B, attempt.dispatchId), false);
    assert.equal(h.acknowledge(SCOPE_A, "00000000-0000-4000-8000-000000000000"), false);
    assert.equal(h.acknowledge(SCOPE_A), true);
    assert.equal(h.acknowledge(SCOPE_A, attempt.dispatchId), false);
    await coordinator.tick();
    const settled = h.goals.get(SCOPE_A).goal;
    assert.equal(settled?.inFlightDispatch, null);
    assert.partialDeepStrictEqual(settled?.recentDispatches.at(-1), {
        status: "acknowledged",
        deliveryEvidence: "authenticated_lookup",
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

test("continuation admission waits until the pending obligation is durably written", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const record = h.goals.recordLiveness.bind(h.goals);
    h.goals.recordLiveness = () => {
        throw new Error("Injected pending-obligation persistence failure");
    };
    await h.coordinator().tick();
    assert.equal(tab.sent.length, 0);
    assert.equal(h.metadata.length, 0);
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch, null);
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 0);

    h.goals.recordLiveness = record;
    await h.coordinator().tick();
    assert.equal(tab.sent.length, 1);
    assert.ok(h.goals.get(SCOPE_A).goal?.liveness?.pendingTurnKey);
    assert.equal(h.acknowledge(SCOPE_A), true);
    await h.coordinator().tick();
    assert.equal(tab.sent.length, 1);
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 1);
});

test("provider-dependent continuation waits across restart and recovers exactly once", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const goal = h.goals.get(SCOPE_A).goal!;
    const { revision } = h.goals.update(SCOPE_A, {
        expectedRevision: 1,
        idempotencyKey: "provider-required-browser-wait",
        providerWaitRole: "worker"
    });
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    h.setActivity({ busy: false, providerWaitRole: "worker", summary: "Required role is temporarily unavailable." });
    await h.coordinator().tick();
    const pending = h.goals.get(SCOPE_A).goal?.liveness;
    assert.equal(pending?.waitReason, "provider_resource_wait");
    assert.ok(pending.pendingTurnKey);
    assert.equal(tab.sent.length, 0);
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 0);

    const restarted = h.coordinator();
    h.clock.now += 30_000;
    tab.state = { ...tab.state, observedAt: h.clock.now };
    await restarted.tick();
    assert.equal(tab.sent.length, 0);
    assert.equal(h.goals.get(SCOPE_A).goal?.liveness?.pendingSince, pending.pendingSince);

    assert.equal(
        h.goals.recordProviderWaitObservation(SCOPE_A, {
            expectedGoalId: goal.id,
            expectedRevision: revision,
            role: "worker",
            state: "available",
            now: h.clock.now
        }),
        true
    );
    h.setActivity({ busy: false });
    await restarted.tick();
    assert.equal(tab.sent.length, 1);
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 0);
    assert.equal(h.acknowledge(SCOPE_A), true);
    await restarted.tick();
    assert.equal(tab.sent.length, 1);
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 1);
    assert.equal(h.goals.get(SCOPE_A).goal?.providerWait, null);
});

test("a historical delegated provider allocation failure allows the native parent to continue after restart", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const initial = h.goals.get(SCOPE_A);
    assert.ok(initial.goal);
    h.setActivity({ busy: true, summary: "Delegated task running" });
    await h.coordinator().tick();
    assert.equal(tab.sent.length, 0);
    h.clock.now += 1000;
    const observedAt = new Date(h.clock.now).toISOString();
    h.setActivity({
        busy: false,
        providerBlocker: {
            goalId: initial.goal.id,
            startedAt: initial.goal.createdAt,
            observedAt,
            limitReached: true
        }
    });
    const restarted = h.coordinator();
    await restarted.tick();
    assert.equal(tab.sent.length, 1);
    assert.partialDeepStrictEqual(h.goals.get(SCOPE_A).goal, {
        status: "open",
        stopReason: null,
        lastProviderBlockerAt: observedAt,
        observedUsage: { continuationsDispatched: 0 }
    });
    await restarted.tick();
    assert.equal(tab.sent.length, 1);
    tab.state = { ...tab.state, lastUserPromptId: "prompt-2", generating: true, journal: { ...tab.state.journal, generating: true } };
    h.clock.now += 3000;
    assert.equal(h.acknowledge(SCOPE_A), true);
    await restarted.tick();
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 1);
    assert.equal(h.goals.get(SCOPE_A).goal?.status, "open");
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
    const after = h.goals.get(SCOPE_A);
    assert.equal(after.revision, before.revision);
    assert.deepEqual(after.goal?.observedUsage, before.goal?.observedUsage);
    assert.equal(after.goal?.inFlightDispatch, null);
    assert.equal(after.goal?.liveness?.waitReason, "transport_recovering");
    assert.deepEqual(h.decisions, ["human_activity", "human_activity", "work_active", "work_active", "binding_unavailable", "transport_recovering"]);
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
    const waiting = h.goals.get(SCOPE_A);
    assert.equal(waiting.revision, initial.revision);
    assert.deepEqual(waiting.goal?.observedUsage, initial.goal?.observedUsage);
    assert.equal(waiting.goal?.liveness?.waitReason, "active_work_in_progress");
    assert.ok(waiting.goal?.liveness?.pendingTurnKey);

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

for (const [scenario, outcome] of [
    ["current", "stopped"],
    ["revoked", "stopped"],
    ["replaced_enrollment", "stopped"],
    ["replaced_goal", "stopped"],
    ["revoked", "unavailable"],
    ["replaced_enrollment", "completed"],
    ["replaced_goal", "closed"],
    ["binding_unavailable", "stopped"],
    ["updated_goal", "stopped"]
] as const) {
    test(
        `a delayed verified page observation only affects its current enrollment and goal (${scenario}, ${outcome})`,
        { timeout: 5000 },
        async () => {
            const h = harness();
            using _root = h.root;
            setGoal(h.goals, SCOPE_A);
            const session = "autodev-goal-00000000000a";
            const tab = h.addTab(session, BROWSER_A);
            const original = verify(h.enrollments, BROWSER_A, SCOPE_A, session);
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<Awaited<ReturnType<ChatgptBrowserTabDriver["observe"]>>>();
            const coordinator = h.coordinator({
                driver: {
                    ...fakeDriver(h.tabs),
                    async observe() {
                        entered.resolve();
                        return release.promise;
                    }
                }
            });
            const tick = coordinator.tick();
            try {
                await entered.promise;
                if (scenario === "revoked" || scenario === "replaced_enrollment") {
                    assert.equal(h.enrollments.revoke(original.id, "Operator removed the original page.", h.clock.now)?.status, "revoked");
                    if (scenario === "replaced_enrollment") {
                        const replacementSession = "autodev-goal-00000000000b";
                        h.addTab(replacementSession, BROWSER_A);
                        verify(h.enrollments, BROWSER_A, SCOPE_A, replacementSession);
                    }
                } else if (scenario === "replaced_goal") {
                    h.goals.clear(SCOPE_A, { expectedRevision: h.goals.get(SCOPE_A).revision, idempotencyKey: "clear-during-page-observe" });
                    h.goals.set(
                        SCOPE_A,
                        chatgptGoalSetInputSchema.parse({
                            expectedRevision: h.goals.get(SCOPE_A).revision,
                            idempotencyKey: "replace-during-page-observe",
                            title: "Replacement goal"
                        })
                    );
                } else if (scenario === "binding_unavailable") {
                    h.bindings.delete(SCOPE_A.conversationKey);
                } else if (scenario === "updated_goal") {
                    const prior = h.goals.get(SCOPE_A);
                    h.goals.update(SCOPE_A, {
                        expectedRevision: prior.revision,
                        idempotencyKey: "update-during-page-observe",
                        providerWaitRole: "worker"
                    });
                    assert.equal(h.goals.get(SCOPE_A).revision, prior.revision + 1);
                }
                const before = h.goals.get(SCOPE_A);
                const enrollmentBefore = h.enrollments.list();
                const observation =
                    outcome === "stopped"
                        ? { ...tab.state, journal: { ...tab.state.journal, stopActivatedAt: h.clock.now - 15_000 } }
                        : outcome === "closed"
                          ? TAB_GONE
                          : outcome === "unavailable"
                            ? { kind: "observation_error" as const, reason: "Bridge disconnected" }
                            : tab.state;
                release.resolve(observation);
                await tick;
                if (scenario === "current") {
                    assert.partialDeepStrictEqual(h.goals.get(SCOPE_A).goal, { status: "paused", stopReason: { code: "browser_turn_cancelled" } });
                } else {
                    assert.deepEqual(h.goals.get(SCOPE_A), before);
                    assert.deepEqual(h.enrollments.list(), enrollmentBefore);
                }
                assert.deepEqual(tab.sent, []);
            } finally {
                release.resolve(tab.state);
                await tick;
            }
        }
    );
}

for (const [scenario, rebindSucceeds] of [
    ["current", true],
    ["current", false],
    ["replaced_goal", true],
    ["replaced_goal", false],
    ["revoked", true]
] as const) {
    test(`a delayed verified page rebind only affects its current authority (${scenario}, ${rebindSucceeds})`, { timeout: 5000 }, async () => {
        const h = harness();
        using _root = h.root;
        setGoal(h.goals, SCOPE_A);
        const session = "autodev-goal-00000000000a";
        const tab = h.addTab(session, BROWSER_A);
        const original = verify(h.enrollments, BROWSER_A, SCOPE_A, session);
        tab.unavailable = { kind: "tab_missing", reason: "Verified page temporarily unavailable" };
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<Awaited<ReturnType<NonNullable<ChatgptBrowserTabDriver["rebindConversation"]>>>>();
        const coordinator = h.coordinator({
            driver: {
                ...fakeDriver(h.tabs),
                async rebindConversation() {
                    entered.resolve();
                    return release.promise;
                }
            }
        });
        const tick = coordinator.tick();
        try {
            await entered.promise;
            if (scenario === "revoked") {
                assert.equal(h.enrollments.revoke(original.id, "Operator removed page during rebind", h.clock.now)?.status, "revoked");
            } else if (scenario === "replaced_goal") {
                h.goals.clear(SCOPE_A, { expectedRevision: h.goals.get(SCOPE_A).revision, idempotencyKey: "clear-during-page-rebind" });
                h.goals.set(
                    SCOPE_A,
                    chatgptGoalSetInputSchema.parse({
                        expectedRevision: h.goals.get(SCOPE_A).revision,
                        idempotencyKey: "replace-during-page-rebind",
                        title: "Replacement goal"
                    })
                );
            }
            const before = h.goals.get(SCOPE_A);
            const enrollmentBefore = h.enrollments.list();
            release.resolve(rebindSucceeds ? { url: `https://chatgpt.com/c/${BROWSER_A}`, pageId: original.pageId!, state: tab.state } : null);
            await tick;
            if (scenario === "current") {
                assert.equal(
                    h.goals.get(SCOPE_A).goal?.liveness?.nextRecoveryAction,
                    rebindSucceeds ? "dispatch_on_readiness" : "recover_browser_enrollment"
                );
            } else {
                assert.deepEqual(h.goals.get(SCOPE_A), before);
                assert.deepEqual(h.enrollments.list(), enrollmentBefore);
            }
            assert.deepEqual(tab.sent, []);
        } finally {
            release.resolve(null);
            await tick;
        }
    });
}

for (const scenario of ["current", "revoked", "replaced_enrollment", "binding_unavailable", "updated_goal"] as const) {
    test(`a delayed activity inspection cannot reserve work against a superseded browser owner (${scenario})`, { timeout: 5000 }, async () => {
        const h = harness();
        using _root = h.root;
        setGoal(h.goals, SCOPE_A);
        const session = "autodev-goal-00000000000a";
        const tab = h.addTab(session, BROWSER_A);
        const original = verify(h.enrollments, BROWSER_A, SCOPE_A, session);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<WorkspaceScopeActivity>();
        let inspections = 0;
        const coordinator = h.coordinator({
            inspectActivity() {
                inspections++;
                if (inspections === 1) {
                    entered.resolve();
                    return release.promise;
                }
                return { busy: false };
            }
        });
        const tick = coordinator.tick();
        try {
            await entered.promise;
            assert.equal(h.goals.get(SCOPE_A).goal?.liveness?.pendingEnrollmentId, original.id);
            if (scenario === "revoked" || scenario === "replaced_enrollment") {
                assert.equal(h.enrollments.revoke(original.id, "Previously verified page withdrawn.", h.clock.now)?.status, "revoked");
                if (scenario === "replaced_enrollment") {
                    const replacement = "autodev-goal-00000000000b";
                    h.addTab(replacement, BROWSER_A);
                    verify(h.enrollments, BROWSER_A, SCOPE_A, replacement);
                }
            } else if (scenario === "binding_unavailable") {
                h.bindings.delete(SCOPE_A.conversationKey);
            } else if (scenario === "updated_goal") {
                const prior = h.goals.get(SCOPE_A);
                h.goals.update(SCOPE_A, {
                    expectedRevision: prior.revision,
                    idempotencyKey: "update-during-activity-inspection",
                    providerWaitRole: "worker"
                });
                assert.equal(h.goals.get(SCOPE_A).revision, prior.revision + 1);
            }
            const goalBefore = h.goals.get(SCOPE_A);
            const enrollmentsBefore = h.enrollments.list();
            release.resolve({ busy: false });
            await tick;
            if (scenario === "current") {
                assert.equal(tab.sent.length, 1);
                assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.status, "claimed");
                assert.equal(inspections, 2);
            } else {
                assert.deepEqual(h.goals.get(SCOPE_A), goalBefore);
                assert.deepEqual(h.enrollments.list(), enrollmentsBefore);
                assert.equal(inspections, 1);
                assert.deepEqual(tab.sent, []);
            }
        } finally {
            release.resolve({ busy: false });
            await tick;
        }
    });
}

for (const [phase, binding] of [
    ["activity", "lost"],
    ["activity", "replaced"],
    ["observe", "lost"],
    ["observe", "replaced"],
    ["authorization", "lost"],
    ["authorization", "replaced"]
] as const) {
    test(`binding change during held submission prevents typing (${phase}, ${binding})`, { timeout: 5000 }, async () => {
        const h = harness();
        using _root = h.root;
        setGoal(h.goals, SCOPE_A);
        const session = "autodev-goal-00000000000a";
        const tab = h.addTab(session, BROWSER_A);
        verify(h.enrollments, BROWSER_A, SCOPE_A, session);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const hold = async () => {
            entered.resolve();
            await release.promise;
        };
        let inspections = 0;
        let observations = 0;
        const coordinator = h.coordinator({
            async inspectActivity() {
                inspections++;
                if (inspections === 2 && phase === "activity") await hold();
                return { busy: false };
            },
            driver: {
                ...fakeDriver(h.tabs),
                async observe() {
                    observations++;
                    if (observations === 2 && phase === "observe") await hold();
                    return tab.state;
                },
                async send(_target, text, _conversationId, isSubmissionCurrent) {
                    if (phase === "authorization") await hold();
                    if (!isSubmissionCurrent?.()) return false;
                    tab.sent.push(text);
                    return true;
                }
            }
        });
        const tick = coordinator.tick();
        try {
            await entered.promise;
            const claim = h.goals.get(SCOPE_A).goal?.inFlightDispatch;
            assert.ok(claim);
            assert.equal(claim.status, "claimed");
            if (binding === "lost") h.bindings.delete(SCOPE_A.conversationKey);
            else h.scopes.set(SCOPE_A.conversationKey, { ...SCOPE_A, workspace: SCOPE_B.workspace });
            release.resolve();
            await tick;
            assert.deepEqual(tab.sent, []);
            const retained = h.enrollments.verifiedFor(SCOPE_A.conversationKey, SCOPE_A.role)?.inFlight;
            if (phase === "authorization") {
                // The persisted send boundary was already crossed, so retain
                // the real driver refusal for normal delivery reconciliation.
                assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.dispatchId, claim.dispatchId);
                assert.equal(retained?.dispatchId, claim.dispatchId);
                assert.ok(retained?.sentAt);
                assert.equal(retained.sendResult, "not_sent");
            } else {
                assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch, null);
                assert.equal(h.goals.get(SCOPE_A).goal?.recentDispatches.at(-1)?.status, "cancelled");
                assert.equal(retained, null);
            }
        } finally {
            release.resolve();
            await tick;
        }
    });
}

test("an unobserved submission becomes ambiguous, is never resent and blocks further continuation", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const coordinator = h.coordinator();
    await coordinator.tick();
    assert.equal(tab.sent.length, 1);
    h.clock.now += CONTINUATION_SETTLEMENT_WINDOW_MS;
    await coordinator.tick();
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.status, "ambiguous");
    h.completeTurn(tab, "prompt-1");
    await coordinator.tick();
    assert.equal(tab.sent.length, 1);
    assert.equal(h.decisions.at(-1), "dispatch_refused");
});

test("a new prompt after a human submit is never acknowledged as the continuation", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const coordinator = h.coordinator();
    await coordinator.tick();
    assert.equal(tab.sent.length, 1);
    h.clock.now += 3000;
    tab.state = {
        ...tab.state,
        lastUserPromptId: "prompt-human",
        observedAt: h.clock.now,
        journal: { ...tab.state.journal, humanSubmitAt: h.clock.now - 1000 }
    };
    await coordinator.tick();
    const goal = h.goals.get(SCOPE_A).goal;
    assert.equal(goal?.inFlightDispatch?.status, "ambiguous");
    assert.equal(h.decisions.at(-1), "delivery_ambiguous");
    assert.equal(tab.sent.length, 1);
    assert.equal(h.acknowledge(SCOPE_A, goal!.inFlightDispatch!.dispatchId), false);
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 0);
});

test("confirmed closure retains the original enrollment and recovers only after re-verification", async () => {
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
    const retained = h.enrollments.list().find((entry) => entry.id === id);
    assert.partialDeepStrictEqual(retained, {
        status: "verified",
        revokedReason: null,
        recovery: { confirmedClosedAt: new Date(h.clock.now).toISOString() }
    });
    assert.ok(h.decisions.includes("tab_closed"));
    assert.equal(h.goals.get(SCOPE_A).goal?.status, "open");
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 0);
    assert.deepEqual(tab.sent, []);

    h.clock.now += 30_000;
    const reopened = h.addTab("reopened-original", BROWSER_A);
    reopened.state = { ...reopened.state, observedAt: h.clock.now };
    // A reused page identifier after confirmed closure is not proof of identity.
    tab.reboundTab = { tab: reopened, pageId: retained!.pageId! };
    const restarted = h.coordinator();
    await restarted.tick();
    assert.equal(reopened.sent.length, 1);
    assert.match(reopened.sent[0]!, /\[AutoDev browser enrollment\]/u);
    assert.equal(h.enrollments.list().find((entry) => entry.id === id)?.status, "challenging");
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 0);
    await restarted.tick();
    assert.equal(reopened.sent.length, 1);
    assert.equal(h.goals.get(SCOPE_A).goal?.status, "open");
});

test("a tab closed before delivery was observed fences recovery until delivery is reconciled", async () => {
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
            status: "verified",
            inFlight: null,
            revokedReason: null,
            recovery: { confirmedClosedAt: new Date(h.clock.now).toISOString() }
        }
    );
    assert.deepEqual(h.decisions.slice(-2), ["delivery_ambiguous", "tab_closed"]);
    const reopened = h.addTab("reopened-ambiguous", BROWSER_A);
    tab.reboundTab = { tab: reopened, pageId: "REOPENED-PAGE" };
    h.clock.now += 30_000;
    await h.coordinator().tick();
    assert.deepEqual(reopened.sent, []);
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 0);
});

test("a tab gone result during send fences the uncertain dispatch before recovery", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    const { id } = verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    tab.sendResult = "tab_gone";

    await h.coordinator().tick();

    assert.deepEqual(tab.sent, []);
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.status, "ambiguous");
    const closed = h.enrollments.list().find((entry) => entry.id === id);
    assert.partialDeepStrictEqual(closed, {
        status: "verified",
        inFlight: null,
        revokedReason: null,
        recovery: { confirmedClosedAt: new Date(h.clock.now).toISOString() },
        observation: { decision: "tab_closed" }
    });
    assert.match(closed?.observation?.reason ?? "", /enrolled browser page was confirmed closed/u);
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
            h.clock.now += CONTINUATION_SETTLEMENT_WINDOW_MS;
            await coordinator.tick();
            assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.status, "ambiguous");
        }
    }
});

test("an uncorrelated new prompt after reload is never credited as delivery", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    await h.coordinator().tick();
    const attempt = h.goals.get(SCOPE_A).goal?.inFlightDispatch;
    assert.ok(attempt);
    tab.state = turnState({
        lastUserPromptId: "unattributed-prompt",
        observedAt: h.clock.now,
        journal: {
            instanceId: "00000000-0000-4000-8000-0000000000b2",
            generations: 0,
            generationStartedAt: null,
            generationEndedAt: null
        }
    });
    const restarted = h.coordinator();
    await restarted.tick();
    assert.equal(tab.sent.length, 1);
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.status, "claimed");
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 0);
    h.clock.now += CONTINUATION_SETTLEMENT_WINDOW_MS;
    await restarted.tick();
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.status, "ambiguous");
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 0);
    // A timeout alone cannot spend a turn or reopen the send fence.
    await restarted.tick();
    assert.equal(tab.sent.length, 1);
    assert.equal(h.acknowledge(SCOPE_B, attempt.dispatchId), false);
    // A late exact receipt can reconcile the original attempt without
    // resubmission, even when the page's journal has been lost.
    assert.equal(h.acknowledge(SCOPE_A, attempt.dispatchId), true);
    assert.equal(h.acknowledge(SCOPE_A, attempt.dispatchId), false);
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 1);
    await restarted.tick();
    assert.equal(tab.sent.length, 1);
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch, null);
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

    // The authenticated conversation retrieved its dispatch, then the page
    // reloaded before the coordinator observed the durable settlement.
    assert.equal(h.acknowledge(SCOPE_A), true);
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
        deliveryEvidence: "authenticated_lookup"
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
    const driver = fakeDriver(tabs);
    driver.rebindConversation = async (session, uuid) => {
        const entry = tabs.get("focused");
        if (!entry || entry.state.conversationId !== uuid) return null;
        tabs.set(session, entry);
        return { url: `https://chatgpt.com/c/${uuid}`, pageId: `PAGE-${session}`, contextId: "test-profile", state: entry.state };
    };
    const { enrollment, submitted } = await enrollChatgptConversation({ enrollments, driver, conversationId: BROWSER_A });
    assert.equal(submitted, true);
    assert.equal(enrollment.status, "challenging");
    assert.equal(enrollment.pageId, "PAGE-autodev-goal-" + enrollment.openCliSession.slice(-12));
    assert.equal(enrollment.browserConversationId, BROWSER_A);
    const challenge = /"enrollmentChallenge":"([A-Za-z0-9_-]{32})"/u.exec(tab.sent[0] ?? "")?.[1];
    assert.ok(challenge);
    assert.ok(tab.sent[0]?.includes(`"enrollmentChallenge":"${challenge}"`));
    assert.ok(tab.sent[0]?.includes(`Call ${MOUNTED_GET_GOAL_TOOL} with `), "the enrollment challenge asks for the mounted goal tool");

    for (const state of [turnState({ conversationId: null }), turnState({ generating: true }), turnState({ composerHasDraft: true })]) {
        tabs.clear();
        tabs.set("focused", { ...tab, state, sent: [] });
        await assert.rejects(enrollChatgptConversation({ enrollments, driver, conversationId: BROWSER_A }));
    }
});

test("durable pending continuation survives navigation away, page reload and restart while waiting for child settlement", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");

    // 1. Native turn finishes while a delegated task is running; obligation is persisted.
    h.setActivity({ busy: true, summary: "1 delegated XACPX task(s) are still active.", prerequisiteIds: ["task-9d0162c0-dd8"] });
    await h.coordinator().tick();
    const pending = h.goals.get(SCOPE_A).goal?.liveness;
    assert.ok(pending?.pendingTurnKey);
    assert.deepEqual(pending?.prerequisiteIds, ["task-9d0162c0-dd8"]);
    assert.equal(pending?.waitReason, "active_work_in_progress");
    assert.equal(tab.sent.length, 0);

    // 2. User navigates the tab to another conversation while the task finishes.
    h.clock.now += 40_000;
    tab.state = turnState({ conversationId: BROWSER_B, observedAt: h.clock.now });
    h.setActivity({
        busy: false,
        prerequisiteIds: [],
        lastSettlementAt: new Date(h.clock.now).toISOString(),
        lastSettlementSummary: "Delegated worker task task-9d0162c0-dd8 completed."
    });
    await h.coordinator().tick();
    assert.equal(tab.sent.length, 0);
    assert.equal(h.goals.get(SCOPE_A).goal?.liveness?.waitReason, "tab_navigated_away");
    assert.equal(h.goals.get(SCOPE_A).goal?.liveness?.overdue, true);

    // 3. User returns to the original conversation (reloaded: journal.generations === 0)
    // and coordinator restarts. Exactly one continuation dispatches from the durable obligation.
    h.clock.now += 10_000;
    tab.state = turnState({
        conversationId: BROWSER_A,
        observedAt: h.clock.now,
        journal: {
            instanceId: "00000000-0000-4000-8000-0000000000b2",
            installedAt: h.clock.now - 10_000,
            generations: 0,
            generationStartedAt: null,
            generationEndedAt: null,
            lastMutationAt: h.clock.now - 10_000
        }
    });
    const restarted = h.coordinator();
    await restarted.tick();
    assert.equal(tab.sent.length, 1);
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.mode, "automatic");

    // 4. Delivery is observed; pendingTurnKey is cleared and not dispatched again.
    h.completeTurn(tab, "prompt-2");
    await restarted.tick();
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 1);
    assert.equal(h.goals.get(SCOPE_A).goal?.liveness?.pendingTurnKey, null);
    assert.equal(tab.sent.length, 1);
});

test("transient bridge disconnect and stale tab handle recover automatically via conversation-bound challenge without resetting budgets", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    const enrollment = verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const coordinator = h.coordinator({ recoveryWindowMs: 120_000 });

    // Complete 1 turn so budget has 1 dispatched continuation before transport loss.
    await coordinator.tick();
    assert.equal(tab.sent.length, 1);
    h.completeTurn(tab, "prompt-2");
    await coordinator.tick();
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 1);

    // Bridge temporarily disconnects while Turn 2 is waiting on work.
    h.setActivity({ busy: true, summary: "Worker running" });
    await coordinator.tick();
    assert.ok(h.goals.get(SCOPE_A).goal?.liveness?.pendingTurnKey);

    tab.unavailable = { kind: "bridge_unavailable", reason: "Browser Bridge is disconnected; waiting for reconnection." };
    h.clock.now += 2000;
    await coordinator.tick();
    assert.equal(h.enrollments.list().find((candidate) => candidate.id === enrollment.id)?.status, "verified");
    assert.equal(h.enrollments.list().find((candidate) => candidate.id === enrollment.id)?.recovery?.state, "transient_loss");
    assert.equal(h.goals.get(SCOPE_A).goal?.status, "open");

    // Now the browser restarted with a new pageId for the SAME conversation (tab_missing -> rebind + challenge).
    h.setActivity({ busy: false });
    const reopenedTab: FakeTab = {
        state: turnState({
            conversationId: BROWSER_A,
            lastUserPromptId: "prompt-2",
            observedAt: h.clock.now + 10_000,
            journal: {
                instanceId: "00000000-0000-4000-8000-0000000000c3",
                installedAt: h.clock.now,
                generations: 0,
                generationStartedAt: null,
                generationEndedAt: null,
                lastMutationAt: h.clock.now
            }
        }),
        sent: [],
        sendResult: true,
        observeFails: false,
        closed: false
    };
    tab.unavailable = { kind: "tab_missing", reason: "The enrolled tab handle is missing from Browser Bridge enumeration." };
    tab.reboundTab = { pageId: "PAGE-REOPENED-A", tab: reopenedTab };
    h.clock.now += 10_000;
    await coordinator.tick();

    // A conversation-bound recovery challenge was submitted; wrong conversation is refused!
    const challenging = h.enrollments.list().find((candidate) => candidate.id === enrollment.id);
    assert.equal(challenging?.status, "challenging");
    assert.equal(challenging?.recovery?.state, "re_verifying");
    assert.equal(challenging?.openCliSession, enrollment.openCliSession, "recovery must retain its own borrowed lease");
    assert.equal(reopenedTab.sent.length, 1);
    const challenge = /"enrollmentChallenge":"([A-Za-z0-9_-]{32})"/u.exec(reopenedTab.sent[0] ?? "")?.[1];
    assert.ok(challenge);

    const pending = h.goals.get(SCOPE_A).goal?.liveness;
    assert.ok(pending?.pendingTurnKey);
    assert.equal(challenging.recoveryTurn?.pendingTurnKey, pending.pendingTurnKey);
    // The exact one-use challenge is presented while its own new prompt
    // is active. Confirmation alone cannot establish a completed turn.
    h.clock.now += 1000;
    reopenedTab.state = {
        ...reopenedTab.state,
        userUnitCount: reopenedTab.state.userUnitCount + 1,
        lastUserPromptId: "recovery-challenge-prompt",
        lastAssistantFinal: false,
        generating: true,
        observedAt: h.clock.now,
        journal: {
            ...reopenedTab.state.journal,
            generating: true,
            generations: 1,
            generationStartedAt: h.clock.now
        }
    };
    const confirmed = h.enrollments.confirm(challenge, {
        conversationKey: SCOPE_A.conversationKey,
        role: SCOPE_A.role,
        conversationIdentity: `raw-${SCOPE_A.session}`,
        recoveryObservation: reopenedTab.state,
        now: h.clock.now
    });
    assert.equal(confirmed?.status, "verified");
    assert.equal(confirmed?.recovery, null);
    assert.equal(confirmed?.recoveryTurn?.confirmedPromptId, "recovery-challenge-prompt");
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 1);

    const restarted = h.coordinator();
    await restarted.tick();
    assert.equal(reopenedTab.sent.length, 1);
    assert.equal(h.goals.get(SCOPE_A).goal?.liveness?.pendingTurnKey, pending.pendingTurnKey);

    // Finish the authenticated challenge's native turn. Neither the
    // challenge nor the recovery wait spends a continuation iteration.
    h.clock.now += 20_000;
    reopenedTab.state = {
        ...reopenedTab.state,
        generating: false,
        lastRole: "assistant",
        lastAssistantFinal: true,
        observedAt: h.clock.now,
        journal: {
            ...reopenedTab.state.journal,
            generating: false,
            generationEndedAt: h.clock.now - 10_000,
            lastMutationAt: h.clock.now - 10_000
        }
    };
    await restarted.tick();
    assert.equal(reopenedTab.sent.length, 2);
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.mode, "automatic");
    assert.equal(h.goals.get(SCOPE_A).goal?.liveness?.pendingSince, pending.pendingSince);
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 1);
    await restarted.tick();
    assert.equal(reopenedTab.sent.length, 2);
});

test("a refused recovery challenge restores the original verified page rather than trusting the replacement", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tab-recovery-refused-"));
    const store = createBrowserEnrollmentStore(root.path);
    const original = verify(store, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const issued = store.beginRecoveryChallenge(original.id, {
        openCliSession: "autodev-goal-00000000000b",
        contextId: null,
        pageId: "UNVERIFIED-PAGE",
        reason: "Rebind"
    });
    assert.ok(issued);
    assert.equal(store.verifiedFor(SCOPE_A.conversationKey, SCOPE_A.role), null);
    // The exact previous binding is persisted, including across restart.
    const restarted = createBrowserEnrollmentStore(root.path);
    const restored = restarted.withdrawChallenge(original.id);
    assert.equal(restored?.status, "verified");
    assert.equal(restored?.pageId, original.pageId);
    assert.equal(restored?.openCliSession, original.openCliSession);
    assert.equal(
        restarted.confirm(issued.challenge, {
            conversationKey: SCOPE_A.conversationKey,
            role: SCOPE_A.role,
            conversationIdentity: "raw-session-alpha"
        }),
        null
    );
});

test("an authenticated recovery challenge cannot link an unrelated or unobserved prompt", () => {
    for (const observation of [
        undefined,
        turnState({ lastUserPromptId: "baseline", observedAt: T0 + 1000 }),
        turnState({ lastUserPromptId: "new-prompt", userUnitCount: 4, observedAt: T0 + 1000 }),
        turnState({
            lastUserPromptId: "new-prompt",
            userUnitCount: 3,
            observedAt: T0 + 1000,
            journal: { generationStartedAt: T0, humanSubmitAt: T0 }
        }),
        turnState({ lastUserPromptId: "new-prompt", userUnitCount: 3, observedAt: T0 + 1000, journal: { generationStartedAt: null } })
    ]) {
        using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tab-recovery-proof-"));
        const store = createBrowserEnrollmentStore(root.path);
        const original = verify(store, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
        const issued = store.beginRecoveryChallenge(
            original.id,
            {
                openCliSession: "autodev-goal-00000000000b",
                contextId: null,
                pageId: "REPLACEMENT-PAGE",
                reason: "Rebind",
                recoveryTurn: {
                    goalId: "00000000-0000-4000-8000-000000000001",
                    pendingTurnKey: JOURNAL + ":1:baseline",
                    baselinePromptId: "baseline",
                    baselineJournal: JOURNAL,
                    baselineUserUnitCount: 2
                }
            },
            T0
        );
        assert.ok(issued);
        const verified = store.confirm(issued.challenge, {
            conversationKey: SCOPE_A.conversationKey,
            role: SCOPE_A.role,
            conversationIdentity: "raw-session-alpha",
            ...(observation && { recoveryObservation: observation }),
            now: T0 + 1000
        });
        assert.equal(verified?.status, "verified");
        assert.equal(verified?.recoveryTurn?.confirmedPromptId, null);
    }
});

for (const outcome of ["acknowledged", "not_sent", "unknown", "replaced_goal", "cleared_goal"] as const) {
    test(`a delayed recovery challenge result preserves authoritative enrollment and goal state (${outcome})`, { timeout: 5000 }, async () => {
        const h = harness();
        using _root = h.root;
        setGoal(h.goals, SCOPE_A);
        const originalTab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
        const original = verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
        h.setActivity({ busy: true });
        await h.coordinator().tick();
        const goal = h.goals.get(SCOPE_A).goal!;
        const pending = goal.liveness?.pendingTurnKey;
        assert.ok(pending);

        originalTab.unavailable = { kind: "tab_missing", reason: "Lost tab binding" };
        const reopened = h.addTab("recovery-delayed-result", BROWSER_A);
        originalTab.reboundTab = { tab: reopened, pageId: "RECOVERY-DELAYED" };

        const driver = fakeDriver(h.tabs);
        const entered = Promise.withResolvers<string>();
        const release = Promise.withResolvers<boolean>();
        let sends = 0;
        let unbinds = 0;
        const coordinator = h.coordinator({
            driver: {
                ...driver,
                async send(_target, text, _expectedConversationId, isSubmissionCurrent) {
                    assert.equal(isSubmissionCurrent?.(), true);
                    sends += 1;
                    entered.resolve(text);
                    return release.promise;
                },
                async unbind() {
                    unbinds += 1;
                }
            }
        });
        const tick = coordinator.tick();
        try {
            const text = await entered.promise;
            const challenge = /"enrollmentChallenge":"([^"]+)"/u.exec(text)?.[1];
            assert.ok(challenge);
            const linked = h.enrollments.list().find((entry) => entry.id === original.id);
            assert.ok(linked?.recoveryTurn);

            if (outcome === "replaced_goal" || outcome === "cleared_goal") {
                h.goals.clear(SCOPE_A, {
                    expectedRevision: h.goals.get(SCOPE_A).revision,
                    idempotencyKey: "clear-during-recovery-result"
                });
                if (outcome === "replaced_goal")
                    h.goals.set(
                        SCOPE_A,
                        chatgptGoalSetInputSchema.parse({
                            expectedRevision: h.goals.get(SCOPE_A).revision,
                            idempotencyKey: "replace-during-recovery-result",
                            title: "Replacement goal",
                            acceptanceCriteria: ["Done"],
                            remainingWork: ["New work"]
                        })
                    );
                const replacement = h.goals.get(SCOPE_A);
                assert.notEqual(replacement.goal?.id, goal.id);
                release.resolve(true);
                await tick;
                assert.deepEqual(h.goals.get(SCOPE_A), replacement);
                assert.equal(sends, 1);
                assert.equal(unbinds, 0);
                return;
            }

            if (outcome === "unknown") {
                release.reject(new Error("Bridge acknowledgement lost"));
                await tick;
                const retained = h.enrollments.list().find((entry) => entry.id === original.id);
                assert.equal(retained?.status, "challenging");
                assert.equal(retained?.recovery?.state, "re_verifying");
                assert.equal(h.goals.get(SCOPE_A).goal?.liveness?.waitReason, "re_verifying_enrollment");
                await coordinator.tick();
                assert.equal(sends, 1);
                assert.equal(unbinds, 0);
                return;
            }

            // A real authenticated receipt arrives before the bridge call
            // returns. Even a contradictory late transport result must not
            // withdraw or release this already verified binding.
            const link = linked.recoveryTurn;
            reopened.state = {
                ...reopened.state,
                lastUserPromptId: "confirmed-before-bridge-result",
                userUnitCount: link.baselineUserUnitCount + 1,
                generating: true,
                lastAssistantFinal: false,
                observedAt: h.clock.now,
                journal: { ...reopened.state.journal, generationStartedAt: Date.parse(link.issuedAt), generating: true }
            };
            const confirmed = h.enrollments.confirm(challenge, {
                conversationKey: SCOPE_A.conversationKey,
                role: SCOPE_A.role,
                conversationIdentity: `raw-${SCOPE_A.session}`,
                recoveryGoalId: goal.id,
                recoveryObservation: reopened.state,
                now: h.clock.now
            });
            assert.equal(confirmed?.status, "verified");
            assert.equal(confirmed?.recoveryTurn?.confirmedPromptId, reopened.state.lastUserPromptId);
            const before = h.goals.get(SCOPE_A);
            release.resolve(outcome === "acknowledged");
            await tick;
            assert.deepEqual(
                h.enrollments.list().find((entry) => entry.id === original.id),
                confirmed
            );
            assert.deepEqual(h.goals.get(SCOPE_A), before);
            assert.equal(sends, 1);
            assert.equal(unbinds, 0);
            await coordinator.tick();
            assert.equal(sends, 1);
            assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 0);
        } finally {
            release.resolve(false);
            await tick;
        }
    });
}

test("a late tab-closure result cannot revoke an already activated /goal enrollment", { timeout: 5000 }, async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const session = "autodev-goal-00000000000a";
    h.addTab(session, BROWSER_A);
    const goal = h.goals.get(SCOPE_A).goal!;
    const candidate = h.enrollments.beginForGoal({
        browserConversationId: BROWSER_A,
        openCliSession: session,
        contextId: "test-profile",
        pageId: `PAGE-${session}`,
        activation: {
            conversationKey: SCOPE_A.conversationKey,
            role: SCOPE_A.role,
            conversationIdentity: `raw-${SCOPE_A.session}`,
            input: { expectedRevision: 0, idempotencyKey: "initial-browser-goal", title: goal.title },
            registeredGoalId: goal.id,
            registeredWorkspace: SCOPE_A.workspace
        },
        now: h.clock.now
    });
    const entered = Promise.withResolvers<string>();
    const release = Promise.withResolvers<typeof TAB_GONE>();
    const coordinator = h.coordinator({
        driver: {
            ...fakeDriver(h.tabs),
            async send(_target, text) {
                entered.resolve(text);
                return release.promise;
            }
        }
    });
    const tick = coordinator.tick();
    try {
        const challenge = /"enrollmentChallenge":"([^"]+)"/u.exec(await entered.promise)?.[1];
        assert.ok(challenge);
        const confirmed = h.enrollments.confirm(challenge, {
            conversationKey: SCOPE_A.conversationKey,
            role: SCOPE_A.role,
            conversationIdentity: `raw-${SCOPE_A.session}`,
            now: h.clock.now
        });
        assert.equal(confirmed?.status, "verified");
        const activated = h.enrollments.settleActivation(candidate.enrollment.id, {
            state: "activated",
            reason: "The registered goal is already associated.",
            now: h.clock.now
        });
        assert.equal(activated?.activation?.state, "activated");
        release.resolve(TAB_GONE);
        await tick;
        assert.deepEqual(h.enrollments.verifiedFor(SCOPE_A.conversationKey, SCOPE_A.role), activated);
        assert.equal(h.goals.get(SCOPE_A).goal?.id, goal.id);
    } finally {
        release.resolve(TAB_GONE);
        await tick;
    }
});

for (const kind of ["binding_unavailable", "replaced_goal", "cleared_goal", "identity_only"] as const) {
    test(`an outstanding recovery challenge is scoped to its original goal (${kind})`, async () => {
        const h = harness();
        using _root = h.root;
        setGoal(h.goals, SCOPE_A);
        const originalTab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
        const original = verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
        const goal = h.goals.get(SCOPE_A).goal!;
        if (kind !== "identity_only") {
            h.setActivity({ busy: true });
            await h.coordinator().tick();
            assert.ok(h.goals.get(SCOPE_A).goal?.liveness?.pendingTurnKey);
        }

        originalTab.unavailable = { kind: "tab_missing", reason: "Lost tab binding" };
        const reopened = h.addTab("recovery-goal-scope", BROWSER_A);
        originalTab.reboundTab = { tab: reopened, pageId: "RECOVERY-GOAL-SCOPE" };
        await h.coordinator().tick();
        assert.equal(reopened.sent.length, 1);
        const challenge = /"enrollmentChallenge":"([^"]+)"/u.exec(reopened.sent[0]!)?.[1];
        assert.ok(challenge);
        const pending = h.enrollments.list().find((entry) => entry.id === original.id);
        assert.ok(pending?.challengeExpiresAt);
        assert.equal(pending?.status, "challenging");
        if (kind === "identity_only") assert.equal(pending.recoveryTurn, null);
        else assert.equal(pending.recoveryTurn?.goalId, goal.id);

        if (kind === "binding_unavailable") {
            h.bindings.delete(SCOPE_A.conversationKey);
        } else {
            h.goals.clear(SCOPE_A, {
                expectedRevision: h.goals.get(SCOPE_A).revision,
                idempotencyKey: "clear-outstanding-recovery"
            });
            if (kind !== "cleared_goal") {
                h.goals.set(
                    SCOPE_A,
                    chatgptGoalSetInputSchema.parse({
                        expectedRevision: h.goals.get(SCOPE_A).revision,
                        idempotencyKey: "replace-outstanding-recovery",
                        title: "Replacement goal",
                        acceptanceCriteria: ["Done"],
                        remainingWork: ["New work"]
                    })
                );
            }
        }

        const before = h.goals.get(SCOPE_A);
        h.clock.now = Date.parse(pending.challengeExpiresAt) + 1000;
        const restarted = h.coordinator();
        await restarted.tick();
        assert.deepEqual(h.goals.get(SCOPE_A), before, "a stale challenge must not write another goal's liveness");
        assert.equal(reopened.sent.length, 1);
        const retained = h.enrollments.list().find((entry) => entry.id === original.id);
        if (kind === "cleared_goal") {
            assert.equal(retained?.status, "revoked", "a currently bound, definitively cleared goal remains revocable");
            return;
        }
        assert.equal(retained?.status, "challenging");
        assert.equal(retained?.challengeDigest, pending.challengeDigest);
        assert.equal(retained?.challengeExpiresAt, pending.challengeExpiresAt);

        if (kind === "binding_unavailable") {
            h.bindings.add(SCOPE_A.conversationKey);
            await restarted.tick();
            assert.equal(h.goals.get(SCOPE_A).goal?.liveness?.waitReason, "recovery_challenge_overdue");
            const link = pending.recoveryTurn!;
            reopened.state = {
                ...reopened.state,
                lastUserPromptId: "late-recovery-original-goal",
                userUnitCount: link.baselineUserUnitCount + 1,
                generating: true,
                lastAssistantFinal: false,
                observedAt: h.clock.now,
                journal: { ...reopened.state.journal, generationStartedAt: Date.parse(link.issuedAt), generating: true }
            };
            const confirmed = h.enrollments.confirm(challenge, {
                conversationKey: SCOPE_A.conversationKey,
                role: SCOPE_A.role,
                conversationIdentity: `raw-${SCOPE_A.session}`,
                recoveryGoalId: goal.id,
                recoveryObservation: reopened.state,
                now: h.clock.now
            });
            assert.equal(confirmed?.status, "verified");
            assert.equal(confirmed?.recoveryTurn?.confirmedPromptId, reopened.state.lastUserPromptId);
            await restarted.tick();
            assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 0);
        } else {
            await restarted.tick();
            assert.deepEqual(h.goals.get(SCOPE_A), before);
        }
        assert.equal(reopened.sent.length, 1);
    });
}

for (const goalCleared of [false, true]) {
    test(
        `a held earlier enrollment cannot make a later recovery tick overwrite verified proof (goal cleared: ${goalCleared})`,
        { timeout: 5000 },
        async () => {
            const h = harness();
            using _root = h.root;
            setGoal(h.goals, SCOPE_A);
            setGoal(h.goals, SCOPE_B);
            const sessionA = "autodev-goal-00000000000a";
            const sessionB = "autodev-goal-00000000000b";
            h.addTab(sessionA, BROWSER_A);
            const originalTab = h.addTab(sessionB, BROWSER_B);
            verify(h.enrollments, BROWSER_A, SCOPE_A, sessionA);
            const original = verify(h.enrollments, BROWSER_B, SCOPE_B, sessionB);
            const goal = h.goals.get(SCOPE_B).goal!;
            h.setActivity({ busy: true });
            await h.coordinator().tick();
            assert.ok(h.goals.get(SCOPE_B).goal?.liveness?.pendingTurnKey);

            originalTab.unavailable = { kind: "tab_missing", reason: "Lost tab binding" };
            const reopened = h.addTab("later-recovery-tick", BROWSER_B);
            originalTab.reboundTab = { tab: reopened, pageId: "LATER-RECOVERY-TICK" };
            await h.coordinator().tick();
            const challenge = /"enrollmentChallenge":"([^"]+)"/u.exec(reopened.sent[0]!)?.[1];
            const pending = h.enrollments.list().find((entry) => entry.id === original.id);
            assert.ok(challenge && pending?.recoveryTurn && pending.challengeExpiresAt);

            const driver = fakeDriver(h.tabs);
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const coordinator = h.coordinator({
                driver: {
                    ...driver,
                    async observe(target) {
                        if (target.openCliSession === sessionA) {
                            entered.resolve();
                            await release.promise;
                        }
                        return driver.observe(target);
                    }
                }
            });
            const tick = coordinator.tick();
            try {
                await entered.promise;
                // B was challenging when the tick took its list, but the exact
                // authenticated receipt verifies it before B's turn in that list.
                const link = pending.recoveryTurn;
                reopened.state = {
                    ...reopened.state,
                    lastUserPromptId: "proof-during-earlier-enrollment",
                    userUnitCount: link.baselineUserUnitCount + 1,
                    generating: true,
                    lastAssistantFinal: false,
                    observedAt: h.clock.now,
                    journal: { ...reopened.state.journal, generationStartedAt: Date.parse(link.issuedAt), generating: true }
                };
                const confirmed = h.enrollments.confirm(challenge, {
                    conversationKey: SCOPE_B.conversationKey,
                    role: SCOPE_B.role,
                    conversationIdentity: `raw-${SCOPE_B.session}`,
                    recoveryGoalId: goal.id,
                    recoveryObservation: reopened.state,
                    now: h.clock.now
                });
                assert.equal(confirmed?.status, "verified");
                assert.equal(confirmed?.recoveryTurn?.confirmedPromptId, reopened.state.lastUserPromptId);
                if (goalCleared) {
                    h.goals.clear(SCOPE_B, {
                        expectedRevision: h.goals.get(SCOPE_B).revision,
                        idempotencyKey: "clear-confirmed-recovery-while-held"
                    });
                }
                const before = h.goals.get(SCOPE_B);
                h.clock.now = Date.parse(pending.challengeExpiresAt) + 1000;
                release.resolve();
                await tick;
                assert.deepEqual(h.goals.get(SCOPE_B), before);
                assert.deepEqual(h.enrollments.verifiedFor(SCOPE_B.conversationKey, SCOPE_B.role), confirmed);
                assert.equal(reopened.sent.length, 1);
            } finally {
                release.resolve();
                await tick;
            }
        }
    );
}

for (const hasProof of [true, false]) {
    test(`a held earlier enrollment only expires a later initial goal without confirmed proof (proof: ${hasProof})`, { timeout: 5000 }, async () => {
        const h = harness();
        using _root = h.root;
        setGoal(h.goals, SCOPE_A);
        setGoal(h.goals, SCOPE_B);
        const sessionA = "autodev-goal-00000000000a";
        const sessionB = "autodev-goal-00000000000b";
        h.addTab(sessionA, BROWSER_A);
        const tabB = h.addTab(sessionB, BROWSER_B);
        verify(h.enrollments, BROWSER_A, SCOPE_A, sessionA);
        const goal = h.goals.get(SCOPE_B).goal!;
        const candidate = h.enrollments.beginForGoal({
            browserConversationId: BROWSER_B,
            openCliSession: sessionB,
            contextId: "test-profile",
            pageId: `PAGE-${sessionB}`,
            activation: {
                conversationKey: SCOPE_B.conversationKey,
                role: SCOPE_B.role,
                conversationIdentity: `raw-${SCOPE_B.session}`,
                input: { expectedRevision: 0, idempotencyKey: "initial-browser-goal-later-tick", title: goal.title },
                registeredGoalId: goal.id,
                registeredWorkspace: SCOPE_B.workspace
            },
            now: h.clock.now
        });
        h.setActivity({ busy: true });
        await h.coordinator().tick();
        assert.equal(tabB.sent.length, 1);
        const challenge = /"enrollmentChallenge":"([^"]+)"/u.exec(tabB.sent[0]!)?.[1];
        const pending = h.enrollments.list().find((entry) => entry.id === candidate.enrollment.id);
        assert.ok(challenge && pending?.challengeExpiresAt);
        assert.equal(pending.activation?.state, "challenge_submitted");

        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const driver = fakeDriver(h.tabs);
        const coordinator = h.coordinator({
            driver: {
                ...driver,
                async observe(target) {
                    if (target.openCliSession === sessionA) {
                        entered.resolve();
                        await release.promise;
                    }
                    return driver.observe(target);
                }
            }
        });
        const tick = coordinator.tick();
        try {
            await entered.promise;
            if (!hasProof) {
                const before = h.goals.get(SCOPE_B);
                h.clock.now = Date.parse(pending.challengeExpiresAt) + 1000;
                release.resolve();
                await tick;
                assert.equal(h.enrollments.list().find((entry) => entry.id === candidate.enrollment.id)?.status, "revoked");
                assert.deepEqual(h.goals.get(SCOPE_B), before);
                assert.equal(tabB.sent.length, 1);
                return;
            }
            const verified = h.enrollments.confirm(challenge, {
                conversationKey: SCOPE_B.conversationKey,
                role: SCOPE_B.role,
                conversationIdentity: `raw-${SCOPE_B.session}`,
                now: h.clock.now
            });
            assert.equal(verified?.status, "verified");
            const activated = h.enrollments.settleActivation(candidate.enrollment.id, {
                state: "activated",
                reason: "The registered goal is already associated.",
                now: h.clock.now
            });
            assert.equal(activated?.activation?.state, "activated");
            const before = h.goals.get(SCOPE_B);
            h.clock.now = Date.parse(pending.challengeExpiresAt) + 1000;
            release.resolve();
            await tick;
            assert.deepEqual(h.enrollments.verifiedFor(SCOPE_B.conversationKey, SCOPE_B.role), activated);
            assert.deepEqual(h.goals.get(SCOPE_B), before);
            assert.equal(tabB.sent.length, 1);
        } finally {
            release.resolve();
            await tick;
        }
    });
}

test("expired recovery challenge retains its fence and accepts only exact late proof for the original goal", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    const original = verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const goal = h.goals.get(SCOPE_A).goal!;
    h.setActivity({ busy: true });
    await h.coordinator().tick();
    const pending = h.goals.get(SCOPE_A).goal?.liveness?.pendingTurnKey;
    assert.ok(pending);
    tab.unavailable = { kind: "tab_missing", reason: "Lost tab binding" };
    const reopened = h.addTab("recovery-expiry", BROWSER_A);
    reopened.state = { ...reopened.state, observedAt: h.clock.now };
    tab.reboundTab = { tab: reopened, pageId: "RECOVERY-EXPIRY" };
    await h.coordinator().tick();
    assert.equal(reopened.sent.length, 1);
    const challenge = /"enrollmentChallenge":"([^"]+)"/u.exec(reopened.sent[0]!)?.[1];
    assert.ok(challenge);
    const linked = h.enrollments.list().find((entry) => entry.id === original.id);
    assert.ok(linked?.recoveryTurn && linked.challengeExpiresAt);
    h.clock.now = Date.parse(linked.challengeExpiresAt) + 1000;
    const restarted = h.coordinator();
    await restarted.tick();
    assert.equal(h.goals.get(SCOPE_A).goal?.status, "open");
    assert.equal(h.goals.get(SCOPE_A).goal?.liveness?.waitReason, "recovery_challenge_overdue");
    assert.equal(reopened.sent.length, 1);
    const confirmation = {
        conversationKey: SCOPE_A.conversationKey,
        role: SCOPE_A.role,
        conversationIdentity: `raw-${SCOPE_A.session}`,
        recoveryGoalId: goal.id,
        now: h.clock.now
    };
    assert.equal(h.enrollments.confirm(challenge, confirmation), null);
    const link = linked.recoveryTurn;
    reopened.state = {
        ...reopened.state,
        lastUserPromptId: "late-recovery-prompt",
        userUnitCount: link.baselineUserUnitCount + 1,
        generating: true,
        lastAssistantFinal: false,
        observedAt: h.clock.now,
        journal: { ...reopened.state.journal, generationStartedAt: Date.parse(link.issuedAt), generating: true }
    };
    assert.equal(
        h.enrollments.confirm(challenge, {
            ...confirmation,
            recoveryGoalId: "00000000-0000-4000-8000-000000000001",
            recoveryObservation: reopened.state
        }),
        null
    );
    const accepted = h.enrollments.confirm(challenge, { ...confirmation, recoveryObservation: reopened.state });
    assert.equal(accepted?.status, "verified");
    assert.equal(accepted?.recoveryTurn?.confirmedPromptId, "late-recovery-prompt");
    await restarted.tick();
    assert.equal(reopened.sent.length, 1);
    assert.equal(h.goals.get(SCOPE_A).goal?.observedUsage.continuationsDispatched, 0);
});

test("legacy unverified-profile recovery suspends once without counting impossible reconnect attempts", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const enrollment = verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const oldSince = new Date(h.clock.now - 14 * 86_400_000).toISOString();
    h.enrollments.update(enrollment.id, (entry) => ({
        ...entry,
        contextId: null,
        recovery: {
            state: "transient_loss",
            reason: "Legacy enrollment has no verified profile.",
            since: oldSince,
            attempts: 33_562,
            nextAttemptAt: new Date(h.clock.now - 1000).toISOString(),
            lastError: "Legacy enrollment has no verified profile."
        }
    }));
    // The real driver refuses this target locally, without consulting or
    // touching any Chrome profile. Exercise its actual coordinator path.
    const coordinator = h.coordinator({ driver: createOpenCliChatgptTabDriver() });
    await coordinator.tick();
    const first = h.enrollments.list().find((entry) => entry.id === enrollment.id);
    assert.equal(first?.status, "verified", "preserve the original identity for explicit re-enrollment");
    assert.equal(first?.recovery?.state, "suspended");
    assert.equal(first?.recovery?.attempts, 33_562);
    assert.equal(first?.recovery?.nextAttemptAt, null);
    const goal = h.goals.get(SCOPE_A);
    assert.equal(goal.goal?.status, "open");
    assert.equal(goal.goal?.liveness?.waitReason, "transport_suspended");
    assert.equal(goal.goal?.liveness?.nextRecoveryAction, "re_enroll_saved_conversation");
    assert.equal(goal.goal?.inFlightDispatch, null);

    h.clock.now += 60_000;
    await coordinator.tick();
    assert.deepEqual(
        h.enrollments.list().find((entry) => entry.id === enrollment.id),
        first
    );
    assert.equal(h.goals.get(SCOPE_A).revision, goal.revision, "no redundant liveness writes while awaiting explicit re-enrollment");
});

test("an unverified legacy profile cannot replace an ambiguous delivery fence", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    const tab = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    const enrollment = verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    await h.coordinator().tick();
    assert.equal(tab.sent.length, 1);
    const dispatch = h.goals.get(SCOPE_A).goal?.inFlightDispatch;
    assert.ok(dispatch);
    h.enrollments.update(enrollment.id, (entry) => ({ ...entry, contextId: null }));
    h.clock.now += CONTINUATION_SETTLEMENT_WINDOW_MS;
    const coordinator = h.coordinator({ driver: createOpenCliChatgptTabDriver() });
    await coordinator.tick();
    const fenced = h.goals.get(SCOPE_A).goal;
    assert.equal(fenced?.inFlightDispatch?.dispatchId, dispatch.dispatchId);
    assert.equal(fenced?.inFlightDispatch?.status, "ambiguous");
    await coordinator.tick();
    assert.equal(h.goals.get(SCOPE_A).goal?.inFlightDispatch?.status, "ambiguous");
    assert.equal(h.enrollments.list().find((entry) => entry.id === enrollment.id)?.recovery, null);
    assert.equal(tab.sent.length, 1);
});

test("absence beyond the recovery window flags suspension without revoking, and human pause stops recovery immediately", async () => {
    const h = harness();
    using _root = h.root;
    setGoal(h.goals, SCOPE_A);
    setGoal(h.goals, SCOPE_B);
    const tabA = h.addTab("autodev-goal-00000000000a", BROWSER_A);
    const tabB = h.addTab("autodev-goal-00000000000b", BROWSER_B);
    const enrA = verify(h.enrollments, BROWSER_A, SCOPE_A, "autodev-goal-00000000000a");
    const enrB = verify(h.enrollments, BROWSER_B, SCOPE_B, "autodev-goal-00000000000b");
    const coordinator = h.coordinator({ recoveryWindowMs: 10_000 });

    tabA.unavailable = { kind: "tab_missing", reason: "Missing handle" };
    tabB.unavailable = { kind: "bridge_unavailable", reason: "Bridge disconnected" };
    await coordinator.tick();
    assert.equal(h.enrollments.list().find((candidate) => candidate.id === enrA.id)?.recovery?.state, "reconnecting");
    assert.equal(h.enrollments.list().find((candidate) => candidate.id === enrB.id)?.recovery?.state, "transient_loss");

    // Human pauses goal B during recovery: recovery stops and pause is never overridden.
    h.goals.applyOperatorAction({
        action: "pause",
        recordKey: h.goals
            .listOperatorGoals([
                { ...SCOPE_A, workspaceLabel: "Workspace A" },
                { ...SCOPE_B, workspaceLabel: "Workspace B" }
            ])
            .find((entry) => entry.conversationKey === SCOPE_B.conversationKey)!.recordKey,
        expectedRevision: h.goals.get(SCOPE_B).revision,
        reason: "Human paused during recovery"
    });
    h.clock.now += 15_000;
    await coordinator.tick();

    // Absence beyond the window never revokes or blocks: the verified
    // enrollment and open goal persist and recovery keeps retrying.
    assert.equal(h.goals.get(SCOPE_A).goal?.status, "open");
    assert.equal(h.goals.get(SCOPE_A).goal?.liveness?.waitReason, "transport_suspended");
    assert.equal(h.enrollments.list().find((candidate) => candidate.id === enrA.id)?.status, "verified");
    assert.ok(h.enrollments.list().find((candidate) => candidate.id === enrA.id)?.recovery);
    assert.equal(h.goals.get(SCOPE_B).goal?.status, "paused");
    assert.equal(h.goals.get(SCOPE_B).goal?.stopReason?.code, "operator_paused");
    assert.equal(h.enrollments.list().find((candidate) => candidate.id === enrB.id)?.recovery?.attempts, 1);
    assert.deepEqual(tabB.sent, []);

    // The original tab returning after the window recovers automatically.
    tabA.unavailable = null;
    h.clock.now += 60_000;
    await coordinator.tick();
    assert.equal(h.enrollments.list().find((candidate) => candidate.id === enrA.id)?.recovery, null);
    assert.equal(h.goals.get(SCOPE_A).goal?.status, "open");
    assert.notEqual(h.goals.get(SCOPE_A).goal?.liveness?.waitReason, "transport_suspended");
});
