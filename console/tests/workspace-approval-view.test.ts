import assert from "node:assert/strict";
import test from "node:test";

import type { WorkspaceVisualPlaytestTargetApproval } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { workspaceApprovalBadgeLabel, workspaceApprovalBadgeVariant, workspaceApprovalStatus } from "../src/features/workspaces/approval-status.ts";
import { WorkspaceDetailView } from "../src/features/workspaces/WorkspaceDetailView.ts";
import { isWorkspaceId, isWorkspacesReturnPath, workspacePath } from "../src/lib/routes.ts";

const WORKSPACE_ID = "SimulatorLife/FixtureGame";

test("routes.ts builds and validates exactly the canonical workspace detail route", () => {
    assert.ok(isWorkspaceId(WORKSPACE_ID));
    assert.equal(workspacePath(WORKSPACE_ID), "/workspaces/SimulatorLife/FixtureGame");
    assert.ok(isWorkspacesReturnPath("/workspaces"));
    assert.ok(isWorkspacesReturnPath(workspacePath(WORKSPACE_ID)));
    assert.ok(!isWorkspacesReturnPath("https://attacker.test/"));
    assert.ok(!isWorkspacesReturnPath("/workspaces/not-a-workspace-id"));
    assert.ok(!isWorkspacesReturnPath("/workspaces/SimulatorLife%2FFixtureGame"));
    assert.ok(!isWorkspacesReturnPath(null));
});

test("approval status is read from the targets' own revocations, not inferred", () => {
    const revoked = { revokedAt: "2026-02-01T00:00:00.000Z" };
    assert.equal(workspaceApprovalStatus([]), "none");
    assert.equal(workspaceApprovalStatus([{ revokedAt: null }]), "active");
    assert.equal(workspaceApprovalStatus([revoked]), "revoked");
    assert.equal(workspaceApprovalStatus([revoked, { revokedAt: null }]), "active");
    assert.equal(workspaceApprovalBadgeVariant("active"), "valid");
    assert.equal(workspaceApprovalBadgeVariant("revoked"), "invalid");
    assert.equal(workspaceApprovalBadgeVariant("none"), "not-observed");
    assert.equal(workspaceApprovalBadgeVariant("unavailable"), "unavailable");
    assert.equal(workspaceApprovalBadgeLabel("active"), "Active");
});

test("visual target management is an origin and input approval surface", () => {
    const visualTarget: WorkspaceVisualPlaytestTargetApproval = {
        schema: "autodev-workspace-visual-playtest-target-v1",
        workspaceId: WORKSPACE_ID,
        targetId: "racinggame-browser",
        revision: 1,
        approvalId: "visual-approval-1",
        name: "RacingGame local browser",
        entryUrl: "http://localhost:5173/",
        allowedOrigins: ["http://localhost:5173"],
        inputCapabilities: ["keyboard", "pointer"],
        controlTimingClass: "turn-based",
        entryRequirements: "none",
        sandboxProfile: "transient-browser-profile",
        capturePolicy: "screenshots-only-redact-or-refuse",
        limits: {
            episodeCount: 1,
            maxStepsPerEpisode: 80,
            wallTimeMs: 120_000,
            smartRequestsPerEpisode: 30,
            smartTokensPerEpisode: 25_000,
            screenshotCountPerEpisode: 160,
            artifactBytesPerEpisode: 64 * 1024 * 1024
        },
        approvedAt: "2026-10-16T12:00:00.000Z",
        approvedBy: "operator",
        revokedAt: null,
        revokedBy: null,
        revocationReason: null
    };
    const markup = renderToStaticMarkup(
        React.createElement(WorkspaceDetailView, {
            workspace: {
                id: WORKSPACE_ID,
                baseBranch: "main",
                enabled: true,
                agentRoles: null,
                configuration: { status: "configured" },
                runtime: { status: "not-observed" }
            },
            visualTargets: [visualTarget]
        })
    );
    assert.match(markup, /data-section="workspace-visual-targets"/u);
    assert.match(markup, /Autonomous visual targets/u);
    assert.match(markup, /pins a browser entry URL/u);
    assert.match(markup, /http:\/\/localhost:5173\//u);
    assert.match(markup, /keyboard, pointer · turn-based/u);
    assert.match(markup, /Revoke target/u);
    assert.match(markup, /never grants shell or repository access/iu);
});

test("a stale revision conflict is surfaced beside the current configuration", () => {
    const markup = renderToStaticMarkup(
        React.createElement(WorkspaceDetailView, {
            workspace: {
                id: WORKSPACE_ID,
                baseBranch: "main",
                enabled: true,
                agentRoles: null,
                configuration: { status: "configured" },
                runtime: { status: "not-observed" }
            },
            controlFailed: true,
            refusal: "conflicted"
        })
    );

    assert.match(markup, /data-control-outcome="failed"/u);
    assert.match(markup, /data-control-refusal="conflicted"/u);
    assert.match(markup, /reload it and decide again/iu, "the conflict notice must tell the operator to reload, not merely that it failed");
});

test("an unreadable target read renders an explicit unavailable state, not a quiet absence", () => {
    const markup = renderToStaticMarkup(
        React.createElement(WorkspaceDetailView, {
            workspace: {
                id: WORKSPACE_ID,
                baseBranch: "main",
                enabled: true,
                agentRoles: null,
                configuration: { status: "configured" },
                runtime: { status: "not-observed" }
            },
            visualTargets: null,
            visualTargetsUnavailable: {
                code: "autodev_workspace_visual_target_store_unavailable",
                message: "Workspace visual target storage is unavailable."
            }
        })
    );

    assert.match(markup, /autodev_workspace_visual_target_store_unavailable|Workspace visual target storage is unavailable/u);
});
