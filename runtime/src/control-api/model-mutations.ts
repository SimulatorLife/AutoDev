import {
    buildReconciliationView,
    CONTROL_API_MODEL_PATCH_SCHEMA_ID,
    type ControlApiModelEnablementUpdateOptions,
    type ControlApiModelPatchResponse,
    controlApiModelPatchResponseSchema,
    isSelectableProviderModelDiscovery
} from "@simulatorlife/autodev-core";
import { auditEnvelopesToHistory, boundReconciliationError } from "@simulatorlife/autodev-data";

import { ROUTING_POLICY } from "../router/routing-state.ts";
import { persistRoutingPolicy, serializeRouterStateMutation } from "../router/state-mutation.ts";
import { getControlApiProviderModelDiscoverySnapshot, MODEL_ENABLEMENT_AUDIT_ACTION, modelAuditEnvelopes, modelResource } from "./model-catalog.ts";
import { auditMutation } from "./operation-audit.ts";

export class ModelEnablementMutationError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = "ModelEnablementMutationError";
        this.code = code;
    }
}

function auditModelEnablement(
    actor: string,
    resource: string,
    outcome: "ok" | "error",
    changes: Record<string, unknown>,
    reason?: string,
    response?: ControlApiModelPatchResponse
): void {
    const desiredGeneration = response?.reconciliation.status.desiredGeneration;
    const observedGeneration = response?.reconciliation.status.observedGeneration;
    auditMutation({
        actor,
        actorVerified: true,
        role: "operator",
        action: MODEL_ENABLEMENT_AUDIT_ACTION,
        resource,
        outcome,
        changes,
        ...(reason !== undefined && { reason }),
        ...(typeof desiredGeneration === "string" && {
            desiredGeneration,
            observedGeneration: typeof observedGeneration === "string" ? observedGeneration : null,
            restartRequired: false
        })
    });
}

function discoveryFor(provider: string) {
    return getControlApiProviderModelDiscoverySnapshot()?.providers.find((entry) => entry.provider === provider)?.discovery ?? null;
}

/**
Change one provider model's enablement under the shared Router mutation queue.
Current discovery, mutation, persistence and rollback share one serialized turn.
*/
export function updateModelEnablement(options: ControlApiModelEnablementUpdateOptions, actor: string): Promise<ControlApiModelPatchResponse> {
    const { provider, model, enabled } = options;
    const resource = modelResource(provider, model);

    return serializeRouterStateMutation(async () => {
        const discovery = discoveryFor(provider);
        const reported = discovery && discovery.status !== "unavailable" ? discovery.models.find((candidate) => candidate.id === model) : undefined;
        const isAvailable = ROUTING_POLICY.isModelAvailableForProvider(provider, model);
        if (!isAvailable || !isSelectableProviderModelDiscovery(discovery) || reported?.routeability.status !== "supported") {
            const isRouteableId = ROUTING_POLICY.modelRouteability(provider, model).status === "supported";
            if (isAvailable || reported || (isRouteableId && discovery !== null && !isSelectableProviderModelDiscovery(discovery))) {
                auditModelEnablement(actor, resource, "error", { enabled }, "model_not_currently_routeable");
                throw new ModelEnablementMutationError(
                    "autodev_control_api_model_not_currently_routeable",
                    "Model enablement requires a routeable model with a current provider listing or documented declaration."
                );
            }
            auditModelEnablement(actor, resource, "error", { enabled }, "unknown_model");
            throw new ModelEnablementMutationError("autodev_control_api_unknown_model", "Unknown model for this provider.");
        }

        const previous = ROUTING_POLICY.isModelEnabled(provider, model);
        let undo: (() => void) | undefined;
        let response: ControlApiModelPatchResponse;
        try {
            const rollback = ROUTING_POLICY.setModelEnabled(provider, model, enabled);
            if (!rollback) throw new Error("Provider model is unavailable.");
            undo = rollback;

            const observed = ROUTING_POLICY.isModelEnabled(provider, model);
            const desiredGeneration = `enabled=${enabled}`;
            const observedGeneration = observed === enabled ? desiredGeneration : null;
            const appliedAt = new Date().toISOString();
            const modelAuditHistory = auditEnvelopesToHistory(modelAuditEnvelopes(resource));
            response = controlApiModelPatchResponseSchema.parse({
                schema: CONTROL_API_MODEL_PATCH_SCHEMA_ID,
                provider,
                model,
                enabled,
                previous,
                actor,
                reconciliation: buildReconciliationView({
                    evidence: {
                        desiredGeneration,
                        observedGeneration,
                        lastApplyAt: appliedAt,
                        lastObservationAt: observedGeneration === null ? null : appliedAt,
                        lastError: boundReconciliationError(null)
                    },
                    history: modelAuditHistory,
                    hasObservation: observed === enabled
                })
            });
            await persistRoutingPolicy();
        } catch {
            try {
                if (undo) undo();
                else ROUTING_POLICY.setModelEnabled(provider, model, previous);
            } catch {
                // Preserve the persistence failure while recording the failed mutation.
            }
            auditModelEnablement(actor, resource, "error", { enabled, previous }, "persistence_failed");
            throw new ModelEnablementMutationError("autodev_control_api_persistence_failed", "Model change could not be persisted.");
        }

        auditModelEnablement(actor, resource, "ok", { enabled, previous }, undefined, response);
        return response;
    });
}
