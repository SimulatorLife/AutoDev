"use client";

import type { ControlApiLiveAgentCounts, WorkspaceRuntimeAvailability } from "@simulatorlife/autodev-core";
import React from "react";

import { runtimeLiveCounts } from "../../components/runtime-live/runtime-live-projection.ts";
import { useRuntimeLiveProjection } from "../../components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { NOT_OBSERVED_STATUS, StatusBadge } from "../../components/status/StatusBadge.ts";
import { workspaceAvailabilityBadgeLabel, workspaceAvailabilityBadgeVariant } from "./workspace-health.ts";

/**
The availability the Runtime's live projection gives one workspace.

The Runtime computes the same thing when it publishes the workspace
catalogue: an observed workspace has a measured count -- including zero,
which is an idle workspace and not a missing measurement -- and a Runtime
with no live-agent source observes nothing at all.
*/
function availabilityFromLiveAgents(liveAgents: ControlApiLiveAgentCounts | null, workspaceId: string): WorkspaceRuntimeAvailability {
    if (liveAgents === null) return { status: NOT_OBSERVED_STATUS };
    return { status: "observed", liveAgents: liveAgents.byWorkspace[workspaceId] ?? 0 };
}

export interface LiveWorkspaceAvailabilityBadgeProperties {
    readonly workspaceId: string;
    /**
    The availability the server rendered, used until the polled reading
    answers.
    */
    readonly initialAvailability: WorkspaceRuntimeAvailability;
}

/**
One workspace's runtime availability, read from the shared live projection.

The badge is the same badge the server rendered, with the same words: a
live count that changes vocabulary between the server's reading and the
browser's would be two claims about one fact.
*/
export function LiveWorkspaceAvailabilityBadge({ workspaceId, initialAvailability }: LiveWorkspaceAvailabilityBadgeProperties): React.JSX.Element {
    const reading = useRuntimeLiveProjection();
    const polled = runtimeLiveCounts(reading);
    const availability = polled === undefined ? initialAvailability : availabilityFromLiveAgents(polled, workspaceId);
    return React.createElement(StatusBadge, {
        status: workspaceAvailabilityBadgeVariant(availability),
        label: workspaceAvailabilityBadgeLabel(availability)
    });
}
