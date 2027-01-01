import {
    CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME,
    CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME,
    CONTROL_API_PROVIDERS_RESET_OPERATION_NAME,
    controlApiAgentEnablementUpdateOptionsSchema,
    controlApiConcurrencyUpdateOptionsSchema,
    controlApiModelEnablementUpdateOptionsSchema,
    controlApiProviderCheckOptionsSchema,
    controlApiProviderHostUpdateOptionsSchema,
    controlApiProviderLimitsUpdateOptionsSchema,
    controlApiProvidersResetRequestSchema,
    type ProviderRole,
    type ProviderRolePriority,
    providerRolePrioritySchema,
    providerRoleSchema
} from "@simulatorlife/autodev-core";
import { z } from "zod";

/**
The protocol for changing settings only the live Router holds and saves. Every
interface sends its change to that Router, never to the singletons of its own
process.
*/
export const ROUTER_SETTINGS_UPDATE_RPC_METHOD = "router.settings.update" as const;

const routerSettingsUpdateSchema = z.discriminatedUnion("operation", [
    z.strictObject({ operation: z.literal(CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME), options: controlApiProviderLimitsUpdateOptionsSchema }),
    z.strictObject({ operation: z.literal(CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME), options: controlApiProviderHostUpdateOptionsSchema }),
    z.strictObject({ operation: z.literal(CONTROL_API_PROVIDERS_RESET_OPERATION_NAME), options: controlApiProvidersResetRequestSchema }),
    z.strictObject({ operation: z.literal(CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME), options: controlApiProviderCheckOptionsSchema }),
    z.strictObject({
        operation: z.literal(CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME),
        options: controlApiModelEnablementUpdateOptionsSchema
    }),
    z.strictObject({
        operation: z.literal(CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME),
        options: controlApiAgentEnablementUpdateOptionsSchema
    }),
    z.strictObject({ operation: z.literal(CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME), options: controlApiConcurrencyUpdateOptionsSchema })
]);

export type RouterSettingsUpdate = z.output<typeof routerSettingsUpdateSchema>;

export const routerSettingsUpdateRpcSchema = z.strictObject({
    coordinatorSession: z.string().trim().min(1),
    operatorActor: z.string().trim().min(1).optional(),
    update: routerSettingsUpdateSchema
});

/**
The one setting an agent may change without an operator.
*/
export function requiresOperator(update: RouterSettingsUpdate): boolean {
    return update.operation !== CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME;
}

/**
A settings change the Router refused or could not save, with the code every
interface reports.
*/
export class RouterSettingsMutationError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = "RouterSettingsMutationError";
        this.code = code;
    }
}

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
