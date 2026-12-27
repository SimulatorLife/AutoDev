import { WORKSPACE_PLAYTESTING_GRANT_SCHEMA, type WorkspacePlaytestingGrant, type WorkspacePlaytestingLimits } from "@simulatorlife/autodev-core";

import { type PlaytestingCapabilityFacts, projectPlaytestingCapabilities } from "../../src/playtesting/capabilities.ts";

export function playtestingLimits(overrides: Partial<WorkspacePlaytestingLimits> = {}): WorkspacePlaytestingLimits {
    return {
        episodeCount: 1,
        wallTimeMs: 60_000,
        inputsPerEpisode: 4,
        toolCallsPerEpisode: 100,
        modelCostUsdCentsPerEpisode: 100,
        artifactBytesPerEpisode: 64 * 1024 * 1024,
        launchAttemptsPerEpisode: 1,
        ...overrides
    };
}

/**
A grant in force that permits playing a game already served at a URL.
*/
export function playtestingGrant(workspaceId: string, overrides: Partial<WorkspacePlaytestingGrant> = {}): WorkspacePlaytestingGrant {
    return {
        schema: WORKSPACE_PLAYTESTING_GRANT_SCHEMA,
        workspaceId,
        revision: 1,
        grantId: "grant-fixture-1",
        limits: playtestingLimits(),
        inputKinds: ["keyboard", "pointer"],
        allowRegistryInstall: false,
        allowRunningUrl: true,
        evidenceRetentionDays: 14,
        issueReporting: "off",
        approvedAt: "2026-10-20T00:00:00.000Z",
        approvedBy: "operator-1",
        revokedAt: null,
        revokedBy: null,
        revocationReason: null,
        ...overrides
    };
}

export function revokedPlaytestingGrant(grant: WorkspacePlaytestingGrant): WorkspacePlaytestingGrant {
    return {
        ...grant,
        revision: grant.revision + 1,
        revokedAt: "2026-10-21T00:00:00.000Z",
        revokedBy: "operator-1",
        revocationReason: "Fixture revocation"
    };
}

/**
A grant store that holds one grant, which a test may replace while a run is live.
*/
export function grantStore(grant: WorkspacePlaytestingGrant | null) {
    const store = {
        grant,
        read: (workspaceId: string): WorkspacePlaytestingGrant | null => (store.grant?.workspaceId === workspaceId ? store.grant : null)
    };
    return store;
}

/**
What a signed-in operator reads on a host where everything a launch needs is
in place.
*/
export function readyPlaytestingCapabilities(workspaceId: string, overrides: Partial<PlaytestingCapabilityFacts> = {}) {
    return projectPlaytestingCapabilities({
        workspaceId,
        session: { actor: "operator-1", role: "operator", isOperatorAuthenticated: true, canStartRuns: true },
        workspaceCatalog: "valid",
        isWorkspaceEnabled: true,
        grant: playtestingGrant(workspaceId),
        isDriverAvailable: true,
        isPlayerAvailable: true,
        sandbox: { status: "unavailable", code: "sandbox-unavailable", reason: "This fixture host has no game sandbox." },
        hasCheckout: false,
        ...overrides
    });
}
