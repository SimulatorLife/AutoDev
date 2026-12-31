import React from "react";

import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { FieldBox } from "../../components/panels/DetailGrid.ts";
import { LoadingSpinner } from "../../components/status/LoadingSpinner.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_STATUS, NOT_OBSERVED_VALUE, StatusBadge } from "../../components/status/StatusBadge.ts";
import { formatDurationMs } from "../../components/ui/duration.ts";
import { ACTION_LINK_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { type ToolUsageState } from "./tool-usage.ts";

const STACK_CLASS = "flex flex-col gap-2";
const UNAVAILABLE_STATUS = "unavailable";

function formatCount(value: number | null, isPartial: boolean): string {
    if (value === null) return NOT_OBSERVED_LABEL;
    const count = new Intl.NumberFormat("en-US").format(value);
    return isPartial ? `≥ ${count}` : count;
}

/**
A duration as the shared owner renders it, so it reads the same here as in a
trace span.
*/
function durationText(milliseconds: number | null): React.ReactNode {
    return milliseconds === null ? NOT_OBSERVED_VALUE : formatDurationMs(milliseconds);
}

/**
The tool's historical use evidence.

The view renders a state; it does not read it. The read is the browser's
and it happens after the page has rendered, because the twenty-four hour
telemetry aggregation is the most expensive read the Console makes and it
answers a question about one panel rather than about the page.
*/
export function toolUsageView({ state, usageLink }: { readonly state: ToolUsageState; readonly usageLink: string }): React.JSX.Element {
    // All the outcomes end with the same way through to the Usage telemetry
    // surface -- that is the one thing an operator can do about all of them --
    // so the link is built once instead of being re-spelled per branch, where
    // several copies could drift and two of them would be wrong without
    // anything saying so.
    const openUsage = React.createElement(
        NavigationLink,
        {
            href: usageLink,
            className: `text-xs ${ACTION_LINK_CLASS}`
        },
        "Open Usage →"
    );

    if (state.kind === "pending") {
        return React.createElement(
            "div",
            { className: STACK_CLASS, "aria-busy": "true" },
            React.createElement(LoadingSpinner, { label: "Loading usage evidence", size: 16 }),
            openUsage
        );
    }
    if (state.kind === "unavailable") {
        return React.createElement(
            "div",
            { className: STACK_CLASS },
            React.createElement(StatusBadge, {
                status: UNAVAILABLE_STATUS,
                label: "Usage telemetry unavailable"
            }),
            React.createElement(
                "p",
                { className: MUTED_META_CLASS },
                "Usage data returned an error, so how often each tool was used or failed is unknown."
            ),
            openUsage
        );
    }
    if (state.kind === "not-configured") {
        return React.createElement(
            "div",
            { className: STACK_CLASS },
            React.createElement(StatusBadge, {
                status: UNAVAILABLE_STATUS,
                label: "Usage telemetry not configured"
            }),
            React.createElement(
                "p",
                { className: MUTED_META_CLASS },
                "Usage data is not set up for the Console, so how often each tool was used is unknown."
            ),
            openUsage
        );
    }
    if (state.kind === "not-observed") {
        return React.createElement(
            "div",
            { className: STACK_CLASS },
            React.createElement(StatusBadge, {
                status: NOT_OBSERVED_STATUS,
                label: "No recorded tool calls"
            }),
            React.createElement(
                "p",
                { className: MUTED_META_CLASS },
                "No per-tool evidence could be matched to the gateway-verified server/tool identity; missing evidence is not rendered as zero."
            ),
            openUsage
        );
    }
    const { evidence } = state;
    const callsText = formatCount(evidence.calls, evidence.callsPartial);
    const errorsText = formatCount(evidence.errors, evidence.errorsPartial);
    const p50Text = durationText(evidence.p50DurationMs);
    const p95Text = durationText(evidence.p95DurationMs);
    const hasPartialCounts = evidence.callsPartial || evidence.errorsPartial;
    return React.createElement(
        "div",
        { className: "flex flex-col gap-3" },
        React.createElement(
            "dl",
            { className: "flex flex-wrap items-center gap-3" },
            React.createElement(FieldBox, { label: "Calls (24h)" }, callsText),
            React.createElement(FieldBox, { label: "Errors (24h)" }, errorsText),
            React.createElement(FieldBox, { label: "P50 gateway duration (24h)" }, p50Text),
            React.createElement(FieldBox, { label: "P95 gateway duration (24h)" }, p95Text)
        ),
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            hasPartialCounts
                ? "Counts marked ≥ are lower bounds because some gateway spans lack verified server/tool identity or the grouped result is incomplete. P50 and P95 are unknown until call coverage is complete."
                : "Durations are measured at the gateway, from request to answer."
        ),
        openUsage
    );
}
