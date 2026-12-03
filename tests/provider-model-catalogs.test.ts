import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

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

const routing = JSON.parse(readFileSync(new URL("../config/model-routing.json", import.meta.url), "utf8")) as {
    readonly providers: Record<string, { readonly models?: Record<string, unknown> }>;
};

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

test("every catalog belongs to a configured provider and names each model once", () => {
    assert.ok(catalogs.has("codex"));
    for (const [provider, models] of catalogs) {
        assert.ok(routing.providers[provider], `${provider} is not a routing provider`);
        const slugs = models.map((model) => model.slug);
        assert.deepEqual(slugs, [...new Set(slugs)], provider);
    }
});

test("every model routing assigns to a catalogued provider has a catalog entry", () => {
    for (const [provider, models] of catalogs) {
        const slugs = new Set(models.map((model) => model.slug));
        const assigned = Object.values(routing.providers[provider]?.models ?? {});
        for (const model of assigned) {
            if (typeof model !== "string") continue;
            assert.ok(slugs.has(model), `${provider} catalog is missing "${model}"`);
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
