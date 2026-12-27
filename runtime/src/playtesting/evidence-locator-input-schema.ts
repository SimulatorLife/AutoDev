import { playtestEvidenceLocatorSchema } from "@simulatorlife/autodev-core";
import { z } from "zod";

/**
The strict MCP input contract extends Core's evidence locator with bounded
identifier lengths for tool requests.
*/
export const playtestEvidenceLocatorInputSchema = playtestEvidenceLocatorSchema
    .unwrap()
    .extend({
        id: z.string().min(1).max(256),
        phaseId: z.string().min(1).max(256).optional()
    })
    .strict();
