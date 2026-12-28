import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { isRecord } from "@simulatorlife/autodev-core";

import { createBrowserContinuationCoordinator, requestGoalTabEnrollment } from "../src/mcp/chatgpt-browser-continuation.ts";
import {
    browserEnrollmentProofDigest,
    type BrowserEnrollmentStore,
    createBrowserEnrollmentStore,
    toBrowserTabEnrollmentView
} from "../src/mcp/chatgpt-browser-enrollments.ts";
import {
    type ChatgptBrowserTabDriver,
    chatgptEnrollmentWait,
    type ChatgptTabGoneResult,
    type ChatgptTurnState
} from "../src/mcp/chatgpt-browser-turns.ts";
import { GOAL_ENROLLMENT_PROOF_TOOL, GOAL_UI_URI } from "../src/mcp/chatgpt-goal-ui.ts";
import { chatgptGoalSetInputSchema } from "../src/mcp/chatgpt-goals.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { createWorkspaceControlOperations, type WorkspaceControl } from "../src/mcp/workspace-control.ts";
import { createWorkspaceGoalOperations, settleEnrolledGoalRegistration } from "../src/operations/workspace-goals.ts";
import { MOUNTED_GET_GOAL_TOOL } from "../src/shared/tool-names.ts";

const A = "1234567890abcdef12345678";
const B = "abcdef1234567890abcdef12";
const ROLE = "orchestrator";
const BROWSER_A = "6b119978-6f5c-83e8-950b-a11aa23bc2a2";
const BROWSER_B = "6b117da3-0000-83e8-950b-a11aa23bc2a2";
const T0 = Date.parse("2026-12-07T12:00:00.000Z");

/**
The result the browser bridge reports for a page that is gone.
*/
const TAB_GONE: ChatgptTabGoneResult = { kind: "tab_gone" };

function turnState(
    overrides: Partial<Omit<ChatgptTurnState, "journal">> & { readonly journal?: Partial<ChatgptTurnState["journal"]> } = {}
): ChatgptTurnState {
    const { journal, ...rest } = overrides;
    const observedAt = rest.observedAt ?? T0;
    return {
        host: "chatgpt.com",
        conversationId: BROWSER_A,
        unitCount: 2,
        userUnitCount: 1,
        assistantUnitCount: 1,
        lastRole: "assistant",
        lastAssistantFinal: true,
        lastUserPromptId: "prompt-goal",
        composerReady: true,
        composerHasDraft: false,
        generating: false,
        observedAt,
        ...rest,
        journal: {
            instanceId: "00000000-0000-4000-8000-0000000000b1",
            installedAt: observedAt - 60_000,
            generating: false,
            generationStartedAt: null,
            generationEndedAt: null,
            generations: 0,
            lastMutationAt: observedAt - 30_000,
            stopActivatedAt: null,
            humanSubmitAt: null,
            humanInputAt: null,
            automatedInput: false,
            ...journal
        }
    };
}

/**
The tab running the `/goal` turn: ChatGPT is waiting on the tool call.
*/
const midTurn = (conversationId: string | null, observedAt = T0) =>
    turnState({ conversationId, lastRole: "user", lastAssistantFinal: false, observedAt, journal: { lastMutationAt: observedAt } });

interface FakeTab {
    state: ChatgptTurnState;
    readonly sent: string[];
    sendResult: boolean | "throw";
    closed: boolean;
}

/**
A browser with named tabs; `focused` is what the bridge's focused-tab bind
binds, exactly like the Browser Bridge extension.
*/
function fakeBrowser() {
    const tabs = new Map<string, FakeTab>();
    const sessions = new Map<string, string>();
    const browser = { tabs, sessions, focused: "", binds: 0, unbinds: 0 };
    const tabFor = (session: string) => {
        const name = sessions.get(session);
        const tab = name === undefined ? undefined : tabs.get(name);
        if (!tab) throw new Error("No such bound tab");
        return tab;
    };
    const proofs = new Map<string, string>();
    const proofTarget = { contextId: "fixture-profile", extensionId: "a".repeat(32) };
    const driver: ChatgptBrowserTabDriver & {
        receiveProof(token: string, conversationId: string): void;
    } = {
        receiveProof(token, conversationId) {
            proofs.set(browserEnrollmentProofDigest(token), conversationId);
        },
        async enrollmentProofTarget() {
            return proofTarget;
        },
        async bindEnrollmentProof(openCliSession, digest, target) {
            if (target.contextId !== proofTarget.contextId || target.extensionId !== proofTarget.extensionId) return null;
            // Represents a browser-attested proof receipt, not a focus heuristic.
            const id = proofs.get(digest);
            const candidates = [...tabs].filter(([, tab]) => !tab.closed && tab.state.conversationId === id);
            if (!id || candidates.length !== 1) return null;
            const [name] = candidates[0]!;
            sessions.set(openCliSession, name);
            browser.binds += 1;
            return { browserConversationId: id, openCliSession, contextId: proofTarget.contextId, pageId: `PAGE-${name}` };
        },
        async observe(target) {
            const tab = tabFor(target.openCliSession);
            return tab.closed ? TAB_GONE : tab.state;
        },
        async send(target, text) {
            const tab = tabFor(target.openCliSession);
            if (tab.closed) return TAB_GONE;
            if (tab.sendResult === "throw") throw new Error("bridge reset");
            if (!tab.sendResult) return false;
            tab.sent.push(text);
            return true;
        },

        async unbind({ openCliSession }) {
            browser.unbinds += 1;
            sessions.delete(openCliSession);
        }
    };
    const addTab = (name: string, state: ChatgptTurnState): FakeTab => {
        const tab: FakeTab = { state, sent: [], sendResult: true, closed: false };
        tabs.set(name, tab);
        return tab;
    };
    return { browser, driver, addTab };
}

const challengeOf = (text: string | undefined) => /"enrollmentChallenge":"([A-Za-z0-9_-]{32})"/u.exec(text ?? "")?.[1];

function goalInput(key: string, workspace?: string) {
    return {
        expectedRevision: 0,
        idempotencyKey: `goal-enrollment-${key}`,
        title: `Goal ${key}`,
        rawCommand: `/goal Ship feature ${key}\nwith a multiline objective`,
        acceptanceCriteria: ["Feature works"],
        ...(workspace && { workspace })
    };
}

function activationFor(conversationKey: string, key = conversationKey) {
    return {
        conversationKey,
        role: ROLE,
        conversationIdentity: `raw-${conversationKey}`,
        input: goalInput(key),
        registeredGoalId: conversationKey === A ? "00000000-0000-4000-8000-0000000000a1" : "00000000-0000-4000-8000-0000000000b2",
        registeredWorkspace: "/fixture/workspace"
    };
}

function beginCandidate(store: BrowserEnrollmentStore, browserConversationId: string, conversationKey: string, now = T0, key = conversationKey) {
    return store.beginForGoal({
        browserConversationId,
        openCliSession: `autodev-goal-${conversationKey.slice(0, 12)}`,
        contextId: null,
        pageId: `PAGE-${browserConversationId}`,
        activation: activationFor(conversationKey, key),
        now
    });
}

test("enrollment readiness separates the running /goal turn from a settled one", () => {
    assert.equal(chatgptEnrollmentWait(turnState(), BROWSER_A, T0), null);
    const waits: ChatgptTurnState[] = [
        midTurn(BROWSER_A),
        turnState({ generating: true }),
        turnState({ conversationId: BROWSER_B }),
        turnState({ host: "example.com" }),
        turnState({ composerReady: false }),
        turnState({ composerHasDraft: true }),
        // The page changed a moment ago, so its turn has not settled yet.
        turnState({ journal: { lastMutationAt: T0 - 1 } }),
        turnState({ journal: { humanInputAt: T0 - 1000 } })
    ];
    for (const state of waits) assert.ok(chatgptEnrollmentWait(state, BROWSER_A, T0), JSON.stringify(state));
});

test("a /goal enrollment holds its request until the requesting conversation presents the challenge", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-enroll-store-"));
    const store = createBrowserEnrollmentStore(root.path);

    const first = beginCandidate(store, BROWSER_A, A);
    assert.equal(first.reused, false);
    assert.equal(first.enrollment.status, "challenging");
    assert.equal(first.enrollment.challengeDigest, null, "no challenge exists until the turn ends");
    assert.equal(first.enrollment.activation?.state, "awaiting_turn_end");
    assert.equal(first.enrollment.activation?.input.rawCommand, "/goal Ship feature " + A + "\nwith a multiline objective");

    // Duplicate requests reuse the pending enrollment; a different request is refused.
    assert.equal(beginCandidate(store, BROWSER_A, A).reused, true);
    assert.throws(() => beginCandidate(store, BROWSER_A, A, T0, "other-request"), /different \/goal request/u);
    assert.equal(store.pendingActivationFor(A, ROLE)?.id, first.enrollment.id);
    assert.equal(store.pendingActivationFor(A, "reviewer"), null);
    // The same tab cannot be another conversation's candidate at the same time.
    assert.throws(() => beginCandidate(store, BROWSER_A, B), /already waiting to confirm another conversation/u);

    const issued = store.issueChallenge(first.enrollment.id, T0 + 1000);
    assert.ok(issued);
    assert.equal(store.issueChallenge(first.enrollment.id, T0 + 1000), null, "a challenge is issued once");

    // The operator view never exposes the request, identity or challenge.
    const view = JSON.stringify(store.list().map(toBrowserTabEnrollmentView));
    assert.doesNotMatch(view, /raw-|Ship feature|challengeDigest/u);
    assert.match(view, /"origin":"goal_request"/u);

    // Another conversation presenting the challenge proves the wrong tab.
    assert.throws(
        () => store.confirm(issued.challenge, { conversationKey: B, role: ROLE, conversationIdentity: `raw-${B}`, now: T0 + 2000 }),
        (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.equal(error.name, "BrowserEnrollmentIdentityMismatchError");
            assert.match(error.message, /not the one that requested the AutoDev goal enrollment/u);
            return true;
        }
    );
    const mismatched = store.list().find((entry) => entry.id === first.enrollment.id);
    assert.equal(mismatched?.status, "revoked");
    assert.equal(mismatched?.activation?.state, "failed");
    assert.match(mismatched?.activation?.outcome ?? "", /presented by a different authenticated conversation/u);
    assert.equal(store.confirm(issued.challenge, { conversationKey: A, role: ROLE, conversationIdentity: `raw-${A}` }), null);
    assert.equal(store.verifiedFor(B, ROLE), null);

    // The requesting conversation verifies; the activation settles exactly once.
    const second = beginCandidate(store, BROWSER_A, A, T0 + 3000, "explicit-new-request");
    const challenge = store.issueChallenge(second.enrollment.id, T0 + 3000)!.challenge;
    const verified = store.confirm(challenge, { conversationKey: A, role: ROLE, conversationIdentity: `raw-${A}`, now: T0 + 4000 });
    assert.equal(verified?.status, "verified");
    assert.equal(verified?.activation?.state, "challenge_submitted");
    assert.equal(
        store.settleActivation(second.enrollment.id, { state: "activated", reason: "Registered.", now: T0 + 5000 })?.activation?.state,
        "activated"
    );
    assert.equal(store.settleActivation(second.enrollment.id, { state: "failed", reason: "late" }), null);
    assert.equal(store.pendingActivationFor(A, ROLE), null);

    // A tab already proven to be A can never become B's candidate.
    assert.throws(() => beginCandidate(store, BROWSER_A, B, T0 + 6000), /verified as a different ChatGPT conversation/u);
});

test("explicitly verified enrollment atomically adopts only the exact pending authenticated request", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-enroll-adopt-"));
    const store = createBrowserEnrollmentStore(root.path);
    store.holdForGoal(activationFor(A), T0);
    store.holdForGoal(activationFor(B), T0);
    const { challenge } = store.begin({
        browserConversationId: BROWSER_A,
        openCliSession: "autodev-goal-0000000000aa",
        contextId: "profile-a",
        pageId: "PAGE-A",
        now: T0 + 100
    });
    const heldExpiry = store.pendingActivationFor(A, ROLE)?.activation?.expiresAt;
    assert.ok(heldExpiry && Date.parse(heldExpiry) > T0, "a pending request carries its own deadline");
    const verified = store.confirm(challenge, {
        conversationKey: A,
        role: ROLE,
        conversationIdentity: `raw-${A}`,
        now: T0 + 200
    });
    assert.equal(verified?.activation?.state, "challenge_submitted");
    assert.deepEqual(verified?.activation?.input, chatgptGoalSetInputSchema.parse(goalInput(A)));
    assert.equal(verified?.activation?.expiresAt, heldExpiry, "the adopted activation keeps the request's deadline");
    assert.deepEqual(
        store.listPendingIdentity().map((entry) => entry.activation.conversationKey),
        [B]
    );
    assert.equal(store.confirm(challenge, { conversationKey: A, role: ROLE, conversationIdentity: `raw-${A}`, now: T0 + 300 }), null);
    assert.equal(createBrowserEnrollmentStore(root.path).verifiedFor(A, ROLE)?.activation?.input.idempotencyKey, goalInput(A).idempotencyKey);
});

test("expired, withdrawn and revoked goal challenges fail closed", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-enroll-expiry-"));
    const store = createBrowserEnrollmentStore(root.path);
    const { enrollment } = beginCandidate(store, BROWSER_A, A);
    const { challenge } = store.issueChallenge(enrollment.id, T0)!;
    assert.equal(store.withdrawChallenge(enrollment.id)?.activation?.state, "awaiting_turn_end");
    assert.equal(
        store.confirm(challenge, { conversationKey: A, role: ROLE, conversationIdentity: "raw", now: T0 }),
        null,
        "withdrawn challenge is void"
    );

    const reissued = store.issueChallenge(enrollment.id, T0)!;
    const challengeExpiry = reissued.enrollment.challengeExpiresAt;
    assert.ok(challengeExpiry, "an issued challenge carries its own deadline");
    assert.equal(
        store.confirm(reissued.challenge, {
            conversationKey: A,
            role: ROLE,
            conversationIdentity: "raw",
            now: Date.parse(challengeExpiry)
        }),
        null
    );
    const expired = store.list().find((entry) => entry.id === enrollment.id);
    assert.equal(expired?.status, "revoked");
    assert.equal(expired?.activation?.state, "failed");

    const other = beginCandidate(store, BROWSER_B, B);
    assert.equal(store.revoke(other.enrollment.id, "Operator revoked it.")?.activation?.state, "failed");
});

test("existing version-two enrollments without goal requests are preserved", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-enroll-preserve-"));
    const store = createBrowserEnrollmentStore(root.path);
    const { challenge } = store.begin({
        browserConversationId: BROWSER_A,
        openCliSession: "autodev-goal-0000000000aa",
        contextId: null,
        pageId: "P"
    });
    store.confirm(challenge, { conversationKey: A, role: ROLE, conversationIdentity: "raw-a" });
    const file = path.join(root.path, "browser-tabs.json");
    const stored = JSON.parse(readFileSync(file, "utf8")) as { enrollments: Array<Record<string, unknown>> };
    // Records written before goal requests existed have no activation field.
    for (const entry of stored.enrollments) delete entry.activation;
    writeFileSync(file, JSON.stringify(stored), { mode: 0o600 });
    const verified = createBrowserEnrollmentStore(root.path).verifiedFor(A, ROLE);
    assert.equal(verified?.status, "verified");
    assert.equal(verified?.activation, null);
    assert.equal(toBrowserTabEnrollmentView(verified!).origin, "operator");
});

test("private proof is durable, profile-pinned, replay-safe, and removed at expiry", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-proof-pin-"));
    const store = createBrowserEnrollmentStore(root.path);
    const { enrollment, proofToken } = store.holdForGoal(activationFor(A), T0);
    assert.ok(proofToken);
    assert.match(store.pendingActivationFor(A, ROLE)?.identityWaitDetail ?? "", /No qualified Browser Bridge profile/u);
    const target = { contextId: "profile-a", extensionId: "a".repeat(32) };
    assert.equal(store.pinProofTarget(enrollment.id, "0".repeat(64), target, T0 + 1), null);
    assert.deepEqual(store.pinProofTarget(enrollment.id, proofToken, target, T0 + 2), target);
    const reopened = createBrowserEnrollmentStore(root.path);
    assert.match(reopened.pendingActivationFor(A, ROLE)?.identityWaitDetail ?? "", /profile is pinned; waiting for the authenticated proof/u);
    const replay = reopened.holdForGoal(activationFor(A), T0 + 3);
    assert.equal(replay.proofToken, proofToken);
    assert.deepEqual(replay.proofTarget, target);
    assert.equal(replay.enrollment.activation?.expiresAt, enrollment.activation?.expiresAt);
    assert.equal(reopened.pinProofTarget(enrollment.id, proofToken, { ...target, contextId: "foreign-profile" }, T0 + 4), null);
    assert.throws(
        () => reopened.holdForGoal({ ...activationFor(A), input: { ...goalInput(A), title: "changed" } }, T0 + 5),
        /different \/goal request/u
    );
    assert.throws(
        () =>
            reopened.beginForGoal({
                heldId: enrollment.id,
                activation: activationFor(A),
                browserConversationId: BROWSER_A,
                openCliSession: "autodev-goal-0000000000aa",
                contextId: "foreign-profile",
                pageId: "P",
                now: T0 + 6
            }),
        /no longer eligible/u
    );
    const activationExpiry = Date.parse(enrollment.activation?.expiresAt ?? "");
    assert.ok(Number.isFinite(activationExpiry), "a held request carries its own deadline");
    reopened.expireIdentityActivations(activationExpiry);
    assert.equal(reopened.pinProofTarget(enrollment.id, proofToken, target, activationExpiry), null);
    const expired = reopened.pendingActivationFor(A, ROLE);
    assert.equal(expired?.activation?.state, "failed");
    assert.match(expired?.activation?.outcome ?? "", /expired.*profile is pinned/u);
    assert.equal(expired?.identityWaitDetail, undefined);
    assert.equal(readFileSync(path.join(root.path, "browser-tabs.json"), "utf8").includes(proofToken), false);
});

test("pending enrollment operator view and revocation never expose private proof or invent browser identity", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-proof-revoke-"));
    const store = createBrowserEnrollmentStore(root.path);
    const held = store.holdForGoal(activationFor(A), T0);
    const token = held.proofToken!;
    const target = { contextId: "profile-a", extensionId: "a".repeat(32) };
    assert.equal(store.readPendingProof(B, ROLE, `raw-${B}`, held.enrollment.id, T0 + 1), null);
    assert.equal(store.readPendingProof(A, ROLE, "foreign-identity", held.enrollment.id, T0 + 1), null);
    assert.equal(store.readPendingProof(A, ROLE, `raw-${A}`, held.enrollment.id, T0 + 1)?.proofToken, token);
    assert.equal(store.readOperatorView().tabs[0]?.status, "pending_identity");
    assert.equal(store.readOperatorView().tabs[0]?.browserConversationId, null);
    assert.equal(JSON.stringify(store.readOperatorView().tabs).includes(token), false);
    assert.equal(JSON.stringify(store.pendingActivationFor(A, ROLE)).includes(token), false);
    assert.equal(store.revokePendingIdentity(held.enrollment.id, "Operator cancelled pending enrollment", T0 + 2)?.status, "revoked");
    const reopened = createBrowserEnrollmentStore(root.path);
    assert.equal(reopened.readPendingProof(A, ROLE, `raw-${A}`, held.enrollment.id, T0 + 3), null);
    assert.equal(reopened.pinProofTarget(held.enrollment.id, token, target, T0 + 4), null);
    assert.throws(
        () =>
            reopened.beginForGoal({
                heldId: held.enrollment.id,
                activation: activationFor(A),
                browserConversationId: BROWSER_A,
                openCliSession: "autodev-goal-0000000000aa",
                contextId: target.contextId,
                pageId: "PAGE-A",
                now: T0 + 5
            }),
        /no longer eligible/u
    );
    assert.equal(reopened.readOperatorView().tabs[0]?.activation?.state, "failed");
    assert.equal(readFileSync(path.join(root.path, "browser-tabs.json"), "utf8").includes(token), false);
});

test("cancelled pending request cannot replay after restart or after a newer explicit request", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-replay-"));
    const store = createBrowserEnrollmentStore(root.path);
    const held = store.holdForGoal(activationFor(A), T0);
    store.revokePendingIdentity(held.enrollment.id, "Operator cancelled", T0 + 1);
    const reopened = createBrowserEnrollmentStore(root.path);
    assert.throws(() => reopened.holdForGoal(activationFor(A), T0 + 2), /already cancelled or failed/u);
    const newer = reopened.holdForGoal(activationFor(A, "new-request"), T0 + 3);
    assert.notEqual(newer.enrollment.id, held.enrollment.id);
    assert.equal(reopened.pendingActivationFor(A, ROLE)?.id, newer.enrollment.id);
    assert.throws(() => reopened.assertRequestNotFailed(A, ROLE, goalInput(A).idempotencyKey, T0 + 4), /already cancelled or failed/u);
    assert.throws(() => reopened.holdForGoal(activationFor(A), T0 + 4), /already cancelled or failed/u);
});

test("revoked bound activation rejects replay and verified unsettled activation cannot be revoked", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-bound-fence-"));
    const store = createBrowserEnrollmentStore(root.path);
    const { enrollment } = beginCandidate(store, BROWSER_A, A);
    const issued = store.issueChallenge(enrollment.id, T0 + 1)!;
    store.revoke(enrollment.id, "Operator cancelled", T0 + 2);
    assert.equal(store.confirm(issued.challenge, { conversationKey: A, role: ROLE, conversationIdentity: `raw-${A}`, now: T0 + 3 }), null);
    assert.throws(() => store.holdForGoal(activationFor(A), T0 + 4), /already cancelled or failed/u);
    const next = beginCandidate(store, BROWSER_A, A, T0 + 5, "new-request");
    const challenge = store.issueChallenge(next.enrollment.id, T0 + 6)!;
    const verified = store.confirm(challenge.challenge, { conversationKey: A, role: ROLE, conversationIdentity: `raw-${A}`, now: T0 + 7 });
    assert.ok(verified);
    assert.throws(() => store.revoke(verified.id, "Operator cancelled", T0 + 8), /verified activation/u);
    store.settleActivation(verified.id, { state: "activated", reason: "Registered", now: T0 + 9 });
    assert.equal(store.revoke(verified.id, "Operator cancelled", T0 + 10)?.status, "revoked");
});

test("a held /goal request that named required checks migrates them into acceptance criteria", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-enroll-migrate-"));
    const store = createBrowserEnrollmentStore(root.path);
    const { enrollment } = beginCandidate(store, BROWSER_A, A);
    const file = path.join(root.path, "browser-tabs.json");
    const stored = JSON.parse(readFileSync(file, "utf8")) as { enrollments: Array<{ activation: { input: Record<string, unknown> } | null }> };
    for (const entry of stored.enrollments) {
        if (entry.activation)
            entry.activation.input = { ...entry.activation.input, acceptanceCriteria: ["Ship it"], requiredChecks: ["test", "lint"] };
    }
    writeFileSync(file, JSON.stringify(stored), { mode: 0o600 });
    const held = createBrowserEnrollmentStore(root.path).pendingActivationFor(A, ROLE);
    assert.equal(held?.id, enrollment.id);
    assert.deepEqual(held?.activation?.input.acceptanceCriteria, ["Ship it", "The test check passes", "The lint check passes"]);
    assert.equal(Object.hasOwn(held?.activation?.input ?? {}, "requiredChecks"), false);
});

test("unresolved authenticated requests persist without binding or messaging the foreground tab", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-enroll-candidate-"));
    const enrollments = createBrowserEnrollmentStore(root.path);
    const { browser, addTab } = fakeBrowser();
    const foreign = addTab("foreign", midTurn(BROWSER_B));
    browser.focused = "foreign";
    const held = await requestGoalTabEnrollment({ enrollments }, activationFor(A));
    assert.equal(held.reused, false);
    assert.equal(held.enrollment.activation?.state, "awaiting_identity");
    assert.equal(browser.binds, 0);
    assert.equal(enrollments.list().length, 0);
    const reopened = createBrowserEnrollmentStore(root.path);
    assert.equal(reopened.pendingActivationFor(A, ROLE)?.id, held.enrollment.id);
    assert.equal((await requestGoalTabEnrollment({ enrollments: reopened }, activationFor(A))).reused, true);
    assert.deepEqual(foreign.sent, []);
});

function gatewayFixture(directory: string) {
    const home = realpathSync(directory);
    const codexHome = path.join(home, ".codex");
    const projectA = path.join(home, "AutoDev");
    const projectB = path.join(home, "Desktop", "RacingGame");
    for (const project of [projectA, projectB]) mkdirSync(path.join(project, ".git"), { recursive: true });
    ensureLocalAdmission(codexHome);
    const { workspaceControl: control } = createGatewayAdmission({
        repositoryRoot: projectA,
        home,
        codexHome,
        node: process.execPath,
        catalogueWorkspace: projectA,
        runtimeSource: path.resolve(import.meta.dirname, "../src")
    });
    assert.ok(control?.browserTabs);
    return { control: control as WorkspaceControl & { browserTabs: BrowserEnrollmentStore }, projectA, projectB };
}

async function gatewayHarness(
    control: WorkspaceControl & { browserTabs: BrowserEnrollmentStore },
    driver: ReturnType<typeof fakeBrowser>["driver"],
    shouldAutoProof = true,
    inspectScopeActivity?: Parameters<typeof createWorkspaceControlOperations>[0]["inspectScopeActivity"]
) {
    // The store's own confirmations use the wall clock.
    const clock = { now: Date.now() };
    let conversation = A;
    const cli = createWorkspaceGoalOperations({
        role: ROLE,
        control,
        conversationKey: () => conversation,
        conversationIdentity: () => `raw-${conversation}`,
        browserDriver: driver,
        continuationWidget: true,
        ...(inspectScopeActivity && { inspectScopeActivity }),
        requestGoalEnrollment: (request) => requestGoalTabEnrollment({ enrollments: control.browserTabs, driver }, request)
    });
    const cliTransport = new StreamableHTTPClientTransport(new URL("http://autodev-goal-enrollment.local/mcp"), {
        fetch: (input, init) => cli.fetch(init === undefined && input instanceof Request ? input : new Request(input, init))
    });
    const client = new Client({ name: "goal-enrollment-test", version: "1" });
    await client.connect(cliTransport);
    const proofCli = createWorkspaceControlOperations({
        role: ROLE,
        control,
        tools: [GOAL_ENROLLMENT_PROOF_TOOL],
        conversationKey: () => conversation,
        conversationIdentity: () => `raw-${conversation}`,
        browserDriver: driver,
        changeWorkspace: async () => assert.fail("unexpected switch")
    });
    const proofTransport = new StreamableHTTPClientTransport(new URL("http://autodev-goal-enrollment-proof.local/mcp"), {
        fetch: (input, init) => proofCli.fetch(init === undefined && input instanceof Request ? input : new Request(input, init))
    });
    const proofClient = new Client({ name: "goal-enrollment-proof-test", version: "1" });
    await proofClient.connect(proofTransport);
    const decisions: string[] = [];
    const coordinator = () =>
        createBrowserContinuationCoordinator({
            goals: control.goals,
            enrollments: control.browserTabs,
            driver,

            resolveScope: (key, role) => {
                const binding = control.get(key, role);
                return binding && { conversationKey: key, role, ...binding };
            },
            inspectActivity: () => ({ busy: false }),
            conversationMetadata: (identity) => ({ "openai/session": identity }),
            activateGoal: (enrollment) => {
                settleEnrolledGoalRegistration(control, enrollment);
            },
            record: (event) => {
                decisions.push(event.decision);
            },
            now: () => clock.now
        });
    const call = async (as: string, name: string, arguments_: Record<string, unknown>) => {
        conversation = as;
        const result = await client.callTool({ name, arguments: arguments_ });
        if (shouldAutoProof && name === "set_goal" && isRecord(result.structuredContent)) {
            const enrollment = result.structuredContent.enrollment;
            assert.equal(result._meta?.autodevEnrollmentProof, undefined);
            if (isRecord(enrollment) && typeof enrollment.enrollmentId === "string") {
                const proofResult = await proofClient.callTool({
                    name: GOAL_ENROLLMENT_PROOF_TOOL,
                    arguments: { enrollmentId: enrollment.enrollmentId }
                });
                const proof = isRecord(proofResult.structuredContent) ? proofResult.structuredContent.autodevEnrollmentProof : undefined;
                const id = as === A ? BROWSER_A : as === B ? BROWSER_B : null;
                if (id && isRecord(proof) && typeof proof.token === "string") driver.receiveProof(proof.token, id);
            }
        }
        return result;
    };
    return {
        clock,
        decisions,
        coordinator,
        call,
        proof: async (as: string, enrollmentId: string) => {
            conversation = as;
            return proofClient.callTool({ name: GOAL_ENROLLMENT_PROOF_TOOL, arguments: { enrollmentId } });
        },
        structured: async (as: string, name: string, arguments_: Record<string, unknown>) => {
            const result = await call(as, name, arguments_);
            assert.notEqual(result.isError, true, JSON.stringify(result.content));
            assert.ok(isRecord(result.structuredContent));
            return result.structuredContent;
        },
        close: async () => {
            const results = await Promise.allSettled([client.close(), proofClient.close()]);
            await Promise.allSettled([cliTransport.close(), proofTransport.close()]);
            return results;
        }
    };
}

/**
The page after ChatGPT answered the typed message with a final response.
*/
function answered(tab: FakeTab, observedAt: number, promptId: string) {
    const generations = tab.state.journal.generations + 1;
    tab.state = turnState({
        conversationId: tab.state.conversationId,
        lastUserPromptId: promptId,
        observedAt,
        journal: {
            instanceId: tab.state.journal.instanceId,
            installedAt: tab.state.journal.installedAt,
            generations,
            generationStartedAt: observedAt - 20_000,
            generationEndedAt: observedAt - 10_000,
            lastMutationAt: observedAt - 10_000
        }
    });
}

test("authenticated proof refresh recovers a bridge outage without re-registering or extending the request", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-proof-refresh-"));
    const { control } = gatewayFixture(root.path);
    const { driver } = fakeBrowser();
    const discover = driver.enrollmentProofTarget!;
    driver.enrollmentProofTarget = async () => null;
    const h = await gatewayHarness(control, driver, false);
    try {
        const first = await h.call(A, "set_goal", goalInput(A, "AutoDev"));
        assert.equal(first.isError, undefined);
        assert.ok(isRecord(first.structuredContent) && isRecord(first.structuredContent.enrollment));
        const enrollment = first.structuredContent.enrollment;
        assert.ok(isRecord(enrollment) && typeof enrollment.enrollmentId === "string");
        const enrollmentId = enrollment.enrollmentId;
        assert.equal(first._meta?.autodevEnrollmentProof, undefined);
        driver.enrollmentProofTarget = discover;
        const foreign = await h.proof(B, enrollmentId);
        assert.equal(foreign.isError, true);
        assert.equal(foreign._meta?.autodevEnrollmentProof, undefined);
        const restored = await h.proof(A, enrollmentId);
        assert.ok(!restored.isError && isRecord(restored.structuredContent) && restored.structuredContent.proofReady === true);
        assert.ok(isRecord(restored.structuredContent.autodevEnrollmentProof));
        const proof = restored.structuredContent.autodevEnrollmentProof;
        assert.equal(proof.enrollmentId, enrollmentId);
        assert.equal(proof.expiresAt, enrollment.expiresAt);
        assert.equal(JSON.stringify(first.structuredContent).includes(String(proof.token)), false);
        assert.equal(control.browserTabs.listPendingIdentity().length, 1);
        const scope = { conversationKey: A, role: ROLE, ...control.get(A, ROLE)! };
        const before = control.goals.get(scope);
        assert.equal(before.goal?.id, first.structuredContent.goalId);
        control.browserTabs.revokePendingIdentity(enrollmentId, "Operator cancelled");
        assert.equal((await h.proof(A, enrollmentId)).isError, true);
        assert.equal(control.browserTabs.listPendingIdentity().length, 0);
        assert.equal(control.goals.get(scope).goal?.id, before.goal?.id);
        assert.equal(control.goals.get(scope).revision, before.revision);
    } finally {
        await h.close();
    }
});

test("explicit clear cancels pending browser enrollment and clears the registered goal", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-clear-pending-"));
    const { control } = gatewayFixture(root.path);
    const { driver } = fakeBrowser();
    const h = await gatewayHarness(control, driver, false, async () => ({ busy: false }));
    try {
        await h.structured(A, "set_goal", goalInput(A, "AutoDev"));
        const lookup = await h.structured(A, "get_goal", {});
        assert.equal(lookup.status, "set");
        assert.ok(isRecord(lookup.goalEnrollment));
        const enrollmentId = lookup.goalEnrollment.enrollmentId;
        const expectedRevision = lookup.revision;
        const clear = { rawCommand: "/goal clear", enrollmentId, expectedRevision, idempotencyKey: "clear-pending-request-1" };
        assert.equal((await h.call(B, "clear_goal", clear)).isError, true);
        assert.equal((await h.call(A, "clear_goal", { ...clear, expectedRevision: Number(expectedRevision) + 1 })).isError, true);
        assert.equal(control.browserTabs.pendingActivationFor(A, ROLE)?.activation?.state, "awaiting_identity");
        assert.equal((await h.structured(A, "clear_goal", clear)).status, "cleared");
        const binding = control.get(A, ROLE);
        assert.ok(binding, "the registered workspace remains bound");
        assert.equal(control.goals.get({ conversationKey: A, role: ROLE, ...binding }).goal, null);
        assert.equal(control.browserTabs.pendingActivationFor(A, ROLE)?.activation?.state, "failed");
        assert.equal((await h.call(A, "set_goal", goalInput(A, "AutoDev"))).isError, true);
        const next = await h.structured(A, "set_goal", {
            ...goalInput(A, "AutoDev"),
            expectedRevision: Number(expectedRevision) + 1,
            idempotencyKey: "new-pending-request-1"
        });
        assert.equal(next.status, "set");
        assert.equal((await h.call(A, "clear_goal", clear)).isError, true, "an old enrollment ID cannot clear a replacement goal");
        assert.equal(control.goals.get({ conversationKey: A, role: ROLE, ...binding }).goal?.id, next.goalId);
        assert.equal(control.browserTabs.listPendingIdentity().length, 1);
    } finally {
        await h.close();
    }
});

test("clearing after challenge dispatch prevents late browser proof from restoring the goal", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-clear-after-challenge-"));
    const { control } = gatewayFixture(root.path);
    const { browser, driver, addTab } = fakeBrowser();
    const tab = addTab("a", midTurn(BROWSER_A));
    browser.focused = "a";
    const h = await gatewayHarness(control, driver, true, async () => ({ busy: false }));
    try {
        await h.structured(A, "set_goal", goalInput(A, "AutoDev"));
        const lookup = await h.structured(A, "get_goal", {});
        assert.equal(lookup.status, "set");
        assert.ok(isRecord(lookup.goalEnrollment));
        const enrollmentId = lookup.goalEnrollment.enrollmentId;
        const binding = control.get(A, ROLE);
        assert.ok(binding);
        const scope = { conversationKey: A, role: ROLE, ...binding };
        const registered = control.goals.get(scope);
        assert.ok(registered.goal);

        const coordinator = h.coordinator();
        h.clock.now += 30_000;
        tab.state = turnState({ observedAt: h.clock.now });
        await coordinator.tick();
        await coordinator.tick();
        const challenge = challengeOf(tab.sent[0]);
        assert.ok(challenge, "the browser received a challenge before the clear");

        const cleared = await h.structured(A, "clear_goal", {
            rawCommand: "/goal clear",
            enrollmentId,
            expectedRevision: lookup.revision,
            idempotencyKey: "clear-after-challenge-1"
        });
        assert.equal(cleared.status, "cleared");
        assert.equal(control.goals.get(scope).goal, null);
        const cancelled = control.browserTabs.list().find((entry) => entry.id === enrollmentId);
        assert.equal(cancelled?.status, "revoked");
        assert.equal(cancelled?.activation?.state, "failed");

        const lateSubmission = await h.call(A, "get_goal", { enrollmentChallenge: challenge });
        assert.equal(lateSubmission.isError, true);
        await coordinator.tick();
        assert.equal(control.goals.get(scope).goal, null, "late browser proof cannot recreate the cleared goal");
    } finally {
        await h.close();
    }
});

test("production coordinator holds a request until its private receipt resolves the exact page", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-proof-route-"));
    const { control } = gatewayFixture(root.path);
    const { browser, driver, addTab } = fakeBrowser();
    const tabA = addTab("a", turnState({ conversationId: BROWSER_A }));
    const tabB = addTab("b", turnState({ conversationId: BROWSER_B }));
    browser.focused = "b";
    const h = await gatewayHarness(control, driver, false);
    try {
        const result = await h.call(A, "set_goal", goalInput(A, "AutoDev"));
        assert.notEqual(result.isError, true);
        assert.ok(isRecord(result.structuredContent) && isRecord(result.structuredContent.enrollment));
        const enrollmentId = String(result.structuredContent.enrollment.enrollmentId);
        const proofResult = await h.proof(A, enrollmentId);
        assert.notEqual(proofResult.isError, true);
        assert.ok(isRecord(proofResult.structuredContent) && isRecord(proofResult.structuredContent.autodevEnrollmentProof));
        const proof = proofResult.structuredContent.autodevEnrollmentProof;
        assert.equal(typeof proof.token, "string");
        const token = String(proof.token);
        assert.equal(JSON.stringify(result.structuredContent).includes(token), false);
        assert.equal(JSON.stringify(result.content).includes(token), false);
        await h.coordinator().tick();
        assert.equal(browser.binds, 0);
        assert.deepEqual(tabA.sent, []);
        assert.deepEqual(tabB.sent, []);
        driver.receiveProof(token, BROWSER_A);
        h.clock.now += 30_000;
        tabA.state = turnState({ observedAt: h.clock.now, conversationId: BROWSER_A });
        await h.coordinator().tick();
        const enrollment = control.browserTabs.list().find((entry) => entry.activation?.conversationKey === A);
        assert.equal(enrollment?.openCliSession, `autodev-goal-${String(proof.enrollmentId).replaceAll("-", "").slice(0, 12)}`);
        assert.equal(enrollment?.contextId, "fixture-profile");
        assert.equal(tabA.sent.length, 1);
        assert.deepEqual(tabB.sent, []);
        await h.coordinator().tick();
        assert.equal(tabA.sent.length, 1);
    } finally {
        await h.close();
    }
});

test("submitting only /goal enrolls the tab, registers the exact request and continues automatically", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-enroll-e2e-"));
    const { control, projectA } = gatewayFixture(root.path);
    const { browser, driver, addTab } = fakeBrowser();
    const tab = addTab("a", midTurn(BROWSER_A));
    browser.focused = "a";
    const h = await gatewayHarness(control, driver);
    try {
        // Validation happens before any tab is bound.
        const ambiguous = await h.call(A, "set_goal", goalInput(A));
        assert.equal(ambiguous.isError, true);
        assert.match(JSON.stringify(ambiguous.content), /Multiple eligible workspaces/u);
        assert.equal(browser.binds, 0);

        const pending = await h.structured(A, "set_goal", goalInput(A, "AutoDev"));
        assert.equal(pending.status, "set");
        assert.ok(typeof pending.goalId === "string");
        assert.ok(isRecord(pending.enrollment));
        assert.match(String(pending.enrollment.nextStep), /first turn may proceed/u);
        const binding = control.get(A, ROLE);
        assert.ok(binding);
        const scope = { conversationKey: A, role: ROLE, ...binding };
        const registered = control.goals.get(scope);
        assert.equal(registered.goal?.id, pending.goalId);
        const registeredRevision = registered.revision;
        const retried = await h.structured(A, "set_goal", goalInput(A, "AutoDev"));
        assert.deepEqual(retried.enrollment, pending.enrollment);
        assert.equal(retried.goalId, pending.goalId);
        assert.equal(control.goals.get(scope).revision, registeredRevision);
        assert.equal(browser.binds, 0);
        assert.partialDeepStrictEqual(await h.structured(A, "get_goal", {}), {
            status: "set",
            goalEnrollment: {
                state: "awaiting_identity",
                message:
                    "Browser Bridge profile is pinned; waiting for the authenticated proof from the requesting conversation. Check MCP widget rendering and proof delivery if this persists. The goal is registered and work may proceed; automatic continuation waits for authenticated identity."
            }
        });

        const coordinator = h.coordinator();
        await coordinator.tick();
        assert.equal(tab.sent.length, 0, "never typed into the running /goal turn");

        // The /goal turn ends; the challenge is typed once.
        h.clock.now += 30_000;
        tab.state = turnState({ observedAt: h.clock.now });
        await coordinator.tick();
        await coordinator.tick();
        assert.equal(tab.sent.length, 1);
        const challenge = challengeOf(tab.sent[0]);
        assert.ok(challenge);
        assert.ok(tab.sent[0]?.includes(`"enrollmentChallenge":"${challenge}"`));
        assert.ok(tab.sent[0]?.includes(`Call ${MOUNTED_GET_GOAL_TOOL} with `), "the enrollment challenge asks for the mounted goal tool");

        // The requesting conversation proves the page; the existing goal remains unchanged.
        const confirmed = await h.structured(A, "get_goal", { enrollmentChallenge: challenge });
        assert.partialDeepStrictEqual(confirmed, {
            status: "set",
            continuationTransport: "enrolled_browser_tab",
            identityVerified: true,
            goalEnrollment: { state: "activated" },
            goal: { title: `Goal ${A}`, objective: `Ship feature ${A}\nwith a multiline objective`, status: "open" }
        });
        assert.equal(control.get(A, ROLE)?.workspace, projectA);
        assert.equal(control.goals.get(scope).goal?.id, pending.goalId);
        assert.equal(control.goals.get(scope).revision, registeredRevision);

        // After the enrollment reply settles, exactly one continuation follows.
        h.clock.now += 30_000;
        answered(tab, h.clock.now, "prompt-enrollment");
        await coordinator.tick();
        assert.equal(tab.sent.length, 2);
        assert.match(tab.sent[1] ?? "", /"dispatchId":"[0-9a-f-]{36}"/u);
        await coordinator.tick();
        assert.equal(tab.sent.length, 2, "single-flight: no second continuation for the same turn");
        assert.ok(h.decisions.includes("challenge_submitted"));
    } finally {
        await h.close();
    }
});

test("a foreign foreground conversation never receives a speculative enrollment challenge", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-enroll-wrong-"));
    const { control } = gatewayFixture(root.path);
    const { browser, driver, addTab } = fakeBrowser();
    const tabA = addTab("a", midTurn(BROWSER_A));
    browser.focused = "a";
    const h = await gatewayHarness(control, driver);
    try {
        const registered = await h.structured(B, "set_goal", goalInput(B, "AutoDev"));
        assert.equal(registered.status, "set");
        assert.ok(typeof registered.goalId === "string");
        const coordinator = h.coordinator();
        h.clock.now += 30_000;
        tabA.state = turnState({ observedAt: h.clock.now });
        await coordinator.tick();
        assert.deepEqual(tabA.sent, []);
        assert.equal(browser.binds, 0);
        assert.ok(control.get(B, ROLE));
        assert.equal(control.get(A, ROLE), null);
        assert.equal(control.browserTabs.pendingActivationFor(B, ROLE)?.activation?.state, "awaiting_identity");
        const activationExpiry = Date.parse(control.browserTabs.pendingActivationFor(B, ROLE)?.activation?.expiresAt ?? "");
        assert.ok(Number.isFinite(activationExpiry), "a pending request carries its own deadline");
        h.clock.now = activationExpiry;
        await coordinator.tick();
        assert.equal(control.browserTabs.pendingActivationFor(B, ROLE)?.activation?.state, "failed");
        assert.ok(control.goals.get({ conversationKey: B, role: ROLE, ...control.get(B, ROLE)! }).goal);
        assert.deepEqual(tabA.sent, []);
    } finally {
        await h.close();
    }
});

test("concurrent /goal requests in separate tabs enroll and continue independently", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-enroll-concurrent-"));
    const { control } = gatewayFixture(root.path);
    const { browser, driver, addTab } = fakeBrowser();
    const tabA = addTab("a", midTurn(BROWSER_A));
    const tabB = addTab("b", midTurn(BROWSER_B));
    const h = await gatewayHarness(control, driver);
    try {
        browser.focused = "b";
        await h.structured(A, "set_goal", goalInput(A, "AutoDev"));
        browser.focused = "a";
        await h.structured(B, "set_goal", goalInput(B, "RacingGame"));
        const coordinator = h.coordinator();
        h.clock.now += 30_000;
        tabA.state = turnState({ conversationId: BROWSER_A, observedAt: h.clock.now });
        tabB.state = turnState({ conversationId: BROWSER_B, observedAt: h.clock.now });
        await coordinator.tick();
        assert.equal(tabA.sent.length, 1);
        assert.equal(tabB.sent.length, 1);
        await h.structured(B, "get_goal", { enrollmentChallenge: challengeOf(tabB.sent[0]) });
        await h.structured(A, "get_goal", { enrollmentChallenge: challengeOf(tabA.sent[0]) });
        assert.ok(control.get(A, ROLE)?.workspace.endsWith("AutoDev"));
        assert.ok(control.get(B, ROLE)?.workspace.endsWith("RacingGame"));

        h.clock.now += 30_000;
        answered(tabA, h.clock.now, "enroll-a");
        answered(tabB, h.clock.now, "enroll-b");
        await coordinator.tick();
        await coordinator.tick();
        assert.equal(tabA.sent.filter((text) => /"dispatchId":"/u.test(text)).length, 1);
        assert.equal(tabB.sent.filter((text) => /"dispatchId":"/u.test(text)).length, 1);
    } finally {
        await h.close();
    }
});

test("a restart between browser verification and association keeps the registered goal unchanged", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-enroll-restart-"));
    const { control } = gatewayFixture(root.path);
    const { browser, driver, addTab } = fakeBrowser();
    const tab = addTab("a", midTurn(BROWSER_A));
    browser.focused = "a";
    const h = await gatewayHarness(control, driver);
    try {
        await h.structured(A, "set_goal", goalInput(A, "AutoDev"));
        const binding = control.get(A, ROLE);
        assert.ok(binding);
        const scope = { conversationKey: A, role: ROLE, ...binding };
        const before = control.goals.get(scope);
        assert.ok(before.goal);
        h.clock.now += 30_000;
        tab.state = turnState({ observedAt: h.clock.now });
        await h.coordinator().tick();
        // Verification committed by the store, but the gateway stopped before association settlement.
        const verified = control.browserTabs.confirm(challengeOf(tab.sent[0])!, { conversationKey: A, role: ROLE, conversationIdentity: `raw-${A}` });
        assert.equal(verified?.activation?.state, "challenge_submitted");
        assert.equal(control.goals.get(scope).goal?.id, before.goal.id);

        const restarted = h.coordinator();
        await restarted.tick();
        assert.equal(control.browserTabs.verifiedFor(A, ROLE)?.activation?.state, "activated");
        await restarted.tick();
        assert.equal(control.goals.get(scope).goal?.id, before.goal.id);
        assert.equal(control.goals.get(scope).revision, before.revision, "verification never re-registers or updates the goal");
    } finally {
        await h.close();
    }
});

test("closed tabs, expiry and composer refusals preserve registered goals", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-enroll-failures-"));
    const { control } = gatewayFixture(root.path);
    const { browser, driver, addTab } = fakeBrowser();
    const tab = addTab("a", midTurn(BROWSER_A));
    const tabB = addTab("b", midTurn(BROWSER_B));
    browser.focused = "a";
    const h = await gatewayHarness(control, driver);
    try {
        const coordinator = h.coordinator();
        // Composer refusal: withdrawn and retried; a thrown send is never retyped.
        await h.structured(A, "set_goal", goalInput(A, "AutoDev"));
        h.clock.now += 30_000;
        tab.state = turnState({ observedAt: h.clock.now });
        tab.sendResult = false;
        await coordinator.tick();
        assert.equal(control.browserTabs.pendingActivationFor(A, ROLE)?.activation?.state, "awaiting_turn_end");
        tab.sendResult = "throw";
        await coordinator.tick();
        tab.sendResult = true;
        await coordinator.tick();
        assert.deepEqual(tab.sent, [], "an unknown submission is never retyped");
        assert.equal(control.browserTabs.pendingActivationFor(A, ROLE)?.activation?.state, "challenge_submitted");

        // Expiry fails the request with guidance.
        const activationExpiry = Date.parse(control.browserTabs.pendingActivationFor(A, ROLE)?.activation?.expiresAt ?? "");
        assert.ok(Number.isFinite(activationExpiry), "a pending request carries its own deadline");
        h.clock.now = activationExpiry;
        await coordinator.tick();
        const [expired] = control.browserTabs.list();
        assert.equal(expired?.status, "revoked");
        assert.match(expired?.activation?.outcome ?? "", /did not confirm its browser tab in time/u);
        const binding = control.get(A, ROLE);
        assert.ok(binding);
        const scope = { conversationKey: A, role: ROLE, ...binding };
        assert.ok(control.goals.get(scope).goal, "identity expiry does not clear a registered goal");

        // Closing a different conversation's candidate page fails its transport only.
        h.clock.now = Date.now();
        tabB.state = midTurn(BROWSER_B, h.clock.now);
        const other = await h.structured(B, "set_goal", goalInput(B, "RacingGame"));
        await coordinator.tick();
        tabB.closed = true;
        await coordinator.tick();
        const closed = control.browserTabs.list().find((entry) => entry.activation?.conversationKey === B);
        assert.equal(closed?.status, "revoked");
        assert.equal(closed?.activation?.state, "failed");
        assert.equal(closed?.observation?.decision, "tab_closed");
        const otherBinding = control.get(B, ROLE);
        assert.ok(otherBinding);
        assert.equal(control.goals.get({ conversationKey: B, role: ROLE, ...otherBinding }).goal?.id, other.goalId);
    } finally {
        await h.close();
    }
});

test("without a browser bridge a /goal registers and allows first-turn work", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-enroll-nobridge-"));
    const { control } = gatewayFixture(root.path);
    const cli = createWorkspaceGoalOperations({
        role: ROLE,
        control,
        conversationKey: () => A,
        conversationIdentity: () => `raw-${A}`
    });
    const transport = new StreamableHTTPClientTransport(new URL("http://autodev-goal-enrollment.local/mcp"), {
        fetch: (input, init) => cli.fetch(init === undefined && input instanceof Request ? input : new Request(input, init))
    });
    const client = new Client({ name: "goal-enrollment-nobridge", version: "1" });
    try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        assert.deepEqual(tools.find((tool) => tool.name === "set_goal")?._meta?.ui, { resourceUri: GOAL_UI_URI });
        assert.equal((await client.listResources()).resources[0]?.uri, GOAL_UI_URI);
        const registered = await client.callTool({ name: "set_goal", arguments: goalInput(A, "AutoDev") });
        assert.equal(registered.isError, undefined);
        assert.ok(isRecord(registered.structuredContent));
        assert.equal(registered.structuredContent.status, "set");
        assert.ok(typeof registered.structuredContent.goalId === "string");
        assert.match(String(registered.structuredContent.enrollmentError), /goal is registered and work may proceed/u);
        const binding = control.get(A, ROLE);
        assert.ok(binding);
        assert.ok(control.goals.get({ conversationKey: A, role: ROLE, ...binding }).goal);
    } finally {
        await Promise.allSettled([client.close()]);
        await transport.close();
    }
});
