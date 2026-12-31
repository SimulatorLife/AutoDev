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
    explanation: "Unknown."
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
    occupiedAgentSlots: 0,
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
    assert.equal(liveAgentCount(null, "byModel", "provider/model"), "Unknown");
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
    assert.match(agentsMarkup, /Active instances: <span[^>]*data-live-count-state="observed"[^>]*>2</);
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
    assert.match(agentDetailMarkup, /Active instances<\/dt><dd[^>]*><span[^>]*data-live-count-state="observed"[^>]*>2</);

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
                explanation: "Unknown."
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
    assert.match(providerDetailMarkup, /Active agents<\/dt><dd[^>]*><span[^>]*title="1 Orchestrator\n1 Worker"[^>]*>2</);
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
    // The hover breakdown belongs to the live count itself: a title on the cell
    // would keep the roles it spelled out while the count underneath it moved.
    assert.match(providersMarkup, /<span[^>]*data-live-agent-provider="provider-fixture"[^>]*title="1 Orchestrator\n1 Worker"[^>]*>2</);
});
