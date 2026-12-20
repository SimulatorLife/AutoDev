"use client";

import type { ControlApiRuntimeResponse } from "@simulatorlife/autodev-core";
import React from "react";

import { runtimeLiveRuntime } from "../../components/runtime-live/runtime-live-projection.ts";
import { useRuntimeLiveProjection } from "../../components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { NOT_OBSERVED_VALUE, StatusBadge } from "../../components/status/StatusBadge.ts";

/**
The Runtime counters a surface shows as live values.

Each one is a number the Runtime measures while it runs, so each one is a
value the operator watches rather than a value they read once.
*/
type RuntimeLiveCounterField = "inFlightRequests" | "activeSubagentThreads" | "activeSessions" | "totalDenials";

/**
The counter the Runtime's own projection holds for a field.

A counter the Runtime has no evidence for is `undefined`, and `undefined`
is not a zero: the Runtime omits a field it has not measured, and printing
`0` there would claim an observed idle state that was never observed.
*/
function counterValue(runtime: ControlApiRuntimeResponse, field: RuntimeLiveCounterField): number | undefined {
    if (field === "inFlightRequests") return runtime.inFlightRequestCount;
    if (field === "activeSubagentThreads") return runtime.concurrency.activeSubagentThreads;
    if (field === "activeSessions") return runtime.concurrency.activeSessions;
    return runtime.concurrency.denials;
}

export interface LiveRuntimeCounterProperties {
    readonly field: RuntimeLiveCounterField;
    /**
    The Runtime projection the server rendered, used until the polled
    reading answers.
    */
    readonly initialRuntime?: ControlApiRuntimeResponse | undefined;
}

/**
One live counter from the Runtime's own projection.
*/
export function LiveRuntimeCounter({ field, initialRuntime }: LiveRuntimeCounterProperties): React.JSX.Element {
    const reading = useRuntimeLiveProjection();
    const runtime = runtimeLiveRuntime(reading) ?? initialRuntime;
    const value = runtime === undefined ? undefined : counterValue(runtime, field);
    return React.createElement(React.Fragment, null, value === undefined ? NOT_OBSERVED_VALUE : String(value));
}

export interface LiveRuntimeLifecycleBadgeProperties {
    /**
    `state` is the Runtime's lifecycle state; `draining` is the
    operational fact that the router is finishing what is in flight.
    */
    readonly variant: "state" | "draining";
    readonly initialRuntime?: ControlApiRuntimeResponse | undefined;
}

/**
The Runtime's lifecycle, read from the shared live projection.

Draining is a state in its own right, not a flavour of "not ready": the
router stops accepting new work while it finishes what is in flight, and
hiding that behind a plain "ready" would read as healthy.
*/
export function LiveRuntimeLifecycleBadge({ variant, initialRuntime }: LiveRuntimeLifecycleBadgeProperties): React.JSX.Element {
    const reading = useRuntimeLiveProjection();
    const runtime = runtimeLiveRuntime(reading) ?? initialRuntime;
    const lifecycle = runtime?.lifecycle;
    if (variant === "state") {
        return React.createElement(StatusBadge, {
            status: lifecycle?.state === "draining" ? "pending" : "ready"
        });
    }
    const isDraining = lifecycle?.draining === true;
    return React.createElement(StatusBadge, {
        status: isDraining ? "pending" : "ready",
        label: isDraining ? "Draining" : "Not draining"
    });
}
