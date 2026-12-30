import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { claudeModelAlias } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

export interface ModelCatalogReasoningInfo {
    readonly defaultLevel: string | null;
    readonly supportedLevels: readonly string[];
}

/**
One model's entry in a provider's catalogue, as the shared authority read it.

The catalogue's own entry travels with the observation, so metadata the
authority does not interpret -- a model's served token budget, for one --
stays available to whoever reads the catalogue.
*/
export interface ModelCatalogEntry {
    /**
The model's catalogue id, exactly as the catalogue spells it.
*/
    readonly slug: string;
    /**
The catalogue's own entry, unaltered.
*/
    readonly raw: Readonly<Record<string, unknown>>;
    /**
The display name the entry declares, or `null` when it declares none.
*/
    readonly displayName: string | null;
    /**
The reasoning level the entry defaults to, or `null` when it declares
none.
*/
    readonly defaultLevel: string | null;
    /**
The levels the entry supports, or `null` when the catalogue states none:
an absent list and a malformed one are both unobserved, which is not the
same statement as a model that supports no effort.
*/
    readonly supportedLevels: readonly string[] | null;
}

/**
The fingerprint of a catalogue file, as the operating system reports it.

A catalogue rewritten within the same millisecond keeps its modification
time, but its change time and its size still move, so the shared read
observes the rewrite instead of serving the previous observation.
*/
interface ModelCatalogSignature {
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
    readonly size: bigint;
}

interface CachedModelCatalog {
    readonly signature: ModelCatalogSignature;
    readonly reasoningLevels: Map<string, ModelCatalogReasoningInfo>;
    readonly displayNames: Map<string, string>;
    readonly models: readonly ModelCatalogEntry[];
}

function isSameCatalogSignature(left: ModelCatalogSignature, right: ModelCatalogSignature): boolean {
    return left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs && left.size === right.size;
}

const MODEL_CATALOG_CACHE = new Map<string, CachedModelCatalog>();

/**
The repository root the catalogue authority reads, resolved when it is asked
for rather than when this module is loaded. A process that names
`AUTODEV_REPO_ROOT` after the module was imported -- the Router does exactly
that once it learns the tree it runs in -- still reads the root it named.
*/
function defaultRepositoryRoot(): string {
    return resolveRuntimeSourceRoot(import.meta.dirname, process.env.AUTODEV_REPO_ROOT);
}

/**
The reasoning level a catalog entry defaults to, or `null` when it declares
none. A catalog is untrusted JSON, so every field is read as `unknown`.
*/
function catalogDefaultReasoningLevel(entry: object): string | null {
    const raw = (entry as { default_reasoning_level?: unknown }).default_reasoning_level;
    return typeof raw === "string" ? raw : null;
}

/**
The reasoning levels a catalog entry supports, in the order it lists them.
*/
function catalogSupportedReasoningLevels(entry: object): readonly string[] | null {
    const raw = (entry as { supported_reasoning_levels?: unknown }).supported_reasoning_levels;
    if (!Array.isArray(raw)) return null;
    const levels: string[] = [];
    for (const item of raw) {
        const effort = item && typeof item === "object" ? (item as { effort?: unknown }).effort : undefined;
        if (typeof effort !== "string" || effort.length === 0 || effort.trim() !== effort) return null;
        levels.push(effort);
    }
    return levels;
}

/**
The display name a catalog entry declares, or `null` when it declares none.
*/
function catalogDisplayName(entry: object): string | null {
    const raw = (entry as { display_name?: unknown }).display_name;
    return typeof raw === "string" ? raw : null;
}

function loadModelCatalogData(catalogPath: string): CachedModelCatalog {
    const stat = statSync(catalogPath, { bigint: true });
    const signature: ModelCatalogSignature = { mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: stat.size };
    const cached = MODEL_CATALOG_CACHE.get(catalogPath);
    if (cached && isSameCatalogSignature(cached.signature, signature)) return cached;
    const levels = new Map<string, ModelCatalogReasoningInfo>();
    const names = new Map<string, string>();
    const models: ModelCatalogEntry[] = [];
    try {
        const parsed = JSON.parse(readFileSync(catalogPath, "utf8")) as { models?: unknown };
        const entries: unknown[] = Array.isArray(parsed.models) ? parsed.models : [];
        for (const entry of entries) {
            if (!entry || typeof entry !== "object") continue;
            const slug = (entry as { slug?: unknown }).slug;
            if (typeof slug !== "string") continue;
            const supportedLevels = catalogSupportedReasoningLevels(entry);
            const defaultLevel = catalogDefaultReasoningLevel(entry);
            const displayName = catalogDisplayName(entry);
            if (supportedLevels !== null) levels.set(slug, { defaultLevel, supportedLevels });
            if (displayName !== null) names.set(slug, displayName);
            models.push({ slug, raw: entry as Readonly<Record<string, unknown>>, displayName, defaultLevel, supportedLevels });
        }
    } catch {
        // An unreadable catalog leaves reasoning levels and display names unobserved.
    }
    const result: CachedModelCatalog = { signature, reasoningLevels: levels, displayNames: names, models };
    MODEL_CATALOG_CACHE.set(catalogPath, result);
    return result;
}

/**
The reasoning levels one catalog declares, or an empty map when the catalog
is absent or unreadable. An absent catalog leaves the levels unobserved,
which is not the same statement as "this model supports no effort".
*/
function catalogReasoningLevels(catalogPath: string): Map<string, ModelCatalogReasoningInfo> {
    if (!existsSync(catalogPath)) return new Map();
    try {
        return loadModelCatalogData(catalogPath).reasoningLevels;
    } catch {
        return new Map();
    }
}

/**
The catalog that owns a provider's models:
`config/catalogs/<provider>-model-catalog.json`.
*/
function providerCatalogPath(provider: string, repositoryRoot: string = defaultRepositoryRoot()): string {
    return path.join(repositoryRoot, "config", "catalogs", `${provider}-model-catalog.json`);
}

/**
The reasoning levels a provider's models declare, read from the provider's
own catalog.

A model the catalog does not declare is absent from the map. That is the
difference this distinction buys: an absent model has *unobserved* levels, so
the Runtime cannot say it supports no effort, only that no catalog states
which efforts it supports.
*/
export function providerReasoningLevels(
    provider: string,
    repositoryRoot: string = defaultRepositoryRoot()
): ReadonlyMap<string, ModelCatalogReasoningInfo> {
    return catalogReasoningLevels(providerCatalogPath(provider, repositoryRoot));
}

/**
A model's catalog entry. The Claude subscription catalog names a family by
the alias Claude serves it under (`sonnet`), so a versioned id the operator
assigned (`claude-sonnet-5-5`) is looked up under its alias when the catalog
does not name it exactly.
*/
export function catalogReasoning(
    catalog: ReadonlyMap<string, ModelCatalogReasoningInfo>,
    provider: string,
    model: string
): ModelCatalogReasoningInfo | undefined {
    const exact = catalog.get(model);
    if (exact !== undefined || provider !== "claude") return exact;
    const alias = claudeModelAlias(model);
    return alias === null ? undefined : catalog.get(alias);
}

const MODEL_EFFORT_SUFFIX = /-(low|medium|high)$/;

export function modelEffort(model: unknown): string | null {
    return typeof model === "string" ? (MODEL_EFFORT_SUFFIX.exec(model)?.[1] ?? null) : null;
}

/**
The provider's model display names from the same catalog observation.
*/
export function providerCatalogDisplayNames(provider: string, repositoryRoot: string = defaultRepositoryRoot()): ReadonlyMap<string, string> {
    const catalogPath = providerCatalogPath(provider, repositoryRoot);
    if (!existsSync(catalogPath)) return new Map();
    try {
        return loadModelCatalogData(catalogPath).displayNames;
    } catch {
        return new Map();
    }
}

/**
The model entries a provider's catalog declares, from the shared cached
read.

An absent or unreadable catalog yields no entries at all, which is a
different statement from a catalog that declares a model without its
effort levels: the first says nothing about the provider's models, the
second says what it says about one model.
*/
export function providerCatalogModels(provider: string, repositoryRoot: string = defaultRepositoryRoot()): readonly ModelCatalogEntry[] {
    const catalogPath = providerCatalogPath(provider, repositoryRoot);
    if (!existsSync(catalogPath)) return [];
    try {
        return loadModelCatalogData(catalogPath).models;
    } catch {
        return [];
    }
}

/**
Unknown catalog entries are not proof of incompatibility. A known entry
with an empty supported-level list means the model has no effort control.
*/
export function isCatalogReasoningEffortSupported(model: ModelCatalogReasoningInfo | undefined, effort: string): boolean {
    return model === undefined || model.supportedLevels.includes(effort);
}

/** The known configuration refusal for an allocation, without guessing the
capabilities of a model that is not in the authoritative catalog. */
export function catalogEffortBlocker(provider: string, model: string, effort: string | null | undefined, repositoryRoot?: string): string | null {
    if (effort == null) return null;
    const info = catalogReasoning(providerReasoningLevels(provider, repositoryRoot), provider, model);
    if (info === undefined || isCatalogReasoningEffortSupported(info, effort)) return null;
    const levels = info.supportedLevels;
    return `the model '${model}' does not support configured reasoning effort '${effort}'${levels.length === 0 ? " (no reasoning-effort control)" : ` (supported: ${levels.join(", ")})`}`;
}
