import { z } from "zod";

import { controlApiRevisionSchema, convergenceStatusSchema, reconciliationViewSchema } from "./shared.ts";

export const CONTROL_API_AGENTS_SCHEMA_ID = "autodev-control-agents-v2" as const;
export const CONTROL_API_AGENTS_OPERATION_NAME = "get-agents" as const;
export const CONTROL_API_AGENT_DETAIL_OPERATION_NAME = "get-agent-detail" as const;
export const CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME = "update-agent-enablement" as const;
export const CONTROL_API_AGENT_DETAIL_SCHEMA_ID = "autodev-control-agent-detail-v3" as const;
export const CONTROL_API_AGENT_ENABLEMENT_SCHEMA_ID = "autodev-control-agent-enablement-v1" as const;

export const agentKindSchema = z.enum(["orchestrator", "leaf"]);

export const agentKnownStatusSchema = z.enum(["configured", "valid", "invalid", "ready", "unavailable"]);

/**
Agent runtime states remain open as a string at the boundary so newly introduced
states render transparently instead of dropping the whole Agents surface.
*/
export const agentStatusSchema = z.union([agentKnownStatusSchema, z.string() as z.ZodType<string & {}>]);

export const agentEnablementStateSchema = z.discriminatedUnion("kind", [
    z
        .object({
            kind: z.literal("observed"),
            enabled: z.boolean(),
            mutable: z.literal(true),
            revision: controlApiRevisionSchema
        })
        .readonly(),
    z
        .object({
            kind: z.literal("unavailable"),
            enabled: z.null(),
            mutable: z.literal(false),
            reason: z.string().refine((reason) => reason.trim().length > 0)
        })
        .readonly()
]);

const controlApiAgentRecordShape = {
    id: z.string(),
    role: z.string(),
    kind: agentKindSchema,
    readOnly: z.boolean(),
    configured: z.boolean(),
    valid: z.boolean().nullable(),
    status: agentStatusSchema,
    convergence: convergenceStatusSchema,
    enablement: agentEnablementStateSchema,
    primaryModel: z.string(),
    allowedProviders: z.array(z.string()).readonly(),
    mcps: z.array(z.string()).readonly(),
    skills: z.array(z.string()).readonly()
} as const;

export const controlApiAgentRecordSchema = z.object(controlApiAgentRecordShape).readonly();

const controlApiAgentsListItemSchema = z
    .object({
        ...controlApiAgentRecordShape,
        hasPrompt: z.boolean()
    })
    .readonly();

export const controlApiAgentsResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_AGENTS_SCHEMA_ID),
        source: z.string(),
        readOnly: z.literal(false),
        executionContractObserved: z.boolean(),
        totalAgents: z.number().nullable(),
        agents: z.array(controlApiAgentsListItemSchema).readonly()
    })
    .readonly();

export const controlApiAgentDetailResponseSchema = z
    .object({
        ...controlApiAgentRecordShape,
        schema: z.literal(CONTROL_API_AGENT_DETAIL_SCHEMA_ID),
        promptPath: z.string().nullable(),
        systemPrompt: z.string().nullable(),
        reconciliation: reconciliationViewSchema
    })
    .readonly();

export const controlApiAgentDetailOptionsSchema = z
    .object({
        role: z
            .string()
            .regex(/^[A-Za-z0-9._-]{1,128}$/u)
            .describe("Configured AutoDev agent role.")
            .transform((role) => role.toLowerCase())
    })
    .strict();

/**
The body an agent enablement write carries.

An agent's enablement is a compare-and-swap on the agent record, so the body
names the revision it was decided on alongside the flag it sets, and nothing
else.
*/
export const controlApiAgentEnablementUpdateRoleSchema = z.string().min(1).max(128);

const controlApiAgentEnablementPatchRequestFields = {
    enabled: z.boolean(),
    expectedRevision: controlApiRevisionSchema
};

export const controlApiAgentEnablementPatchRequestSchema = z.object(controlApiAgentEnablementPatchRequestFields).strict().readonly();

export const controlApiAgentEnablementUpdateOptionsSchema = z
    .object({
        role: controlApiAgentEnablementUpdateRoleSchema,
        ...controlApiAgentEnablementPatchRequestFields
    })
    .strict();

export const controlApiAgentEnablementPatchResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_AGENT_ENABLEMENT_SCHEMA_ID),
        role: z.string(),
        enabled: z.boolean(),
        previous: z.boolean(),
        revision: controlApiRevisionSchema,
        actor: z.string().min(1),
        reconciliation: reconciliationViewSchema
    })
    .readonly();

export type ControlApiAgentRecord = z.infer<typeof controlApiAgentRecordSchema>;
export type ControlApiAgentsResponse = z.infer<typeof controlApiAgentsResponseSchema>;
export type ControlApiAgentDetailResponse = z.infer<typeof controlApiAgentDetailResponseSchema>;
export type ControlApiAgentDetailOptions = z.infer<typeof controlApiAgentDetailOptionsSchema>;
export type ControlApiAgentEnablementPatchRequest = z.infer<typeof controlApiAgentEnablementPatchRequestSchema>;
export type ControlApiAgentEnablementUpdateOptions = z.infer<typeof controlApiAgentEnablementUpdateOptionsSchema>;
export type ControlApiAgentEnablementPatchResponse = z.infer<typeof controlApiAgentEnablementPatchResponseSchema>;
