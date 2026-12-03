import { z } from "zod";

import { enablementWithConvergenceSchema, reconciliationViewSchema } from "./shared.ts";

/**
The body a model enablement write carries.

A model's enablement is not a compare-and-swap on a canonical file, so the
body is the flag alone.
*/
export const controlApiModelEnablementPatchRequestSchema = z
    .object({
        enabled: z.boolean()
    })
    .strict()
    .readonly();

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
