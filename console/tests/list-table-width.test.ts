import assert from "node:assert/strict";
import test from "node:test";

import type { AgentDefinition, ControlApiProviderRecord, ControlApiWorkspaceRecord, McpServerResource } from "@simulatorlife/autodev-core";
import { type ColumnDef } from "@tanstack/react-table";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { DataTable, type DataTableFeatures } from "../src/components/tables/DataTable.ts";
import { AgentsView } from "../src/features/agents/AgentsView.ts";
import { McpsView } from "../src/features/mcps/McpsView.ts";
import { providerQuotaView } from "../src/features/providers/ProviderQuota.ts";
import { providerColumns } from "../src/features/providers/ProviderTableColumns.ts";
import { WorkspacesView } from "../src/features/workspaces/WorkspacesView.ts";

/**
A list table has to fit the column it is given.

A table's width is the sum of its declared column weights, and the Console
gives a list table one content column. A budget larger than that column is
not a table that scrolls: it is a table whose last column is off the page,
with nothing at the right edge to say there was anything there.

That is not a hypothetical. Four of the Console's list tables declared a
budget larger than the column they were given -- the agents table by 98px,
the providers table by 122px, the MCPs table by 184px and the workspaces
table by 116px -- and the columns that fell off the right edge were the
MCPs column, the Agent Limits column and the Connection column. The
providers table's reasoning-effort selector, one of the three controls every
role carries, was only reachable by scrolling a table that gave no sign
there was anything to the right.

The budgets were larger than the room they were declared against, so the
scroll bought nothing. The same columns and the same values fit inside the
content column once the weights were measured against it, which is what the
numbers below are: each column's own content budget and its own header, not
a share of a total that was never reconciled with either.

The browser acceptance measures the same claim where it happens -- the width
a table is actually given -- and this test is the fast half: it fails in the
unit suite, with the number that has to change, instead of in a browser run
an hour later.
*/

/**
The content column a list table is given at a 1440px viewport.

The arithmetic is the shell's own: the navigation is 256px wide once the
viewport is at least 1280px (`w-64`), the page body has 32px of padding on
each side (`xl:p-8`), and the table's own region has a 1px border on each
side. 1440 - 256 - 64 - 2 = 1118.
*/
const CONTENT_COLUMN_AT_1440 = 1118;

interface Row {
    readonly id: string;
}

test("a table's declared width is the sum of its column weights", () => {
    // The number the acceptance measures is this number: the table tells the
    // browser how wide it wants to be, and the browser gives it that width or
    // the container's, whichever is larger.
    const columns: readonly ColumnDef<DataTableFeatures, Row>[] = [
        {
            id: "role",
            header: "Role",
            cell: ({ row: { original: row } }) => row.id,
            meta: { weight: 215 }
        },
        {
            id: "model",
            header: "Model",
            cell: ({ row: { original: row } }) => row.id,
            meta: { weight: 185 }
        },
        {
            id: "state",
            header: "State",
            cell: ({ row: { original: row } }) => row.id,
            meta: { weight: 147 }
        }
    ];
    const markup = renderToStaticMarkup(
        React.createElement(DataTable<Row>, {
            data: [{ id: "orchestrator" }],
            columns,
            keyExtractor: (row) => row.id,
            emptyMessage: "No rows."
        })
    );

    assert.match(markup, /min-width:\s*547px/u, "the table's minimum width is the sum of the column weights");
});

test("a column is never narrower than the longest word of its header", () => {
    const columns: readonly ColumnDef<DataTableFeatures, Row>[] = [
        { id: "compactions", header: "Compactions", cell: () => "0", meta: { weight: 70 } },
        { id: "waits", header: "Exhaustion waits", cell: () => "0", meta: { weight: 200 } }
    ];
    const markup = renderToStaticMarkup(
        React.createElement(DataTable<Row>, { data: [{ id: "row" }], columns, keyExtractor: (row) => row.id, emptyMessage: "No rows." })
    );
    // `COMPACTIONS` is 11 letters of up to 10px beside 32px of inset; the other column keeps its share.
    assert.match(markup, /min-width:\s*342px/u);
});

/**
The width a rendered table asks the browser for.

`DataTable` writes the sum of its column weights as the table's `min-width`
(the test above proves that). Reading it from the rendered view measures the
columns the view really builds -- including the default weight a column gets
when it declares none -- rather than the text of the file that declares them,
so moving or reformatting a column list cannot break or blind this check.
*/
function declaredWidth(markup: string): number {
    const widths = Array.from(markup.matchAll(/min-width:\s*(\d+)px/gu), (match) => Number(match[1]));
    assert.equal(widths.length, 1, "expected the view to render exactly one list table");
    return widths[0] ?? NaN;
}

const NO_CONVERGENCE = {
    convergence: "not-observed" as const,
    desiredGeneration: null,
    observedGeneration: null,
    lastApplyAt: null,
    lastObservationAt: null,
    lastError: null,
    explanation: "Unknown."
};

const AGENT: AgentDefinition = {
    id: "orchestrator",
    role: "orchestrator",
    kind: "orchestrator",
    readOnly: false,
    configured: true,
    valid: null,
    status: "configured",
    convergence: "not-observed",
    enablement: { kind: "observed", enabled: true, mutable: true, revision: "agent-revision-1" },
    primaryModel: "autodev/orchestrator",
    models: ["autodev/orchestrator"],
    providers: ["codex"],
    tools: [],
    toolNames: []
};

const PROVIDER: ControlApiProviderRecord = {
    id: "codex",
    links: { usage: null, documentation: null },
    route: null,
    credential: { envKey: null, configured: false },
    disabled: false,
    roles: {
        orchestrator: { priority: "disabled", model: null, mutable: false, convergence: NO_CONVERGENCE },
        subagent: { priority: "disabled", model: null, mutable: false, convergence: NO_CONVERGENCE }
    },
    agentLimits: null,
    unsettledAgentTurns: 0,
    agentModels: [],
    models: [],
    priorities: [],
    orchestratorReasoningEffort: null,
    health: {
        cooldown: null,
        failureStreak: 0,
        probeFailureStreak: 0,
        lastCheck: null,
        inFlightRequests: 0,
        attempts: 0,
        successes: 0,
        failures: 0,
        lastSuccessAt: null,
        lastFailure: null
    },
    reconciliation: { status: NO_CONVERGENCE, history: [] }
};

const MCP_SERVER: McpServerResource = {
    name: "commands",
    enabled: true,
    transport: "stdio",
    targetOverrides: [],
    declared: true,
    roles: ["worker"]
};

const WORKSPACE: ControlApiWorkspaceRecord = {
    id: "SimulatorLife/AutoDev",
    baseBranch: "main",
    enabled: true,
    agentRoles: null,
    configuration: { status: "configured" },
    runtime: { status: "not-observed" }
};

const UNAVAILABLE = { status: "unavailable", message: "Unknown." } as const;

const VIEWS: readonly { readonly name: string; readonly render: () => React.ReactElement }[] = [
    {
        name: "the agents table",
        render: () => React.createElement(AgentsView, { agents: [AGENT], executionContractObserved: true })
    },
    {
        name: "the providers table",
        render: () =>
            React.createElement(DataTable<ControlApiProviderRecord>, {
                data: [PROVIDER],
                columns: providerColumns("/providers", null, UNAVAILABLE, UNAVAILABLE, providerQuotaView(null)),
                keyExtractor: (provider) => provider.id,
                emptyMessage: "No providers."
            })
    },
    {
        name: "the MCPs table",
        render: () => React.createElement(McpsView, { servers: [MCP_SERVER], runtime: null, sourceValidity: true, validationIssues: [] })
    },
    {
        name: "the workspaces table",
        render: () =>
            React.createElement(WorkspacesView, {
                workspaces: [WORKSPACE],
                approvals: new Map(),
                revision: "a".repeat(64),
                catalogStatus: "valid",
                observedProjectCatalog: { readOnly: true, status: "available", projects: [] }
            })
    }
];

for (const view of VIEWS) {
    test(`${view.name} declares a budget that fits the content column`, () => {
        const total = declaredWidth(renderToStaticMarkup(view.render()));

        assert.ok(
            total <= CONTENT_COLUMN_AT_1440,
            `${view.name} declares a budget of ${String(total)}px against a ` +
                `${String(CONTENT_COLUMN_AT_1440)}px content column, so its last column ` +
                "is off the page. Narrow a column that has slack, or narrow the content " +
                "it does not need."
        );
    });
}
