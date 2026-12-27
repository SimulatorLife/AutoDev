import { PLAYTEST_LAUNCH_REQUEST_SCHEMA, type PlaytestLaunchRequest } from "@simulatorlife/autodev-core";

import { PlaytestEpisodeToolRegistry } from "../../src/playtesting/episode-tools/episode-tool-registry.ts";
import {
    createPlaytestRunControl,
    type PlaytestMcpSession,
    type PlaytestRunControl,
    type PlaytestRunControlOptions
} from "../../src/playtesting/run-control.ts";
import { playtestingLimits } from "./playtesting-grant.ts";
import { standInPlayer } from "./playtesting-stand-in-player.ts";

/**
The session the Control API gives a Console operator it authenticated itself.
*/
export function consoleOperatorSession(workspaceId: string): PlaytestMcpSession {
    return { workspaceId, role: "operator", actor: "operator-1", operatorAuthenticated: true };
}

/**
A run control on a host with a browser and a player to dispatch. Unless the
test supplies one, the player is a stand-in that ends its turn at once.
*/
export function hostReadyRunControl(options: PlaytestRunControlOptions) {
    const episodeTools = options.episodeTools ?? new PlaytestEpisodeToolRegistry();
    return createPlaytestRunControl({
        isVisualDriverAvailable: () => true,
        player: standInPlayer(episodeTools, async () => 0),
        gameSandbox: unavailableGameSandbox(),
        ...options,
        episodeTools
    });
}

/**
A host that cannot confine a game, so only URL sources are ready.
*/
export function unavailableGameSandbox(): NonNullable<PlaytestRunControlOptions["gameSandbox"]> {
    return {
        availability: () => ({
            status: "unavailable" as const,
            code: "sandbox-unavailable" as const,
            reason: "This fixture host has no game sandbox."
        }),
        recover: async () => undefined,
        open: async () => ({ status: "unavailable" as const, code: "sandbox-unavailable" as const, reason: "This fixture host has no game sandbox." })
    };
}

/**
One launch of a served game, against the capabilities the session reads now.
*/
export async function urlLaunchRequest(
    control: Pick<PlaytestRunControl, "getCapabilities">,
    session: PlaytestMcpSession,
    overrides: Partial<PlaytestLaunchRequest> = {}
): Promise<PlaytestLaunchRequest> {
    const capabilities = await control.getCapabilities(session, session.workspaceId);
    return {
        schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
        workspaceId: session.workspaceId,
        requestId: "request-fixture-1",
        capabilityRevision: capabilities.capabilityRevision,
        launchSource: { kind: "url", url: "http://127.0.0.1:5173/" },
        persona: "first-time-player",
        areasOfFocus: null,
        limits: capabilities.grant?.limits ?? playtestingLimits(),
        reproduction: null,
        ...overrides
    };
}
