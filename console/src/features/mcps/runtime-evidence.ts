import {
    type ControlApiMcpRuntimeEvidence,
    type ControlApiMcpRuntimeHealth,
    type ControlApiMcpRuntimeResponse,
    type McpServerResource,
    NATIVE_TASK_STATUSES,
    type NativeTaskScope,
    type NativeTaskStatus
} from "@simulatorlife/autodev-core";
import React from "react";

import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { FieldBox } from "../../components/panels/DetailGrid.ts";
import {
    NOT_OBSERVED_LABEL,
    NOT_OBSERVED_STATUS,
    NOT_OBSERVED_VALUE,
    StatusBadge,
    type StatusBadgeVariant
} from "../../components/status/StatusBadge.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { agentDetailHref, isWorkspaceId, mcpDetailHref, mcpToolPath, usageSessionEntryHref, workspacePath } from "../../lib/routes.ts";

const FLEX_COLUMN_DETAILS_CLASS = "flex flex-col gap-2";

const NATIVE_TASK_STATUS_LABELS: Readonly<Record<NativeTaskStatus, string>> = {
    working: "working (last reported)",
    input_required: "input required (last reported)",
    completed: "completed (retained)",
    failed: "failed (retained)",
    cancelled: "cancelled (retained)",
    terminal_unknown: "terminal, outcome unknown (retained)"
};

const NATIVE_TASK_STATUS_ORDER = new Map<NativeTaskStatus, number>(NATIVE_TASK_STATUSES.map((status, index) => [status, index]));

function compareNativeTaskScopes(left: NativeTaskScope, right: NativeTaskScope): number {
    return (
        left.server.localeCompare(right.server) ||
        left.tool.localeCompare(right.tool) ||
        (NATIVE_TASK_STATUS_ORDER.get(left.status) ?? 0) - (NATIVE_TASK_STATUS_ORDER.get(right.status) ?? 0) ||
        (left.role ?? "").localeCompare(right.role ?? "") ||
        (left.workspace ?? "").localeCompare(right.workspace ?? "") ||
        (left.sessionId ?? "").localeCompare(right.sessionId ?? "")
    );
}

function scopeAttributionLinks(
    role: string | null,
    workspace: string | null,
    sessionId: string | null,
    formatSessionId?: (sessionId: string) => string
): React.ReactElement {
    const sessionLabel = sessionId === null ? NOT_OBSERVED_LABEL : formatSessionId ? formatSessionId(sessionId) : sessionId;
    const sessionHref = formatSessionId === undefined && sessionId !== null && sessionId.length > 0 ? usageSessionEntryHref(sessionId) : undefined;
    const workspaceHref = workspace !== null && isWorkspaceId(workspace) ? workspacePath(workspace) : undefined;
    return React.createElement(
        React.Fragment,
        null,
        "role: ",
        role === null || role.length === 0 ? NOT_OBSERVED_LABEL : React.createElement(EntityLink, { href: agentDetailHref(role) }, role),
        "; workspace: ",
        workspace === null ? NOT_OBSERVED_LABEL : React.createElement(EntityLink, { href: workspaceHref }, workspace),
        "; session: ",
        sessionId === null ? NOT_OBSERVED_LABEL : React.createElement(EntityLink, { href: sessionHref }, sessionLabel)
    );
}

function renderNativeTaskScope(
    scope: NativeTaskScope,
    shouldIncludeServer: boolean,
    formatSessionId?: (sessionId: string) => string
): React.ReactElement {
    return React.createElement(
        React.Fragment,
        null,
        shouldIncludeServer ? React.createElement(EntityLink, { href: mcpDetailHref(scope.server) }, scope.server) : null,
        shouldIncludeServer ? " / " : null,
        React.createElement(EntityLink, { href: mcpToolPath(scope.server, scope.tool) }, scope.tool),
        ` — ${scope.count} ${NATIVE_TASK_STATUS_LABELS[scope.status]}; `,
        scopeAttributionLinks(scope.role, scope.workspace, scope.sessionId, formatSessionId)
    );
}

function renderNativeTaskScopeItem(
    scope: NativeTaskScope,
    shouldIncludeServer: boolean,
    formatSessionId?: (sessionId: string) => string
): React.JSX.Element {
    const key = JSON.stringify([scope.server, scope.tool, scope.status, scope.role, scope.workspace, scope.sessionId]);
    return React.createElement("li", { key, className: MUTED_META_CLASS }, renderNativeTaskScope(scope, shouldIncludeServer, formatSessionId));
}

function renderNativeTaskScopeList(
    scopes: readonly NativeTaskScope[],
    shouldIncludeServer: boolean,
    ariaLabel: string,
    formatSessionId?: (sessionId: string) => string
): React.JSX.Element {
    const items = scopes.map((scope) => renderNativeTaskScopeItem(scope, shouldIncludeServer, formatSessionId));
    return React.createElement("ul", { className: FLEX_COLUMN_DETAILS_CLASS, "aria-label": ariaLabel }, ...items);
}

/**
Summarize retained native Task counts for one attributed slice (server, session,
or other verified scope dimension) directly from the gateway's source-owned
`nativeTaskScopes` projection. Never redistributes gateway-wide totals; overflow
or uncertain backend creation makes every slice count a lower bound (including
zero).
*/
export function mcpNativeTasksSummaryLabel(
    runtime: ControlApiMcpRuntimeResponse | null,
    doesMatchScope: (scope: NativeTaskScope) => boolean
): string {
    const counts = runtime?.nativeTasks;
    const taskScopes = runtime?.nativeTaskScopes;
    if (!counts || !taskScopes) return NOT_OBSERVED_LABEL;
    let active = 0;
    let terminal = 0;
    for (const scope of taskScopes.scopes) {
        if (!doesMatchScope(scope)) continue;
        if (scope.status === "working" || scope.status === "input_required") {
            active += scope.count;
        } else {
            terminal += scope.count;
        }
    }
    const total = active + terminal;
    const isPartial = taskScopes.overflowTasks > 0 || counts.uncertainBackends > 0;
    if (total === 0) return isPartial ? "Partial: unknown" : "0";
    const parts: string[] = [];
    if (active > 0) parts.push(`${active} active`);
    if (terminal > 0) parts.push(`${terminal} retained`);
    const summary = parts.join(", ");
    return isPartial ? `At least ${summary}` : summary;
}

/**
Per-server retained native Task count from the gateway's source-owned scope
projection.
*/
export function mcpNativeTasksLabel(runtime: ControlApiMcpRuntimeResponse | null, server: string): string {
    return mcpNativeTasksSummaryLabel(runtime, (scope) => scope.server === server);
}

export function McpServerNativeTasks({
    runtime,
    server
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly server: string;
}): React.JSX.Element {
    return React.createElement(
        "span",
        { className: MUTED_META_CLASS, "data-mcp-native-tasks": server },
        `Native Tasks: ${mcpNativeTasksLabel(runtime, server)}`
    );
}

/**
The count is a gateway observation, not a connection or native Task verdict.
Overflow makes each per-server count a lower bound, including zero.
*/
export function mcpPendingCallsLabel(runtime: ControlApiMcpRuntimeResponse | null, server: string): string {
    const pending = runtime?.inFlight;
    if (!pending) return NOT_OBSERVED_LABEL;
    const count = pending.scopes.reduce((total, scope) => total + (scope.server === server ? scope.count : 0), 0);
    if (pending.overflowCalls > 0) return count === 0 ? "Partial: unknown" : `At least ${count}`;
    return String(count);
}

export function McpPendingCalls({
    runtime,
    server
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly server: string;
}): React.JSX.Element {
    return React.createElement(
        "span",
        { className: MUTED_META_CLASS, "data-mcp-pending-calls": server },
        `Pending RPCs: ${mcpPendingCallsLabel(runtime, server)}`
    );
}

export function McpObservationTimestamp({ runtime }: { readonly runtime: ControlApiMcpRuntimeResponse | null }): React.JSX.Element {
    return React.createElement(
        "p",
        { className: MUTED_META_CLASS },
        "Gateway publication: ",
        React.createElement(InstantDisplay, {
            value: runtime?.publishedAt,
            label: "Gateway publication"
        }),
        runtime?.publishedAt && !runtime.inFlight ? " (live activity unavailable)" : null
    );
}

/**
Gateway-wide and scoped retained Task evidence. These are last-reported
statuses, not live execution probes or historical outcome totals.
*/
export function McpNativeTaskEvidence({
    runtime,
    formatSessionId
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly formatSessionId?: ((sessionId: string) => string) | undefined;
}): React.JSX.Element {
    const counts = runtime?.nativeTasks;
    const taskScopes = runtime?.nativeTaskScopes;
    const fields = counts
        ? ([
              ["Working (last reported)", counts.working],
              ["Input required (last reported)", counts.input_required],
              ["Completed (retained)", counts.completed],
              ["Failed (retained)", counts.failed],
              ["Cancelled (retained)", counts.cancelled],
              ["Terminal, outcome unknown (retained)", counts.terminal_unknown],
              ["Backends with uncertain creation", counts.uncertainBackends]
          ] as const)
        : [];
    const sortedScopes = taskScopes && taskScopes.scopes.length > 0 ? [...taskScopes.scopes].sort(compareNativeTaskScopes) : [];
    const fieldBoxes = fields.map(([label, value]) => React.createElement(FieldBox, { key: label, label }, String(value)));
    const scopeList = sortedScopes.length > 0 ? renderNativeTaskScopeList(sortedScopes, true, "Native MCP Task scopes", formatSessionId) : null;
    return React.createElement(
        "section",
        {
            className: FLEX_COLUMN_DETAILS_CLASS,
            "aria-label": "Gateway native Task evidence"
        },
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Native MCP Tasks"),
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            "Gateway-wide retained Task status, not confirmed execution or historical totals. Backend loss can remove retained evidence without proving completion. Scoped counts reflect the original admitted invocation's verified server, tool, role, workspace and Runtime session."
        ),
        counts && taskScopes
            ? React.createElement(
                  React.Fragment,
                  null,
                  React.createElement(
                      "dl",
                      {
                          className: "grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3"
                      },
                      ...fieldBoxes
                  ),
                  counts.uncertainBackends > 0
                      ? React.createElement(
                            "p",
                            { className: MUTED_META_CLASS, role: "status" },
                            "Partial coverage: uncertain creation means the number of unacknowledged Tasks is unknown."
                        )
                      : null,
                  taskScopes.overflowTasks > 0
                      ? React.createElement(
                            "p",
                            { className: MUTED_META_CLASS, role: "status" },
                            `Partial scope coverage: ${taskScopes.overflowTasks} retained Task${taskScopes.overflowTasks === 1 ? "" : "s"} lacked a retained scope.`
                        )
                      : null,
                  scopeList
              )
            : React.createElement(StatusBadge, {
                  status: NOT_OBSERVED_STATUS,
                  label: NOT_OBSERVED_LABEL
              })
    );
}

/**
Per-server retained native Task scopes from the gateway's source-owned
projection, kept distinct from pending RPCs and historical completed calls.
*/
export function McpServerNativeTaskActivity({
    runtime,
    server
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly server: string;
}): React.JSX.Element {
    const counts = runtime?.nativeTasks;
    const taskScopes = runtime?.nativeTaskScopes;
    const serverScopes =
        taskScopes === null || taskScopes === undefined
            ? []
            : taskScopes.scopes.filter((scope) => scope.server === server).sort(compareNativeTaskScopes);
    const isPartial =
        counts !== null &&
        counts !== undefined &&
        taskScopes !== null &&
        taskScopes !== undefined &&
        (taskScopes.overflowTasks > 0 || counts.uncertainBackends > 0);
    const serverScopeContent =
        serverScopes.length > 0
            ? renderNativeTaskScopeList(serverScopes, false, "Retained native Task scopes")
            : isPartial
              ? null
              : React.createElement("p", { className: MUTED_META_CLASS }, "No retained native Tasks observed for this server.");
    return React.createElement(
        "div",
        {
            className: `mt-4 ${FLEX_COLUMN_DETAILS_CLASS}`,
            "data-mcp-native-task-activity": server
        },
        React.createElement("h4", { className: SECTION_HEADING_CLASS }, "Native MCP Tasks"),
        React.createElement(McpServerNativeTasks, { runtime, server }),
        counts && taskScopes
            ? React.createElement(
                  React.Fragment,
                  null,
                  counts.uncertainBackends > 0
                      ? React.createElement(
                            "p",
                            { className: MUTED_META_CLASS, role: "status" },
                            `Partial coverage: ${counts.uncertainBackends} gateway backend${counts.uncertainBackends === 1 ? "" : "s"} had uncertain Task creation, so unacknowledged Tasks are not included in scoped counts.`
                        )
                      : null,
                  taskScopes.overflowTasks > 0
                      ? React.createElement(
                            "p",
                            { className: MUTED_META_CLASS, role: "status" },
                            `Partial scope coverage: ${taskScopes.overflowTasks} retained gateway Task${taskScopes.overflowTasks === 1 ? "" : "s"} lacked a retained scope.`
                        )
                      : null,
                  serverScopeContent
              )
            : React.createElement("p", { className: MUTED_META_CLASS }, "Retained native Task evidence is not observed for this gateway publication.")
    );
}

function renderActiveScheduledCommands(
    activeCommands: NonNullable<NonNullable<ControlApiMcpRuntimeResponse["commandScheduler"]>["activeCommands"]> | undefined
): React.JSX.Element | null {
    if (!activeCommands || activeCommands.length === 0) return null;
    const items = activeCommands.map((activeCommand, index) => {
        const elapsedSeconds = String(Math.round(activeCommand.elapsedMs / 1000));
        const stalledSuffix = activeCommand.possiblyStalled ? " (possibly stalled)" : "";
        return React.createElement(
            "li",
            { key: `${activeCommand.commandId}-${String(index)}`, className: MUTED_META_CLASS },
            `${activeCommand.commandId} — ${activeCommand.phase}; elapsed: ${elapsedSeconds}s; subscribers: ${String(activeCommand.subscribers)}${stalledSuffix}`
        );
    });
    return React.createElement("ul", { className: FLEX_COLUMN_DETAILS_CLASS, "aria-label": "Active scheduled commands" }, ...items);
}

/**
Real scheduler evidence, distinct from RPC counts and retained native Tasks.
*/
export function McpCommandSchedulerEvidence({ runtime }: { readonly runtime: ControlApiMcpRuntimeResponse | null }): React.JSX.Element {
    const evidence = runtime?.commandScheduler;
    const fields = evidence
        ? ([
              ["Active executions", evidence.activeExecutions],
              ["Active subscribers", evidence.activeSubscribers],
              ["Queued requests", evidence.queuedRequests],
              ["Joined requests", evidence.joinedRequests],
              ["Execution attempts", evidence.executionStarts],
              ["Quarantined workspaces", evidence.quarantinedWorkspaces]
          ] as const)
        : [];
    const fieldBoxes = fields.map(([label, value]) => React.createElement(FieldBox, { key: label, label }, String(value)));
    return React.createElement(
        "section",
        {
            className: FLEX_COLUMN_DETAILS_CLASS,
            "aria-label": "Commands scheduling"
        },
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Commands scheduling"),
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            "Gateway-wide scheduler activity. Active executions include preparation and settlement. Attempts and joins count since the current gateway started; quarantine counts exclude pre-existing on-disk recovery guards."
        ),
        evidence
            ? React.createElement(
                  React.Fragment,
                  null,
                  React.createElement("dl", { className: "grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3" }, ...fieldBoxes),
                  renderActiveScheduledCommands(evidence.activeCommands)
              )
            : React.createElement(StatusBadge, {
                  status: NOT_OBSERVED_STATUS,
                  label: NOT_OBSERVED_LABEL
              })
    );
}

/**
Pending scopes retain only the attribution the gateway verified.
*/
export function McpPendingActivity({
    runtime,
    server
}: {
    readonly runtime: ControlApiMcpRuntimeResponse | null;
    readonly server: string;
}): React.JSX.Element {
    const pending = runtime?.inFlight;
    const scopes = pending?.scopes.filter((scope) => scope.server === server) ?? [];
    return React.createElement(
        "div",
        { className: FLEX_COLUMN_DETAILS_CLASS },
        React.createElement(McpPendingCalls, { runtime, server }),
        React.createElement(McpObservationTimestamp, { runtime }),
        pending && pending.overflowCalls > 0
            ? React.createElement(
                  "p",
                  { className: MUTED_META_CLASS },
                  `Partial coverage: ${pending.overflowCalls} gateway calls lack a retained scope.`
              )
            : null,
        scopes.length > 0
            ? React.createElement(
                  "ul",
                  {
                      className: FLEX_COLUMN_DETAILS_CLASS,
                      "aria-label": "Pending invocation scopes"
                  },
                  ...scopes.map((scope) => {
                      const toolLink = React.createElement(EntityLink, { href: mcpToolPath(scope.server, scope.tool) }, scope.tool);
                      return React.createElement(
                          "li",
                          {
                              key: JSON.stringify([scope.tool, scope.role, scope.workspace, scope.sessionId]),
                              className: MUTED_META_CLASS
                          },
                          React.createElement(
                              React.Fragment,
                              null,
                              toolLink,
                              ` — ${scope.count} pending; `,
                              scopeAttributionLinks(scope.role, scope.workspace, scope.sessionId)
                          )
                      );
                  })
              )
            : null
    );
}

/**
The Runtime's health verdict for a server, in the Console's status tone.

`ready` and `error` are verdicts and get the success and error tones.
`configured` means the Runtime saw the server named in a session but never
exercised it, and `observed` means it saw a span that carried no readiness
signal: neither is a correctness claim, so neither gets the success tone.
`stale` means the Runtime saw the server, but not recently enough to call
it ready.

The badge's label always carries the Runtime's own word, so the tone never
becomes the only record of what the Runtime reported.
*/
function runtimeHealthStatus(health: ControlApiMcpRuntimeHealth): StatusBadgeVariant {
    if (health === "ready") return "ready";
    if (health === "error") return "error";
    if (health === "configured") return "configured";
    return "unavailable";
}

/**
The Runtime's own evidence about one server.

Every number here is a count the Runtime recorded. The page does not derive
a verdict from the declaration and does not present the declaration as
evidence: a server that was declared but never reached says "Not observed",
and only a server the Runtime has seen reports counts.

`observationAvailable` separates the two ways there can be no evidence: the
observation read could not be read at all, and the Runtime read it and had
seen nothing. The page says which, because "we could not ask" and "we asked
and it has not been reached" are different facts.
*/
export function McpRuntimeEvidence({
    evidence,
    observationAvailable = true
}: {
    readonly evidence: ControlApiMcpRuntimeEvidence | null;
    readonly observationAvailable?: boolean;
}): React.JSX.Element {
    if (!observationAvailable) {
        return React.createElement(
            "div",
            { className: FLEX_COLUMN_DETAILS_CLASS },
            React.createElement(StatusBadge, {
                status: NOT_OBSERVED_STATUS,
                label: "Runtime evidence: Not observed"
            }),
            React.createElement(
                "p",
                { className: MUTED_META_CLASS },
                "The Runtime's observation could not be read. Nothing is claimed about this server until the Runtime reports what it has seen."
            )
        );
    }
    if (!evidence) {
        return React.createElement(
            "div",
            { className: FLEX_COLUMN_DETAILS_CLASS },
            React.createElement(StatusBadge, {
                status: NOT_OBSERVED_STATUS,
                label: "Runtime evidence: Not observed"
            }),
            React.createElement(
                "p",
                { className: MUTED_META_CLASS },
                "The Runtime has not observed this server. A declaration is not a reached server: the runtime evidence appears once the server has been seen in a session."
            )
        );
    }
    const initAttempts = evidence.initAttempts === null ? NOT_OBSERVED_VALUE : String(evidence.initAttempts);
    const toolDiscoveryAttempts = evidence.toolDiscoveryAttempts === null ? NOT_OBSERVED_VALUE : String(evidence.toolDiscoveryAttempts);
    return React.createElement(
        "div",
        { className: FLEX_COLUMN_DETAILS_CLASS },
        React.createElement(StatusBadge, {
            status: runtimeHealthStatus(evidence.health),
            label: `Runtime health: ${evidence.health}`
        }),
        React.createElement(
            "dl",
            { className: "grid grid-cols-1 gap-2 sm:grid-cols-2" },
            React.createElement(FieldBox, { label: "Last seen" }, evidence.lastSeenAt ?? NOT_OBSERVED_VALUE),
            React.createElement(FieldBox, { label: "Last status" }, evidence.lastStatus),
            React.createElement(FieldBox, { label: "Initialization attempts" }, initAttempts),
            React.createElement(FieldBox, { label: "Tool discovery attempts" }, toolDiscoveryAttempts)
        )
    );
}

/**
The tools the Runtime has observed being called on this server.

These are calls the Runtime saw, not the server's tool inventory: a tool
the server offers but nothing has called is absent, and a tool the server
no longer offers may still be listed. The heading says so, because the
configured allowlist above it is a different thing and the page keeps the
two apart.
*/
export function McpObservedTools({
    evidence,
    server
}: {
    readonly evidence: ControlApiMcpRuntimeEvidence | null;
    readonly server: string;
}): React.JSX.Element | null {
    if (!evidence || evidence.tools.length === 0) return null;
    return React.createElement(
        "div",
        { className: "mt-4" },
        React.createElement("h4", { className: SECTION_HEADING_CLASS }, "Observed tool calls"),
        React.createElement(
            "p",
            { className: `mb-2 ${MUTED_META_CLASS}` },
            "Tools the Runtime has observed being called on this server. This is what was seen in use, not the server's full tool inventory."
        ),
        React.createElement(
            "dl",
            { className: "grid grid-cols-1 gap-2 sm:grid-cols-2" },
            ...evidence.tools.map((tool) =>
                React.createElement(
                    FieldBox,
                    {
                        label: React.createElement(EntityLink, { href: mcpToolPath(server, tool.name) }, tool.name),
                        valueClassName: "text-sm text-fg"
                    },
                    `${String(tool.count)} call${tool.count === 1 ? "" : "s"}${tool.errors > 0 ? `, ${String(tool.errors)} failed` : ""}`
                )
            )
        )
    );
}

/**
The one badge the list and the detail page both use for a server's
connection, so the two surfaces cannot drift into different verdicts.
*/
/**
Whether the gateway's call ledger is live. The Runtime publishes no ledger
(`observedServers: null`) when no gateway has reported, and marks every
verdict `stale` once the publishing gateway has stopped; a live ledger with
no stale verdict is the current gateway's record of what it has served.
*/
export function isMcpGatewayLedgerLive(runtime: ControlApiMcpRuntimeResponse | null): boolean {
    if (runtime === null || runtime.observedServers === null) return false;
    return runtime.servers.every((server) => server.health !== "stale");
}

/**
The gateway connects to a server's backend on the first call it serves for
it. A server a live ledger does not list has therefore not been connected
since the gateway started -- an observed fact, not a missing reading. Only an
absent or stale ledger leaves the connection unobserved.
*/
export function McpConnectionBadge({
    evidence,
    isLedgerLive
}: {
    readonly evidence: ControlApiMcpRuntimeEvidence | null;
    readonly isLedgerLive: boolean;
}): React.JSX.Element {
    if (evidence) {
        return React.createElement(StatusBadge, { status: runtimeHealthStatus(evidence.health), label: `Runtime health: ${evidence.health}` });
    }
    return React.createElement(
        StatusBadge,
        isLedgerLive ? { status: "configured", label: "Not called since gateway start" } : { status: NOT_OBSERVED_STATUS }
    );
}

/**
The canonical default of an MCP server. A server declared only inside a
target's override block has no canonical default -- its state lives on that
target -- and a role exposure without any declaration has none at all. Both
are read facts of the declaration, not missing observations.
*/
export function mcpDefaultState(
    server: Pick<McpServerResource, "enabled" | "declared" | "targetOverrides">,
    enabledLabel: string,
    disabledLabel: string
): { readonly status: StatusBadgeVariant; readonly label: string } {
    if (server.enabled !== null) return { status: "configured", label: server.enabled ? enabledLabel : disabledLabel };
    if (server.targetOverrides.length > 0) {
        const targets = server.targetOverrides.map((override) => `${override.target} (${override.enabled ? "enabled" : "disabled"})`);
        return { status: "configured", label: `Target only: ${targets.join(", ")}` };
    }
    return server.declared ? { status: NOT_OBSERVED_STATUS, label: NOT_OBSERVED_LABEL } : { status: "unavailable", label: "Not declared" };
}
