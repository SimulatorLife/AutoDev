import { formatClientSurface, isChatgptObservedSessionId, type UsageActiveSessions } from "@simulatorlife/autodev-core";
import type { ColumnDef } from "@tanstack/react-table";
import React from "react";

import { agentDetailHref, modelPath, providerPath } from "../../lib/routes.ts";
import { EntityLink, SessionIdentityLink } from "../navigation/EntityLink.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_VALUE } from "../status/StatusBadge.ts";
import { InstantDisplay } from "../ui/InstantDisplay.ts";
import { type DataTableFeatures, ROLE_COLUMN_META } from "./DataTable.ts";

/**
A host session the operator runs directly (Claude Code, MiniMax Code) is not
launched under an AutoDev role, so its role is not applicable rather than
unobserved. A ChatGPT conversation is enrolled under the orchestrator role.
*/
const UNMANAGED_HOST_ROLE_LABEL = "Not applicable (unmanaged host)";
const UNMANAGED_HOST_CLIENTS: ReadonlySet<string> = new Set(["claude_code", "minimax_code"]);

function isUnmanagedHostSession(session: { readonly sessionId: string; readonly clientSurface: string | null }): boolean {
    return session.sessionId.startsWith("native:") && session.clientSurface !== null && UNMANAGED_HOST_CLIENTS.has(session.clientSurface);
}

export function redactedSessionLabel(sessionId: string): string {
    if (sessionId.length <= 4) return "••••";
    const prefixLength = Math.min(8, Math.max(2, Math.floor(sessionId.length / 2)));
    const suffixLength = Math.min(4, Math.max(1, Math.floor(sessionId.length / 4)));
    return `${sessionId.slice(0, prefixLength)}…${sessionId.slice(-suffixLength)}`;
}

export type UsageActiveSessionIdentity = NonNullable<UsageActiveSessions["sessionIdentities"]>[number];

/**
The live session rows link straight into the session-scoped Usage view.

The link carries the session id in the URL, so the target page can read the
whole session's diagnostics without a second click. The label stays
redacted: the id is in the link, and a link's own href is not the same as a
table cell that prints an identity in full.
*/
function isPluginObservedChatgpt(session: UsageActiveSessionIdentity): boolean {
    return session.clientSurface === "chatgpt" && isChatgptObservedSessionId(session.sessionId);
}

/**
How many sessions are running, as every page states it. Activity that carries
no session ID belongs to a session the list cannot show, so the count reads as
a lower bound.
*/
export function liveSessionCountLabel(active: UsageActiveSessions): string {
    if (active.identifiedSessionCount === null) return NOT_OBSERVED_LABEL;
    const label = active.identifiedSessionCount.toLocaleString("en-US");
    return (active.unattributedLiveActivityCount ?? 0) > 0 ? `${label}+` : label;
}

const ACTIVITY_LABELS = {
    active: "Working",
    tool_wait: "Running a tool",
    user_wait: "Waiting for you",
    subagent_wait: "Waiting for subagents",
    resumed: "Resumed"
} as const satisfies Record<UsageActiveSessionIdentity["state"], string>;

/**
What a live session is doing. A session between turns waits for whoever starts
the next one: you, unless its role takes its work from an orchestrator.
*/
function liveSessionActivity(session: UsageActiveSessionIdentity): string {
    if (isPluginObservedChatgpt(session)) {
        if (session.state === "user_wait") return "No tool running";
        if (session.state === "active") return "Running a tool";
    }
    if (session.state === "user_wait" && session.role !== null && session.role !== "orchestrator") return "Waiting for its next turn";
    return ACTIVITY_LABELS[session.state];
}

export function liveSessionColumns(
    nativeTasksLabel?: (sessionId: string) => string
): readonly ColumnDef<DataTableFeatures, UsageActiveSessionIdentity>[] {
    const columns: readonly ColumnDef<DataTableFeatures, UsageActiveSessionIdentity>[] = [
        {
            id: "session",
            header: "Session",
            cell: ({ row: { original: session } }) =>
                React.createElement(SessionIdentityLink, { sessionId: session.sessionId, label: redactedSessionLabel(session.sessionId) }),
            meta: {
                weight: 120,
                align: "tokens"
            }
        },
        {
            id: "client-surface",
            header: "Client",
            cell: ({ row: { original: session } }) =>
                isPluginObservedChatgpt(session) ? "ChatGPT (plugin)" : formatClientSurface(session.clientSurface),
            meta: {
                weight: 140
            }
        },
        {
            id: "activity",
            header: "Activity",
            cell: ({ row: { original: session } }) => liveSessionActivity(session),
            meta: {
                weight: 120
            }
        },
        {
            id: "provider",
            header: "Provider",
            cell: ({ row: { original: session } }) =>
                session.provider ? React.createElement(EntityLink, { href: providerPath(session.provider) }, session.provider) : NOT_OBSERVED_VALUE,
            meta: { weight: 120, align: "tokens" }
        },
        {
            id: "model",
            header: "Model",
            cell: ({ row: { original: session } }) =>
                session.model
                    ? React.createElement(
                          EntityLink,
                          { href: session.provider ? modelPath(session.provider, session.model) : undefined },
                          session.model
                      )
                    : NOT_OBSERVED_VALUE,
            meta: { weight: 150, align: "tokens" }
        },
        {
            id: "role",
            header: "Role",
            cell: ({ row: { original: session } }) =>
                session.role
                    ? React.createElement(EntityLink, { href: agentDetailHref(session.role) }, session.role)
                    : isUnmanagedHostSession(session)
                      ? UNMANAGED_HOST_ROLE_LABEL
                      : NOT_OBSERVED_VALUE,
            meta: ROLE_COLUMN_META
        },
        {
            id: "native-tasks",
            header: "Native Tasks",
            cell: ({ row: { original: session } }) =>
                React.createElement(
                    "span",
                    {
                        "data-session-native-tasks": redactedSessionLabel(session.sessionId)
                    },
                    nativeTasksLabel?.(session.sessionId) ?? NOT_OBSERVED_VALUE
                ),
            meta: { weight: 140, align: "tokens" }
        },
        {
            id: "last-activity",
            header: "Last activity",
            cell: ({ row: { original: session } }) =>
                React.createElement(InstantDisplay, {
                    value: new Date(session.lastActivityAt).toISOString(),
                    label: "Last activity"
                }),
            meta: {
                weight: 180,
                align: "tokens"
            }
        }
    ];
    return nativeTasksLabel ? columns : columns.filter((column) => column.id !== "native-tasks");
}
