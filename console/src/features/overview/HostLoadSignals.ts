"use client";

import type { HostObservation } from "@simulatorlife/autodev-core";
import React from "react";

import { useMcpLiveRuntime } from "../../components/mcp-live/McpLiveProjectionProvider.ts";
import { runtimeLiveRuntime } from "../../components/runtime-live/runtime-live-projection.ts";
import { useRuntimeLiveProjection } from "../../components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { NOT_OBSERVED_LABEL } from "../../components/status/StatusBadge.ts";
import { MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { count, fact, facts } from "./overview-facts.ts";

const h = React.createElement;

const BYTES_PER_MB = 1024 * 1024;

function percent(fraction: number): string {
    return `${Math.round(fraction * 100).toLocaleString("en-US")}%`;
}

function size(bytes: number): string {
    const megabytes = bytes / BYTES_PER_MB;
    return megabytes >= 1024 ? `${(megabytes / 1024).toFixed(1)} GB` : `${Math.round(megabytes).toLocaleString("en-US")} MB`;
}

function perSecond(bytes: number): string {
    return `${size(bytes)}/s`;
}

function pagesPerSecond(pages: number): string {
    return `${Math.round(pages).toLocaleString("en-US")} pages/s`;
}

/**
One measurement, or no fact at all where the platform never publishes it.
*/
function measured(label: string, observation: HostObservation, format: (value: number) => string): readonly React.JSX.Element[] {
    if (observation.status === "unsupported") return [];
    return [fact(label, observation.status === "observed" ? format(observation.value) : NOT_OBSERVED_LABEL)];
}

/**
The commands the gateway is running for agents, across every workspace. They
are a count of requests, not a share of the load beside them: one test run can
start many programs of its own.
*/
function ManagedCommandSignals(): React.JSX.Element {
    const scheduler = useMcpLiveRuntime(null)?.commandScheduler;
    return facts([
        fact("AutoDev commands running", scheduler ? count(scheduler.activeExecutions) : NOT_OBSERVED_LABEL),
        fact("AutoDev commands waiting", scheduler ? count(scheduler.queuedRequests) : NOT_OBSERVED_LABEL)
    ]);
}

/**
How busy the whole computer is. Every program counts, so the panel gives the
measurements and draws no conclusion about AutoDev's own share.
*/
function HostLoad(): React.JSX.Element {
    const reading = useRuntimeLiveProjection();
    const snapshot = runtimeLiveRuntime(reading)?.hostPressure?.snapshot;
    if (!snapshot || snapshot.platform === "unsupported") {
        return h("p", { className: MUTED_META_CLASS }, "This computer's load is not available.");
    }
    // Linux reports swap in pages and not how large a page is.
    const swap =
        snapshot.platform === "linux"
            ? [
                  ...measured("Read from swap", snapshot.swapInPagesPerSecond, pagesPerSecond),
                  ...measured("Written to swap", snapshot.swapOutPagesPerSecond, pagesPerSecond)
              ]
            : [
                  ...measured("Read from swap", snapshot.swapInBytesPerSecond, perSecond),
                  ...measured("Written to swap", snapshot.swapOutBytesPerSecond, perSecond)
              ];
    return h(
        React.Fragment,
        null,
        facts([
            ...measured("CPU in use", snapshot.cpuBusyFraction, percent),
            ...measured("Available memory", snapshot.memoryAvailableBytes, size),
            ...measured("Free memory", snapshot.memoryFreeBytes, size),
            ...measured("Compressed memory", snapshot.memoryCompressedBytes, size),
            ...swap,
            ...measured("Time waiting for CPU", snapshot.cpuStallFraction, percent),
            ...measured("Time waiting for memory", snapshot.memoryStallFraction, percent)
        ]),
        h("p", { className: MUTED_META_CLASS }, "Covers every program on this computer, not only AutoDev.")
    );
}

/**
The computer's load, with the commands AutoDev is running beside it.
*/
export function HostLoadSignals(): React.JSX.Element {
    return h("div", { className: "flex flex-col gap-4" }, h(HostLoad), h(ManagedCommandSignals));
}
