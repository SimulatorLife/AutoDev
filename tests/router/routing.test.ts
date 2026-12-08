import assert from "node:assert/strict";
import test from "node:test";

import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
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
    until: Number.MAX_SAFE_INTEGER,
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
    for (const provider of providers) {
        const providerConfig = config.providers[provider];
        assert.ok(providerConfig);
        providerConfig.pattern = `(?:${providerConfig.pattern})|^${sharedModel}$`;
    }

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
    assert.throws(
        () => validateRoutingConfig(withLinks({ documentation: "not a url" })),
        /entry 'claude' link 'documentation' must be an https URL/
    );
    assert.throws(() => validateRoutingConfig(withLinks({ status: "https://example.test" })), /entry 'claude' has unknown link 'status'/);
});

test("typed routing validation rejects missing pattern or baseUrl and invalid regex", () => {
    const valid = structuredClone(ROUTING_POLICY.config);
    assert.throws(
        () =>
            validateRoutingConfig({
                providers: {
                    ...valid.providers,
                    claude: { baseUrl: "acp://claude-agent-acp" }
                }
            }),
        /must define pattern and baseUrl/
    );
    assert.throws(
        () =>
            validateRoutingConfig({
                providers: {
                    ...valid.providers,
                    claude: { pattern: "[unclosed", baseUrl: "acp://claude-agent-acp" }
                }
            }),
        /invalid pattern regex/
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

test("the orchestrator alias cannot collide with a named Agent alias", () => {
    const conflicting = {
        ...ROUTING_POLICY.config,
        orchestrator: {
            ...ROUTING_POLICY.config.orchestrator,
            alias: "autodev/worker"
        }
    };
    assert.throws(() => validateRoutingConfig(conflicting), /orchestrator\.alias conflicts with the configured role alias autodev\/worker/u);

    // RoutingPolicy is also defensive when constructed directly from an
    // unchecked configuration object rather than the normal loader.
    const policy = new RoutingPolicy(conflicting, ROUTING_POLICY.configFile, { environment: process.env });
    assert.equal(policy.agentModelAlias("worker"), null);
    assert.equal(policy.agentModelAlias("orchestrator"), null);
});

test("model enablement removes a model from every tier it serves and survives restore", () => {
    const config = validateRoutingConfig({
        providerGroups: {
            default: [["claude", "minimax"]],
            smart: [["claude"]],
            // The orchestrator fallback must be a provider that can delegate.
            orchestrator: [["claude"], ["antigravity-gemini"]]
        },
        providers: {
            claude: {
                models: {
                    default: CLAUDE_DEFAULT_TEST_MODEL,
                    orchestrator: CLAUDE_SMART_TEST_MODEL,
                    smart: CLAUDE_SMART_TEST_MODEL
                }
            },
            minimax: { models: { default: MINIMAX_DEFAULT_TEST_MODEL } },
            "antigravity-gemini": {
                models: { default: "gemini-test", orchestrator: "gemini-test" }
            }
        },
        roles: {
            default: { tier: "default" },
            "docs-researcher": { tier: "default" },
            "browser-tester": { tier: "default" },
            explorer: { tier: "default" },
            "github-worker": { tier: "default" },
            worker: { tier: "default" },
            validator: { tier: "default" },
            smart: { tier: "smart" },
            playtester: { tier: "default" },
            "playtest-analyst": { tier: "default" }
        },
        orchestrator: { alias: "autodev/orchestrator", tier: "orchestrator" }
    });
    const policy = new RoutingPolicy(config, "model-routing.json", {});

    assert.deepEqual(policy.configuredModels(), [
        {
            model: CLAUDE_DEFAULT_TEST_MODEL,
            provider: "claude",
            tiers: ["default"]
        },
        {
            model: CLAUDE_SMART_TEST_MODEL,
            provider: "claude",
            tiers: ["orchestrator", "smart"]
        },
        {
            model: MINIMAX_DEFAULT_TEST_MODEL,
            provider: "minimax",
            tiers: ["default"]
        },
        {
            model: "gemini-test",
            provider: "antigravity-gemini",
            tiers: ["default", "orchestrator"]
        }
    ]);

    policy.setModelEnabled("claude", CLAUDE_SMART_TEST_MODEL, false);
    assert.equal(policy.isModelEnabled("claude", CLAUDE_SMART_TEST_MODEL), false);
    assert.deepEqual(
        policy.orchestratorCandidates(seeded(3)).map(({ provider, model }) => [provider, model]),
        [["antigravity-gemini", "gemini-test"]]
    );
    assert.deepEqual(policy.roleCandidates("smart", seeded(3)), []);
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

    // Interactive changes require a configured or observed-routeable model.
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
        agentModels: {}
    });
    assert.equal(policy.isModelEnabled("claude", CLAUDE_SMART_TEST_MODEL), true);
});

function assignmentTestPolicy(): RoutingPolicy {
    return new RoutingPolicy(
        validateRoutingConfig({
            providerGroups: {
                default: [["claude"], ["copilot"]],
                smart: [["claude"]],
                "browser-tester": [["claude"]],
                orchestrator: [["claude"]]
            },
            providers: {
                claude: {
                    models: {
                        default: CLAUDE_DEFAULT_TEST_MODEL,
                        smart: CLAUDE_SMART_TEST_MODEL
                    }
                },
                copilot: { models: { default: "copilot" } },
                minimax: { models: { default: MINIMAX_DEFAULT_TEST_MODEL } },
                "opencli-gemini": { models: { default: "opencli-gemini-3.8-flash" } },
                "opencli-chatgpt": {
                    models: { default: "opencli-chatgpt-balanced" }
                }
            },
            roles: {
                default: { tier: "default" },
                "docs-researcher": { tier: "default" },
                "browser-tester": { tier: "browser-tester" },
                explorer: { tier: "default" },
                "github-worker": { tier: "default" },
                worker: { tier: "default" },
                validator: { tier: "default" },
                smart: { tier: "smart" },
                playtester: { tier: "default" },
                "playtest-analyst": { tier: "default" }
            },
            orchestrator: { alias: "autodev/orchestrator", tier: "orchestrator" }
        }),
        "model-routing.json",
        {}
    );
}

test("an agent-role model applies to that role only and clears back to the tier's model", () => {
    const policy = assignmentTestPolicy();
    const claudeModel = (role: string): string | undefined =>
        policy.roleCandidates(role, seeded(1)).find(({ provider }) => provider === "claude")?.model;

    policy.setAgentModel("claude", "explorer", CLAUDE_SMART_TEST_MODEL);
    assert.equal(claudeModel("explorer"), CLAUDE_SMART_TEST_MODEL);
    // The worker shares the explorer's tier and keeps the tier's model.
    assert.equal(claudeModel("worker"), CLAUDE_DEFAULT_TEST_MODEL);
    // An agent-role model wins over the Subagent model, which wins over the
    // tier's configured model.
    const assignedModel = "claude-assigned-test-model";
    policy.setDiscoveredProviderModels("claude", [
        {
            id: assignedModel,
            displayName: null,
            routeability: { status: "supported" }
        }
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

test("operator priorities rank providers within a tier and override the configured groups", () => {
    const policy = assignmentTestPolicy();
    assert.deepEqual(policy.effectiveProviderGroups("default", "subagent"), [["claude"], ["copilot"]]);
    // Copilot promoted ahead of Claude, which is demoted to P3.
    policy.setProviderAssignment("copilot", "subagent", {
        priority: 1,
        model: null
    });
    policy.setProviderAssignment("claude", "subagent", {
        priority: 3,
        model: null
    });
    assert.deepEqual(policy.effectiveProviderGroups("default", "subagent"), [["copilot"], ["claude"]]);
    assert.deepEqual(policy.providerTierPriorities("claude"), [
        { tier: "default", group: 2 },
        { tier: "smart", group: 2 },
        { tier: "browser-tester", group: 2 },
        { tier: "orchestrator", group: 1 }
    ]);
    assert.deepEqual(policy.providerTierPriorities("minimax"), []);
    assert.deepEqual(
        policy.roleCandidates("default", seeded(1)).map(({ provider }) => provider),
        ["copilot", "claude"]
    );
});

test("an unlisted provider enters a tier only when the operator assigns it a priority", () => {
    const policy = assignmentTestPolicy();
    const providers = (tier: string) => policy.effectiveProviderGroups(tier, "subagent").flat();
    // opencli-gemini is configured but in no group: opt-in.
    assert.equal(providers("default").includes("opencli-gemini"), false);
    const configuredModel = policy.configuredModel("opencli-gemini", "default");
    assert.ok(configuredModel);
    policy.setProviderAssignment("opencli-gemini", "subagent", {
        priority: 2,
        model: configuredModel
    });
    assert.deepEqual(policy.effectiveProviderGroups("default", "subagent"), [["claude"], ["copilot", "opencli-gemini"]]);
    const candidate = policy.roleCandidates("default", seeded(1)).find(({ provider }) => provider === "opencli-gemini");
    assert.equal(candidate?.model, configuredModel);
    // The `subagent` assignment governs every tier a subagent runs in.
    assert.equal(providers("smart").includes("opencli-gemini"), true);
    assert.equal(providers("browser-tester").includes("opencli-gemini"), true);
});

test("a disabled subagent assignment removes the provider from every subagent tier", () => {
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

test("a provider enabled for subagents serves the tier their subagents run in", () => {
    // The `default` tier holds the subagent roles (explorer, worker, validator),
    // and the operator's `subagent` role is the one that says "use this
    // provider for subagent work". Reading the tier's rank from the tier's own
    // role alone left such a provider enabled for subagents and never asked:
    // the Console reported it as enabled for them and no subagent ever reached
    // it.
    const policy = assignmentTestPolicy();
    policy.setProviderAssignment("opencli-gemini", "subagent", {
        priority: 1,
        model: "opencli-gemini-3.8-flash"
    });
    // A priority is a group, not a place in front of the group: P1 is the tier's
    // first group, which the configured providers are in as well.
    assert.deepEqual(policy.effectiveProviderGroups("default", "subagent"), [["claude", "opencli-gemini"], ["copilot"]]);
    const request = seeded(1);
    const candidates = policy.roleCandidates("explorer", request).map(({ provider }) => provider);
    assert.deepEqual(new Set(candidates), new Set(["claude", "copilot", "opencli-gemini"]));
});

test("the providers a tier cannot use are named, and why", () => {
    // A provider that is switched off, or disabled for the role, never becomes
    // a candidate, and the refusal that follows named only the providers that
    // were tried. An operator who had enabled a provider for the role could not
    // see why it was never asked.
    const policy = assignmentTestPolicy();
    policy.setProviderAssignment("opencli-gemini", "subagent", {
        priority: 1,
        model: "opencli-gemini-3.8-flash"
    });
    assert.deepEqual(policy.excludedProviders("default", "subagent"), []);
    policy.setProviderAssignment("opencli-gemini", "subagent", DISABLED_ASSIGNMENT);
    assert.deepEqual(policy.excludedProviders("default", "subagent"), [{ provider: "opencli-gemini", reason: "its subagent role is disabled" }]);
    // A provider the operator never configured is not excluded from a tier: it
    // was never in it.
    assert.deepEqual(
        policy.excludedProviders("default", "subagent").filter(({ provider }) => provider === "minimax"),
        []
    );
});

test("the orchestrator tier admits only providers that can delegate, however they are ranked", (t) => {
    // opencli-gemini cannot delegate (delegation: "none"), and this contract says MiniMax cannot either.
    t.after(useNonDelegatingContract("minimax"));
    const policy = assignmentTestPolicy();
    policy.setProviderAssignment("minimax", "orchestrator", {
        priority: 1,
        model: MINIMAX_DEFAULT_TEST_MODEL
    });
    policy.setProviderAssignment("opencli-gemini", "orchestrator", {
        priority: 2,
        model: "opencli-gemini-3.1-pro"
    });
    assert.deepEqual(
        policy.orchestratorCandidates(seeded(1)).map(({ provider }) => provider),
        ["claude"]
    );
    // A site whose transport cannot reach the shared gateway cannot orchestrate.
    assert.equal(policy.providerRoleCapabilityReason("opencli-gemini", "orchestrator"), "provider_cannot_delegate");
    assert.match(policy.providerRoleCapabilityExplanation("opencli-gemini", "orchestrator") ?? "", /no delegation path/u);
    // An opencli-backed provider that reaches the gateway holds the canonical
    // XACPX delegation path, so the transport alone never disqualifies it.
    assert.equal(policy.providerRoleCapabilityReason("opencli-chatgpt", "orchestrator"), null);
    assert.equal(policy.providerRoleCapabilityExplanation("opencli-chatgpt", "orchestrator"), null);
    // Copilot delegates through canonical XACPX, so it may orchestrate.
    policy.setProviderAssignment("copilot", "orchestrator", {
        priority: 3,
        model: "copilot"
    });
    assert.deepEqual(
        policy.orchestratorCandidates(seeded(1)).map(({ provider }) => provider),
        ["claude", "copilot"]
    );
    // An opencli-backed provider is ranked and admitted on the same terms.
    policy.setProviderAssignment("opencli-chatgpt", "orchestrator", {
        priority: 3,
        model: "opencli-chatgpt-balanced"
    });
    // The opencli-backed provider is admitted on the same terms; the order
    // within a priority band is the seeded shuffle, so membership is the claim.
    assert.deepEqual(
        policy
            .orchestratorCandidates(seeded(1))
            .map(({ provider }) => provider)
            .sort(STRING_COLLATOR.compare),
        ["claude", "copilot", "opencli-chatgpt"]
    );
});

test("a model the provider rejected as unknown stops being an operator choice", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    const configured = ROUTING_POLICY.config.providers.claude?.models.orchestrator;
    assert.ok(configured, "claude has a configured orchestrator model");
    const stale = "claude-retired-test-model";
    policy.setDiscoveredProviderModels("claude", [{ id: stale, displayName: null, routeability: { status: "supported" } }]);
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
    assert.equal(after?.model, configured, "the tier's configured model serves");
    assert.equal(policy.forgetRejectedModel("claude", stale), false);
});

test("a configured model the provider refuses is left to the cooldown", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    const configured = ROUTING_POLICY.config.providers["opencli-gemini"]!.models.orchestrator!;
    policy.setProviderAssignment("opencli-gemini", "orchestrator", {
        priority: 1,
        model: configured
    });
    assert.equal(policy.forgetRejectedModel("opencli-gemini", configured), false);
    assert.equal(policy.assignmentFor("opencli-gemini", "orchestrator")?.model, configured);
});

test("minimax orchestrator candidates default to high reasoningEffort instead of inheriting xhigh/max", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    const model = policy.configuredModel("minimax", "orchestrator");
    assert.ok(model);
    policy.setProviderAssignment("minimax", "orchestrator", {
        priority: 2,
        model
    });
    const candidates = policy.orchestratorCandidates(seeded(1), "minimax");
    const minimax = candidates.find((candidate) => candidate.provider === "minimax");
    assert.ok(minimax, "minimax must be present in orchestrator candidates");
    assert.equal(minimax.reasoningEffort, "high");
});

test("a specialized executor is a capability constraint, not a provider name", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    // The constraint is stated by the execution contract, so the policy can
    // enforce it for every managed entrypoint that needs a specialized turn.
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
    // A provider the contract does not qualify is not selectable, whatever the
    // tier's provider groups say: the constraints conflict, and the policy says
    // so instead of quietly serving another provider.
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

test("Router candidate selection records selected and excluded policy outcomes", () => {
    resetTelemetryExporter();
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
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
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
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
    assert.match(String(policy.admissionBlocker({ provider: "codex", model: "sonnet" })), /route cannot carry this model/u);
    assert.match(String(policy.admissionBlocker({ provider: "codex", model: "" })), /names no model/u);
    assert.match(String(policy.admissionBlocker({ provider: "", model: "sonnet" })), /names no provider/u);
    // A disabled provider or model is refused with its own reason.
    const disabled = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    disabled.setProviderEnabled("codex", false);
    assert.match(String(disabled.admissionBlocker({ provider: "codex", model: "gpt-6-luna" })), /provider is disabled/u);
    const disabledModel = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    disabledModel.setModelEnabled("codex", "gpt-6-luna", false);
    assert.match(String(disabledModel.admissionBlocker({ provider: "codex", model: "gpt-6-luna" })), /model is disabled/u);
});

test("the effective allocation verdict names every candidate and why each was refused", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, {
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
    });
    const verdict = policy.allocationVerdict("explorer");
    assert.ok(verdict.length > 0, "the explorer role has candidates to judge");
    // Exactly one candidate is the one the policy would take.
    assert.equal(verdict.filter((candidate) => candidate.status === "selected").length, 1);
    const selected = verdict.find((candidate) => candidate.status === "selected");
    assert.ok(selected);
    assert.equal(selected?.reason, null);
    assert.equal(selected?.detail, null);

    // A cooling provider is refused, and the refusal says so.
    const claude = verdict.find((candidate) => candidate.provider === "claude");
    assert.equal(claude?.status, "excluded");
    assert.equal(claude?.reason, "cooling_down");
    assert.equal(claude?.detail, "cooling down");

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

test("a disabled provider is refused by the verdict as ineligible, with its model named", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
    policy.setProviderEnabled("claude", false);
    const verdict = policy.allocationVerdict("explorer");
    const claude = verdict.find((candidate) => candidate.provider === "claude");
    assert.equal(claude?.status, "excluded");
    assert.equal(claude?.reason, "provider_ineligible");
    assert.match(String(claude?.detail), /switched off/u);
    assert.ok(claude?.model, "an excluded provider still names the model it would have served");
});

test("the verdict and the selection agree on the candidate the policy would take", () => {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, {
        environment: process.env,
        runtime: {
            cooldown: () => null,
            quotaExclusion: () => null
        }
    });
    const verdict = policy.allocationVerdict("explorer");
    const selected = verdict.find((candidate) => candidate.status === "selected");
    assert.ok(selected);
    // The selection path never takes a candidate the verdict excludes. Within
    // one priority band the policy shuffles its candidates, so it may take
    // any of the usable ones rather than the one the verdict names.
    const chosen = policy.selectSessionCandidate("explorer");
    const chosenStatus = verdict.find((candidate) => candidate.provider === chosen.provider && candidate.model === chosen.model)?.status;
    assert.ok(
        chosenStatus === "selected" || chosenStatus === "available",
        `the selection took ${chosen.provider}/${chosen.model}, which the verdict calls ${chosenStatus}`
    );
    // Excluding every candidate the verdict names leaves the policy with
    // nothing to serve, which is what the verdict said would happen.
    assert.throws(
        () =>
            policy.selectSessionCandidate("explorer", {
                excluded: new Map(verdict.map((candidate) => [`${candidate.provider}/${candidate.model ?? ""}`, "already_attempted" as const]))
            }),
        /unavailable|execution constraints/u
    );
});

test("allocation exhaustion distinguishes provider limits from other refusals", () => {
    const policyWithCooldowns = (areAllRateLimited: boolean) =>
        new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, {
            environment: process.env,
            runtime: {
                cooldown: (provider) =>
                    areAllRateLimited || provider === "claude" ? { ...GENERIC_COOLDOWN, failureClass: "rate_limit" } : GENERIC_COOLDOWN,
                quotaExclusion: () => null
            }
        });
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
    const cooling = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, {
        environment: process.env,
        runtime: { cooldown: () => GENERIC_COOLDOWN }
    });
    // A role with nothing to serve still answers with the reason each of its
    // candidates was refused.
    const refused = cooling.allocationTrail("explorer", null);
    assert.ok(refused.length > 0, "the explorer role has candidates to judge");
    for (const candidate of refused) {
        assert.equal(candidate.status, "excluded");
        assert.equal(candidate.reason, "cooling_down");
        assert.equal(candidate.detail, "cooling down");
    }

    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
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

test("an exclusion carries the reason the attempt was refused", async () => {
    resetTelemetryExporter();
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: process.env });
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
    const trail = policy.allocationTrail("explorer", null, {}, new Map([[`${first.provider}/${first.model}`, "safe_rejection" as const]]));
    const excluded = trail.find((candidate) => candidate.provider === first.provider && candidate.model === first.model);
    assert.equal(excluded?.status, "excluded");
    assert.equal(excluded?.reason, "safe_rejection");
    assert.match(String(excluded?.detail), /refused the request without doing/u);
});
