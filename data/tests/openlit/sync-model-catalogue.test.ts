import assert from "node:assert/strict";
import test from "node:test";

import { getAutoDevelopmentModels, getAutoDevelopmentProviders } from "@simulatorlife/autodev-data/openlit";

test("getAutoDevelopmentProviders returns all canonical AutoDev providers", () => {
    const providers = getAutoDevelopmentProviders();
    const providerIds = new Set(providers.map((p) => p.providerId));

    assert.ok(providerIds.has("claude"));
    assert.ok(providerIds.has("antigravity-gemini"));
    assert.ok(providerIds.has("antigravity-claude-gpt"));
    assert.ok(providerIds.has("minimax"));
    assert.ok(providerIds.has("copilot"));
    assert.ok(providerIds.has("codex"));
    assert.ok(providerIds.has("autodev"));

    for (const provider of providers) {
        assert.ok(provider.displayName.length > 0);
        assert.ok(provider.description.length > 0);
        assert.equal(provider.requiresVault, false);
        assert.equal(provider.isDefault, true);
    }
});

test("getAutoDevelopmentModels returns valid catalog models with real or unknown prices and positive context windows", () => {
    const models = getAutoDevelopmentModels();
    assert.ok(models.length > 0);

    const modelKeys = new Set<string>();

    for (const model of models) {
        const key = `${model.provider}::${model.modelId}`;
        assert.ok(!modelKeys.has(key), `Duplicate model registration found for ${key}`);
        modelKeys.add(key);

        assert.ok(model.displayName.length > 0);
        assert.equal(model.modelType, "chat");
        // A served window, not a frontier-model floor: Lattice serves 16k-token models.
        assert.ok(Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0, `${key} context window`);
        if (model.prices) {
            assert.ok(model.prices.input > 0 && model.prices.output > 0, `${key} is stored as free; an unknown price is null`);
            assert.ok(model.prices.cacheRead >= 0 && model.prices.cacheWrite >= 0, `${key} cache prices`);
        }
        assert.ok(Array.isArray(model.capabilities));
        assert.ok(model.capabilities.includes("chat"));
    }
});
