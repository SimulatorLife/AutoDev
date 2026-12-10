import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { createAgentActivityTracker } from "../src/agents/agent-activity.ts";
import { RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

/**
A policy whose only eligible provider is the opencli ChatGPT site, so a turn
runs through the site transport without a provider process.
*/
function opencliOnlyPolicy(): RoutingPolicy {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} });
    for (const provider of policy.providerIds()) {
        policy.setProviderAssignment(provider, "subagent", {
            priority: "disabled",
            model: null
        });
        policy.setProviderAssignment(provider, "orchestrator", {
            priority: "disabled",
            model: null
        });
    }
    policy.setProviderAssignment("opencli-chatgpt", "subagent", {
        priority: 1,
        model: "opencli-chatgpt-balanced"
    });
    return policy;
}

async function waitFor(isSatisfied: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        if (isSatisfied()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(`Timed out waiting for ${what}.`);
}

test("a session AutoDev runs is live while its turn runs", async () => {
    const tracker = createAgentActivityTracker({ ttlMs: 60_000 });
    const release = Promise.withResolvers<void>();
    const manager = new XacpxSessionManager({
        policy: opencliOnlyPolicy(),
        activityTracker: tracker,
        opencliRunner: async () => {
            await release.promise;
            return { outputText: "done", exitCode: 0, conversationId: "chat-1", phases: null };
        }
    });
    const turn = manager.executeTurn({
        sessionId: "live-session-1",
        role: "worker",
        cwd: REPO_ROOT,
        systemPrompt: "Worker prompt",
        promptOrTask: "Implement the feature"
    });
    try {
        await waitFor(() => tracker.getState("live-session-1") === "active", "the session to become active");
        const live = tracker.listLiveSessions();
        assert.deepEqual(
            live.identitiesObserved.map((identity) => [identity.sessionId, identity.state]),
            [["live-session-1", "active"]]
        );

        release.resolve();
        await turn;
        // The session is pinned and alive: it waits for the next turn of the
        // client that started it.
        assert.equal(tracker.getState("live-session-1"), "user_wait");
        assert.equal(tracker.listLiveSessions().identifiedSessionCount, 1);

        await manager.closeSession("live-session-1");
        assert.equal(tracker.listLiveSessions().identifiedSessionCount, 0);
    } finally {
        release.resolve();
        try {
            await turn;
        } catch {
            // The turn's own failure is asserted where it happens; the cleanup
            // here must not replace it with a second failure.
        }
    }
});

test("a session records the client surface observed at its own ingress", async () => {
    const tracker = createAgentActivityTracker({ ttlMs: 60_000 });
    const manager = new XacpxSessionManager({
        policy: opencliOnlyPolicy(),
        activityTracker: tracker,
        opencliRunner: async () => ({
            outputText: "done",
            exitCode: 0,
            conversationId: "chat-2",
            phases: null
        })
    });
    await manager.executeTurn({
        sessionId: "surface-session-1",
        role: "worker",
        cwd: REPO_ROOT,
        systemPrompt: "Worker prompt",
        promptOrTask: "Implement the feature",
        clientSurface: "codex_cli"
    });
    try {
        assert.equal(tracker.getRecord("surface-session-1")?.clientSurface, "codex_cli");
        assert.deepEqual(
            tracker.listLiveSessions().identitiesObserved.map((identity) => identity.clientSurface),
            ["codex_cli"]
        );
    } finally {
        await manager.closeSession("surface-session-1");
    }
});

test("a delegated session inherits the client surface of the session that delegated it", async () => {
    const tracker = createAgentActivityTracker({ ttlMs: 60_000 });
    const manager = new XacpxSessionManager({
        policy: opencliOnlyPolicy(),
        activityTracker: tracker,
        opencliRunner: async () => ({
            outputText: "done",
            exitCode: 0,
            conversationId: "chat-4",
            phases: null
        })
    });
    await manager.executeTurn({
        sessionId: "parent-session-1",
        role: "worker",
        cwd: REPO_ROOT,
        systemPrompt: "Worker prompt",
        promptOrTask: "Implement the feature",
        clientSurface: "codex_cli"
    });
    await manager.executeTurn({
        sessionId: "child-session-1",
        role: "worker",
        cwd: REPO_ROOT,
        systemPrompt: "Worker prompt",
        promptOrTask: "Implement the feature",
        parentSessionId: "parent-session-1"
    });
    try {
        assert.equal(tracker.getRecord("child-session-1")?.clientSurface, "codex_cli");
        assert.equal(tracker.getRecord("child-session-1")?.origin, "subagent");
    } finally {
        await manager.closeSession("child-session-1");
        await manager.closeSession("parent-session-1");
    }
});

test("a delegated session serves the client that started the conversation", async () => {
    const tracker = createAgentActivityTracker({ ttlMs: 60_000 });
    const manager = new XacpxSessionManager({
        policy: opencliOnlyPolicy(),
        activityTracker: tracker,
        opencliRunner: async () => ({
            outputText: "done",
            exitCode: 0,
            conversationId: "chat-3",
            phases: null
        })
    });
    // The ChatGPT surface publishes its own coordinator session, so the client
    // that started the conversation is named without inferring it from the
    // provider that serves the turn.
    await manager.executeTurn({
        sessionId: "chatgpt-worker-1",
        role: "worker",
        cwd: REPO_ROOT,
        systemPrompt: "Worker prompt",
        promptOrTask: "Implement the feature",
        parentSessionId: "chatgpt:orchestrator:AutoDev"
    });
    try {
        const record = tracker.getRecord("chatgpt-worker-1");
        assert.equal(record?.clientSurface, "chatgpt");
        assert.equal(record?.origin, "subagent");
        assert.equal(record?.tag, "chatgpt:orchestrator:AutoDev");
    } finally {
        await manager.closeSession("chatgpt-worker-1");
    }
});
