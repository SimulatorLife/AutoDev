import assert from "node:assert/strict";
import test from "node:test";

import { z } from "zod";

import {
    CONTROL_API_WORKSPACE_CATALOG_REMOVE_SCHEMA_ID,
    CONTROL_API_WORKSPACE_CATALOG_UPSERT_SCHEMA_ID,
    CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_OPERATION_NAME,
    CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
    CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_APPROVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_LIST_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_REVOKE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_SCHEMA_ID,
    CONTROL_API_WORKSPACES_SCHEMA_ID
} from "../src/control-api/workspace-constants.ts";
import {
    controlApiWorkspaceCatalogRemoveResponseSchema,
    controlApiWorkspaceCatalogUpsertResponseSchema,
    controlApiWorkspaceCodeGraphStatusResponseSchema,
    controlApiWorkspacePlaytestingGrantResponseSchema,
    controlApiWorkspacesResponseSchema,
    workspaceCatalogEntryInputSchema,
    workspaceCatalogRemoveInputSchema,
    type workspaceCatalogStatusSchema,
    workspaceCatalogUpdateInputSchema,
    workspaceCatalogUpsertInputSchema,
    workspaceCodeGraphStatusInputSchema,
    type workspaceConfigHealthSchema,
    workspacePlaytestingGrantApproveInputSchema,
    workspacePlaytestingGrantListInputSchema,
    workspacePlaytestingGrantRevokeInputSchema,
    type workspaceRuntimeAvailabilitySchema
} from "../src/control-api/workspaces.ts";
import { WORKSPACE_PLAYTESTING_GRANT_SCHEMA } from "../src/workspaces/playtesting-grant-contract.ts";
import type { WorkspaceCatalogStatus, WorkspaceConfigHealth, WorkspaceRuntimeAvailability } from "../src/workspaces/types.ts";

const RECONCILIATION = {
    status: {
        convergence: "converged",
        desiredGeneration: "rev-1",
        observedGeneration: "rev-1",
        lastApplyAt: null,
        lastObservationAt: "2026-11-27T08:00:00Z",
        lastError: null,
        explanation: "Converged."
    },
    history: []
};

test("workspaces contract validates configuration health and strict not-observed runtime", () => {
    const valid = {
        schema: CONTROL_API_WORKSPACES_SCHEMA_ID,
        source: "config/workspaces.json",
        readOnly: false,
        catalogStatus: "valid",
        revision: "a".repeat(64),
        totalWorkspaces: 1,
        workspaces: [
            {
                id: "owner/repo",
                baseBranch: "main",
                enabled: true,
                agentRoles: ["coder"],
                configuration: { status: "configured" },
                runtime: { status: "not-observed" }
            }
        ],
        observedProjectCatalog: {
            readOnly: true,
            status: "available",
            projects: [
                {
                    projectId: "project_0123456789abcdef",
                    configuredWorkspaceIds: [],
                    repositoryIds: ["owner/repo"],
                    checkouts: [
                        {
                            checkoutId: "checkout_0123456789abcdef",
                            checkoutRoot: "/Users/example/repo",
                            branch: "main",
                            identityKind: "git"
                        }
                    ]
                }
            ]
        },
        reconciliation: RECONCILIATION
    };
    assert.equal(controlApiWorkspacesResponseSchema.safeParse(valid).success, true);
    assert.equal(
        controlApiWorkspacesResponseSchema.safeParse({
            ...valid,
            observedProjectCatalog: {
                readOnly: false,
                status: "available",
                projects: []
            }
        }).success,
        false
    );
    assert.equal(
        controlApiWorkspacesResponseSchema.safeParse({
            ...valid,
            observedProjectCatalog: {
                readOnly: true,
                status: "unavailable",
                projects: valid.observedProjectCatalog.projects
            }
        }).success,
        false
    );
    assert.equal(
        controlApiWorkspacesResponseSchema.safeParse({
            ...valid,
            observedProjectCatalog: {
                readOnly: true,
                status: "available",
                projects: [
                    {
                        ...valid.observedProjectCatalog.projects[0],
                        commandProfile: "autodev"
                    }
                ]
            }
        }).success,
        false
    );
    assert.equal(
        controlApiWorkspacesResponseSchema.safeParse({
            ...valid,
            workspaces: [
                {
                    ...valid.workspaces[0],
                    runtime: { status: "not-observed", liveAgents: 0 }
                }
            ]
        }).success,
        false
    );
});

test("workspace catalog updates require one workspace, a valid revision and a changed field", () => {
    const valid = {
        workspaceId: "owner/repo",
        expectedRevision: "a".repeat(64),
        enabled: false
    };
    assert.equal(workspaceCatalogUpdateInputSchema.safeParse(valid).success, true);
    assert.equal(workspaceCatalogUpdateInputSchema.safeParse({ ...valid, workspaceId: "owner/repo/extra" }).success, false);
    assert.equal(workspaceCatalogUpdateInputSchema.safeParse({ ...valid, workspaceId: "owner repo" }).success, false);
    assert.equal(workspaceCatalogUpdateInputSchema.safeParse({ workspaceId: "owner/repo", expectedRevision: valid.expectedRevision }).success, false);
    assert.equal(workspaceCatalogUpdateInputSchema.safeParse({ ...valid, extra: true }).success, false);
});

test("workspace catalog upsert schemas derive conditional defaults and leave path-dependent values to the operation", () => {
    assert.deepEqual(workspaceCatalogEntryInputSchema.parse({ id: "local/demo" }), {
        id: "local/demo",
        enabled: true,
        agentRoles: null,
        kind: "local",
        visibility: "local"
    });
    assert.equal(workspaceCatalogEntryInputSchema.parse({ id: "owner/repo" }).baseBranch, undefined);
    assert.equal(
        workspaceCatalogEntryInputSchema.safeParse({
            id: "owner/repo",
            agentRoles: ["coder", " coder "]
        }).success,
        false
    );
    assert.equal(
        workspaceCatalogEntryInputSchema.safeParse({
            id: "local/demo",
            visibility: "private"
        }).success,
        false
    );
    assert.equal(
        workspaceCatalogUpsertInputSchema.safeParse({
            expectedRevision: "a".repeat(64),
            entry: { id: "owner/repo" }
        }).success,
        true
    );
    assert.equal(
        workspaceCatalogUpsertInputSchema.safeParse({
            expectedRevision: null,
            entry: { id: "owner/repo" }
        }).success,
        true
    );
    assert.equal(
        workspaceCatalogUpsertInputSchema.safeParse({
            expectedRevision: "invalid",
            entry: { id: "owner/repo" }
        }).success,
        false
    );
    assert.equal(workspaceCatalogRemoveInputSchema.safeParse({ workspaceId: "owner/repo", expectedRevision: "a".repeat(64) }).success, true);
    assert.equal(
        controlApiWorkspaceCatalogUpsertResponseSchema.safeParse({
            schema: CONTROL_API_WORKSPACE_CATALOG_UPSERT_SCHEMA_ID,
            created: true,
            revision: "a".repeat(64),
            workspace: { id: "owner/repo", baseBranch: "main", enabled: true, agentRoles: null }
        }).success,
        true
    );
    assert.equal(
        controlApiWorkspaceCatalogRemoveResponseSchema.safeParse({
            schema: CONTROL_API_WORKSPACE_CATALOG_REMOVE_SCHEMA_ID,
            workspaceId: "owner/repo",
            removed: false,
            revision: "a".repeat(64)
        }).success,
        false
    );
});

test("the Playtesting grant operations define strict contracts for one grant per workspace", () => {
    assert.deepEqual(
        [
            CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_LIST_OPERATION_NAME,
            CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_APPROVE_OPERATION_NAME,
            CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_REVOKE_OPERATION_NAME
        ],
        ["list-workspace-playtesting-grant", "approve-workspace-playtesting-grant", "revoke-workspace-playtesting-grant"]
    );
    const terms = {
        limits: {
            episodeCount: 1,
            wallTimeMs: 1000,
            inputsPerEpisode: 1,
            toolCallsPerEpisode: 1,
            modelCostUsdCentsPerEpisode: 1,
            artifactBytesPerEpisode: 1024,
            launchAttemptsPerEpisode: 1
        },
        inputKinds: ["keyboard"],
        allowRegistryInstall: false,
        allowRunningUrl: true,
        evidenceRetentionDays: 14,
        issueReporting: "off"
    } as const;
    const approval = { workspaceId: "owner/repo", expectedRevision: null, ...terms };
    assert.equal(workspacePlaytestingGrantListInputSchema.safeParse({ workspaceId: "owner/repo" }).success, true);
    assert.equal(workspacePlaytestingGrantListInputSchema.safeParse({ workspaceId: "owner repo" }).success, false);
    assert.equal(workspacePlaytestingGrantApproveInputSchema.safeParse(approval).success, true);
    for (const invalid of [
        { ...approval, shellCommand: ["node"] },
        // The caller names terms; it never names who approved them or which grant they become.
        { ...approval, approvedBy: "operator-1" },
        { ...approval, grantId: "grant-1" },
        { ...approval, inputKinds: ["gamepad"] },
        { ...approval, limits: { ...terms.limits, episodeCount: 0 } }
    ]) {
        assert.equal(workspacePlaytestingGrantApproveInputSchema.safeParse(invalid).success, false, JSON.stringify(invalid));
    }
    const revocation = { workspaceId: "owner/repo", expectedRevision: 1, grantId: "grant-1", reason: "Retiring access." };
    assert.equal(workspacePlaytestingGrantRevokeInputSchema.safeParse(revocation).success, true);
    assert.equal(workspacePlaytestingGrantRevokeInputSchema.safeParse({ ...revocation, expectedRevision: 0 }).success, false);
    assert.equal(workspacePlaytestingGrantRevokeInputSchema.safeParse({ ...revocation, reason: " " }).success, false);

    const grant = {
        schema: WORKSPACE_PLAYTESTING_GRANT_SCHEMA,
        workspaceId: "owner/repo",
        revision: 1,
        grantId: "grant-1",
        ...terms,
        approvedAt: "2026-11-27T08:00:00.000Z",
        approvedBy: "operator-1",
        revokedAt: null,
        revokedBy: null,
        revocationReason: null
    };
    const response = { schema: CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_SCHEMA_ID, workspaceId: "owner/repo", workspaceEnabled: true, grant };
    const isResponse = (value: unknown) => controlApiWorkspacePlaytestingGrantResponseSchema.safeParse(value).success;
    assert.equal(isResponse(response), true);
    assert.equal(isResponse({ ...response, grant: null }), true);
    assert.equal(isResponse({ ...response, grant: { ...grant, extra: true } }), false);
    assert.equal(isResponse({ ...response, grant: { ...grant, workspaceId: "other/repo" } }), false);
    assert.match(JSON.stringify(z.toJSONSchema(controlApiWorkspacePlaytestingGrantResponseSchema)), /"allowRunningUrl"/u);
});

type AreMutuallyAssignable<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false;

const WORKSPACE_TYPE_PARITY: [
    AreMutuallyAssignable<WorkspaceCatalogStatus, z.infer<typeof workspaceCatalogStatusSchema>>,
    AreMutuallyAssignable<WorkspaceConfigHealth, z.infer<typeof workspaceConfigHealthSchema>>,
    AreMutuallyAssignable<WorkspaceRuntimeAvailability, z.infer<typeof workspaceRuntimeAvailabilitySchema>>
] = [true, true, true];

test("workspace code-graph status schemas enforce strict input and omit workspace root", () => {
    assert.equal(CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_OPERATION_NAME, "get-workspace-code-graph-status");
    assert.equal(workspaceCodeGraphStatusInputSchema.safeParse({ workspaceId: "owner/repo" }).success, true);
    assert.equal(workspaceCodeGraphStatusInputSchema.safeParse({ workspaceId: "owner/repo", localPath: "/tmp/repo" }).success, false);

    const ready = {
        schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
        workspaceId: "owner/repo",
        state: "ready",
        files: 42,
        analysis: {
            mode: "semantic",
            backend: "native",
            parserDegradedFiles: 0,
            nativeFilesUsed: 42,
            nativeFilesFellBack: 0,
            label: "native semantic analysis"
        },
        builtAt: "2026-12-21T00:00:00.000Z",
        buildMs: 1250,
        pendingChangedFiles: 0
    };
    assert.equal(controlApiWorkspaceCodeGraphStatusResponseSchema.safeParse(ready).success, true);
    assert.equal(controlApiWorkspaceCodeGraphStatusResponseSchema.safeParse({ ...ready, root: "/Users/example/repo" }).success, false);

    for (const state of ["no_checkout", "unavailable", "not_built", "indexing", "refreshing", "failed", "ready"] as const) {
        assert.equal(
            controlApiWorkspaceCodeGraphStatusResponseSchema.safeParse({
                schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
                workspaceId: "owner/repo",
                state
            }).success,
            true
        );
    }
});

test("workspace domain types match their canonical Control API schemas", () => {
    assert.deepEqual(WORKSPACE_TYPE_PARITY, [true, true, true]);
});
