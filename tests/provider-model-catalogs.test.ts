import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { validateRoutingConfig } from "@simulatorlife/autodev-runtime/router/routing";
import { providerModelRouteability } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";

import { providerCatalogDisplayNames, providerReasoningLevels } from "../runtime/src/shared/model-catalog.ts";
import { temporaryDirectory } from "../runtime/tests/support/temporary-directory.ts";

/**
Each provider's catalog (`config/catalogs/<provider>-model-catalog.json`) is
the Console's source for that provider's model display names and reasoning
levels. A model with no reasoning-effort control lists no level and defaults to
`null`; `none` is a level a model can switch to. A model-API provider's catalog may also carry a model's served budget
(`context_window`, `max_output_tokens`), which its host agent CLI's profile
registers in place of the provider's default budget.
*/
interface CatalogEntry {
    readonly slug: string;
    readonly display_name: string;
    readonly default_reasoning_level: string | null;
    readonly supported_reasoning_levels: ReadonlyArray<{
        readonly effort: string;
    }>;
}

const CATALOG_DIRECTORY = new URL("../config/catalogs/", import.meta.url);
const CATALOG_SUFFIX = "-model-catalog.json";
const CATALOG_FIELDS = ["default_reasoning_level", "display_name", "slug", "supported_reasoning_levels"];
const MODEL_API_BUDGET_FIELDS = new Set(["context_window", "max_output_tokens"]);
const NAME_ORDER = new Intl.Collator("en");

const registrySource = readFileSync(new URL("../config/providers.jsonc", import.meta.url), "utf8");
const registry = validateRoutingConfig(parseJsoncObject(registrySource, "config/providers.jsonc"));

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

test("catalog entries carry only what the Console and a model-API host read, with a supported default effort", () => {
    for (const [provider, models] of catalogs) {
        const isModelApi = registry.providers[provider]?.modelApi !== undefined;
        for (const model of models) {
            const keys = Object.keys(model);
            const budget = keys.filter((key) => MODEL_API_BUDGET_FIELDS.has(key));
            assert.ok(isModelApi || budget.length === 0, `${provider}:${model.slug} budget fields belong to a model-API provider`);
            for (const key of budget) {
                const value = (model as unknown as Record<string, unknown>)[key];
                assert.ok(Number.isSafeInteger(value) && (value as number) > 0, `${provider}:${model.slug} ${key} is a positive token count`);
            }
            assert.deepEqual(
                keys.filter((key) => !MODEL_API_BUDGET_FIELDS.has(key)).sort(NAME_ORDER.compare),
                CATALOG_FIELDS,
                `${provider}:${model.slug}`
            );
            assert.ok(model.display_name.trim(), `${provider}:${model.slug}`);
            const efforts = model.supported_reasoning_levels.map(({ effort }) => effort);
            assert.equal(new Set(efforts).size, efforts.length, `${provider}:${model.slug}`);
            if (efforts.length === 0) {
                assert.equal(model.default_reasoning_level, null, `${provider}:${model.slug} has no level to default to`);
                continue;
            }
            assert.ok(
                efforts.some((effort) => effort !== "none"),
                `${provider}:${model.slug} offers "none" with nothing to switch from; a model with no effort control lists no level`
            );
            assert.ok(
                model.default_reasoning_level !== null && efforts.includes(model.default_reasoning_level),
                `${provider}:${model.slug} default reasoning level must be supported`
            );
        }
    }
});

test("catalog observations distinguish explicit empty effort levels from missing or malformed metadata", (t) => {
    const root = temporaryDirectory(t, "ad-catalog-evidence-");
    const directory = path.join(root, "config", "catalogs");
    mkdirSync(directory, { recursive: true });
    writeFileSync(
        path.join(directory, "fixture-model-catalog.json"),
        JSON.stringify({
            models: [
                { slug: "no-effort", display_name: "No effort", default_reasoning_level: null, supported_reasoning_levels: [] },
                { slug: "known", display_name: "Known", default_reasoning_level: "high", supported_reasoning_levels: [{ effort: "high" }] },
                { slug: "missing", display_name: "Missing" },
                { slug: "malformed", display_name: "Malformed", supported_reasoning_levels: [{ effort: "high" }, {}] },
                { slug: "noncanonical", display_name: "Noncanonical", supported_reasoning_levels: [{ effort: " high " }] }
            ]
        })
    );
    const levels = providerReasoningLevels("fixture", root);
    assert.deepEqual(levels.get("no-effort"), { defaultLevel: null, supportedLevels: [] });
    assert.deepEqual(levels.get("known"), { defaultLevel: "high", supportedLevels: ["high"] });
    assert.equal(levels.get("missing"), undefined);
    assert.equal(levels.get("malformed"), undefined);
    assert.equal(levels.get("noncanonical"), undefined);
    assert.equal(levels.get("absent"), undefined);
    assert.equal(providerReasoningLevels("nonexistent", root).size, 0);
    assert.equal(providerCatalogDisplayNames("fixture", root).get("missing"), "Missing");
});
