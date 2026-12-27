import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { COOLDOWNS } from "../src/router/cooldown/index.ts";
import { RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";

test("an incompatible exact requested model never launches an executor or cools the provider", async () => {
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, {
        environment: {},
        runtime: { quotaExclusion: () => null, cooldown: () => null }
    });
    const provider = "minimax";
    const assigned = "MiniMax-M3.1-Flash";
    const requested = "MiniMax-M3";
    policy.setDiscoveredProviderModels(
        provider,
        [assigned, requested].map((id) => ({ id, displayName: id, routeability: { status: "supported" } })),
        { status: "observed" }
    );
    policy.setProviderAssignment(provider, "subagent", { priority: 1, model: assigned, reasoningEffort: "low" });
    // Another role-capable provider remains available, but the explicit
    // provider/model constraint must not silently switch to it.
    policy.setProviderAssignment("claude", "subagent", { priority: 2, model: "sonnet" });
    policy.setDiscoveredProviderModels("claude", [{ id: "sonnet", displayName: "Sonnet", routeability: { status: "supported" } }], {
        status: "observed"
    });
    const before = COOLDOWNS.persistedEntries();
    let launches = 0;
    const manager = new XacpxSessionManager({
        policy,
        acpTransportFactory: () => {
            launches += 1;
            throw new Error("The rejected allocation must not reach any executor.");
        }
    });
    try {
        await assert.rejects(
            manager.executeTurn({
                sessionId: "incompatible-exact-effort",
                parentSessionId: "coordinator",
                role: "worker",
                cwd: path.resolve(import.meta.dirname, "../.."),
                systemPrompt: "Worker",
                promptOrTask: "Never submit",
                routingConstraint: { provider, model: requested }
            }),
            /does not support configured reasoning effort 'low'/u
        );
        assert.equal(launches, 0);
        assert.deepEqual(COOLDOWNS.persistedEntries(), before);
    } finally {
        await manager.closeAllSessions();
    }
});
