"use client";

import React from "react";

import { liveProjectionReading, startLivePoll } from "../live-poll/live-poll.ts";
import { readRuntimeLiveProjectionFromEndpoint } from "./runtime-live-client.ts";
import {
    RUNTIME_LIVE_PROJECTION_CONTRACT,
    type RuntimeLiveProjection,
    type RuntimeLiveProjectionReading,
    type RuntimeLiveProjectionResponse
} from "./runtime-live-projection.ts";

/**
The reading every live-count surface on the page shares.

The context has no default value: a surface that reads the projection
without a provider above it is a programming error, not a state to render.
The consumers fall back to the value the server rendered, so a missing
provider shows the last known reading rather than a fabricated one.

The context is exported so that a surface can be rendered against a given
reading. The reading is the state a surface renders -- observed, stale, or
unavailable -- and a state that cannot be rendered cannot be checked.
*/
const RuntimeLiveProjectionContext = React.createContext<RuntimeLiveProjectionReading | null>(null);

/**
The reading the browser has, or `null` when there is no provider.
*/
export function useRuntimeLiveProjection(): RuntimeLiveProjectionReading | null {
    return React.useContext(RuntimeLiveProjectionContext);
}

export interface RuntimeLiveProjectionProviderProperties {
    /**
    The projection the server rendered this page from.

    It is what the page shows before the first poll answers, so the browser
    does not start from an empty count and fill it in a moment later.
    */
    readonly initial?: RuntimeLiveProjection | undefined;
    readonly initialReading?: RuntimeLiveProjectionReading | undefined;
    readonly children?: React.ReactNode;
}

/**
The notice a retained reading carries.

A stale reading is not a quiet one. The numbers on the page are the last
thing that was true, and the operator has to be told they are no longer
current -- a count that looks current and is not is worse than no count.
*/
function staleNotice(message: string, observedAt: string): string {
    return `Live counts are stale: ${message} Last observed ${observedAt}.`;
}

/**
Owns the shared live-projection polling for one surface.

The provider is mounted where the surface mounts its live counts, so a page
that shows no live counts polls nothing. The children are the surface's own
server-rendered content: the provider adds the live reading to it rather
than replacing it.
*/
export function RuntimeLiveProjectionProvider({
    initial,
    initialReading,
    children
}: RuntimeLiveProjectionProviderProperties): React.JSX.Element {
    const [reading, setReading] = React.useState<RuntimeLiveProjectionReading>(
        () => initialReading ?? (initial === undefined ? { status: "pending" } : { status: "observed", projection: initial })
    );

    React.useEffect(
        () =>
            startLivePoll<RuntimeLiveProjectionResponse, RuntimeLiveProjectionReading>({
                read: (signal) => readRuntimeLiveProjectionFromEndpoint({ signal }),
                initial: initial === undefined ? undefined : RUNTIME_LIVE_PROJECTION_CONTRACT.observedResponse(initial),
                reading: liveProjectionReading,
                failure: RUNTIME_LIVE_PROJECTION_CONTRACT.unavailableReading,
                onReading: setReading
            }),
        []
    );

    return React.createElement(
        RuntimeLiveProjectionContext.Provider,
        { value: reading },
        reading.status === "stale"
            ? React.createElement(
                  "p",
                  {
                      role: "status",
                      className: "text-sm text-warning",
                      "data-live-projection-state": "stale"
                  },
                  staleNotice(reading.message, reading.projection.observedAt)
              )
            : null,
        children
    );
}
