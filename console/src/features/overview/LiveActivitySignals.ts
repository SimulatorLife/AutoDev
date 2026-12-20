"use client";

import type { ControlApiLiveAgentCounts, UsageActiveSessions } from "@simulatorlife/autodev-core";
import React from "react";

import { NESTED_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { runtimeLiveActiveSessions, runtimeLiveCounts } from "../../components/runtime-live/runtime-live-projection.ts";
import { useRuntimeLiveProjection } from "../../components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { NOT_OBSERVED_LABEL, presentValue } from "../../components/status/StatusBadge.ts";
import { DataTable } from "../../components/tables/DataTable.ts";
import { liveSessionColumns, type UsageActiveSessionIdentity } from "../../components/tables/live-session-columns.ts";
import { MUTED_META_CLASS } from "../../components/ui/text-classes.ts";

const h = React.createElement;

const FACT_GRID_CLASS = "grid list-none grid-cols-1 gap-3 p-0 m-0 sm:grid-cols-3 xl:grid-cols-6";
const WARNING_CLASS = "text-sm text-warning";

/**
An observed count, or the unobserved label: never a defaulted zero.
*/
function count(value: number | null | undefined): string {
    return value === null || value === undefined ? NOT_OBSERVED_LABEL : value.toLocaleString("en-US");
}

function fact(label: string, value: string): React.JSX.Element {
    return h(
        "div",
        { key: label, className: `${NESTED_PANEL_CLASS} min-w-0` },
        h("dt", { className: MUTED_META_CLASS }, label),
        // A fact grid is a value slot, so an unobserved fact is the shared
        // placeholder rather than the word repeated across the grid.
        h("dd", { className: "m-0 mt-1 text-lg font-semibold tabular-nums text-fg" }, presentValue(value))
    );
}

function facts(items: readonly React.JSX.Element[]): React.JSX.Element {
    return h("dl", { className: FACT_GRID_CLASS }, items);
}

export interface LiveActivitySignalsProperties {
    /**
    The active-session scope the server rendered, used until the polled
    reading answers.
    */
    readonly initialActiveSessions: UsageActiveSessions;
    /**
    The live agent-activity counts the server rendered, used until the
    polled reading answers.
    */
    readonly initialLiveAgents: ControlApiLiveAgentCounts | null;
}

/**
The Overview's live-activity panel, read from the shared live projection.

The panel is rendered in the browser because the facts it shows move while
the operator watches them: the number of running agents, the number of
sessions in flight and the session list are the Runtime's live state, and
the Overview used to re-read the whole route every five seconds to keep
them current.
*/
export function LiveActivitySignals({ initialActiveSessions, initialLiveAgents }: LiveActivitySignalsProperties): React.JSX.Element {
    const reading = useRuntimeLiveProjection();
    const activeSessions = runtimeLiveActiveSessions(reading) ?? initialActiveSessions;
    const polledCounts = runtimeLiveCounts(reading);
    const liveAgents = polledCounts === undefined ? initialLiveAgents : polledCounts;
    const identities = activeSessions.sessionIdentities;
    const unattributed = activeSessions.unattributedLiveActivityCount;
    const sessionCount = activeSessions.identifiedSessionCount;
    const sessionCountLabel = count(sessionCount);
    const identityCountLabel = count(identities?.length);
    const runningAgentCountLabel = count(liveAgents?.count);
    const subagentThreadCountLabel = count(activeSessions.activeSubagentThreads);
    const inFlightRequestCountLabel = count(activeSessions.inFlightRequests);
    const isIncomplete = unattributed !== null && unattributed > 0;
    return h(
        React.Fragment,
        null,
        facts([
            fact("Sessions", sessionCount === null ? NOT_OBSERVED_LABEL : isIncomplete ? `${sessionCountLabel}+` : sessionCountLabel),
            fact("Running agents", runningAgentCountLabel),
            fact("Subagent threads", subagentThreadCountLabel),
            fact("In-flight requests", inFlightRequestCountLabel)
        ]),
        activeSessions.lifecycle === "draining" ? h("p", { className: WARNING_CLASS }, "Runtime draining") : null,
        isIncomplete ? h("p", { className: WARNING_CLASS }, "Some activity has no session ID.") : null,
        activeSessions.sessionIdentitiesPartial
            ? h("p", { className: WARNING_CLASS }, `Showing ${identityCountLabel} of ${sessionCountLabel} sessions.`)
            : null,
        identities === null
            ? h("p", { className: MUTED_META_CLASS }, "Session list unavailable.")
            : identities.length === 0
              ? h("p", { className: MUTED_META_CLASS }, isIncomplete ? "No session IDs observed." : "No active sessions.")
              : h(DataTable<UsageActiveSessionIdentity>, {
                    data: identities,
                    columns: liveSessionColumns(),
                    keyExtractor: (session) => session.sessionId,
                    emptyMessage: "No active sessions.",
                    label: "Active sessions"
                })
    );
}
