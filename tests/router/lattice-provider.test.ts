/**
The Lattice provider in the shipped configuration.

Lattice is an OpenAI-compatible chat API the Runtime serves through the
MiniMax Code executor. The documents that own it are the routing
configuration (the endpoint, the credential and the models), the model
catalogue (the display names and reasoning levels) and the execution contract
(the capabilities the transport can deliver). This test keeps them in step and
pins the two decisions a reader cannot infer from them: which models Lattice's
route may carry, and that Lattice serves no role until an operator assigns it.
*/

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { getAutoDevelopmentModels, getAutoDevelopmentProviders } from "@simulatorlife/autodev-data/openlit";
import { LATTICE_DEFAULT_BASE_URL, LATTICE_MODEL_PATTERN } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

const ROUTING = JSON.parse(readFileSync(path.join(REPO_ROOT, "config", "model-routing.json"), "utf8")) as {
    readonly routes: Record<string, { pattern: string; baseUrl: string; envKey?: string | null }>;
    readonly providers: Record<string, { models: Record<string, string>; links?: Record<string, string> }>;
    readonly providerGroups: Record<string, string[][]>;
};

const CONTRACT = JSON.parse(readFileSync(path.join(REPO_ROOT, "config", "execution-contract.json"), "utf8")) as {
    readonly providers: Record<string, { delegation: string; mcpIngress: string }>;
};

const CATALOG = JSON.parse(readFileSync(path.join(REPO_ROOT, "config", "catalogs", "lattice-model-catalog.json"), "utf8")) as {
    readonly models: Array<{ slug: string; display_name: string }>;
};

test("the routing configuration declares Lattice's route and provider", () => {
    const route = ROUTING.routes.lattice;
    assert.ok(route, "Lattice has a route");
    assert.equal(route.pattern, LATTICE_MODEL_PATTERN.source, "the shipped route pattern is the shared one");
    assert.equal(route.baseUrl, LATTICE_DEFAULT_BASE_URL);
    assert.equal(route.envKey, "LATTICE_API_KEY");

    const provider = ROUTING.providers.lattice;
    assert.ok(provider, "Lattice is a configured provider");
    assert.ok(Object.keys(provider.models).length > 0, "Lattice assigns a model");
    assert.equal(provider.links?.documentation, "https://chat.lewd.win/docs");
});

test("Lattice's route carries every catalogued chat model and no embedding model", () => {
    const pattern = new RegExp(ROUTING.routes.lattice?.pattern ?? "");
    for (const model of CATALOG.models) {
        assert.equal(pattern.test(model.slug), true, `${model.slug} is routable`);
    }
    assert.equal(pattern.test("pylon-embeddinggemma-2-aerodimaris-q8"), false, "an embedding model is not a chat model");
});

test("the execution contract declares what Lattice's transport can deliver", () => {
    const provider = CONTRACT.providers.lattice;
    assert.ok(provider, "Lattice is in the execution contract");
    assert.equal(provider.delegation, "xacpx");
    assert.equal(provider.mcpIngress, "local");
});

test("Lattice serves no role until an operator assigns it", () => {
    for (const [tier, groups] of Object.entries(ROUTING.providerGroups)) {
        for (const group of groups) {
            assert.equal(group.includes("lattice"), false, `${tier} does not rank Lattice by default`);
        }
    }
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
