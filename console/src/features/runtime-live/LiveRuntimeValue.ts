"use client";

import type { ControlApiRuntimeResponse } from "@simulatorlife/autodev-core";
import React from "react";

import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import { runtimeLiveRuntime } from "../../components/runtime-live/runtime-live-projection.ts";
import { useRuntimeLiveProjection } from "../../components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_STATUS, NOT_OBSERVED_VALUE, StatusBadge } from "../../components/status/StatusBadge.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { MONO_VALUE_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";

export interface LiveRuntimeProperties {
    /**
    The Runtime projection the server rendered, used until the polled
    reading answers.
    */
    readonly initialRuntime?: ControlApiRuntimeResponse | undefined;
}

function useLiveRuntime(initialRuntime: ControlApiRuntimeResponse | undefined): ControlApiRuntimeResponse | undefined {
    return runtimeLiveRuntime(useRuntimeLiveProjection()) ?? initialRuntime;
}

/**
The router's in-flight request count, from the Runtime's own projection.
*/
export function LiveInFlightRequests({ initialRuntime }: LiveRuntimeProperties): React.JSX.Element {
    return React.createElement(React.Fragment, null, observedCount(useLiveRuntime(initialRuntime)?.inFlightRequestCount));
}

/**
A count the Runtime omitted was not measured, which is not a zero.
*/
function observedCount(value: number | undefined): React.ReactNode {
    return value === undefined ? NOT_OBSERVED_VALUE : String(value);
}

/**
The router's lifecycle and when it last changed.

Draining is a state in its own right: the router stops accepting new work while
it finishes what is in flight, and a plain "ready" would read as healthy.
*/
function lifecycleValue(lifecycle: ControlApiRuntimeResponse["lifecycle"] | undefined): React.JSX.Element {
    if (lifecycle === undefined) return React.createElement(StatusBadge, { status: NOT_OBSERVED_STATUS });
    const isDraining = lifecycle.draining || lifecycle.state === "draining";
    return React.createElement(
        "span",
        { className: "inline-flex flex-wrap items-center gap-2" },
        React.createElement(StatusBadge, isDraining ? { status: "pending", label: "Draining" } : { status: "ready" }),
        React.createElement(
            "span",
            { className: MUTED_META_CLASS },
            "since ",
            React.createElement(InstantDisplay, { value: lifecycle.changedAt, label: "Lifecycle change" })
        )
    );
}

/**
The latest denial's reason and time. A Runtime that publishes no denial field
was not observed; one that publishes `null` has denied nothing.
*/
function lastDenialValue(concurrency: ControlApiRuntimeResponse["concurrency"] | undefined): React.ReactNode {
    const denial = concurrency?.lastDenial;
    if (denial === undefined) return NOT_OBSERVED_VALUE;
    if (denial === null) return "None";
    return React.createElement(
        React.Fragment,
        null,
        denial.reason ?? NOT_OBSERVED_LABEL,
        " · ",
        React.createElement(InstantDisplay, { value: denial.timestamp, label: "Last denial" })
    );
}

export interface LiveRuntimeHealthGridProperties extends LiveRuntimeProperties {
    /**
    The limit control, rendered by the server. It submits the revision it was
    rendered with, so it must not follow the poll.
    */
    readonly children?: React.ReactNode;
}

/**
The Runtime's identity, lifecycle, load and denials from one reading.

Every fact here comes from the same projection, so a new router generation
replaces all of them together and its counts never stand beside the identity or
the denial of the generation before it.
*/
export function LiveRuntimeHealthGrid({ initialRuntime, children }: LiveRuntimeHealthGridProperties): React.JSX.Element {
    const runtime = useLiveRuntime(initialRuntime);
    const concurrency = runtime?.concurrency;
    return React.createElement(
        DetailGrid,
        { columns: 4 },
        React.createElement(
            DetailValue,
            {
                label: "Router Instance ID",
                // A router instance id is a discrete identifier, so it wraps
                // between its own hyphen groups rather than inside one.
                valueClassName: "font-mono text-xs text-fg-secondary break-words"
            },
            runtime?.routerInstanceId ?? NOT_OBSERVED_VALUE
        ),
        React.createElement(DetailValue, { label: "Lifecycle", valueClassName: null }, lifecycleValue(runtime?.lifecycle)),
        React.createElement(DetailValue, { label: "In-Flight Requests" }, observedCount(runtime?.inFlightRequestCount)),
        React.createElement(DetailValue, { label: "Active Subagent Threads" }, observedCount(concurrency?.activeSubagentThreads)),
        React.createElement(DetailValue, { label: "Session Concurrency Limit", rowClassName: "sm:col-span-2", valueClassName: null }, children),
        React.createElement(DetailValue, { label: "Sessions Running Subagents" }, observedCount(concurrency?.activeSessions)),
        React.createElement(DetailValue, { label: "Total Denials" }, observedCount(concurrency?.denials)),
        React.createElement(
            DetailValue,
            { label: "Last Denial", valueClassName: MONO_VALUE_CLASS, rowClassName: "sm:col-span-2" },
            lastDenialValue(concurrency)
        )
    );
}
