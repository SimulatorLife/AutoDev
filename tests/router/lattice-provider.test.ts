/**
The Lattice provider in the shipped configuration.

Lattice is a model-API provider: an OpenAI-compatible chat endpoint with no
agent harness of its own, whose turns run in a registered host agent CLI
(MiniMax Code by default). The documents that own it are the static provider
registry (`config/providers.jsonc`, carrying the endpoint, route pattern,
credential env key, and links), the model catalogue (display names and
reasoning levels) and the execution contract (transport capabilities).
*/

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { getAutoDevelopmentModels, getAutoDevelopmentProviders } from "@simulatorlife/autodev-data/openlit";
import { validateRoutingConfig } from "@simulatorlife/autodev-runtime/router/routing";
import { providerModelRouteability } from "@simulatorlife/autodev-runtime/shared/provider-model-routeability";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

const REGISTRY_SOURCE = readFileSync(path.join(REPO_ROOT, "config", "providers.jsonc"), "utf8");
const REGISTRY = validateRoutingConfig(parseJsoncObject(REGISTRY_SOURCE, "config/providers.jsonc"));

const CONTRACT = JSON.parse(readFileSync(path.join(REPO_ROOT, "config", "execution-contract.json"), "utf8")) as {
    readonly providers: Record<string, { delegation: string; mcpIngress: string }>;
};

const CATALOG = JSON.parse(readFileSync(path.join(REPO_ROOT, "config", "catalogs", "lattice-model-catalog.json"), "utf8")) as {
    readonly models: Array<{ slug: string; display_name: string }>;
};

test("the provider registry declares Lattice's route and links without static models or regexes", () => {
    const provider = REGISTRY.providers.lattice;
    assert.ok(provider, "Lattice is a registered provider");
    assert.equal("pattern" in (provider as unknown as Record<string, unknown>), false);
    assert.equal(provider.baseUrl, "https://chat.lewd.win/v1");
    assert.equal(provider.envKey, "LATTICE_API_KEY");
    assert.equal(provider.links?.documentation, "https://chat.lewd.win/docs");
    assert.equal("models" in (provider as unknown as Record<string, unknown>), false);
});

test("the provider registry declares Lattice as an OpenAI chat model-API provider with its served limits", () => {
    assert.deepEqual(REGISTRY.providers.lattice?.modelApi, { api: "openai-chat", limits: { context: 16_384, output: 4096 } });
});

test("Lattice's adapter carries every catalogued chat model, fresh chat IDs, and no embedding model", () => {
    for (const model of CATALOG.models) {
        if (model.slug === "nemotron-bolt-e2b") continue;
        assert.equal(providerModelRouteability("lattice", model.slug).status, "supported", `${model.slug} is routable`);
    }
    assert.deepEqual(providerModelRouteability("lattice", "nemotron-bolt-e2b"), {
        status: "unsupported",
        reason: "Its 4,096-token context window is too small for an agent's instructions and tools."
    });
    assert.equal(
        providerModelRouteability("lattice", "fresh-chat-model-v2").status,
        "supported",
        "new chat model IDs are routable without config edits"
    );
    assert.equal(
        providerModelRouteability("lattice", "embeddings-gemma2-multimodal").status,
        "unsupported",
        "an embedding model is not a chat model"
    );
});

test("the execution contract declares what Lattice's transport can deliver", () => {
    const provider = CONTRACT.providers.lattice;
    assert.ok(provider, "Lattice is in the execution contract");
    assert.equal(provider.delegation, "xacpx");
    assert.equal(provider.mcpIngress, "local");
});

test("every Lattice model the catalogue names is priced", () => {
    const priced = new Set(
        getAutoDevelopmentModels()
            .filter((model) => model.provider === "lattice" && model.prices !== null)
            .map((model) => model.modelId)
    );
    assert.ok(priced.size > 0, "Lattice has price rows");
    for (const model of CATALOG.models) {
        assert.ok(priced.has(model.slug), `${model.slug} has a price row`);
    }
    assert.ok(
        getAutoDevelopmentProviders().some((provider) => provider.providerId === "lattice"),
        "Lattice is registered with OpenLIT"
    );
});
