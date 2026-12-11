import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";

import { CONTROL_API_CONTRACT } from "@simulatorlife/autodev-core";

import { createAgentActivityTracker } from "../src/agents/agent-activity.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { setControlApiLiveSessionsSource } from "../src/control-api/live-agent-source.ts";
import { UsageTracker } from "../src/router/usage.ts";
import { responseBody, responseRecorder } from "./support/control-api-harness.ts";

const SERVICE_TOKEN = "s".repeat(64);

function authenticatedRequest(): IncomingMessage {
    return Object.assign(Readable.from([]), {
        method: "GET",
        url: "/control/operations/get-runtime-status",
        headers: {
            host: "127.0.0.1",
            authorization: `Bearer ${SERVICE_TOKEN}`,
            "x-autodev-actor": "runtime-session-test"
        }
    }) as unknown as IncomingMessage;
}

async function readRuntime(): Promise<Record<string, unknown> | null> {
    const response = responseRecorder();
    await didHandleControlApiRequest(authenticatedRequest(), response, "/control/operations/get-runtime-status");
    assert.equal(response.statusCode, 200);
    const envelope = responseBody(response);
    assert.equal(envelope?.ok, true);
    return (envelope?.data as Record<string, unknown> | undefined) ?? null;
}

test("runtime distinguishes unavailable session evidence from an observed empty list", async () => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_OPERATORS = "runtime-session-test";
    setControlApiLiveSessionsSource(null);
    try {
        const unavailable = await readRuntime();
        assert.equal(unavailable?.schema, "autodev-control-runtime-v3");
        assert.equal(unavailable?.liveSessions, null);

        setControlApiLiveSessionsSource(() => ({
            identitiesObserved: [],
            identifiedSessionCount: 0,
            partial: false,
            unattributedLiveActivityCount: 0
        }));
        const observedEmpty = await readRuntime();
        assert.deepEqual(observedEmpty?.liveSessions, {
            identitiesObserved: [],
            identifiedSessionCount: 0,
            partial: false,
            unattributedLiveActivityCount: 0
        });
        // `liveSessions` arrived in contract v31.
        assert.ok(CONTROL_API_CONTRACT.version >= 37);
    } finally {
        setControlApiLiveSessionsSource(null);
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
    }
});

test("runtime publishes explicit distinct tracker session identities and unattributed activity", async () => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_OPERATORS = "runtime-session-test";
    const tracker = createAgentActivityTracker({ now: () => 10 });
    const usage = new UsageTracker({ activityTracker: tracker });
    usage.noteSessionClientSurface("session-a", "codex_desktop");
    // First observed wins: a subsequent request from another surface does not overwrite.
    usage.noteSessionClientSurface("session-a", "codex_cli");
    tracker.beginRequest("request-subject-a", {
        requestId: "request-a",
        sessionId: "session-a",
        provider: "provider-z",
        model: "model-x",
        role: "worker",
        timestamp: 10
    });
    tracker.beginRequest("bridge-subject-b", {
        kind: "bridge_subagent",
        requestId: "request-b",
        sessionId: "session-a",
        timestamp: 20
    });
    tracker.beginRequest("anonymous-subject", {
        requestId: "request-c",
        tag: "session-from-tag-is-not-used",
        timestamp: 30
    });
    assert.equal(tracker.getRecord("request-subject-a")?.provider, "provider-z");
    assert.deepEqual(tracker.listLiveSessions(30).identitiesObserved[0], {
        sessionId: "session-a",
        state: "active",
        lastActivityAt: 20,
        provider: "provider-z",
        model: "model-x",
        role: "worker",
        // The client surface is noted on the usage tracker, not the activity
        // records, so the bare tracker reports it as unobserved.
        clientSurface: null
    });
    setControlApiLiveSessionsSource((now) => usage.listLiveSessions(now)!);
    try {
        const runtime = await readRuntime();
        assert.deepEqual(runtime?.liveSessions, {
            identitiesObserved: [
                {
                    sessionId: "session-a",
                    state: "active",
                    lastActivityAt: 20,
                    provider: "provider-z",
                    model: "model-x",
                    role: "worker",
                    clientSurface: "codex_desktop"
                }
            ],
            identifiedSessionCount: 1,
            partial: false,
            unattributedLiveActivityCount: 1
        });
    } finally {
        setControlApiLiveSessionsSource(null);
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
    }
});
