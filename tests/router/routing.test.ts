import assert from "node:assert/strict";
import test from "node:test";

import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { ManagedTurnReservations } from "@simulatorlife/autodev-core";
import { ProviderCooldowns } from "@simulatorlife/autodev-runtime/router/cooldown";
import {
    AllocationAttemptRejected,
    AllocationUnavailableError,
    RoutingPolicy,
    type RoutingRuntime,
    validateRoutingConfig
} from "@simulatorlife/autodev-runtime/router/routing";
import { ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";
import { getFinishedSpans, resetTelemetryExporter, setTelemetryExporter } from "@simulatorlife/autodev-runtime/router/telemetry";

import { useNonDelegatingContract } from "./non-delegating-contract.ts";

const DISABLED_ASSIGNMENT = { priority: "disabled" as const, model: null };
const STRING_COLLATOR = new Intl.Collator("en");
setTelemetryExporter(new InMemorySpanExporter());
const MINIMAX_TEST_MODEL = "MiniMax-test-model";
const CLAUDE_DEFAULT_TEST_MODEL = "claude-default-test-model";
const CLAUDE_SMART_TEST_MODEL = "claude-smart-test-model";
const GENERIC_COOLDOWN = {
    until: Date.parse("2999-01-01T00:00:00.000Z"),
    kind: "transient" as const,
    failureClass: "timeout",
    resetsAt: null,
    since: 0
};
const MINIMAX_DEFAULT_TEST_MODEL = "MiniMax-default-test-model";

function seeded(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d_2b_79_f5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
    };
}

/**
The distinct providers a candidate list names, in the order the policy ranked them.
*/
function distinctProviders(candidates: readonly { readonly provider: string }[]): string[] {
    return [...new Set(candidates.map(({ provider }) => provider))];
}

test("typed routing policy resolves aliases, discovered models, and credentials", () => {
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile);
    policy.setDiscoveredProviderModels("minimax", [{ id: MINIMAX_TEST_MODEL, displayName: "MiniMax Test", routeability: { status: "supported" } }], {
        status: "observed"
    });
    assert.equal(policy.roleForModel("autodev/explorer"), "explorer");
    assert.equal(policy.roleForModel("gpt-6-luna"), null);
    assert.equal(policy.isModelAvailableForProvider("minimax", MINIMAX_TEST_MODEL), true);
    assert.ok(policy.providerIds().every((provider) => !policy.isModelAvailableForProvider(provider, "unknown-model")));
    assert.equal(policy.providerRoute("unknown-provider"), null);
    const minimaxRoute = policy.providerRoute("minimax");
    assert.equal(
        policy.routeCredentialAvailable(minimaxRoute, {
            MINIMAX_API_KEY: "key"
        }),
        true
    );
    assert.equal(policy.routeCredentialAvailable(minimaxRoute, {}), false);
});

test("providers can serve the same model ID and retain independent routes and enablement", () => {
    const config = structuredClone(ROUTING_POLICY.config);
    const sharedModel = "shared-fixture-model";
    const providers = ["codex", "claude"] as const;

    const policy = new RoutingPolicy(
        validateRoutingConfig({ providers: { codex: config.providers.codex!, claude: config.providers.claude! } }),
        "providers.jsonc",
        {}
    );
    policy.setProviderAssignment("codex", "subagent", { priority: 1, model: sharedModel });
    policy.setProviderAssignment("claude", "subagent", { priority: 2, model: sharedModel });
    for (const provider of providers) {
        policy.setDiscoveredProviderModels(provider, [{ id: sharedModel, displayName: sharedModel, routeability: { status: "supported" } }], {
            status: "observed"
        });
    }

    assert.deepEqual(
        policy.scopeCandidates("subagent").map(({ provider, model, baseUrl }) => ({
            provider,
            model,
            baseUrl
        })),
        providers.map((provider) => ({
            provider,
            model: sharedModel,
            baseUrl: config.providers[provider]?.baseUrl
        }))
    );

    policy.setModelEnabled("codex", sharedModel, false);
    assert.deepEqual(
        policy.scopeCandidates("subagent").map(({ provider }) => provider),
        ["claude"]
    );
});

test("provider IDs unify configured providers and route-only providers for discovery", () => {
    const expected = [...new Set([...Object.keys(ROUTING_POLICY.config.providers), ...ROUTING_POLICY.routes.map((route) => route.provider)])].sort(
        new Intl.Collator().compare
    );
    assert.deepEqual(ROUTING_POLICY.providerIds(), expected);
    assert.equal(new Set(ROUTING_POLICY.providerIds()).size, expected.length, "the provider inventory must contain each identifier once");
});

test("MiniMax discovered models are reachable for the smart role", () => {
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile);
    policy.setDiscoveredProviderModels("minimax", [{ id: MINIMAX_TEST_MODEL, displayName: null, routeability: { status: "supported" } }], {
        status: "observed"
    });
    const candidate = policy.roleCandidates("smart", seeded(1)).find(({ provider }) => provider === "minimax");
    assert.ok(candidate);
    assert.equal(candidate.model, MINIMAX_TEST_MODEL);
});

test("typed routing validation rejects legacy static keys and malformed entries", () => {
    const valid = ROUTING_POLICY.config;
    assert.doesNotThrow(() => validateRoutingConfig(valid));
    assert.throws(() => validateRoutingConfig({ ...valid, providerGroups: { default: [["claude"]] } }), /must not define static 'providerGroups'/);
    assert.throws(() => validateRoutingConfig({ ...valid, roles: { explorer: { tier: "default" } } }), /must not define static 'roles'/);
    assert.throws(
        () => validateRoutingConfig({ ...valid, orchestrator: { alias: "autodev/orchestrator", tier: "orchestrator" } }),
        /must not define static 'orchestrator'/
    );
    assert.throws(
        () =>
            validateRoutingConfig({
                providers: {
                    ...valid.providers,
                    claude: { ...valid.providers.claude!, models: { default: "sonnet" } }
                }
            }),
        /must not define static models/
    );
});

test("every configured provider link is an https URL and malformed links are rejected", () => {
    const valid = structuredClone(ROUTING_POLICY.config);
    for (const [provider, { links }] of Object.entries(valid.providers)) {
        const providerLinks = links ?? {};
        for (const [kind, href] of Object.entries(providerLinks)) {
            assert.equal(new URL(String(href)).protocol, "https:", `${provider} ${kind} link must be https`);
        }
    }
    const claude = valid.providers.claude;
    assert.ok(claude);
    const withLinks = (links: unknown) => ({
        ...valid,
        providers: { ...valid.providers, claude: { ...claude, links } }
    });
    assert.doesNotThrow(() => validateRoutingConfig(withLinks({ usage: "https://example.test/usage" })));
    assert.throws(() => validateRoutingConfig(withLinks("https://example.test")), /entry 'claude' links must be an object/);
    assert.throws(() => validateRoutingConfig(withLinks({ usage: "http://example.test/usage" })), /entry 'claude' link 'usage' must be an https URL/);
    assert.throws(() => validateRoutingConfig(withLinks({ documentation: "not a url" })), /entry 'claude' link 'documentation' must be an https URL/);
    assert.throws(() => validateRoutingConfig(withLinks({ status: "https://example.test" })), /entry 'claude' has unknown link 'status'/);
});

test("typed routing validation rejects missing baseUrl, static pattern regexes, and unknown keys", () => {
    const valid = structuredClone(ROUTING_POLICY.config);
    assert.throws(
        () =>
            validateRoutingConfig({
                providers: {
                    ...valid.providers,
                    claude: {}
                }
            }),
        /must define a non-empty baseUrl/
    );
    assert.throws(
        () =>
            validateRoutingConfig({
                providers: {
                    ...valid.providers,
                    claude: { pattern: "^sonnet$", baseUrl: "acp://claude-agent-acp" }
                }
            }),
        /must not define static model regex 'pattern'/
    );
    assert.throws(
        () =>
            validateRoutingConfig({
                providers: {
                    ...valid.providers,
                    claude: { baseUrl: "acp://claude-agent-acp", extraField: true }
                }
            }),
        /unknown or dynamic key 'extraField'/
    );
});

test("routing policy preserves seeded ordering while honoring load and disabled-provider state", () => {
    const runtime: RoutingRuntime = {
        providerFailureStreak: (provider) => (provider === "claude" ? 2 : 0),
        liveProviderCount: (provider) => (provider === "antigravity" ? 1 : 0)
    };
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env, runtime: runtime });
    policy.setDiscoveredProviderModels("claude", [{ id: CLAUDE_DEFAULT_TEST_MODEL, displayName: null, routeability: { status: "supported" } }], {
        status: "observed"
    });
    policy.setDiscoveredProviderModels("minimax", [{ id: MINIMAX_DEFAULT_TEST_MODEL, displayName: null, routeability: { status: "supported" } }], {
        status: "observed"
    });
    const baseline = policy.roleCandidates("default", seeded(0xc0_ff_ee));
    assert.ok(baseline.length > 0);
    policy.setProviderAssignment("claude", "subagent", DISABLED_ASSIGNMENT);
    assert.equal(
        policy.roleCandidates("default", seeded(0xc0_ff_ee)).some((candidate) => candidate.provider === "claude"),
        false
    );
    policy.resetRoleAssignment("subagent");
    policy.resetRoleAssignment("orchestrator");
    const preferred = policy.orchestratorCandidates(seeded(0xc0_ff_ee), "claude");
    assert.equal(preferred[0]?.provider, "claude");
});

test("a role turn prefers the provider whose tool calls it is answering", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    policy.setDiscoveredProviderModels("claude", [{ id: CLAUDE_DEFAULT_TEST_MODEL, displayName: null, routeability: { status: "supported" } }], {
        status: "observed"
    });
    policy.setDiscoveredProviderModels("minimax", [{ id: MINIMAX_DEFAULT_TEST_MODEL, displayName: null, routeability: { status: "supported" } }], {
        status: "observed"
    });
    const baseline = policy.roleCandidates("worker", seeded(7)).map((candidate) => candidate.provider);
    const owner = baseline.at(-1)!;
    const preferred = policy.roleCandidates("worker", seeded(7), owner).map((candidate) => candidate.provider);
    assert.equal(preferred[0], owner);
    assert.deepEqual(
        preferred.slice(1),
        baseline.filter((provider) => provider !== owner),
        "the rest keep their order"
    );
    // A disabled owner is skipped like any other provider; the history replays elsewhere.
    policy.setProviderAssignment(owner, "subagent", DISABLED_ASSIGNMENT);
    assert.equal(
        policy.roleCandidates("worker", seeded(7), owner).some((candidate) => candidate.provider === owner),
        false
    );
});

test("provider role administration is independent", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    policy.setDiscoveredProviderModels("claude", [{ id: CLAUDE_DEFAULT_TEST_MODEL, displayName: null, routeability: { status: "supported" } }], {
        status: "observed"
    });

    policy.setProviderAssignment("claude", "orchestrator", DISABLED_ASSIGNMENT);
    assert.equal(policy.isProviderEnabledForRole("claude", "orchestrator"), false);
    assert.equal(policy.isProviderEnabledForRole("claude", "subagent"), true);
    assert.ok(policy.orchestratorCandidates(seeded(7)).every((candidate) => candidate.provider !== "claude"));
    assert.ok(policy.roleCandidates("worker", seeded(7)).some((candidate) => candidate.provider === "claude"));

    policy.setProviderAssignment("claude", "subagent", DISABLED_ASSIGNMENT);
    assert.deepEqual(policy.runtimeState(), {
        roleAssignments: {
            claude: {
                orchestrator: DISABLED_ASSIGNMENT,
                subagent: DISABLED_ASSIGNMENT
            }
        },
        disabledProviders: [],
        disabledModels: [],
        disabledAgentRoles: [],
        agentEnablementRevisions: {},
        providerLimits: {},
        providerHosts: {},
        agentModels: {}
    });
    policy.restoreRuntimeState({
        roleAssignments: { claude: { subagent: DISABLED_ASSIGNMENT } },
        disabledProviders: [],
        disabledModels: [],
        disabledAgentRoles: [],
        providerLimits: {}
    });
    assert.equal(policy.isProviderEnabledForRole("claude", "orchestrator"), true);
    assert.equal(policy.isProviderEnabledForRole("claude", "subagent"), false);
});

test("Agent enablement is persisted per configured alias without changing provider assignments", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    assert.equal(policy.agentModelAlias("worker"), "autodev/worker");
    assert.equal(policy.agentModelAlias("orchestrator"), "autodev/orchestrator");
    assert.equal(policy.agentModelAlias("not-a-configured-agent"), null);
    assert.equal(policy.isAgentEnabled("worker"), true);
    assert.equal(policy.isAgentEnabled("not-a-configured-agent"), null);

    const assignmentsBefore = policy.runtimeState().roleAssignments;
    policy.setAgentEnabled("worker", false);
    policy.setAgentEnabled("orchestrator", false);
    assert.equal(policy.isAgentEnabled("worker"), false);
    assert.equal(policy.isAgentEnabled("orchestrator"), false);
    assert.deepEqual(policy.runtimeState().disabledAgentRoles, ["orchestrator", "worker"]);
    assert.deepEqual(policy.runtimeState().agentEnablementRevisions, {
        orchestrator: 1,
        worker: 1
    });
    assert.deepEqual(policy.runtimeState().roleAssignments, assignmentsBefore);

    const restored = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    restored.restoreRuntimeState(policy.runtimeState());
    assert.equal(restored.isAgentEnabled("worker"), false);
    assert.equal(restored.isAgentEnabled("orchestrator"), false);

    // A Runtime state written before this policy field existed has no Agent
    // disables. That is the existing route behavior, not a fabricated state.
    restored.restoreRuntimeState({
        roleAssignments: {},
        disabledProviders: [],
        disabledModels: [],
        providerLimits: {}
    });
    assert.equal(restored.isAgentEnabled("worker"), true);
    assert.deepEqual(restored.runtimeState().disabledAgentRoles, []);
    assert.deepEqual(restored.runtimeState().agentEnablementRevisions, {});

    // Persisted entries must be configured aliases; stale and malformed entries
    // cannot disable a newly named Agent by accident.
    restored.restoreRuntimeState({
        roleAssignments: {},
        disabledProviders: [],
        disabledModels: [],
        disabledAgentRoles: ["not-a-configured-agent", 3],
        providerLimits: {}
    });
    assert.deepEqual(restored.runtimeState().disabledAgentRoles, []);
});

test("model enablement removes a model from every scope it serves and survives restore", () => {
    const config = validateRoutingConfig({
        providers: {
            claude: ROUTING_POLICY.config.providers.claude!,
            minimax: ROUTING_POLICY.config.providers.minimax!,
            "antigravity-gemini": ROUTING_POLICY.config.providers["antigravity-gemini"]!
        }
    });
    const policy = new RoutingPolicy(config, "providers.jsonc", {});
    policy.setDiscoveredProviderModels("claude", [
        { id: CLAUDE_DEFAULT_TEST_MODEL, displayName: null, routeability: { status: "supported" } },
        { id: CLAUDE_SMART_TEST_MODEL, displayName: null, routeability: { status: "supported" } }
    ]);
    policy.setDiscoveredProviderModels("minimax", [{ id: MINIMAX_DEFAULT_TEST_MODEL, displayName: null, routeability: { status: "supported" } }]);
    policy.setDiscoveredProviderModels("antigravity-gemini", [{ id: "gemini-test", displayName: null, routeability: { status: "supported" } }]);
    policy.setProviderAssignment("claude", "orchestrator", { priority: 1, model: CLAUDE_SMART_TEST_MODEL });
    policy.setProviderAssignment("antigravity-gemini", "orchestrator", { priority: 2, model: "gemini-test" });
    policy.setProviderAssignment("minimax", "orchestrator", DISABLED_ASSIGNMENT);
    policy.setProviderAssignment("claude", "subagent", { priority: 1, model: CLAUDE_DEFAULT_TEST_MODEL });

    policy.setModelEnabled("claude", CLAUDE_SMART_TEST_MODEL, false);
    assert.equal(policy.isModelEnabled("claude", CLAUDE_SMART_TEST_MODEL), false);
    assert.deepEqual(
        policy.orchestratorCandidates(seeded(3)).map(({ provider, model }) => [provider, model]),
        [["antigravity-gemini", "gemini-test"]]
    );
    assert.ok(
        policy.roleCandidates("default", seeded(3)).some(({ provider, model }) => provider === "claude" && model === CLAUDE_DEFAULT_TEST_MODEL)
    );
    assert.equal(policy.routeDisabledReason({ provider: "claude", model: CLAUDE_SMART_TEST_MODEL }, "orchestrator"), "model_disabled");
    assert.equal(policy.routeDisabledReason({ provider: "claude", model: CLAUDE_DEFAULT_TEST_MODEL }, "subagent"), null);
    policy.setProviderAssignment("claude", "orchestrator", DISABLED_ASSIGNMENT);
    assert.equal(
        policy.routeDisabledReason({ provider: "claude", model: CLAUDE_SMART_TEST_MODEL }, "orchestrator"),
        "provider_disabled",
        "a disabled provider is reported before its model"
    );

    // Interactive changes require an observed-routeable model.
    policy.setModelEnabled("codex", "gpt-unconfigured", false);
    assert.equal(policy.isModelEnabled("codex", "gpt-unconfigured"), true);
    assert.deepEqual(policy.runtimeState().disabledModels, [`claude/${CLAUDE_SMART_TEST_MODEL}`]);

    // Persisted disabled IDs must survive startup before background provider
    // discovery completes, otherwise an observed model could briefly re-enable.
    policy.restoreRuntimeState({
        roleAssignments: {},
        disabledProviders: [],
        disabledModels: [`claude/${CLAUDE_DEFAULT_TEST_MODEL}`, "codex/gpt-unconfigured", 7],
        providerLimits: {}
    });
    assert.deepEqual(policy.runtimeState(), {
        roleAssignments: {},
        disabledProviders: [],
        disabledModels: [`claude/${CLAUDE_DEFAULT_TEST_MODEL}`, "codex/gpt-unconfigured"],
        disabledAgentRoles: [],
        agentEnablementRevisions: {},
        providerLimits: {},
        providerHosts: {},
        agentModels: {}
    });
    assert.equal(policy.isModelEnabled("claude", CLAUDE_SMART_TEST_MODEL), true);
});

function assignmentTestPolicy(): RoutingPolicy {
    const policy = new RoutingPolicy(
        validateRoutingConfig({
            providers: {
                claude: ROUTING_POLICY.config.providers.claude!,
                copilot: ROUTING_POLICY.config.providers.copilot!,
                minimax: ROUTING_POLICY.config.providers.minimax!,
                "opencli-gemini": ROUTING_POLICY.config.providers["opencli-gemini"]!,
                "opencli-chatgpt": ROUTING_POLICY.config.providers["opencli-chatgpt"]!
            }
        }),
        "providers.jsonc",
        {}
    );
    policy.setDiscoveredProviderModels("claude", [
        { id: CLAUDE_DEFAULT_TEST_MODEL, displayName: null, routeability: { status: "supported" } },
        { id: CLAUDE_SMART_TEST_MODEL, displayName: null, routeability: { status: "supported" } }
    ]);
    policy.setDiscoveredProviderModels("copilot", [{ id: "copilot", displayName: null, routeability: { status: "supported" } }], {
        status: "declared"
    });
    policy.setDiscoveredProviderModels("minimax", [{ id: MINIMAX_DEFAULT_TEST_MODEL, displayName: null, routeability: { status: "supported" } }]);
    policy.setDiscoveredProviderModels("opencli-gemini", [
        { id: "opencli-gemini-3.8-flash", displayName: null, routeability: { status: "supported" } }
    ]);
    policy.setDiscoveredProviderModels("opencli-chatgpt", [
        { id: "opencli-chatgpt-balanced", displayName: null, routeability: { status: "supported" } }
    ]);
    return policy;
}

test("an agent-role model applies to that role only and clears back to the subagent or automatic model", () => {
    const policy = assignmentTestPolicy();
    const claudeModel = (role: string): string | undefined =>
        policy.roleCandidates(role, seeded(1)).find(({ provider }) => provider === "claude")?.model;

    policy.setAgentModel("claude", "explorer", CLAUDE_SMART_TEST_MODEL);
    assert.equal(claudeModel("explorer"), CLAUDE_SMART_TEST_MODEL);
    // Worker without an agent-role override uses automatic discovered ordering (alphabetically CLAUDE_DEFAULT_TEST_MODEL first).
    assert.equal(claudeModel("worker"), CLAUDE_DEFAULT_TEST_MODEL);

    const assignedModel = "claude-assigned-test-model";
    policy.setDiscoveredProviderModels("claude", [
        { id: assignedModel, displayName: null, routeability: { status: "supported" } },
        { id: CLAUDE_SMART_TEST_MODEL, displayName: null, routeability: { status: "supported" } }
    ]);
    policy.setProviderAssignment("claude", "subagent", {
        priority: 1,
        model: assignedModel
    });
    assert.equal(claudeModel("explorer"), CLAUDE_SMART_TEST_MODEL);
    assert.equal(claudeModel("worker"), assignedModel);

    // It persists and restores with the rest of the runtime state...
    const restored = assignmentTestPolicy();
    restored.restoreRuntimeState(policy.runtimeState());
    assert.deepEqual(restored.agentModelsFor("claude"), {
        explorer: CLAUDE_SMART_TEST_MODEL
    });
    // ...and clearing returns the role to the Subagent model.
    policy.setAgentModel("claude", "explorer", null);
    assert.equal(claudeModel("explorer"), assignedModel);
    assert.deepEqual(policy.runtimeState().agentModels, {});

    // Unknown roles and providers are not recorded.
    policy.setAgentModel("claude", "orchestrator", CLAUDE_SMART_TEST_MODEL);
    policy.setAgentModel("nobody", "explorer", CLAUDE_SMART_TEST_MODEL);
    assert.deepEqual(policy.runtimeState().agentModels, {});
});

test("operator priorities rank providers within a scope neutrally when unset and in priority order when set", () => {
    const policy = assignmentTestPolicy();
    // Fresh state: all providers share the single neutral band.
    assert.deepEqual(policy.effectiveProviderGroups("subagent"), [policy.providerIds()]);
    // Disable others and rank copilot P1, claude P3.
    for (const provider of ["minimax", "opencli-gemini", "opencli-chatgpt"]) {
        policy.setProviderAssignment(provider, "subagent", DISABLED_ASSIGNMENT);
    }
    policy.setProviderAssignment("copilot", "subagent", { priority: 1, model: null });
    policy.setProviderAssignment("claude", "subagent", { priority: 3, model: null });
    assert.deepEqual(policy.effectiveProviderGroups("subagent"), [["copilot"], ["claude"]]);
    assert.deepEqual(policy.providerScopePriorities("claude"), [
        { tier: "orchestrator", group: 1 },
        { tier: "subagent", group: 2 }
    ]);
    assert.deepEqual(policy.providerScopePriorities("minimax"), [{ tier: "orchestrator", group: 1 }]);
    const defaultRoleCandidates = policy.roleCandidates("default", seeded(1));
    assert.deepEqual(distinctProviders(defaultRoleCandidates), ["copilot", "claude"]);
});

test("a disabled subagent assignment removes the provider from every subagent role", () => {
    const policy = assignmentTestPolicy();
    policy.setProviderAssignment("claude", "subagent", DISABLED_ASSIGNMENT);
    for (const role of ["smart", "default", "explorer", "browser-tester"]) {
        assert.equal(
            policy.roleCandidates(role, seeded(1)).some(({ provider }) => provider === "claude"),
            false,
            role
        );
    }
});

test("the providers a scope cannot use are named, and why", () => {
    const policy = assignmentTestPolicy();
    policy.setProviderAssignment("opencli-gemini", "subagent", {
        priority: 1,
        model: "opencli-gemini-3.8-flash"
    });
    assert.deepEqual(policy.excludedProviders("subagent"), []);
    policy.setProviderAssignment("opencli-gemini", "subagent", DISABLED_ASSIGNMENT);
    assert.deepEqual(policy.excludedProviders("subagent"), [{ provider: "opencli-gemini", reason: "its subagent role is disabled" }]);
});

test("the orchestrator scope admits only providers that can delegate, however they are ranked", (t) => {
    // opencli-gemini cannot delegate (delegation: "none"), and this contract says MiniMax cannot either.
    t.after(useNonDelegatingContract("minimax"));
    const policy = assignmentTestPolicy();
    for (const provider of ["copilot", "opencli-chatgpt"]) {
        policy.setProviderAssignment(provider, "orchestrator", DISABLED_ASSIGNMENT);
    }
    policy.setProviderAssignment("minimax", "orchestrator", {
        priority: 1,
        model: MINIMAX_DEFAULT_TEST_MODEL
    });
    policy.setProviderAssignment("opencli-gemini", "orchestrator", {
        priority: 2,
        model: "opencli-gemini-3.1-pro"
    });
    const orchestratorCandidates = policy.orchestratorCandidates(seeded(1));
    assert.deepEqual(distinctProviders(orchestratorCandidates), ["claude"]);
    assert.equal(policy.providerRoleCapabilityReason("opencli-gemini", "orchestrator"), "provider_cannot_delegate");
    assert.match(policy.providerRoleCapabilityExplanation("opencli-gemini", "orchestrator") ?? "", /no delegation path/u);
    assert.equal(policy.providerRoleCapabilityReason("opencli-chatgpt", "orchestrator"), null);
    assert.equal(policy.providerRoleCapabilityExplanation("opencli-chatgpt", "orchestrator"), null);

    policy.setProviderAssignment("copilot", "orchestrator", { priority: 3, model: "copilot" });
    const withCopilot = policy.orchestratorCandidates(seeded(1));
    assert.deepEqual(distinctProviders(withCopilot), ["claude", "copilot"]);
    policy.setProviderAssignment("opencli-chatgpt", "orchestrator", { priority: 3, model: "opencli-chatgpt-balanced" });
    const withChatgpt = policy.orchestratorCandidates(seeded(1));
    assert.deepEqual(distinctProviders(withChatgpt).sort(STRING_COLLATOR.compare), ["claude", "copilot", "opencli-chatgpt"]);
});

test("a model the provider rejected as unknown stops being an operator choice and falls back to automatic discovery", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    const discoveredModel = "claude-sonnet-5-5";
    const stale = "claude-retired-test-model";
    policy.setDiscoveredProviderModels("claude", [{ id: discoveredModel, displayName: null, routeability: { status: "supported" } }]);
    policy.setProviderAssignment("claude", "orchestrator", {
        priority: 1,
        model: stale,
        reasoningEffort: "medium"
    });
    policy.setAgentModel("claude", "worker", stale);
    const before = policy.orchestratorCandidates(seeded(7)).find((candidate) => candidate.provider === "claude");
    assert.equal(before?.model, stale);

    assert.equal(policy.forgetRejectedModel("claude", stale), true);

    assert.deepEqual(policy.assignmentFor("claude", "orchestrator"), {
        priority: 1,
        model: null,
        reasoningEffort: "medium"
    });
    assert.equal(policy.agentModelFor("claude", "worker"), undefined);
    const after = policy.orchestratorCandidates(seeded(7)).find((candidate) => candidate.provider === "claude");
    assert.equal(after?.model, discoveredModel, "freshly discovered model serves automatically");
    assert.equal(policy.forgetRejectedModel("claude", stale), false);
});

test("orchestrator candidates have no static reasoningEffort unless operator sets one", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    policy.setDiscoveredProviderModels("minimax", [{ id: MINIMAX_DEFAULT_TEST_MODEL, displayName: null, routeability: { status: "supported" } }]);
    const unset = policy.orchestratorCandidates(seeded(1), "minimax").find((candidate) => candidate.provider === "minimax");
    assert.ok(unset);
    assert.equal(unset.reasoningEffort, null);

    policy.setProviderAssignment("minimax", "orchestrator", {
        priority: 2,
        model: MINIMAX_DEFAULT_TEST_MODEL,
        reasoningEffort: "high"
    });
    const configured = policy.orchestratorCandidates(seeded(1), "minimax").find((candidate) => candidate.provider === "minimax");
    assert.ok(configured);
    assert.equal(configured.reasoningEffort, "high");
});

test("a specialized executor is a capability constraint, not a provider name", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    policy.setDiscoveredProviderModels("codex", [{ id: "gpt-6-sol", displayName: null, routeability: { status: "supported" } }]);
    assert.equal(policy.providerCapabilityReason("codex", "specialized_executor"), null);
    for (const provider of ["claude", "minimax", "copilot", "opencli-chatgpt"]) {
        assert.equal(policy.providerCapabilityReason(provider, "specialized_executor"), "provider_cannot_serve_capability");
    }
    const candidate = policy.selectSessionCandidate("smart", {
        constraints: {
            capability: "specialized_executor"
        }
    });
    assert.equal(candidate.provider, "codex");
    assert.throws(
        () =>
            policy.selectSessionCandidate("smart", {
                constraints: {
                    capability: "specialized_executor",
                    provider: "claude"
                }
            }),
        /execution constraints/u
    );
    assert.throws(
        () =>
            policy.selectSessionCandidate("smart", {
                constraints: {
                    capability: "specialized_executor",
                    model: "no-such-model"
                }
            }),
        /execution constraints/u
    );
});

function seedDiscoveredModels(policy: RoutingPolicy): RoutingPolicy {
    const models: Record<string, string> = {
        claude: "sonnet",
        codex: "gpt-6-luna",
        minimax: "MiniMax-M3",
        "antigravity-gemini": "gemini-3.8-flash-medium",
        "antigravity-claude-gpt": "claude-sonnet-5-5-medium",
        copilot: "copilot",
        lattice: "lattice-auto",
        "opencli-chatgpt": "opencli-chatgpt-balanced",
        "opencli-gemini": "opencli-gemini-4-hydrogen"
    };
    for (const [provider, id] of Object.entries(models)) {
        if (!policy.providerRoute(provider)) continue;
        policy.setDiscoveredProviderModels(provider, [{ id, displayName: id, routeability: { status: "supported" } }], { status: "observed" });
    }
    return policy;
}

test("Router candidate selection records selected and excluded policy outcomes", () => {
    resetTelemetryExporter();
    const policy = seedDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env }));
    policy.setProviderAssignment("claude", "subagent", { priority: 1, model: "sonnet" });
    policy.setProviderAssignment("codex", "subagent", { priority: 2, model: "gpt-6-luna" });
    const candidate = policy.selectSessionCandidate("smart", {
        constraints: {
            capability: "specialized_executor"
        }
    });
    assert.equal(candidate.provider, "codex");

    const decisions = getFinishedSpans()
        .filter((span) => span.name === "autodev.router.allocation")
        .map((span) => ({
            provider: span.attributes["gen_ai.provider.name"],
            outcome: span.attributes["autodev.router.allocation.outcome"],
            reason: span.attributes["autodev.router.allocation.reason"]
        }));
    assert.ok(decisions.some((decision) => decision.provider === "codex" && decision.outcome === "selected" && decision.reason === "selected"));
    assert.ok(
        decisions.some((decision) => decision.provider === "claude" && decision.outcome === "excluded" && decision.reason === "intent_mismatch")
    );
});

test("Router records configured exclusions even when another candidate is selected", () => {
    resetTelemetryExporter();
    const policy = assignmentTestPolicy();
    policy.setProviderAssignment("opencli-gemini", "subagent", DISABLED_ASSIGNMENT);
    const candidate = policy.selectSessionCandidate("explorer");
    assert.ok(candidate);

    const exclusion = getFinishedSpans().find(
        (span) =>
            span.name === "autodev.router.allocation" &&
            span.attributes["gen_ai.provider.name"] === "opencli-gemini" &&
            span.attributes["autodev.router.allocation.outcome"] === "excluded" &&
            span.attributes["autodev.router.allocation.reason"] === "provider_ineligible"
    );
    assert.ok(exclusion);
});

test("pinned candidate selection records its selected and rejected outcomes", () => {
    resetTelemetryExporter();
    const policy = seedDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env }));
    const candidate = policy.selectSessionCandidate("smart");
    const pin = {
        sessionId: "session-1",
        role: "smart",
        provider: candidate.provider,
        model: candidate.model,
        reasoningEffort: candidate.reasoningEffort ?? null
    };
    assert.equal(policy.selectSessionCandidate("smart", { pinned: pin }).provider, candidate.provider);
    assert.throws(() => policy.selectSessionCandidate("smart", { pinned: { ...pin, role: "validator" } }), /cannot switch/u);
    assert.throws(
        () =>
            policy.selectSessionCandidate("smart", {
                pinned: pin,
                constraints: {
                    provider: "not-a-provider"
                }
            }),
        /execution constraints conflict/u
    );

    const decisions = getFinishedSpans()
        .filter((span) => span.name === "autodev.router.allocation")
        .map((span) => ({
            outcome: span.attributes["autodev.router.allocation.outcome"],
            reason: span.attributes["autodev.router.allocation.reason"]
        }));
    assert.ok(decisions.some((decision) => decision.outcome === "selected" && decision.reason === "selected"));
    assert.ok(decisions.some((decision) => decision.outcome === "excluded" && decision.reason === "pinned_session_conflict"));
    assert.ok(decisions.some((decision) => decision.outcome === "excluded" && decision.reason === "intent_mismatch"));
});

test("admission asks whether the policy could select the candidate at all", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    // A routable, enabled pair is admissible.
    assert.equal(policy.admissionBlocker({ provider: "codex", model: "gpt-6-luna" }), null);
    assert.equal(policy.admissionBlocker({ provider: "claude", model: "sonnet" }), null);
    // Enablement alone answers yes for names the Runtime has never heard of,
    // so admission has to ask the positive question itself.
    assert.equal(policy.isProviderEnabled("not-a-provider"), true);
    assert.equal(policy.isModelEnabled("codex", "not-a-model"), true);
    assert.match(String(policy.admissionBlocker({ provider: "not-a-provider", model: "sonnet" })), /no route for this provider/u);
    assert.match(
        String(policy.admissionBlocker({ provider: "lattice", model: "embeddings-gemma2-multimodal" })),
        /embedding models cannot serve chat/iu
    );
    assert.match(String(policy.admissionBlocker({ provider: "antigravity-gemini", model: "claude-opus-5-5-high" })), /antigravity-claude-gpt/u);
    assert.match(String(policy.admissionBlocker({ provider: "codex", model: "" })), /names no model/u);
    assert.match(String(policy.admissionBlocker({ provider: "", model: "sonnet" })), /names no provider/u);
    // Fresh exhaustive listing omits retired exact ID -> refused by admission too.
    policy.setDiscoveredProviderModels(
        "antigravity-gemini",
        [{ id: "gemini-3.8-flash-medium", displayName: null, routeability: { status: "supported" } }],
        { status: "observed", exhaustive: true }
    );
    assert.match(String(policy.admissionBlocker({ provider: "antigravity-gemini", model: "gemini-retired" })), /does not offer 'gemini-retired'/u);
    // A disabled provider or model is refused with its own reason.
    const disabled = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    disabled.setProviderEnabled("codex", false);
    assert.match(String(disabled.admissionBlocker({ provider: "codex", model: "gpt-6-luna" })), /provider is disabled/u);
    const disabledModel = seedDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env }));
    disabledModel.setModelEnabled("codex", "gpt-6-luna", false);
    assert.match(String(disabledModel.admissionBlocker({ provider: "codex", model: "gpt-6-luna" })), /model is disabled/u);
});

test("the effective allocation verdict names every candidate and why each was refused", () => {
    const policy = seedDiscoveredModels(
        new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, {
            environment: process.env,
            runtime: {
                cooldown: (provider: string) => (provider === "claude" ? GENERIC_COOLDOWN : null),
                quotaExclusion: (candidate: { provider: string }) =>
                    candidate.provider === "copilot"
                        ? {
                              scope: "all_models",
                              limitingWindowId: "weekly",
                              source: "quota-axi" as const,
                              resetsAt: "2026-12-06T00:00:00.000Z"
                          }
                        : null
            }
        })
    );
    const verdict = policy.allocationVerdict("explorer");
    assert.ok(verdict.length > 0, "the explorer role has candidates to judge");
    // With no priorities configured every usable provider shares one band.
    const usable = verdict.filter((candidate) => candidate.status !== "excluded");
    assert.ok(usable.length > 1);
    for (const candidate of usable) assert.deepEqual([candidate.status, candidate.reason, candidate.detail], ["preferred", null, null]);

    // A cooling provider is refused, and the refusal says so.
    const claude = verdict.find((candidate) => candidate.provider === "claude");
    assert.equal(claude?.status, "excluded");
    assert.equal(claude?.reason, "cooling_down");
    assert.equal(claude?.detail, "cooling down after timeout until 2999-01-01T00:00:00.000Z");
    assert.deepEqual(claude?.cooldown, {
        kind: "transient",
        failureClass: "timeout",
        since: "1970-01-01T00:00:00.000Z",
        until: "2999-01-01T00:00:00.000Z",
        resetsAt: null,
        lastResortEligible: true,
        scope: "provider"
    });
    for (const candidate of verdict) {
        if (candidate.provider !== "claude") assert.equal("cooldown" in candidate, false, `${candidate.provider} has no hold to report`);
    }

    // An exhausted provider is refused for its quota, not for its health.
    const copilot = verdict.find((candidate) => candidate.provider === "copilot");
    assert.equal(copilot?.status, "excluded");
    assert.equal(copilot?.reason, "quota_exhausted");
    assert.match(String(copilot?.detail), /quota exhausted/u);

    // Every excluded candidate names a reason a consumer can group by.
    for (const candidate of verdict) {
        if (candidate.status !== "excluded") continue;
        assert.ok(candidate.reason, `${candidate.provider} is excluded without a reason`);
        assert.ok(candidate.detail, `${candidate.provider} is excluded without a detail`);
    }

    // The verdict is the configured order, not a shuffled one: two reads of
    // the same state answer the same way.
    assert.deepEqual(
        policy.allocationVerdict("explorer").map((candidate) => candidate.provider),
        verdict.map((candidate) => candidate.provider)
    );
});

test("a hold on one model says so, and ends at its deadline", () => {
    const cooldowns = new ProviderCooldowns();
    const policy = seedDiscoveredModels(
        new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, {
            environment: process.env,
            runtime: { cooldown: (id, now, model) => cooldowns.get(id, now, model), quotaExclusion: () => null }
        })
    );
    policy.setProviderAssignment("claude", "subagent", { priority: 1, model: "sonnet" });
    const now = Date.now();
    const constraints = { provider: "claude", model: "sonnet" };
    const claudeAt = (at: number) => policy.allocationVerdict("explorer", constraints, undefined, at).find(({ provider }) => provider === "claude");
    cooldowns.cooldownProvider("claude", { now, failureClass: "model_unavailable", model: "sonnet", detail: "the control is disabled" });
    const held = claudeAt(now);
    assert.equal(held?.detail, "the control is disabled");
    assert.equal(held?.cooldown?.scope, "model");
    assert.equal(held?.cooldown?.model, "sonnet");
    assert.equal(held?.cooldown?.since, new Date(now).toISOString());
    const recovered = claudeAt(Date.parse(held!.cooldown!.until) + 1);
    assert.deepEqual([recovered?.status, recovered?.reason, recovered?.cooldown], ["preferred", null, undefined]);
});

test("a disabled provider is refused by the verdict as ineligible, with its model named", () => {
    const policy = seedDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env }));
    policy.setProviderAssignment("claude", "subagent", { priority: 1, model: "sonnet" });
    policy.setProviderEnabled("claude", false);
    const verdict = policy.allocationVerdict("explorer");
    const claude = verdict.find((candidate) => candidate.provider === "claude");
    assert.equal(claude?.status, "excluded");
    assert.equal(claude?.reason, "provider_ineligible");
    assert.match(String(claude?.detail), /switched off/u);
    assert.equal(claude?.model, "sonnet", "an excluded provider still names the operator-assigned model it would have served");
});

test("the verdict and the selection agree on the candidate the policy would take", () => {
    const policy = seedDiscoveredModels(
        new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, {
            environment: process.env,
            runtime: {
                cooldown: () => null,
                quotaExclusion: () => null
            }
        })
    );
    const verdict = policy.allocationVerdict("explorer");
    // The selection path takes one of the peers the verdict prefers.
    const chosen = policy.selectSessionCandidate("explorer");
    const chosenStatus = verdict.find((candidate) => candidate.provider === chosen.provider && candidate.model === chosen.model)?.status;
    assert.equal(chosenStatus, "preferred", `the selection took ${chosen.provider}/${chosen.model}`);
    // Excluding every candidate the verdict names leaves the policy with
    // nothing to serve, which is what the verdict said would happen.
    assert.throws(
        () =>
            policy.selectSessionCandidate("explorer", {
                excluded: new Map(
                    verdict.map(({ provider, model }) => [`${provider}/${model ?? ""}`, { reason: "already_attempted" as const, detail: "refused" }])
                )
            }),
        /unavailable|execution constraints/u
    );
});

test("allocation exhaustion distinguishes provider limits from other refusals", () => {
    const policyWithCooldowns = (areAllRateLimited: boolean) =>
        seedDiscoveredModels(
            new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, {
                environment: process.env,
                runtime: {
                    cooldown: (provider) =>
                        areAllRateLimited || provider === "claude" ? { ...GENERIC_COOLDOWN, failureClass: "rate_limit" } : GENERIC_COOLDOWN,
                    quotaExclusion: () => null
                }
            })
        );
    const limited = policyWithCooldowns(true);
    assert.equal(limited.allocationVerdict("explorer").find(({ provider }) => provider === "claude")?.reason, "rate_limited");
    assert.throws(
        () => limited.selectSessionCandidate("explorer"),
        (error) => error instanceof AllocationUnavailableError && error.providerLimitReached
    );
    const pinned = limited.allocationVerdict("explorer").find(({ provider }) => provider === "claude");
    assert.ok(pinned?.model);
    assert.throws(
        () =>
            limited.selectSessionCandidate("explorer", {
                pinned: {
                    sessionId: "pinned-explorer",
                    role: "explorer",
                    provider: pinned.provider,
                    model: pinned.model!,
                    reasoningEffort: null
                }
            }),
        (error) => error instanceof AllocationUnavailableError && error.providerLimitReached
    );
    assert.throws(
        () => policyWithCooldowns(false).selectSessionCandidate("explorer"),
        (error) => error instanceof AllocationUnavailableError && !error.providerLimitReached
    );
});

test("the allocation trail names every candidate and the one the request used", () => {
    const cooling = seedDiscoveredModels(
        new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, {
            environment: process.env,
            runtime: { cooldown: () => GENERIC_COOLDOWN }
        })
    );
    // A role with nothing to serve still answers with the reason each of its
    // candidates was refused.
    const refused = cooling.allocationTrail("explorer", null);
    assert.ok(refused.length > 0, "the explorer role has candidates to judge");
    for (const candidate of refused) {
        assert.equal(candidate.status, "excluded");
        if (candidate.provider === "opencli-gemini") {
            assert.equal(candidate.reason, "role_mcp_unavailable");
        } else {
            assert.equal(candidate.reason, "cooling_down");
            assert.equal(candidate.detail, "cooling down after timeout until 2999-01-01T00:00:00.000Z");
        }
    }

    const policy = seedDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env }));
    const chosen = policy.selectSessionCandidate("explorer");
    const trail = policy.allocationTrail("explorer", chosen);
    // The candidate the request used is the one the trail names as selected,
    // and every other candidate is named with the reason it was refused.
    const selected = trail.filter((candidate) => candidate.status === "selected");
    assert.equal(selected.length, 1);
    assert.equal(selected[0]?.provider, chosen.provider);
    assert.equal(selected[0]?.model, chosen.model);
    assert.equal(selected[0]?.reason, null);
    for (const candidate of trail) {
        if (candidate.status !== "excluded") continue;
        assert.ok(candidate.reason, `${candidate.provider} is excluded without a reason`);
    }
});

test("equal-priority peers are all preferred, and the request's record says which one was used", () => {
    const exhausted = new Set<string>();
    const policy = seedDiscoveredModels(
        new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, {
            environment: {},
            runtime: { cooldown: (provider) => (exhausted.has(provider) ? GENERIC_COOLDOWN : null), quotaExclusion: () => null }
        })
    );
    for (const provider of policy.providerIds()) policy.setProviderAssignment(provider, "subagent", { priority: "disabled", model: null });
    policy.setProviderAssignment("minimax", "subagent", { priority: 1, model: null });
    policy.setProviderAssignment("codex", "subagent", { priority: 1, model: null });
    policy.setProviderAssignment("claude", "subagent", { priority: 2, model: null });
    const statuses = (candidates: readonly { provider: string; status: string }[]) =>
        Object.fromEntries(candidates.filter(({ status }) => status !== "excluded").map(({ provider, status }) => [provider, status]));
    assert.deepEqual(statuses(policy.allocationVerdict("worker")), { minimax: "preferred", codex: "preferred", claude: "available" });

    // Either draw is a legitimate choice, and neither changes the verdict.
    const drawn = [0, 0.99].map((draw) => policy.roleCandidates("worker", () => draw)[0]!);
    assert.deepEqual(new Set(drawn.map(({ provider }) => provider)), new Set(["minimax", "codex"]));
    for (const chosen of drawn) {
        const peer = chosen.provider === "codex" ? "minimax" : "codex";
        assert.deepEqual(statuses(policy.allocationTrail("worker", chosen)), {
            [chosen.provider]: "selected",
            [peer]: "preferred",
            claude: "available"
        });
    }

    // The next band is preferred only once no peer of the first can serve.
    exhausted.add("codex");
    assert.deepEqual(statuses(policy.allocationVerdict("worker")), { minimax: "preferred", claude: "available" });
    exhausted.add("minimax");
    assert.deepEqual(statuses(policy.allocationVerdict("worker")), { claude: "preferred" });
    assert.equal(policy.selectSessionCandidate("worker").provider, "claude");
});

test("a provider without a free agent slot is not offered with another of its automatic models", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} });
    policy.setDiscoveredProviderModels(
        "claude",
        ["claude-fable-5", "claude-haiku-5-5"].map((id) => ({ id, displayName: id, routeability: { status: "supported" as const } })),
        { status: "observed" }
    );
    for (const provider of policy.providerIds())
        policy.setProviderAssignment(provider, "subagent", { priority: provider === "claude" ? 1 : "disabled", model: null });
    policy.setProviderLimits("claude", { perSession: null, acrossSessions: 1 });
    const claudeVerdict = (reservations: ManagedTurnReservations) => {
        const { candidates, capacityAvailable } = policy.inspectLocalRoleEligibility("explorer", "parent", reservations);
        const claude = candidates.find(({ provider }) => provider === "claude");
        return { status: claude?.status, reason: claude?.reason, capacityAvailable };
    };
    assert.deepEqual(claudeVerdict(new ManagedTurnReservations()), { status: "preferred", reason: null, capacityAvailable: true });
    const full = new ManagedTurnReservations(() => ({ active: [{ provider: "claude", subject: "the user's own session" }], isComplete: true }));
    assert.deepEqual(claudeVerdict(full), { status: "excluded", reason: "agent_limit_across_sessions", capacityAvailable: false });
});

test("an exclusion carries the reason the attempt was refused", async () => {
    resetTelemetryExporter();
    const policy = seedDiscoveredModels(new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env }));
    const first = policy.selectSessionCandidate("explorer");
    let attempts = 0;
    const served = await policy.executeWithAllocationFallback("explorer", async () => {
        attempts += 1;
        if (attempts === 1)
            throw new AllocationAttemptRejected(
                { provider: first.provider, model: first.model },
                new Error("the provider refused the request"),
                "safe_rejection"
            );
        return "served";
    });
    assert.equal(served, "served");
    assert.equal(attempts, 2);

    // The exclusion is reported where it happened, with the reason the attempt
    // was refused, so the diagnostics trail says why the candidate was left.
    const exclusions = getFinishedSpans()
        .filter((span) => span.name === "autodev.router.allocation")
        .map((span) => ({
            provider: span.attributes["gen_ai.provider.name"],
            model: span.attributes["gen_ai.request.model"],
            outcome: span.attributes["autodev.router.allocation.outcome"],
            reason: span.attributes["autodev.router.allocation.reason"]
        }))
        .filter((span) => span.outcome === "excluded");
    assert.ok(
        exclusions.some((span) => span.provider === first.provider && span.reason === "safe_rejection"),
        `the refused candidate ${first.provider} is not reported as a safe rejection`
    );

    // The trail names the candidate the chain left with the reason it was
    // left, not only the fact that it was left.
    const trail = policy.allocationTrail(
        "explorer",
        null,
        {},
        new Map([[`${first.provider}/${first.model}`, { reason: "safe_rejection" as const, detail: "no such model" }]])
    );
    const excluded = trail.find((candidate) => candidate.provider === first.provider && candidate.model === first.model);
    assert.equal(excluded?.status, "excluded");
    assert.equal(excluded?.reason, "safe_rejection");
    assert.equal(excluded?.detail, "no such model");
});

test("a refusal with no candidate left names each provider's own reason once", async () => {
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, {
        environment: {},
        runtime: {
            cooldown: (provider) => (provider === "claude" ? GENERIC_COOLDOWN : null),
            quotaExclusion: () => null
        }
    });
    for (const [provider, models] of [
        ["claude", ["claude-sonnet-5-6", "claude-opus-5-6"]],
        ["codex", ["gpt-6-luna"]]
    ] as const) {
        policy.setDiscoveredProviderModels(
            provider,
            models.map((id) => ({ id, displayName: id, routeability: { status: "supported" } })),
            { status: "observed" }
        );
    }
    await assert.rejects(
        policy.executeWithAllocationFallback("explorer", async (excluded) => {
            const candidate = policy.selectSessionCandidate("explorer", { excluded });
            throw new AllocationAttemptRejected(candidate, new Error("agent_limit_across_sessions"), "agent_limit_across_sessions");
        }),
        (error: Error) => {
            assert.match(error.message, /codex\/gpt-6-luna: agent_limit_across_sessions/u);
            assert.equal(error.message.match(/claude[^;]*: cooling down/gu)?.length, 1, error.message);
            assert.doesNotMatch(error.message, /already attempted/u);
            return true;
        }
    );
});

test("an exact model cannot inherit an incompatible configured reasoning effort", () => {
    for (const [provider, assigned, requested, effort] of [
        ["minimax", "MiniMax-M3.1-Flash", "MiniMax-M3", "low"],
        ["codex", "gpt-6-luna", "gpt-6-sol", "xhigh"]
    ] as const) {
        const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, {
            environment: {},
            runtime: { cooldown: () => null, quotaExclusion: () => null }
        });
        policy.setDiscoveredProviderModels(
            provider,
            [assigned, requested].map((id) => ({ id, displayName: id, routeability: { status: "supported" } })),
            { status: "observed" }
        );
        policy.setProviderAssignment(provider, "subagent", { priority: 1, model: assigned, reasoningEffort: effort });
        const constraints = { provider, model: requested };
        const available = policy.allocationRoleVerdict("worker", constraints).candidates.find((candidate) => candidate.provider === provider);
        assert.equal(available?.model, requested);
        assert.equal(available?.status, "excluded");
        assert.equal(available?.reason, "reasoning_effort_unsupported");
        assert.match(available.detail ?? "", new RegExp(`reasoning effort '${effort}'`, "u"));
        assert.throws(() => policy.selectSessionCandidate("worker", { constraints }), /reasoning effort/u);
        const assignedModel = policy.selectSessionCandidate("worker", { constraints: { provider, model: assigned } });
        assert.equal(assignedModel.reasoningEffort, effort);
        policy.setProviderAssignment(provider, "subagent", { priority: 1, model: null, reasoningEffort: effort });
        const auto = policy.selectSessionCandidate("worker", { constraints: { provider } });
        assert.equal(auto.model, assigned);
        assert.equal(auto.reasoningEffort, effort);
    }
});

test("known incompatible role effort rejects before fallback without altering compatible or unknown candidates", async () => {
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, {
        environment: {},
        runtime: { cooldown: () => null, quotaExclusion: () => null }
    });
    for (const provider of policy.providerIds()) policy.setProviderAssignment(provider, "subagent", DISABLED_ASSIGNMENT);
    const minimax = ["MiniMax-M3.1-Flash", "MiniMax-M3", "MiniMax-unobserved-effort-fixture"];
    policy.setDiscoveredProviderModels(
        "minimax",
        minimax.map((id) => ({ id, displayName: id, routeability: { status: "supported" } })),
        { status: "observed" }
    );
    policy.setDiscoveredProviderModels("claude", [{ id: "sonnet", displayName: "Sonnet", routeability: { status: "supported" } }], {
        status: "observed"
    });
    policy.setProviderAssignment("minimax", "subagent", { priority: 1, model: minimax[0]!, reasoningEffort: "low" });
    policy.setProviderAssignment("claude", "subagent", { priority: 2, model: "sonnet", reasoningEffort: "medium" });
    policy.setAgentModel("minimax", "explorer", minimax[1]!);
    const calls: string[] = [];
    const selected = await policy.executeWithAllocationFallback("explorer", async (excluded) => {
        const candidate = policy.selectSessionCandidate("explorer", { excluded });
        calls.push(candidate.provider);
        return candidate;
    });
    assert.equal(selected.provider, "claude");
    assert.deepEqual(calls, ["claude"]);
    assert.equal(policy.selectSessionCandidate("worker").model, minimax[0]);
    assert.equal(policy.selectSessionCandidate("explorer", { constraints: { provider: "minimax", model: minimax[2]! } }).reasoningEffort, "low");
    const pin = { sessionId: "exact-effort-pin", role: "explorer", provider: "minimax", model: minimax[1]!, reasoningEffort: "high" };
    assert.equal(policy.selectSessionCandidate("explorer", { pinned: pin }).reasoningEffort, "high");
    assert.throws(() => policy.selectSessionCandidate("explorer", { pinned: { ...pin, reasoningEffort: "low" } }), /reasoning effort 'low'/u);
});

test("known no-effort model rejects legacy assigned effort, but not an absent effort", () => {
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, {
        environment: {},
        runtime: { cooldown: () => null, quotaExclusion: () => null }
    });
    const provider = "lattice";
    const model = "lattice-auto";
    policy.setDiscoveredProviderModels(provider, [{ id: model, displayName: model, routeability: { status: "supported" } }], { status: "observed" });
    policy.setProviderAssignment(provider, "subagent", { priority: 1, model, reasoningEffort: "none" });
    assert.throws(() => policy.selectSessionCandidate("worker", { constraints: { provider, model } }), /no reasoning-effort control/u);
    policy.setProviderAssignment(provider, "subagent", { priority: 1, model, reasoningEffort: null });
    assert.equal(policy.selectSessionCandidate("worker", { constraints: { provider, model } }).reasoningEffort ?? null, null);
});
