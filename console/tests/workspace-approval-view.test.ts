import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { workspaceApprovalBadgeLabel, workspaceApprovalBadgeVariant, workspaceApprovalStatus } from "../src/features/workspaces/approval-status.ts";
import { WorkspaceDetailView, type WorkspaceDetailViewProperties } from "../src/features/workspaces/WorkspaceDetailView.ts";
import { isWorkspaceId, isWorkspacesReturnPath, workspacePath } from "../src/lib/routes.ts";
import { workspacePlaytestingGrant } from "./support/workspace-playtesting-grant.ts";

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

test("approval status is read from the grant's own revocation, not inferred", () => {
    assert.equal(workspaceApprovalStatus(null), "none");
    assert.equal(workspaceApprovalStatus({ revokedAt: null }), "active");
    assert.equal(workspaceApprovalStatus({ revokedAt: "2026-02-01T00:00:00.000Z" }), "revoked");
    assert.equal(workspaceApprovalBadgeVariant("active"), "valid");
    assert.equal(workspaceApprovalBadgeVariant("revoked"), "invalid");
    assert.equal(workspaceApprovalBadgeVariant("none"), "not-observed");
    assert.equal(workspaceApprovalBadgeVariant("unavailable"), "unavailable");
    assert.equal(workspaceApprovalBadgeLabel("active"), "Active");
});

function renderGrant(properties: Pick<WorkspaceDetailViewProperties, "playtestingGrant" | "playtestingGrantUnavailable">, isEnabled = true): string {
    return renderToStaticMarkup(
        React.createElement(WorkspaceDetailView, {
            workspace: {
                id: WORKSPACE_ID,
                baseBranch: "main",
                enabled: isEnabled,
                agentRoles: null,
                configuration: { status: "configured" },
                runtime: { status: "not-observed" }
            },
            ...properties
        })
    );
}

const APPROVE_BUTTON_PATTERN = /<button[^>]*>Approve grant<\/button>/u;

test("a workspace without a grant offers the approval form and nothing to revoke", () => {
    const markup = renderGrant({ playtestingGrant: null });
    assert.match(markup, /data-section="workspace-playtesting-grant"/u);
    assert.match(markup, /no playtest can start/u);
    assert.match(markup, /data-playtesting-grant-approval-form/u);
    assert.doesNotMatch(APPROVE_BUTTON_PATTERN.exec(markup)?.[0] ?? 'disabled=""', /disabled=""/u);
    assert.doesNotMatch(markup, /data-playtesting-grant-revoke/u);
    assert.match(markup, /name="allowRunningUrl"(?![^>]*checked)/u, "a permission is never on until the operator turns it on");
    assert.match(markup, /name="allowRegistryInstall"(?![^>]*checked)/u);
});

test("a grant in force shows its terms, says which limits nothing enforces yet, and can only be revoked", () => {
    const markup = renderGrant({ playtestingGrant: workspacePlaytestingGrant(WORKSPACE_ID) });
    assert.match(markup, /data-approval-state="active"/u);
    assert.match(markup, /grant-fixture-1 · revision 1/u);
    assert.match(markup, /60 seconds/u);
    assert.match(markup, /64 MiB/u);
    assert.match(markup, /1 US dollars · recorded, not enforced yet/u);
    assert.match(markup, /Keyboard, Mouse \/ pointer/u);
    assert.match(markup, /<time dateTime="2026-10-20T00:00:00\.000Z">2026-10-20 00:00:00 UTC<\/time> by operator-1/u);
    assert.match(markup, /data-playtesting-grant-revoke/u);
    assert.doesNotMatch(markup, /data-playtesting-grant-approval-form/u, "the terms in force are changed by revoking them");
});

test("a revoked grant names who revoked it and why beside a form for the next one", () => {
    const markup = renderGrant({
        playtestingGrant: workspacePlaytestingGrant(WORKSPACE_ID, {
            revision: 2,
            revokedAt: "2026-10-21T00:00:00.000Z",
            revokedBy: "operator-1",
            revocationReason: "Fixture revocation"
        })
    });
    assert.match(markup, /data-approval-state="revoked"/u);
    assert.match(markup, /by operator-1: Fixture revocation/u);
    assert.match(markup, /data-playtesting-grant-approval-form/u);
    assert.doesNotMatch(markup, /data-playtesting-grant-revoke/u);
});

test("a disabled workspace cannot be granted playtests but can lose the grant it has", () => {
    const without = renderGrant({ playtestingGrant: null }, false);
    assert.match(APPROVE_BUTTON_PATTERN.exec(without)?.[0] ?? "", /disabled=""/u);
    assert.match(without, /Enable it before approving/u);
    const granted = renderGrant({ playtestingGrant: workspacePlaytestingGrant(WORKSPACE_ID) }, false);
    assert.match(granted, /data-playtesting-grant-revoke/u);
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

test("an unreadable grant renders an explicit unavailable state, not a quiet absence", () => {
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
            playtestingGrant: null,
            playtestingGrantUnavailable: {
                code: "autodev_workspace_playtesting_grant_store_unavailable",
                message: "The Playtesting grant store is unavailable."
            }
        })
    );

    assert.match(markup, /data-playtesting-grant-unavailable="autodev_workspace_playtesting_grant_store_unavailable"/u);
    assert.match(markup, /The Playtesting grant store is unavailable/u);
    assert.doesNotMatch(markup, /no playtest can start|data-playtesting-grant-approval-form/u, "an unread grant is not the same claim as no grant");
});
