import assert from "node:assert/strict";
import test from "node:test";

import { workspacePlaytestingGrantSchema, workspacePlaytestingLimitsSchema } from "../src/workspaces/playtesting-grant.ts";
import {
    assertWorkspacePlaytestingGrant,
    WORKSPACE_PLAYTESTING_GRANT_SCHEMA,
    WORKSPACE_PLAYTESTING_LIMITS,
    WORKSPACE_PLAYTESTING_LIMITS_BOUNDS,
    type WorkspacePlaytestingGrant,
    type WorkspacePlaytestingLimits,
    workspacePlaytestingLimitsAbove
} from "../src/workspaces/playtesting-grant-contract.ts";

const LIMITS: WorkspacePlaytestingLimits = {
    episodeCount: 2,
    wallTimeMs: 120_000,
    inputsPerEpisode: 80,
    toolCallsPerEpisode: 400,
    modelCostUsdCentsPerEpisode: 200,
    artifactBytesPerEpisode: 64 * 1024 * 1024,
    launchAttemptsPerEpisode: 3
};

function grant(overrides: Partial<Record<keyof WorkspacePlaytestingGrant, unknown>> = {}): unknown {
    return {
        schema: WORKSPACE_PLAYTESTING_GRANT_SCHEMA,
        workspaceId: "owner/game",
        revision: 1,
        grantId: "grant-1",
        limits: LIMITS,
        inputKinds: ["keyboard", "pointer"],
        allowRegistryInstall: false,
        allowRunningUrl: false,
        evidenceRetentionDays: 14,
        issueReporting: "off",
        approvedAt: "2026-10-16T12:00:00.000Z",
        approvedBy: "operator-1",
        revokedAt: null,
        revokedBy: null,
        revocationReason: null,
        ...overrides
    };
}

test("every limit is required and bounded, and the schema agrees with the validator", () => {
    assert.deepEqual(workspacePlaytestingLimitsSchema.parse(LIMITS), LIMITS);
    assert.equal(workspacePlaytestingLimitsSchema.safeParse({ ...LIMITS, unexpected: 1 }).success, false);
    for (const limit of WORKSPACE_PLAYTESTING_LIMITS) {
        const [minimum, maximum] = WORKSPACE_PLAYTESTING_LIMITS_BOUNDS[limit];
        const { [limit]: _missing, ...incomplete } = LIMITS;
        assert.throws(() => assertWorkspacePlaytestingGrant(grant({ limits: incomplete })), TypeError, limit);
        for (const [value, isAccepted] of [
            [minimum, true],
            [maximum, true],
            [minimum - 1, false],
            [maximum + 1, false],
            [minimum + 0.5, false]
        ] as const) {
            const limits = { ...LIMITS, [limit]: value };
            assert.equal(workspacePlaytestingLimitsSchema.safeParse(limits).success, isAccepted, `${limit}=${value}`);
            if (isAccepted) assertWorkspacePlaytestingGrant(grant({ limits }));
            else assert.throws(() => assertWorkspacePlaytestingGrant(grant({ limits })), TypeError, `${limit}=${value}`);
        }
    }
});

test("a grant refuses unknown fields, unknown capabilities and incomplete revocations", () => {
    assertWorkspacePlaytestingGrant(grant());
    assertWorkspacePlaytestingGrant(
        grant({ revision: 2, revokedAt: "2026-10-16T12:30:00.000Z", revokedBy: "operator-2", revocationReason: "Done for now" })
    );
    const refused: readonly unknown[] = [
        { ...(grant() as object), shellCommand: "node server.mjs" },
        grant({ workspaceId: "owner game" }),
        grant({ revision: 0 }),
        grant({ inputKinds: [] }),
        grant({ inputKinds: ["keyboard", "keyboard"] }),
        grant({ inputKinds: ["keyboard", "shell"] }),
        grant({ allowRunningUrl: "yes" }),
        grant({ allowRegistryInstall: null }),
        grant({ evidenceRetentionDays: 0 }),
        grant({ issueReporting: "publish" }),
        grant({ approvedBy: "operator one" }),
        grant({ revokedBy: "operator-2" }),
        grant({ revokedAt: "2026-10-16T12:30:00.000Z", revokedBy: "operator-2" })
    ];
    for (const value of refused) {
        assert.throws(() => assertWorkspacePlaytestingGrant(value), TypeError, JSON.stringify(value));
        assert.equal(workspacePlaytestingGrantSchema.safeParse(value).success, false, JSON.stringify(value));
    }
});

test("a request may lower limits and every raised one is named", () => {
    assert.deepEqual(workspacePlaytestingLimitsAbove(LIMITS, LIMITS), []);
    assert.deepEqual(workspacePlaytestingLimitsAbove({ ...LIMITS, episodeCount: 1, wallTimeMs: 1000 }, LIMITS), []);
    for (const limit of WORKSPACE_PLAYTESTING_LIMITS) {
        assert.deepEqual(workspacePlaytestingLimitsAbove({ ...LIMITS, [limit]: LIMITS[limit] + 1 }, LIMITS), [limit]);
    }
});
