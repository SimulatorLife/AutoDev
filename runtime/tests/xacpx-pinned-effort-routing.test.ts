import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { temporaryDirectory } from "./support/temporary-directory.ts";

test("XACPX refuses a pinned exact model when its catalog later rejects the inherited effort", async (t) => {
    const repositoryRoot = temporaryDirectory(t, "autodev-pinned-effort-catalog-");
    const previousRepositoryRoot = process.env.AUTODEV_REPO_ROOT;
    const previousConfigFile = process.env.CODEX_ROUTER_CONFIG_FILE;
    process.env.AUTODEV_REPO_ROOT = repositoryRoot;
    process.env.CODEX_ROUTER_CONFIG_FILE = path.resolve(import.meta.dirname, "../../config/providers.jsonc");

    try {
        const { COOLDOWNS } = await import("../src/router/cooldown/index.ts");
        const { RoutingPolicy } = await import("../src/router/routing.ts");
        const { ROUTING_POLICY } = await import("../src/router/routing-state.ts");
        const { XacpxSessionManager } = await import("../src/xacpx/manager.ts");
        const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, {
            environment: {},
            runtime: { quotaExclusion: () => null, cooldown: () => null }
        });

        for (const provider of policy.providerIds()) {
            policy.setProviderAssignment(provider, "subagent", { priority: "disabled", model: null });
        }
        policy.setDiscoveredProviderModels("minimax", [{ id: "MiniMax-M3", displayName: "MiniMax M3", routeability: { status: "supported" } }], {
            status: "observed"
        });
        policy.setProviderAssignment("minimax", "subagent", {
            priority: 1,
            model: "MiniMax-M3",
            reasoningEffort: "low"
        });

        ensureLocalAdmission(process.env.CODEX_HOME!);
        const request = {
            sessionId: "pinned-effort-catalog-change",
            parentSessionId: "coordinator",
            role: "worker",
            cwd: path.resolve(import.meta.dirname, "../.."),
            systemPrompt: "Worker",
            promptOrTask: "Never submit",
            routingConstraint: { provider: "minimax", model: "MiniMax-M3" }
        } as const;
        let launches = 0;
        const manager = new XacpxSessionManager({
            policy,
            acpTransportFactory: () => {
                launches += 1;
                throw new Error("The rejected allocation must not reach any executor.");
            }
        });
        try {
            const initialPlan = manager.planDispatch(request);
            assert.equal(initialPlan.kind, "acp");
            assert.equal(initialPlan.session.provider, "minimax");
            assert.equal(initialPlan.session.model, "MiniMax-M3");
            assert.equal(initialPlan.session.reasoningEffort, "low");

            const catalogDirectory = path.join(repositoryRoot, "config", "catalogs");
            mkdirSync(catalogDirectory, { recursive: true });
            writeFileSync(
                path.join(catalogDirectory, "minimax-model-catalog.json"),
                JSON.stringify({
                    models: [
                        {
                            slug: "MiniMax-M3",
                            display_name: "MiniMax M3",
                            default_reasoning_level: "high",
                            supported_reasoning_levels: [{ effort: "high" }]
                        }
                    ]
                }),
                "utf8"
            );

            const before = COOLDOWNS.persistedEntries();
            await assert.rejects(manager.executeTurn(request), /does not support configured reasoning effort 'low'/u);
            assert.equal(launches, 0);
            assert.deepEqual(COOLDOWNS.persistedEntries(), before);
            const blocked = policy
                .allocationRoleVerdict("worker", { provider: "minimax", model: "MiniMax-M3" })
                .candidates.find((candidate) => candidate.provider === "minimax");
            assert.equal(blocked?.reason, "reasoning_effort_unsupported");
            assert.match(blocked?.detail ?? "", /does not support configured reasoning effort 'low'/u);

            // An explicit AUTODEV_REPO_ROOT in options.environment is honored independently of process.env.
            const explicitRoot = temporaryDirectory(t, "autodev-explicit-effort-catalog-");
            const explicitPolicy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, {
                environment: { AUTODEV_REPO_ROOT: explicitRoot },
                runtime: { quotaExclusion: () => null, cooldown: () => null }
            });
            explicitPolicy.setDiscoveredProviderModels(
                "minimax",
                [{ id: "MiniMax-M3", displayName: "MiniMax M3", routeability: { status: "supported" } }],
                { status: "observed" }
            );
            explicitPolicy.setProviderAssignment("minimax", "subagent", { priority: 1, model: "MiniMax-M3", reasoningEffort: "low" });
            assert.equal(explicitPolicy.allocationBlocker({ provider: "minimax", model: "MiniMax-M3", reasoningEffort: "low" }), null);
        } finally {
            await manager.closeAllSessions();
        }
    } finally {
        if (previousRepositoryRoot === undefined) delete process.env.AUTODEV_REPO_ROOT;
        else process.env.AUTODEV_REPO_ROOT = previousRepositoryRoot;
        if (previousConfigFile === undefined) delete process.env.CODEX_ROUTER_CONFIG_FILE;
        else process.env.CODEX_ROUTER_CONFIG_FILE = previousConfigFile;
    }
});
