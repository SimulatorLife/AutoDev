import { z } from "zod";

/**
JSON-compatible game state. Core validates finite values and the 64-level limit
with `playtestJsonValueSchema` before these values cross API boundaries.
*/
export type PlaytestJsonValue = null | boolean | number | string | readonly PlaytestJsonValue[] | { readonly [key: string]: PlaytestJsonValue };

const MAX_JSON_VALUE_DEPTH = 64;

function isWithinJsonValueDepth(value: unknown): boolean {
    const pending: Array<{ readonly value: unknown; readonly depth: number }> = [{ value, depth: 0 }];
    const deepestVisit = new WeakMap<object, number>();

    while (pending.length > 0) {
        const current = pending.pop()!;
        if (current.depth > MAX_JSON_VALUE_DEPTH) return false;
        if (typeof current.value !== "object" || current.value === null) continue;

        const previousDepth = deepestVisit.get(current.value);
        if (previousDepth !== undefined && previousDepth >= current.depth) continue;
        deepestVisit.set(current.value, current.depth);

        const children = Array.isArray(current.value) ? current.value : Object.values(current.value);
        for (const child of children) {
            pending.push({ value: child, depth: current.depth + 1 });
        }
    }

    return true;
}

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
