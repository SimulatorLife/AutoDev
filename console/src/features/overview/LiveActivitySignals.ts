"use client";

import type { ControlApiLiveAgentCounts, UsageActiveSessions } from "@simulatorlife/autodev-core";
import React from "react";

import { runtimeLiveActiveSessions, runtimeLiveCounts } from "../../components/runtime-live/runtime-live-projection.ts";
import { useRuntimeLiveProjection } from "../../components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { NOT_OBSERVED_LABEL } from "../../components/status/StatusBadge.ts";
import { DataTable } from "../../components/tables/DataTable.ts";
import { liveSessionColumns, type UsageActiveSessionIdentity } from "../../components/tables/live-session-columns.ts";
import { MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { count, fact, facts, WARNING_CLASS } from "./overview-facts.ts";

const h = React.createElement;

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
