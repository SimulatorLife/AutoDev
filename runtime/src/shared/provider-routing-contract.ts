import { controlApiProviderLimitsUpdateOptionsSchema, type ProviderRole, type ProviderRolePriority, providerRolePrioritySchema, providerRoleSchema } from "@simulatorlife/autodev-core";
import { z } from "zod";

const providerRoutingUpdateShape = {
    provider: z.string().trim().min(1),
    enabled: z.boolean().optional(),
    scope: providerRoleSchema.optional(),
    agentRole: z.string().trim().min(1).optional(),
    priority: providerRolePrioritySchema.optional(),
    model: z.string().trim().min(1).nullable().optional(),
    reasoningEffort: z.string().trim().min(1).nullable().optional()
};

interface ProviderRoutingSchemaValue {
    readonly enabled?: boolean | undefined;
    readonly scope?: ProviderRole | undefined;
    readonly agentRole?: string | undefined;
    readonly priority?: ProviderRolePriority | undefined;
    readonly model?: string | null | undefined;
    readonly reasoningEffort?: string | null | undefined;
}

function validateProviderRoutingUpdate(update: ProviderRoutingSchemaValue, context: z.RefinementCtx): void {
    const hasScopedSetting =
        update.priority !== undefined || update.reasoningEffort !== undefined || (update.model !== undefined && update.agentRole === undefined);
    if (hasScopedSetting && update.scope === undefined) {
        context.addIssue({
            code: "custom",
            path: ["scope"],
            message: "Priority, scope model and reasoning effort updates require a scope."
        });
    }
    if (update.agentRole !== undefined && (update.model === undefined || update.priority !== undefined || update.reasoningEffort !== undefined)) {
        context.addIssue({
            code: "custom",
            path: ["agentRole"],
            message: "A named agent role can only be used when setting its model."
        });
    }
    if (update.scope === "orchestrator" && update.agentRole !== undefined) {
        context.addIssue({
            code: "custom",
            path: ["agentRole"],
            message: "A named agent model can only use the subagent scope."
        });
    }
    if (update.enabled === undefined && update.priority === undefined && update.model === undefined && update.reasoningEffort === undefined) {
        context.addIssue({
            code: "custom",
            message: "Provide at least one setting to update."
        });
    }
}

export const providerRoutingUpdateSchema = z.object(providerRoutingUpdateShape).strict().superRefine(validateProviderRoutingUpdate);

export const providerRoutingUpdateRpcSchema = z
    .object({
        coordinatorSession: z.string().trim().min(1),
        operatorActor: z.string().trim().min(1).optional(),
        ...providerRoutingUpdateShape
    })
    .strict()
    .superRefine(validateProviderRoutingUpdate);

export const PROVIDER_LIMITS_UPDATE_RPC_METHOD = "provider.limits.update";

export const providerLimitsUpdateRpcSchema = z.strictObject({
    coordinatorSession: z.string().trim().min(1),
    operatorActor: z.string().trim().min(1).optional(),
    limits: controlApiProviderLimitsUpdateOptionsSchema
});

export class ProviderRoutingMutationError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.code = code;
    }
}

export interface ProviderRoutingUpdateRequest {
    readonly provider: string;
    readonly update: ProviderRoutingUpdateSettings;
    readonly inventoryRole: string;
    readonly operatorActor: string | null;
}

export type ProviderRoutingMutationKind = "provider-role" | "provider-agent-model" | "provider-enabled";

/**
Classify a validated provider routing update into its concrete mutation kind.

Named agent-model updates remain valid when the caller explicitly passes
`scope: "subagent"`, so `agentRole` must be checked with `scope` restricted to
`undefined` or `"subagent"`.
*/
export function classifyProviderRoutingUpdate(update: ProviderRoutingUpdateSettings): ProviderRoutingMutationKind | null {
    const { enabled, scope, agentRole, priority, model, reasoningEffort } = update;
    if (
        enabled !== undefined &&
        scope === undefined &&
        agentRole === undefined &&
        priority === undefined &&
        model === undefined &&
        reasoningEffort === undefined
    ) {
        return "provider-enabled";
    }
    if (
        agentRole !== undefined &&
        enabled === undefined &&
        priority === undefined &&
        model !== undefined &&
        reasoningEffort === undefined &&
        (scope === undefined || scope === "subagent")
    ) {
        return "provider-agent-model";
    }
    if (scope !== undefined && agentRole === undefined && enabled === undefined && priority !== undefined) {
        return "provider-role";
    }
    return null;
}

export interface ProviderRoutingUpdateSettings {
    readonly enabled?: boolean;
    readonly scope?: ProviderRole;
    readonly agentRole?: string;
    readonly priority?: ProviderRolePriority;
    readonly model?: string | null;
    readonly reasoningEffort?: string | null;
}
