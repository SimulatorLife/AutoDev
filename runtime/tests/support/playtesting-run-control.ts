import { PLAYTEST_LAUNCH_REQUEST_SCHEMA, type PlaytestLaunchRequest } from "@simulatorlife/autodev-core";

import {
    createPlaytestRunControl,
    type PlaytestMcpSession,
    type PlaytestRunControl,
    type PlaytestRunControlOptions
} from "../../src/playtesting/run-control.ts";
import { playtestingLimits } from "./playtesting-grant.ts";

/**
The session the Control API gives a Console operator it authenticated itself.
*/
export function consoleOperatorSession(workspaceId: string): PlaytestMcpSession {
    return { workspaceId, role: "operator", actor: "operator-1", operatorAuthenticated: true };
}

/**
A run control on a host with a browser and a reachable player.
*/
export function hostReadyRunControl(options: PlaytestRunControlOptions) {
    return createPlaytestRunControl({ isVisualDriverAvailable: () => true, isPlayerAvailable: () => true, ...options });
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
        ...overrides
    };
}
