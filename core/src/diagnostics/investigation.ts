/**
How much a thread investigated before it first changed a file: counts only,
so the same contract serves the operator's report and a content-free scoped
one.
*/

import { z } from "zod";

const count = z.number().int().nonnegative();

/**
`observed` is false when the rollout carries no usable `item_completed`
records or the investigation evidence exceeded its bounds: counts are then
unknown or incomplete, not measured zero.
*/
export const sessionInvestigationSchema = z.strictObject({
    observed: z.boolean(),
    firstEditAt: z.string().nullable(),
    toolCalls: count,
    tokens: count.nullable(),
    filesRead: count,
    repeatedReads: count,
    searches: count,
    repeatedSearches: count,
    context: z.strictObject({ ccc: count, graph: count, lsp: count })
});

export type SessionInvestigation = Readonly<z.infer<typeof sessionInvestigationSchema>>;
