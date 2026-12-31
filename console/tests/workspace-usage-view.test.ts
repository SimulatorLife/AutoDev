import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { USAGE_API_SCHEMA, type UsageWorkspaceRequestSource } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { UsageTelemetryState } from "../src/features/usage/use-usage-telemetry.ts";
import { projectRequestLookup, type WorkspaceRequestLookup, workspaceRequestValue } from "../src/features/workspaces/workspace-usage.ts";
import { WorkspaceDetailView } from "../src/features/workspaces/WorkspaceDetailView.ts";
import { WorkspaceRequestCell, WorkspaceRequestTelemetryProvider } from "../src/features/workspaces/WorkspaceRequestTelemetry.ts";
import { WorkspacesView } from "../src/features/workspaces/WorkspacesView.ts";
import { configuredWorkspaceProjectIds } from "../src/lib/observed-project-context.ts";

const WORKSPACE_ID = "SimulatorLife/FixtureGame";
const OTHER_WORKSPACE_ID = "SimulatorLife/OtherGame";
const PROJECT_ID = "project_fixture_0123456789abcdef";
const OTHER_PROJECT_ID = "project_other_0123456789abcdef";
const WORKSPACE_ROOT = "/workspaces/fixture";

const REQUEST_WORKSPACES = [
    { id: WORKSPACE_ID, localPath: WORKSPACE_ROOT },
    { id: OTHER_WORKSPACE_ID, localPath: "/workspaces/other" }
] as const;

const OBSERVED_PROJECT_CATALOG = {
    readOnly: true,
    status: "available",
    projects: [
        {
            projectId: PROJECT_ID,
            configuredWorkspaceIds: [WORKSPACE_ID],
            repositoryIds: ["SimulatorLife/RemoteFixture"],
            checkouts: [
                {
                    checkoutId: "checkout_fixture_0123456789abcdef",
                    checkoutRoot: WORKSPACE_ROOT,
                    branch: "main",
                    identityKind: "git"
                }
            ]
        },
        {
            projectId: OTHER_PROJECT_ID,
            configuredWorkspaceIds: [OTHER_WORKSPACE_ID],
            repositoryIds: [],
            checkouts: [
                {
                    checkoutId: "checkout_other_0123456789abcdef",
                    checkoutRoot: "/workspaces/other",
                    branch: "main",
                    identityKind: "git"
                }
            ]
        }
    ]
} as const;

type ObservedWorkspaceRequestBreakdown = Extract<UsageWorkspaceRequestSource, { readonly kind: "observed" }>["breakdown"];

function breakdown(rows: ObservedWorkspaceRequestBreakdown["rows"], isPartial = false): ObservedWorkspaceRequestBreakdown {
    return { rows, partial: isPartial };
}

function lookup(source: Parameters<typeof projectRequestLookup>[0]): WorkspaceRequestLookup {
    return projectRequestLookup(source, configuredWorkspaceProjectIds(REQUEST_WORKSPACES, OBSERVED_PROJECT_CATALOG));
}

/**
The telemetry answer the browser holds.

The island reads the breakdown in the browser, so the answer it holds is
the payload the endpoint answers with, and the readings it resolves are
the rows' own.
*/
function renderRequestRows(initialState: UsageTelemetryState): string {
    const cells = React.createElement(React.Fragment, null, [
        React.createElement(WorkspaceRequestCell, { key: WORKSPACE_ID, workspaceId: WORKSPACE_ID }),
        React.createElement(WorkspaceRequestCell, { key: OTHER_WORKSPACE_ID, workspaceId: OTHER_WORKSPACE_ID })
    ]);
    const rows = React.createElement(WorkspaceRequestTelemetryProvider, {
        projectTargets: [...configuredWorkspaceProjectIds(REQUEST_WORKSPACES, OBSERVED_PROJECT_CATALOG)],
        initialState,
        children: cells
    });
    return renderToStaticMarkup(rows);
}

function readyTelemetry(source: Parameters<typeof projectRequestLookup>[0]): string {
    return renderRequestRows({
        status: "ready",
        payload: {
            schema: USAGE_API_SCHEMA,
            scope: "workspace-requests",
            source
        }
    });
}

function renderWorkspaces(): string {
    return renderToStaticMarkup(
        React.createElement(WorkspacesView, {
            workspaces: [
                {
                    id: WORKSPACE_ID,
                    baseBranch: "main",
                    enabled: true,
                    agentRoles: null,
                    configuration: { status: "configured" },
                    runtime: { status: "not-observed" }
                },
                {
                    id: OTHER_WORKSPACE_ID,
                    baseBranch: "main",
                    enabled: true,
                    agentRoles: null,
                    configuration: { status: "configured" },
                    runtime: { status: "not-observed" }
                }
            ],
            approvals: new Map(),
            revision: "a".repeat(64),
            catalogStatus: "valid",
            observedProjectCatalog: { readOnly: true, status: "available", projects: [] }
        })
    );
}

test("a configured workspace receives requests only through its exact observed checkout root", () => {
    const readings = lookup({
        kind: "observed",
        breakdown: breakdown([{ workspace: PROJECT_ID, count: 7 }])
    });

    assert.deepEqual(readings.get(WORKSPACE_ID), {
        kind: "observed",
        count: 7
    });
});

test("a configured workspace mapped by its exact checkout root is a measured zero when absent from a complete breakdown", () => {
    // The breakdown lists every workspace that made a request, so a complete
    // breakdown that omits one is evidence that it made none. Reporting it as
    // unobserved would hide a real measurement; reporting it as unavailable
    // would claim the source failed.
    const readings = lookup({
        kind: "observed",
        breakdown: breakdown([{ workspace: PROJECT_ID, count: 7 }])
    });

    assert.deepEqual(readings.get(OTHER_WORKSPACE_ID), {
        kind: "observed",
        count: 0
    });
});

test("a workspace absent from a truncated breakdown stays unobserved", () => {
    // The source's own row limit truncated the breakdown, so a workspace that
    // is not in it was not reported -- it may have made requests that the limit
    // cut off. Reading it as zero would report a measurement nobody made.
    const readings = lookup({
        kind: "observed",
        breakdown: breakdown([{ workspace: PROJECT_ID, count: 7 }], true)
    });

    assert.deepEqual(readings.get(OTHER_WORKSPACE_ID), {
        kind: "not-observed"
    });
    assert.deepEqual(readings.get(WORKSPACE_ID), {
        kind: "observed",
        count: 7
    });
});

test("requests without workspace attribution are counted in no workspace", () => {
    const readings = lookup({
        kind: "observed",
        breakdown: breakdown([
            { workspace: PROJECT_ID, count: 7 },
            { workspace: null, count: 3 }
        ])
    });

    assert.deepEqual(readings.get(WORKSPACE_ID), {
        kind: "observed",
        count: 7
    });
    assert.deepEqual(readings.get(OTHER_WORKSPACE_ID), {
        kind: "observed",
        count: 0
    });
});

test("an unread source is unavailable, not an observed absence", () => {
    const readings = lookup({ kind: "unavailable" });

    assert.deepEqual(readings.get(WORKSPACE_ID), { kind: "unavailable" });
    assert.deepEqual(readings.get(OTHER_WORKSPACE_ID), { kind: "unavailable" });
});

test("a source that read but reported no breakdown is not observed", () => {
    const readings = lookup({ kind: "not-observed" });

    assert.deepEqual(readings.get(WORKSPACE_ID), { kind: "not-observed" });
    assert.deepEqual(readings.get(OTHER_WORKSPACE_ID), { kind: "not-observed" });
});

test("the Requests cell renders the count and the two kinds of absence", () => {
    const observed = renderToStaticMarkup(workspaceRequestValue({ kind: "observed", count: 7 }));
    assert.match(observed, /data-workspace-requests="observed"/u);
    assert.match(observed, />7</u);

    const unavailable = renderToStaticMarkup(workspaceRequestValue({ kind: "unavailable" }));
    assert.match(unavailable, /data-workspace-requests="unavailable"/u);
    assert.match(unavailable, />Unavailable</u);

    const notObserved = renderToStaticMarkup(workspaceRequestValue({ kind: "not-observed" }));
    assert.match(notObserved, /data-workspace-requests="not-observed"/u);
    assert.match(notObserved, />Unknown</u);
});

test("a reading that has not arrived is pending, and pending is not zero", () => {
    // The read happens in the browser, so the cell has a state in which it has
    // no number yet. That state is its own state: rendering it as a zero would
    // report a measurement of no requests that nobody made.
    const pending = renderToStaticMarkup(workspaceRequestValue({ kind: "pending" }));

    assert.match(pending, /data-workspace-requests="pending"/u);
    assert.match(pending, /aria-busy="true"/u);
    assert.doesNotMatch(pending, />0</u);
});

test("the rows are pending until the breakdown arrives", () => {
    const pending = renderRequestRows({ status: "pending" });

    assert.equal((pending.match(/data-workspace-requests="pending"/gu) ?? []).length, 2);
    assert.match(pending, /aria-busy="true"/u);
    assert.doesNotMatch(pending, />0</u);
});

test("a read that failed leaves every row unavailable, not empty", () => {
    // A source the Console could not read is a source that reported nothing.
    // The rows must say so rather than render a zero.
    const unavailable = renderRequestRows({ status: "unavailable" });

    assert.equal((unavailable.match(/data-workspace-requests="unavailable"/gu) ?? []).length, 2);
    assert.doesNotMatch(unavailable, />0</u);
});

test("the breakdown the endpoint answered with resolves every row", () => {
    const markup = readyTelemetry({
        kind: "observed",
        breakdown: breakdown([{ workspace: PROJECT_ID, count: 7 }])
    });

    assert.equal((markup.match(/data-workspace-requests="observed"/gu) ?? []).length, 2);
    assert.match(markup, />7</u);
    assert.match(markup, />0</u);
});

test("the list renders the pending state until the answer arrives", () => {
    const markup = renderWorkspaces();

    // The page's own content is not waiting on the telemetry read, so the rows
    // are on screen with their numbers still to come.
    assert.match(markup, /data-workspace-requests="pending"/u);
    assert.match(markup, /aria-busy="true"/u);
    assert.doesNotMatch(markup, /data-workspace-requests="observed"/u, "a row renders no measurement before the measurement arrives");
});

test("the workspaces page does not await a Usage read", () => {
    // The page's own subject is the workspace catalogue, and the catalogue is
    // answered in milliseconds while the Usage telemetry read is answered in
    // minutes. The read belongs to the browser, and a page that awaited it
    // would hold every navigation to /workspaces for the length of a telemetry
    // fan-out.
    const source = readFileSync(new URL("../app/workspaces/page.tsx", import.meta.url), "utf8");

    assert.doesNotMatch(
        source,
        /readWorkspaceRequest|loadOpenLITUsage|readUsageTelemetry/u,
        "the page starts a Usage read the navigation then waits for"
    );
});

test("the workspace detail page does not await a Usage read", () => {
    const source = readFileSync(new URL("../app/workspaces/[owner]/[repository]/page.tsx", import.meta.url), "utf8");

    assert.doesNotMatch(
        source,
        /readWorkspaceRequest|loadOpenLITUsage|readUsageTelemetry/u,
        "the page starts a Usage read the navigation then waits for"
    );
});

test("a near path, same basename, or remote repository ID does not map request counts", () => {
    const source = {
        kind: "observed" as const,
        breakdown: breakdown([{ workspace: PROJECT_ID, count: 7 }])
    };
    const nonmatchingWorkspaces = [
        { id: WORKSPACE_ID, localPath: `${WORKSPACE_ROOT}/` },
        { id: OTHER_WORKSPACE_ID, localPath: "/other/fixture" },
        { id: "SimulatorLife/RemoteFixture" }
    ];
    const unmappedCatalog = {
        ...OBSERVED_PROJECT_CATALOG,
        projects: OBSERVED_PROJECT_CATALOG.projects.map((project) => ({ ...project, configuredWorkspaceIds: [] }))
    };
    const readings = projectRequestLookup(source, configuredWorkspaceProjectIds(nonmatchingWorkspaces, unmappedCatalog));

    assert.deepEqual(readings.get(WORKSPACE_ID), { kind: "not-observed" });
    assert.deepEqual(readings.get(OTHER_WORKSPACE_ID), { kind: "not-observed" });
    assert.deepEqual(readings.get("SimulatorLife/RemoteFixture"), { kind: "not-observed" });
});

test("historical repository labels are not reassigned to physical projects", () => {
    const readings = lookup({
        kind: "observed",
        breakdown: breakdown([
            { workspace: WORKSPACE_ID, count: 50 },
            { workspace: PROJECT_ID, count: 7 }
        ])
    });
    assert.deepEqual(readings.get(WORKSPACE_ID), { kind: "observed", count: 7 });
});

function renderDetail(): string {
    return renderToStaticMarkup(
        React.createElement(WorkspaceDetailView, {
            workspace: {
                id: WORKSPACE_ID,
                localPath: WORKSPACE_ROOT,
                baseBranch: "main",
                enabled: true,
                agentRoles: null,
                configuration: { status: "configured" },
                runtime: { status: "not-observed" }
            },
            observedProjectCatalog: OBSERVED_PROJECT_CATALOG,
            playtestingGrant: null
        })
    );
}

test("the workspace detail shows the same aggregate usage the list shows", () => {
    const markup = renderDetail();

    // The detail renders the value the list renders, from the same reading, so
    // the two surfaces cannot drift into different vocabularies for the same
    // fact.
    assert.match(markup, /Requests \(24h\)/u);
    assert.match(markup, /data-workspace-requests="pending"/u);
});

test("the workspace detail nests its sections as h3 headings under the workspace h2", () => {
    const markup = renderDetail();

    assert.match(markup, new RegExp(`<h2[^>]*>${WORKSPACE_ID}</h2>`, "u"));
    assert.match(markup, /<h3[^>]*>Configuration<\/h3>/u);
    assert.doesNotMatch(markup, /<h2[^>]*>Configuration<\/h2>/u);
    assert.match(markup, /<h3[^>]*>Playtesting grant<\/h3>/u);
    assert.doesNotMatch(markup, /<h2[^>]*>Playtesting grant<\/h2>/u);
});

test("observed-only project rows consume their exact physical request count", () => {
    const targets = new Map([
        [PROJECT_ID, PROJECT_ID],
        [OTHER_PROJECT_ID, OTHER_PROJECT_ID]
    ]);
    const readings = projectRequestLookup(
        {
            kind: "observed",
            breakdown: breakdown(
                [
                    { workspace: PROJECT_ID, count: 7 },
                    { workspace: WORKSPACE_ID, count: 50 }
                ],
                true
            )
        },
        targets
    );
    assert.deepEqual(readings.get(PROJECT_ID), { kind: "observed", count: 7 });
    assert.deepEqual(readings.get(OTHER_PROJECT_ID), { kind: "not-observed" });
});
