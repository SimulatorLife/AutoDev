import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { type ObservedProjectCatalog, ObservedProjectsSection } from "../src/features/workspaces/ObservedProjectsSection.ts";
import { WorkspacesView } from "../src/features/workspaces/WorkspacesView.ts";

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

function renderSection(catalog: ObservedProjectCatalog): string {
    return renderToStaticMarkup(React.createElement(ObservedProjectsSection, { catalog }));
}

/**
The section on its own, without the rest of the page around it.
*/
function sectionOf(markup: string): string {
    const start = markup.indexOf('data-section="observed-projects"');
    assert.notEqual(start, -1, "the observed projects section must be rendered");
    return markup.slice(start);
}

test("configured project label is distinct from the observed aliases and individual checkout remotes", () => {
    const first = OBSERVED_CATALOG.projects[0]!;
    const markup = renderSection({
        ...OBSERVED_CATALOG,
        projects: [
            {
                ...first,
                configuredRepositoryId: "SimulatorLife/AutoDev",
                repositoryIds: ["fork/project", "SimulatorLife/AutoDev"],
                checkouts: first.checkouts.map((checkout, index) => ({
                    ...checkout,
                    remoteRepositoryId: index === 0 ? "SimulatorLife/AutoDev" : "fork/project"
                }))
            }
        ]
    });
    assert.match(markup, /data-configured-repository="SimulatorLife\/AutoDev"/u);
    assert.match(markup, /data-observed-project-repositories="fork\/project, SimulatorLife\/AutoDev"/u);
    assert.match(markup, /data-observed-checkout-remote="SimulatorLife\/AutoDev"/u);
    assert.match(markup, /data-observed-checkout-remote="fork\/project"/u);
});

test("one logical project is shown with the exact checkout instances that belong to it", () => {
    const markup = renderSection(OBSERVED_CATALOG);

    // The project is the grouping: its identity is stated once, and its
    // checkouts are shown under it rather than as projects of their own.
    assert.match(markup, /data-observed-project="project_0123456789abcdef"/u);
    assert.match(markup, /data-observed-project-repositories="SimulatorLife\/AutoDev"/u);

    // Both of the project's checkouts are shown, each with its own root.
    assert.match(markup, /data-observed-checkout="checkout_1111111111111111"/u);
    assert.match(markup, /data-observed-checkout="checkout_2222222222222222"/u);
    assert.match(markup, /\/Users\/example\/AutoDev/u);
    assert.match(markup, /\/Users\/example\/AutoDev-worktrees\/feature/u);

    // A checkout on a branch says which branch, and a checkout with no
    // branch is detached: those are different claims about the same field.
    assert.match(markup, /data-observed-checkout-branch="main"/u);
    assert.match(markup, /data-observed-checkout-branch="Detached"/u);

    // The identity kind is shown as it was observed.
    assert.match(markup, /data-observed-checkout-identity="git"/u);
    assert.match(markup, /data-observed-checkout-identity="directory"/u);

    // A directory that is not a repository has no branch, and saying it is
    // detached would claim a repository state it does not have.
    assert.match(markup, /data-observed-checkout-branch="No branch"/u);
});

test("the observed projects are read-only", () => {
    const markup = sectionOf(renderSection(OBSERVED_CATALOG));

    assert.doesNotMatch(markup, /<button/u, "the observed catalogue offers no control");
    assert.doesNotMatch(markup, /<input/u, "the observed catalogue offers no control");
    assert.doesNotMatch(markup, /<form/u, "the observed catalogue is not edited");
    assert.match(markup, /Read-only/u);
});

test("an observed catalogue that is available and empty is empty, not missing", () => {
    const markup = renderSection({ readOnly: true, status: "available", projects: [] });

    assert.match(markup, /data-observed-project-state="empty"/u);
    assert.match(markup, /No projects have been observed on this machine yet\./u);
    assert.doesNotMatch(markup, /data-observed-project="/u, "an empty catalogue names no project");
});

test("an invalid observed catalogue says it is invalid and shows no project", () => {
    const markup = renderSection({ readOnly: true, status: "invalid", projects: [] });

    assert.match(markup, /data-observed-project-state="invalid"/u);
    assert.match(markup, /The observed project catalogue is invalid/u);
    assert.doesNotMatch(markup, /data-observed-project="/u, "an invalid catalogue names no project");
    assert.doesNotMatch(markup, /data-observed-project-state="empty"/u, "an invalid catalogue is not an empty one");
});

test("an unavailable observed catalogue says it is unavailable and shows no project", () => {
    const markup = renderSection({ readOnly: true, status: "unavailable", projects: [] });

    assert.match(markup, /data-observed-project-state="unavailable"/u);
    assert.match(markup, /The observed project catalogue is unavailable/u);
    assert.doesNotMatch(markup, /data-observed-project="/u, "an unavailable catalogue names no project");
});

test("the observed projects stay visible when the operator catalogue is invalid", () => {
    const markup = renderToStaticMarkup(
        React.createElement(WorkspacesView, {
            workspaces: [],
            approvals: new Map(),
            revision: null,
            catalogStatus: "invalid",
            catalogFailure: {
                title: "Workspace configuration is invalid",
                code: "autodev_workspace_catalog_invalid",
                message: "The workspace source could not be validated; no workspace count is inferred."
            },
            observedProjectCatalog: OBSERVED_CATALOG
        })
    );

    // The configured catalogue's own failure is shown...
    assert.match(markup, /data-error-code="autodev_workspace_catalog_invalid"/u);
    assert.doesNotMatch(markup, /Configured Workspaces/u, "a catalogue nobody read is not shown as an empty catalogue");

    // ...and the observed projects are still there, because an invalid
    // configuration is a fact about the configuration and not about what
    // was observed on this machine.
    assert.match(markup, /data-section="observed-projects"/u);
    assert.match(markup, /data-observed-project="project_0123456789abcdef"/u);
});

test("the observed projects are rendered beside a valid operator catalogue too", () => {
    const markup = renderToStaticMarkup(
        React.createElement(WorkspacesView, {
            workspaces: [],
            approvals: new Map(),
            revision: null,
            catalogStatus: "valid",
            observedProjectCatalog: OBSERVED_CATALOG
        })
    );

    assert.match(markup, /Configured Workspaces/u);
    assert.match(markup, /data-section="observed-projects"/u);
    assert.match(markup, /data-observed-project="project_0123456789abcdef"/u);
});

test("the Workspaces page hands the observed catalogue to the view", () => {
    // The page is a Next route, so it cannot be rendered by the test runner;
    // what the page owns is the wiring, and this is the wiring.
    const source = readFileSync(new URL("../app/workspaces/page.tsx", import.meta.url), "utf8");

    assert.match(
        source,
        /observedProjectCatalog: result\.data\.observedProjectCatalog/u,
        "the page must hand the observed catalogue it read to the view"
    );
    assert.doesNotMatch(
        source,
        /if \(result\.data\.catalogStatus !== "valid"\) \{\s*return/u,
        "an invalid configured catalogue must not end the page before the observed projects are rendered"
    );
});
