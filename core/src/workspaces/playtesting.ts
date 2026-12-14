/**
Zod schema definitions for Workspaces local playtest approvals. Pure
types, bounds, and runtime assertions live in `playtesting-contract.ts` so
Console browser bundles never load Zod.
*/
import { z } from "zod";

import { WORKSPACE_PLAYTEST_CPU_CORES_MAX, WORKSPACE_PLAYTEST_INTEGER_LIMIT_BOUNDS } from "./playtesting-contract.ts";

function boundedPlaytestLimit(field: string, bounds: readonly [number, number]): z.ZodNumber {
    const [minimum, maximum] = bounds;
    return z.number().refine((amount) => Number.isSafeInteger(amount) && amount >= minimum && amount <= maximum, {
        error: `Playtest resource limit ${field} is out of range.`
    });
}

/**
Strict resource budget accepted in a Workspaces-owned adapter approval.
*/
export const workspacePlaytestLimitsSchema = z.strictObject({
    cpuCores: z.number().refine((amount) => Number.isFinite(amount) && amount > 0 && amount <= WORKSPACE_PLAYTEST_CPU_CORES_MAX, {
        error: "Playtest resource limit cpuCores is out of range."
    }),
    memoryBytes: boundedPlaytestLimit("memoryBytes", WORKSPACE_PLAYTEST_INTEGER_LIMIT_BOUNDS.memoryBytes),
    processCount: boundedPlaytestLimit("processCount", WORKSPACE_PLAYTEST_INTEGER_LIMIT_BOUNDS.processCount),
    wallTimeMs: boundedPlaytestLimit("wallTimeMs", WORKSPACE_PLAYTEST_INTEGER_LIMIT_BOUNDS.wallTimeMs),
    artifactBytes: boundedPlaytestLimit("artifactBytes", WORKSPACE_PLAYTEST_INTEGER_LIMIT_BOUNDS.artifactBytes),
    workerCount: boundedPlaytestLimit("workerCount", WORKSPACE_PLAYTEST_INTEGER_LIMIT_BOUNDS.workerCount),
    episodeCount: boundedPlaytestLimit("episodeCount", WORKSPACE_PLAYTEST_INTEGER_LIMIT_BOUNDS.episodeCount),
    maxStepsPerEpisode: boundedPlaytestLimit("maxStepsPerEpisode", WORKSPACE_PLAYTEST_INTEGER_LIMIT_BOUNDS.maxStepsPerEpisode),
    critiqueCount: boundedPlaytestLimit("critiqueCount", WORKSPACE_PLAYTEST_INTEGER_LIMIT_BOUNDS.critiqueCount)
});
