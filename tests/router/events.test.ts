import assert from "node:assert/strict";
import test from "node:test";

import { classifyProviderFailure, type RouterEvent, RouterEventRecorder } from "@simulatorlife/autodev-runtime/router/events";
import { activitySubjectFor } from "@simulatorlife/autodev-runtime/router/proxy";
import { CONFIGURED_SMART_MODEL } from "@simulatorlife/autodev-runtime/router/routing-state";
import { UsageTracker } from "@simulatorlife/autodev-runtime/router/usage";

test("classifyProviderFailure accurately classifies status codes and error bodies", () => {
    // A bridge whose account is signed out says so in a typed body; its message
    // may mention availability, and is still a sign-in, streamed or not.
    const signIn = JSON.stringify({
        error: {
            type: "authentication_error",
            code: "sign_in_required",
            message: "The Gemini app is not available to this account"
        }
    });
    assert.equal(classifyProviderFailure(401, signIn), "sign_in_required");
    assert.equal(classifyProviderFailure(200, signIn), "sign_in_required");
    assert.equal(classifyProviderFailure(429, "too many requests"), "throttled");
    assert.equal(classifyProviderFailure(429, "session limit reached"), "session_limit");
    assert.equal(classifyProviderFailure(429, "quota exhausted"), "quota_exhausted");
    assert.equal(classifyProviderFailure(502, "You've hit your weekly limit"), "throttled");
    assert.equal(classifyProviderFailure(503, "high demand"), "capacity");
    assert.equal(classifyProviderFailure(400, "quota exhausted"), "quota_exhausted");
    assert.equal(classifyProviderFailure(400, "provider usage limit reached"), "quota_exhausted");
    assert.equal(classifyProviderFailure(401, "unauthorized"), "authentication");
    assert.equal(classifyProviderFailure(403, "forbidden"), "authentication");
    assert.equal(classifyProviderFailure(408, "request timed out"), "timeout");
    assert.equal(classifyProviderFailure(502, "bad gateway"), "unavailable");
    assert.equal(classifyProviderFailure(503, "temporarily unavailable"), "unavailable");
    assert.equal(classifyProviderFailure(504, "gateway error"), "unavailable");
    assert.equal(classifyProviderFailure(504, "gateway timeout"), "timeout");
    assert.equal(classifyProviderFailure(404, "unknown model gpt-9"), "invalid_model");
    assert.equal(classifyProviderFailure(500, "internal server error"), "upstream_error");
    assert.equal(
        classifyProviderFailure(
            400,
            '{"error":{"message":"invalid params, context window exceeds limit (2013)","type":"invalid_request_error","code":"invalid_request_error"}}'
        ),
        "unsupported_request"
    );
    assert.equal(
        classifyProviderFailure(
            400,
            '{"error":{"message":"This model\'s maximum context length is 204800 tokens.","code":"context_length_exceeded"}}'
        ),
        "unsupported_request"
    );
    assert.equal(classifyProviderFailure(400, '{"error":{"message":"prompt is too long: 215000 tokens > 200000 maximum"}}'), "unsupported_request");
    assert.equal(classifyProviderFailure(400, "malformed request body"), "request_error");
});

test("RouterEventRecorder records events and maintains ring buffer", () => {
    const logged: RouterEvent[] = [];
    const listenerEvents: RouterEvent[] = [];

    const recorder = new RouterEventRecorder({
        maxRecentEvents: 3,
        routerInstanceId: "test-router-id",
        logger: (event) => {
            logged.push(event);
        },
        onEvent: (event) => {
            listenerEvents.push(event);
        }
    });

    const event1 = recorder.record({
        phase: "selected",
        requestId: "req-1",
        provider: "claude",
        model: "sonnet",
        role: "worker",
        workspace: { key: "SimulatorLife/AutoDev", cwd: "/Users/henrykirk/AutoDev" }
    });

    assert.equal(event1.schema, "autodev-router-event-v1");
    assert.equal(event1.routerInstanceId, "test-router-id");
    assert.equal(event1.requestId, "req-1");
    assert.equal(event1.workspace, "SimulatorLife/AutoDev");
    assert.equal(event1.cwd, "/Users/henrykirk/AutoDev");
    assert.equal(logged.length, 1);
    assert.equal(listenerEvents.length, 1);

    // String workspace
    recorder.record({
        phase: "selected",
        requestId: "req-2",
        workspace: "SimulatorLife/AutoDev"
    });

    recorder.record({ phase: "selected", requestId: "req-3" });
    assert.equal(recorder.length, 3);

    // 4th event pushes out the first
    recorder.record({ phase: "result", requestId: "req-4" });
    assert.equal(recorder.length, 3);

    const recent = recorder.getRecentEvents();
    assert.equal(recent.length, 3);
    assert.equal(recent[0]?.requestId, "req-2");
    assert.equal(recent[1]?.requestId, "req-3");
    assert.equal(recent[2]?.requestId, "req-4");

    const reversed = recorder.getRecentEvents(true);
    assert.equal(reversed[0]?.requestId, "req-4");
    assert.equal(reversed[1]?.requestId, "req-3");
    assert.equal(reversed[2]?.requestId, "req-2");
});

test("RouterEventRecorder clear and restore handle persistence serialization", () => {
    const recorder = new RouterEventRecorder({
        maxRecentEvents: 2,
        logger: null
    });

    recorder.record({ phase: "selected", requestId: "old-1" });
    recorder.record({ phase: "selected", requestId: "old-2" });
    assert.equal(recorder.length, 2);

    recorder.clear();
    assert.equal(recorder.length, 0);

    recorder.restore([
        { schema: "autodev-router-event-v1", requestId: "restored-1" },
        { schema: "autodev-router-event-v1", requestId: "restored-2" },
        { schema: "autodev-router-event-v1", requestId: "restored-3" }
    ]);

    // Capped to maxRecentEvents = 2
    assert.equal(recorder.length, 2);
    const recent = recorder.getRecentEvents();
    assert.equal(recent[0]?.requestId, "restored-2");
    assert.equal(recent[1]?.requestId, "restored-3");
});

test("RouterEventRecorder derives an orchestrator role from an orchestrator origin, never from the provider", () => {
    const origins: Array<string | null> = [];
    const recorder = new RouterEventRecorder({
        logger: null,
        resolveOrigin: (role) => (role === "orchestrator" ? "orchestrator" : role ? "subagent" : "direct"),
        onEvent: (event) => {
            origins.push(event.origin);
        }
    });

    // A roleless Codex request is not the orchestrator by virtue of its provider.
    const roleless = recorder.record({
        phase: "selected",
        requestId: "req-codex",
        requestedModel: CONFIGURED_SMART_MODEL,
        provider: "codex",
        model: CONFIGURED_SMART_MODEL
    });
    assert.equal(roleless.role, null);
    assert.equal(roleless.origin, "direct");
    // A caller that knows the request is the root says so with its origin.
    const root = recorder.record({
        phase: "selected",
        requestId: "req-root",
        origin: "orchestrator",
        requestedModel: "sonnet",
        provider: "claude",
        model: "sonnet"
    });
    assert.equal(root.role, "orchestrator");
    assert.equal(root.origin, "orchestrator");
    assert.deepEqual(origins, ["direct", "orchestrator"]);
});

test("request events retain the raw thread and canonical activity subject", () => {
    // Without it, per-thread diagnostics could only guess by model and time
    // window, and concurrent threads on the same role interleaved.
    const recorder = new RouterEventRecorder({ logger: null });
    const session = {
        key: "root-session",
        scope: "identified",
        thread: "child-thread"
    };
    const activitySubject = activitySubjectFor("req-child", session);
    assert.equal(activitySubject, "thread:child-thread");
    recorder.noteRequestIdentity("req-child", session.thread, activitySubject);

    const selected = recorder.record({
        phase: "selected",
        requestId: "req-child"
    });
    assert.equal(selected.thread, "child-thread");
    assert.equal(selected.activitySubject, activitySubject);

    const result = recorder.record({
        phase: "result",
        requestId: "req-child",
        outcome: "success"
    });
    assert.equal(result.thread, "child-thread");
    assert.equal(result.activitySubject, activitySubject);
    assert.equal(recorder.record({ phase: "selected", requestId: "req-anonymous" }).thread, null);
    recorder.noteRequestIdentity("req-none", null, "req:req-none");
    assert.equal(recorder.record({ phase: "selected", requestId: "req-none" }).thread, null);
    assert.equal(recorder.record({ phase: "selected", requestId: "req-none" }).activitySubject, "req:req-none");
});

test("active route usage keys subagent events by the same canonical subject as the live-agent tracker", () => {
    const usageTracker = new UsageTracker();
    const session = {
        key: "root-session",
        scope: "identified",
        thread: "child-thread"
    };
    const subject = activitySubjectFor("req-child", session);
    const recorder = new RouterEventRecorder({
        logger: null,
        onEvent: (event) => {
            if (!event.requestId || !event.provider || !event.model) return;
            usageTracker.recordUsageEvent({
                phase: event.phase,
                requestId: event.requestId,
                ...(event.activitySubject && { subject: event.activitySubject }),
                provider: event.provider,
                model: event.model,
                role: event.role,
                ...(event.outcome && { outcome: event.outcome }),
                elapsedMs: event.elapsedMs,
                toolCalls: event.toolCalls,
                timestamp: event.timestamp
            });
        }
    });
    recorder.noteRequestIdentity("req-child", session.thread, subject);
    recorder.record({
        phase: "selected",
        requestId: "req-child",
        provider: "claude",
        model: "sonnet",
        role: "worker"
    });
    recorder.record({
        phase: "result",
        requestId: "req-child",
        provider: "claude",
        model: "sonnet",
        role: "worker",
        outcome: "success",
        elapsedMs: 10,
        toolCalls: 3
    });

    const active = usageTracker.activeUsageSnapshot([subject]);
    assert.equal(active.totals.attempts, 1);
    assert.equal(active.totals.successes, 1);
    assert.equal(active.totals.toolCalls, 3);
});
