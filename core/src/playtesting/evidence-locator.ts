/**
Evidence references shared by episodes, packets, reviews and findings.
*/

import { z } from "zod";

import { PLAYTESTS_LOCATOR_KINDS } from "./types.ts";

/**
One content-addressed artifact written by the Runtime artifact store.
*/
export interface PlaytestArtifactReference {
    readonly artifactId: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly mediaType: string;
    readonly revision?: number;
}

function nonEmptyStringSchema(message: string) {
    return z.string({ error: message }).min(1, { error: message });
}

function nonNegativeIntegerSchema(message: string) {
    return z.int({ error: message }).nonnegative({ error: message });
}

/**
A single structured evidence locator: the only way a review or finding can
refer to evidence. The schema rejects any locator whose `kind` is outside
the closed vocabulary, whose `id` is empty, or whose numeric sub-fields are
not non-negative integers; this is the first line of defence against
nonexistent/irrelevant locators becoming "verified". Episode and event
locators carry the optional sub-range fields.
*/
export const playtestEvidenceLocatorSchema = z
    .object(
        {
            kind: z.enum(PLAYTESTS_LOCATOR_KINDS, {
                error: (issue) => `Evidence locator kind must be one of ${PLAYTESTS_LOCATOR_KINDS.join(", ")}; received ${String(issue.input)}.`
            }),
            id: nonEmptyStringSchema("Evidence locator id must be a non-empty string."),
            step: nonNegativeIntegerSchema("Evidence locator step must be a non-negative integer.").exactOptional(),
            revision: nonNegativeIntegerSchema("Evidence locator revision must be a non-negative integer.").exactOptional(),
            frameIndex: nonNegativeIntegerSchema("Evidence locator frameIndex must be a non-negative integer.").exactOptional(),
            phaseId: nonEmptyStringSchema("Evidence locator phaseId must be a non-empty string when present.").exactOptional()
        },
        { error: "Evidence locator must be a plain object." }
    )
    .readonly();

export type PlaytestEvidenceLocator = z.infer<typeof playtestEvidenceLocatorSchema>;

/**
Validate a structured evidence locator.
*/
export function assertPlaytestEvidenceLocator(value: unknown): asserts value is PlaytestEvidenceLocator {
    const parsed = playtestEvidenceLocatorSchema.safeParse(value);
    if (!parsed.success) throw new TypeError(parsed.error.issues[0]?.message ?? "Value is not a valid evidence locator.");
}
