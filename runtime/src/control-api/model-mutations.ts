import {
    CONTROL_API_MODEL_PATCH_SCHEMA_ID,
    type ControlApiModelEnablementUpdateOptions,
    type ControlApiModelPatchResponse,
    controlApiModelPatchResponseSchema,
    isSelectableProviderModelDiscovery
} from "@simulatorlife/autodev-core";
import { auditEnvelopesToHistory } from "@simulatorlife/autodev-data";

import { persistRoutingPolicy, serializeRouterStateMutation } from "../router/persistence/index.ts";
import { ROUTING_POLICY } from "../router/routing-state.ts";
import { getControlApiProviderModelDiscoverySnapshot, MODEL_ENABLEMENT_AUDIT_ACTION, modelAuditEnvelopes, modelResource } from "./model-catalog.ts";
import { auditOperatorMutation, buildAppliedMutationReconciliation } from "./operation-audit.ts";

export class ModelEnablementMutationError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = "ModelEnablementMutationError";
        this.code = code;
    }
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
                auditOperatorMutation({
                    actor,
                    action: MODEL_ENABLEMENT_AUDIT_ACTION,
                    resource,
                    outcome: "error",
                    changes: { enabled },
                    reason: "model_not_currently_routeable"
                });
                throw new ModelEnablementMutationError(
                    "autodev_control_api_model_not_currently_routeable",
                    "Model enablement requires a routeable model with a current provider listing or documented declaration."
                );
            }
            auditOperatorMutation({
                actor,
                action: MODEL_ENABLEMENT_AUDIT_ACTION,
                resource,
                outcome: "error",
                changes: { enabled },
                reason: "unknown_model"
            });
            throw new ModelEnablementMutationError("autodev_control_api_unknown_model", "Unknown model for this provider.");
        }

        const previous = ROUTING_POLICY.isModelEnabled(provider, model);
        let undo: (() => void) | undefined;
        let response: ControlApiModelPatchResponse;
        let auditReconciliation: ReturnType<typeof buildAppliedMutationReconciliation>["audit"];
        try {
            const rollback = ROUTING_POLICY.setModelEnabled(provider, model, enabled);
            if (!rollback) throw new Error("Provider model is unavailable.");
            undo = rollback;

            const observed = ROUTING_POLICY.isModelEnabled(provider, model);
            const desiredGeneration = `enabled=${enabled}`;
            const observedGeneration = observed === enabled ? desiredGeneration : null;
            const modelAuditHistory = auditEnvelopesToHistory(modelAuditEnvelopes(resource));
            const reconciliation = buildAppliedMutationReconciliation(resource, desiredGeneration, observedGeneration, modelAuditHistory);
            auditReconciliation = reconciliation.audit;
            response = controlApiModelPatchResponseSchema.parse({
                schema: CONTROL_API_MODEL_PATCH_SCHEMA_ID,
                provider,
                model,
                enabled,
                previous,
                actor,
                reconciliation: reconciliation.view
            });
            await persistRoutingPolicy();
        } catch {
            try {
                if (undo) undo();
                else ROUTING_POLICY.setModelEnabled(provider, model, previous);
            } catch {
                // Preserve the persistence failure while recording the failed mutation.
            }
            auditOperatorMutation({
                actor,
                action: MODEL_ENABLEMENT_AUDIT_ACTION,
                resource,
                outcome: "error",
                changes: { enabled, previous },
                reason: "persistence_failed"
            });
            throw new ModelEnablementMutationError("autodev_control_api_persistence_failed", "Model change could not be persisted.");
        }

        auditOperatorMutation({
            actor,
            action: MODEL_ENABLEMENT_AUDIT_ACTION,
            resource,
            outcome: "ok",
            changes: { enabled, previous },
            reconciliation: auditReconciliation
        });
        return response;
    });
}
