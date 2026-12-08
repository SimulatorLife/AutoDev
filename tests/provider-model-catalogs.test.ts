import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { validateRoutingConfig } from "@simulatorlife/autodev-runtime/router/routing";
import { providerModelRouteability } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";

/**
Each provider's catalog (`config/catalogs/<provider>-model-catalog.json`) is
the Console's source for that provider's model display names and reasoning
levels, and nothing else reads it.
*/
interface CatalogEntry {
    readonly slug: string;
    readonly display_name: string;
    readonly default_reasoning_level: string;
    readonly supported_reasoning_levels: ReadonlyArray<{
        readonly effort: string;
    }>;
}

const CATALOG_DIRECTORY = new URL("../config/catalogs/", import.meta.url);
const CATALOG_SUFFIX = "-model-catalog.json";
const CATALOG_FIELDS = ["default_reasoning_level", "display_name", "slug", "supported_reasoning_levels"];
const NAME_ORDER = new Intl.Collator("en");

const registry = validateRoutingConfig(
    parseJsoncObject(readFileSync(new URL("../config/providers.jsonc", import.meta.url), "utf8"), "config/providers.jsonc")
);

const catalogs = new Map(
    readdirSync(CATALOG_DIRECTORY)
        .filter((name) => name.endsWith(CATALOG_SUFFIX))
        .map((name) => [
            name.slice(0, -CATALOG_SUFFIX.length),
            (
                JSON.parse(readFileSync(new URL(name, CATALOG_DIRECTORY), "utf8")) as {
                    readonly models: readonly CatalogEntry[];
                }
            ).models
        ])
);

test("every catalog belongs to a registered provider and names each model once", () => {
    assert.ok(catalogs.has("codex"));
    for (const [provider, models] of catalogs) {
        assert.ok(registry.providers[provider], `${provider} is not a registered provider`);
        const slugs = models.map((model) => model.slug);
        assert.deepEqual(slugs, [...new Set(slugs)], provider);
    }
});

test("catalog entries are routeable by their owning provider adapter", () => {
    for (const [provider, models] of catalogs) {
        for (const model of models) {
            assert.equal(
                providerModelRouteability(provider, model.slug).status,
                "supported",
                `${provider} catalog slug "${model.slug}" must be routeable by its provider adapter`
            );
        }
    }
});

test("catalog entries carry only what the Console reads, with a supported default effort", () => {
    for (const [provider, models] of catalogs) {
        for (const model of models) {
            assert.deepEqual(Object.keys(model).sort(NAME_ORDER.compare), CATALOG_FIELDS, `${provider}:${model.slug}`);
            assert.ok(model.display_name.trim(), `${provider}:${model.slug}`);
            const efforts = model.supported_reasoning_levels.map(({ effort }) => effort);
            assert.ok(efforts.length > 0, `${provider}:${model.slug}`);
            assert.equal(new Set(efforts).size, efforts.length, `${provider}:${model.slug}`);
            assert.ok(efforts.includes(model.default_reasoning_level), `${provider}:${model.slug} default reasoning level must be supported`);
        }
    }
});
