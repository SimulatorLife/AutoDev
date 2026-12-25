import assert from "node:assert/strict";
import test from "node:test";

import { parseRouterRuntimeStatus } from "@simulatorlife/autodev-runtime/router/status";

test("router runtime status selects operational fields and excludes history", () => {
    const status = parseRouterRuntimeStatus({
        schema: "autodev-router-status-v2",
        router: "codex-model-router",
        pid: 12,
        routerInstanceId: "router-1",
        startedAt: "2026-09-30T00:00:00.000Z",
        routing: {
            enabledOrchestratorProviders: ["openai"],
            providerGroups: { normal: [["openai"]] },
            internalHistory: ["hidden"]
        },
        limits: { providerCooldownMs: 1000 },
        providers: {
            openai: {
                status: "ready",
                active: 1,
                attempts: 20,
                failures: 2,
                lastFailure: { class: "rate_limit", status: 429 }
            }
        },
        concurrency: { activeSessions: 2, denials: 1, internalHistory: ["hidden"] },
        inFlightRequests: { openai: 1 },
        liveActivity: 3,
        agents: { canonicalLiveCount: 3 },
        usage: { byWorkspace: { private: { requests: 1 } } },
        codexTelemetry: { tokens: { total: 100 } },
        recentEvents: [{ requestId: "private" }],
        liveFeed: [{ prompt: "private" }],
        telemetryPersistence: { path: "/private/path" },
        subagents: { recent: [{ thread: "private" }] },
        spawnFailures: { total: 8 },
        codexState: { recentThreads: ["private"] }
    });

    assert.deepEqual(status, {
        schema: "autodev-router-status-v2",
        router: "codex-model-router",
        pid: 12,
        routerInstanceId: "router-1",
        startedAt: "2026-09-30T00:00:00.000Z",
        routing: {
            enabledOrchestratorProviders: ["openai"],
            providerGroups: { normal: [["openai"]] }
        },
        limits: { providerCooldownMs: 1000 },
        providers: {
            openai: {
                status: "ready",
                active: 1,
                lastFailure: { class: "rate_limit", status: 429 }
            }
        },
        concurrency: { activeSessions: 2, denials: 1 },
        inFlightRequests: { openai: 1 },
        liveActivity: 3,
        agents: { canonicalLiveCount: 3 }
    });
});

test("router runtime status rejects non-object responses", () => {
    assert.throws(() => parseRouterRuntimeStatus(null), /must be a JSON object/);
    assert.throws(() => parseRouterRuntimeStatus([]), /must be a JSON object/);
});

test("router runtime status retains API errors for failed HTTP responses", () => {
    assert.deepEqual(
        parseRouterRuntimeStatus({
            error: { message: "unavailable", code: "down", path: "/private" }
        }),
        { error: { message: "unavailable", code: "down" } }
    );
});

test("router status preserves observed null and absent provider failures and concurrency denials", () => {
    const providers = {
        healthy: { lastFailure: null },
        transportError: { lastFailure: { class: "timeout", status: null } },
        unclassified: { lastFailure: { class: null, status: null } },
        httpError: { lastFailure: { class: "quota_exhausted", status: 429 } },
        unobserved: { lastFailure: { class: "unavailable" } }
    };
    assert.deepEqual(parseRouterRuntimeStatus({ providers, concurrency: { denials: 0, lastDenial: null } }), {
        providers,
        concurrency: { denials: 0, lastDenial: null }
    });
    const lastDenial = { reason: "session_limit", timestamp: "2026-12-24T00:00:00.000Z", sessionKey: "session-a" };
    assert.deepEqual(parseRouterRuntimeStatus({ concurrency: { denials: 1, lastDenial } }), {
        concurrency: { denials: 1, lastDenial }
    });
    assert.deepEqual(parseRouterRuntimeStatus({ concurrency: { denials: 0 } }), { concurrency: { denials: 0 } });
});

test("router status rejects malformed provider failure and concurrency denial values", () => {
    for (const lastFailure of [{ status: "429" }, { status: false }, { status: [] }, { class: 123 }]) {
        assert.throws(() => parseRouterRuntimeStatus({ providers: { example: { lastFailure } } }), /Invalid input/u);
    }
    for (const lastDenial of ["unknown", 0, [], { reason: 42 }]) {
        assert.throws(() => parseRouterRuntimeStatus({ concurrency: { lastDenial } }), /Invalid input/u);
    }
});
