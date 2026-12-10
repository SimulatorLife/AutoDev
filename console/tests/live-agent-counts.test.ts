import assert from "node:assert/strict";
import test from "node:test";

import type {
    AgentDefinition,
    ControlApiLiveAgentCounts,
    ControlApiModelsResponse,
    ControlApiProviderRecord,
    ControlApiProvidersResponse,
    ControlApiRuntimeResponse
} from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
    LIVE_COUNT_REFRESH_EVENT,
    LIVE_COUNT_REFRESH_INTERVAL_MS,
    registerLiveCountRefresh,
    startLiveCountRefresh
} from "../src/components/navigation/live-count-refresh.ts";
import { LiveCountRefresh } from "../src/components/navigation/LiveCountRefresh.ts";
import { AgentDetailView } from "../src/features/agents/AgentDetailView.ts";
import { AgentsView } from "../src/features/agents/AgentsView.ts";
import { liveAgentCount, liveAgentRoleBreakdown } from "../src/features/live-agent-count.ts";
import { providerUsageView } from "../src/features/providers/provider-usage/view.ts";
import { ProviderDetailView } from "../src/features/providers/ProviderDetailView.ts";
import { ProvidersView } from "../src/features/providers/ProvidersView.ts";

const NO_CONVERGENCE = {
    convergence: "not-observed" as const,
    desiredGeneration: null,
    observedGeneration: null,
    lastApplyAt: null,
    lastObservationAt: null,
    lastError: null,
    explanation: "Not observed."
};

const PROVIDER: ControlApiProviderRecord = {
    id: "provider-fixture",
    links: { usage: null, documentation: null },
    route: null,
    credential: { envKey: null, configured: false },
    disabled: false,
    roles: {
        orchestrator: {
            priority: "disabled",
            model: null,
            mutable: false,
            convergence: NO_CONVERGENCE
        },
        subagent: {
            priority: "disabled",
            model: null,
            mutable: false,
            convergence: NO_CONVERGENCE
        }
    },
    agentLimits: null,
    agentModels: [],
    models: [],
    priorities: [],
    orchestratorReasoningEffort: null,
    health: {
        cooldown: null,
        failureStreak: 0,
        probeFailureStreak: 0,
        lastCheck: null,
        inFlightRequests: 0,
        activeAgents: 99,
        attempts: 0,
        successes: 0,
        failures: 0,
        lastSuccessAt: null,
        lastFailure: null
    },
    reconciliation: {
        status: NO_CONVERGENCE,
        history: []
    }
};

const ACTIVE_COUNTS: ControlApiLiveAgentCounts = {
    count: 3,
    byRole: { "role-fixture": 2 },
    byProvider: { "provider-fixture": 2 },
    byModel: { "provider-fixture/model-fixture": 1 },
    byWorkspace: { "SimulatorLife/AutoDev": 1 },
    byProviderRole: { "provider-fixture": { worker: 1, orchestrator: 1 } },
    byModelRole: { "provider-fixture/model-fixture": { "role-fixture": 1 } },
    missingProvider: 1,
    missingModel: 2
};

function runtime(): ControlApiRuntimeResponse {
    return {
        schema: "autodev-control-runtime-v3",
        routerInstanceId: "router-fixture",
        lifecycle: {
            state: "ready",
            draining: false,
            changedAt: "2026-10-10T12:00:00.000Z",
            activeResponseRequests: 0
        },
        concurrency: {},
        inFlightRequestCount: 0,
        liveSessions: null,
        liveAgents: ACTIVE_COUNTS
    };
}

test("live-count lookup distinguishes unavailable data from observed zero", () => {
    assert.equal(liveAgentCount(null, "byModel", "provider/model"), "Not observed");
    assert.equal(
        liveAgentCount(
            {
                count: 0,
                byRole: {},
                byProvider: {},
                byModel: {},
                byWorkspace: {},
                byProviderRole: {},
                byModelRole: {},
                missingProvider: 0,
                missingModel: 0
            },
            "byModel",
            "provider/model"
        ),
        "0"
    );
    assert.equal(liveAgentCount(ACTIVE_COUNTS, "byModel", "provider-fixture/model-fixture"), "1");
});

test("agent, provider, and model views render counts from one Runtime projection", () => {
    const agent: AgentDefinition = {
        id: "agent-fixture",
        role: "role-fixture",
        kind: "leaf",
        readOnly: true,
        configured: true,
        valid: null,
        status: "configured",
        convergence: "not-observed",
        enablement: {
            kind: "observed",
            enabled: true,
            mutable: true,
            revision: "agent-revision-1"
        },
        primaryModel: "configured-model",
        models: [],
        providers: [],
        tools: [],
        toolNames: []
    };
    const agentsMarkup = renderToStaticMarkup(
        React.createElement(AgentsView, {
            executionContractObserved: true,
            agents: [agent],
            runtime: runtime()
        })
    );
    assert.match(agentsMarkup, /Active instances: 2/);
    // An Agent with no applied enablement change has nothing to reconcile,
    // which the convergence badge and summary say instead of "Not observed".
    assert.match(agentsMarkup, /No applied change/);
    assert.match(agentsMarkup, /0 of 0/);
    assert.match(agentsMarkup, /1 with no applied change/);
    assert.match(agentsMarkup, /Active Agent Instances/);
    assert.match(agentsMarkup, />3</);

    const agentDetailMarkup = renderToStaticMarkup(
        React.createElement(AgentDetailView, {
            agent,
            reconciliation: { status: NO_CONVERGENCE, history: [] },
            runtime: runtime()
        })
    );
    assert.match(agentDetailMarkup, /data-live-agent-role="role-fixture"/);
    assert.match(agentDetailMarkup, /Active instances<\/dt><dd[^>]*>2/);

    const model: ControlApiModelsResponse["models"][number] = {
        id: "model-fixture",
        provider: "provider-fixture",
        tiers: [],
        displayName: null,
        enablement: {
            enabled: true,
            mutable: true,
            convergence: {
                convergence: "not-observed",
                desiredGeneration: null,
                observedGeneration: null,
                lastApplyAt: null,
                lastObservationAt: null,
                lastError: null,
                explanation: "Not observed."
            }
        }
    };
    const providers: ControlApiProvidersResponse = {
        schema: "autodev-control-providers-v5",
        quotaAxi: null,
        orchestratorTier: "root",
        tiers: [],
        providers: [PROVIDER]
    };
    const models: ControlApiModelsResponse = {
        schema: "autodev-control-models-v2",
        source: "fixture",
        models: [model]
    };
    const modelsMarkup = renderToStaticMarkup(
        React.createElement(ProvidersView, {
            providers,
            models: { status: "available", data: models },
            modelDiscovery: {
                status: "unavailable",
                message: "Fixture not observed."
            },
            runtime: runtime(),
            activeTab: "models"
        })
    );
    assert.match(modelsMarkup, /data-live-agent-model="model-fixture"[^>]*>1</);

    const providerDetailMarkup = renderToStaticMarkup(
        React.createElement(ProviderDetailView, {
            usagePanel: providerUsageView({
                provider: PROVIDER,
                reading: { status: "not-observed" }
            }),
            provider: PROVIDER,
            tiers: [],
            orchestratorTier: "root",
            models: [],
            modelDiscovery: {
                status: "unavailable",
                message: "Fixture not observed."
            },
            runtime: runtime()
        })
    );
    assert.match(providerDetailMarkup, /data-live-agent-provider="provider-fixture"/);
    assert.match(providerDetailMarkup, /Active agents<\/dt><dd[^>]*><span title="1 Orchestrator\n1 Worker">2</);
});

test("live-count refresh schedules and clears a five-second server refresh", () => {
    let scheduled: (() => void) | undefined;
    let interval = 0;
    let cleared: unknown;
    const handle = {};
    const scheduler = {
        setInterval: (callback: () => void, delay: number) => {
            scheduled = callback;
            interval = delay;
            return handle;
        },
        clearInterval: (value: unknown) => {
            cleared = value;
        }
    } as unknown as Pick<typeof globalThis, "setInterval" | "clearInterval">;
    let refreshes = 0;
    const cleanup = startLiveCountRefresh(() => refreshes++, scheduler);
    assert.equal(interval, LIVE_COUNT_REFRESH_INTERVAL_MS);
    scheduled?.();
    assert.equal(refreshes, 1);
    cleanup();
    assert.equal(cleared, handle);

    const target = new EventTarget();
    let routerRefreshes = 0;
    const unregister = registerLiveCountRefresh(() => routerRefreshes++, target);
    target.dispatchEvent(new Event(LIVE_COUNT_REFRESH_EVENT));
    assert.equal(routerRefreshes, 1);
    unregister();
    target.dispatchEvent(new Event(LIVE_COUNT_REFRESH_EVENT));
    assert.equal(routerRefreshes, 1);

    // The refresh is the point, and it stays: the counts these views render are
    // the Runtime's live projection, and an operator watching a number change
    // needs it to change without pressing anything.
    //
    // What the Console removed was the sentence. It described the implementation
    // rather than the operator's task, and the Console had already removed it
    // from `/agents` while leaving it on the other four surfaces that carry live
    // counts -- so the same product said it on four of the five.
    const marker = renderToStaticMarkup(React.createElement(LiveCountRefresh));
    assert.equal(marker, "", "the live-count refresh owns an effect, not a sentence");
});

test("a live count's hover spells out the roles it is made of", () => {
    assert.equal(liveAgentRoleBreakdown(ACTIVE_COUNTS, "byProviderRole", "provider-fixture"), "1 Orchestrator\n1 Worker");
    assert.equal(
        liveAgentRoleBreakdown(
            {
                ...ACTIVE_COUNTS,
                byProviderRole: { p: { worker: 2, orchestrator: 1, unattributed: 1 } }
            },
            "byProviderRole",
            "p"
        ),
        "2 Worker\n1 Orchestrator\n1 Unattributed",
        "largest first, then by name"
    );
    // Nothing to break down: the count stays the hover text.
    assert.equal(liveAgentRoleBreakdown(null, "byProviderRole", "p"), undefined);
    assert.equal(liveAgentRoleBreakdown(ACTIVE_COUNTS, "byProviderRole", "idle-provider"), undefined);

    const providersMarkup = renderToStaticMarkup(
        React.createElement(ProvidersView, {
            providers: {
                schema: "autodev-control-providers-v5",
                quotaAxi: null,
                orchestratorTier: "root",
                tiers: [],
                providers: [PROVIDER]
            },
            models: { status: "unavailable", message: "Fixture not observed." },
            modelDiscovery: {
                status: "unavailable",
                message: "Fixture not observed."
            },
            runtime: runtime(),
            activeTab: "providers"
        })
    );
    assert.match(providersMarkup, /<td[^>]*title="1 Orchestrator\n1 Worker"[^>]*><span[^>]*data-live-agent-provider="provider-fixture"[^>]*>2</);
});
