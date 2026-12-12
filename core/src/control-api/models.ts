import { z } from "zod";

import { CONTROL_API_PROVIDER_ID_PATTERN } from "./provider-model-discovery.ts";
import { enablementWithConvergenceSchema, reconciliationViewSchema } from "./shared.ts";

export const CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME = "update-model-enablement" as const;
export const CONTROL_API_MODEL_ENABLEMENT_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/** The single operation contract for changing one discovered model’s enablement. */
export const controlApiModelEnablementUpdateOptionsSchema = z
    .object({
        provider: z
            .string()
            .regex(CONTROL_API_PROVIDER_ID_PATTERN)
            .transform((value) => value.toLowerCase())
            .describe("Provider identifier from the Runtime model catalog."),
        model: z.string().regex(CONTROL_API_MODEL_ENABLEMENT_MODEL_ID_PATTERN).describe("Model identifier from the Runtime model catalog."),
        enabled: z.boolean().describe("Whether the model should be enabled for routing.")
    })
    .strict();

export type ControlApiModelEnablementUpdateOptions = z.infer<typeof controlApiModelEnablementUpdateOptionsSchema>;

export const CONTROL_API_MODELS_SCHEMA_ID = "autodev-control-models-v2" as const;
export const CONTROL_API_MODEL_PATCH_SCHEMA_ID = "autodev-control-model-v2" as const;

export const controlApiModelRecordSchema = z
    .object({
        id: z.string(),
        provider: z.string(),
        tiers: z.array(z.string()).readonly(),
        displayName: z.string().nullable(),
        enablement: enablementWithConvergenceSchema
    })
    .readonly();

export const controlApiModelsResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_MODELS_SCHEMA_ID),
        source: z.string(),
        models: z.array(controlApiModelRecordSchema).readonly()
    })
    .readonly();

export const controlApiModelPatchResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_MODEL_PATCH_SCHEMA_ID),
        provider: z.string(),
        model: z.string(),
        enabled: z.boolean(),
        previous: z.boolean(),
        actor: z.string(),
        reconciliation: reconciliationViewSchema
    })
    .readonly();

export type ControlApiModelRecord = z.infer<typeof controlApiModelRecordSchema>;
export type ControlApiModelsResponse = z.infer<typeof controlApiModelsResponseSchema>;
export type ControlApiModelPatchResponse = z.infer<typeof controlApiModelPatchResponseSchema>;
