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
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { providerCatalogDisplayNames } from "../shared/model-catalog.ts";
import { createSourceSlot } from "../shared/source-slot.ts";
import { getOperationHistory, latestAuditEvidence } from "./operation-audit.ts";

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
Display names from every provider's catalog; absent names stay null.
*/
function modelCatalogDisplayNames(repositoryRoot: string): Map<string, string> {
    const names = new Map<string, string>();
    for (const provider of ROUTING_POLICY.providerIds()) {
        for (const [slug, name] of providerCatalogDisplayNames(provider, repositoryRoot)) names.set(providerModelKey(provider, slug), name);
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
