"use client";

import { workspaceAvailabilityForIdentity, type WorkspaceRuntimeAvailability } from "@simulatorlife/autodev-core";
import React from "react";

import { runtimeLiveCounts } from "../../components/runtime-live/runtime-live-projection.ts";
import { useRuntimeLiveProjection } from "../../components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { StatusBadge } from "../../components/status/StatusBadge.ts";
import { workspaceAvailabilityBadgeLabel, workspaceAvailabilityBadgeVariant } from "./workspace-health.ts";

export interface LiveWorkspaceAvailabilityBadgeProperties {
    readonly workspaceId: string;
    /**
    The availability the server rendered, used until the polled reading
    answers.
    */
    readonly initialAvailability: WorkspaceRuntimeAvailability;
    /**
    Physical project IDs require an explicit count; older activity may use a configured workspace ID.
    */
    readonly requiresExplicitEvidence?: boolean;
}

/**
One workspace's runtime availability, read from the shared live projection.

The badge is the same badge the server rendered, with the same words: a
live count that changes vocabulary between the server's reading and the
browser's would be two claims about one fact.
*/
export function LiveWorkspaceAvailabilityBadge({
    workspaceId,
    initialAvailability,
    requiresExplicitEvidence = false
}: LiveWorkspaceAvailabilityBadgeProperties): React.JSX.Element {
    const reading = useRuntimeLiveProjection();
    const polled = runtimeLiveCounts(reading);
    const availability = polled === undefined ? initialAvailability : workspaceAvailabilityForIdentity(workspaceId, polled, requiresExplicitEvidence);
    return React.createElement(StatusBadge, {
        status: workspaceAvailabilityBadgeVariant(availability),
        label: workspaceAvailabilityBadgeLabel(availability)
    });
}
