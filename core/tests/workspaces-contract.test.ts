import assert from "node:assert/strict";
import test from "node:test";

import { z } from "zod";

import {
    CONTROL_API_WORKSPACE_CATALOG_REMOVE_SCHEMA_ID,
    CONTROL_API_WORKSPACE_CATALOG_UPSERT_SCHEMA_ID,
    CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_OPERATION_NAME,
    CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_APPROVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_REVOKE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_LIST_OPERATION_NAME,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_SCHEMA_ID,
    CONTROL_API_WORKSPACES_SCHEMA_ID
} from "../src/control-api/workspace-constants.ts";
import {
    controlApiWorkspaceCatalogRemoveResponseSchema,
    controlApiWorkspaceCatalogUpsertResponseSchema,
    controlApiWorkspaceCodeGraphStatusResponseSchema,
    controlApiWorkspacesResponseSchema,
    controlApiWorkspaceVisualPlaytestTargetsResponseSchema,
    workspaceCatalogEntryInputSchema,
    workspaceCatalogRemoveInputSchema,
    type workspaceCatalogStatusSchema,
    workspaceCatalogUpdateInputSchema,
    workspaceCatalogUpsertInputSchema,
    workspaceCodeGraphStatusInputSchema,
    type workspaceConfigHealthSchema,
    type workspaceRuntimeAvailabilitySchema,
    workspaceVisualPlaytestTargetApproveInputSchema,
    workspaceVisualPlaytestTargetRevokeInputSchema,
    workspaceVisualPlaytestTargetsListInputSchema
} from "../src/control-api/workspaces.ts";
import type { WorkspaceCatalogStatus, WorkspaceConfigHealth, WorkspaceRuntimeAvailability } from "../src/workspaces/types.ts";
import { WORKSPACE_VISUAL_PLAYTEST_TARGET_SCHEMA } from "../src/workspaces/visual-playtesting-contract.ts";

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
        reconciliation: RECONCILIATION
    };
    assert.equal(controlApiWorkspacesResponseSchema.safeParse(valid).success, true);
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

test("workspace playtesting operations define strict contracts and concrete response schemas", () => {
    assert.deepEqual(
        [
            CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_LIST_OPERATION_NAME,
            CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_APPROVE_OPERATION_NAME,
            CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_REVOKE_OPERATION_NAME
        ],
        ["list-workspace-visual-playtest-targets", "approve-workspace-visual-playtest-target", "revoke-workspace-visual-playtest-target"]
    );

    const visualTargetInput = {
        workspaceId: "owner/repo",
        expectedRevision: null,
        targetId: "demo",
        name: "Demo",
        entryUrl: "http://127.0.0.1:3000/",
        allowedOrigins: ["http://127.0.0.1:3000"],
        inputCapabilities: ["keyboard"],
        controlTimingClass: "turn-based",
        entryRequirements: "none",
        limits: {
            episodeCount: 1,
            maxStepsPerEpisode: 1,
            wallTimeMs: 1000,
            smartRequestsPerEpisode: 0,
            smartTokensPerEpisode: 0,
            screenshotCountPerEpisode: 1,
            artifactBytesPerEpisode: 1024
        },
        progressPolicy: { maxUnchangedDecisions: 3, maxUnchangedMs: 1000 }
    } as const;

    assert.equal(workspaceVisualPlaytestTargetsListInputSchema.safeParse({ workspaceId: "owner/repo" }).success, true);
    assert.equal(workspaceVisualPlaytestTargetApproveInputSchema.safeParse(visualTargetInput).success, true);
    assert.equal(
        workspaceVisualPlaytestTargetRevokeInputSchema.safeParse({
            workspaceId: "owner/repo",
            targetId: "demo",
            expectedRevision: 1,
            approvalId: "approval-1",
            reason: "Retiring access."
        }).success,
        true
    );

    assert.equal(workspaceVisualPlaytestTargetsListInputSchema.safeParse({ workspaceId: "owner repo" }).success, false);
    assert.equal(
        workspaceVisualPlaytestTargetApproveInputSchema.safeParse({
            ...visualTargetInput,
            entryUrl: "https://example.com/path?secret=value"
        }).success,
        false
    );
    assert.equal(workspaceVisualPlaytestTargetApproveInputSchema.safeParse({ ...visualTargetInput, shellCommand: ["node"] }).success, false);
    assert.equal(
        workspaceVisualPlaytestTargetRevokeInputSchema.safeParse({
            workspaceId: "owner/repo",
            targetId: "demo",
            expectedRevision: 0,
            approvalId: "approval-1",
            reason: "Retiring access."
        }).success,
        false
    );

    const target = {
        schema: WORKSPACE_VISUAL_PLAYTEST_TARGET_SCHEMA,
        workspaceId: "owner/repo",
        targetId: "demo",
        revision: 1,
        approvalId: "visual-approval-1",
        name: "Demo",
        entryUrl: "http://127.0.0.1:3000/",
        allowedOrigins: ["http://127.0.0.1:3000"],
        inputCapabilities: ["keyboard"],
        controlTimingClass: "turn-based",
        entryRequirements: "none",
        sandboxProfile: "transient-browser-profile",
        capturePolicy: "screenshots-only-redact-or-refuse",
        limits: visualTargetInput.limits,
        progressPolicy: visualTargetInput.progressPolicy,
        approvedAt: "2026-11-27T08:00:00.000Z",
        approvedBy: "operator-1",
        revokedAt: null,
        revokedBy: null,
        revocationReason: null
    };

    const visualTargetsResponse = {
        schema: CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_SCHEMA_ID,
        workspaceId: "owner/repo",
        workspaceEnabled: true,
        targets: [target]
    };
    assert.equal(controlApiWorkspaceVisualPlaytestTargetsResponseSchema.safeParse(visualTargetsResponse).success, true);
    assert.equal(
        controlApiWorkspaceVisualPlaytestTargetsResponseSchema.safeParse({
            ...visualTargetsResponse,
            targets: [{ ...target, extra: true }]
        }).success,
        false
    );
    assert.equal(
        controlApiWorkspaceVisualPlaytestTargetsResponseSchema.safeParse({
            ...visualTargetsResponse,
            targets: [{ ...target, workspaceId: "other/repo" }]
        }).success,
        false
    );

    function hasJsonSchemaProperty(value: unknown, property: string): boolean {
        if (typeof value !== "object" || value === null) return false;
        const record = value as Record<string, unknown>;
        const properties = record.properties;
        if (typeof properties === "object" && properties !== null && Object.hasOwn(properties, property)) return true;
        return Object.values(record).some((child) => hasJsonSchemaProperty(child, property));
    }

    assert.equal(hasJsonSchemaProperty(z.toJSONSchema(controlApiWorkspaceVisualPlaytestTargetsResponseSchema), "entryUrl"), true);
});

test("workspace visual target schemas allow an empty target list", () => {
    assert.equal(
        controlApiWorkspaceVisualPlaytestTargetsResponseSchema.safeParse({
            schema: CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_SCHEMA_ID,
            workspaceId: "owner/repo",
            workspaceEnabled: true,
            targets: []
        }).success,
        true
    );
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
