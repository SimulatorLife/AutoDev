import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentActivityTracker } from "../src/agents/agent-activity.ts";
import { nativeHookObservation } from "../src/hooks/native-session.ts";
import { createChatgptSessionObserver } from "../src/mcp/chatgpt-session-observation.ts";
import { UsageTracker } from "../src/router/usage.ts";
import { nativeSessionIdentity, nativeSessionObservationSchema } from "../src/shared/native-session-observation.ts";

const input = JSON.stringify({
    session_id: "session-123",
    cwd: "/private/project",
    model: "fixture-model",
    agent_type: "worker",
    prompt: "must not be retained"
});

test("native lifecycle hook projects only bounded observation fields and excludes managed sessions", () => {
    const claude = nativeHookObservation(input, "start", { CLAUDECODE: "1" }, []);
    assert.deepEqual(claude, {
        client: "claude_code",
        sessionId: "session-123",
        event: "start",
        model: "fixture-model",
        workspace: "project"
    });
    assert.equal(nativeSessionIdentity(claude!), "native:claude_code:session-123");
    assert.equal(nativeHookObservation(input, "start", {}, []), null);
    assert.equal(
        nativeHookObservation(
            input,
            "start",
            {
                CLAUDECODE: "1",
                AUTODEV_SESSION_ID: "managed-session",
                AUTODEV_AGENT_ROLE: "worker"
            },
            []
        ),
        null
    );
    assert.equal(
        nativeHookObservation(
            input,
            "start",
            {
                CLAUDECODE: "1",
                AUTODEV_SESSION_ID: "managed-session"
            },
            []
        ),
        null
    );
    const minimax = nativeHookObservation(input, "start", {}, ["--client=mcode"]);
    assert.equal(minimax?.client, "minimax_code");
    assert.equal(
        nativeSessionObservationSchema.safeParse({
            ...claude,
            role: "orchestrator"
        }).success,
        false
    );
    assert.equal(
        nativeSessionObservationSchema.safeParse({
            ...claude,
            sessionId: "../private"
        }).success,
        false
    );
});

test("a host's declared client marker names the client it projects for", () => {
    assert.equal(nativeHookObservation(input, "start", {}, ["--client=mcode"])?.client, "minimax_code");
    // A declaration outranks the launch environment: it names the host the
    // projection was written for.
    assert.equal(nativeHookObservation(input, "start", { CLAUDECODE: "1" }, ["--client=mcode"])?.client, "minimax_code");
    // An unrecognised marker names no client rather than guessing one.
    assert.equal(nativeHookObservation(input, "start", {}, ["--client=unknown"])?.client ?? null, null);
});

test("standalone sessions share the live projection without becoming managed requests", () => {
    let now = 100;
    const tracker = createAgentActivityTracker({ now: () => now, ttlMs: 50 });
    const usage = new UsageTracker({ activityTracker: tracker });
    const claude = nativeHookObservation(input, "start", { CLAUDECODE: "1" }, [])!;
    const minimax = nativeHookObservation(input, "start", {}, ["--client=mcode"])!;
    tracker.observeNativeSession(claude);
    tracker.observeNativeSession(minimax);
    assert.deepEqual(
        usage.listLiveSessions(now)?.identitiesObserved.map((row) => [row.clientSurface, row.state, row.provider, row.role]),
        [
            ["claude_code", "user_wait", null, null],
            ["minimax_code", "user_wait", null, null]
        ]
    );
    now += 1;
    tracker.observeNativeSession({ ...claude, event: "prompt", model: null });
    const id = nativeSessionIdentity(claude)!;
    assert.equal(tracker.getRecord(id)?.model, "fixture-model");
    assert.equal(tracker.getState(id), "active");
    tracker.observeNativeSession({ ...claude, event: "stop" });
    assert.equal(tracker.getState(id), "user_wait");
    tracker.observeNativeSession({ ...claude, event: "end" });
    assert.equal(tracker.getState(id), "finished");
    tracker.observeNativeSession({ ...claude, event: "stop" });
    assert.equal(tracker.getState(id), "finished");
    assert.equal(usage.listLiveSessions(now)?.identifiedSessionCount, 1);
    now += 100;
    assert.equal(usage.listLiveSessions(now)?.identifiedSessionCount, 0);
    tracker.observeNativeSession({ ...claude, event: "start" });
    assert.equal(usage.listLiveSessions(now)?.identifiedSessionCount, 1);
});

test("external ChatGPT tool activity is correlated across overlapping calls, isolated and TTL-bound", async () => {
    let now = 100;
    const tracker = createAgentActivityTracker({ now: () => now, ttlMs: 50 });
    const usage = new UsageTracker({ activityTracker: tracker });
    const events: string[] = [];
    const observer = createChatgptSessionObserver(async (observation) => {
        events.push(observation.event);
        tracker.observeNativeSession(nativeSessionObservationSchema.parse(observation));
    });
    const key = "a".repeat(24);
    const first = observer.begin(key)!;
    const second = observer.begin(key)!;
    const other = observer.begin("b".repeat(24))!;
    assert.equal(observer.begin("raw-private-identifier"), undefined);
    await setImmediate();
    assert.equal(first.sessionId, "native:chatgpt:" + key);
    assert.equal(second.sessionId, first.sessionId);
    assert.notEqual(other.sessionId, first.sessionId);
    const row = usage.listLiveSessions(now)?.identitiesObserved.find((candidate) => candidate.sessionId === first.sessionId);
    assert.equal(row?.provider, "opencli-chatgpt");
    assert.equal(row?.clientSurface, "chatgpt");
    assert.equal(row?.state, "active");
    assert.equal(row?.model, null);
    first.finish();
    first.finish();
    await setImmediate();
    assert.equal(tracker.getState(first.sessionId), "active");
    second.finish();
    await setImmediate();
    assert.equal(tracker.getState(first.sessionId), "user_wait");
    assert.equal(tracker.getState(other.sessionId), "active");
    other.finish();
    await setImmediate();
    assert.deepEqual(events, ["tool_start", "tool_start", "tool_stop", "tool_stop"]);
    now += 100;
    assert.equal(usage.listLiveSessions(now)?.identifiedSessionCount, 0);
    const resumed = observer.begin(key)!;
    await setImmediate();
    assert.equal(tracker.getState(resumed.sessionId), "active");
    resumed.finish();
    await setImmediate();
});

test("ChatGPT workspace observations preserve ordering, enrich overlapping calls, and follow explicit switches", async () => {
    const tracker = createAgentActivityTracker();
    const events: Array<[string, string | null]> = [];
    const observer = createChatgptSessionObserver(async (observation) => {
        const validated = nativeSessionObservationSchema.parse(observation);
        events.push([validated.event, validated.workspace]);
        tracker.observeNativeSession(validated);
    });
    const key = "c".repeat(24);
    const control = observer.begin(key)!;
    const admitted = observer.begin(key, "AutoDev")!;
    await setImmediate();
    assert.equal(tracker.getRecord(admitted.sessionId)?.workspace, "AutoDev");
    admitted.finish();
    control.finish();
    await setImmediate();
    const racing = observer.begin(key, "RacingGame")!;
    await setImmediate();
    assert.equal(racing.sessionId, admitted.sessionId);
    assert.equal(tracker.getRecord(racing.sessionId)?.workspace, "RacingGame");
    racing.finish();
    await setImmediate();
    const invalid = observer.begin("d".repeat(24), "/private/project")!;
    invalid.finish();
    await setImmediate();
    assert.deepEqual(events, [
        ["tool_start", null],
        ["tool_start", "AutoDev"],
        ["tool_stop", "AutoDev"],
        ["tool_start", "RacingGame"],
        ["tool_stop", "RacingGame"],
        ["tool_start", null],
        ["tool_stop", null]
    ]);
});

test("ChatGPT observations accept bounded workspace labels but not native lifecycle, model or raw paths", () => {
    const observation = {
        client: "chatgpt",
        sessionId: "a".repeat(24),
        event: "tool_start",
        model: null,
        workspace: null
    };
    assert.equal(nativeSessionObservationSchema.safeParse(observation).success, true);
    assert.equal(
        nativeSessionObservationSchema.safeParse({
            ...observation,
            workspace: "project"
        }).success,
        true
    );
    for (const override of [
        { event: "prompt" },
        { event: "end" },
        { model: "gpt-6" },
        { workspace: "/private/project" },
        { workspace: "x".repeat(129) },
        { sessionId: "raw" },
        { client: "claude_code" }
    ]) {
        assert.equal(nativeSessionObservationSchema.safeParse({ ...observation, ...override }).success, false);
    }
});
