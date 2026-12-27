import { PLAYTEST_LAUNCH_REQUEST_SCHEMA, type PlaytestLaunchRequest } from "@simulatorlife/autodev-core";

import { playtestingLimits } from "./playtesting-grant.ts";

/**
One complete URL launch request; a test overrides only the fields it is about.
*/
export function visualLaunchRequest(overrides: Partial<PlaytestLaunchRequest> = {}): PlaytestLaunchRequest {
    return {
        schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
        workspaceId: "fixture/game",
        requestId: "request-fixture-1",
        capabilityRevision: "b".repeat(64),
        launchSource: { kind: "url", url: "http://127.0.0.1:5173/" },
        persona: "first-time-player",
        areasOfFocus: null,
        limits: playtestingLimits(),
        reproduction: null,
        ...overrides
    };
}
