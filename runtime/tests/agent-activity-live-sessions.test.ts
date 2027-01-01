import assert from "node:assert/strict";
import test from "node:test";

import { CONTROL_API_LIVE_SESSION_IDENTITY_LIMIT } from "@simulatorlife/autodev-core";

import {
    AGENT_ACTIVITY_TTL_ENV,
    createAgentActivityTracker,
    DEFAULT_AGENT_ACTIVITY_TTL_MS,
    resolveAgentActivityTtlMs
} from "../src/agents/agent-activity.ts";
import { UsageTracker } from "../src/router/usage.ts";

test("agent activity TTL uses strict bounded duration configuration", () => {
    assert.equal(resolveAgentActivityTtlMs({}), DEFAULT_AGENT_ACTIVITY_TTL_MS);
    assert.equal(resolveAgentActivityTtlMs({ [AGENT_ACTIVITY_TTL_ENV]: "" }), DEFAULT_AGENT_ACTIVITY_TTL_MS);
    assert.equal(resolveAgentActivityTtlMs({ [AGENT_ACTIVITY_TTL_ENV]: "12345" }), 12_345);

    for (const value of ["300000ms", "0x10", "+100", "100.9", "-1", "2147483648"]) {
        assert.throws(() => resolveAgentActivityTtlMs({ [AGENT_ACTIVITY_TTL_ENV]: value }), RangeError, value);
    }
    assert.throws(() => createAgentActivityTracker({ ttlMs: 0 }), RangeError);
});

test("live session projection distinguishes an observed empty tracker", () => {
    const tracker = createAgentActivityTracker({ now: () => 10 });
    assert.deepEqual(tracker.listLiveSessions(10), {
        identitiesObserved: [],
        identifiedSessionCount: 0,
        partial: false,
        unattributedLiveActivityCount: 0
    });
});

test("only explicit validated IDs identify live sessions; duplicate activity is grouped", () => {
    const tracker = createAgentActivityTracker({ now: () => 10 });
    tracker.beginRequest("request-subject-a", {
        requestId: "request-id-a",
        sessionId: "session-b",
        tag: "tag-is-not-an-identity",
        timestamp: 10
    });
    // An idempotent duplicate for the same request need not re-supply the ID;
    // it retains the identity already confirmed for this exact record.
    tracker.beginRequest("request-subject-a", {
        requestId: "request-id-a",
        timestamp: 15
    });
    tracker.beginRequest("bridge-subject-b", {
        kind: "bridge_subagent",
        requestId: "request-id-b",
        sessionId: "session-b",
        timestamp: 20
    });
    tracker.endRequest("bridge-subject-b", {
        requestId: "request-id-b",
        hasToolCalls: true,
        timestamp: 30
    });

    // A tag that looks like a session and a reserved process-fallback identity
    // do not identify an activity record.
    tracker.beginRequest("anonymous-subject", {
        requestId: "request-id-c",
        tag: "session-c",
        timestamp: 11
    });
    tracker.beginRequest("fallback-subject", {
        requestId: "request-id-d",
        sessionId: "process-scope",
        timestamp: 12
    });
    // Admission slots are bookkeeping, not session activity, and their tags are
    // never used as identities.
    tracker.beginRequest("slot-subject", {
        kind: "subagent_slot",
        tag: "session-slot",
        timestamp: 13
    });

    const projection = tracker.listLiveSessions(30);
    assert.deepEqual(projection, {
        identitiesObserved: [
            {
                sessionId: "session-b",
                state: "tool_wait",
                lastActivityAt: 30,
                provider: null,
                model: null,
                role: null,
                clientSurface: null
            }
        ],
        identifiedSessionCount: 1,
        partial: false,
        unattributedLiveActivityCount: 2
    });
    assert.equal(tracker.getRecord("request-subject-a")?.sessionId, "session-b");
    assert.equal(tracker.getRecord("anonymous-subject")?.sessionId, undefined);
});

test("session attribution independently selects newest observed value and resolves ties lexically", () => {
    const tracker = createAgentActivityTracker({ now: () => 30 });
    tracker.beginRequest("old", {
        sessionId: "session-attributed",
        provider: "provider-old",
        model: "model-z",
        role: "worker",
        timestamp: 10
    });
    tracker.beginRequest("new", {
        sessionId: "session-attributed",
        provider: "provider-new",
        timestamp: 20
    });
    tracker.beginRequest("tie-z", {
        sessionId: "session-attributed",
        model: "model-z",
        role: "role-z",
        timestamp: 20
    });
    tracker.beginRequest("tie-a", {
        sessionId: "session-attributed",
        model: "model-a",
        role: "role-a",
        timestamp: 20
    });
    assert.deepEqual(tracker.listLiveSessions(30).identitiesObserved, [
        {
            sessionId: "session-attributed",
            state: "active",
            lastActivityAt: 20,
            provider: "provider-new",
            model: "model-a",
            role: "role-a",
            clientSurface: null
        }
    ]);
});

test("a later request without a source session ID cannot inherit a prior ID", () => {
    const tracker = createAgentActivityTracker({ now: () => 10 });
    tracker.beginRequest("thread-subject", {
        requestId: "identified-request",
        sessionId: "source-session",
        timestamp: 10
    });
    tracker.endRequest("thread-subject", {
        requestId: "identified-request",
        hasToolCalls: true,
        timestamp: 11
    });
    tracker.beginRequest("thread-subject", {
        requestId: "thread-only-request",
        timestamp: 12
    });

    assert.equal(tracker.getRecord("thread-subject")?.sessionId, undefined);
    assert.deepEqual(tracker.listLiveSessions(12), {
        identitiesObserved: [],
        identifiedSessionCount: 0,
        partial: false,
        unattributedLiveActivityCount: 1
    });
});

test("request settlement is idempotent across completion and finish", () => {
    const tracker = createAgentActivityTracker({ ttlMs: 5, now: () => 10 });
    const subject = "thread-subject";
    assert.equal(tracker.endRequest(subject), null);
    assert.equal(tracker.finish(subject), null);

    tracker.beginRequest(subject, { requestId: "first", timestamp: 10 });
    const waiting = tracker.endRequest(subject, {
        requestId: "first",
        hasToolCalls: true,
        timestamp: 11
    });
    assert.equal(waiting?.state, "tool_wait");
    const duplicate = tracker.finish(subject, {
        requestId: "first",
        outcome: "failure",
        timestamp: 12
    });
    assert.deepEqual(duplicate, waiting);
    assert.equal(tracker.getState(subject, 17), "stale");

    tracker.beginRequest(subject, { requestId: "second", timestamp: 18 });
    const finished = tracker.finish(subject, {
        requestId: "second",
        hasToolCalls: true,
        timestamp: 19
    });
    assert.equal(finished?.state, "finished");
    assert.equal(finished?.updatedAt, 19);
    const late = tracker.endRequest(subject, {
        requestId: "late",
        outcome: "failure",
        timestamp: 20
    });
    assert.deepEqual(late, finished);
});

test("terminal and stale records do not appear in the live-session projection", () => {
    let now = 10;
    const tracker = createAgentActivityTracker({ ttlMs: 5, now: () => now });
    tracker.beginRequest("finished-subject", {
        requestId: "finished-request",
        sessionId: "finished-session",
        timestamp: 10
    });
    tracker.finish("finished-subject", {
        requestId: "finished-request",
        timestamp: 11
    });
    tracker.beginRequest("stale-subject", {
        requestId: "stale-request",
        sessionId: "stale-session",
        timestamp: 10
    });
    tracker.endRequest("stale-subject", {
        requestId: "stale-request",
        hasToolCalls: true,
        timestamp: 11
    });

    now = 20;
    assert.deepEqual(tracker.listLiveSessions(now), {
        identitiesObserved: [],
        identifiedSessionCount: 0,
        partial: false,
        unattributedLiveActivityCount: 0
    });
    assert.equal(tracker.getState("stale-subject", now), "stale");
});

test("identified session output is deterministic, capped at 100, and reports truncation", () => {
    const tracker = createAgentActivityTracker({ now: () => 10 });
    for (let index = 104; index >= 0; index -= 1) {
        const sessionId = `session-${index.toString().padStart(3, "0")}`;
        tracker.beginRequest(`request-subject-${index}`, {
            sessionId,
            requestId: `request-id-${index}`,
            timestamp: 10 + index
        });
    }

    const projection = tracker.listLiveSessions(200);
    assert.equal(CONTROL_API_LIVE_SESSION_IDENTITY_LIMIT, 100);
    assert.equal(projection.identitiesObserved.length, 100);
    assert.equal(projection.identifiedSessionCount, 105);
    assert.equal(projection.partial, true);
    assert.equal(projection.unattributedLiveActivityCount, 0);
    assert.deepEqual(
        projection.identitiesObserved.map(({ sessionId }) => sessionId),
        Array.from({ length: 100 }, (_, index) => `session-${index.toString().padStart(3, "0")}`)
    );
    assert.deepEqual(tracker.listLiveSessions(200), projection);
});

test("session IDs stay out of generic live-agent usage projections", () => {
    const tracker = createAgentActivityTracker({ now: () => 10 });
    tracker.beginRequest("request-subject", {
        requestId: "request-id",
        sessionId: "session-protected",
        provider: "provider-a",
        role: "worker",
        timestamp: 10
    });

    const projection = new UsageTracker({
        activityTracker: tracker
    }).projectLiveAgents(10);
    assert.equal(projection.byRole.worker, 1);
    assert.equal(Object.hasOwn(projection.allLiveAgents[0] ?? {}, "sessionId"), false);
    assert.equal(tracker.listLiveSessions(10).identitiesObserved[0]?.sessionId, "session-protected");
});

test("lifecycle events cannot inject a session identity", () => {
    const tracker = createAgentActivityTracker({ now: () => 10 });
    tracker.applyLifecycleEvent("request-subject", {
        state: "user_wait",
        eventId: "event-1",
        // Simulate untrusted JSON containing a field the lifecycle contract omits.
        sessionId: "forged-session"
    } as never);

    assert.equal(tracker.getRecord("request-subject")?.sessionId, undefined);
    assert.deepEqual(tracker.listLiveSessions(10), {
        identitiesObserved: [],
        identifiedSessionCount: 0,
        partial: false,
        unattributedLiveActivityCount: 1
    });
});

test("active agents are the executions the admission authority counts, each once, and never a parked session", () => {
    const tracker = createAgentActivityTracker({ now: () => 10 });
    const usage = new UsageTracker({ activityTracker: tracker });
    const providers = () => usage.projectLiveAgents(10).byProvider;
    const begin = (subject: string) =>
        tracker.beginRequest(subject, {
            requestId: `turn-${subject}`,
            sessionId: subject,
            provider: "codex",
            model: "gpt-6-luna",
            role: "worker",
            timestamp: 10
        });
    begin("mine");
    begin("parked");
    tracker.endRequest("parked", { requestId: "turn-parked", inputRequired: true, timestamp: 10 });
    assert.equal(tracker.getState("parked"), "user_wait");
    assert.deepEqual(providers(), { codex: 1 }, "a session between turns is not an active agent");

    // The authority also knows the turn a retiring worker still runs. Before,
    // the page showed 1 active agent beside 2 slots in use for this state.
    const running = [
        { subject: "mine", provider: "codex", model: "gpt-6-luna", role: "worker" },
        { subject: "other-worker", provider: "codex", model: "gpt-6-sol", role: "explorer" }
    ];
    tracker.setRunningAgentsSource(() => running);
    const projection = usage.projectLiveAgents(10);
    assert.deepEqual(projection.byProvider, { codex: 2 });
    assert.deepEqual(projection.byProviderRole, { codex: { worker: 1, explorer: 1 } });
    assert.deepEqual(projection.byModel, { "codex/gpt-6-luna": 1, "codex/gpt-6-sol": 1 });
    assert.equal(tracker.snapshot(10).live, 2);
    assert.equal(tracker.listLiveSessions(10).unattributedLiveActivityCount, 1, "the session list admits what it cannot name");

    // Admitted, but its session has not started here yet: it already counts.
    running.push({ subject: "parked", provider: "codex", model: "gpt-6-luna", role: "worker" });
    assert.deepEqual(providers(), { codex: 3 });
    running.push({ subject: "mine", provider: "claude", model: "sonnet", role: "worker" });
    assert.deepEqual(providers(), { codex: 3, claude: 1 }, "admission counts another provider's turn for the same session, so this does too");
});

test("a conversation observed for a managed session is that session's one execution", () => {
    const tracker = createAgentActivityTracker();
    const usage = new UsageTracker({ activityTracker: tracker });
    const conversation = {
        client: "chatgpt",
        sessionId: "01924ba1-0123-7000-8000-000000000009",
        event: "prompt",
        provider: "opencli-chatgpt",
        model: null,
        workspace: null
    } as const;
    assert.ok(tracker.observeNativeSession(conversation, "managed-session", "worker"));
    assert.deepEqual(usage.projectLiveAgents().byProvider, { "opencli-chatgpt": 1 });
    tracker.beginRequest("managed-session", { requestId: "turn", provider: "opencli-chatgpt", role: "worker" });
    assert.deepEqual(usage.projectLiveAgents().byProvider, { "opencli-chatgpt": 1 });
});

test("an owned managed session's local preparation is not an active execution until the authority reports it", () => {
    const tracker = createAgentActivityTracker();
    let running: Array<{ subject: string; provider: string; model: string | null; role: string | null }> = [];
    tracker.setRunningAgentsSource(() => running);
    tracker.beginRequest("managed-preparing", {
        requestId: "turn",
        provider: "codex",
        model: "gpt",
        role: "worker",
        isManagedExecution: true
    });
    assert.deepEqual(tracker.listExecuting(), []);
    running = [{ subject: "managed-preparing", provider: "codex", model: "gpt", role: "worker" }];
    assert.deepEqual(
        tracker.listExecuting().map(({ subject }) => subject),
        ["managed-preparing"]
    );
    running = [];
    assert.deepEqual(tracker.listExecuting(), [], "retained local preparation cannot override the authority's stop");
});
