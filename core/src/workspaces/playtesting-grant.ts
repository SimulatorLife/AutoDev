/**
Zod schemas for the Workspaces Playtesting grant. Constants, types and the
pure validator live in `playtesting-grant-contract.ts` so Console browser
bundles never load Zod.
*/
import { z } from "zod";

import {
    assertWorkspacePlaytestingGrant,
    WORKSPACE_PLAYTESTING_EVIDENCE_RETENTION_DAYS_BOUNDS,
    WORKSPACE_PLAYTESTING_GRANT_SCHEMA,
    WORKSPACE_PLAYTESTING_INPUT_KINDS,
    WORKSPACE_PLAYTESTING_ISSUE_REPORTING_MODES,
    WORKSPACE_PLAYTESTING_LIMITS_BOUNDS,
    type WorkspacePlaytestingLimit
} from "./playtesting-grant-contract.ts";

function limitSchema(limit: WorkspacePlaytestingLimit) {
    const [minimum, maximum] = WORKSPACE_PLAYTESTING_LIMITS_BOUNDS[limit];
    return z.number().int().min(minimum).max(maximum);
}

export const workspacePlaytestingLimitsSchema = z.strictObject({
    episodeCount: limitSchema("episodeCount"),
    wallTimeMs: limitSchema("wallTimeMs"),
    inputsPerEpisode: limitSchema("inputsPerEpisode"),
    toolCallsPerEpisode: limitSchema("toolCallsPerEpisode"),
    modelCostUsdCentsPerEpisode: limitSchema("modelCostUsdCentsPerEpisode"),
    artifactBytesPerEpisode: limitSchema("artifactBytesPerEpisode"),
    launchAttemptsPerEpisode: limitSchema("launchAttemptsPerEpisode")
});

/**
The part of a grant an operator chooses.
*/
export const workspacePlaytestingGrantTermsSchema = z.strictObject({
    limits: workspacePlaytestingLimitsSchema,
    inputKinds: z
        .array(z.enum(WORKSPACE_PLAYTESTING_INPUT_KINDS))
        .min(1)
        .refine((kinds) => new Set(kinds).size === kinds.length, { error: "Playtesting input kinds must be unique." })
        .readonly(),
    allowRegistryInstall: z.boolean(),
    allowRunningUrl: z.boolean(),
    evidenceRetentionDays: z
        .number()
        .int()
        .min(WORKSPACE_PLAYTESTING_EVIDENCE_RETENTION_DAYS_BOUNDS[0])
        .max(WORKSPACE_PLAYTESTING_EVIDENCE_RETENTION_DAYS_BOUNDS[1]),
    issueReporting: z.enum(WORKSPACE_PLAYTESTING_ISSUE_REPORTING_MODES)
});

export const workspacePlaytestingGrantSchema = z
    .strictObject({
        schema: z.literal(WORKSPACE_PLAYTESTING_GRANT_SCHEMA),
        workspaceId: z.string(),
        revision: z.number().int().positive(),
        grantId: z.string(),
        ...workspacePlaytestingGrantTermsSchema.shape,
        approvedAt: z.string(),
        approvedBy: z.string(),
        revokedAt: z.string().nullable(),
        revokedBy: z.string().nullable(),
        revocationReason: z.string().nullable()
    })
    .superRefine((value, context) => {
        try {
            assertWorkspacePlaytestingGrant(value);
        } catch (error) {
            context.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Playtesting grant is invalid." });
        }
    })
    .readonly();
