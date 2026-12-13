import {
    buildReconciliationView,
    CONTROL_API_AGENT_ENABLEMENT_SCHEMA_ID,
    type ControlApiAgentEnablementPatchResponse,
    controlApiAgentEnablementPatchResponseSchema,
    type ControlApiAgentEnablementUpdateOptions
} from "@simulatorlife/autodev-core";

import { ROUTING_POLICY } from "../router/routing-state.ts";
import { persistRoutingPolicy, serializeRouterStateMutation } from "../router/state-mutation.ts";
import { getDefaultExecutionContract } from "../shared/execution-contract.ts";
import { AGENT_ENABLEMENT_AUDIT_ACTION, agentAuditResource, agentEnablementRevision, agentEnablementView } from "./agents-catalog.ts";
import { auditMutation, historyForResource } from "./operation-audit.ts";

export class AgentEnablementMutationError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = "AgentEnablementMutationError";
        this.code = code;
    }
}

function auditAgentEnablement(
    actor: string,
    role: string,
    outcome: "ok" | "error",
    changes: Record<string, unknown>,
    reason?: string,
    response?: ControlApiAgentEnablementPatchResponse
): void {
    const desiredGeneration = response?.reconciliation.status.desiredGeneration;
    const observedGeneration = response?.reconciliation.status.observedGeneration;
    auditMutation({
        actor,
        actorVerified: true,
        role: "operator",
        action: AGENT_ENABLEMENT_AUDIT_ACTION,
        resource: agentAuditResource(role),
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

function mutationFailure(code: string, message: string): AgentEnablementMutationError {
    return new AgentEnablementMutationError(code, message);
}

/**
Update Runtime-owned Agent enablement under the shared router mutation queue.
The revision check, mutation, persistence and rollback stay in one serialized
turn so a failed write cannot overwrite another router update.
*/
export async function updateAgentEnablement(
    options: ControlApiAgentEnablementUpdateOptions,
    actor: string
): Promise<ControlApiAgentEnablementPatchResponse> {
    const role = options.role.trim().toLowerCase();
    const resource = agentAuditResource(role);

    return serializeRouterStateMutation(async () => {
        const roles = getDefaultExecutionContract().roles ?? {};
        const isContractRoleKnown = Object.hasOwn(roles, role);
        const alias = ROUTING_POLICY.agentModelAlias(role);
        const enabled = ROUTING_POLICY.isAgentEnabled(role);
        const isKnown = isContractRoleKnown && alias !== null && enabled !== null;
        const isUnavailableAlias = isContractRoleKnown && alias === null;

        if (!isKnown) {
            const code = isUnavailableAlias ? "autodev_control_api_agent_alias_unavailable" : "autodev_control_api_unknown_agent";
            const reason = isUnavailableAlias ? "agent_alias_unavailable" : "unknown_agent";
            const message = isUnavailableAlias
                ? "This Agent has no configured AutoDev routing alias, so Runtime cannot enforce enablement."
                : "Unknown agent role.";
            auditAgentEnablement(actor, role, "error", { enabled: options.enabled }, reason);
            throw mutationFailure(code, message);
        }

        const current = agentEnablementView(role);
        if (current.kind !== "observed" || current.revision !== options.expectedRevision) {
            auditAgentEnablement(actor, role, "error", { enabled: options.enabled }, "revision_conflict");
            throw mutationFailure("autodev_control_api_agent_enablement_conflict", "Agent state changed after it was read; reload and retry.");
        }

        const isPrevious = enabled === true;
        let response: ControlApiAgentEnablementPatchResponse;
        try {
            if (!ROUTING_POLICY.setAgentEnabled(role, options.enabled)) throw new Error("Agent has no configured router alias.");
            const next = ROUTING_POLICY.isAgentEnabled(role);
            const currentAlias = ROUTING_POLICY.agentModelAlias(role);
            const generation = ROUTING_POLICY.agentEnablementGeneration(role);
            if (next === null || currentAlias === null || generation === null) {
                throw new Error("Agent enablement became unavailable after persistence.");
            }

            const revision = agentEnablementRevision(role, currentAlias, next, generation);
            const desiredGeneration = `enabled=${options.enabled ? "true" : "false"}`;
            const observedGeneration = next === options.enabled ? desiredGeneration : null;
            const appliedAt = new Date().toISOString();
            const result = {
                schema: CONTROL_API_AGENT_ENABLEMENT_SCHEMA_ID,
                role,
                enabled: options.enabled,
                previous: isPrevious,
                revision,
                actor,
                reconciliation: buildReconciliationView({
                    evidence: {
                        desiredGeneration,
                        observedGeneration,
                        lastApplyAt: appliedAt,
                        lastObservationAt: observedGeneration === null ? null : appliedAt,
                        lastError: null
                    },
                    history: historyForResource(resource),
                    hasObservation: observedGeneration !== null
                })
            };
            response = controlApiAgentEnablementPatchResponseSchema.parse(result);
            await persistRoutingPolicy();
        } catch {
            try {
                ROUTING_POLICY.setAgentEnabled(role, isPrevious);
            } catch {
                // Preserve the original failure; the audit record below captures it.
            }
            auditAgentEnablement(actor, role, "error", { enabled: options.enabled, previous: isPrevious }, "persistence_failed");
            throw mutationFailure("autodev_control_api_persistence_failed", "Agent change could not be persisted.");
        }

        auditAgentEnablement(actor, role, "ok", { enabled: options.enabled, previous: isPrevious }, undefined, response);
        return response;
    });
}
