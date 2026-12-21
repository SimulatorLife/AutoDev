import { WORKSPACE_PLAYTESTING_GRANT_SCHEMA, type WorkspacePlaytestingGrant, type WorkspacePlaytestingLimits } from "@simulatorlife/autodev-core";

export const PLAYTESTING_LIMITS: WorkspacePlaytestingLimits = {
    episodeCount: 1,
    wallTimeMs: 60_000,
    inputsPerEpisode: 4,
    toolCallsPerEpisode: 100,
    modelCostUsdCentsPerEpisode: 100,
    artifactBytesPerEpisode: 64 * 1024 * 1024,
    launchAttemptsPerEpisode: 1
};

/**
A grant in force, as the Control API publishes it.
*/
export function workspacePlaytestingGrant(workspaceId: string, overrides: Partial<WorkspacePlaytestingGrant> = {}): WorkspacePlaytestingGrant {
    return {
        schema: WORKSPACE_PLAYTESTING_GRANT_SCHEMA,
        workspaceId,
        revision: 1,
        grantId: "grant-fixture-1",
        limits: PLAYTESTING_LIMITS,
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
