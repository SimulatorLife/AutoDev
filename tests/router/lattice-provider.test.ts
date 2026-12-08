/**
The Lattice provider in the shipped configuration.

Lattice is an OpenAI-compatible chat API the Runtime serves through the
MiniMax Code executor. The documents that own it are the static provider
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
import { LATTICE_DEFAULT_BASE_URL, providerModelRouteability } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

const REGISTRY = validateRoutingConfig(
    parseJsoncObject(readFileSync(path.join(REPO_ROOT, "config", "providers.jsonc"), "utf8"), "config/providers.jsonc")
);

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
    assert.equal(provider.baseUrl, LATTICE_DEFAULT_BASE_URL);
    assert.equal(provider.envKey, "LATTICE_API_KEY");
    assert.equal(provider.links?.documentation, "https://chat.lewd.win/docs");
    assert.equal("models" in (provider as unknown as Record<string, unknown>), false);
});

test("Lattice's adapter carries every catalogued chat model, fresh chat IDs, and no embedding model", () => {
    for (const model of CATALOG.models) {
        assert.equal(providerModelRouteability("lattice", model.slug).status, "supported", `${model.slug} is routable`);
    }
    assert.equal(
        providerModelRouteability("lattice", "fresh-chat-model-v2").status,
        "supported",
        "new chat model IDs are routable without config edits"
    );
    assert.equal(
        providerModelRouteability("lattice", "pylon-embeddinggemma-2-aerodimaris-q8").status,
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
            .filter((model) => model.provider === "lattice")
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
