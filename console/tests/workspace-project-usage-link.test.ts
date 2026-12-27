import assert from "node:assert/strict";
import test from "node:test";

import type { ControlApiWorkspaceRecord } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ObservedProjectCatalog } from "../src/features/projects/observed-project-context.ts";
import { WorkspaceDetailView } from "../src/features/workspaces/WorkspaceDetailView.ts";

const WORKSPACE_ID = "owner/repository";
const PROJECT_ID = `project-${"a".repeat(64)}`;
const OTHER_PROJECT_ID = `project-${"b".repeat(64)}`;
const PRIMARY = "/workspaces/project";
const LINKED = "/workspaces/project-feature";

const CATALOG: ObservedProjectCatalog = {
    readOnly: true,
    status: "available",
    projects: [
        {
            projectId: PROJECT_ID,
            repositoryIds: [WORKSPACE_ID],
            checkouts: [
                { checkoutId: `checkout-${"1".repeat(64)}`, checkoutRoot: PRIMARY, branch: "main", identityKind: "git" },
                { checkoutId: `checkout-${"2".repeat(64)}`, checkoutRoot: LINKED, branch: "feature", identityKind: "git" }
            ]
        },
        {
            projectId: OTHER_PROJECT_ID,
            // Equal remote metadata is not equivalent physical identity.
            repositoryIds: [WORKSPACE_ID],
            checkouts: [{ checkoutId: `checkout-${"3".repeat(64)}`, checkoutRoot: "/unrelated/project", branch: "main", identityKind: "git" }]
        }
    ]
};

function renderDetail(localPath: string | undefined, catalog: ObservedProjectCatalog = CATALOG): string {
    const workspace: ControlApiWorkspaceRecord = {
        id: WORKSPACE_ID,
        ...(localPath !== undefined && { localPath }),
        baseBranch: "main",
        enabled: true,
        agentRoles: null,
        configuration: { status: "configured" },
        runtime: { status: "not-observed" }
    };
    return renderToStaticMarkup(React.createElement(WorkspaceDetailView, { workspace, observedProjectCatalog: catalog }));
}

test("workspace usage links select the physical project shared by its exact linked checkouts", () => {
    for (const checkout of [PRIMARY, LINKED]) {
        const markup = renderDetail(checkout);
        assert.ok(markup.includes(`href="/usage?range=24H&amp;workspace=${PROJECT_ID}"`));
        assert.doesNotMatch(markup, /workspace=owner%2Frepository/u);
        assert.doesNotMatch(markup, new RegExp(OTHER_PROJECT_ID, "u"));
    }
    const unrelated = renderDetail("/unrelated/project");
    assert.ok(unrelated.includes(`href="/usage?range=24H&amp;workspace=${OTHER_PROJECT_ID}"`));
    assert.doesNotMatch(unrelated, new RegExp(PROJECT_ID, "u"));
});

test("unverified, unavailable, or ambiguous projects offer only explicitly unscoped Usage", () => {
    const ambiguous: ObservedProjectCatalog = {
        ...CATALOG,
        projects: [
            CATALOG.projects[0]!,
            {
                ...CATALOG.projects[1]!,
                checkouts: [{ checkoutId: `checkout-${"4".repeat(64)}`, checkoutRoot: LINKED, branch: null, identityKind: "directory" }]
            }
        ]
    };

    for (const [localPath, catalog] of [
        [undefined, CATALOG],
        ["/other/project", CATALOG],
        [`${PRIMARY}/`, CATALOG],
        [LINKED, { readOnly: true, status: "unavailable", projects: [] }],
        [LINKED, { readOnly: true, status: "invalid", projects: [] }],
        [LINKED, ambiguous]
    ] as const) {
        const markup = renderDetail(localPath, catalog);
        assert.ok(markup.includes('href="/usage?range=24H"'));
        assert.match(markup, /View all usage &amp; changes/u);
        assert.match(markup, /No exact observed project mapping for this workspace\./u);
        assert.doesNotMatch(markup, /href="\/usage\?range=24H&amp;workspace=/u);
    }
});
