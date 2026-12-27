import { z } from "zod";

import { isWithinJsonValueDepth } from "./json-value-guard.ts";

/**
JSON-compatible game state. Core validates finite values and the 64-level limit
with `playtestJsonValueSchema` before these values cross API boundaries.
*/
export type PlaytestJsonValue = null | boolean | number | string | readonly PlaytestJsonValue[] | { readonly [key: string]: PlaytestJsonValue };

const playtestJsonValueShapeSchema: z.ZodType<PlaytestJsonValue> = z.lazy(() =>
    z.union([
        z.null(),
        z.boolean(),
        z.number().finite(),
        z.string(),
        z.array(playtestJsonValueShapeSchema),
        z.record(z.string(), playtestJsonValueShapeSchema)
    ])
);

/**
Validates finite JSON values to a maximum nesting depth of 64 while retaining a
recursive Zod shape for OpenAPI generation.
*/
export const playtestJsonValueSchema: z.ZodType<PlaytestJsonValue> = z.preprocess(
    (value) => (isWithinJsonValueDepth(value) ? value : undefined),
    playtestJsonValueShapeSchema
);
