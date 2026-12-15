import {
    CONTROL_API_CONCURRENCY_SCHEMA_ID,
    CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME,
    CONTROL_API_OPERATIONS_PATH,
    type ControlApiConcurrencyUpdateOptions,
    type ControlApiConcurrencyUpdateResponse,
    controlApiConcurrencyUpdateResponseSchema
} from "@simulatorlife/autodev-core";
import { getDefaultConcurrencyManager } from "@simulatorlife/autodev-runtime/router/concurrency";

import { persistRoutingPolicy, serializeRouterStateMutation } from "../router/persistence/index.ts";
import { auditOperatorMutation, buildAppliedMutationReconciliation } from "./operation-audit.ts";

export const CONCURRENCY_UPDATE_AUDIT_ACTION = "patch_runtime_concurrency";
export const CONCURRENCY_UPDATE_AUDIT_RESOURCE = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME}`;

export type ConcurrencyMutationErrorCode = "autodev_control_api_conflict" | "autodev_control_api_persistence_failed";

export class ConcurrencyMutationError extends Error {
    readonly code: ConcurrencyMutationErrorCode;

    constructor(code: ConcurrencyMutationErrorCode, message: string) {
        super(message);
        this.name = "ConcurrencyMutationError";
        this.code = code;
    }
}

function concurrencyLimitGeneration(limit: number | null): string {
    return limit === null ? "limit:unlimited" : `limit:${String(limit)}`;
}

function concurrencyDesiredGeneration(nextLimit: number | null | undefined, configuredLimit: number | null | undefined): string | null {
    if (nextLimit === undefined) {
        if (configuredLimit === undefined) return null;
        return concurrencyLimitGeneration(configuredLimit);
    }
    return concurrencyLimitGeneration(nextLimit);
}

/**
Apply one revision-fenced concurrency update and report what the Router now
enforces. The operation validates inputs and operator access; this service
owns the serialized mutation, persistence rollback, reconciliation and audit.
*/
export function updateRuntimeConcurrency(options: ControlApiConcurrencyUpdateOptions, actor: string): Promise<ControlApiConcurrencyUpdateResponse> {
    const manager = getDefaultConcurrencyManager();
    const nextLimit = options.resetToConfigFile === true ? undefined : (options.maxConcurrentThreadsPerSession ?? null);
    const expectedRevision = options.revision;

    return serializeRouterStateMutation(async () => {
        const previousStatus = manager.concurrencyStatus();
        const previousLimit = previousStatus.effectivePerSessionLimit;
        const isHadStoredLimit = previousStatus.configSource === "stored_override";
        const isRemote = manager.hasSharedMutator;
        const mutationResult =
            nextLimit === undefined
                ? await manager.clearStoredLimitShared(expectedRevision)
                : await manager.setMaxConcurrentThreadsPerSessionShared(nextLimit, expectedRevision);

        if (!mutationResult.ok) {
            if ("conflict" in mutationResult && mutationResult.conflict) {
                auditOperatorMutation({
                    actor,
                    action: CONCURRENCY_UPDATE_AUDIT_ACTION,
                    resource: CONCURRENCY_UPDATE_AUDIT_RESOURCE,
                    outcome: "error",
                    changes: { expectedRevision, currentRevision: mutationResult.currentRevision },
                    reason: "conflict"
                });
                throw new ConcurrencyMutationError(
                    "autodev_control_api_conflict",
                    "Concurrency limit configuration was changed by another operator. Reload to see current state."
                );
            }
            auditOperatorMutation({
                actor,
                action: CONCURRENCY_UPDATE_AUDIT_ACTION,
                resource: CONCURRENCY_UPDATE_AUDIT_RESOURCE,
                outcome: "error",
                changes: { nextLimit, previousLimit },
                reason: "persistence_failed"
            });
            throw new ConcurrencyMutationError("autodev_control_api_persistence_failed", "Concurrency limit change could not be persisted.");
        }

        if (!isRemote) {
            try {
                await persistRoutingPolicy();
            } catch {
                // Restore whether an override existed, not just the effective
                // limit: the effective value may have come from the config file.
                if (isHadStoredLimit) {
                    manager.setMaxConcurrentThreadsPerSession(previousLimit);
                } else {
                    manager.clearStoredLimit();
                }
                auditOperatorMutation({
                    actor,
                    action: CONCURRENCY_UPDATE_AUDIT_ACTION,
                    resource: CONCURRENCY_UPDATE_AUDIT_RESOURCE,
                    outcome: "error",
                    changes: { nextLimit, previousLimit },
                    reason: "persistence_failed"
                });
                throw new ConcurrencyMutationError("autodev_control_api_persistence_failed", "Concurrency limit change could not be persisted.");
            }
        }

        const updatedStatus = manager.concurrencyStatus(Date.now());
        // The router's concurrency manager enforces the limit in this process.
        // A reset asks for the config file's limit, not for an unknown change.
        const configuredLimit = updatedStatus.maxConcurrentThreadsPerSession;
        const desiredGeneration = concurrencyDesiredGeneration(nextLimit, configuredLimit);
        const observedGeneration = concurrencyLimitGeneration(updatedStatus.effectivePerSessionLimit);
        const reconciliation = buildAppliedMutationReconciliation(CONCURRENCY_UPDATE_AUDIT_RESOURCE, desiredGeneration, observedGeneration);
        const response = controlApiConcurrencyUpdateResponseSchema.parse({
            schema: CONTROL_API_CONCURRENCY_SCHEMA_ID,
            concurrency: updatedStatus,
            reconciliation: reconciliation.view
        });

        auditOperatorMutation({
            actor,
            action: CONCURRENCY_UPDATE_AUDIT_ACTION,
            resource: CONCURRENCY_UPDATE_AUDIT_RESOURCE,
            outcome: "ok",
            changes: {
                limit: nextLimit,
                previous: previousLimit,
                revision: updatedStatus.revision
            },
            reconciliation: reconciliation.audit
        });
        return response;
    });
}
