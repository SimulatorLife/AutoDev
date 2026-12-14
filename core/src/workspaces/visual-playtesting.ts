/**
Zod schema definitions for visual playtesting target limits and progress
policy. Pure constants, types, and runtime assertions live in
`visual-playtesting-contract.ts` so Console browser bundles never load Zod.
*/
import { z } from "zod";

import { WORKSPACE_VISUAL_PLAYTEST_LIMITS_BOUNDS, WORKSPACE_VISUAL_PLAYTEST_PROGRESS_BOUNDS } from "./visual-playtesting-contract.ts";

const VISUAL_LIMIT_ERROR_PREFIX = "Visual playtest limit";

function boundedSafeInteger(prefix: string, field: string, bounds: readonly [number, number]): z.ZodNumber {
    const [minimum, maximum] = bounds;
    return z
        .number({ error: `${prefix} ${field} is out of range.` })
        .refine((amount) => Number.isSafeInteger(amount) && amount >= minimum && amount <= maximum, { error: `${prefix} ${field} is out of range.` });
}

export const workspaceVisualPlaytestLimitsSchema = z.strictObject(
    {
        episodeCount: boundedSafeInteger(VISUAL_LIMIT_ERROR_PREFIX, "episodeCount", WORKSPACE_VISUAL_PLAYTEST_LIMITS_BOUNDS.episodeCount),
        maxStepsPerEpisode: boundedSafeInteger(
            VISUAL_LIMIT_ERROR_PREFIX,
            "maxStepsPerEpisode",
            WORKSPACE_VISUAL_PLAYTEST_LIMITS_BOUNDS.maxStepsPerEpisode
        ),
        wallTimeMs: boundedSafeInteger(VISUAL_LIMIT_ERROR_PREFIX, "wallTimeMs", WORKSPACE_VISUAL_PLAYTEST_LIMITS_BOUNDS.wallTimeMs),
        smartRequestsPerEpisode: boundedSafeInteger(
            VISUAL_LIMIT_ERROR_PREFIX,
            "smartRequestsPerEpisode",
            WORKSPACE_VISUAL_PLAYTEST_LIMITS_BOUNDS.smartRequestsPerEpisode
        ),
        smartTokensPerEpisode: boundedSafeInteger(
            VISUAL_LIMIT_ERROR_PREFIX,
            "smartTokensPerEpisode",
            WORKSPACE_VISUAL_PLAYTEST_LIMITS_BOUNDS.smartTokensPerEpisode
        ),
        screenshotCountPerEpisode: boundedSafeInteger(
            VISUAL_LIMIT_ERROR_PREFIX,
            "screenshotCountPerEpisode",
            WORKSPACE_VISUAL_PLAYTEST_LIMITS_BOUNDS.screenshotCountPerEpisode
        ),
        artifactBytesPerEpisode: boundedSafeInteger(
            VISUAL_LIMIT_ERROR_PREFIX,
            "artifactBytesPerEpisode",
            WORKSPACE_VISUAL_PLAYTEST_LIMITS_BOUNDS.artifactBytesPerEpisode
        )
    },
    { error: "Visual playtest limits have an unsupported shape." }
);

/**
Strict operator-authored no-progress thresholds for a visual target.
*/
export const workspaceVisualPlaytestProgressPolicySchema = z.strictObject({
    maxUnchangedDecisions: boundedSafeInteger(
        "Visual progress policy",
        "maxUnchangedDecisions",
        WORKSPACE_VISUAL_PLAYTEST_PROGRESS_BOUNDS.maxUnchangedDecisions
    ),
    maxUnchangedMs: boundedSafeInteger("Visual progress policy", "maxUnchangedMs", WORKSPACE_VISUAL_PLAYTEST_PROGRESS_BOUNDS.maxUnchangedMs)
});
