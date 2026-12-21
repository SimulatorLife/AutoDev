/**
Runtime parser for the Core-owned versioned Playtesting launch request.
*/
import { PLAYTEST_LAUNCH_REQUEST_SCHEMA, type PlaytestLaunchRequest, PLAYTESTS_VISUAL_POLICY_IDS } from "@simulatorlife/autodev-core";
import { z } from "zod/v4";

const workspaceIdSchema = z.string().regex(/^[^/\\\s]+\/[^/\\\s]+$/u);
const requestIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/u);
const visualLimitsSchema = z.strictObject({
    episodeCount: z.number().int().min(1).max(1000),
    maxStepsPerEpisode: z.number().int().min(1).max(10_000),
    wallTimeMs: z.number().int().min(1000).max(3_600_000),
    smartRequestsPerEpisode: z.number().int().min(0).max(1000),
    smartTokensPerEpisode: z.number().int().min(0).max(1_000_000),
    screenshotCountPerEpisode: z.number().int().min(1).max(2000),
    artifactBytesPerEpisode: z.number().int().min(1024).max(1_073_741_824)
});

export const playtestLaunchRequestSchema = z.strictObject({
    schema: z.literal(PLAYTEST_LAUNCH_REQUEST_SCHEMA),
    mode: z.literal("autonomous-visual"),
    workspaceId: workspaceIdSchema,
    requestId: requestIdSchema,
    capabilityRevision: z.string().regex(/^[a-f\d]{64}$/u),
    targetId: z.string().min(1).max(128),
    policyId: z.enum(PLAYTESTS_VISUAL_POLICY_IDS),
    areasOfFocus: z.string().max(2000).nullable(),
    limits: visualLimitsSchema
}) satisfies z.ZodType<PlaytestLaunchRequest>;
