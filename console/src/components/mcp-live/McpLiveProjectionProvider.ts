"use client";

import type { ControlApiMcpRuntimeResponse } from "@simulatorlife/autodev-core";
import React from "react";

import { liveProjectionReading, startLivePoll } from "../live-poll/live-poll.ts";
import { readMcpLiveProjectionFromEndpoint } from "./mcp-live-client.ts";
import {
    MCP_LIVE_PROJECTION_SCHEMA_ID,
    type McpLiveProjection,
    type McpLiveProjectionReading,
    type McpLiveProjectionResponse,
    mcpLiveUnavailableReading
} from "./mcp-live-projection.ts";

/**
The reading every live MCP surface on the page shares.
*/
const McpLiveProjectionContext = React.createContext<McpLiveProjectionReading | null>(null);

/**
The reading the browser has, or `null` when there is no provider.
*/
function useMcpLiveProjection(): McpLiveProjectionReading | null {
    return React.useContext(McpLiveProjectionContext);
}

/**
The gateway's observation the browser has, or the one the server rendered.

A retained observation is still the last thing that was true, so it is
returned rather than nothing; the reading beside it says it is stale.
*/
export function useMcpLiveRuntime(initial: ControlApiMcpRuntimeResponse | null): ControlApiMcpRuntimeResponse | null {
    const reading = useMcpLiveProjection();
    if (reading !== null && (reading.status === "observed" || reading.status === "stale")) {
        return reading.projection.runtime;
    }
    return initial;
}

export interface McpLiveProjectionProviderProperties {
    /**
    The observation the server rendered this page from.

    It is what the page shows before the first poll answers, so the browser
    does not start from an empty value and fill it in a moment later.
    */
    readonly initial?: McpLiveProjection | undefined;
    readonly children?: React.ReactNode;
}

/**
Owns the shared live poll for the MCP gateway's published observation.

The provider is mounted where the surface mounts its live values, so a page
that shows none polls nothing. The children are the surface's own
server-rendered content: the provider adds the live reading to it rather
than replacing it.
*/
export function McpLiveProjectionProvider({ initial, children }: McpLiveProjectionProviderProperties): React.JSX.Element {
    const [reading, setReading] = React.useState<McpLiveProjectionReading>(() =>
        initial === undefined ? { status: "pending" } : { status: "observed", projection: initial }
    );

    React.useEffect(
        () =>
            startLivePoll<McpLiveProjectionResponse, McpLiveProjectionReading>({
                read: (signal) => readMcpLiveProjectionFromEndpoint({ signal }),
                initial: initial === undefined ? undefined : { schema: MCP_LIVE_PROJECTION_SCHEMA_ID, status: "ok", projection: initial },
                reading: liveProjectionReading,
                failure: mcpLiveUnavailableReading,
                onReading: setReading
            }),
        []
    );

    return React.createElement(
        McpLiveProjectionContext.Provider,
        { value: reading },
        reading.status === "stale"
            ? React.createElement(
                  "p",
                  {
                      role: "status",
                      className: "text-sm text-warning",
                      "data-live-projection-state": "stale"
                  },
                  `MCP activity is stale: ${reading.message} Last observed ${reading.projection.observedAt}.`
              )
            : null,
        children
    );
}
