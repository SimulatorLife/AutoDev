/**
The activity and the failures the Runtime has observed on one server.

These are the Runtime's own facts about one server, and they are rendered
from whatever observation the browser last read -- the polled one, or the
one the server rendered before the first poll answered. They live in their
own module so that the client-rendered surface and the server-rendered one
read the same evidence the same way.
*/

import type { ControlApiMcpRuntimeServer } from "@simulatorlife/autodev-core";
import React from "react";

import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { FieldBox } from "../../components/panels/DetailGrid.ts";
import { NOT_OBSERVED_VALUE, StatusBadge } from "../../components/status/StatusBadge.ts";
import { formatDurationMs } from "../../components/ui/duration.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { agentDetailHref } from "../../lib/routes.ts";
import { FLEX_COLUMN_DETAILS_CLASS, McpRuntimeEvidence } from "./runtime-evidence.ts";

/**
The observed roles, as links to the agents that ran them.
*/
function roleNameLinks(roles: readonly string[]): React.ReactNode {
    if (roles.length === 0) return NOT_OBSERVED_VALUE;
    return roles.map((role, index) =>
        React.createElement(
            React.Fragment,
            { key: `${role}-${index}` },
            index === 0 ? null : ", ",
            React.createElement(EntityLink, { href: agentDetailHref(role) }, role)
        )
    );
}

/**
The activity the Runtime has observed on one server.

Every count here is the Runtime's own. A server the Runtime has not
observed reports no activity at all rather than reporting zeroes.
*/
export function ObservedActivity({
    observation,
    observationAvailable
}: {
    readonly observation: ControlApiMcpRuntimeServer | null;
    readonly observationAvailable: boolean;
}): React.JSX.Element {
    if (!observation) {
        return React.createElement(McpRuntimeEvidence, {
            evidence: null,
            observationAvailable
        });
    }
    const observedRoleNames = observation.roles.map((role) => role.role);
    const summaryList = React.createElement(
        "dl",
        { className: "grid grid-cols-1 gap-2 sm:grid-cols-2" },
        React.createElement(FieldBox, { label: "Calls" }, String(observation.toolCalls)),
        React.createElement(FieldBox, { label: "Average call duration" }, formatDurationMs(observation.averageDurationMs)),
        React.createElement(FieldBox, { label: "Roles that called it" }, roleNameLinks(observedRoleNames))
    );
    const roleList =
        observation.roles.length === 0
            ? null
            : React.createElement(
                  "dl",
                  { className: "grid grid-cols-1 gap-2 sm:grid-cols-2" },
                  ...observation.roles.map((role) =>
                      React.createElement(
                          FieldBox,
                          {
                              label: React.createElement(EntityLink, { href: agentDetailHref(role.role) }, role.role),
                              valueClassName: "text-sm text-fg"
                          },
                          role.health,
                          role.lastSeenAt && ", last seen ",
                          role.lastSeenAt && React.createElement(InstantDisplay, { value: role.lastSeenAt, label: "Last seen" })
                      )
                  )
              );
    return React.createElement("div", { className: FLEX_COLUMN_DETAILS_CLASS }, summaryList, roleList);
}

/**
The failures the Runtime has observed on one server.

The failure count is the Runtime's own, and a server it has never observed
reports no failures because nothing has been observed, not because nothing
has failed.
*/
export function ObservedFailures({
    observation,
    observationAvailable
}: {
    readonly observation: ControlApiMcpRuntimeServer | null;
    readonly observationAvailable: boolean;
}): React.JSX.Element {
    if (!observation) {
        return React.createElement(McpRuntimeEvidence, {
            evidence: null,
            observationAvailable
        });
    }
    const failureList = React.createElement(
        "dl",
        { className: "grid grid-cols-1 gap-2 sm:grid-cols-2" },
        React.createElement(FieldBox, { label: "Failed attempts" }, String(observation.failures)),
        React.createElement(FieldBox, { label: "Last status" }, observation.lastStatus)
    );
    return React.createElement(
        "div",
        { className: FLEX_COLUMN_DETAILS_CLASS },
        React.createElement(StatusBadge, {
            status: observation.failures > 0 ? "error" : "ready",
            label: observation.failures > 0 ? `Failures: ${String(observation.failures)}` : "No failures recorded"
        }),
        failureList,
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            "Failure states are reported when the MCP process exits non-zero or returns JSON-RPC protocol error envelopes."
        )
    );
}
