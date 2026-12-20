"use client";

/**
The MCP surface's live evidence, read from the shared live poll.

Every element here is rendered in the browser because the gateway's
published observation moves while the operator watches it: the publication
instant, the per-server connection health, the pending invocation counts
and the observed server counts are all facts about the gateway as it is
right now.

The wrappers take the observation the server rendered and prefer the one
the browser last read, so the first render is the server's answer and
every poll after it is the gateway's own.
*/

import type { ControlApiMcpRuntimeResponse } from "@simulatorlife/autodev-core";
import React from "react";

import { StatCard } from "../../components/cards/StatCard.ts";
import { isMcpGatewayLedgerLive } from "../../components/mcp-live/mcp-live-projection.ts";
import { useMcpLiveRuntime } from "../../components/mcp-live/McpLiveProjectionProvider.ts";
import { NOT_OBSERVED_VALUE } from "../../components/status/StatusBadge.ts";
import { ObservedActivity, ObservedFailures } from "./mcp-observed-evidence.ts";
import {
    McpCommandSchedulerEvidence,
    McpConnectionBadge,
    McpNativeTaskEvidence,
    McpObservationTimestamp,
    McpObservedTools,
    McpPendingActivity,
    McpPendingCalls,
    McpRuntimeEvidence,
    McpServerNativeTaskActivity,
    McpServerNativeTasks
} from "./runtime-evidence.ts";

/**
One server's entry in the gateway's observation.
*/
function serverObservation(runtime: ControlApiMcpRuntimeResponse | null, server: string) {
    return runtime?.servers.find((entry) => entry.name === server) ?? null;
}

export function McpLiveObservationTimestamp({ runtime }: { readonly runtime: ControlApiMcpRuntimeResponse | null }): React.JSX.Element {
    const live = useMcpLiveRuntime(runtime);
    return React.createElement(McpObservationTimestamp, { runtime: live });
}

export function McpLivePendingCalls({
    runtime,
    server
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly server: string;
}): React.JSX.Element {
    const live = useMcpLiveRuntime(runtime);
    return React.createElement(McpPendingCalls, { runtime: live, server });
}

export function McpLiveServerNativeTasks({
    runtime,
    server
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly server: string;
}): React.JSX.Element {
    const live = useMcpLiveRuntime(runtime);
    return React.createElement(McpServerNativeTasks, { runtime: live, server });
}

export function McpLiveNativeTaskEvidence({
    runtime,
    formatSessionId
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly formatSessionId?: ((sessionId: string) => string) | undefined;
}): React.JSX.Element {
    const live = useMcpLiveRuntime(runtime);
    return React.createElement(McpNativeTaskEvidence, { runtime: live, ...(formatSessionId !== undefined && { formatSessionId }) });
}

export function McpLiveCommandSchedulerEvidence({ runtime }: { readonly runtime: ControlApiMcpRuntimeResponse | null }): React.JSX.Element {
    const live = useMcpLiveRuntime(runtime);
    return React.createElement(McpCommandSchedulerEvidence, { runtime: live });
}

export function McpLivePendingActivity({
    runtime,
    server
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly server: string;
}): React.JSX.Element {
    const live = useMcpLiveRuntime(runtime);
    return React.createElement(McpPendingActivity, { runtime: live, server });
}

export function McpLiveServerNativeTaskActivity({
    runtime,
    server
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly server: string;
}): React.JSX.Element {
    const live = useMcpLiveRuntime(runtime);
    return React.createElement(McpServerNativeTaskActivity, { runtime: live, server });
}

export function McpLiveConnectionBadge({
    runtime,
    server
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly server: string;
}): React.JSX.Element {
    const live = useMcpLiveRuntime(runtime);
    return React.createElement(McpConnectionBadge, { evidence: serverObservation(live, server), isLedgerLive: isMcpGatewayLedgerLive(live) });
}

export function McpLiveObservedTools({
    runtime,
    server
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly server: string;
}): React.JSX.Element | null {
    const live = useMcpLiveRuntime(runtime);
    return React.createElement(McpObservedTools, { evidence: serverObservation(live, server), server });
}

export function McpLiveRuntimeEvidence({
    runtime,
    server
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly server: string;
}): React.JSX.Element {
    const live = useMcpLiveRuntime(runtime);
    return React.createElement(McpRuntimeEvidence, {
        evidence: serverObservation(live, server),
        observationAvailable: live?.observedServers != null
    });
}

export function McpLiveObservedActivity({
    runtime,
    server
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly server: string;
}): React.JSX.Element {
    const live = useMcpLiveRuntime(runtime);
    return React.createElement(ObservedActivity, {
        observation: serverObservation(live, server),
        observationAvailable: live?.observedServers != null
    });
}

export function McpLiveObservedFailures({
    runtime,
    server
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly server: string;
}): React.JSX.Element {
    const live = useMcpLiveRuntime(runtime);
    return React.createElement(ObservedFailures, {
        observation: serverObservation(live, server),
        observationAvailable: live?.observedServers != null
    });
}

/**
One server's connection cell: what the gateway says about it, and what is
pending on it.
*/
export function McpLiveConnectionCell({
    runtime,
    server
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly server: string;
}): React.JSX.Element {
    const live = useMcpLiveRuntime(runtime);
    const observation = serverObservation(live, server);
    return React.createElement(
        "span",
        {
            className: "flex flex-col gap-1",
            "data-mcp-connection-observed": observation ? "true" : "false",
            ...(observation && {
                "data-mcp-runtime-health": observation.health
            })
        },
        React.createElement(McpConnectionBadge, { evidence: observation, isLedgerLive: isMcpGatewayLedgerLive(live) }),
        React.createElement(McpPendingCalls, { runtime: live, server }),
        React.createElement(McpServerNativeTasks, { runtime: live, server })
    );
}

/**
The counts the gateway's observation gives the list.
*/
export function McpLiveRuntimeCounts({ runtime }: { readonly runtime: ControlApiMcpRuntimeResponse | null }): React.JSX.Element {
    const live = useMcpLiveRuntime(runtime);
    const observedServers = live?.observedServers ?? null;
    const readyServers = live?.health?.ready ?? null;
    return React.createElement(
        React.Fragment,
        null,
        React.createElement(StatCard, {
            title: "Observed Servers",
            value: observedServers ?? NOT_OBSERVED_VALUE,
            subtitle: observedServers === null ? "Runtime observation unavailable" : "Reached by the Runtime"
        }),
        React.createElement(StatCard, {
            title: "Runtime Health",
            value: readyServers === null ? NOT_OBSERVED_VALUE : readyServers === 0 ? "None ready" : `${String(readyServers)} ready`,
            subtitle: readyServers === null ? "No runtime observation" : "Runtime's own verdict"
        })
    );
}
