"use client";

import type { ControlApiLiveAgentCounts } from "@simulatorlife/autodev-core";
import React from "react";

import {
    runtimeLiveCounts,
    runtimeLiveCountState,
    type RuntimeLiveProjectionReading
} from "../../components/runtime-live/runtime-live-projection.ts";
import { useRuntimeLiveProjection } from "../../components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { presentValue } from "../../components/status/StatusBadge.ts";
import { instantLabel } from "../../components/ui/instant.ts";
import { liveAgentBreakdownDimension, liveAgentCount, type LiveAgentCountDimension, liveAgentRoleBreakdown } from "../live-agent-count.ts";

/**
The count the surface shows, and the state it is in.

The polled reading wins as soon as it has one. Before that -- and while the
polled reading has failed without anything to keep -- the surface shows the
value the server rendered, which is the same projection read once on the
server.
*/
function liveCountSource(
    reading: RuntimeLiveProjectionReading | null,
    initialLiveAgents: ControlApiLiveAgentCounts | null | undefined
): ControlApiLiveAgentCounts | null | undefined {
    const polled = runtimeLiveCounts(reading);
    return polled === undefined ? initialLiveAgents : polled;
}

/**
The hover text a live count carries.

A count whose parts are the useful answer spells them out on hover. A
retained count says it is retained, because the number on screen is the
last thing that was true and not what is true now.
*/
function liveCountTitle(
    breakdown: string | undefined,
    reading: RuntimeLiveProjectionReading | null,
    liveAgents: ControlApiLiveAgentCounts | null | undefined
): string | undefined {
    if (runtimeLiveCountState(reading, liveAgents) !== "stale") return breakdown;
    if (reading?.status !== "stale" && reading?.status !== "unavailable") return breakdown;
    const retained =
        reading.status === "stale"
            ? `Stale: ${reading.message} (last updated ${instantLabel(reading.projection.observedAt)}).`
            : `Stale: ${reading.message}`;
    return breakdown === undefined ? retained : `${breakdown}\n${retained}`;
}

export interface LiveAgentCountProperties {
    readonly dimension: LiveAgentCountDimension;
    readonly countKey: string;
    readonly className?: string | undefined;
    /**
    The count the server rendered, used until the polled reading answers.
    */
    readonly initialLiveAgents?: ControlApiLiveAgentCounts | null | undefined;
    /**
    Which entity the count belongs to, for the Console's own test hooks.
    */
    readonly marker?: "role" | "provider" | "model" | undefined;
    readonly markerValue?: string | undefined;
}

/**
One live count, read from the shared live projection.

The count is a client component because it has to be: the Runtime's live
counts move while the operator watches them, and the only way to show that
without re-rendering the whole route is to read the projection in the
browser.
*/
export function LiveAgentCount({
    dimension,
    countKey,
    className,
    initialLiveAgents,
    marker,
    markerValue
}: LiveAgentCountProperties): React.JSX.Element {
    const reading = useRuntimeLiveProjection();
    const liveAgents = liveCountSource(reading, initialLiveAgents);
    const breakdownDimension = liveAgentBreakdownDimension(dimension);
    const breakdown = breakdownDimension === undefined ? undefined : liveAgentRoleBreakdown(liveAgents, breakdownDimension, countKey);
    const title = liveCountTitle(breakdown, reading, liveAgents);
    const markerAttributes =
        marker === "role"
            ? { "data-live-agent-role": markerValue }
            : marker === "provider"
              ? { "data-live-agent-provider": markerValue }
              : marker === "model"
                ? { "data-live-agent-model": markerValue }
                : {};
    return React.createElement(
        "span",
        {
            className,
            "data-live-count-state": runtimeLiveCountState(reading, liveAgents),
            ...markerAttributes,
            ...(title !== undefined && { title })
        },
        presentValue(liveAgentCount(liveAgents, dimension, countKey))
    );
}
