import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import type { ControlApiWorkspaceRecord, ReconciliationView } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { WorkspaceDetailView } from "../src/features/workspaces/WorkspaceDetailView.ts";
import { WorkspacesView } from "../src/features/workspaces/WorkspacesView.ts";

/**
The canonical workspace catalog publishes the shared desired-vs-actual view.

Every other canonical source in the Control API reports convergence with a
write: the operator is told whether the runtime holds what was written, or
whether it has not observed it yet. The workspace catalog was the one
canonical write that did not, so a saved configuration looked the same as a
configuration the runtime had actually picked up.

These tests hold the two surfaces that edit the catalog to that contract:
the list and the workspace's own page both render the Runtime's verdict
rather than deciding one of their own.
*/

const WORKSPACE_ID = "SimulatorLife/AutoDev";

function workspace(): ControlApiWorkspaceRecord {
    return {
        id: WORKSPACE_ID,
        baseBranch: "main",
        enabled: true,
        agentRoles: null,
        configuration: { status: "configured" },
        runtime: { status: "not-observed" }
    } as ControlApiWorkspaceRecord;
}

function reconciliation(convergence: "converged" | "pending" | "error" | "not-observed"): ReconciliationView {
    return {
        status: {
            convergence,
            desiredGeneration: "a".repeat(64),
            observedGeneration: convergence === "converged" ? "a".repeat(64) : null,
            lastApplyAt: "2026-10-07T00:00:00Z",
            lastObservationAt: convergence === "converged" ? "2026-10-07T00:00:05Z" : null,
            lastError: null,
            explanation: "The canonical catalog matches the desired state."
        },
        history: []
    };
}

test("the workspaces list mentions its settings only when they need attention", () => {
    const render = (convergence: "converged" | "pending"): string =>
        renderToStaticMarkup(
            React.createElement(WorkspacesView, {
                workspaces: [workspace()],
                approvals: new Map(),
                revision: "a".repeat(64),
                catalogStatus: "valid",
                observedProjectCatalog: { readOnly: true, status: "available", projects: [] },
                reconciliation: reconciliation(convergence)
            })
        );

    assert.doesNotMatch(render("converged"), /data-feature="reconciliation"/u);
    const differing = render("pending");
    assert.match(differing, /data-feature="reconciliation"/u);
    assert.match(differing, />Settings differ</u);
});

test("an empty workspace list uses concise copy under its heading", () => {
    const markup = renderToStaticMarkup(
        React.createElement(WorkspacesView, {
            workspaces: [],
            approvals: new Map(),
            revision: "a".repeat(64),
            catalogStatus: "valid",
            observedProjectCatalog: { readOnly: true, status: "available", projects: [] }
        })
    );

    assert.match(markup, /Configured Workspaces/u);
    assert.match(markup, /No workspaces are configured\./u);
});

test("a catalog the runtime has not observed is not rendered as converged", () => {
    const markup = renderToStaticMarkup(
        React.createElement(WorkspacesView, {
            workspaces: [workspace()],
            approvals: new Map(),
            revision: "a".repeat(64),
            catalogStatus: "valid",
            observedProjectCatalog: { readOnly: true, status: "available", projects: [] },
            reconciliation: reconciliation("not-observed")
        })
    );

    assert.match(markup, /data-feature="reconciliation"/u);
    assert.doesNotMatch(markup, />Up to date</u, "an unread catalog must not read as up to date");
});

test("the workspace's own page always says whether its settings are in use", () => {
    const markup = renderToStaticMarkup(
        React.createElement(WorkspaceDetailView, {
            workspace: workspace(),
            revision: "a".repeat(64),
            catalogStatus: "valid",
            reconciliation: reconciliation("converged")
        })
    );

    assert.match(markup, /data-feature="reconciliation"/u);
    assert.match(markup, />Up to date</u);
});

test("a surface with no reconciliation renders no panel rather than an empty one", () => {
    const markup = renderToStaticMarkup(
        React.createElement(WorkspacesView, {
            workspaces: [workspace()],
            approvals: new Map(),
            revision: "a".repeat(64),
            catalogStatus: "valid",
            observedProjectCatalog: { readOnly: true, status: "available", projects: [] }
        })
    );

    assert.doesNotMatch(markup, /data-feature="reconciliation"/u, "no reconciliation means no panel, not a panel with nothing in it");
});

test("the Workspaces pages mount the shared live projection provider", () => {
    // The live availability badge reads the projection seeded by the page's
    // shared provider and updated by the browser poll.
    for (const relativePath of [join("app", "workspaces", "page.tsx"), join("app", "workspaces", "[owner]", "[repository]", "page.tsx")]) {
        const source = readFileSync(join(import.meta.dirname, "..", relativePath), "utf8");
        assert.match(source, /RuntimeLiveProjectionProvider/u, `${relativePath} mounts the shared live projection provider`);
    }
});
