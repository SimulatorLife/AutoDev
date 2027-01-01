"use client";

import type { ControlApiLiveAgentCounts } from "@simulatorlife/autodev-core";
import React from "react";

import { StatCard } from "../../components/cards/StatCard.ts";
import { runtimeLiveCounts } from "../../components/runtime-live/runtime-live-projection.ts";
import { useRuntimeLiveProjection } from "../../components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { NOT_OBSERVED_VALUE } from "../../components/status/StatusBadge.ts";

export interface LiveActiveAgentsStatCardProperties {
    /**
    The count the server rendered, used until the polled reading answers.
    */
    readonly initialLiveAgents?: ControlApiLiveAgentCounts | null | undefined;
}

/**
The card that shows how many agent instances are running right now.

The card is rendered in the browser because the number it shows is the
Runtime's live count, and the Runtime's live count moves while the operator
watches it. A card whose value cannot say "not observed" in the Console's
own voice would render a missing measurement as a number, so the value is
the shared not-observed node rather than a zero.
*/
export function LiveActiveAgentsStatCard({ initialLiveAgents }: LiveActiveAgentsStatCardProperties): React.JSX.Element {
    const reading = useRuntimeLiveProjection();
    const polled = runtimeLiveCounts(reading);
    const liveAgents = polled === undefined ? initialLiveAgents : polled;
    const isObserved = liveAgents !== undefined && liveAgents !== null;
    return React.createElement(StatCard, {
        title: "Active Agent Instances",
        value: isObserved ? liveAgents.count : NOT_OBSERVED_VALUE,
        subtitle: isObserved ? "Sessions and subagents running now" : "Live activity unavailable"
    });
}
