import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { validateRoutingConfig } from "@simulatorlife/autodev-runtime/router/routing";
import { providerModelRouteability } from "@simulatorlife/autodev-runtime/shared/provider-model-routeability";

import { providerCatalogDisplayNames, providerCatalogModels, providerReasoningLevels } from "../runtime/src/shared/model-catalog.ts";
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

test("catalog entries are routeable by their owning provider adapter unless their window cannot hold an agent", () => {
    for (const [provider, models] of catalogs) {
        for (const model of models) {
            assert.equal(
                providerModelRouteability(provider, model.slug).status,
                model.slug === "nemotron-bolt-e2b" ? "unsupported" : "supported",
                `${provider} catalog slug "${model.slug}"`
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

test("the catalogue authority resolves the repository root when it reads, not when it loads", (t) => {
    const root = temporaryDirectory(t, "ad-catalog-root-");
    const directory = path.join(root, "config", "catalogs");
    mkdirSync(directory, { recursive: true });
    writeFileSync(
        path.join(directory, "fixture-model-catalog.json"),
        JSON.stringify({
            models: [{ slug: "known", display_name: "Known", default_reasoning_level: "high", supported_reasoning_levels: [{ effort: "high" }] }]
        })
    );
    const previous = process.env.AUTODEV_REPO_ROOT;
    try {
        // The root is named after this module was imported, so a root the
        // authority resolved when it loaded would miss it.
        process.env.AUTODEV_REPO_ROOT = root;
        assert.deepEqual(providerReasoningLevels("fixture").get("known"), { defaultLevel: "high", supportedLevels: ["high"] });
        assert.deepEqual(
            providerCatalogModels("fixture").map((entry) => entry.slug),
            ["known"]
        );
        // A provider without a catalogue says nothing about its models.
        assert.equal(providerReasoningLevels("nonexistent").size, 0);
        assert.deepEqual(providerCatalogModels("nonexistent"), []);
    } finally {
        if (previous === undefined) delete process.env.AUTODEV_REPO_ROOT;
        else process.env.AUTODEV_REPO_ROOT = previous;
    }
});

test("the catalogue authority exposes the model entries it read, with the catalogue's own metadata", (t) => {
    const root = temporaryDirectory(t, "ad-catalog-entries-");
    const directory = path.join(root, "config", "catalogs");
    mkdirSync(directory, { recursive: true });
    writeFileSync(
        path.join(directory, "fixture-model-catalog.json"),
        JSON.stringify({
            models: [
                {
                    slug: "budgeted",
                    display_name: "Budgeted",
                    default_reasoning_level: null,
                    supported_reasoning_levels: [],
                    context_window: 8192,
                    max_output_tokens: 2048
                },
                { slug: "effort", display_name: "Effort", default_reasoning_level: "high", supported_reasoning_levels: [{ effort: "high" }] },
                { slug: "unobserved", display_name: "Unobserved" },
                { slug: "malformed", display_name: "Malformed", supported_reasoning_levels: [{ effort: "high" }, {}] }
            ]
        })
    );
    const entries = providerCatalogModels("fixture", root);
    assert.deepEqual(
        entries.map((entry) => entry.slug),
        ["budgeted", "effort", "unobserved", "malformed"]
    );
    const budgeted = entries.find((entry) => entry.slug === "budgeted");
    assert.ok(budgeted, "the catalogue declares a budgeted model");
    assert.equal(budgeted.displayName, "Budgeted");
    assert.equal(budgeted.defaultLevel, null);
    assert.deepEqual(budgeted.supportedLevels, []);
    // The catalogue's own entry travels with the observation, so metadata the
    // authority does not interpret stays available.
    assert.equal(budgeted.raw.context_window, 8192);
    assert.equal(budgeted.raw.max_output_tokens, 2048);

    const effort = entries.find((entry) => entry.slug === "effort");
    assert.ok(effort, "the catalogue declares a model with an effort control");
    assert.equal(effort.defaultLevel, "high");
    assert.deepEqual(effort.supportedLevels, ["high"]);

    // An absent list and a malformed one are both unobserved, which is not
    // the same statement as a model that supports no effort.
    const unobserved = entries.find((entry) => entry.slug === "unobserved");
    assert.ok(unobserved, "the catalogue declares a model without levels");
    assert.equal(unobserved.supportedLevels, null);
    const malformed = entries.find((entry) => entry.slug === "malformed");
    assert.ok(malformed, "the catalogue declares a model with malformed levels");
    assert.equal(malformed.supportedLevels, null);

    // The entries come from the shared cached read, not from a second parse.
    assert.equal(providerCatalogModels("fixture", root), entries);
});

test("the catalogue authority observes a catalogue rewritten after the first read", (t) => {
    const root = temporaryDirectory(t, "ad-catalog-rewrite-");
    const directory = path.join(root, "config", "catalogs");
    mkdirSync(directory, { recursive: true });
    const catalogPath = path.join(directory, "fixture-model-catalog.json");
    // Both revisions carry the same modification time, so only the change
    // time and the size can tell the two observations apart.
    const revisionTime = new Date(1_700_000_000_000);
    const write = (body: unknown) => {
        writeFileSync(catalogPath, JSON.stringify(body), "utf8");
        utimesSync(catalogPath, revisionTime, revisionTime);
    };

    write({ models: [{ slug: "known", supported_reasoning_levels: [{ effort: "high" }] }] });
    const before = providerCatalogModels("fixture", root);
    assert.deepEqual(
        before.map((entry) => entry.supportedLevels),
        [["high"]]
    );

    write({ models: [{ slug: "known", display_name: "Known", supported_reasoning_levels: [] }] });
    const after = providerCatalogModels("fixture", root);
    assert.deepEqual(
        after.map((entry) => entry.supportedLevels),
        [[]]
    );
    // The rewrite is a new observation, not the cached one.
    assert.notEqual(after, before);
});
