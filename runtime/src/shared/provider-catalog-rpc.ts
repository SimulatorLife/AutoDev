import { z } from "zod";

import {
    controlApiProviderModelsResponseSchema,
    controlApiProviderVersionsResponseSchema,
    controlApiProvidersResponseSchema
} from "@simulatorlife/autodev-core";

/**
Internal read protocol used by the canonical provider catalog operations.
*/
export const PROVIDER_CONTROL_CATALOG_RPC_METHOD = "provider.control-catalog" as const;

export const providerControlCatalogRpcRequestSchema = z
    .object({
        coordinatorSession: z.string().trim().min(1)
    })
    .strict();

export const providerControlCatalogRpcResponseSchema = z
    .object({
        providers: controlApiProvidersResponseSchema,
        models: controlApiProviderModelsResponseSchema,
        versions: controlApiProviderVersionsResponseSchema
    })
    .strict();

export type ProviderControlCatalogRpcResponse = z.infer<typeof providerControlCatalogRpcResponseSchema>;
