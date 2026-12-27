import type { ControlApiWorkspaceRecord, UsageWorkspaceRequestSource } from "@simulatorlife/autodev-core";
import React from "react";

import { LoadingSpinner } from "../../components/status/LoadingSpinner.ts";
import { NOT_OBSERVED_VALUE } from "../../components/status/StatusBadge.ts";
import { MUTED_META_CLASS, NUMERIC_VALUE_CLASS } from "../../components/ui/text-classes.ts";
import { configuredWorkspaceProjectIds, type ObservedProjectCatalog } from "../projects/observed-project-context.ts";

/**
What the Usage telemetry says about one workspace's logical requests.

The four readings are four different claims and the Console keeps them
apart:

- `observed` is a measured count, including a measured zero.
- `not-observed` is a source that answered but did not report this
  workspace: the request breakdown was never observed, or it was truncated
  before this workspace appeared in it.
- `unavailable` is a source that could not be reached or read at all.
- `pending` is a reading that has not been made yet: the surface is
  waiting for the answer and has none.

Collapsing `not-observed` into `observed` with a zero is the failure this
type exists to prevent: an unmeasured workspace would then look like a
quiet one. `pending` is kept apart for the same reason, and it is the
reason a zero is never rendered for a workspace whose number is on its
way: a zero is a measurement, and a number that has not arrived is not a
measurement of anything.
*/
export type WorkspaceRequestReading =
    | { readonly kind: "observed"; readonly count: number }
    | { readonly kind: "not-observed" }
    | { readonly kind: "unavailable" }
    | { readonly kind: "pending" };

/**
Each workspace's request reading, keyed by workspace id.
*/
export type WorkspaceRequestLookup = ReadonlyMap<string, WorkspaceRequestReading>;

const NOT_OBSERVED_REQUEST_KIND = "not-observed" as const;
const NOT_OBSERVED_REQUEST: WorkspaceRequestReading = { kind: NOT_OBSERVED_REQUEST_KIND };

/**
Resolve one workspace's logical-request count from the Usage breakdown.

A workspace that is absent from a *complete* breakdown made no requests in
the window, which is a measured zero and is reported as one. A workspace
absent from a *truncated* breakdown is simply not reported, and stays
unobserved -- the truncation is why the two cases are distinguished at all.

Requests that carried no workspace attribution belong to no workspace and
are not counted in any of them.
*/
function workspaceRequestReading(source: UsageWorkspaceRequestSource, projectId: string | null): WorkspaceRequestReading {
    if (source.kind !== "observed") return { kind: source.kind };
    if (projectId === null) return NOT_OBSERVED_REQUEST;
    const matching = source.breakdown.rows.filter((row) => row.workspace === projectId);
    if (matching.length > 0) {
        return {
            kind: "observed",
            count: matching.reduce((total, row) => total + row.count, 0)
        };
    }
    return source.breakdown.partial ? NOT_OBSERVED_REQUEST : { kind: "observed", count: 0 };
}

/**
Resolve each workspace's logical-request count from the Usage breakdown.

The breakdown is the whole-product one, read once for the page rather than
per workspace: one query answers every workspace, which is what keeps this
surface affordable.
*/
export function workspaceRequestLookup(
    source: UsageWorkspaceRequestSource,
    workspaces: readonly Pick<ControlApiWorkspaceRecord, "id" | "localPath">[],
    catalog: ObservedProjectCatalog
): WorkspaceRequestLookup {
    const readings = new Map<string, WorkspaceRequestReading>();
    const projectIds = configuredWorkspaceProjectIds(workspaces, catalog);
    for (const workspace of workspaces) {
        readings.set(workspace.id, workspaceRequestReading(source, projectIds.get(workspace.id) ?? null));
    }
    return readings;
}

/**
The rendered Requests value.

A count is rendered as a number, and everything else is rendered as the
reason there is no number: the source could not be read, it answered
without reporting this workspace, or the reading has not arrived yet. The
list row and the workspace detail render this same value, so the two
surfaces cannot drift into different vocabularies for the same fact.

The pending reading carries `aria-busy`, so assistive technology is told
that the cell is still being filled in. That is the difference between a
number that is on its way and a number that will never arrive, and it is
the difference the reader would otherwise have to guess at.
*/
export function workspaceRequestValue(reading: WorkspaceRequestReading | undefined): React.JSX.Element {
    if (reading === undefined || reading.kind === NOT_OBSERVED_REQUEST_KIND) {
        return React.createElement(
            "span",
            {
                className: MUTED_META_CLASS,
                "data-workspace-requests": NOT_OBSERVED_REQUEST_KIND
            },
            NOT_OBSERVED_VALUE
        );
    }
    if (reading.kind === "unavailable") {
        return React.createElement(
            "span",
            {
                className: MUTED_META_CLASS,
                "data-workspace-requests": "unavailable"
            },
            "Unavailable"
        );
    }
    if (reading.kind === "pending") {
        return React.createElement(LoadingSpinner, {
            label: "Loading request count",
            size: 14,
            dataAttributes: { "data-workspace-requests": "pending" }
        });
    }
    return React.createElement(
        "span",
        {
            className: NUMERIC_VALUE_CLASS,
            "data-workspace-requests": "observed"
        },
        String(reading.count)
    );
}
