import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { RoutingPolicy } from "@simulatorlife/autodev-runtime/router/routing";
import { ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";

function mulberry32(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d_2b_79_f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
}

const SEED = 0xc0_ff_ee;

describe("provider selection order", () => {
    test("fresh policy places all registered providers in one neutral equal-priority band", () => {
        const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile);
        const subagentGroups = policy.effectiveProviderGroups("subagent");
        assert.equal(subagentGroups.length, 1);
        assert.deepEqual(subagentGroups[0], policy.providerIds());

        const orchestratorGroups = policy.effectiveProviderGroups("orchestrator");
        assert.equal(orchestratorGroups.length, 1);
        assert.deepEqual(orchestratorGroups[0], policy.providerIds());
    });

    test("providerPriority is deterministic under a fixed seed and respects operator priority bands", () => {
        const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile);
        for (const provider of policy.providerIds()) {
            policy.setProviderAssignment(provider, "orchestrator", { priority: "disabled", model: null });
        }
        policy.setProviderAssignment("codex", "orchestrator", { priority: 1, model: null });
        policy.setProviderAssignment("claude", "orchestrator", { priority: 2, model: null });
        policy.setProviderAssignment("antigravity-claude-gpt", "orchestrator", { priority: 2, model: null });
        policy.setProviderAssignment("antigravity-gemini", "orchestrator", { priority: 3, model: null });

        for (let seed = 1; seed <= 16; seed += 1) {
            const order = policy.providerPriority("orchestrator", mulberry32(seed));
            assert.equal(order[0], "codex");
            assert.deepEqual(new Set(order.slice(1, 3)), new Set(["claude", "antigravity-claude-gpt"]));
            assert.deepEqual(order.slice(3), ["antigravity-gemini"]);
        }
    });

    test("scopeCandidates and roleCandidates preserve providerPriority order under the same seed", () => {
        const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile);
        const sampleModels: Record<string, string> = {
            claude: "claude-sonnet-5-5",
            codex: "gpt-6-luna",
            minimax: "MiniMax-M3",
            "antigravity-gemini": "gemini-3.8-flash-medium",
            "antigravity-claude-gpt": "claude-sonnet-5-5-medium",
            copilot: "copilot",
            lattice: "lattice-auto",
            "opencli-chatgpt": "opencli-chatgpt-balanced",
            "opencli-gemini": "opencli-gemini-4-hydrogen"
        };
        for (const [provider, id] of Object.entries(sampleModels)) {
            policy.setDiscoveredProviderModels(provider, [{ id, displayName: id, routeability: { status: "supported" } }], { status: "observed" });
        }

        const priorityRandom = mulberry32(SEED);
        const scopeRandom = mulberry32(SEED);
        const roleRandom = mulberry32(SEED);
        for (let index = 0; index < 4; index += 1) {
            const priority = policy.providerPriority("subagent", priorityRandom);
            const scope = policy.scopeCandidates("subagent", scopeRandom);
            const role = policy.roleCandidates("default", roleRandom);
            assert.deepEqual(
                scope.map((candidate) => candidate.provider),
                priority
            );
            assert.deepEqual(
                role.map((candidate) => candidate.provider),
                priority
            );
        }
    });
});
