import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { type RoutingConfig, RoutingPolicy, validateRoutingConfig } from "@simulatorlife/autodev-runtime/router/routing";
import {
    antigravityPartitionForDiscoveredModel,
    antigravityProvider,
    claudeModelAlias,
    isProviderRequestModel
} from "@simulatorlife/autodev-runtime/shared/provider-model-ids";

const ROUTING_CONFIG_SOURCE = readFileSync(new URL("../config/providers.jsonc", import.meta.url), "utf8");
const ROUTING_CONFIG: RoutingConfig = validateRoutingConfig(parseJsoncObject(ROUTING_CONFIG_SOURCE, "config/providers.jsonc"));

const AGY_CLAUDE_IDS = [
    "claude-opus-5-5-low",
    "claude-opus-5-5-medium",
    "claude-opus-5-5-high",
    "claude-sonnet-5-5-low",
    "claude-sonnet-5-5-medium",
    "claude-sonnet-5-5-high"
];

const policy = new RoutingPolicy(ROUTING_CONFIG, "config/providers.jsonc");

// Runtime routing now selects the provider explicitly; adapter-owned
// Antigravity partitioning splits `agy` models between Gemini and
// non-Gemini quota pools without regexes in providers.jsonc.
test("an effort-suffixed Claude id partitions to antigravity-claude-gpt, not antigravity-gemini", () => {
    const route = policy.providerRoute("antigravity-claude-gpt");
    assert.ok(route);
    assert.equal(route.baseUrl, "acp://agy");
    assert.equal(route.healthUrl, undefined);
    for (const model of AGY_CLAUDE_IDS) {
        assert.equal(antigravityPartitionForDiscoveredModel(model), "antigravity-claude-gpt", model);
        assert.equal(policy.modelRouteability("antigravity-claude-gpt", model).status, "supported", model);
        assert.equal(policy.modelRouteability("antigravity-gemini", model).status, "unsupported", model);
    }
});

// agy meters Gemini and Claude/GPT-OSS separately, and each is its own
// provider, so every agy id names exactly one of them -- and a `gpt-oss-` id is
// agy's, never Codex's.
test("each agy model id partitions to the Antigravity provider that meters it", () => {
    for (const [model, provider] of [
        ["gemini-3.8-flash-medium", "antigravity-gemini"],
        ["gemini-3.8-flash-high", "antigravity-gemini"],
        ["gemini-2.5-pro", "antigravity-gemini"],
        ["gemini-pro-orchestrator-argon", "antigravity-gemini"],
        ["claude-opus-5-5-high", "antigravity-claude-gpt"],
        ["gpt-oss-120b-medium", "antigravity-claude-gpt"]
    ] as const) {
        assert.equal(antigravityPartitionForDiscoveredModel(model), provider, model);
        assert.equal(antigravityProvider(model), provider, model);
        assert.equal(policy.modelRouteability(provider, model).status, "supported", model);
    }
    for (const model of ["gpt-6-luna", "gpt-5.6-terra", "claude-opus-5-5"]) assert.equal(antigravityProvider(model), null, model);
    assert.equal(policy.modelRouteability("codex", "gpt-6-luna").status, "supported");
});

test("Anthropic's own Claude ids keep routing to the Claude provider", () => {
    for (const model of ["claude-opus-5-5", "sonnet", "opus", "haiku"]) {
        assert.equal(policy.modelRouteability("claude", model).status, "supported", `${model} must be routeable on claude`);
    }
});

// A model id with mistyped Claude syntax still fails the legacy lifecycle gate.
test("a mistyped Claude id belongs to no lifecycle gate", () => {
    assert.equal(isProviderRequestModel('{"model":"claude-opus-5.5"}', "antigravity"), false);
    assert.equal(isProviderRequestModel('{"model":"claude-opus-5.5"}', "claude"), false);
});

test("request model identification rejects malformed envelopes for every provider", () => {
    const malformed = [
        "",
        "{",
        "null",
        "[]",
        '"sonnet"',
        "42",
        "{}",
        '{"model":null}',
        '{"model":12}',
        '{"model":false}',
        '{"model":[]}',
        '{"model":{}}'
    ];
    for (const provider of ["antigravity", "claude", "minimax"] as const) {
        for (const input of malformed) {
            assert.equal(isProviderRequestModel(input, provider), false, provider + ": " + input);
        }
    }
});

test("Antigravity trims and lowercases models without claiming Claude bridge ids", () => {
    for (const model of [" GEMINI-3.8-FLASH-HIGH ", " CLAUDE-OPUS-5-5-HIGH ", " claude-sonnet-5-5-medium "]) {
        const request = JSON.stringify({ model });
        assert.equal(isProviderRequestModel(request, "antigravity"), true, model);
        assert.equal(isProviderRequestModel(request, "claude"), false, model);
    }
    const claudeRequest = JSON.stringify({ model: " claude-opus-5-5 " });
    assert.equal(isProviderRequestModel(claudeRequest, "claude"), true);
    assert.equal(isProviderRequestModel(claudeRequest, "antigravity"), false);
});

// The two lifecycle gates must stay disjoint: the same request has to start
// exactly one bridge, and the wrong one is a connection refused on :4002.
test("the antigravity and claude lifecycle gates never both claim a model", () => {
    for (const model of [...AGY_CLAUDE_IDS, "gemini-3.8-flash-high", "claude-opus-5-5", "sonnet", "MiniMax-M3"]) {
        const agy = isProviderRequestModel(JSON.stringify({ model }), "antigravity");
        const claude = isProviderRequestModel(JSON.stringify({ model }), "claude");
        assert.ok(agy === false || claude === false, `${model} must start at most one bridge`);
        if (agy) assert.equal(policy.modelRouteability(antigravityProvider(model)!, model).status, "supported");
        if (claude) assert.equal(policy.modelRouteability("claude", model).status, "supported");
    }
});

test("each agy Claude id is routeable under antigravity-claude-gpt when discovered", () => {
    const probePolicy = new RoutingPolicy(structuredClone(ROUTING_CONFIG), "config/providers.jsonc");
    probePolicy.setDiscoveredProviderModels(
        "antigravity-claude-gpt",
        AGY_CLAUDE_IDS.map((id) => ({ id, displayName: id, routeability: { status: "supported" as const } })),
        { status: "observed" }
    );
    for (const model of AGY_CLAUDE_IDS) {
        assert.equal(probePolicy.modelRouteability("antigravity-claude-gpt", model).status, "supported", `${model} must be routeable`);
        assert.equal(probePolicy.isModelAvailableForProvider("antigravity-claude-gpt", model), true, `${model} must be selectable`);
    }
});

test("every Antigravity catalog model matches its provider route and has a display name", () => {
    for (const provider of ["antigravity-gemini", "antigravity-claude-gpt"]) {
        const catalog = JSON.parse(readFileSync(new URL(`../config/catalogs/${provider}-model-catalog.json`, import.meta.url), "utf8")) as {
            models: Array<{ slug: string; display_name: string }>;
        };
        assert.ok(catalog.models.length > 0, provider);
        for (const model of catalog.models) {
            // Each catalog names only models its own provider serves.
            assert.equal(antigravityProvider(model.slug), provider, model.slug);
            assert.equal(policy.modelRouteability(provider, model.slug).status, "supported", model.slug);
            // A catalog entry with no display name renders as a bare id in the Console.
            assert.ok(model.display_name.trim().length > 0, `${model.slug} needs a display name`);
        }
    }
});

test("a versioned Claude id names its family alias; another id never borrows one", () => {
    assert.equal(claudeModelAlias("claude-sonnet-5-5"), "sonnet");
    assert.equal(claudeModelAlias("claude-opus-5-5"), "opus");
    assert.equal(claudeModelAlias("claude-haiku"), "haiku");
    assert.equal(claudeModelAlias("claude-fable-5"), "fable");
    // An id outside the families is not matched by length alone.
    assert.equal(claudeModelAlias("claude-nova-5"), null);
    assert.equal(claudeModelAlias("gpt-6.2-sol-x"), null);
});
