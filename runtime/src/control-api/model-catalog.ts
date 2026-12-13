import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
    buildReconciliationView,
    CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_OPERATIONS_PATH,
    type ControlApiModelsResponse,
    type ControlApiProviderModelsResponse,
    isSelectableProviderModelDiscovery,
    PROVIDER_ROLES
} from "@simulatorlife/autodev-core";
import { auditEnvelopesToHistory, boundReconciliationError } from "@simulatorlife/autodev-data";
import { providerModelKey } from "@simulatorlife/autodev-runtime/router/routing";
import { ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";
import { claudeModelAlias } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { createSourceSlot } from "../shared/source-slot.ts";
import { getOperationHistory, latestAuditEvidence } from "./operation-audit.ts";

interface ModelCatalogReasoningInfo {
    readonly defaultLevel: string | null;
    readonly supportedLevels: readonly string[];
}

interface CachedModelCatalog {
    readonly mtimeMs: number;
    readonly reasoningLevels: Map<string, ModelCatalogReasoningInfo>;
    readonly displayNames: Map<string, string>;
}

const MODEL_CATALOG_CACHE = new Map<string, CachedModelCatalog>();
const MODEL_CATALOG_COLLATOR = new Intl.Collator();
export const MODEL_ENABLEMENT_AUDIT_ACTION = "patch_model";
export const MODEL_ENABLEMENT_AUDIT_RESOURCE = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME}`;
const DEFAULT_REPO_ROOT = resolveRuntimeSourceRoot(import.meta.dirname, process.env.AUTODEV_REPO_ROOT);

const providerModelDiscoverySource = createSourceSlot<() => ControlApiProviderModelsResponse>();

/**
Register the Runtime-owned provider model discovery snapshot. The model
catalog read consumes this snapshot without starting or refreshing discovery.
*/
export function setControlApiProviderModelDiscoverySource(source: (() => ControlApiProviderModelsResponse) | null): void {
    providerModelDiscoverySource.current = source;
}

/**
Read the current discovery snapshot without causing provider network activity.
*/
export function getControlApiProviderModelDiscoverySnapshot(): ControlApiProviderModelsResponse | null {
    return providerModelDiscoverySource.current?.() ?? null;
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
function catalogSupportedReasoningLevels(entry: object): readonly string[] {
    const raw = (entry as { supported_reasoning_levels?: unknown }).supported_reasoning_levels;
    if (!Array.isArray(raw)) return [];
    const levels: string[] = [];
    for (const item of raw) {
        if (item && typeof item === "object" && typeof (item as { effort?: unknown }).effort === "string") {
            levels.push((item as { effort: string }).effort);
        }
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
    const stat = statSync(catalogPath);
    const cached = MODEL_CATALOG_CACHE.get(catalogPath);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached;
    const levels = new Map<string, ModelCatalogReasoningInfo>();
    const names = new Map<string, string>();
    try {
        const parsed = JSON.parse(readFileSync(catalogPath, "utf8")) as { models?: unknown };
        if (Array.isArray(parsed.models)) {
            for (const entry of parsed.models as unknown[]) {
                if (!entry || typeof entry !== "object") continue;
                const slug = (entry as { slug?: unknown }).slug;
                if (typeof slug !== "string") continue;
                levels.set(slug, {
                    defaultLevel: catalogDefaultReasoningLevel(entry),
                    supportedLevels: catalogSupportedReasoningLevels(entry)
                });
                const displayName = catalogDisplayName(entry);
                if (displayName !== null) names.set(slug, displayName);
            }
        }
    } catch {
        // An unreadable catalog leaves reasoning levels and display names unobserved.
    }
    const result: CachedModelCatalog = { mtimeMs: stat.mtimeMs, reasoningLevels: levels, displayNames: names };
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
export function providerCatalogPath(provider: string, repositoryRoot: string = DEFAULT_REPO_ROOT): string {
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
export function providerReasoningLevels(provider: string): Map<string, ModelCatalogReasoningInfo> {
    return catalogReasoningLevels(providerCatalogPath(provider));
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
Display names from every provider's catalog; absent names stay null.
*/
function modelCatalogDisplayNames(repositoryRoot: string): Map<string, string> {
    const names = new Map<string, string>();
    for (const provider of ROUTING_POLICY.providerIds()) {
        const catalogPath = providerCatalogPath(provider, repositoryRoot);
        if (!existsSync(catalogPath)) continue;
        try {
            for (const [slug, name] of loadModelCatalogData(catalogPath).displayNames) names.set(providerModelKey(provider, slug), name);
        } catch {
            // An unreadable catalog leaves its display names unobserved.
        }
    }
    return names;
}

export function modelResource(provider: string, model: string): string {
    return `${MODEL_ENABLEMENT_AUDIT_RESOURCE}/${providerModelKey(provider, model)}`;
}

export function modelAuditEnvelopes(resource: string): readonly Record<string, unknown>[] {
    return getOperationHistory(resource).filter((entry) => entry.resource === resource && entry.action === MODEL_ENABLEMENT_AUDIT_ACTION);
}

function modelConvergence(resource: string, isEnabled: boolean): ControlApiModelsResponse["models"][number]["enablement"]["convergence"] {
    const envelopes = modelAuditEnvelopes(resource);
    const latest = latestAuditEvidence(envelopes);
    const desiredGeneration = `enabled=${isEnabled}`;
    const observedGeneration = desiredGeneration;
    return buildReconciliationView({
        evidence: {
            desiredGeneration,
            observedGeneration,
            lastApplyAt: latest?.timestamp ?? null,
            lastObservationAt: latest?.timestamp ?? null,
            lastError: boundReconciliationError(latest?.reason ?? null)
        },
        history: auditEnvelopesToHistory(envelopes),
        hasObservation: latest !== null
    }).status;
}

/**
Read the operator model catalog from the current routing policy and the
Runtime-owned provider discovery snapshot. It only reads existing state and
does not initiate provider discovery or network requests.
*/
export function readControlApiModelCatalog(repositoryRoot: string = DEFAULT_REPO_ROOT): ControlApiModelsResponse {
    const displayNames = modelCatalogDisplayNames(repositoryRoot);
    const byModel = new Map<string, { readonly id: string; readonly provider: string; readonly tiers: string[] }>();
    // Keep operator-assigned models visible while discovery is stale or unavailable.
    for (const provider of ROUTING_POLICY.providerIds()) {
        for (const role of PROVIDER_ROLES) {
            const assigned = ROUTING_POLICY.assignmentFor(provider, role)?.model;
            if (!assigned) continue;
            const key = providerModelKey(provider, assigned);
            const entry = byModel.get(key) ?? { id: assigned, provider, tiers: [] };
            if (!entry.tiers.includes(role)) entry.tiers.push(role);
            byModel.set(key, entry);
        }
    }
    const discovery = getControlApiProviderModelDiscoverySnapshot();
    const discoveryStatus = new Map((discovery?.providers ?? []).map((entry) => [entry.provider, entry.discovery.status]));
    const currentlyRouteableModels = new Set(
        (discovery?.providers ?? []).flatMap((entry) =>
            isSelectableProviderModelDiscovery(entry.discovery)
                ? entry.discovery.models
                      .filter((model) => model.routeability.status === "supported")
                      .map((model) => providerModelKey(entry.provider, model.id))
                : []
        )
    );
    for (const discovered of ROUTING_POLICY.discoveredModels()) {
        const status = discoveryStatus.get(discovered.provider);
        if (!status || status === "unavailable" || discovered.routeability.status !== "supported") continue;
        const key = providerModelKey(discovered.provider, discovered.id);
        if (!byModel.has(key)) byModel.set(key, { id: discovered.id, provider: discovered.provider, tiers: [] });
        if (!displayNames.has(key) && discovered.displayName !== null) displayNames.set(key, discovered.displayName);
    }
    const models = Array.from(byModel, ([key, entry]) => {
        const enabled = ROUTING_POLICY.isModelEnabled(entry.provider, entry.id);
        return {
            ...entry,
            displayName: displayNames.get(key) ?? null,
            enablement: {
                enabled,
                mutable: currentlyRouteableModels.has(key) && ROUTING_POLICY.isModelAvailableForProvider(entry.provider, entry.id),
                convergence: modelConvergence(modelResource(entry.provider, entry.id), enabled)
            }
        };
    }).sort((left, right) => MODEL_CATALOG_COLLATOR.compare(left.provider, right.provider) || MODEL_CATALOG_COLLATOR.compare(left.id, right.id));
    return {
        schema: "autodev-control-models-v2",
        source: path.basename(ROUTING_POLICY.configFile),
        models
    };
}
