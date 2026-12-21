import { PLAYTEST_LAUNCH_REQUEST_SCHEMA, type PlaytestLaunchRequest } from "@simulatorlife/autodev-core";

/**
One complete visual launch request; a test overrides only the fields it is about.
*/
export function visualLaunchRequest(overrides: Partial<PlaytestLaunchRequest> = {}): PlaytestLaunchRequest {
    return {
        schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
        mode: "autonomous-visual",
        workspaceId: "fixture/game",
        requestId: "request-fixture-1",
        capabilityRevision: "b".repeat(64),
        targetId: "racing-game-local",
        policyId: "smart-direct",
        areasOfFocus: null,
        limits: {
            episodeCount: 1,
            maxStepsPerEpisode: 80,
            wallTimeMs: 120_000,
            smartRequestsPerEpisode: 30,
            smartTokensPerEpisode: 25_000,
            screenshotCountPerEpisode: 160,
            artifactBytesPerEpisode: 64 * 1024 * 1024
        },
        ...overrides
    };
}
