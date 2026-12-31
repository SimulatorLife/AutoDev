import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { ControlApiWorkspaceRecord } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { WorkspacesView } from "../src/features/workspaces/WorkspacesView.ts";
import { type ObservedProjectCatalog, workspaceDisplayRows } from "../src/lib/observed-project-context.ts";

/**
The observed projects the Control API reports.

One Git project with two checkouts of its own -- the checkout on a branch
and a detached worktree -- and one project that is a plain directory and
has no branch at all. They are three different checkout shapes, and each
of them has to be shown as exactly what it is.
*/
const OBSERVED_CATALOG: ObservedProjectCatalog = {
    readOnly: true,
    status: "available",
    projects: [
        {
            projectId: "project_0123456789abcdef",
            configuredWorkspaceIds: ["SimulatorLife/AutoDev", "SimulatorLife/Linked"],
            repositoryIds: ["SimulatorLife/AutoDev"],
            checkouts: [
                {
                    checkoutId: "checkout_1111111111111111",
                    checkoutRoot: "/Users/example/AutoDev",
                    branch: "main",
                    identityKind: "git"
                },
                {
                    checkoutId: "checkout_2222222222222222",
                    checkoutRoot: "/Users/example/AutoDev-worktrees/feature",
                    branch: null,
                    identityKind: "git"
                }
            ]
        },
        {
            projectId: "project_3333333333333333",
            configuredWorkspaceIds: [],
            repositoryIds: [],
            checkouts: [
                {
                    checkoutId: "checkout_4444444444444444",
                    checkoutRoot: "/Users/example/notes",
                    branch: null,
                    identityKind: "directory"
                }
            ]
        }
    ]
};

function renderWorkspaces(catalog: ObservedProjectCatalog, catalogStatus: "valid" | "invalid" = "valid"): string {
    return renderToStaticMarkup(
        React.createElement(WorkspacesView, {
            workspaces: [],
            approvals: new Map(),
            revision: null,
            catalogStatus,
            ...(catalogStatus === "invalid" && {
                catalogFailure: {
                    title: "Workspace configuration is invalid",
                    code: "autodev_workspace_catalog_invalid",
                    message: "Workspace settings could not be read."
                }
            }),
            observedProjectCatalog: catalog
        })
    );
}

test("workspaces list keeps real checkout identity, branch and path without a separate project section", () => {
    const markup = renderWorkspaces(OBSERVED_CATALOG);
    assert.match(markup, /data-checkout-id="checkout_1111111111111111"/u);
    assert.match(markup, /data-checkout-id="checkout_2222222222222222"/u);
    assert.match(markup, /\/Users\/example\/AutoDev-worktrees\/feature/u);
    assert.match(markup, />main</u);
    assert.match(markup, />Detached</u);
    assert.match(markup, />No branch</u);
    assert.doesNotMatch(markup, /Projects Found|data-section="observed-projects"/u);
});

test("empty local projects are distinct from unreadable workspaces or local projects", () => {
    assert.match(renderWorkspaces({ readOnly: true, status: "available", projects: [] }), /No workspaces yet/u);
    for (const status of ["invalid", "unavailable"] as const) {
        const markup = renderWorkspaces({ readOnly: true, status, projects: [] });
        assert.match(markup, /Some workspaces may be missing/u);
        assert.doesNotMatch(markup, /No workspaces yet/u);
    }
});

test("local projects remain visible when configured settings cannot be read", () => {
    const markup = renderWorkspaces(OBSERVED_CATALOG, "invalid");
    assert.match(markup, /data-error-code="autodev_workspace_catalog_invalid"/u);
    assert.match(markup, /data-workspace-row="project_0123456789abcdef"/u);
    assert.match(markup, /Settings unavailable/u);
    assert.doesNotMatch(markup, /<form/u);
});

test("the Workspaces page passes the same catalog to the unified project projection", () => {
    const source = readFileSync(new URL("../app/workspaces/page.tsx", import.meta.url), "utf8");
    assert.match(source, /observedProjectCatalog: result\.data\.observedProjectCatalog/u);
    assert.match(source, /workspaceDisplayRows\(workspaces, result\.data\.observedProjectCatalog\)\.length/u);
});

function configuredWorkspace(id: string, localPath: string): ControlApiWorkspaceRecord {
    return {
        id,
        localPath,
        baseBranch: "main",
        enabled: true,
        agentRoles: null,
        configuration: { status: "configured" },
        runtime: { status: "not-observed" }
    };
}

test("observed-only projects appear in the main workspace table without controls", () => {
    const markup = renderToStaticMarkup(
        React.createElement(WorkspacesView, {
            workspaces: [],
            approvals: new Map(),
            revision: "a".repeat(64),
            catalogStatus: "valid",
            observedProjectCatalog: OBSERVED_CATALOG
        })
    );
    const mainTable = markup;
    assert.match(mainTable, /data-workspace-row="project_0123456789abcdef"/u);
    assert.match(mainTable, /SimulatorLife\/AutoDev/u);
    assert.match(mainTable, /2 checkouts/u);
    assert.match(mainTable, /workspace=project_0123456789abcdef/u);
    assert.match(mainTable, /Not configured/u);
    assert.match(mainTable, /data-workspace-requests="pending"/u);
    assert.doesNotMatch(mainTable, /<form/u);
    assert.doesNotMatch(mainTable, /href="\/workspaces\/SimulatorLife\/AutoDev"/u);
});

test("only verified physical identity links merge configured rows and preserve individual authority", () => {
    const configured = [
        configuredWorkspace("SimulatorLife/AutoDev", "/Users/example/AutoDev"),
        configuredWorkspace("SimulatorLife/Linked", "/Users/example/AutoDev-worktrees/feature"),
        configuredWorkspace("SimulatorLife/Near", "/other/AutoDev")
    ];
    const rows = workspaceDisplayRows(configured, OBSERVED_CATALOG);
    assert.equal(rows.length, 3);
    assert.deepEqual(
        rows[0]?.configured.map((workspace) => workspace.id),
        ["SimulatorLife/AutoDev", "SimulatorLife/Linked"]
    );
    assert.equal(rows[0]?.project?.checkouts.length, 2);
    assert.equal(rows[1]?.configured.length, 0);
    assert.equal(rows[2]?.project, null);
    const unavailable = workspaceDisplayRows(configured, { readOnly: true, status: "unavailable", projects: [] });
    assert.equal(unavailable.length, 3);
    assert.ok(unavailable.every((row) => row.project === null));

    const markup = renderToStaticMarkup(
        React.createElement(WorkspacesView, {
            workspaces: configured,
            approvals: new Map(),
            revision: "a".repeat(64),
            catalogStatus: "valid",
            observedProjectCatalog: OBSERVED_CATALOG
        })
    );
    assert.equal((markup.match(/data-workspace-row="project_0123456789abcdef"/gu) ?? []).length, 1);
    assert.match(markup, /data-workspace-configuration="SimulatorLife\/AutoDev"/u);
    assert.match(markup, /data-workspace-configuration="SimulatorLife\/Linked"/u);
    assert.match(markup, /data-workspace-row="SimulatorLife\/Near"/u);
});

test("ambiguous physical identity remains separate rather than promoting a remote label", () => {
    const first = OBSERVED_CATALOG.projects[0]!;
    const ambiguous: ObservedProjectCatalog = {
        readOnly: true,
        status: "available",
        projects: [first, { ...first, projectId: "project_aaaaaaaaaaaaaaaa" }]
    };
    const record = configuredWorkspace("SimulatorLife/AutoDev", first.checkouts[0]!.checkoutRoot);
    const rows = workspaceDisplayRows([record], ambiguous);
    assert.equal(rows.length, 3);
    assert.equal(rows[2]?.project, null);
    assert.ok(rows.slice(0, 2).every((row) => row.configured.length === 0));
});
